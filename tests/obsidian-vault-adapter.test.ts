// @ts-ignore These isolated Node controls do not add Node ambient types to production.
import { runInNewContext } from "node:vm";
import type { Vault } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { watchWorkspaceMarker } from "../src/data/workspace-marker-guard";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { okResult, type OperationContext } from "../src/data/contracts";

const context: OperationContext = { operationId: "host-test", generation: 0, signal: new AbortController().signal };

const notePath = "ob-ebook/notes/native-note.md";
const encoder = new TextEncoder();
const exactDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function markdownHost(original = "old\r\n", canonicalPath = notePath) {
  const file = { path: canonicalPath, extension: canonicalPath.split(".").pop()!, stat: { size: encoder.encode(original).length } };
  const state = { active: file, text: original, raw: encoder.encode(original), saves: 0,
    beforeCallback: undefined as undefined | (() => void | Promise<void>), afterCommit: undefined as undefined | (() => void),
    callbackText: undefined as string | undefined, invalidReturn: false };
  const host = {
    getAbstractFileByPath: vi.fn((path: string) => path === canonicalPath ? state.active : null),
    readBinary: vi.fn(async () => Uint8Array.from(state.raw).buffer),
    process: vi.fn(async (target: typeof file, fn: (data: string) => string) => {
      expect(target).toBe(file); await state.beforeCallback?.();
      const proposed = fn(state.callbackText ?? state.text);
      // This models the SDK's synchronous callback/atomic save contract, not cross-process Native locking.
      state.text = proposed; state.raw = encoder.encode(proposed); state.saves += 1; state.afterCommit?.();
      return state.invalidReturn ? undefined : proposed;
    }),
    modifyBinary: vi.fn(), rename: vi.fn(), trash: vi.fn(), createBinary: vi.fn(),
  };
  return { file, state, host, adapter: new ObsidianVaultAdapter(host as unknown as Vault) };
}
function activate(f: ReturnType<typeof markdownHost>, expected = encoder.encode("old\r\n"), proposed = encoder.encode("new\r\n"), ctx = context, path = notePath) {
  const method = Reflect.get(f.adapter, "activateExistingMarkdownIfUnchanged");
  expect(method).toBeTypeOf("function");
  if (typeof method !== "function") throw new Error("expected conditional Markdown activation capability");
  return method.call(f.adapter, path, expected, proposed, ctx);
}

describe("conditional highlight Book activation", () => {
  const path = "ob-ebook/workspace/books/book-a.json", ctx = { ...context, bookId: "book-a" };
  const old = '{"bookId":"book-a","revision":1}', next = '{"bookId":"book-a","revision":2}';
  it("only updates the exact existing scoped Book and never substitutes an unconditional write", async () => {
    const f = markdownHost(old, path), apply = f.adapter.activateExistingHighlightBookIfUnchanged!;
    for (const [p, scope] of [[notePath, ctx], [path, context], [path, { ...ctx, bookId: "book-b" }]] as const) {
      expect(await apply(p, encoder.encode(old), encoder.encode(next), scope)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    }
    expect(f.host.process).not.toHaveBeenCalled();
    expect(await apply(path, encoder.encode(old), encoder.encode(next), ctx)).toMatchObject({ ok: true, value: { path, activation: "applied" } });
    expect(f.state.active).toBe(f.file); expect(f.state.text).toBe(next);
    expect(await apply(path, encoder.encode(old), encoder.encode(next), ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.state.saves).toBe(1); expect(f.host.modifyBinary).not.toHaveBeenCalled(); expect(f.host.rename).not.toHaveBeenCalled();
  });
  it.each(["replaced", "aborted", "external edit", "lost reply"])('does not overwrite or retry after %s', async mode => {
    const f = markdownHost(old, path), ctrl = new AbortController();
    f.state.beforeCallback = () => {
      if (mode === "replaced") f.state.active = { ...f.file };
      if (mode === "aborted") ctrl.abort();
      if (mode === "external edit") { f.state.text = old + "\n"; f.state.raw = encoder.encode(f.state.text); }
    };
    if (mode === "lost reply") f.state.afterCommit = () => { throw Error("lost reply"); };
    const result = await f.adapter.activateExistingHighlightBookIfUnchanged!(path, encoder.encode(old), encoder.encode(next), { ...ctx, signal: ctrl.signal });
    expect(result).toMatchObject({ ok: false, error: { code: mode === "lost reply" ? "partial" : mode === "aborted" ? "cancelled" : "conflict" } });
    expect(f.state.saves).toBe(mode === "lost reply" ? 1 : 0); expect(f.host.process).toHaveBeenCalledTimes(1);
  });
});

describe("workspace marker conditional activation", () => {
  const path = "ob-ebook/workspace/workspace.json";
  it("updates only the existing marker and rejects a stale writer at dispatch", async () => {
    const f = markdownHost("old", path);
    const update = (target: string, next: string) => f.adapter.activateWorkspaceMarkerIfUnchanged!(target, encoder.encode("old"), encoder.encode(next), context);
    expect(await update(notePath, "wrong")).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await update(path, "first")).toMatchObject({ ok: true, value: { path, activation: "applied" } });
    expect(await update(path, "second")).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.state.text).toBe("first"); expect(f.state.saves).toBe(1); expect(f.host.modifyBinary).not.toHaveBeenCalled();
  });
  it("does not turn an ambiguous publication into permission to overwrite", async () => {
    const f = markdownHost("old", path); f.state.afterCommit = () => { throw Error("lost reply"); };
    expect(await f.adapter.activateWorkspaceMarkerIfUnchanged!(path, encoder.encode("old"), encoder.encode("published"), context))
      .toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: true } } });
    expect(f.state.text).toBe("published"); expect(f.state.saves).toBe(1);
  });
});

