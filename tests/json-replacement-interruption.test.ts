import { describe, expect, it, vi } from "vitest";
import { createDomainError, type Result } from "../src/data/contracts";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import type { Vault } from "obsidian";
import { readerDataCommandForIntent } from "../src/data/reader-data-contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { V3_ARTIFACTS } from "../src/data/v3-paths";
import { createG4RuntimeFixture, g4FixtureContext } from "./helpers/g4-runtime-fixtures";

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}

async function interrupted(kind: "books" | "states") {
  const f = await createG4RuntimeFixture("normal", 2);
  const path = `ob-ebook/workspace/${kind}/${f.bookId}.json`;
  const beforeState = value(await f.store.readState(f.bookId, g4FixtureContext(f.bookId)));
  const context = g4FixtureContext(f.bookId);
  if (kind === "states") {
    // A former state replacement is compatibility input only. Ordinary state updates no longer make .old files.
    const original = f.vault.files.get(path);
    if (!original) throw new Error("expected disposable fixture state");
    const root = `ob-ebook-staging-${crypto.randomUUID()}`;
    for (const directory of [root, `${root}/workspace`, `${root}/workspace/states`]) f.vault.dirs.add(directory);
    f.vault.files.delete(path);
    f.vault.files.set(`${root}/workspace/states/${f.bookId}.json.old`, original.slice());
    f.vault.calls.length = 0;
    return { ...f, context, path, store: new V3WorkspaceStore(f.vault), beforeState };
  }
  let cutOff = false;
  f.vault.hook = (call, phase) => {
    if (cutOff) return createDomainError("failed", { message: "old instance cannot perform I/O after interruption" });
    if (call.method === "rename" && call.path === path && call.next?.endsWith(".old") && phase === "after") {
      cutOff = true;
      return createDomainError("failed", { message: "interrupted after canonical moved to backup" });
    }
  };
  const result = await f.store.writeBook({ bookId: f.bookId, precondition: { kind: "update", expectedRevision: f.book.revision },
    expectedDocument: f.book, payload: { ...f.book, revision: f.book.revision + 1, updatedAt: new Date().toISOString() } }, context);
  expect(cutOff).toBe(true);
  expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
  expect(f.vault.files.has(path)).toBe(false);
  f.vault.hook = undefined;
  const store = new V3WorkspaceStore(f.vault);
  return { ...f, context, path, store, beforeState };
}

