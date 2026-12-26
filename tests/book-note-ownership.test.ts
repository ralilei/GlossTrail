import { describe, expect, it, vi } from "vitest";
import { createDomainError, okResult, type OperationContext } from "../src/data/contracts";
import type { SettledWorkingCopyRemoval } from "../src/data/adapter-contracts";
import { inspectWorkingCopy } from "../src/data/working-copy-retirement";
import { bookNoteOwnershipFiles, decodeBookNoteOwnershipClaim, isBookNoteOwnershipLeaf } from "../src/data/book-note-ownership";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { type BookDocumentV3, type WorkspaceMarkerV3 } from "../src/data/v3-models";
import { V3_DIRECTORIES } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const raw = (value: object) => new TextEncoder().encode(JSON.stringify(value));
const stamp = "2026-09-23T00:00:00.000Z";
const marker: WorkspaceMarkerV3 = { kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "workspace-test", createdAt: stamp };
const markerPath = "ob-ebook/workspace/workspace.json";
const physical = (relative: string) => `ob-ebook/${relative}`;
const canonical = (id: string) => physical(`workspace/books/${id}.json`);
const context = (bookId?: string): OperationContext => ({ operationId: "book-ownership-test", generation: 1, signal: new AbortController().signal, ...(bookId ? { bookId } : {}) });
const book = (bookId: string, notePath: string): BookDocumentV3 => ({
  kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
  metadata: { title: bookId, authors: [], format: "epub" },
  source: { path: `library/${bookId}.epub`, sha256: "0".repeat(64), byteSize: 1 },
  note: { path: notePath, format: "reading-notes-v3" }, annotations: [], createdAt: stamp, updatedAt: stamp,
});
function fixture(books: BookDocumentV3[] = [], schemaVersion: 1 | 2 | 3 = 1) {
  const vault = new G3MemoryVault();
  vault.dirs.add("ob-ebook");
  for (const dir of V3_DIRECTORIES) vault.dirs.add(physical(dir));
  vault.files.set(markerPath, raw({ ...marker, schemaVersion, ...(schemaVersion === 1 ? {} : {
    bookNoteOwnership: schemaVersion === 2 ? "paired-v1" : "markdown-id-v1",
  }) }));
  for (const doc of books) vault.files.set(canonical(doc.bookId), raw(doc));
  return { vault, store: new V3WorkspaceStore(vault) };
}

const target = book("target", "notes/Explicit arbitrary title.md");
const other = book("other", "notes/Unrelated.md");
const legacyReadCalls = ["read", "list", "exists", "json-roots", "asset-import-roots", "import-roots", "activation-roots"];

