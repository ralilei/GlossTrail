import type { Vault } from "obsidian";
// @ts-ignore These isolated Node controls do not add Node ambient types to production.
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { createDomainError, type OperationContext } from "../src/data/contracts";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const path = `${V3_ROOT}/workspace/states/book-A.json`;
const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const context = (controller = new AbortController()): OperationContext => ({ operationId: "sdk-state", bookId: "book-A", generation: 0, signal: controller.signal });
const state = (revision = 0) => ({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "book-A", revision } as const);
function hostFixture() {
  const file = { path, extension: "json", stat: { size: 1 } };
  const data = { active: file, bytes: encode(state()), saves: 0, before: () => {}, after: () => {} };
  const host = {
    getAbstractFileByPath: vi.fn((p: string) => p === path ? data.active : null),
    readBinary: vi.fn(async () => Uint8Array.from(data.bytes).buffer),
    process: vi.fn(async (_file: typeof file, callback: (current: string) => string) => {
      data.before(); const text = callback(new TextDecoder().decode(data.bytes));
      data.bytes = encode(text); data.saves += 1; data.after(); return text;
    }),
    createFolder: vi.fn(), createBinary: vi.fn(), rename: vi.fn(), delete: vi.fn(), modifyBinary: vi.fn(),
  };
  return { file, data, host, adapter: new ObsidianVaultAdapter(host as unknown as Vault) };
}
const update = { bookId: "book-A", precondition: { kind: "update", expectedRevision: 0 }, payload: state(1), expectedState: state() } as const;
async function storeFixture() {
  const vault = new G3MemoryVault(); vault.dirs.add(V3_ROOT);
  for (const dir of V3_DIRECTORIES) vault.dirs.add(`${V3_ROOT}/${dir}`);
  vault.files.set(V3_MARKER, encode({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "ws-sdk", createdAt: "2026-11-06T00:00:00Z" }));
  vault.files.set(`${V3_ROOT}/workspace/books/book-A.json`, encode({ kind: "ob-ebook-book", schemaVersion: 1, bookId: "book-A", revision: 0,
    metadata: { title: "A", authors: [], format: "epub" }, source: { path: "library/a.epub", sha256: "a".repeat(64), byteSize: 4 },
    note: { path: "notes/a.md", format: "reading-notes-v3" }, annotations: [], createdAt: "2026-11-06T00:00:00Z", updatedAt: "2026-11-06T00:00:00Z" }));
  vault.files.set(path, encode(state())); const store = new V3WorkspaceStore(vault);
  expect(await store.validateExistingWorkspace({ operationId: "sdk-state", generation: 0, signal: new AbortController().signal })).toMatchObject({ ok: true }); vault.calls.length = 0;
  return { vault, store };
}

