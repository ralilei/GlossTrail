import { afterEach, describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult } from "../src/data/contracts";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT, artifactRootForPath } from "../src/data/v3-paths";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const id = "12345678-1234-4234-8234-123456789abc", source = "library/fixture.epub", enc = new TextEncoder();
const state = { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: id, revision: 0 } as const;
const stamp = "2026-11-27T00:00:00.000Z";
const disks: ReturnType<typeof retirementDiskVault>[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const disk of disks.splice(0)) disk.dispose(); });

async function fixture(kind: "state" | "source") {
  const disk = retirementDiskVault({ desktopApp: true, observedRm: true }); disks.push(disk);
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map(dir => `${V3_ROOT}/${dir}`)]) disk.mkdir(path);
  disk.write(V3_MARKER, enc.encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1,
    workspaceId: "candidate-tests", createdAt: stamp })));
  const abort = new AbortController(), ctx = { bookId: id, generation: 0, operationId: crypto.randomUUID(), signal: abort.signal };
  const store = new V3WorkspaceStore(disk.adapter);
  const ready = await store.validateExistingWorkspace({ operationId: crypto.randomUUID(), generation: 0, signal: ctx.signal });
  expect(ready, JSON.stringify(ready)).toMatchObject({ ok: true });
  const canonical = kind === "state" ? `${V3_ROOT}/workspace/states/${id}.json` : `${V3_ROOT}/${source}`;
  const bytes = enc.encode(kind === "state" ? JSON.stringify(state) : "synthetic EPUB payload");
  const publish = () => kind === "state" ? store.writeState({ bookId: id, precondition: { kind: "create" }, payload: state }, ctx)
    : store.stageSource({ source: { sourceId: id, relativePath: source, format: "epub" }, metadata: { title: "Fixture", authors: [], format: "epub" }, bytes }, ctx);
  return { disk, ctx, abort, store, canonical, bytes, publish };
}