describe("persistent BookNotes ownership", () => {
  it.each(["promote", "reserve"] as const)("stops a %s claim write before a changed workspace can receive it", async mode => {
    for (const timing of ["vacancy", "callback", "first-written"] as const) {
      const { vault, store } = mode === "reserve" ? fixture([], 2) : fixture([target]);
      expect((await store.validateExistingWorkspace(context(), marker.workspaceId, "read-only")).ok).toBe(true);
      const header = vault.files.get(markerPath)!;
      const claims = await bookNoteOwnershipFiles(marker.workspaceId, target.bookId, target.note.path);
      const slots = claims.map(claim => physical(claim.path));
      const first = slots[0];
      const before = vault.listeners.size;
      let switched = false;
      vault.hook = (call, phase) => {
        if (switched || call.path !== first) return;
        if (timing === "vacancy" && phase === "after" && call.method === "read") {
          vault.files.set(markerPath, raw({ ...JSON.parse(new TextDecoder().decode(header)), workspaceId: "other" }));
          switched = true;
        } else if (timing !== "vacancy" && call.method === "create" && phase === (timing === "callback" ? "before" : "after")) {
          vault.emit({ kind: "modify", path: markerPath });
          switched = true;
        }
      };
      const result = mode === "promote" ? await store.promoteLegacyOwnershipForWrite(context())
        : await store.reserveBookNoteOwnership(target, context(target.bookId));
      expect(switched).toBe(true);
      expect(result.ok).toBe(false);
      expect(vault.listeners.size).toBe(before);
      expect(slots.filter(path => vault.files.has(path))).toEqual(timing === "first-written" ? [first] : []);
      expect(vault.calls.filter(call => call.method === "activate" && call.path === markerPath)).toHaveLength(0);
      if (timing !== "vacancy") expect(vault.files.get(markerPath)).toBe(header);
    }
  });

  it("does not upgrade the replacement marker in the SDK callback even when the same bytes return", async () => {
    const { vault, store } = fixture([target]);
    expect((await store.validateExistingWorkspace(context(), marker.workspaceId, "read-only")).ok).toBe(true);
    const header = vault.files.get(markerPath)!;
    let changed = false;
    vault.hook = (call, phase) => {
      if (phase !== "before" || call.method !== "activate" || call.path !== markerPath) return;
      changed = true;
      vault.emit({ kind: "rename", path: "archive/workspace.json", previousPath: markerPath });
    };
    const result = await store.promoteLegacyOwnershipForWrite(context());
    expect(changed).toBe(true);
    expect(result.ok).toBe(false);
    expect(vault.listeners.size).toBe(0);
    expect(vault.files.get(markerPath)).toBe(header);
    expect([...vault.files.get(canonical(target.bookId))!]).toEqual([...raw(target)]);
  });

  it("keeps the exact paired note-claim wire and validates it without rewriting", async () => {
    const identity = { workspaceId: "Shelf_1", bookId: "Mixed_Book", notePath: "notes/Straße.md" };
    const [byNote, byBook] = await bookNoteOwnershipFiles(identity.workspaceId, identity.bookId, identity.notePath);
    const repeated = await bookNoteOwnershipFiles(identity.workspaceId, identity.bookId, "notes/STRASSE.md");
    expect(byNote.path).toMatchInlineSnapshot(`"workspace/books/6c2049706d8fd3a79938054586e3eaba544cb0f73663930c3a3241aa788aaed3.note-owner"`);
    expect(repeated[0].path).toBe(byNote.path);
    expect(byBook.path).toBe("workspace/books/mixed_book.note-book");
    expect(byBook.bytes).toBe(byNote.bytes);
    expect(isBookNoteOwnershipLeaf(byBook.path.slice("workspace/books/".length))).toBe(true);
    expect(isBookNoteOwnershipLeaf("Mixed_Book.note-book")).toBe(false);
    const decoded = new TextDecoder().decode(byNote.bytes);
    expect(decoded).toBe('{"kind":"ob-ebook-book-note-ownership","version":1,"workspaceId":"Shelf_1","bookId":"Mixed_Book","notePath":"notes/Straße.md"}\n');
    for (const record of [byNote, byBook]) expect(await decodeBookNoteOwnershipClaim(record.path, record.bytes)).toEqual(identity);
    for (const result of [
      decodeBookNoteOwnershipClaim(`elsewhere/${byNote.path}`, byNote.bytes),
      decodeBookNoteOwnershipClaim(byNote.path, new TextEncoder().encode(decoded.trimEnd())),
      decodeBookNoteOwnershipClaim(byBook.path, new Uint8Array([0xef, 0xbb, 0xbf, ...byBook.bytes])),
    ]) expect(await result).toBeUndefined();
  });

  it("only prepares legacy reads, then upgrades at a valid canonical Book write", async () => {
    const { vault, store } = fixture([target, other]);
    const note = physical(target.note.path);
    vault.files.set(note, new TextEncoder().encode("# Existing Markdown\n\nDo not touch.\n"));
    const prestate = [...vault.files].map(([path, bytes]) => [path, bytes.slice()] as const);
    const retained = (await bookNoteOwnershipFiles(marker.workspaceId, target.bookId, target.note.path))[0];
    vault.files.set(physical(retained.path), retained.bytes.slice()); // interrupted conversion remains inspection evidence
    prestate.push([physical(retained.path), retained.bytes.slice()]);
    const unchanged = () => {
      expect([...vault.files]).toEqual(prestate);
      expect(vault.calls.filter(call => !legacyReadCalls.includes(call.method))).toEqual([]);
    };
    expect(await store.validateExistingWorkspace(context(), marker.workspaceId, "read-only")).toMatchObject({ ok: true, value: { schemaVersion: 1 } });
    expect(await store.validateExistingWorkspace(context(), marker.workspaceId)).toMatchObject({ ok: true, value: { schemaVersion: 1 } });
    expect(await store.validateWorkspace(context())).toMatchObject({ ok: true, value: { schemaVersion: 1 } });
    expect(await store.readBookNoteBinding(target.bookId, context(target.bookId))).toMatchObject({ ok: true, value: { notePath: note } });
    const update = { bookId: target.bookId, precondition: { kind: "update" as const, expectedRevision: 0 },
      expectedDocument: target, payload: { ...target, revision: 1 } };
    expect(await store.writeBook({ ...update, expectedDocument: { ...target, metadata: { ...target.metadata, title: "Other prestate" } } }, context(target.bookId)))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    unchanged();

    expect(await store.writeBook(update, context(target.bookId))).toMatchObject({ ok: true, value: { revision: 1 } });
    const promoted = raw({ ...marker, schemaVersion: 2, bookNoteOwnership: "paired-v1" });
    expect(Array.from(vault.files.get(markerPath)!)).toEqual(Array.from(promoted));
    expect(vault.calls.filter(call => call.method === "activate" && call.path === markerPath)).toHaveLength(1);
    for (const [path, bytes] of prestate) if (path !== markerPath && path !== canonical(target.bookId)) expect(Array.from(vault.files.get(path)!)).toEqual(Array.from(bytes));
    for (const book of [target, other]) for (const claim of await bookNoteOwnershipFiles(marker.workspaceId, book.bookId, book.note.path)) {
      expect(Array.from(vault.files.get(physical(claim.path))!)).toEqual(Array.from(claim.bytes));
    }
  });

  it("keeps the disk marker and books byte-identical until explicit upgrade dispatch on the SDK adapter", async () => {
    const disk = retirementDiskVault();
    try {
      for (const dir of V3_DIRECTORIES) disk.mkdir(physical(dir));
      disk.write(markerPath, raw(marker));
      disk.write(canonical(target.bookId), raw(target));
      const note = physical(target.note.path), originalNote = new TextEncoder().encode("# Existing Markdown\n");
      disk.write(note, originalNote);
      const store = new V3WorkspaceStore(disk.adapter);
      const claims = await bookNoteOwnershipFiles(marker.workspaceId, target.bookId, target.note.path);
      expect(await store.validateExistingWorkspace(context(), marker.workspaceId, "read-only")).toMatchObject({ ok: true, value: { schemaVersion: 1 } });
      expect(disk.calls.filter(call => call.method !== "read")).toEqual([]);
      expect(Array.from(disk.read(markerPath))).toEqual(Array.from(raw(marker)));
      expect(claims.every(claim => !disk.exists(physical(claim.path)))).toBe(true);
      expect(await store.promoteLegacyOwnershipForWrite(context(target.bookId))).toMatchObject({ ok: true, value: true });
      expect(disk.calls.filter(call => call.method !== "read")).toEqual([
        ...claims.map(claim => ({ method: "create", path: physical(claim.path) })), { method: "process", path: markerPath },
      ]);
      expect(Array.from(disk.read(markerPath))).toEqual(Array.from(raw({ ...marker, schemaVersion: 2, bookNoteOwnership: "paired-v1" })));
      expect(Array.from(disk.read(note))).toEqual(Array.from(originalNote));
      expect(Array.from(disk.read(canonical(target.bookId)))).toEqual(Array.from(raw(target)));
      for (const claim of claims) expect(Array.from(disk.read(physical(claim.path)))).toEqual(Array.from(claim.bytes));
    } finally { disk.dispose(); }
  });

  it("pins the committed paired marker via independent readback even if the original write caller cancels", async () => {
    const { store, vault } = fixture([target]);
    expect(await store.validateExistingWorkspace(context(), marker.workspaceId, "read-only")).toMatchObject({ ok: true });
    const controller = new AbortController(), operation = { ...context(target.bookId), signal: controller.signal };
    vault.calls.length = 0;
    vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "activate" && call.path === markerPath) controller.abort();
    };
    expect(await store.promoteLegacyOwnershipForWrite(operation)).toMatchObject({ ok: false, error: { code: "cancelled" } });
    const activationIndex = vault.calls.findIndex(call => call.method === "activate");
    expect(activationIndex).toBeGreaterThanOrEqual(0);
    const [readback, ...extra] = vault.calls.slice(activationIndex + 1);
    expect(extra).toEqual([]);
    expect(readback).toMatchObject({ method: "read", path: markerPath, context: { operationId: operation.operationId } });
    expect(readback.context.signal).not.toBe(operation.signal);
    expect(readback.context.signal.aborted).toBe(false);
    expect(await store.readBookNoteBinding(target.bookId, context(target.bookId))).toMatchObject({ ok: true });
    expect(vault.calls.filter(call => call.method === "activate")).toHaveLength(1);
  });

  it("keeps the earlier retained-Book read error ahead of a later invalid staging root", async () => {
    const { store, vault } = fixture([target]);
    expect(await store.validateExistingWorkspace(context(), marker.workspaceId, "read-only")).toMatchObject({ ok: true });
    const stage = "ob-ebook-staging-01234567-89ab-4def-8123-456789abcdef";
    const wrong = "ob-ebook-staging-invalid";
    const injected = createDomainError("failed", { message: "synthetic earlier preimage read unavailable" });
    // Bootstrap admission completes before this synthetic duty inventory is observed.
    const discover = vi.spyOn(vault, "listJsonStagingRoots")
      .mockImplementationOnce(async operation => okResult(operation.operationId, []))
      .mockImplementation(async operation => okResult(operation.operationId, [
        { path: stage, kind: "folder" as const }, { path: wrong, kind: "folder" as const },
      ]));
    vault.hook = (call, phase) => {
      if (phase === "before" && call.method === "exists" && call.path === `${stage}/workspace/books`) return injected;
    };
    vault.calls.length = 0;
    expect(await store.promoteLegacyOwnershipForWrite(context(target.bookId))).toMatchObject({ ok: false, error: injected });
    expect(discover).toHaveBeenCalledTimes(2);
    expect(vault.calls.some(call => call.path === `${stage}/workspace/books`)).toBe(true);
    expect(vault.calls.some(call => call.path.startsWith(wrong) || !legacyReadCalls.includes(call.method))).toBe(false);
  });

  it("rechecks the legacy ownership conflict at write time without creating claims", async () => {
    const { vault, store } = fixture([target, other]);
    expect(await store.validateExistingWorkspace(context(), marker.workspaceId, "read-only")).toMatchObject({ ok: true });
    // Another Book can acquire a conflicting path after inspection. A write request
    // still has to prove all legacy owners and cannot consume the previous proof.
    vault.files.set(canonical(other.bookId), raw({ ...other, note: target.note }));
    expect(await store.promoteLegacyOwnershipForWrite(context(target.bookId))).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(vault.files.get(markerPath)).toEqual(raw(marker));
    expect(vault.calls.filter(call => !legacyReadCalls.includes(call.method))).toEqual([]);
  });

  it("promotes legacy once, preserving arbitrary exact paths, and performs read-only point lookup after restart", async () => {
    const { vault, store } = fixture([target, other]);
    const original = vault.files.get(canonical(target.bookId));
    const claims = await bookNoteOwnershipFiles(marker.workspaceId, target.bookId, target.note.path);
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: true, value: { schemaVersion: 2 } });
    expect(vault.files.get(canonical(target.bookId))).toEqual(original);
    for (const claim of claims) expect(Array.from(vault.files.get(physical(claim.path)) ?? [])).toEqual(Array.from(claim.bytes));
    expect(vault.calls.filter(call => call.method === "activate").at(-1)?.path).toBe(markerPath);
    const reopened = new V3WorkspaceStore(vault);
    expect(await reopened.validateExistingWorkspace(context())).toMatchObject({ ok: true, value: { schemaVersion: 2 } });
    vault.calls.length = 0;
    expect(await reopened.readBookNoteBinding(target.bookId, context(target.bookId))).toMatchObject({ ok: true, value: {
      bookId: target.bookId, workspaceId: marker.workspaceId, notePath: physical(target.note.path),
    } });
    expect(new Set(vault.calls.map(call => call.method))).toEqual(new Set(["read"]));
    expect(new Set(vault.calls.map(call => call.path))).toEqual(new Set([markerPath, canonical(target.bookId), ...claims.map(claim => physical(claim.path))]));
  });

  it("does not publish or write claims when legacy Books alias the same note path", async () => {
    const { store, vault } = fixture([book("first", "notes/Café.md"), book("second", "notes/CAFÉ.md")]);
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(vault.files.get(markerPath)).toEqual(raw(marker));
    expect(vault.calls.some(call => call.method === "activate" || call.method === "create")).toBe(false);
  });

  it("does not promote a legacy workspace while a retained Book preimage owns a canonical vacancy", async () => {
    const { store, vault } = fixture();
    const stage = "ob-ebook-staging-01234567-89ab-4def-8123-456789abcdef";
    for (const suffix of ["", "/workspace", "/workspace/books"]) vault.dirs.add(`${stage}${suffix}`);
    vault.files.set(`${stage}/workspace/books/${target.bookId}.json.old`, raw(target));
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.files.get(markerPath)).toEqual(raw(marker));
    expect(vault.calls.some(call => call.method === "activate" || call.method === "create")).toBe(false);
  });

  it("resumes exact pre-marker claims, but does not rebuild lost authority after promotion", async () => {
    const { store, vault } = fixture([target]);
    const [reverse, forward] = await bookNoteOwnershipFiles(marker.workspaceId, target.bookId, target.note.path);
    vault.hook = (call, phase) => {
      if (phase === "before" && call.method === "create" && call.path === physical(forward.path)) return createDomainError("failed");
    };
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: false });
    expect(vault.files.get(markerPath)).toEqual(raw(marker));
    expect(Array.from(vault.files.get(physical(reverse.path)) ?? [])).toEqual(Array.from(reverse.bytes));
    const reopened = new V3WorkspaceStore(vault);
    vault.hook = undefined;
    expect(await reopened.validateExistingWorkspace(context())).toMatchObject({ ok: true, value: { schemaVersion: 2 } });
    vault.files.delete(physical(reverse.path));
    const afterLoss = new V3WorkspaceStore(vault);
    expect(await afterLoss.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    expect(await afterLoss.readBookNoteBinding(target.bookId, context(target.bookId))).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await afterLoss.reserveBookNoteOwnership(book("intruder", target.note.path), context("intruder"))).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(vault.files.has(physical(reverse.path))).toBe(false);
  });

  it("reopens coherent v2 after the host commits the marker and then reports an uncertain outcome", async () => {
    const { store, vault } = fixture([target]);
    vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "activate" && call.path === markerPath) return createDomainError("failed");
    };
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(JSON.parse(new TextDecoder().decode(vault.files.get(markerPath))).schemaVersion).toBe(2);
    vault.hook = undefined;
    vault.calls.length = 0;
    const restarted = new V3WorkspaceStore(vault);
    expect(await restarted.validateExistingWorkspace(context())).toMatchObject({ ok: true, value: { schemaVersion: 2 } });
    expect(await restarted.readBookNoteBinding(target.bookId, context(target.bookId))).toMatchObject({ ok: true });
    expect(vault.calls.some(call => call.method === "activate" || call.method === "create")).toBe(false);
  });

  it("does not grant an out-of-band Book edit ownership or an already-admitted client a downgrade", async () => {
    const { store, vault } = fixture([target, other]);
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    vault.files.set(canonical(other.bookId), raw({ ...other, note: target.note }));
    expect(await store.readBookNoteBinding(other.bookId, context(other.bookId))).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await store.readBookNoteBinding(target.bookId, context(target.bookId))).toMatchObject({ ok: true });
    vault.files.set(markerPath, raw(marker));
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
  });

  it("gives concurrent writers at most one create-only reservation for the same path", async () => {
    const { store, vault } = fixture([], 2);
    const secondStore = new V3WorkspaceStore(vault);
    for (const s of [store, secondStore]) expect(await s.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    const second = book("second", target.note.path.toUpperCase().replace("NOTES/", "notes/").replace(/\.MD$/, ".md"));
    const competing = await Promise.all([store.reserveBookNoteOwnership(target, context(target.bookId)), secondStore.reserveBookNoteOwnership(second, context(second.bookId))]);
    expect(competing.map(result => result.ok).sort()).toEqual([false, true]);
    const winner = competing[0].ok ? target : second;
    const loser = competing[0].ok ? second : target;
    const [reverse, forward] = await bookNoteOwnershipFiles(marker.workspaceId, winner.bookId, winner.note.path);
    expect(Array.from(vault.files.get(physical(reverse.path)) ?? [])).toEqual(Array.from(reverse.bytes));
    expect(Array.from(vault.files.get(physical(forward.path)) ?? [])).toEqual(Array.from(forward.bytes));
    expect(vault.files.has(physical(`workspace/books/${loser.bookId}.note-book`))).toBe(false);
  });

  it("serializes the Book slot across case aliases even if their note keys differ", async () => {
    const { store, vault } = fixture([], 2);
    const second = new V3WorkspaceStore(vault);
    for (const participant of [store, second]) expect(await participant.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    const variants = [book("book-A", target.note.path), book("book-a", other.note.path)];
    const competing = await Promise.all([store, second].map((participant, i) =>
      participant.reserveBookNoteOwnership(variants[i], context(variants[i].bookId))));
    expect(competing.map(result => result.ok).sort()).toEqual([false, true]);
    const winner = variants[competing[0].ok ? 0 : 1];
    const [, forward] = await bookNoteOwnershipFiles(marker.workspaceId, winner.bookId, winner.note.path);
    expect(Array.from(vault.files.get(physical(forward.path)) ?? [])).toEqual(Array.from(forward.bytes));
  });

  it("preserves claim scope when restoring a missing v2 marker, and blocks original-marker recovery over missing claims", async () => {
    const content = new TextEncoder().encode("x");
    const document: BookDocumentV3 = { ...target, source: { path: target.source.path, sha256: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881", byteSize: content.length } };
    const { store, vault } = fixture([document]);
    vault.files.set(physical(document.source.path), content);
    vault.files.set(physical(`workspace/states/${document.bookId}.json`), raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: document.bookId, revision: 0 }));
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    const markerBytes = vault.files.get(markerPath)!.slice();
    vault.files.delete(markerPath);
    const reopened = new V3WorkspaceStore(vault);
    const preview = await reopened.prepareWorkspaceRecovery({ mode: "original-marker", markerBytes, expectedWorkspaceId: marker.workspaceId }, context());
    expect(preview).toMatchObject({ ok: true, value: { canCommit: true } });
    if (!preview.ok) throw new Error("invalid marker recovery preview");
    const staged = await reopened.stageWorkspaceRecovery(preview.value.previewId, context());
    expect(staged).toMatchObject({ ok: true });
    if (!staged.ok) throw new Error("marker recovery was not staged");
    expect(await reopened.activateWorkspaceRecovery(staged.value, context())).toMatchObject({ ok: true });
    const verified = new V3WorkspaceStore(vault);
    expect(await verified.validateExistingWorkspace(context())).toMatchObject({ ok: true, value: { schemaVersion: 2 } });
    expect(await verified.readBookNoteBinding(document.bookId, context(document.bookId))).toMatchObject({ ok: true });
    vault.files.delete(markerPath);
    const [claim] = await bookNoteOwnershipFiles(marker.workspaceId, document.bookId, document.note.path);
    vault.files.delete(physical(claim.path));
    expect(await new V3WorkspaceStore(vault).prepareWorkspaceRecovery({ mode: "original-marker", markerBytes }, context()))
      .toMatchObject({ ok: true, value: { canCommit: false, blockers: expect.arrayContaining([expect.objectContaining({ rule: "note-binding" })]) } });
  });

  it("restores original Book bytes when a claim disappears after the backup rename", async () => {
    const { store, vault } = fixture([target]);
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    const [claim] = await bookNoteOwnershipFiles(marker.workspaceId, target.bookId, target.note.path);
    vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "rename" && call.path === canonical(target.bookId)) vault.files.delete(physical(claim.path));
    };
    expect(await store.writeBook({ bookId: target.bookId, precondition: { kind: "update", expectedRevision: 0 },
      expectedDocument: target, payload: { ...target, revision: 1 } }, context(target.bookId))).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(vault.files.get(canonical(target.bookId))).toEqual(raw(target));
    expect(vault.calls.some(call => call.method === "list" && call.context.bookId === target.bookId)).toBe(false);
  });
});