describe("G5 interrupted JSON replacement discovery", () => {
  it.each(["books", "states"] as const)("does not validate %s vacancy as a healthy empty result in a new instance", async (kind) => {
    const f = await interrupted(kind);
    const initialized = value(await f.store.validateOrInitialize(g4FixtureContext()));
    expect(initialized.jsonReplacements).toEqual(expect.arrayContaining([expect.objectContaining({ bookId: f.bookId, kind,
      canonicalPath: f.path, reason: "canonical-missing" })]));
    const read = kind === "books" ? await f.store.readBook(f.bookId, f.context) : await f.store.readState(f.bookId, f.context);
    expect(read).toMatchObject({ ok: false, error: { code: "partial", cause: { kind: "json-replacement-interrupted" } } });
    expect((await f.store.readBook(f.otherBookId, g4FixtureContext(f.otherBookId))).ok).toBe(true);
    expect((await f.store.readState(f.otherBookId, g4FixtureContext(f.otherBookId))).ok).toBe(true);
  });

  it.each(["books", "states"] as const)("refuses to recreate %s over an interrupted replacement and preserves every retained byte", async (kind) => {
    const f = await interrupted(kind);
    value(await f.store.validateOrInitialize(g4FixtureContext()));
    const before = [...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)]);
    f.vault.calls.length = 0;
    const recreated = kind === "states"
      ? await f.store.writeState({ bookId: f.bookId, precondition: { kind: "create" },
        payload: { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: f.bookId, revision: 0 } }, f.context)
      : await f.store.writeBook({ bookId: f.bookId, precondition: { kind: "create" }, payload: { ...f.book, revision: 0, annotations: [] } }, f.context);
    expect(recreated).toMatchObject({ ok: false, error: { code: "partial", cause: { kind: "json-replacement-interrupted" } } });
    expect([...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)])).toEqual(before);
    expect(f.vault.calls.some((call) => ["mkdir", "create", "write", "rename", "cleanup", "delete"].includes(call.method))).toBe(false);
  });

  it("inspects retained names without reading or adopting old/candidate/numeric-copy bytes", async () => {
    const f = await interrupted("states");
    value(await f.store.validateOrInitialize(g4FixtureContext()));
    const backup = [...f.vault.files.keys()].find((path) => path.endsWith(`/workspace/states/${f.bookId}.json.old`))!;
    f.vault.files.set(backup, new TextEncoder().encode("unknown retained old JSON; never parse or promote"));
    f.vault.files.set(`ob-ebook/workspace/states/${f.bookId} 1.json`, new TextEncoder().encode("private duplicate"));
    const before = [...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)]);
    f.vault.calls.length = 0;
    const inspected = value(await f.store.queryJsonReplacements(f.context));
    expect(inspected.replacements).toEqual([expect.objectContaining({ bookId: f.bookId, backupPath: backup })]);
    expect([...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)])).toEqual(before);
    expect(f.vault.calls.some((call) => call.method === "read" && (call.path.startsWith("ob-ebook-staging-") || call.path.endsWith(" 1.json")))).toBe(false);
    expect(f.vault.calls.some((call) => ["mkdir", "create", "write", "rename", "cleanup", "delete"].includes(call.method))).toBe(false);
  });

  it("does not block healthy canonical state or clean an unrelated retained backup", async () => {
    const f = await createG4RuntimeFixture("normal", 2);
    const context = g4FixtureContext(f.bookId);
    const state = value(await f.store.readState(f.bookId, context));
    const stage = "ob-ebook-staging-12345678-1234-4234-8234-123456789abc";
    for (const path of [stage, `${stage}/workspace`, `${stage}/workspace/states`]) f.vault.dirs.add(path);
    const retainedPath = `${stage}/workspace/states/${f.bookId}.json.old`;
    const retained = new TextEncoder().encode("foreign retained bytes"); f.vault.files.set(retainedPath, retained);
    expect(value(await f.store.queryJsonReplacements(context)).replacements).toEqual([]);
    expect((await f.store.writeState({ bookId: f.bookId, precondition: { kind: "update", expectedRevision: Number(state.revision) },
      expectedSource: f.book.source, expectedState: state, payload: { ...state, revision: Number(state.revision) + 1 } }, context)).ok).toBe(true);
    expect(Array.from(f.vault.files.get(retainedPath)!)).toEqual(Array.from(retained));
    expect(value(await f.store.queryJsonReplacements(context)).replacements).toEqual([]);
  });

  it.each(["error", "throw", "missing"])("does not turn failed staging inspection (%s) into permission to create zero state", async (mode) => {
    const f = await interrupted("states");
    value(await f.store.validateOrInitialize(g4FixtureContext()));
    f.vault.hook = (call, phase) => {
      if (call.method === "json-roots" && phase === "before") {
        if (mode === "throw") throw new Error("unavailable root observation");
        return createDomainError(mode === "missing" ? "missing" : "failed");
      }
    };
    f.vault.calls.length = 0;
    expect(await f.store.writeState({ bookId: f.bookId, precondition: { kind: "create" },
      payload: { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: f.bookId, revision: 0 } }, f.context))
      .toMatchObject({ ok: false, error: { code: "failed" } });
    expect(f.vault.calls.some((call) => ["mkdir", "create", "write", "rename", "cleanup", "delete"].includes(call.method))).toBe(false);
  });

  it("keeps existing books readable without a discovery capability but refuses unproved first creation", async () => {
    const f = await createG4RuntimeFixture("normal", 2);
    Object.defineProperty(f.vault, "listJsonStagingRoots", { value: undefined });
    const store = new V3WorkspaceStore(f.vault);
    expect(value(await store.validateOrInitialize(g4FixtureContext()))).toMatchObject({ jsonInspectionError: "unsupported" });
    expect((await store.readBook(f.bookId, g4FixtureContext(f.bookId))).ok).toBe(true);
    f.vault.files.delete(`ob-ebook/workspace/states/${f.bookId}.json`);
    f.vault.calls.length = 0;
    expect(await store.writeState({ bookId: f.bookId, precondition: { kind: "create" },
      payload: { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: f.bookId, revision: 0 } }, g4FixtureContext(f.bookId)))
      .toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(f.vault.calls.some((call) => ["mkdir", "create", "write", "rename", "cleanup", "delete"].includes(call.method))).toBe(false);
  });

  it("waits for an accepted book update rather than diagnosing its live rename window as a crash", async () => {
    const f = await createG4RuntimeFixture("normal", 2);
    let entered!: () => void; let release!: () => void;
    const paused = new Promise<void>((resolve) => { entered = resolve; });
    const resumed = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && call.method === "rename" && call.path === `ob-ebook/workspace/books/${f.bookId}.json` && phase === "after") {
        held = true; entered(); await resumed;
      }
    };
    const mutation = f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId, annotationId: f.annotationId,
      expectedRevision: f.book.revision, color: "green" }), g4FixtureContext(f.bookId));
    await paused;
    const offset = f.vault.calls.length;
    let finished = false;
    const inspected = f.service.queryJsonReplacements!(g4FixtureContext()).then((result) => { finished = true; return result; });
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(f.vault.calls.slice(offset).some((call) => call.method === "json-roots")).toBe(false);
    release(); expect((await mutation).ok).toBe(true);
    expect(await inspected).toMatchObject({ ok: true, value: { replacements: [] } });
  });

  it.each(["state", "notes"] as const)("does not invalidate read-only JSON inspection when Home hydrates %s", async kind => {
    const f = await createG4RuntimeFixture("normal", 2);
    let entered!: () => void; let release!: () => void;
    const paused = new Promise<void>(resolve => { entered = resolve; });
    const resumed = new Promise<void>(resolve => { release = resolve; });
    let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && call.method === "json-roots" && phase === "before") { held = true; entered(); await resumed; }
    };
    const before = [...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)]);
    f.vault.calls.length = 0;
    const inspected = f.service.queryJsonReplacements!(g4FixtureContext());
    await paused;
    const hydrated = kind === "state" ? await f.service.loadReadingState(f.bookId, g4FixtureContext(f.bookId))
      : await f.service.queryBook!(f.bookId, g4FixtureContext(f.bookId));
    expect(hydrated.ok).toBe(true);
    release();
    expect(await inspected).toMatchObject({ ok: true, value: { replacements: [] } });
    expect(await f.service.queryJsonReplacements!(g4FixtureContext())).toMatchObject({ ok: true, value: { replacements: [] } });
    expect([...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)])).toEqual(before);
    expect(f.vault.calls.some(call => ["mkdir", "create", "write", "rename", "activate", "cleanup", "delete"].includes(call.method))).toBe(false);
  });

  it("refuses an inventory whose observation overlaps a newly admitted book operation", async () => {
    const f = await createG4RuntimeFixture("normal", 2);
    let entered!: () => void; let release!: () => void;
    const paused = new Promise<void>((resolve) => { entered = resolve; });
    const resumed = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && call.method === "json-roots" && phase === "before") { held = true; entered(); await resumed; }
    };
    const scans = vi.spyOn(f.store, "queryJsonReplacements");
    const inspected = f.service.queryJsonReplacements!(g4FixtureContext());
    await paused;
    expect((await f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId, annotationId: f.annotationId,
      expectedRevision: f.book.revision, color: "green" }), g4FixtureContext(f.bookId))).ok).toBe(true);
    release();
    expect(await inspected).toMatchObject({ ok: false, error: { code: "conflict",
      message: "Book activity changed during JSON interruption inspection" } });
    expect(scans).toHaveBeenCalledOnce(); // An invalid observation is not silently retried or adopted.
    expect(await f.service.queryJsonReplacements!(g4FixtureContext())).toMatchObject({ ok: true, value: { replacements: [] } });
    expect(scans).toHaveBeenCalledTimes(2);
  });

  it.each(["before", "during"] as const)("fences a potential import admitted %s the JSON observation", async when => {
    const f = await createG4RuntimeFixture("normal", 2);
    let entered!: () => void; let release!: () => void;
    const paused = new Promise<void>(resolve => { entered = resolve; });
    const resumed = new Promise<void>(resolve => { release = resolve; });
    const scans = vi.spyOn(f.store, "queryJsonReplacements");
    const input = { bytes: f.vault.files.get(`ob-ebook/${f.book.source.path}`)!.slice(), fileName: "existing.epub" };
    let inspected: ReturnType<NonNullable<typeof f.service.queryJsonReplacements>>;
    let importing: ReturnType<typeof f.service.importBook>;
    if (when === "before") {
      const query = f.store.queryImports.bind(f.store);
      vi.spyOn(f.store, "queryImports").mockImplementationOnce(async context => { entered(); await resumed; return query(context); });
      importing = f.service.importBook(input, g4FixtureContext());
      await paused;
      inspected = f.service.queryJsonReplacements!(g4FixtureContext());
      await Promise.resolve();
      expect(scans).not.toHaveBeenCalled();
      release();
      expect(await importing).toMatchObject({ ok: true, value: { kind: "duplicate-source" } });
      expect(await inspected).toMatchObject({ ok: true, value: { replacements: [] } });
    } else {
      let held = false;
      f.vault.hook = async (call, phase) => {
        if (!held && call.method === "json-roots" && phase === "before") { held = true; entered(); await resumed; }
      };
      inspected = f.service.queryJsonReplacements!(g4FixtureContext());
      await paused;
      importing = f.service.importBook(input, g4FixtureContext());
      expect(await importing).toMatchObject({ ok: true, value: { kind: "duplicate-source" } });
      release();
      expect(await inspected).toMatchObject({ ok: false, error: { code: "conflict" } });
    }
    expect(scans).toHaveBeenCalledOnce();
  });

  it("does not turn read-only hydration of a retained state vacancy into available state", async () => {
    const f = await interrupted("states");
    const before = [...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)]);
    f.vault.calls.length = 0;
    const [inspected, hydrated] = await Promise.all([
      f.service.queryJsonReplacements!(g4FixtureContext()),
      f.service.loadReadingState(f.bookId, g4FixtureContext(f.bookId)),
    ]);
    expect(inspected).toMatchObject({ ok: true, value: { replacements: [expect.objectContaining({ bookId: f.bookId, kind: "states" })] } });
    expect(hydrated).toMatchObject({ ok: false, error: { code: "partial", cause: { kind: "json-replacement-interrupted" } } });
    expect(f.vault.files.has(f.path)).toBe(false);
    expect([...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)])).toEqual(before);
    expect(f.vault.calls.some(call => ["mkdir", "create", "write", "rename", "activate", "cleanup", "delete"].includes(call.method))).toBe(false);
  });

  it.each(["abort", "dispose"] as const)("does not publish a fresh-looking JSON inventory after %s during inspection", async stop => {
    const f = await createG4RuntimeFixture("normal", 2);
    let entered!: () => void; let release!: () => void;
    const paused = new Promise<void>(resolve => { entered = resolve; });
    const resumed = new Promise<void>(resolve => { release = resolve; });
    let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && call.method === "json-roots" && phase === "before") { held = true; entered(); await resumed; }
    };
    const controller = new AbortController();
    const inspected = f.service.queryJsonReplacements!({ ...g4FixtureContext(), signal: controller.signal });
    await paused;
    if (stop === "abort") controller.abort();
    else f.service.dispose!();
    release();
    expect(await inspected).toMatchObject({ ok: false, error: { code: "cancelled" } });
  });

  it("rechecks a BookDocument create after staging when retained backup evidence arrives late", async () => {
    const f = await createG4RuntimeFixture("normal", 2);
    const canonical = `ob-ebook/workspace/books/${f.bookId}.json`;
    const original = f.vault.files.get(canonical)!.slice(); f.vault.files.delete(canonical);
    // This disposable fixture must start without old replacement evidence. Hosts lacking safe file
    // retirement now intentionally retain prior fixture writes; those would correctly block earlier.
    for (const path of [...f.vault.files.keys()]) if ((path.startsWith("ob-ebook-staging-")
      || path.startsWith(`${V3_ARTIFACTS}/ob-ebook-staging-`)) && path.endsWith(`/workspace/books/${f.bookId}.json.old`)) f.vault.files.delete(path);
    const root = `${V3_ARTIFACTS}/ob-ebook-staging-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
    f.vault.dirs.add(V3_ARTIFACTS);
    let arrived = false;
    f.vault.hook = (call, phase) => {
      if (!arrived && call.method === "create" && call.path.endsWith(`/workspace/books/${f.bookId}.json`) && phase === "after") {
        arrived = true;
        for (const path of [root, `${root}/workspace`, `${root}/workspace/books`]) f.vault.dirs.add(path);
        f.vault.files.set(`${root}/workspace/books/${f.bookId}.json.old`, original.slice());
      }
    };
    f.vault.calls.length = 0;
    expect(await f.store.writeBook({ bookId: f.bookId, precondition: { kind: "create" }, payload: { ...f.book, revision: 0, annotations: [] } }, g4FixtureContext(f.bookId)))
      .toMatchObject({ ok: false, error: { code: "partial", cause: { kind: "json-replacement-interrupted" } } });
    expect(arrived).toBe(true); expect(f.vault.files.has(canonical)).toBe(false);
    expect(Array.from(f.vault.files.get(`${root}/workspace/books/${f.bookId}.json.old`)!)).toEqual(Array.from(original));
    expect(f.vault.calls.some((call) => call.method === "rename" && call.next === canonical)).toBe(false);
  });

  it("narrows discovery to generated legacy/internal direct-child names without reading unrelated contents", async () => {
    const stage = "ob-ebook-staging-12345678-1234-4234-8234-123456789abc", internal = `${V3_ARTIFACTS}/${stage}`;
    const support = { path: V3_ARTIFACTS, children: [
      { path: internal, children: [] }, { path: `${V3_ARTIFACTS}/ob-ebook-staging-import-12345678-1234-4234-8234-123456789abc`, children: [] },
      { path: `${V3_ARTIFACTS}/ob-ebook-staging-not-a-uuid`, children: [] },
    ] };
    const host = { getRoot: vi.fn(() => ({ children: [
      { path: stage, children: [] }, { path: `${stage}/workspace`, children: [] },
      { path: "ob-ebook-staging-import-12345678-1234-4234-8234-123456789abc", children: [] },
      { path: "ob-ebook-staging-not-a-uuid", children: [] }, { path: "legacy", children: [] },
    ] })), getAbstractFileByPath: vi.fn((path: string) => path === V3_ARTIFACTS ? support : null), readBinary: vi.fn() };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    expect(value(await adapter.listJsonStagingRoots(g4FixtureContext()))).toEqual([
      { path: stage, kind: "folder" }, { path: internal, kind: "folder" },
    ]);
    expect(host.readBinary).not.toHaveBeenCalled();
    expect(host.getAbstractFileByPath).toHaveBeenCalledExactlyOnceWith(V3_ARTIFACTS);
    const cancelled = new AbortController(); cancelled.abort(); host.getRoot.mockClear(); host.getAbstractFileByPath.mockClear();
    expect(await adapter.listJsonStagingRoots({ ...g4FixtureContext(), signal: cancelled.signal })).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(host.getRoot).not.toHaveBeenCalled(); expect(host.getAbstractFileByPath).not.toHaveBeenCalled();
  });

  it("refuses an ambiguous staging basename before inspecting either root", async () => {
    const f = await createG4RuntimeFixture("normal", 2);
    const legacy = "ob-ebook-staging-12345678-1234-4234-8234-123456789abc";
    const internal = `${V3_ARTIFACTS}/${legacy}`;
    f.vault.dirs.add(legacy);
    f.vault.dirs.add(internal);
    f.vault.calls.length = 0;
    expect(await f.store.queryJsonReplacements(g4FixtureContext(f.bookId))).toMatchObject({
      ok: false, error: { code: "conflict", message: "ambiguous JSON staging identity across artifact layouts" },
    });
    expect(f.vault.calls.some(call => [legacy, internal].some(root => call.path === root || call.path.startsWith(`${root}/`)))).toBe(false);
    expect(f.vault.calls.every(call => ["json-roots", "list", "read", "exists"].includes(call.method))).toBe(true);
  });
});