describe.each(["state", "source"] as const)("managed first publication: %s", kind => {
  it("publishes exact bytes and retires only the consumed empty skeleton", async () => {
    const f = await fixture(kind);
    const result = await f.publish(); expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { cleanup: { status: "retired" } } });
    expect([...f.disk.read(f.canonical)]).toEqual([...f.bytes]);
    expect(f.disk.lookup(V3_ARTIFACTS).children).toHaveLength(0);
    expect(f.disk.measure().trashBytes).toBe(0);
  });
  it.each(["last-read", "same-bytes", "event", "committed"] as const)(
    "guards workspace identity all the way through candidate rename (%s)", async when => {
      const f = await fixture(kind), { disk } = f;
      const read = disk.adapter.read.bind(disk.adapter);
      const rename = disk.adapter.rename.bind(disk.adapter);
      const header = disk.read(V3_MARKER);
      const listeners = disk.listenerCount();
      let candidate = "", switched = false;
      vi.spyOn(disk.adapter, "read").mockImplementation(async (path, ctx) => {
        const reply = await read(path, ctx);
        if (reply.ok && when === "last-read" && path.includes("/workspace/artifacts/") && path.endsWith(kind === "state" ? ".json" : ".epub") && !switched) {
          switched = true;
          disk.write(V3_MARKER, enc.encode(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(header)), workspaceId: "another" })));
        }
        return reply;
      });
      vi.spyOn(disk.adapter, "rename").mockImplementation(async (from, to, ctx, guarded, current) => {
        if (to !== f.canonical) return rename(from, to, ctx, guarded, current);
        candidate = from;
        // The SDK adapter verifies its parents asynchronously. Change the workspace
        // while that check is pending, after the Store sent its final observation.
        const pending = rename(from, to, ctx, guarded, current);
        if (when === "same-bytes") { disk.replaceIdentity(V3_MARKER, header); switched = true; }
        if (when === "event") { disk.emit("modify", disk.lookup(V3_MARKER)); switched = true; }
        const result = await pending;
        if (when === "committed" && result.ok) { disk.emit("modify", disk.lookup(V3_MARKER)); switched = true; }
        return result;
      });
      const result = await f.publish();
      expect(switched).toBe(true);
      expect(disk.listenerCount()).toBe(listeners);
      expect(result.ok).toBe(false);
      if (when === "committed") {
        expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
        expect([...disk.read(f.canonical)]).toEqual([...f.bytes]);
        expect(disk.exists(artifactRootForPath(candidate)!)).toBe(true);
      } else {
        expect(disk.exists(f.canonical)).toBe(false);
        expect(disk.calls.filter(c => c.method === "rename")).toHaveLength(0);
        if (when !== "last-read") expect([...disk.read(candidate)]).toEqual([...f.bytes]);
      }
    });
  it("does not publish a byte-identical replacement of its candidate", async () => {
    const f = await fixture(kind), rename = f.disk.adapter.rename.bind(f.disk.adapter); let candidate = "";
    vi.spyOn(f.disk.adapter, "rename").mockImplementation((from, to, ctx, guard, current) => {
      if (to === f.canonical) { candidate = from; f.disk.replaceIdentity(from, f.bytes); }
      return rename(from, to, ctx, guard, current);
    });
    expect(await f.publish()).toMatchObject({ ok: false }); expect(candidate).not.toBe("");
    expect([...f.disk.read(candidate)]).toEqual([...f.bytes]); expect(f.disk.exists(f.canonical)).toBe(false);
  });
  it.each(["abort", "foreign", "lost-reply"] as const)("keeps evidence when %s follows dispatch without replay", async mode => {
    const f = await fixture(kind), rename = f.disk.adapter.rename.bind(f.disk.adapter); let root = "", moves = 0;
    vi.spyOn(f.disk.adapter, "rename").mockImplementation(async (from, to, ctx, guard, current) => {
      const result = await rename(from, to, ctx, guard, current);
      if (to === f.canonical && result.ok) {
        root = artifactRootForPath(from)!; moves++;
        if (mode === "abort") f.abort.abort();
        if (mode === "foreign") f.disk.write(`${root}/foreign.txt`, enc.encode("external"));
        if (mode === "lost-reply") return errorResult(ctx.operationId, createDomainError("failed"));
      }
      return result;
    });
    const result = await f.publish(); expect(moves).toBe(1);
    expect(result).toMatchObject(mode === "lost-reply" ? { ok: false, error: { code: "partial" } }
      : { ok: true, value: { cleanup: { status: "retained" } } });
    expect(f.disk.exists(root)).toBe(true); expect([...f.disk.read(f.canonical)]).toEqual([...f.bytes]);
    if (mode === "foreign") expect([...f.disk.read(`${root}/foreign.txt`)]).toEqual([...enc.encode("external")]);
    expect(f.disk.measure().trashBytes).toBe(0);
  });
});

it.each(["same-bytes", "modified", "parent", "adapter", "committed"] as const)(
  "keeps the state SDK callback bound to the opening workspace (%s)", async when => {
    const f = await fixture("state"); expect(await f.publish()).toMatchObject({ ok: true });
    const { disk, ctx } = f;
    const identity = { path: source, sha256: "a".repeat(64), byteSize: 7 };
    disk.write(`${V3_ROOT}/workspace/books/${id}.json`, enc.encode(JSON.stringify({ kind: "ob-ebook-book", schemaVersion: 1,
      bookId: id, revision: 0, metadata: { title: "Fixture", authors: [], format: "epub" }, source: identity,
      note: { path: "notes/fixture.md", format: "reading-notes-v3" }, annotations: [], createdAt: stamp, updatedAt: stamp })));
    const header = disk.read(V3_MARKER), offset = disk.calls.length, before = disk.listenerCount();
    const process = disk.host.process.bind(disk.host);
    const sdk = vi.spyOn(disk.host, "process").mockImplementation(async (file, transform) => {
      if (when === "same-bytes") disk.replaceIdentity(V3_MARKER, header);
      if (when === "modified") disk.write(V3_MARKER, enc.encode(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(header)), workspaceId: "other" })));
      if (when === "parent") disk.replaceDirectoryIndex(`${V3_ROOT}/workspace`);
      if (when === "adapter") disk.host.adapter = { ...disk.host.adapter };
      const next = await process(file, transform);
      if (when === "committed") disk.emit("modify", disk.lookup(V3_MARKER));
      return next;
    });
    const result = await f.store.writeState({ bookId: id, precondition: { kind: "update", expectedRevision: 0 },
      expectedState: state, expectedSource: identity, payload: { ...state, revision: 1 } }, ctx);
    expect(sdk).toHaveBeenCalledOnce();
    expect(disk.listenerCount()).toBe(before);
    expect(disk.calls.slice(offset).filter(call => call.method === "process")).toHaveLength(when === "committed" ? 1 : 0);
    expect(JSON.parse(new TextDecoder().decode(disk.read(f.canonical))).revision).toBe(when === "committed" ? 1 : 0);
    expect(result).toMatchObject({ ok: false, error: { code: when === "committed" ? "partial" : "stale" } });
  });