describe("conditional note ownership update", () => {
  it("permits changing the same book slot; rejects another workspace, book, or nonmatching reverse path", async () => {
    const ctx = { ...context, bookId: "book-a" };
    const [reverse, old] = await bookNoteOwnershipFiles("ws", ctx.bookId, "notes/a.md");
    const [, next] = await bookNoteOwnershipFiles("ws", ctx.bookId, "notes/b.md");
    const [, foreign] = await bookNoteOwnershipFiles("another", ctx.bookId, "notes/b.md");
    const path = `ob-ebook/${old.path}`, f = markdownHost(exactDecoder.decode(old.bytes), path);
    const update = f.adapter.activateBookNoteOwnershipIfUnchanged!;
    expect(await update(path, old.bytes, foreign.bytes, ctx)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await update(path, old.bytes, next.bytes, { ...ctx, bookId: "book-b" })).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await update(`ob-ebook/${reverse.path}`, old.bytes, next.bytes, ctx)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.host.process).not.toHaveBeenCalled();
    expect(await update(path, old.bytes, next.bytes, ctx)).toMatchObject({ ok: true });
    expect(await update(path, old.bytes, next.bytes, ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.state.saves).toBe(1); expect(Array.from(f.state.raw)).toEqual(Array.from(next.bytes));
  });
});

describe("guarded G4 ownership retirement", () => {
  it.each(["verified", "replaced-during-read", "reply-lost"])("preserves the originally pinned SDK file (%s)", async mode => {
    const ctx = { ...context, bookId: "book-a" };
    const [claim] = await bookNoteOwnershipFiles("ws", ctx.bookId, "notes/a.md");
    const path = `ob-ebook/${claim.path}`, root = "ob-ebook/workspace/artifacts/ob-ebook-staging-12345678-1234-4234-8234-123456789abc";
    const next = `${root}/${claim.path}`;
    const file = { path, extension: "note-owner", stat: { size: claim.bytes.length } };
    const nodes = new Map<string, object>();
    for (const name of ["ob-ebook", "ob-ebook/workspace", "ob-ebook/workspace/books", "ob-ebook/workspace/artifacts"]) nodes.set(name, { path: name, children: [] });
    nodes.set(path, file);
    nodes.set("ob-ebook/workspace/workspace.json", { path: "ob-ebook/workspace/workspace.json", extension: "json", stat: { size: 1 } });
    const addChild = (slot: string, child: object) => (nodes.get(slot.slice(0, slot.lastIndexOf("/"))) as { children: object[] }).children.push(child);
    let swapped = false;
    const host = {
      getAbstractFileByPath: (name: string) => nodes.get(name) ?? null,
      createFolder: async (name: string) => { const folder = { path: name, children: [] }; nodes.set(name, folder); addChild(name, folder); return folder; },
      readBinary: async (source: object) => {
        expect(source).toBe(file);
        if (mode === "replaced-during-read" && !swapped) { swapped = true; nodes.set(path, { ...file }); }
        return Uint8Array.from(claim.bytes).buffer;
      },
      rename: vi.fn(async (source: typeof file, destination: string) => {
        expect(source).toBe(file);
        expect(nodes.has(destination)).toBe(false);
        nodes.delete(path); source.path = destination; nodes.set(destination, source); addChild(destination, source);
        if (mode === "reply-lost") throw new Error("late SDK error");
      }),
      delete: vi.fn(),
    };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    const prepared = await adapter.captureNoteClaimHandoff(path, next, claim.bytes, ctx);
    if (!prepared.ok) throw new Error(JSON.stringify(prepared));
    for (const directory of [root, `${root}/workspace`, `${root}/workspace/books`]) expect((await adapter.mkdir(directory, ctx)).ok).toBe(true);
    const result = await prepared.value.move(ctx);
    expect((await prepared.value.move(ctx)).ok).toBe(false);
    if (mode === "replaced-during-read") {
      expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(nodes.get(path)).not.toBe(file);
      expect(nodes.has(next)).toBe(false);
      expect(host.rename).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject(mode === "reply-lost" ? { ok: false, error: { code: "partial" } } : { ok: true, value: { path: next } });
      expect(host.rename).toHaveBeenCalledTimes(1);
      expect(nodes.get(next)).toBe(file);
      expect(nodes.has(path)).toBe(false);
    }
    expect(host.delete).not.toHaveBeenCalled();
  });
});

