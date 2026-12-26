import { afterEach, describe, expect, it } from "vitest";
import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { createEmptyBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { okResult } from "../src/data/contracts";
import { openNoteClaimHandoff } from "../src/data/workspace-artifacts-note-rename";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { watchWorkspaceMarker } from "../src/data/workspace-marker-guard";
import { artifactRootForPath, V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";
import { type BookDocumentV3 } from "../src/data/v3-models";

const disks: ReturnType<typeof retirementDiskVault>[] = [];
const markerWatches: ReturnType<typeof watchWorkspaceMarker>[] = [];
afterEach(() => {
  for (const watch of markerWatches.splice(0)) watch.close();
  for (const d of disks.splice(0)) d.dispose();
});
const bookId = "12345678-1234-4234-8234-123456789abc", ws = "claim-handoff-test", stamp = "2026-11-27T00:00:00.000Z";
const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const path = (relative: string) => `${V3_ROOT}/${relative}`;
async function fixture(embedded = false, sameKey = false) {
  const disk = retirementDiskVault({ desktopApp: true, observedRm: true }); disks.push(disk);
  for (const dir of [V3_ROOT, ...V3_DIRECTORIES.map(path)]) disk.mkdir(dir);
  const marker = enc({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", workspaceId: ws, createdAt: stamp,
    ...(embedded ? { schemaVersion: 3, bookNoteOwnership: "markdown-id-v1" } : { schemaVersion: 2, bookNoteOwnership: "paired-v1" }) });
  disk.write(V3_MARKER, marker);
  const old = "notes/Before.md", next = sameKey ? "notes/before.md" : "notes/After.md";
  const claims = await bookNoteOwnershipFiles(ws, bookId, old);
  if (!embedded) for (const c of claims) disk.write(path(c.path), c.bytes);
  const book: BookDocumentV3 = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
    metadata: { title: "Fixture", authors: [], format: "epub" }, note: { path: old, format: "reading-notes-v3" },
    source: { path: "library/source.epub", sha256: "a".repeat(64), byteSize: 4 }, annotations: [], createdAt: stamp, updatedAt: stamp };
  const bytes = createEmptyBookNoteV3(bookId, "Fixture"), bookPath = path(`workspace/books/${bookId}.json`);
  disk.write(bookPath, enc(book)); disk.write(path(book.source.path), new Uint8Array(4)); disk.write(path(next), bytes);
  const operation = { bookId, generation: 1, signal: new AbortController().signal, operationId: crypto.randomUUID() };
  const store = new V3WorkspaceStore(disk.adapter);
  const ready = await store.validateExistingWorkspace({ ...operation, bookId: undefined });
  if (!ready.ok) throw new Error(JSON.stringify(ready));
  const updated = { ...book, note: { ...book.note, path: next }, revision: 1 };
  const run = () => store.writeBookWithNoteRename({ bookId, expectedDocument: book, precondition: { kind: "update", expectedRevision: 0 }, payload: updated },
    { paths: [path(old), path(next)], markerBytes: Uint8Array.from(marker), targetBytes: Uint8Array.from(bytes), continued: () => false }, operation);
  return { disk, store, claims, operation, old, next, bytes, updated, bookPath, run };
}

function openHandoff(f: Awaited<ReturnType<typeof fixture>>) {
  const watch = watchWorkspaceMarker(f.disk.adapter);
  markerWatches.push(watch);
  return openNoteClaimHandoff(f.disk.adapter, f.claims[0], ws, f.next, f.operation,
    watch.bind(f.disk.read(V3_MARKER), () => true));
}

describe("retained Note rename evidence on disposable disk", () => {
  it("does not archive the current claim based solely on a success callback", async () => {
    const f = await fixture();
    const prepared = await openHandoff(f);
    if (!prepared.ok) throw new Error(JSON.stringify(prepared));
    const offset = f.disk.calls.length;
    expect(await prepared.value.preserve(f.operation, async () => okResult(f.operation.operationId, true))).toMatchObject({ ok: false });
    expect(f.disk.calls.slice(offset).filter(c => ["mkdir", "rename", "delete"].includes(c.method))).toEqual([]);
    expect([...f.disk.read(path(f.claims[0].path))]).toEqual([...f.claims[0].bytes]);
  });
  it("consumes one claim handoff before asynchronous Book proof or competing preserve", async () => {
    const f = await fixture();
    const prepared = await openHandoff(f);
    if (!prepared.ok) throw new Error(JSON.stringify(prepared));
    expect(await prepared.value.checkVacant(f.operation)).toMatchObject({ ok: true });
    let callbacks = 0;
    const confirm = async () => { callbacks++; return okResult(f.operation.operationId, true as const); };
    const first = prepared.value.preserve(f.operation, confirm);
    expect(await prepared.value.preserve(f.operation, confirm)).toMatchObject({ ok: false,
      error: { code: "conflict", message: "Note claim handoff is no longer current" } });
    expect(await first).toMatchObject({ ok: false,
      error: { code: "conflict", message: "Published Book has not adopted the new Note binding" } });
    const offset = f.disk.calls.length;
    expect(await prepared.value.checkVacant(f.operation)).toMatchObject({ ok: false });
    expect(await prepared.value.preserve(f.operation, confirm)).toMatchObject({ ok: false });
    expect(f.disk.calls).toHaveLength(offset);
    expect(callbacks).toBe(0);
  });
  it("refuses a success result from a different operation before creating handoff evidence", async () => {
    const f = await fixture();
    const prepared = await openHandoff(f);
    if (!prepared.ok) throw new Error(JSON.stringify(prepared));
    f.disk.write(f.bookPath, enc(f.updated));
    for (const claim of await bookNoteOwnershipFiles(ws, bookId, f.next)) f.disk.write(path(claim.path), claim.bytes);
    const offset = f.disk.calls.length;
    expect(await prepared.value.preserve(f.operation, async () => okResult("other-operation", true as const)))
      .toMatchObject({ ok: false, error: { code: "conflict", message: "Mismatched Note claim confirmation" } });
    expect(f.disk.calls.slice(offset).filter(call => ["mkdir", "rename", "delete"].includes(call.method))).toEqual([]);
    expect([...f.disk.read(path(f.claims[0].path))]).toEqual([...f.claims[0].bytes]);
  });
  it.each(["paired", "same-key", "embedded"] as const)("%s rename publishes the Book and retains only warranted claim evidence after restart", async mode => {
    const f = await fixture(mode === "embedded", mode === "same-key");
    const written = await f.run(); expect(written, JSON.stringify(written)).toMatchObject({ ok: true });
    expect(await f.store.retireBookWorkingCopies(bookId, f.updated, f.operation)).toMatchObject({ ok: true, value: { cleanup: { status: "retired" } } });
    const roots = f.disk.lookup(V3_ARTIFACTS)?.children ?? [];
    expect(roots).toHaveLength(mode === "paired" ? 1 : 0);
    if (mode === "paired") {
      expect([...f.disk.read(`${roots[0].path}/${f.claims[0].path}`)]).toEqual([...f.claims[0].bytes]);
      expect(f.disk.exists(path(f.claims[0].path))).toBe(false);
    }
    if (mode !== "embedded") for (const c of await bookNoteOwnershipFiles(ws, bookId, f.next)) expect([...f.disk.read(path(c.path))]).toEqual([...c.bytes]);
    expect([...f.disk.read(path(f.next))]).toEqual([...f.bytes]);
    const fresh = new V3WorkspaceStore(f.disk.adapter); expect(await fresh.validateExistingWorkspace({ ...f.operation, bookId: undefined })).toMatchObject({ ok: true });
    expect(await fresh.readBook(bookId, f.operation)).toMatchObject({ ok: true, value: f.updated });
    expect(f.disk.measure().trashBytes).toBe(0);
  });
  it.each(["new-slot-last-read", "new-slot-dispatch", "same-slot-process", "reverse-process", "handoff-mkdir", "handoff-rename", "after-rename"] as const)(
    "keeps paired Note claims bound to the publishing workspace (%s)", async phase => {
      const f = await fixture(false, phase === "same-slot-process"), { disk } = f;
      const [nextClaim, nextReverse] = await bookNoteOwnershipFiles(ws, bookId, f.next);
      const oldSlot = path(f.claims[0].path), newSlot = path(nextClaim.path), reverseSlot = path(nextReverse.path);
      const markerBytes = disk.read(V3_MARKER);
      const listeners = disk.listenerCount();
      const rename = disk.host.rename.bind(disk.host), process = disk.host.process.bind(disk.host);
      const exists = disk.adapter.exists.bind(disk.adapter), create = disk.adapter.create.bind(disk.adapter);
      const mkdir = disk.adapter.mkdir.bind(disk.adapter);
      let bookPublished = false, replaced = false, handoff = false, destination = "";

      const revoke = () => {
        if (replaced) return;
        replaced = true;
        disk.emit("modify", disk.lookup(V3_MARKER));
      };
      disk.host.rename = async (file, to) => {
        const slot = file.path;
        await rename(file, to);
        if (to === f.bookPath) bookPublished = true;
        if (slot === oldSlot) {
          destination = to;
          if (phase === "after-rename") revoke();
        }
      };
      disk.adapter.exists = async (slot, ctx) => {
        const result = await exists(slot, ctx);
        if (phase === "new-slot-last-read" && bookPublished && slot === newSlot && !replaced) {
          // Read the slot in the original workspace, then change the still indexed marker.
          disk.write(V3_MARKER, enc({ ...JSON.parse(new TextDecoder().decode(markerBytes)), workspaceId: "other-ws" }));
          replaced = true;
        }
        return result;
      };
      disk.adapter.create = (slot, bytes, ctx, current) => {
        const result = create(slot, bytes, ctx, current);
        if (phase === "new-slot-dispatch" && slot === newSlot) revoke();
        return result;
      };
      disk.host.process = (file, transform) => process(file, text => {
        if (phase === "same-slot-process" && file.path === oldSlot) revoke();
        if (phase === "reverse-process" && file.path === reverseSlot) revoke();
        return transform(text);
      });
      disk.adapter.mkdir = (slot, ctx, current) => {
        const result = mkdir(slot, ctx, current);
        if (bookPublished && slot.startsWith(`${V3_ARTIFACTS}/`)) {
          handoff = true;
          if (phase === "handoff-mkdir") revoke();
        }
        return result;
      };
      disk.state.beforeSourceRead = slot => {
        if (phase === "handoff-rename" && handoff && slot === oldSlot) revoke();
      };

      const result = await f.run();
      expect(replaced).toBe(true);
      expect(disk.listenerCount()).toBe(listeners);
      // Once the Book is published, failure anywhere in the claim handoff
      // preserves completed writes and requires inspection.
      expect(JSON.parse(new TextDecoder().decode(disk.read(f.bookPath)))).toEqual(f.updated);
      expect([...disk.read(path(f.next))]).toEqual([...f.bytes]);
      if (phase === "new-slot-last-read" || phase === "new-slot-dispatch") {
        expect(disk.exists(newSlot)).toBe(false);
        expect(disk.calls.filter(call => call.method === "create" && call.path === newSlot)).toHaveLength(0);
      }
      if (phase === "same-slot-process") {
        expect([...disk.read(oldSlot)]).toEqual([...f.claims[0].bytes]);
        expect(disk.calls.filter(call => call.method === "process" && call.path === oldSlot)).toHaveLength(0);
      }
      if (phase === "reverse-process") {
        expect([...disk.read(newSlot)]).toEqual([...nextClaim.bytes]);
        expect([...disk.read(reverseSlot)]).toEqual([...f.claims[1].bytes]);
        expect(disk.calls.filter(call => call.method === "process" && call.path === reverseSlot)).toHaveLength(0);
      }
      if (phase === "handoff-mkdir") {
        expect(disk.lookup(V3_ARTIFACTS).children).toHaveLength(1); // Only the original Book preimage.
      }
      if (phase === "handoff-rename" || phase === "after-rename") {
        expect([...disk.read(newSlot)]).toEqual([...nextClaim.bytes]);
        expect([...disk.read(reverseSlot)]).toEqual([...nextReverse.bytes]);
      }
      const archived = phase === "after-rename";
      expect(disk.calls.filter(call => call.method === "rename" && call.path === oldSlot)).toHaveLength(archived ? 1 : 0);
      expect(disk.exists(oldSlot)).toBe(!archived);
      expect([...disk.read(archived ? destination : oldSlot)]).toEqual([...f.claims[0].bytes]);
      expect(disk.measure().trashBytes).toBe(0);
      expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    });

  it.each(["same-byte-claim", "foreign-member", "lost-reply"] as const)("preserves the actual evidence and never replays on %s", async mode => {
    const f = await fixture(), oldClaim = path(f.claims[0].path);
    const create = f.disk.host.createBinary.bind(f.disk.host), mkdir = f.disk.host.createFolder.bind(f.disk.host), rename = f.disk.host.rename.bind(f.disk.host);
    let injected = false, moves = 0, observed = "", bookPublished = false;
    f.disk.host.createBinary = async (slot, bytes) => {
      const r = await create(slot, bytes);
      if (mode === "same-byte-claim" && slot.endsWith(".note-owner") && !artifactRootForPath(slot)) {
        f.disk.replaceIdentity(oldClaim, f.claims[0].bytes); injected = true;
      }
      return r;
    };
    f.disk.host.createFolder = async slot => {
      const made = await mkdir(slot);
      if (mode === "foreign-member" && bookPublished && slot.endsWith("/workspace/books") && artifactRootForPath(slot)) {
        observed = `${artifactRootForPath(slot)}/foreign.txt`; f.disk.write(observed, enc("external")); injected = true;
      }
      return made;
    };
    f.disk.host.rename = async (file, to) => {
      const claim = file.path === oldClaim; await rename(file, to);
      if (to === f.bookPath) bookPublished = true;
      if (claim) { moves++; if (mode === "lost-reply") { injected = true; observed = to; throw new Error("late host error"); } }
    };
    const result = await f.run(); expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(injected).toBe(true); expect(moves).toBe(mode === "lost-reply" ? 1 : 0);
    expect([...f.disk.read(mode === "lost-reply" ? observed : oldClaim)]).toEqual([...f.claims[0].bytes]);
    if (mode === "foreign-member") expect([...f.disk.read(observed)]).toEqual([...enc("external")]);
    expect([...f.disk.read(path(f.next))]).toEqual([...f.bytes]); expect(f.disk.measure().trashBytes).toBe(0);
  });
});