const markdownBook = book("ed24cc95-627b-4bfa-af74-21853f1de8f6", "notes/User chosen title.md");
markdownBook.source.sha256 = "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881"; // x
const markdownOther = book("bc107dec-ebe0-4859-87d7-841d46484d43", "notes/Other book.md");
const encode = (text: string) => Uint8Array.from(new TextEncoder().encode(text));
const note = (bookId = markdownBook.bookId, extra = "") => encode(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${bookId}\n${extra}---\n\n# A title\n\nFree Markdown.\n`);
const notePath = physical(markdownBook.note.path), bookPath = canonical(markdownBook.bookId);
const update = (payload: BookDocumentV3 = { ...markdownBook, revision: 1 }) => ({ bookId: markdownBook.bookId,
  precondition: { kind: "update" as const, expectedRevision: 0 }, expectedDocument: markdownBook, payload });

function expectNoOwnershipCalls(vault: G3MemoryVault) {
  expect(vault.calls.filter(call => call.path.includes(".note-book") || call.path.endsWith(".note-owner"))).toEqual([]);
}

describe("Markdown BookNotes ownership", () => {
  it("creates a marker 3 workspace and requires the matching Markdown before creating Book", async () => {
    const vault = new G3MemoryVault(), store = new V3WorkspaceStore(vault);
    const scope = context(markdownBook.bookId);
    expect(await store.validateOrInitialize(context(), true)).toMatchObject({ ok: true, value: { schemaVersion: 3, bookNoteOwnership: "markdown-id-v1" } });
    const create = { bookId: markdownBook.bookId, precondition: { kind: "create" as const }, payload: markdownBook };
    vault.files.set(physical(`workspace/states/${markdownBook.bookId}.json`), raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: markdownBook.bookId, revision: 0 }));
    vault.files.set(physical(markdownBook.source.path), encode("x"));
    expect(await store.reserveBookNoteOwnership(markdownBook, scope)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await store.writeBook(create, scope)).toMatchObject({ ok: false, error: { code: "missing" } });
    vault.files.set(notePath, note(markdownOther.bookId));
    const foreign = await store.writeBook(create, scope);
    expect(foreign, JSON.stringify(foreign)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(vault.files.has(bookPath)).toBe(false);
    const bytes = note(); vault.files.set(notePath, bytes);
    expect(await store.writeBook(create, scope)).toMatchObject({ ok: true, value: { revision: 0 } });
    expect(vault.files.get(notePath)).toEqual(bytes);
    expect(await store.readBookNoteBinding(markdownBook.bookId, scope)).toMatchObject({ ok: true, value: { notePath } });
    expectNoOwnershipCalls(vault);
  });

  it("reads only the target Book and its declared Markdown (not other Books or a filename guess)", async () => {
    const { store, vault } = fixture([markdownBook, markdownOther], 3);
    vault.files.set(canonical(markdownOther.bookId), encode("broken outside target"));
    vault.files.set(notePath, note());
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    vault.calls.length = 0;
    expect(await store.readBookNoteBinding(markdownBook.bookId, context(markdownBook.bookId))).toMatchObject({ ok: true, value: { notePath } });
    expect(new Set(vault.calls.map(call => call.method))).toEqual(new Set(["read"]));
    expect(new Set(vault.calls.map(call => call.path))).toEqual(new Set([markerPath, bookPath, notePath]));
    expect(await store.writeBook(update(), context(markdownBook.bookId))).toMatchObject({ ok: true });
    expect(vault.calls.every(call => call.method !== "list" && !call.path.includes(markdownOther.bookId) && call.path !== physical(markdownOther.note.path))).toBe(true);
    expectNoOwnershipCalls(vault);
  });

  it.each([
    ["missing", undefined, "missing"],
    ["duplicate bookId", note(markdownBook.bookId, `bookId: ${markdownBook.bookId}\n`), "security-rejected"],
    ["foreign bookId", note(markdownOther.bookId), "security-rejected"],
  ] as const)("rejects %s before staging a write without modifying or recreating the note", async (_label, bytes, code) => {
    const { store, vault } = fixture([markdownBook], 3);
    if (bytes) vault.files.set(notePath, bytes);
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    vault.calls.length = 0;
    const scope = context(markdownBook.bookId);
    expect(await store.readBookNoteBinding(markdownBook.bookId, scope)).toMatchObject({ ok: false, error: { code } });
    expect(await store.writeBook(update(), scope)).toMatchObject({ ok: false, error: { code } });
    expect(vault.files.get(notePath)).toEqual(bytes);
    expect(vault.files.get(bookPath)).toEqual(raw(markdownBook));
    expect(vault.calls.every(call => call.method === "read" || call.method === "exists")).toBe(true);
  });

  it("returns a read-only missing-note path hint only for a stable, canonical Book declaration", async () => {
    const { store, vault } = fixture([markdownBook], 3);
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    const scope = context(markdownBook.bookId);
    expect(await store.readBookNoteBinding(markdownBook.bookId, scope)).toMatchObject({ ok: false, error: {
      code: "missing", cause: { kind: "missing-owned-markdown", notePath },
    } });
    vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "read" && call.path === notePath) {
        vault.files.set(bookPath, raw({ ...markdownBook, note: { ...markdownBook.note, path: "notes/Once moved.md" } }));
      }
    };
    expect(await store.readBookNoteBinding(markdownBook.bookId, scope)).toMatchObject({ ok: false, error: { code: "conflict" } });
    vault.hook = undefined;
    vault.files.delete(bookPath);
    const missingBook = await store.readBookNoteBinding(markdownBook.bookId, scope);
    expect(missingBook).toMatchObject({ ok: false, error: { code: "missing" } });
    if (!missingBook.ok) expect(missingBook.error.cause).toBeUndefined();
  });

  it("restores the proved Book if Markdown is replaced after its backup rename", async () => {
    const { store, vault } = fixture([markdownBook], 3);
    vault.files.set(notePath, note());
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    const foreign = note(markdownOther.bookId);
    vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "rename" && call.path === bookPath) vault.files.set(notePath, foreign);
    };
    expect(await store.writeBook(update(), context(markdownBook.bookId))).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(vault.files.get(bookPath)).toEqual(raw(markdownBook));
    expect(vault.files.get(notePath)).toEqual(foreign);
    expectNoOwnershipCalls(vault);
  });

  it("retains evidence and reports partial if Markdown changes ownership after Book activation", async () => {
    const { store, vault } = fixture([markdownBook], 3);
    vault.files.set(notePath, note());
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    const foreign = note(markdownOther.bookId);
    vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "rename" && call.next === bookPath) vault.files.set(notePath, foreign);
    };
    expect(await store.writeBook(update(), context(markdownBook.bookId))).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(new TextDecoder().decode(vault.files.get(bookPath))).toBe(JSON.stringify(update().payload));
    expect(vault.files.get(notePath)).toEqual(foreign);
    expect([...vault.files].some(([path, bytes]) => path.endsWith(`${markdownBook.bookId}.json.old`) && new TextDecoder().decode(bytes) === JSON.stringify(markdownBook))).toBe(true);
  });

  it("limits rename settlement to the G4 capability, checking exact terminal bytes", async () => {
    const { store, vault } = fixture([markdownBook], 3);
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    const next = { ...markdownBook, revision: 1, note: { ...markdownBook.note, path: "notes/Renamed.md" } };
    const destination = physical(next.note.path), markerBytes = Uint8Array.from(vault.files.get(markerPath)!);
    const bytes = note(), scope = context(markdownBook.bookId);
    vault.files.set(destination, bytes);
    expect(await store.readBookNoteRenameOwner(notePath, context(), destination)).toMatchObject({ ok: true, value: markdownBook.bookId });
    expect(await store.writeBook(update(next), scope)).toMatchObject({ ok: false, error: { code: "conflict" } });
    const proof = { paths: [notePath, destination], markerBytes, targetBytes: bytes, continued: () => false };
    const stale = await store.writeBookWithNoteRename(update(next), { ...proof, targetBytes: encode(`${new TextDecoder().decode(bytes)} changed`) }, scope);
    expect(stale, JSON.stringify(stale)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(vault.files.get(bookPath)).toEqual(raw(markdownBook));
    expect(await store.writeBookWithNoteRename(update(next), proof, scope)).toMatchObject({ ok: true });
    expect(await store.readBookNoteBinding(markdownBook.bookId, scope)).toMatchObject({ ok: true, value: { notePath: destination } });
    expect(vault.files.get(destination)).toEqual(bytes);
    expectNoOwnershipCalls(vault);
  });

  it("guards JSON retirement with the current Markdown after a legitimate note edit", async () => {
    const edited = encode(`${new TextDecoder().decode(note())}User has updated their note.\n`);
    class CleanupVault extends G3MemoryVault {
      async removeSettledWorkingCopy(request: SettledWorkingCopyRemoval, scope: OperationContext) {
        const guard = request.guards?.find(item => item.path === notePath);
        expect(guard && "expectedRaw" in guard ? new TextDecoder().decode(guard.expectedRaw) : null).toBe(new TextDecoder().decode(edited));
        const checked = await inspectWorkingCopy(this, request, scope);
        if (!checked.ok) return checked;
        for (const file of request.files) this.files.delete(file.path);
        return okResult(scope.operationId, {});
      }
    }
    const base = fixture([markdownBook], 3).vault, vault = new CleanupVault();
    for (const dir of base.dirs) vault.dirs.add(dir);
    for (const [path, bytes] of base.files) vault.files.set(path, bytes);
    vault.files.set(notePath, note());
    const store = new V3WorkspaceStore(vault), scope = context(markdownBook.bookId);
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    const command = update();
    expect(await store.writeBook(command, scope)).toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
    const retained = [...vault.files.keys()].find(path => path.endsWith(`${markdownBook.bookId}.json.old`))!;
    expect(retained).toBeDefined();
    vault.files.set(notePath, note(markdownOther.bookId));
    expect(await store.retireBookWorkingCopies(markdownBook.bookId, command.payload, scope))
      .toMatchObject({ ok: true, value: { cleanup: { status: "retained", bindingUnverified: true } } });
    expect(vault.files.has(retained)).toBe(true);
    vault.files.set(notePath, edited);
    expect(await store.retireBookWorkingCopies(markdownBook.bookId, command.payload, scope))
      .toMatchObject({ ok: true, value: { cleanup: { status: "retired" } } });
    expect(vault.files.has(retained)).toBe(false);
    expect(vault.files.get(notePath)).toEqual(edited);
  });

  it.each(["original-marker", "new-identity"] as const)("recovers marker 3 without adding sidecars (%s)", async mode => {
    const { store, vault } = fixture([markdownBook], 3);
    vault.files.set(physical(`workspace/states/${markdownBook.bookId}.json`), raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: markdownBook.bookId, revision: 0 }));
    vault.files.set(physical(markdownBook.source.path), encode("x"));
    const markerBytes = Uint8Array.from(vault.files.get(markerPath)!);
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    vault.files.delete(markerPath);
    const request = mode === "original-marker" ? { mode, markerBytes } : { mode };
    expect(await store.prepareWorkspaceRecovery(request, context())).toMatchObject({ ok: true, value: { canCommit: false,
      blockers: expect.arrayContaining([expect.objectContaining({ path: markdownBook.note.path, rule: "missing-member" })]) } });
    const bytes = note(); vault.files.set(notePath, bytes);
    const preview = await store.prepareWorkspaceRecovery(request, context());
    expect(preview).toMatchObject({ ok: true, value: { canCommit: true } });
    if (!preview.ok) throw new Error("marker 3 recovery preview failed");
    const staged = await store.stageWorkspaceRecovery(preview.value.previewId, context());
    if (!staged.ok) throw new Error(JSON.stringify(staged));
    const activated = await store.activateWorkspaceRecovery(staged.value, context());
    expect(activated, JSON.stringify(activated)).toMatchObject({ ok: true });
    const reopened = new V3WorkspaceStore(vault);
    expect(await reopened.validateExistingWorkspace(context())).toMatchObject({ ok: true, value: { schemaVersion: 3 } });
    expect(await reopened.readBookNoteBinding(markdownBook.bookId, context(markdownBook.bookId))).toMatchObject({ ok: true });
    expect(new TextDecoder().decode(vault.files.get(notePath))).toBe(new TextDecoder().decode(bytes));
    expectNoOwnershipCalls(vault);
  });

  it("blocks marker switches and never adopts paired records under Markdown ownership", async () => {
    const { store, vault } = fixture([markdownBook], 3);
    const markerThree = vault.files.get(markerPath)!;
    const markerTwo = raw({ ...marker, schemaVersion: 2, bookNoteOwnership: "paired-v1" });
    vault.files.set(notePath, note());
    expect(await store.validateExistingWorkspace(context())).toMatchObject({ ok: true });
    vault.files.set(markerPath, markerTwo);
    expect(await store.readBookNoteBinding(markdownBook.bookId, context(markdownBook.bookId))).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    vault.files.set(markerPath, markerThree);
    const [claim] = await bookNoteOwnershipFiles(marker.workspaceId, markdownBook.bookId, markdownBook.note.path);
    vault.files.set(physical(claim.path), claim.bytes);
    expect(await new V3WorkspaceStore(vault).validateExistingWorkspace(context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(vault.files.get(physical(claim.path))).toEqual(claim.bytes);
  });
});