describe("SW-01 ordinary SDK state update", () => {
  it("pins the validated bytes even when a different, valid serialization silently replaces them", async () => {
    const { store, vault } = await storeFixture();
    let changed = false;
    vault.hook = (call, phase) => {
      if (changed || call.method !== "read" || call.path !== V3_MARKER || phase !== "after") return;
      changed = true;
      vault.files.set(V3_MARKER, encode(new TextDecoder().decode(vault.files.get(V3_MARKER)) + "\n"));
    };
    expect(await store.writeState(update, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(changed).toBe(true);
    expect(vault.calls.some(call => call.method === "state-activate")).toBe(false);
    expect(vault.files.get(path)).toEqual(encode(state()));
    expect(vault.listeners.size).toBe(0);
  });

  it("keeps independent state and Book readbacks while coalescing adjacent marker reads", async () => {
    const { store, vault } = await storeFixture();
    expect(await store.writeState(update, context())).toMatchObject({ ok: true });
    const reads = (name: string) => vault.calls.filter(call => call.method === "read" && call.path === name).length;
    expect(reads(V3_MARKER)).toBeLessThanOrEqual(9);
    expect(reads(path)).toBeGreaterThanOrEqual(3);
    expect(reads(`${V3_ROOT}/workspace/books/book-A.json`)).toBeGreaterThanOrEqual(3);
    expect(vault.calls.filter(call => call.method === "state-activate")).toHaveLength(1);
  });

  it("updates only the same canonical file without candidate or preimage I/O", async () => {
    const f = hostFixture();
    expect(await f.adapter.activateExistingReadingStateIfUnchanged?.(path, encode(state()), encode(state(1)), context()))
      .toMatchObject({ ok: true, value: { path, activation: "applied" } });
    expect(f.data.active).toBe(f.file); expect(f.data.bytes).toEqual(encode(state(1))); expect(f.data.saves).toBe(1);
    for (const method of [f.host.createFolder, f.host.createBinary, f.host.rename, f.host.delete, f.host.modifyBinary]) expect(method).not.toHaveBeenCalled();
  });
  it.each(["external-bytes", "replacement", "moved", "cancelled"])("refuses %s inside the callback before any save", async mode => {
    const f = hostFixture(), controller = new AbortController();
    f.data.before = () => {
      if (mode === "external-bytes") f.data.bytes = encode({ ...state(), external: true });
      if (mode === "replacement") f.data.active = { ...f.file };
      if (mode === "moved") f.file.path = `${V3_ROOT}/workspace/states/book-B.json`;
      if (mode === "cancelled") controller.abort();
    };
    expect(await f.adapter.activateExistingReadingStateIfUnchanged?.(path, encode(state()), encode(state(1)), context(controller)))
      .toMatchObject({ ok: false, error: { code: mode === "cancelled" ? "cancelled" : "conflict" } });
    expect(f.data.saves).toBe(0);
  });
  it.each(["before", "after", "readback", "foreign-readback"])("keeps %s failure uncertain without rewriting or claiming a commit", async mode => {
    const f = hostFixture();
    if (mode === "before") f.data.before = () => { throw new Error("I/O failed"); };
    if (mode === "after") f.data.after = () => { throw new Error("late failure"); };
    if (mode === "readback") f.host.readBinary.mockRejectedValueOnce(new Error("unavailable"));
    if (mode === "foreign-readback") f.data.after = () => { f.data.active = { ...f.file }; };
    expect(await f.adapter.activateExistingReadingStateIfUnchanged?.(path, encode(state()), encode(state(1)), context()))
      .toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.host.rename).not.toHaveBeenCalled(); expect(f.host.modifyBinary).not.toHaveBeenCalled();
  });
  it("checks large SDK text exactly including the BOM, trailing bytes and lone surrogates", async () => {
    const original = "\uFEFF" + "📖 中文\r\n".repeat(4096);
    for (const current of [original, original.slice(1), original + "!", original + "\ud800"]) {
      const f = hostFixture();
      f.host.process.mockImplementationOnce(async (_file, transform) => {
        const next = transform(current); f.data.bytes = encode(next); f.data.saves++; return next;
      });
      const result = await f.adapter.activateExistingReadingStateIfUnchanged!(path, encode(original), encode(original + "a"), context());
      if (current === original) expect(result.ok).toBe(true);
      else expect(result).toMatchObject({ ok: false, error: { code: current.endsWith("\ud800") ? "security-rejected" : "conflict" } });
      expect(f.data.saves).toBe(Number(current === original));
    }
  });

  it("pins the original SDK method and receiver before canonical lookup", async () => {
    const f = hostFixture(), original = f.host.process;
    const replacement = vi.fn(async () => { throw new Error("replacement process must not run"); });
    f.host.getAbstractFileByPath.mockImplementationOnce(() => { f.host.process = replacement; return f.file; });
    expect(await f.adapter.activateExistingReadingStateIfUnchanged?.(path, encode(state()), encode(state(1)), context()))
      .toMatchObject({ ok: true, value: { activation: "applied" } });
    expect(original).toHaveBeenCalledOnce(); expect(original.mock.contexts).toEqual([f.host]);
    expect(replacement).not.toHaveBeenCalled(); expect(f.data.saves).toBe(1);
  });
  it("reports unsupported if SDK process disappears after adapter construction", async () => {
    const f = hostFixture(); Object.defineProperty(f.host, "process", { value: undefined });
    expect(await f.adapter.activateExistingReadingStateIfUnchanged?.(path, encode(state()), encode(state(1)), context()))
      .toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(f.data.saves).toBe(0); expect(f.host.readBinary).not.toHaveBeenCalled();
  });
  it("accepts genuine cross-realm ArrayBuffer readback", async () => {
    const f = hostFixture();
    const raw = runInNewContext("new Uint8Array(JSON.parse(bytes)).buffer", { bytes: JSON.stringify([...encode(state(1))]) }) as ArrayBuffer;
    expect(raw instanceof ArrayBuffer).toBe(false);
    f.host.readBinary.mockResolvedValueOnce(raw);
    expect(await f.adapter.activateExistingReadingStateIfUnchanged?.(path, encode(state()), encode(state(1)), context()))
      .toMatchObject({ ok: true, value: { activation: "applied" } });
    expect(f.data.saves).toBe(1);
  });
  it.each(["tag", "array-like"])("rejects %s readback without invoking foreign getters", async mode => {
    const f = hostFixture(), getter = vi.fn(() => { throw new Error("foreign getter must not execute"); });
    const raw = Object.defineProperties({}, {
      [Symbol.toStringTag]: { value: mode === "tag" ? "ArrayBuffer" : "Uint8Array" },
      byteLength: { get: getter }, length: { get: getter }, 0: { get: getter },
    });
    f.host.readBinary.mockResolvedValueOnce(raw as ArrayBuffer);
    expect(await f.adapter.activateExistingReadingStateIfUnchanged?.(path, encode(state()), encode(state(1)), context()))
      .toMatchObject({ ok: false, error: { code: "partial" } });
    expect(getter).not.toHaveBeenCalled(); expect(f.data.saves).toBe(1);
    expect(f.data.bytes).toEqual(encode(state(1)));
  });
  it.each(["wrapped", "domain", "clone"])("never trusts a %s callback refusal as this operation's exact sentinel", async mode => {
    const f = hostFixture(), original = f.host.process.getMockImplementation()!;
    const external = encode({ ...state(), external: true });
    f.data.before = () => { f.data.bytes = external; };
    f.host.process.mockImplementationOnce(async (file, callback) => {
      try { return await original(file, callback); }
      catch (cause) {
        if (mode === "wrapped") throw Object.assign(new Error("wrapped refusal"), { cause });
        if (mode === "domain") throw (cause as { domainError: unknown }).domainError;
        throw Object.assign(new Error("cloned refusal"), cause);
      }
    });
    expect(await f.adapter.activateExistingReadingStateIfUnchanged?.(path, encode(state()), encode(state(1)), context()))
      .toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.data.saves).toBe(0); expect(f.data.bytes).toEqual(external);
    expect(f.host.rename).not.toHaveBeenCalled(); expect(f.host.modifyBinary).not.toHaveBeenCalled();
  });
  it.each([`${V3_ROOT}/workspace/books/book-A.json`, `${V3_ROOT}/notes/a.md`, `${V3_ROOT}/workspace/states/book-A 1.json`])("never lends state capability to %s", async other => {
    const f = hostFixture(); expect(await f.adapter.activateExistingReadingStateIfUnchanged?.(other, encode(state()), encode(state(1)), context()))
      .toMatchObject({ ok: false, error: { code: "security-rejected" } }); expect(f.host.process).not.toHaveBeenCalled();
  });
  it("Store emits a real revision receipt with zero temporary allocation", async () => {
    const { vault, store } = await storeFixture(), uuid = vi.spyOn(crypto, "randomUUID");
    try {
      expect(await store.writeState(update, context())).toMatchObject({ ok: true, value: { path, revision: 1 } });
      expect(JSON.parse(new TextDecoder().decode(vault.files.get(path)))).toEqual(state(1));
      expect(vault.calls.filter(c => ["mkdir", "create", "rename", "delete", "cleanup"].includes(c.method))).toEqual([]);
      expect(uuid).not.toHaveBeenCalled(); expect(vault.calls.some(c => c.method === "state-activate")).toBe(true);
    } finally { uuid.mockRestore(); }
  });
  it("rejects a JSON-operation ID found in both layouts without reading either candidate", async () => {
    const { vault, store } = await storeFixture(), old = "ob-ebook-staging-c620f502-9f3d-4aaf-b546-bf5fe4a4f34e";
    vault.dirs.add(old); vault.dirs.add(V3_ARTIFACTS); vault.dirs.add(`${V3_ARTIFACTS}/${old}`);
    expect(await store.queryJsonReplacements(context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(vault.calls.filter(c => c.path === old || c.path.startsWith(`${old}/`) || c.path.startsWith(`${V3_ARTIFACTS}/${old}`))).toEqual([]);
  });
  it("does not silently stage when the SDK capability is missing", async () => {
    const { vault, store } = await storeFixture(); Object.defineProperty(vault, "activateExistingReadingStateIfUnchanged", { value: undefined });
    expect(await store.writeState(update, context())).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(vault.calls.filter(c => ["mkdir", "create", "rename", "write"].includes(c.method))).toEqual([]); expect(vault.files.get(path)).toEqual(encode(state()));
  });
  it("rejects a different workspace before dispatch even when the target state has identical bytes", async () => {
    const { vault, store } = await storeFixture();
    let bookReads = 0;
    vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "read" && call.path === `${V3_ROOT}/workspace/books/book-A.json`
          && ++bookReads === 2) {
        const header = JSON.parse(new TextDecoder().decode(vault.files.get(V3_MARKER)));
        vault.files.set(V3_MARKER, encode({ ...header, workspaceId: "ws-other" }));
      }
      return undefined;
    };
    const result = await store.writeState(update, context());
    expect(bookReads).toBeGreaterThanOrEqual(2);
    expect(vault.calls.filter(c => c.method === "state-activate")).toEqual([]);
    expect(vault.files.get(path)).toEqual(encode(state()));
    expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
  });
  it.each(["modify", "rename", "ancestor", "delete-create", "committed"] as const)(
    "revokes a state activation across a marker event even if its bytes return (%s)", async phase => {
      const { vault, store } = await storeFixture();
      const before = vault.listeners.size;
      let events = 0;
      vault.hook = (call, where) => {
        if (call.method !== "state-activate" || where !== (phase === "committed" ? "after" : "before")) return;
        events++;
        if (phase === "rename" || phase === "ancestor") {
          vault.emit({ kind: "rename", path: "other/old.json", previousPath: phase === "rename" ? V3_MARKER : `${V3_ROOT}/workspace` });
        } else if (phase === "delete-create") {
          vault.emit({ kind: "delete", path: V3_MARKER });
          vault.emit({ kind: "create", path: V3_MARKER });
        } else vault.emit({ kind: "modify", path: V3_MARKER });
      };
      const result = await store.writeState(update, context());
      expect(events).toBe(1);
      expect(vault.listeners.size).toBe(before);
      expect(vault.calls.filter(c => c.method === "state-activate")).toHaveLength(1);
      expect([...vault.files.get(path)!]).toEqual([...encode(state(phase === "committed" ? 1 : 0))]);
      expect(result).toMatchObject({ ok: false, error: { code: phase === "committed" ? "partial" : "stale" } });
    });

  it.each(["silent", "rename", "committed", "normal"] as const)(
    "guards the last vacancy and candidate move while publishing a first state (%s)", async mode => {
      const { vault, store } = await storeFixture();
      vault.files.delete(path);
      const before = vault.listeners.size;
      const check = vi.spyOn(store, "queryJsonReplacements");
      let switched = false;
      vault.hook = (call, phase) => {
        if (switched) return;
        if (mode === "silent" && call.method === "exists" && call.path === path && phase === "after" && check.mock.calls.length === 3) {
          const header = JSON.parse(new TextDecoder().decode(vault.files.get(V3_MARKER)));
          vault.files.set(V3_MARKER, encode({ ...header, workspaceId: "ws-other" }));
          switched = true;
        }
        if (call.method === "rename" && call.next === path && (mode === "rename" || mode === "committed")
          && phase === (mode === "rename" ? "before" : "after")) {
          vault.emit({ kind: "modify", path: V3_MARKER });
          switched = true;
        }
      };
      const result = await store.writeState({ bookId: "book-A", precondition: { kind: "create" }, payload: state() }, context());
      expect(switched).toBe(mode !== "normal");
      expect(vault.listeners.size).toBe(before);
      expect(vault.calls.filter(c => c.method === "rename" && c.next === path)).toHaveLength(mode === "silent" ? 0 : 1);
      if (mode === "normal" || mode === "committed") expect([...vault.files.get(path)!]).toEqual([...encode(state())]);
      else expect(vault.files.has(path)).toBe(false);
      if (mode === "normal") expect(result).toMatchObject({ ok: true, value: { path, revision: 0 } });
      else if (mode === "committed") expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
      else {
        expect(result.ok).toBe(false);
        expect([...vault.files.keys()].some(name => name.startsWith(`${V3_ARTIFACTS}/`))).toBe(true);
      }
    });

  it("verifies all marker bytes after publishing a first state even with a short reported length", async () => {
    const { vault, store } = await storeFixture();
    vault.files.delete(path);
    const read = vault.read.bind(vault);
    let published = false;
    vault.hook = (call, phase) => {
      if (call.method === "rename" && call.next === path && phase === "after") {
        published = true;
        vault.files.set(V3_MARKER, new Uint8Array([...vault.files.get(V3_MARKER)!, 88]));
      }
    };
    vault.read = async (key, ctx) => {
      const result = await read(key, ctx);
      if (published && key === V3_MARKER && result.ok) {
        Object.defineProperty(result.value, "length", { value: result.value.byteLength - 1 });
      }
      return result;
    };
    const result = await store.writeState({ bookId: "book-A", precondition: { kind: "create" }, payload: state() }, context());
    expect(published).toBe(true);
    expect([...vault.files.get(path)!]).toEqual([...encode(state())]);
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
  });

  it("does not accept a short reported length hiding extra state bytes after activation", async () => {
    const { vault, store } = await storeFixture();
    const read = vault.read.bind(vault);
    let activated = false;
    vault.hook = (call, phase) => {
      if (call.method === "state-activate" && phase === "after") {
        activated = true;
        vault.files.set(path, new Uint8Array([...vault.files.get(path)!, 88]));
      }
    };
    vault.read = async (key, ctx) => {
      const result = await read(key, ctx);
      if (activated && key === path && result.ok) {
        Object.defineProperty(result.value, "length", { value: result.value.byteLength - 1 });
      }
      return result;
    };
    expect(await store.writeState(update, context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.files.get(path)?.byteLength).toBe(encode(state(1)).length + 1);
  });

  it("never claims success after the marker changes during the last state readback", async () => {
    const { vault, store } = await storeFixture();
    let committed = false, reads = 0;
    vault.hook = (call, phase) => {
      if (phase !== "after") return;
      if (call.method === "state-activate") committed = true;
      if (committed && call.method === "read" && call.path === path && ++reads === 2) {
        const header = JSON.parse(new TextDecoder().decode(vault.files.get(V3_MARKER)));
        vault.files.set(V3_MARKER, encode({ ...header, workspaceId: "ws-after" }));
      }
    };
    const result = await store.writeState(update, context());
    expect(reads).toBe(2);
    expect(vault.listeners.size).toBe(0);
    expect([...vault.files.get(path)!]).toEqual([...encode(state(1))]);
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.calls.filter(c => c.method === "state-activate")).toHaveLength(1);
  });
  it.each(["preimage", "publish", "restore", "after"] as const)(
    "does not move a Book or its preimage into a replaced workspace (%s)", async when => {
      const { vault, store } = await storeFixture();
      const active = `${V3_ROOT}/workspace/books/book-A.json`;
      const old = vault.files.get(active)!.slice();
      const book = JSON.parse(new TextDecoder().decode(old));
      const marker = JSON.parse(new TextDecoder().decode(vault.files.get(V3_MARKER)));
      const before = vault.listeners.size;
      let seen = false, candidate = "", saved = "";
      vault.hook = (call, phase) => {
        if (call.method === "create" && call.path.includes("/workspace/artifacts/") && phase === "after") candidate = call.path;
        if (call.method === "rename" && call.path === active && phase === "after") saved = call.next!;
        if (when === "restore" && call.method === "rename" && call.path === candidate && phase === "before") return createDomainError("failed");
        if (seen || !candidate) return;
        if ((when === "preimage" && call.method === "read" && call.path === active && phase === "after") ||
            (when === "publish" && saved && call.method === "rename" && call.path === candidate && phase === "before") ||
            (when === "restore" && saved && call.method === "rename" && call.path === saved && phase === "before") ||
            (when === "after" && call.method === "rename" && call.path === candidate && phase === "after")) {
          seen = true;
          if (when === "preimage") vault.files.set(V3_MARKER, encode({ ...marker, workspaceId: "ws-other" }));
          else vault.emit({ kind: "modify", path: V3_MARKER });
        }
      };
      const result = await store.writeBook({ bookId: "book-A", precondition: update.precondition, payload: { ...book, revision: 1 }, expectedDocument: book }, context());
      expect(seen, JSON.stringify(result)).toBe(true);
      expect(vault.listeners.size).toBe(before);
      if (when === "preimage") {
        expect(vault.calls.filter(c => c.method === "rename")).toHaveLength(0);
        expect(vault.files.get(active)).toEqual(old);
        expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
      } else {
        expect(vault.files.get(saved)).toEqual(old);
        if (when === "after") expect(JSON.parse(new TextDecoder().decode(vault.files.get(active))).revision).toBe(1);
        else expect(vault.files.has(active)).toBe(false);
        expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
      }
    });
  it.each(["before", "callback", "committed", "other-book"] as const)(
    "checks the loaded Book through a position save without revoking unrelated books (%s)", async timing => {
      const { vault, store } = await storeFixture();
      const active = `${V3_ROOT}/workspace/books/book-A.json`;
      const book = JSON.parse(new TextDecoder().decode(vault.files.get(active)));
      const change = () => {
        if (timing === "other-book") {
          vault.emit({ kind: "modify", path: `${V3_ROOT}/workspace/books/book-B.json` });
          return;
        }
        vault.files.set(active, encode({ ...book, source: { ...book.source, sha256: "b".repeat(64) } }));
        vault.emit({ kind: "modify", path: active });
      };
      let books = 0, switched = false;
      vault.hook = (call, phase) => {
        if (switched) return;
        if (phase === "after" && call.method === "read" && call.path === active) books++;
        const atRead = timing === "before" && phase === "before" && call.method === "read" && call.path === V3_MARKER && books === 2;
        const atCallback = timing !== "before" && call.method === "state-activate" && phase === (timing === "committed" ? "after" : "before");
        if (atRead || atCallback) { switched = true; change(); }
      };
      const result = await store.writeState({ ...update, expectedSource: book.source }, context());
      expect(switched).toBe(true);
      const saved = timing === "other-book" || timing === "committed";
      expect([...vault.files.get(path)!]).toEqual([...encode(state(saved ? 1 : 0))]);
      expect(vault.listeners.size).toBe(0);
      expect(vault.calls.filter(c => c.method === "state-activate")).toHaveLength(timing === "before" ? 0 : 1);
      if (timing === "other-book") expect(result.ok).toBe(true);
      else expect(result).toMatchObject({ ok: false, error: { code: timing === "committed" ? "partial" : timing === "before" ? "conflict" : "stale" } });
    });

  it("Store never turns an ambiguous SDK result into success by reading matching bytes", async () => {
    const { vault, store } = await storeFixture();
    vault.hook = (call, phase) => call.method === "state-activate" && phase === "after" ? createDomainError("failed") : undefined;
    expect(await store.writeState(update, context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(JSON.parse(new TextDecoder().decode(vault.files.get(path)))).toEqual(state(1));
  });
});