describe("N1 Native Markdown conditional activation foundation", () => {
  it.each(["﻿BOM\r\n中文😀", "é\r\nkeep CRLF", "plain\n"])("N1 exact process text/byte positive %s", async (text) => {
    const f = markdownHost(text);
    expect(Array.from(encoder.encode(exactDecoder.decode(f.state.raw)))).toEqual(Array.from(f.state.raw));
    await f.host.process(f.file, (current) => { expect(current).toBe(text); return current; });
    expect(Array.from(f.state.raw)).toEqual(Array.from(encoder.encode(text))); expect(f.state.active).toBe(f.file);
  });
  it("N1 callback throw propagates without saving or replacing the file", async () => {
    const f = markdownHost(); const cause = new Error("conditional refusal");
    await expect(f.host.process(f.file, () => { throw cause; })).rejects.toBe(cause);
    expect(f.state.saves).toBe(0); expect(f.state.active).toBe(f.file); expect(f.state.text).toBe("old\r\n");
  });
  it("N1 feature detection leaves capability absent while legacy binary reads remain available", async () => {
    const f = markdownHost(); const { process: _process, ...legacy } = f.host;
    const adapter = new ObsidianVaultAdapter(legacy as unknown as Vault);
    expect(Reflect.get(adapter, "activateExistingMarkdownIfUnchanged")).toBeUndefined();
    expect((await adapter.read(notePath, context)).ok).toBe(true); expect(f.state.saves).toBe(0);
  });
  it.each(["﻿old\r\n中文😀", "é\r\n", "old\n"])("N1 applies exact bytes in the same canonical file for %s", async (text) => {
    const f = markdownHost(text); const expected = encoder.encode(text); const proposed = encoder.encode(`${text}next\r\n`);
    expect(await activate(f, expected, proposed)).toMatchObject({ ok: true, value: { path: notePath, activation: "applied" } });
    expect(f.state.active).toBe(f.file); expect(f.file.path).toBe(notePath); expect(Array.from(f.state.raw)).toEqual(Array.from(proposed));
    expect(f.state.saves).toBe(1); expect(f.host.modifyBinary).not.toHaveBeenCalled(); expect(f.host.rename).not.toHaveBeenCalled(); expect(f.host.trash).not.toHaveBeenCalled();
  });
  it("N1 refuses a whole-file external edit inside the callback without saving", async () => {
    const f = markdownHost(); f.state.beforeCallback = () => { f.state.text = "external free bytes\r\n"; f.state.raw = encoder.encode(f.state.text); };
    expect(await activate(f)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.state.saves).toBe(0); expect(f.state.text).toBe("external free bytes\r\n"); expect(f.state.active).toBe(f.file);
  });
  it.each(["replacement", "moved"])("N1 rejects canonical identity %s before callback save", async (mode) => {
    const f = markdownHost(); f.state.beforeCallback = () => { if (mode === "replacement") f.state.active = { ...f.file, stat: { ...f.file.stat } }; else f.file.path = "ob-ebook/notes/moved.md"; };
    expect(await activate(f)).toMatchObject({ ok: false, error: { code: "conflict" } }); expect(f.state.saves).toBe(0);
  });
  it.each(["expected", "proposed"])("N1 rejects invalid UTF-8 %s bytes before process dispatch", async (part) => {
    const f = markdownHost(); const bad = new Uint8Array([0xff]);
    expect(await activate(f, part === "expected" ? bad : encoder.encode("old\r\n"), part === "proposed" ? bad : encoder.encode("new\r\n")))
      .toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.host.process).not.toHaveBeenCalled(); expect(f.state.saves).toBe(0);
  });
  it.each(["bom-stripped", "crlf-normalized", "unpaired-surrogate"])("N1 fails closed for process text %s without a save", async (mode) => {
    const original = mode === "bom-stripped" ? "﻿old\r\n" : mode === "unpaired-surrogate" ? "�" : "old\r\n";
    const f = markdownHost(original); f.state.callbackText = mode === "bom-stripped" ? "old\r\n" : mode === "crlf-normalized" ? "old\n" : "\ud800";
    expect(await activate(f, encoder.encode(original))).toMatchObject({ ok: false, error: { code: mode === "unpaired-surrogate" ? "security-rejected" : "conflict" } });
    expect(f.state.saves).toBe(0); expect(Array.from(f.state.raw)).toEqual(Array.from(encoder.encode(original)));
  });
  it.each(["before-callback", "after-commit"])("N1 retains partial certainty for process failure %s", async (mode) => {
    const f = markdownHost(); const cause = new Error("injected process I/O failure");
    if (mode === "before-callback") f.state.beforeCallback = () => { throw cause; }; else f.state.afterCommit = () => { throw cause; };
    expect(await activate(f)).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: mode === "after-commit", cause } } });
    expect(f.state.saves).toBe(mode === "after-commit" ? 1 : 0); expect(f.state.active).toBe(f.file);
  });
  it("N1 rejects an ambiguous replay of an earlier callback refusal as partial", async () => {
    const f = markdownHost();
    let earlier: unknown;
    f.host.process.mockImplementationOnce(async (_file, transform) => {
      // A failed SDK call may not substitute an earlier refused callback for the latest one.
      try { transform("different text"); } catch (error) { earlier = error; }
      try { transform("still different"); } catch { /* The host lost this callback error. */ }
      throw earlier;
    });
    const result = await activate(f, encoder.encode("old\r\n"), encoder.encode("new\r\n"));
    expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false } } });
    expect(f.host.process).toHaveBeenCalledOnce();
    expect(f.host.readBinary).toHaveBeenCalledOnce();
    expect(f.state.saves).toBe(0);
  });
  it("N1 readback failure retains partial with inspection cause instead of rollback", async () => {
    const f = markdownHost(); const cause = new Error("readback failed"); f.host.readBinary.mockRejectedValueOnce(cause);
    expect(await activate(f)).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false, inspectionError: cause } } });
    expect(f.state.saves).toBe(1); expect(f.state.text).toBe("new\r\n"); expect(f.host.modifyBinary).not.toHaveBeenCalled();
  });
  it("N1 malformed binary readback cannot prove an empty proposed commit", async () => {
    const f = markdownHost(); f.host.readBinary.mockResolvedValueOnce(undefined as unknown as ArrayBuffer);
    expect(await activate(f, encoder.encode("old\r\n"), new Uint8Array())).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false } } });
    expect(f.state.saves).toBe(1); expect(f.state.text).toBe(""); expect(f.host.modifyBinary).not.toHaveBeenCalled();
  });
  it("N1 post-save identity replacement remains partial without claiming the foreign file", async () => {
    const f = markdownHost(); f.state.afterCommit = () => { f.state.active = { ...f.file, stat: { ...f.file.stat } }; };
    expect(await activate(f)).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false } } }); expect(f.state.saves).toBe(1);
  });
  it("N1 invalid process return retains observed commit evidence but stays partial", async () => {
    const f = markdownHost(); f.state.invalidReturn = true;
    expect(await activate(f)).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: true } } }); expect(f.state.saves).toBe(1);
  });
  it("N1 a host skipping the condition callback cannot produce an applied receipt", async () => {
    const f = markdownHost(); f.host.process.mockImplementationOnce(async () => { f.state.text = "new\r\n"; f.state.raw = encoder.encode(f.state.text); f.state.saves += 1; return f.state.text; });
    expect(await activate(f)).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: true } } });
  });
  it("N1 pre-dispatch cancellation makes no process or path lookup", async () => {
    const f = markdownHost(); const controller = new AbortController(); controller.abort();
    expect(await activate(f, undefined, undefined, { ...context, signal: controller.signal })).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.host.process).not.toHaveBeenCalled(); expect(f.host.getAbstractFileByPath).not.toHaveBeenCalled();
  });
  it("N1 cancellation after process entry cannot rewrite a real applied outcome", async () => {
    const f = markdownHost(); const controller = new AbortController(); f.state.beforeCallback = () => { controller.abort(); };
    expect(await activate(f, undefined, undefined, { ...context, signal: controller.signal })).toMatchObject({ ok: true, value: { activation: "applied" } }); expect(f.state.saves).toBe(1);
  });
  it("N1 snapshots bytes and context before the first await", async () => {
    const f = markdownHost(); const expected = encoder.encode("old\r\n"); const proposed = encoder.encode("new\r\n"); const ctx = { ...context };
    f.state.beforeCallback = () => { expected.fill(0); proposed.fill(0); ctx.operationId = "caller mutation"; };
    expect(await activate(f, expected, proposed, ctx)).toMatchObject({ ok: true, operationId: context.operationId, value: { activation: "applied" } }); expect(f.state.text).toBe("new\r\n");
  });
  it.each(["ob-ebook/library/a.epub", "ob-ebook/workspace/books/book.json", "ob-ebook-staging-12345678-1234-4234-8234-123456789abc/notes/proposed.md"])("N1 rejects noncanonical Markdown %s before host I/O", async (path) => {
    const f = markdownHost(); expect(await activate(f, undefined, undefined, context, path)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.host.process).not.toHaveBeenCalled(); expect(f.host.getAbstractFileByPath).not.toHaveBeenCalled();
  });
});

