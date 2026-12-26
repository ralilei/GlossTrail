// @ts-ignore Node filesystem is used only to measure the private disposable fixture.
import { readdirSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildSectionTextMap, captureEpubTextLocatorAt } from "../src/anchor";
import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { createV3BookNotes } from "../src/data/book-notes-adapter-v3";
import { EPUB_TEXT_NORMALIZATION, type OperationContext, type Result } from "../src/data/contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { ordinaryHighlightArtifact, ordinaryHighlightTerminalBytes } from "../src/data/highlight-transaction";
import { createPublicationService } from "../src/data/publication-service";
import { readerDataCommandForIntent } from "../src/data/reader-data-contracts";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { openOrdinaryHighlightArtifacts } from "../src/data/workspace-artifacts-knowledge";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import { createG4RuntimeFixture, renderFixtureNode } from "./helpers/g4-runtime-fixtures";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const encoder = new TextEncoder(), decoder = new TextDecoder();
let serial = 0;
function operation(bookId?: string): OperationContext {
  return { operationId: `knowledge-artifact-disk-${++serial}`, generation: serial, signal: new AbortController().signal, ...(bookId ? { bookId } : {}) };
}
function take<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.value;
}
function footprint(disk: ReturnType<typeof retirementDiskVault>, root: string) {
  const result = { files: 0, directories: 0, bytes: 0 };
  if (!disk.exists(root)) return result;
  const visit = (path: string) => {
    for (const name of readdirSync(disk.physical(path))) {
      const next = `${path}/${name}`, stat = statSync(disk.physical(next));
      if (stat.isDirectory()) { result.directories++; visit(next); }
      else { result.files++; result.bytes += stat.size; }
    }
  };
  visit(root);
  return result;
}
function ports(disk: ReturnType<typeof retirementDiskVault>) {
  const store = new V3WorkspaceStore(disk.adapter);
  const notes = createV3BookNotes({ vaultAdapter: disk.adapter, workspaceStore: store });
  const publication = take(createPublicationService("knowledge-artifacts-disk", { adapters: [new EpubPublicationAdapter(disk.adapter)] }));
  const service = createV3ReaderDataService({ workspaceStore: store, bookNotes: notes, publicationService: publication, vaultAdapter: disk.adapter });
  return { store, notes, publication, service };
}
async function diskFixture(missingLegacyNote = false) {
  const fixture = await createG4RuntimeFixture("normal", 4, 2, "embedded");
  const disk = retirementDiskVault({ desktopApp: true, observedRm: true });
  try {
    for (const dir of V3_DIRECTORIES) disk.mkdir(`${V3_ROOT}/${dir}`);
    disk.mkdir(V3_ARTIFACTS);
    for (const asset of fixture.files) if (!missingLegacyNote || asset.path !== fixture.notePath) disk.write(asset.path, asset.bytes);
    if (missingLegacyNote) {
      const marker = JSON.parse(decoder.decode(disk.read(V3_MARKER))) as { workspaceId: string };
      disk.write(V3_MARKER, encoder.encode(JSON.stringify({ ...marker, schemaVersion: 2, bookNoteOwnership: "paired-v1" })));
      for (const asset of fixture.files.filter(item => /\/workspace\/books\/[^/]+\.json$/.test(item.path))) {
        const loaded = validateBookDocumentV3(JSON.parse(decoder.decode(asset.bytes)));
        if (!loaded.ok) throw new Error("invalid synthetic owned Book");
        for (const claim of await bookNoteOwnershipFiles(marker.workspaceId, loaded.value.bookId, loaded.value.note.path)) {
          disk.write(`${V3_ROOT}/${claim.path}`, claim.bytes);
        }
      }
    }
    const f = ports(disk);
    take(await f.service.initialize(operation()));
    const { bookId, book, notePath } = fixture;
    const bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`;
    const context = operation(bookId);
    const handle = take(await f.publication.open({ sourceId: bookId, format: "epub", relativePath: book.source.path }, context, { expectedSha256: book.source.sha256 }));
    let locator;
    try {
      const section = handle.content?.()[0];
      if (!section) throw new Error("synthetic EPUB chapter unavailable");
      const root = document.createElement("div");
      for (const node of section.nodes) root.appendChild(renderFixtureNode(node));
      const map = buildSectionTextMap(root, section.sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
      const text = "G4 passage 1-1.", start = map.text.indexOf(text);
      locator = start < 0 ? undefined : captureEpubTextLocatorAt(map, start, start + text.length, "highlight");
    } finally { take(await handle.close(context)); }
    if (!locator) throw new Error("synthetic highlight locator unavailable");
    const readBook = () => {
      const checked = validateBookDocumentV3(JSON.parse(decoder.decode(disk.read(bookPath))));
      if (!checked.ok) throw new Error("invalid fixture BookDocument");
      return checked.value;
    };
    // Pin only the fixture locator here; every operation takes the current complete Book revision/source.
    const createHighlight = (annotationId: string) => {
      const current = readBook();
      return readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId, locator,
        sectionPath: ["G4 Chapter"], expectedRevision: current.revision, expectedSource: current.source });
    };
    return { disk, ...f, bookId, bookPath, notePath, readBook, createHighlight, annotationId: fixture.annotationId };
  } catch (cause) { disk.dispose(); throw cause; }
}

describe("BookNotes scoped working copies on disposable disk", () => {
  it("retires repeated note edits inside the full service operation, without growing artifacts or trash", async () => {
    const f = await diskFixture();
    try {
      const before = footprint(f.disk, V3_ARTIFACTS), trash = footprint(f.disk, ".trash");
      const originalBook = f.disk.read(f.bookPath);
      let unit = take(await f.notes.load(f.bookId, operation(f.bookId))).units[0];
      for (let i = 0; i < 12; i++) {
        const edited = take(await f.service.apply(readerDataCommandForIntent({ kind: "set-note", bookId: f.bookId, annotationId: f.annotationId,
          expectedEntryHash: unit.entryHash, userMarkdown: `Owned note edit ${i} 不改自由区` }), operation(f.bookId)));
        expect(edited).toMatchObject({ kind: "note-updated" });
        expect(edited).not.toHaveProperty("cleanupWarning");
        unit = take(await f.notes.load(f.bookId, operation(f.bookId))).units[0];
        expect(footprint(f.disk, V3_ARTIFACTS)).toEqual(before);
        expect(footprint(f.disk, ".trash")).toEqual(trash);
      }
      expect(f.disk.read(f.bookPath)).toEqual(originalBook);
      const restarted = ports(f.disk);
      take(await restarted.service.initialize(operation()));
      expect(take(await restarted.notes.load(f.bookId, operation(f.bookId))).units[0].noteMarkdown).toBe("Owned note edit 11 不改自由区");
      expect(decoder.decode(f.disk.read(f.notePath))).toContain("Do not rewrite 用户自由区.");
    } finally { f.disk.dispose(); }
  });

  it.each([false, true])("first note publication checks the originating SDK candidate (replaced=%s)", async replaced => {
    const f = await diskFixture(true);
    try {
      const rename = f.disk.adapter.rename.bind(f.disk.adapter);
      let candidate: string | undefined, before: Uint8Array | undefined;
      f.disk.adapter.rename = (path, next, context, onlyCreatedCandidate) => {
        if (path.endsWith("/notes/proposed.md")) {
          candidate = path; before = f.disk.read(path);
          if (replaced) f.disk.replaceIdentity(path, before);
        }
        return rename(path, next, context, onlyCreatedCandidate);
      };
      const annotation = f.readBook().annotations[0];
      const result = await f.notes.patch({ bookId: f.bookId, annotationId: annotation.annotationId, precondition: { kind: "create" },
        payload: { operation: "create-unit", annotationCreatedAt: annotation.createdAt, excerpt: annotation.excerpt, eol: "\n" } }, operation(f.bookId));
      if (!candidate || !before) throw new Error("fixture did not reach first-note publication");
      if (replaced) {
        expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
        expect(f.disk.exists(f.notePath)).toBe(false);
        expect(f.disk.read(candidate)).toEqual(before);
        expect(f.disk.calls.filter(call => call.method === "rename")).toEqual([]);
      } else {
        expect(result).toMatchObject({ ok: true });
        expect(f.disk.read(f.notePath)).toEqual(before);
        expect(footprint(f.disk, V3_ARTIFACTS)).toEqual({ files: 0, directories: 0, bytes: 0 });
      }
    } finally { f.disk.dispose(); }
  });

  it("Stop after fallback final Book publication confirms the pair but retains both preimages", async () => {
    const f = await diskFixture();
    try {
      f.disk.adapter.activateExistingHighlightBookIfUnchanged = undefined;
      const stopped = new AbortController(), context = { ...operation(f.bookId), signal: stopped.signal };
      const nativeRename = f.disk.host.rename;
      let canonicalDispatch = 0;
      f.disk.host.rename = async (file, next) => {
        await nativeRename.call(f.disk.host, file, next);
        if (next === f.bookPath && ++canonicalDispatch === 2) stopped.abort();
      };
      const annotationId = crypto.randomUUID();
      const result = await f.service.apply(f.createHighlight(annotationId), context);
      expect(canonicalDispatch).toBe(2);
      expect(result).toMatchObject({ ok: true, value: { kind: "annotation-created", cleanupWarning: { code: "partial" } } });
      expect(f.readBook().annotations.find(annotation => annotation.annotationId === annotationId)?.projectionState).toBe("consistent");
      expect(take(await f.notes.load(f.bookId, operation(f.bookId))).units.some(unit => unit.annotationId === annotationId)).toBe(true);
      const roots = take(await f.disk.adapter.list(V3_ARTIFACTS, operation()));
      expect(roots.filter(item => f.disk.exists(`${item.path}/notes/previous.md`))).toHaveLength(1);
      expect(roots.filter(item => f.disk.exists(`${item.path}/workspace/books/${f.bookId}.json.old`))).toHaveLength(2);
      expect(f.disk.calls.some(call => call.method === "retire-file" || call.method === "trash")).toBe(false);
    } finally { f.disk.dispose(); }
  });

  it("does not strand the original cleanup owner when a signal throws while unbinding", async () => {
    const f = await diskFixture();
    let stop: (() => void) | undefined;
    try {
      const context = operation(f.bookId), owner = {};
      const original = f.disk.read(f.notePath);
      const unit = take(await f.notes.load(f.bookId, context)).units[0];
      stop = f.notes.beginMutation!(f.bookId, context, owner);
      take(await f.notes.patch({ bookId: f.bookId, annotationId: unit.annotationId,
        precondition: { kind: "update", expectedEntryHash: unit.entryHash },
        payload: { operation: "set-note", noteMarkdown: "Saved Note for signal unbind test" } }, context));
      const saved = f.disk.read(f.notePath);
      const [working] = take(await f.disk.adapter.list(V3_ARTIFACTS, operation()));
      const foreign = `${working.path}/notes/foreign.md`;
      f.disk.write(foreign, encoder.encode("temporary mismatch"));
      let unbinds = 0;
      const signal = new AbortController().signal;
      signal.removeEventListener = () => {
        unbinds++;
        throw new Error("signal unbind failed");
      };
      expect(await f.notes.finishMutation!(f.bookId, { ...context, signal }, owner)).toMatchObject({ ok: false });
      expect(unbinds).toBe(1);
      expect(f.disk.read(`${working.path}/notes/previous.md`)).toEqual(original);
      expect(f.disk.read(f.notePath)).toEqual(saved);
      f.disk.removeFile(foreign);
      take(await f.notes.finishMutation!(f.bookId, context, owner));
      expect(f.disk.exists(working.path)).toBe(false);
      expect(f.disk.read(f.notePath)).toEqual(saved);
    } finally { stop?.(); f.disk.dispose(); }
  });

  it("does not retire from a live owner until the pending Book is finalized, then only resumes the original owner", async () => {
    const f = await diskFixture();
    try {
      const before = f.readBook(), original = f.disk.read(f.notePath), id = crypto.randomUUID();
      const annotation = { ...before.annotations[0], annotationId: id, projectionState: "pending" as const };
      const scope = f.store.beginBookWorkingCopyScope(f.bookId, operation(f.bookId))!;
      const end = f.notes.beginMutation!(f.bookId, scope.context, scope.owner);
      const pending = { ...before, revision: before.revision + 1, annotations: [...before.annotations, annotation] };
      take(await f.store.writeBook({ bookId: f.bookId, precondition: { kind: "update", expectedRevision: before.revision },
        expectedDocument: before, payload: pending }, scope.context));
      take(await f.notes.patch({ bookId: f.bookId, annotationId: id, precondition: { kind: "create" },
        payload: { operation: "create-unit", annotationCreatedAt: annotation.createdAt, excerpt: annotation.excerpt, eol: "\n" } }, scope.context));
      const noteAfter = f.disk.read(f.notePath), pendingBytes = f.disk.read(f.bookPath);
      const [copy] = take(await f.disk.adapter.list(V3_ARTIFACTS, operation())).filter(item => f.disk.exists(`${item.path}/notes/previous.md`));
      const backup = `${copy.path}/notes/previous.md`;
      const staged = footprint(f.disk, V3_ARTIFACTS);
      expect(await f.notes.finishMutation!(f.bookId, scope.context, scope.owner)).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(f.disk.read(backup)).toEqual(original);
      expect(f.disk.read(f.bookPath)).toEqual(pendingBytes);
      expect(f.disk.read(f.notePath)).toEqual(noteAfter);
      expect(footprint(f.disk, V3_ARTIFACTS)).toEqual(staged);
      end(); scope.end();
      const continuation = f.store.beginBookWorkingCopyScope(f.bookId, operation(f.bookId), scope.owner)!;
      const stop = f.notes.beginMutation!(f.bookId, continuation.context, continuation.owner);
      const final = { ...pending, revision: pending.revision + 1, annotations: [...before.annotations, { ...annotation, projectionState: "consistent" as const }] };
      expect(await f.notes.finishMutation!(f.bookId, continuation.context, {})).toMatchObject({ ok: false });
      expect(await f.notes.patch({ bookId: f.bookId, annotationId: id, precondition: { kind: "create" },
        payload: { operation: "create-unit", annotationCreatedAt: annotation.createdAt, excerpt: annotation.excerpt, eol: "\n" } }, scope.context)).toMatchObject({ ok: false, error: { code: "conflict" } });
      take(await f.store.writeBook({ bookId: f.bookId, precondition: { kind: "update", expectedRevision: pending.revision },
        expectedDocument: pending, payload: final }, continuation.context));
      take(await f.store.retireBookWorkingCopies(f.bookId, final, continuation.context, scope.owner));
      take(await f.notes.finishMutation!(f.bookId, continuation.context, scope.owner));
      stop(); continuation.end();
      expect(footprint(f.disk, V3_ARTIFACTS)).toEqual({ files: 0, directories: 0, bytes: 0 });
      expect(f.disk.read(f.notePath)).toEqual(noteAfter);
      expect(footprint(f.disk, ".trash")).toEqual({ files: 0, directories: 0, bytes: 0 });
    } finally { f.disk.dispose(); }
  });
});

describe("ordinary highlight checkpoints on disposable disk", () => {
  it("reads back a terminal written before a late throw and never re-dispatches it", async () => {
    const f = await diskFixture();
    try {
      const { workspaceId } = JSON.parse(decoder.decode(f.disk.read(V3_MARKER))) as { workspaceId: string };
      const id = crypto.randomUUID(), context = operation(f.bookId);
      const { slots } = await ordinaryHighlightArtifact(V3_ROOT, workspaceId, f.bookId, "create", id);
      const artifact = await openOrdinaryHighlightArtifacts(f.disk.adapter, workspaceId, f.bookId, "create", id, "new", () => true);
      const binding = { workspaceId, bookId: f.bookId, notePath: f.notePath };
      const bytes = encoder.encode("disposable exact evidence");
      expect(take(await artifact.observeRoot(context))).toBe(false);
      expect(take(await artifact.createEvidence(bytes, context))).toBe(true);
      const create = f.disk.adapter.create.bind(f.disk.adapter);
      let dispatched = 0, checked = 0;
      f.disk.adapter.create = async (...args) => {
        const result = await create(...args);
        if (args[0] === slots[1].path) {
          dispatched++;
          expect(result.ok).toBe(true);
          throw new Error("terminal completed before a late transport error");
        }
        return result;
      };
      const verifiedPair = async () => { checked++; return true; };
      expect(await artifact.recordVerifiedTerminal(binding, bytes, verifiedPair, context)).toBe(true);
      expect(Array.from(f.disk.read(slots[1].path))).toEqual(Array.from(await ordinaryHighlightTerminalBytes(artifact.stage, binding, bytes)));
      expect(await artifact.recordVerifiedTerminal(binding, bytes, verifiedPair, context)).toBe(true);
      expect({ dispatched, checked }).toEqual({ dispatched: 1, checked: 2 });
      expect(Array.from(f.disk.read(artifact.evidencePath))).toEqual(Array.from(bytes));
    } finally { f.disk.dispose(); }
  });

  it("does not inherit evidence creation or retirement authority in a recovery observer", async () => {
    const f = await diskFixture();
    try {
      const { workspaceId } = JSON.parse(decoder.decode(f.disk.read(V3_MARKER))) as { workspaceId: string };
      const id = crypto.randomUUID(), ctx = operation(f.bookId);
      const active = await openOrdinaryHighlightArtifacts(f.disk.adapter, workspaceId, f.bookId, "remove", id, "new", () => true);
      const viewer = await openOrdinaryHighlightArtifacts(f.disk.adapter, workspaceId, f.bookId, "remove", id, "recovery", () => true);
      const evidence = encoder.encode("private evidence stays under its originating owner");
      expect(take(await viewer.observeRoot(ctx))).toBe(false);
      expect(await viewer.createEvidence(evidence, ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(take(await active.observeRoot(ctx))).toBe(false);
      take(await active.createEvidence(evidence, ctx));
      expect(Array.from(take(await viewer.readEvidence(ctx)))).toEqual(Array.from(evidence));
      const proof = { binding: { workspaceId, bookId: f.bookId, notePath: f.notePath }, marker: f.disk.read(V3_MARKER),
        book: f.disk.read(f.bookPath), note: f.disk.read(f.notePath), ownership: [] };
      const calls = f.disk.calls.length;
      expect(await viewer.retireVerifiedPair(proof, ctx)).toMatchObject({ cleanup: { status: "retained", path: active.stage, reason: "highlight-retirement-unconfirmed" } });
      expect(f.disk.calls.slice(calls)).toEqual([]);
      expect(Array.from(f.disk.read(active.evidencePath))).toEqual(Array.from(evidence));
    } finally { f.disk.dispose(); }
  });


  it.each(["event", "same-byte identity replacement", "before retirement"] as const)(
    "rejects stale highlight writes through the SDK after a marker %s", async mode => {
      const f = await diskFixture();
      try {
        const marker = f.disk.read(V3_MARKER);
        const { workspaceId } = JSON.parse(decoder.decode(marker)) as { workspaceId: string };
        const annotationId = crypto.randomUUID();
        const layout = await ordinaryHighlightArtifact(V3_ROOT, workspaceId, f.bookId, "create", annotationId);
        const [evidence, terminal] = layout.slots.map(slot => slot.path);
        const listeners = f.disk.listenerCount();
        let changed = false;
        let latestBook: Uint8Array | undefined, latestNote: Uint8Array | undefined, latestEvidence: Uint8Array | undefined;
        const advance = () => {
          if (changed) throw new Error("fixture reached the same dispatch twice");
          latestBook = f.disk.read(f.bookPath);
          latestNote = f.disk.read(f.notePath);
          latestEvidence = f.disk.read(evidence);
          changed = true;
          if (mode === "same-byte identity replacement") f.disk.replaceIdentity(V3_MARKER, marker);
          else f.disk.emit("modify", f.disk.lookup(V3_MARKER));
        };
        const process = f.disk.host.process.bind(f.disk.host);
        if (mode === "before retirement") {
          f.disk.state.beforeRetirement = request => {
            if (request.kind === "highlight-transaction") advance();
          };
        } else {
          f.disk.host.process = (file, transform) => process(file, current => {
            if (!changed && file.path === f.bookPath) advance();
            return transform(current);
          });
        }
        const start = f.disk.calls.length;
        const result = await f.service.apply(f.createHighlight(annotationId), operation(f.bookId));
        expect(changed).toBe(true);
        expect(f.disk.read(V3_MARKER)).toEqual(marker);
        expect(f.disk.read(f.bookPath)).toEqual(latestBook);
        expect(f.disk.read(f.notePath)).toEqual(latestNote);
        expect(f.disk.read(evidence)).toEqual(latestEvidence);
        expect(f.disk.exists(terminal)).toBe(false);
        expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
        const calls = f.disk.calls.slice(start);
        expect(calls.filter(call => call.method === "process")).toHaveLength(mode === "before retirement" ? 3 : 0);
        expect(calls.some(call => call.method === "retire-file" || call.method === "rmdir" || call.method === "trash")).toBe(false);
        expect(f.disk.listenerCount()).toBe(listeners);
      } finally { f.disk.dispose(); }
    });

  it("retires checkpoints only after the canonical Book and Markdown land; create/remove stays at zero residue", async () => {
    const f = await diskFixture();
    try {
      const baseline = footprint(f.disk, V3_ARTIFACTS), trash = footprint(f.disk, ".trash");
      const noteBefore = f.disk.read(f.notePath), revision = f.readBook().revision;
      const entryListeners = f.disk.listenerCount();
      const retired: string[] = [];
      f.disk.state.beforeRetirement = request => {
        if (request.kind !== "highlight-transaction") return;
        const [preimage] = request.files;
        const record = JSON.parse(decoder.decode(f.disk.read(preimage.path))) as { annotationId: string; kind: string };
        const current = f.readBook();
        if (record.kind === "create") expect(current.annotations.find(a => a.annotationId === record.annotationId)?.projectionState).toBe("consistent");
        else expect(current.tombstones?.find(t => t.annotationId === record.annotationId)?.status).toBe("finalized");
        expect(decoder.decode(f.disk.read(f.notePath)).includes(record.annotationId)).toBe(record.kind === "create");
        retired.push(record.kind);
      };
      for (let i = 0; i < 6; i++) {
        const id = crypto.randomUUID();
        const created = take(await f.service.apply(f.createHighlight(id), operation(f.bookId)));
        if (created.kind !== "annotation-created") throw new Error("unexpected create outcome");
        expect(created).not.toHaveProperty("cleanupWarning");
        expect(footprint(f.disk, V3_ARTIFACTS)).toEqual(baseline);
        const removed = take(await f.service.apply(readerDataCommandForIntent({ kind: "remove-highlight", bookId: f.bookId,
          annotationId: id, expectedEntryHash: created.entryHash }), operation(f.bookId)));
        expect(removed).toMatchObject({ kind: "annotation-removed" });
        expect(removed).not.toHaveProperty("cleanupWarning");
        expect(footprint(f.disk, V3_ARTIFACTS)).toEqual(baseline);
        expect(footprint(f.disk, ".trash")).toEqual(trash);
        expect(f.disk.read(f.notePath)).toEqual(noteBefore);
      }
      expect(retired).toEqual(Array.from({ length: 6 }, () => ["create", "remove"]).flat());
      expect(f.disk.listenerCount()).toBe(entryListeners);
      const restart = ports(f.disk);
      take(await restart.service.initialize(operation()));
      expect(take(await restart.store.readBook(f.bookId, operation(f.bookId))).revision).toBe(revision + 24);
      expect(take(await restart.notes.load(f.bookId, operation(f.bookId))).units.map(unit => unit.annotationId)).toEqual([f.annotationId]);
    } finally { f.disk.dispose(); }
  });

  it.each(["same-bytes", "foreign-member"] as const)("retains %s without retrying a canonical write", async mode => {
    const f = await diskFixture();
    try {
      const { workspaceId } = JSON.parse(decoder.decode(f.disk.read(V3_MARKER))) as { workspaceId: string };
      const id = crypto.randomUUID();
      const layout = await ordinaryHighlightArtifact(V3_ROOT, workspaceId, f.bookId, "create", id);
      const [evidence, terminal] = layout.slots.map(slot => slot.path), sibling = `${layout.root}/foreign.bin`;
      const foreign = encoder.encode("unrelated same-directory bytes");
      let raw: Uint8Array | undefined;
      f.disk.state.beforeRetirement = request => {
        if (request.kind !== "highlight-transaction") return;
        raw = f.disk.read(evidence);
        if (mode === "same-bytes") f.disk.replaceIdentity(evidence, raw);
        else {
          f.disk.write(sibling, foreign);
          f.disk.write(terminal, foreign); // Occupied terminal can never be overwritten/adopted.
        }
      };
      const requested = f.createHighlight(id), calls = f.disk.calls.length;
      const result = await f.service.apply(requested, operation(f.bookId));
      expect(result).toMatchObject({ ok: true, value: { kind: "annotation-created", cleanupWarning: { code: "partial" } } });
      if (!raw || !result.ok || result.value.kind !== "annotation-created") throw new Error("fixture did not reach artifact retirement");
      expect(f.disk.read(evidence)).toEqual(raw);
      if (mode === "same-bytes") {
        expect(Array.from(f.disk.read(terminal))).toEqual(Array.from(await ordinaryHighlightTerminalBytes(layout.root, { workspaceId, bookId: f.bookId, notePath: f.notePath }, raw)));
      } else {
        expect(result.value.cleanupWarning?.cause).toMatchObject({ verifiedCommitted: true, kind: "highlight-maintenance-proof-unconfirmed" });
        expect(Array.from(f.disk.read(sibling))).toEqual(Array.from(foreign));
        expect(Array.from(f.disk.read(terminal))).toEqual(Array.from(foreign));
      }
      expect(f.readBook().annotations.find(annotation => annotation.annotationId === id)?.projectionState).toBe("consistent");
      expect(f.disk.calls.slice(calls).filter(call => call.method === "process")).toHaveLength(3);
      expect(f.disk.calls.slice(calls).some(call => call.method === "retire-file" || call.method === "trash")).toBe(false);
      expect(footprint(f.disk, ".trash")).toEqual({ files: 0, directories: 0, bytes: 0 });
    } finally { f.disk.dispose(); }
  });
});