it("releases previously registered SDK listeners if acquiring a write observation fails halfway", async () => {
  const f = await fixture("state");
  const before = f.disk.listenerCount();
  const on = f.disk.host.on.bind(f.disk.host);
  vi.spyOn(f.disk.host, "on").mockImplementation((event, listener) => {
    if (event === "rename") throw new Error("subscription unavailable");
    return on(event, listener);
  });
  const result = await f.publish();
  expect(result.ok).toBe(false);
  expect(f.disk.listenerCount()).toBe(before);
  expect(f.disk.exists(f.canonical)).toBe(false);
  expect(f.disk.exists(V3_ARTIFACTS)).toBe(false);
});

it("drops an old resume if only the SDK Book object changes while the callback is queued", async () => {
  const f = await fixture("state"); expect(await f.publish()).toMatchObject({ ok: true });
  const identity = { path: source, sha256: "a".repeat(64), byteSize: 7 };
  const bookPath = `${V3_ROOT}/workspace/books/${id}.json`;
  const book = { kind: "ob-ebook-book", schemaVersion: 1, bookId: id, revision: 0,
    metadata: { title: "Fixture", authors: [], format: "epub" }, source: identity,
    note: { path: "notes/fixture.md", format: "reading-notes-v3" }, annotations: [], createdAt: stamp, updatedAt: stamp };
  f.disk.write(bookPath, enc.encode(JSON.stringify(book)));
  const old = f.disk.read(f.canonical);
  const process = f.disk.host.process.bind(f.disk.host);
  const sdk = vi.spyOn(f.disk.host, "process").mockImplementation(async (file, transform) => {
    f.disk.replaceIdentity(bookPath, enc.encode(JSON.stringify({ ...book, source: { ...identity, sha256: "b".repeat(64) } })));
    return process(file, transform);
  });
  const result = await f.store.writeState({ bookId: id, precondition: { kind: "update", expectedRevision: 0 },
    expectedState: state, expectedSource: identity, payload: { ...state, revision: 1 } }, f.ctx);
  expect(sdk).toHaveBeenCalledOnce();
  expect([...f.disk.read(f.canonical)]).toEqual([...old]);
  expect(result).toMatchObject({ ok: false, error: { code: "stale" } });
  expect(f.disk.listenerCount()).toBe(0);
});

it("ordinary saves update only the canonical state, without allocating more working copies", async () => {
  const f = await fixture("state"); expect(await f.publish()).toMatchObject({ ok: true });
  const identity = { path: source, sha256: "a".repeat(64), byteSize: 7 };
  f.disk.write(`${V3_ROOT}/workspace/books/${id}.json`, enc.encode(JSON.stringify({ kind: "ob-ebook-book", schemaVersion: 1,
    bookId: id, revision: 0, metadata: { title: "Fixture", authors: [], format: "epub" }, source: identity,
    note: { path: "notes/fixture.md", format: "reading-notes-v3" }, annotations: [], createdAt: stamp, updatedAt: stamp })));
  const offset = f.disk.calls.length;
  for (let revision = 1; revision <= 20; revision++) {
    expect(await f.store.writeState({ bookId: id, precondition: { kind: "update", expectedRevision: revision - 1 },
      expectedState: { ...state, revision: revision - 1 }, expectedSource: identity, payload: { ...state, revision } }, f.ctx)).toMatchObject({ ok: true });
  }
  expect(f.disk.calls.slice(offset).filter(c => ["create", "mkdir", "rename", "delete", "trash", "retire-file"].includes(c.method))).toEqual([]);
  expect(f.disk.lookup(V3_ARTIFACTS).children).toHaveLength(0);
  expect(JSON.parse(new TextDecoder().decode(f.disk.read(f.canonical))).revision).toBe(20);
});