describe("N1B intrinsic ArrayBuffer readback proof", () => {
  it.each(["spoof", "lazy", "proxy"].flatMap((kind) => [false, true].map((invalidReturn) => ({ kind, invalidReturn }))))("N1B rejects $kind buffer evidence with invalidReturn=$invalidReturn", async ({ kind, invalidReturn }) => {
    const f = markdownHost(); let tagGets = 0; let lengthGets = 0;
    const raw = kind === "proxy" ? new Proxy(new ArrayBuffer(0), {}) : kind === "lazy"
      ? Object.defineProperties({}, { [Symbol.toStringTag]: { get: () => { tagGets += 1; return "ArrayBuffer"; } }, length: { get: () => { lengthGets += 1; return 0; } } })
      : { [Symbol.toStringTag]: "ArrayBuffer" };
    f.host.process.mockImplementationOnce(async (_file, fn) => { const value = fn(f.state.text); return invalidReturn ? undefined : value; });
    f.host.readBinary.mockResolvedValueOnce(raw as ArrayBuffer);
    expect(await activate(f, encoder.encode("old\r\n"), new Uint8Array())).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false, inspectionError: expect.anything() } } });
    expect(tagGets).toBe(0); expect(lengthGets).toBe(0); expect(f.state.saves).toBe(0); expect(f.state.text).toBe("old\r\n");
    expect(f.host.modifyBinary).not.toHaveBeenCalled(); expect(f.host.rename).not.toHaveBeenCalled();
  });
  it.each(["empty", "nonempty", "cross-realm-empty", "cross-realm-nonempty"])("N1B accepts genuine %s buffer proof", async (kind) => {
    const f = markdownHost(); const proposed = kind.endsWith("empty") && !kind.endsWith("nonempty") ? new Uint8Array() : encoder.encode("new\r\n");
    const raw = kind.startsWith("cross-realm") ? runInNewContext(`Uint8Array.from(${JSON.stringify(Array.from(proposed))}).buffer`) : Uint8Array.from(proposed).buffer;
    if (kind.startsWith("cross-realm")) expect(raw instanceof ArrayBuffer).toBe(false);
    f.host.readBinary.mockResolvedValueOnce(raw);
    expect(await activate(f, encoder.encode("old\r\n"), proposed)).toMatchObject({ ok: true, value: { path: notePath, activation: "applied" } });
    expect(f.state.saves).toBe(1); expect(Array.from(f.state.raw)).toEqual(Array.from(proposed)); expect(f.state.active).toBe(f.file);
  });
  it("N1B detached buffer is not a valid empty commit proof", async () => {
    const f = markdownHost(); const raw = new ArrayBuffer(0); structuredClone(raw, { transfer: [raw] });
    f.host.process.mockImplementationOnce(async (_file, fn) => fn(f.state.text)); f.host.readBinary.mockResolvedValueOnce(raw);
    expect(await activate(f, encoder.encode("old\r\n"), new Uint8Array())).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false, inspectionError: expect.anything() } } });
    expect(f.state.saves).toBe(0);
  });
});

describe("G4 workspace lookup recovery", () => {
  const path = "ob-ebook/workspace/workspace.json";
  it("returns typed missing when the SDK cannot yet see the marker", async () => {
    const host = { getAbstractFileByPath: vi.fn(() => null), readBinary: vi.fn() };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    expect(await adapter.read(path, context)).toMatchObject({ ok: false, operationId: context.operationId,
      error: { code: "missing", retryable: true, userAction: "retry", message: `V3 file missing: ${path}` } });
    expect(host.readBinary).not.toHaveBeenCalled();
  });
  it("rejects a folder at the marker path instead of calling it a missing file", async () => {
    const host = { getAbstractFileByPath: vi.fn(() => ({ path, children: [] })), readBinary: vi.fn() };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    expect(await adapter.read(path, context)).toMatchObject({ ok: false, error: { code: "security-rejected", retryable: false } });
    expect(host.readBinary).not.toHaveBeenCalled();
  });
  it.each(["lookup", "read"])("preserves genuine %s failures without trusting a thrown error-shaped object", async (phase) => {
    const cause = { code: "missing", retryable: true, message: "untrusted host exception" };
    const host = { getAbstractFileByPath: vi.fn(() => {
      if (phase === "lookup") throw cause;
      return { path, extension: "json", stat: { size: 2 } };
    }), readBinary: vi.fn(async () => { throw cause; }) };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    expect(await adapter.read(path, context)).toMatchObject({ ok: false, error: { code: "failed", retryable: true, cause } });
  });
  it("keeps a delayed marker retry read-only at the actual Store-to-SDK boundary", async () => {
    const root = "Fixture/Reading";
    const markerPath = `${root}/workspace/workspace.json`;
    const marker = { kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 3,
      bookNoteOwnership: "markdown-id-v1", workspaceId: "fixture-workspace", createdAt: "2026-11-20T00:00:00.000Z" };
    type Folder = { path: string; children: Array<Folder | typeof file> };
    const file = { path: markerPath, extension: "json", stat: { size: 2 } };
    const folder = (suffix: string): Folder => ({ path: suffix ? `${root}/${suffix}` : root, children: [] });
    const home = folder(""), workspace = folder("workspace");
    home.children.push(folder("library"), folder("notes"), workspace);
    workspace.children.push(folder("workspace/books"), folder("workspace/states"));
    const folders = new Map([home, workspace, ...home.children, ...workspace.children].map(node => [node.path, node]));
    let visible = false;
    const host = {
      getRoot: vi.fn(() => ({ path: "", children: [] })),
      getAbstractFileByPath: vi.fn((candidate: string) => visible && candidate === markerPath ? file : folders.get(candidate) ?? null),
      readBinary: vi.fn(async () => encoder.encode(JSON.stringify(marker)).buffer),
      createFolder: vi.fn(), createBinary: vi.fn(), modifyBinary: vi.fn(), rename: vi.fn(), trash: vi.fn(),
    };
    const store = new V3WorkspaceStore(new ObsidianVaultAdapter(host as unknown as Vault, undefined, root));
    expect(await store.validateExistingWorkspace(context, marker.workspaceId)).toMatchObject({ ok: false, error: { code: "missing" } });
    expect(host.readBinary).not.toHaveBeenCalled();

    visible = true;
    workspace.children.push(file);
    expect(await store.validateExistingWorkspace(context, marker.workspaceId)).toMatchObject({ ok: true, value: marker });
    expect(host.readBinary).toHaveBeenCalledWith(file);
    for (const write of [host.createFolder, host.createBinary, host.modifyBinary, host.rename, host.trash]) {
      expect(write).not.toHaveBeenCalled();
    }
  });
  it("reads a later-arriving marker without recreating or writing anything", async () => {
    const file = { path, extension: "json", stat: { size: 2 } };
    let visible = false;
    const host = { getAbstractFileByPath: vi.fn(() => visible ? file : null), readBinary: vi.fn(async () => encoder.encode("{}").buffer),
      createBinary: vi.fn(), modifyBinary: vi.fn(), rename: vi.fn(), trash: vi.fn() };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    expect(await adapter.read(path, context)).toMatchObject({ ok: false, error: { code: "missing" } });
    visible = true;
    const read = await adapter.read(path, context);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(ArrayBuffer.isView(read.value)).toBe(true);
      expect(Array.from(read.value)).toEqual(Array.from(encoder.encode("{}")));
    }
    for (const method of [host.createBinary, host.modifyBinary, host.rename, host.trash]) expect(method).not.toHaveBeenCalled();
  });
});

describe("G2 Obsidian byte adapter", () => {
  it("rejects traversal and non-V3 roots before calling the host", async () => {
    const host = { getAbstractFileByPath: vi.fn(), readBinary: vi.fn(), createBinary: vi.fn(), rename: vi.fn(), createFolder: vi.fn() };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    for (const path of ["../secret", "ob-ebook/../secret", "/ob-ebook/library/x.epub", "legacy/x", "ob-ebook/unknown/x"]) {
      const result = await adapter.read(path, context);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("security-rejected");
    }
    expect(host.getAbstractFileByPath).not.toHaveBeenCalled();
    expect(host.readBinary).not.toHaveBeenCalled();
    expect(host.createBinary).not.toHaveBeenCalled();
  });

  it("enumerates direct children and filters non-V3 Vault events", async () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const host = {
      getAbstractFileByPath: vi.fn((path: string) => path === "ob-ebook/workspace/books"
        ? { children: [{ path: "ob-ebook/workspace/books/book-1.json", stat: { size: 2 }, extension: "json" }] } : null),
      on: vi.fn((kind: string, handler: (...args: unknown[]) => void) => { listeners.set(kind, handler); return { kind }; }),
      offref: vi.fn(),
    };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    const files = await adapter.list("ob-ebook/workspace/books", context);
    expect(files.ok && files.value).toEqual([{ path: "ob-ebook/workspace/books/book-1.json", kind: "file" }]);
    const change = vi.fn();
    const unsubscribe = adapter.subscribe(change);
    listeners.get("create")?.({ path: "legacy/old.epub" });
    listeners.get("create")?.({ path: "ob-ebook/library/new.epub" });
    expect(change).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(host.offref).toHaveBeenCalledTimes(4);
  });

  it.each(["rename", "delete", "create", "sibling"] as const)(
    "only revokes marker observers for changes to an ancestor of a nested root (%s)", kind => {
      const folders = ["Books", "Books/Explicit", "Books/Explicit/Reader", "Books/Explicit/Reader/workspace"];
      const root = folders[2], marker = `${root}/workspace/workspace.json`;
      const nodes = new Map<string, object>(folders.map(path => [path, { path, children: [] }]));
      nodes.set(marker, { path: marker, extension: "json", stat: { size: 10, ctime: 1, mtime: 1 } });
      const listeners = new Map<string, Set<(file: { path: string }, old?: string) => void>>();
      type Listener = (file: { path: string }, old?: string) => void;
      const host = {
        getAbstractFileByPath: (path: string) => nodes.get(path) ?? null,
        on(event: string, listener: Listener) {
          const set = listeners.get(event) ?? new Set<Listener>(); set.add(listener); listeners.set(event, set);
          return { set, listener };
        },
        offref({ set, listener }: { set: Set<Listener>; listener: Listener }) { set.delete(listener); },
      };
      const adapter = new ObsidianVaultAdapter(host as unknown as Vault, undefined, root);
      const ordinary = vi.fn(), off = adapter.subscribe(ordinary);
      const watch = watchWorkspaceMarker(adapter);
      expect(watch.current()).toBe(true);
      const emit = (event: string, path: string, old?: string) => {
        for (const callback of listeners.get(event) ?? []) callback({ path }, old);
      };
      if (kind === "rename") {
        emit("rename", "Other", "Books");
        emit("rename", "Books", "Other");
      } else if (kind === "sibling") emit("rename", "Books/Explicit/Reader2", "Book");
      else emit(kind, "Books/Explicit");
      expect(watch.current()).toBe(kind === "sibling");
      expect(ordinary).not.toHaveBeenCalled();
      watch.close(); off();
      expect([...listeners.values()].every(set => set.size === 0)).toBe(true);
    });

  it("pins custom-root restore cleanup selection without granting a write", async () => {
    const root = "Selected/Library";
    const artifact = `${root}/workspace/artifacts/ob-ebook-restore-activation-11111111-2222-4333-8444-555555555555`;
    const markerPath = `${root}/workspace/workspace.json`;
    const member = { path: `${artifact}/settled.json`, extension: "json", stat: { size: 2, ctime: 1, mtime: 1 } };
    const folder = { path: artifact, children: [member] };
    const marker = { ...member, path: markerPath };
    let currentMarker = marker;
    const host = {
      getAbstractFileByPath: vi.fn((path: string) => path === artifact ? folder
        : path === member.path ? member : path === markerPath ? currentMarker : null),
      createBinary: vi.fn(), delete: vi.fn(), trash: vi.fn(), readBinary: vi.fn(),
      adapter: { rmdir: vi.fn() },
    };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault, undefined, root);
    const selected = await adapter.captureRestoreCleanupSelection(artifact, context);
    expect(selected.ok).toBe(true);
    if (!selected.ok) throw new Error(selected.error.message);
    expect(selected.value.current()).toBe(true);
    member.stat.mtime++;
    expect(selected.value.current()).toBe(false);
    member.stat.mtime--;
    currentMarker = { ...marker };
    expect(selected.value.current()).toBe(false);
    for (const op of [host.createBinary, host.delete, host.trash, host.readBinary, host.adapter.rmdir]) {
      expect(op).not.toHaveBeenCalled();
    }
  });

  it("requires a frozen role witness for internal publication without changing the historical staging route", async () => {
    const stage = "ob-ebook-staging-12345678-1234-4234-8234-123456789abc";
    const legacyRole = `${stage}/library`;
    const internalRole = `ob-ebook/workspace/artifacts/${stage}/library`;
    const node = { path: legacyRole, children: [] };
    const host = {
      getAbstractFileByPath: vi.fn((path: string) => path === legacyRole ? node : null),
      rename: vi.fn(async () => undefined),
    };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    expect(await adapter.rename(internalRole, "ob-ebook/library", context)).toMatchObject({ ok: false, error: {
      code: "security-rejected", message: "bootstrap role publication requires its frozen SDK object witness",
    } });
    expect(host.getAbstractFileByPath).not.toHaveBeenCalled();
    expect(host.rename).not.toHaveBeenCalled();
    expect(await adapter.rename(legacyRole, "ob-ebook/library", context)).toMatchObject({ ok: true });
    expect(host.rename).toHaveBeenCalledExactlyOnceWith(node, "ob-ebook/library");
  });

  it("does not permanently delete V3 data without a G2 deletion protocol", async () => {
    const host = { delete: vi.fn(), trash: vi.fn(), getAbstractFileByPath: vi.fn() };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    const result = await adapter.delete("ob-ebook/workspace/books/book-1.json", context);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("unsupported");
    expect(host.delete).not.toHaveBeenCalled();
    expect(host.trash).not.toHaveBeenCalled();
    expect(host.getAbstractFileByPath).not.toHaveBeenCalled();
  });

  it("trashes only generated temporary root folders and reports host failure", async () => {
    const folder = { path: "ob-ebook-staging-12345678-1234-4234-8234-123456789abc", children: [] };
    const host = { getAbstractFileByPath: vi.fn(() => folder), delete: vi.fn(), trash: vi.fn(async () => undefined) };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    for (const path of ["ob-ebook", "ob-ebook-archive", "ob-ebook/workspace/books/book-1.json",
      `${folder.path}/library`, "ob-ebook-staging-fake"]) {
      expect(await adapter.cleanupTemporaryRoot(path, context)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    }
    expect(host.getAbstractFileByPath).not.toHaveBeenCalled();
    expect((await adapter.cleanupTemporaryRoot(folder.path, context)).ok).toBe(true);
    expect(host.trash).toHaveBeenCalledWith(folder, false);
    const failure = new Error("trash unavailable");
    host.trash.mockRejectedValueOnce(failure);
    expect(await adapter.cleanupTemporaryRoot(folder.path, context)).toMatchObject({ ok: false, error: { cause: failure } });
    expect(host.delete).not.toHaveBeenCalled();
  });

  it("rejects a foreign verification receipt before considering late cancellation at create", async () => {
    const host = { getAbstractFileByPath: vi.fn(() => null), createBinary: vi.fn() };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    const path = "ob-ebook/library/fixture.epub";
    const isCurrent = vi.fn(() => true);
    for (const foreign of [true, false]) {
      const controller = new AbortController();
      const ctx = { ...context, signal: controller.signal };
      const verify = vi.fn(async () => {
        controller.abort();
        return okResult(foreign ? "foreign-operation" : ctx.operationId, undefined);
      });
      const result = await adapter.create(path, Uint8Array.of(1), ctx, isCurrent, verify);
      expect(result).toMatchObject({ ok: false, operationId: ctx.operationId,
        error: { code: foreign ? "security-rejected" : "stale" } });
      expect(verify).toHaveBeenCalledOnce();
    }
    expect(isCurrent).not.toHaveBeenCalled();
    expect(host.createBinary).not.toHaveBeenCalled();
  });

  it("uses Vault binary methods and preserves host errors in Result.cause", async () => {
    const file = { path: "ob-ebook/library/a.epub", extension: "epub", stat: { size: 3 } };
    const host = {
      getAbstractFileByPath: vi.fn(() => file),
      readBinary: vi.fn(async () => new Uint8Array([0, 255, 1]).buffer),
      createBinary: vi.fn(async () => file),
      modifyBinary: vi.fn(async () => undefined),
    };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    const read = await adapter.read(file.path, context);
    expect(read.ok && [...read.value]).toEqual([0, 255, 1]);
    expect((await adapter.create(file.path, new Uint8Array([255]), context)).ok).toBe(true);
    expect(host.createBinary).toHaveBeenCalledWith(file.path, new Uint8Array([255]).buffer);
    const thrown = new Error("disk unavailable");
    host.readBinary.mockRejectedValueOnce(thrown);
    const failed = await adapter.read(file.path, context);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.cause).toBe(thrown);
  });
});
