import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { describe, expect, it, vi } from "vitest";
import { buildSectionTextMap, captureEpubTextLocatorAt } from "../src/anchor";
import { createDomainError, EPUB_TEXT_NORMALIZATION, errorResult, okResult, type OperationContext } from "../src/data/contracts";
import type { SettledWorkingCopyRemoval, VaultAdapter } from "../src/data/adapter-contracts";
import { parseSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { readerDataCommandForIntent } from "../src/data/reader-data-contracts";
import { decodeOrdinaryHighlightEvidence, encodeOrdinaryHighlightEvidence, highlightDigest, ordinaryHighlightArtifact, ordinaryHighlightTerminalBytes } from "../src/data/highlight-transaction";
import { inspectOrdinaryHighlightMaintenanceEvidence } from "../src/data/bootstrap-responsibilities";
import { V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { inspectWorkingCopy } from "../src/data/working-copy-retirement";
import { createG4RuntimeFixture, g4FixtureContext, g4FixturePorts, renderFixtureNode } from "./helpers/g4-runtime-fixtures";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

type MemoryHighlightVault = G3MemoryVault & {
  activateExistingHighlightBookIfUnchanged: NonNullable<VaultAdapter["activateExistingHighlightBookIfUnchanged"]>;
  removeSettledWorkingCopy: NonNullable<VaultAdapter["removeSettledWorkingCopy"]>;
};

function installMemoryRetirement(vault: G3MemoryVault) {
  const host = vault as unknown as VaultAdapter;
  host.removeSettledWorkingCopy = async (request: SettledWorkingCopyRemoval, context: OperationContext) => {
    const inspected = await inspectWorkingCopy(host, request, context);
    if (!inspected.ok) return inspected;
    for (const file of request.files) {
      const deleted = await vault.delete(file.path, context);
      if (!deleted.ok) return deleted;
    }
    for (const directory of [...request.directories].sort((a, b) => b.length - a.length)) {
      vault.calls.push({ method: "rmdir", path: directory, context });
      const occupied = [...vault.files.keys(), ...vault.dirs].some(member => member.startsWith(`${directory}/`));
      if (occupied) return errorResult(context.operationId, createDomainError("conflict", { message: "fixture directory is not empty" }));
      vault.dirs.delete(directory);
    }
    return okResult(context.operationId, {});
  };
}

function installBookActivator(vault: G3MemoryVault, bookPath: string) {
  if (!vault.files.has(bookPath)) throw new Error("canonical Book fixture is missing");
  return vi.spyOn(vault, "activateExistingHighlightBookIfUnchanged");
}

async function secondPassageLocator(fixture: Awaited<ReturnType<typeof createG4RuntimeFixture>>, context: OperationContext) {
  const book = fixture.book;
  const opened = await fixture.publication.open({ sourceId: fixture.bookId, format: "epub", relativePath: book.source.path }, context,
    { expectedSha256: book.source.sha256 });
  if (!opened.ok || !opened.value.content) throw new Error("synthetic EPUB must expose its parsed chapter");
  const handle = opened.value;
  try {
    const sections = handle.content?.();
    if (!sections?.length) throw new Error("synthetic EPUB chapter content is unavailable");
    const section = sections[0];
    const root = document.createElement("div");
    for (const node of section.nodes) root.appendChild(renderFixtureNode(node));
    const map = buildSectionTextMap(root, section.sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    const exact = "G4 passage 1-1.";
    const start = map.text.indexOf(exact);
    const locator = start < 0 ? undefined : captureEpubTextLocatorAt(map, start, start + exact.length, "highlight");
    if (!locator) throw new Error("second synthetic passage was not capturable");
    return locator;
  } finally {
    const closed = await handle.close({ ...context, signal: new AbortController().signal });
    if (!closed.ok) throw new Error(JSON.stringify(closed));
  }
}

function persistedBook(vault: G3MemoryVault, bookId: string) {
  const raw = vault.files.get(`${V3_ROOT}/workspace/books/${bookId}.json`);
  if (!raw) throw new Error("BookDocument disappeared from the disposable fixture");
  return JSON.parse(decoder.decode(raw));
}

function mutationCalls(vault: G3MemoryVault, offset: number) {
  return vault.calls.slice(offset).filter(call => ["create", "write", "activate", "book-activate", "rename", "delete", "cleanup", "mkdir"].includes(call.method));
}

describe("ordinary schema3 highlight transaction recovery", () => {
  it("keeps one durable preimage and preserves an external free-area edit across a fresh service after an unknown note activation", async () => {
    const fixture = await createG4RuntimeFixture("normal", 4, 2, "embedded");
    const vault = fixture.vault as MemoryHighlightVault;
    installMemoryRetirement(vault);
    const context = g4FixtureContext(fixture.bookId);
    const marker = JSON.parse(decoder.decode(vault.files.get(V3_MARKER)!));
    expect(marker).toMatchObject({ schemaVersion: 3, bookNoteOwnership: "markdown-id-v1" });

    const bookPath = `${V3_ROOT}/workspace/books/${fixture.bookId}.json`;
    const notePath = fixture.notePath;
    const activation = installBookActivator(vault, bookPath);
    const locator = await secondPassageLocator(fixture, context);
    const annotationId = crypto.randomUUID();
    const intent = { kind: "create-highlight" as const, bookId: fixture.bookId, annotationId,
      expectedRevision: fixture.book.revision, expectedSource: { ...fixture.book.source }, locator, sectionPath: ["G4 Chapter"] };
    const command = readerDataCommandForIntent(intent);
    const layout = await ordinaryHighlightArtifact(vault.workspaceRoot, marker.workspaceId, fixture.bookId, "create", annotationId);
    let externalNote: Uint8Array | undefined;
    let injected = false;
    const originalNote = Uint8Array.from(vault.files.get(notePath)!);

    vault.hook = async (call, phase) => {
      if (injected || phase !== "after" || call.method !== "activate" || call.path !== notePath) return;
      injected = true;
      const current = Uint8Array.from(vault.files.get(notePath)!);
      const parsed = await parseSemanticBookNoteV3(current, fixture.bookId, marker.workspaceId);
      if (!parsed.ok) throw new Error(`activated transaction note did not parse: ${parsed.reason}`);
      const unit = parsed.value.units.find(item => item.annotationId === annotationId);
      if (!unit) throw new Error("newly activated unit was missing at the editor interleaving point");
      const originalText = decoder.decode(current);
      const changedText = originalText.replace("Do not rewrite 用户自由区.", "External editor changed the free area after activation.");
      if (changedText === originalText) throw new Error("the synthetic free area was not present for external editing");
      const changed = encoder.encode(changedText);
      const checkedEdit = await parseSemanticBookNoteV3(changed, fixture.bookId, marker.workspaceId);
      if (!checkedEdit.ok || checkedEdit.value.units.find(item => item.annotationId === annotationId)?.entryHash !== unit.entryHash) {
        throw new Error("external free-area edit unexpectedly changed the managed target");
      }
      externalNote = changed;
      vault.files.set(notePath, externalNote.slice());
      return createDomainError("failed", { message: "simulated host error after conditional note activation" });
    };

    const callsBefore = vault.calls.length;
    const result = await fixture.service.apply(command, context);
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(injected).toBe(true);
    expect(activation.mock.calls.length).toBeGreaterThan(0);
    expect(activation.mock.calls.every(([path]) => path === bookPath)).toBe(true);
    expect(externalNote).toBeDefined();
    expect(externalNote).not.toEqual(originalNote);
    expect(decoder.decode(externalNote!)).toContain("External editor changed the free area after activation.");
    expect(vault.files.get(notePath)).toEqual(externalNote);
    expect(persistedBook(vault, fixture.bookId)).toMatchObject({
      annotations: expect.arrayContaining([expect.objectContaining({ annotationId, projectionState: "pending" })]),
    });

    const evidencePath = layout.slots[0].path;
    const evidence = vault.files.get(evidencePath);
    expect(evidence, "the operation-owned preimage must survive an uncertain result").toBeDefined();
    if (!evidence) throw new Error("persistent highlight evidence was not written");
    const evidenceRecord = JSON.parse(decoder.decode(evidence));
    expect(evidenceRecord).toMatchObject({ type: "ob-ebook-ordinary-highlight-v1", kind: "create", annotationId,
      binding: { workspaceId: marker.workspaceId, bookId: fixture.bookId, notePath } });
    const decoded = decodeOrdinaryHighlightEvidence(evidence, evidenceRecord.binding);
    expect(decoded, "freshly written evidence must reopen under the same three identities").toBeDefined();
    const reopen = (row: unknown) => decodeOrdinaryHighlightEvidence(encoder.encode(JSON.stringify(row)), decoded!.binding);
    for (const patch of [
      { entryHash: [evidenceRecord.entryHash] }, { annotationId: [annotationId] }, { annotationId: "other" },
      { binding: null }, { binding: { ...decoded!.binding, extra: true } }, { binding: { ...decoded!.binding, notePath: "../outside" } },
      { target: [] }, { target: { ...evidenceRecord.target, projectionState: "consistent" } },
      { target: { ...evidenceRecord.target, locator: null } }, { pendingAt: 1 }, { finalizedAt: "invalid" },
      { beforeBook: "{" }, { confirmedNoteRemoval: false }, { type: "ob-ebook-highlight-removal-v2", confirmedNoteRemoval: true },
    ]) expect(reopen({ ...evidenceRecord, ...patch }), Object.keys(patch).join(",")).toBeUndefined();
    expect(reopen(null)).toBeUndefined();
    expect(reopen([evidenceRecord])).toBeUndefined();
    const at = decoded!.change.final.updatedAt;
    const removal = { ...evidenceRecord, kind: "remove", beforeBook: JSON.stringify(decoded!.change.final), pendingAt: at,
      target: { annotationId, expectedEntryHash: evidenceRecord.entryHash, createdAt: at, status: "pending" } };
    expect(reopen(removal)?.change.kind).toBe("remove");
    const combined = { ...removal, type: "ob-ebook-highlight-removal-v2", confirmedNoteRemoval: true };
    expect(reopen(combined)?.change.confirmedNoteRemoval).toBe(true);
    expect(reopen({ ...combined, confirmedNoteRemoval: 1 })).toBeUndefined();
    expect(reopen({ ...combined, entryHash: "sha256:" + "a".repeat(64) })).toBeUndefined();
    expect(Object.keys(evidenceRecord)).toEqual(["type", "operationId", "binding", "kind", "annotationId", "entryHash", "marker", "beforeBook",
      "beforeNote", "pendingAt", "finalizedAt", "target", "noteAfterSha256"]);
    const withBom = (bytes: Uint8Array) => Uint8Array.from([0xEF, 0xBB, 0xBF, ...bytes]);
    const markerBytes = withBom(decoded!.marker), bookBytes = withBom(decoded!.beforeBook);
    const noteBytes = encoder.encode("﻿free Markdown\r\n用户文本\r\n");
    const slab = new Uint8Array([99, 2, 3, 4, 99]), nextNote = slab.subarray(1, -1);
    const wire = await encodeOrdinaryHighlightEvidence(decoded!.change, decoded!.binding, context.operationId, markerBytes, bookBytes, noteBytes, nextNote);
    const roundTrip = decodeOrdinaryHighlightEvidence(wire, decoded!.binding);
    expect(roundTrip).toBeDefined();
    expect([...roundTrip!.marker]).toEqual([...markerBytes]);
    expect([...roundTrip!.beforeBook]).toEqual([...bookBytes]);
    expect([...roundTrip!.beforeNote]).toEqual([...noteBytes]);
    expect(roundTrip!.noteAfterSha256).toBe(await highlightDigest(new Uint8Array([2, 3, 4])));
    expect(roundTrip!.noteAfterSha256).not.toBe(await highlightDigest(slab));
    expect(decodeOrdinaryHighlightEvidence(wire, { ...decoded!.binding, workspaceId: "different" })).toBeUndefined();
    expect([...vault.files.keys()].filter(path => path.startsWith(`${layout.root}/`))).toEqual([evidencePath]);
    expect(mutationCalls(vault, callsBefore).some(call => call.method === "rename"
      && (call.path === bookPath || call.next === bookPath))).toBe(false);
    expect(mutationCalls(vault, callsBefore).filter(call => call.method === "create" && call.path.startsWith(`${layout.root}/`)))
      .toHaveLength(1);

    const pendingBook = Uint8Array.from(vault.files.get(bookPath)!);
    const retainedEvidence = Uint8Array.from(evidence);
    vault.hook = undefined;
    const restarted = g4FixturePorts(vault);
    const revalidated = await restarted.store.validateExistingWorkspace(g4FixtureContext());
    expect(revalidated.ok, "fresh Store must validate persisted workspace identity without writes").toBe(true);
    const retryStart = vault.calls.length;
    const retried = await restarted.service.apply(command, g4FixtureContext(fixture.bookId));
    expect(retried).toMatchObject({ ok: false, error: { code: "partial",
      message: "Original highlight Markdown phase is uncertain; never replay" } });
    expect(mutationCalls(vault, retryStart)).toEqual([]);
    expect(vault.files.get(notePath)).toEqual(externalNote);
    expect(vault.files.get(bookPath)).toEqual(pendingBook);
    expect(vault.files.get(evidencePath)).toEqual(retainedEvidence);

    const malformed = encoder.encode(JSON.stringify({ ...evidenceRecord, entryHash: [evidenceRecord.entryHash] }));
    vault.files.set(evidencePath, malformed.slice());
    const damagedStart = vault.calls.length;
    const damaged = await restarted.service.apply(command, g4FixtureContext(fixture.bookId));
    expect(damaged).toMatchObject({ ok: false, error: { code: "partial",
      message: "Original highlight recovery evidence changed; never replay" } });
    expect(mutationCalls(vault, damagedStart)).toEqual([]);
    expect(vault.files.get(notePath)).toEqual(externalNote);
    expect(vault.files.get(bookPath)).toEqual(pendingBook);
    expect(vault.files.get(evidencePath)).toEqual(malformed);
    expect([...vault.files.keys()].filter(path => path.startsWith(`${layout.root}/`))).toEqual([evidencePath]);
  });

  it.each(["wrong-operation", "malformed", "no-index", "unsafe-child", "aborted", "unavailable"] as const)(
    "refuses Book edits if discovery is untrustworthy (%s)", async fault => {
      const { vault, bookId, book } = await createG4RuntimeFixture("normal", 4, 2, "embedded");
      const { store, notes, publication } = g4FixturePorts(vault);
      const application = createV3ReaderDataService({ workspaceStore: store, bookNotes: notes,
        publicationService: publication, vaultAdapter: vault });
      expect(await store.validateExistingWorkspace(g4FixtureContext())).toMatchObject({ ok: true });
      const controller = new AbortController();
      const context = { ...g4FixtureContext(bookId), signal: controller.signal };
      if (fault === "no-index") Object.defineProperty(vault, "listJsonStagingRoots", { value: undefined });
      else if (fault === "unsafe-child") {
        const root = V3_ROOT + "/workspace/artifacts/ob-ebook-staging-" + crypto.randomUUID();
        vi.spyOn(vault, "listJsonStagingRoots").mockResolvedValue(okResult(context.operationId, [{ path: root, kind: "folder" }]));
        const list = vault.list.bind(vault);
        vi.spyOn(vault, "list").mockImplementation((path, ctx) => path === root
          ? Promise.resolve(okResult(ctx.operationId, [{ path: root + "/../foreign.file", kind: "file" as const }])) : list(path, ctx));
      } else {
        vi.spyOn(store, "outstandingBookHighlight").mockImplementation(async () => {
          if (fault === "unavailable") throw new Error("unavailable");
          if (fault === "malformed") return undefined as never;
          if (fault === "aborted") controller.abort();
          return okResult(fault === "wrong-operation" ? "other-operation" : context.operationId, null);
        });
      }
      const start = vault.calls.length;
      const result = await application.setLibraryMark!({ bookId, mark: "completed",
        expectedRevision: book.revision, expectedDocument: book, value: true }, context);
      expect(result).toMatchObject({ ok: false, error: {
        code: fault === "aborted" ? "cancelled" : fault === "no-index" ? "unsupported"
          : fault === "unsafe-child" || fault === "unavailable" ? "partial" : "security-rejected",
      } });
      expect(mutationCalls(vault, start)).toEqual([]);
    });

  async function interruptHighlight(kind: "create" | "remove", interruption: "before" | "after") {
    const f = await createG4RuntimeFixture("normal", 4, 2, "embedded");
    const { vault, bookId, otherBookId, notePath, service, book } = f;
    installMemoryRetirement(vault);
    const context = g4FixtureContext(bookId), locator = await secondPassageLocator(f, context);
    const annotationId = kind === "create" ? crypto.randomUUID() : f.annotationId;
    const aggregate = await f.notes.load(bookId, context);
    if (!aggregate.ok) throw new Error(aggregate.error.message);
    const entry = aggregate.value.units.find(item => item.annotationId === f.annotationId)!;
    const command = kind === "create"
      ? readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId, locator,
        expectedRevision: book.revision, expectedSource: book.source, sectionPath: ["G4 Chapter"] })
      : readerDataCommandForIntent({ kind: "remove-highlight-and-note", bookId, annotationId, confirmed: true,
        expectedEntryHash: entry.entryHash });
    const bookPath = V3_ROOT + "/workspace/books/" + bookId + ".json";
    const { workspaceId } = JSON.parse(decoder.decode(vault.files.get(V3_MARKER)!)) as { workspaceId: string };
    const layout = await ordinaryHighlightArtifact(vault.workspaceRoot, workspaceId, bookId, kind, annotationId);
    const [evidencePath, terminal] = layout.slots.map(slot => slot.path);
    vault.hook = (call, phase) => call.method === "activate" && call.path === notePath && phase === interruption
      ? createDomainError("failed", { message: "interrupted Markdown activation" }) : undefined;
    expect(await service.apply(command, context)).toMatchObject({ ok: false, error: { code: "partial" } });
    vault.hook = undefined;

    const restarted = g4FixturePorts(vault);
    const application = createV3ReaderDataService({ workspaceStore: restarted.store, bookNotes: restarted.notes,
      publicationService: restarted.publication, vaultAdapter: vault });
    expect(await restarted.store.validateExistingWorkspace(g4FixtureContext())).toMatchObject({ ok: true });
    const original = persistedBook(vault, bookId);
    return { f, vault, bookId, otherBookId, annotationId, notePath, service, book, bookPath, layout, evidencePath,
      terminal, original, entry, locator, application, context, restarted, command };
  }

  it.each((["create", "remove"] as const).flatMap(kind =>
    (["before", "after"] as const).flatMap(interruption =>
      (["original", "restarted"] as const).map(session => ({ kind, interruption, session })))))(
    "refuses legacy repair after $kind evidence vanishes ($interruption Markdown, $session)", async ({ kind, interruption, session }) => {
      const { vault, bookId, service, application, bookPath, notePath, layout, evidencePath, original } =
        await interruptHighlight(kind, interruption);
      const removeEvidence = () => {
        expect(vault.files.delete(evidencePath)).toBe(true);
        expect(vault.dirs.delete(layout.root)).toBe(true);
      };
      const current = session === "original" ? service : application;
      const beforeBook = vault.files.get(bookPath)!.slice(), beforeNote = vault.files.get(notePath)!.slice();
      let read = false, lost = false;
      if (session === "original") removeEvidence();
      else vault.hook = (call, at) => {
        if (at === "after" && call.method === "read" && call.path === evidencePath) read = true;
        if (!lost && read && at === "before" && call.method === "exists" && call.path === layout.root) {
          removeEvidence();
          lost = true;
        }
        return undefined;
      };
      const first = vault.calls.length;
      const result = await current.reconcile(bookId, g4FixtureContext(bookId));
      if (session === "restarted") expect(lost).toBe(true);
      expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
      vault.hook = undefined;
      expect(await current.reconcile(bookId, g4FixtureContext(bookId))).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(await current.setLibraryMark!({ bookId, mark: "completed",
        expectedRevision: original.revision, expectedDocument: original, value: true }, g4FixtureContext(bookId)))
        .toMatchObject({ ok: false, error: { code: "partial" } });
      expect(mutationCalls(vault, first)).toEqual([]);
      expect(vault.files.get(bookPath)).toEqual(beforeBook);
      expect(vault.files.get(notePath)).toEqual(beforeNote);
    });

  it.each((["create", "remove"] as const).flatMap(kind =>
    (["reconcile", "retry"] as const).map(action => ({ kind, action }))))(
    "remembers $kind evidence first discovered after the staging directory snapshot ($action)", async ({ kind, action }) => {
      const { vault, bookId, application, layout, evidencePath, bookPath, notePath, command } =
        await interruptHighlight(kind, "before");
      const beforeBook = vault.files.get(bookPath)!.slice(), beforeNote = vault.files.get(notePath)!.slice();
      const evidence = vault.files.get(evidencePath)!.slice();
      expect(vault.files.delete(evidencePath)).toBe(true);
      expect(vault.dirs.delete(layout.root)).toBe(true);
      let delivered = false;
      vault.hook = (call, at) => {
        if (!delivered && call.method === "json-roots" && at === "after") {
          vault.dirs.add(layout.root);
          vault.files.set(evidencePath, evidence);
          delivered = true;
        }
        return undefined;
      };
      const start = vault.calls.length;
      if (action === "retry") {
        expect(await application.apply(command, g4FixtureContext(bookId))).toMatchObject({ ok: false, error: { code: "partial" } });
      } else {
        expect(await application.reconcile(bookId, g4FixtureContext(bookId))).toMatchObject({ ok: true,
          value: { diagnostics: expect.arrayContaining([expect.objectContaining({
            kind: kind === "remove" ? "delete-conflict" : "pending-missing-projection",
          })]) } });
      }
      expect(delivered).toBe(true);
      vault.hook = undefined;
      expect(vault.files.delete(evidencePath)).toBe(true);
      expect(vault.dirs.delete(layout.root)).toBe(true);
      expect(await application.reconcile(bookId, g4FixtureContext(bookId))).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(mutationCalls(vault, start)).toEqual([]);
      expect(vault.files.get(bookPath)).toEqual(beforeBook);
      expect(vault.files.get(notePath)).toEqual(beforeNote);
    });

  it.each(["disappeared", "malformed", "mismatched", "unavailable"] as const)(
    "retains a known remove transaction across separate attempts when evidence is %s", async fault => {
      const { vault, bookId, application, restarted, layout, evidencePath, bookPath, notePath } =
        await interruptHighlight("remove", "before");
      const beforeBook = vault.files.get(bookPath)!.slice(), beforeNote = vault.files.get(notePath)!.slice();
      const start = vault.calls.length;
      expect(await application.reconcile(bookId, g4FixtureContext(bookId))).toMatchObject({ ok: true,
        value: { diagnostics: expect.arrayContaining([expect.objectContaining({ kind: "delete-conflict" })]) } });
      if (fault === "disappeared") {
        expect(vault.files.delete(evidencePath)).toBe(true);
        expect(vault.dirs.delete(layout.root)).toBe(true);
      } else if (fault === "unavailable") {
        Object.defineProperty(restarted.store, "inspectOrdinaryHighlight", { value: undefined });
      } else {
        vi.spyOn(restarted.store, "inspectOrdinaryHighlight").mockResolvedValue(
          fault === "malformed" ? undefined as never : okResult("foreign-inspection", null));
      }
      expect(await application.reconcile(bookId, g4FixtureContext(bookId))).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(mutationCalls(vault, start)).toEqual([]);
      expect(vault.files.get(bookPath)).toEqual(beforeBook);
      expect(vault.files.get(notePath)).toEqual(beforeNote);
    });

  it.each(["create", "remove"] as const)("protects an interrupted %s pair across a restart until explicit reconciliation", async kind => {
    const { f, vault, bookId, otherBookId, notePath, book, bookPath, layout, evidencePath, terminal,
      original, entry, locator, application, annotationId, context } = await interruptHighlight(kind, "after");
    const { href, range, quote } = locator.payload;
    const bookmark = { bookmarkId: crypto.randomUUID(), createdAt: original.updatedAt, locator: {
      kind: "epub-text", href, range: { ...range, end: range.start },
      quote: { ...quote, exact: "", suffix: (quote.exact + quote.suffix).slice(0, 16) },
    } };
    const pending = vault.files.get(bookPath)!.slice(), note = vault.files.get(notePath)!.slice();
    const evidence = vault.files.get(evidencePath)!.slice();
    const add = (doc: typeof book) => application.apply({ kind: "add-bookmark", bookId,
      payload: { expectedDocument: doc, bookmark } }, g4FixtureContext(bookId));
    const mark = (id: string) => application.setLibraryMark!({ bookId: id, mark: "completed",
      expectedRevision: persistedBook(vault, id).revision, expectedDocument: persistedBook(vault, id), value: true }, g4FixtureContext(id));
    const start = vault.calls.length;
    expect(await add(original)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(await mark(bookId)).toMatchObject({ ok: false, error: { code: "partial" } });
    if (kind === "create") {
      // These edits target another entry in the same files.
      expect(await application.apply(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId: f.annotationId,
        expectedRevision: original.revision, color: "green" }), context)).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(await application.apply(readerDataCommandForIntent({ kind: "set-note", bookId, annotationId: f.annotationId,
        expectedEntryHash: entry.entryHash, userMarkdown: "Another edit" }), context)).toMatchObject({ ok: false, error: { code: "partial" } });
    }
    expect(mutationCalls(vault, start)).toEqual([]);
    expect(await mark(otherBookId)).toMatchObject({ ok: true, value: { kind: "library-mark-updated", reused: false } });
    expect(vault.files.get(bookPath)).toEqual(pending);
    expect(vault.files.get(notePath)).toEqual(note);
    expect(vault.files.get(evidencePath)).toEqual(evidence);
    expect(vault.files.has(terminal)).toBe(false);
    const resume = vault.calls.length;
    const result = await application.reconcile(bookId, g4FixtureContext(bookId));
    expect(result).toMatchObject({ ok: true, value: { diagnostics: expect.arrayContaining([
      expect.objectContaining({ kind: kind === "create" ? "recovered-pending" : "recovered-delete", annotationId }),
    ]) } });
    expect(mutationCalls(vault, resume).some(call => call.path === notePath)).toBe(false);
    expect(vault.files.get(notePath)).toEqual(note);
    expect(vault.files.has(terminal)).toBe(true);
    const finalBook = persistedBook(vault, bookId);
    expect(finalBook.revision).toBe(original.revision + 1);
    expect(await add(finalBook)).toMatchObject({ ok: true, value: { kind: "bookmark-added" } });
    expect(await inspectOrdinaryHighlightMaintenanceEvidence(vault, layout.root, bookId, context, true)).toMatchObject({ ok: true });
  });

  it.each(["before-book", "terminal-missing", "terminal-refused", "terminal-changed", "explicit-reconcile"] as const)(
    "discovers retained evidence even when the Book has no pending rows (%s)", async phase => {
      const f = await createG4RuntimeFixture("normal", 4, 2, "embedded");
      const { vault, bookId, notePath, service, book } = f;
      installMemoryRetirement(vault);
      const context = g4FixtureContext(bookId), locator = await secondPassageLocator(f, context);
      const annotationId = crypto.randomUUID();
      const { workspaceId } = JSON.parse(decoder.decode(vault.files.get(V3_MARKER)!)) as { workspaceId: string };
      const layout = await ordinaryHighlightArtifact(vault.workspaceRoot, workspaceId, bookId, "create", annotationId);
      const [evidence, terminal] = layout.slots.map(slot => slot.path);
      const interrupted = () => createDomainError("failed", { message: "controlled interruption" });
      vault.hook = (call, at) => {
        if (at !== "before") return;
        if (phase === "before-book" && call.method === "book-activate") return interrupted();
        if (call.method === "delete" && call.path === evidence) return interrupted();
        if (call.method === "create" && call.path === terminal) return interrupted();
      };
      const saved = await service.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId, locator,
        expectedRevision: book.revision, expectedSource: book.source, sectionPath: ["G4 Chapter"] }), context);
      expect(saved.ok).toBe(phase !== "before-book");
      vault.hook = undefined;
      expect(vault.files.has(evidence)).toBe(true); expect(vault.files.has(terminal)).toBe(false);
      const raw = vault.files.get(evidence)!.slice();
      const current = persistedBook(vault, bookId);
      expect(current.annotations.some((item: { projectionState: string }) => item.projectionState === "pending")).toBe(false);
      const restarted = g4FixturePorts(vault);
      expect(await restarted.store.validateExistingWorkspace(g4FixtureContext())).toMatchObject({ ok: true });
      if (phase === "terminal-changed") vault.files.set(terminal, encoder.encode("{}"));
      if (phase === "terminal-refused") vault.hook = (call, at) =>
        at === "before" && call.method === "create" && call.path === terminal ? interrupted() : undefined;
      const note = vault.files.get(notePath)!.slice(), start = vault.calls.length;
      if (phase === "explicit-reconcile" || phase === "before-book") {
        const result = await restarted.service.reconcile(bookId, context);
        expect(result.ok).toBe(phase === "explicit-reconcile");
      }
      const edit = await restarted.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId,
        annotationId: f.annotationId, color: "green", expectedRevision: current.revision }), context);
      const writes = mutationCalls(vault, start);
      expect(writes.filter(call => call.path === notePath || call.method === "book-activate")).toHaveLength(0);
      expect(vault.files.get(notePath)).toEqual(note);
      expect(vault.files.get(evidence)).toEqual(raw);
      if (phase === "terminal-missing" || phase === "explicit-reconcile") {
        expect(edit).toMatchObject({ ok: true });
        expect(writes[0]).toMatchObject({ method: "create", path: terminal });
        expect(await inspectOrdinaryHighlightMaintenanceEvidence(vault, layout.root, bookId, context, true)).toMatchObject({ ok: true });
      } else {
        expect(edit).toMatchObject({ ok: false, error: { code: "partial" } });
        expect(writes.filter(call => call.path !== terminal)).toHaveLength(0);
        expect(persistedBook(vault, bookId)).toEqual(current);
      }
    });

  it("rejects recovery when the Note digest matches but its bytes include an unrelated edit", async () => {
    const fixture = await createG4RuntimeFixture("normal", 4, 2, "embedded");
    const { vault, bookId, notePath, service, book } = fixture;
    installMemoryRetirement(vault);
    const { workspaceId } = JSON.parse(decoder.decode(vault.files.get(V3_MARKER)!)) as { workspaceId: string };
    const context = g4FixtureContext(bookId);
    const annotationId = crypto.randomUUID();
    const locator = await secondPassageLocator(fixture, context);
    const command = readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId, locator,
      expectedRevision: book.revision, expectedSource: book.source, sectionPath: ["G4 Chapter"] });
    const bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`;
    const layout = await ordinaryHighlightArtifact(vault.workspaceRoot, workspaceId, bookId, "create", annotationId);
    const [evidencePath, terminal] = layout.slots.map(slot => slot.path);
    vault.hook = (call, phase) => call.method === "activate" && call.path === notePath && phase === "after"
      ? createDomainError("failed", { message: "fixture interruption after Note activation" }) : undefined;
    await expect(service.apply(command, context)).resolves.toMatchObject({ ok: false, error: { code: "partial" } });
    vault.hook = undefined;

    const pendingBook = vault.files.get(bookPath)!.slice();
    const record = JSON.parse(decoder.decode(vault.files.get(evidencePath)!));
    const noteText = decoder.decode(vault.files.get(notePath)!);
    const alteredNote = encoder.encode(noteText.replace("Do not rewrite 用户自由区.", "Unrelated edit to the free area."));
    expect(alteredNote).not.toEqual(vault.files.get(notePath));
    record.noteAfterSha256 = await highlightDigest(alteredNote);
    const alteredEvidence = encoder.encode(JSON.stringify(record));
    vault.files.set(notePath, alteredNote);
    vault.files.set(evidencePath, alteredEvidence);

    const restarted = g4FixturePorts(vault);
    await expect(restarted.store.validateExistingWorkspace(g4FixtureContext())).resolves.toMatchObject({ ok: true });
    const start = vault.calls.length;
    await expect(restarted.service.reconcile(bookId, g4FixtureContext(bookId))).resolves.toMatchObject({
      ok: false, error: { code: "partial", cause: { error: {
        code: "partial", message: "Recovered highlight Markdown does not prove its original target",
      } } },
    });
    expect(mutationCalls(vault, start)).toEqual([]);
    expect(vault.files.get(bookPath)).toEqual(pendingBook);
    expect(vault.files.get(notePath)).toEqual(alteredNote);
    expect(vault.files.get(evidencePath)).toEqual(alteredEvidence);
    expect(vault.files.has(terminal)).toBe(false);
  });


  it.each(["before-evidence", "before-pending", "before-markdown", "before-final", "callback", "after-dispatch"] as const)(
    "stops an ordinary highlight when its admitted workspace changes (%s)", async phase => {
      const fixture = await createG4RuntimeFixture("normal", 4, 2, "embedded");
      const { vault, bookId, service, book, notePath } = fixture;
      installMemoryRetirement(vault);
      const context = g4FixtureContext(bookId), locator = await secondPassageLocator(fixture, context);
      const annotationId = crypto.randomUUID();
      const bookPath = V3_ROOT + "/workspace/books/" + bookId + ".json";
      const marker = JSON.parse(decoder.decode(vault.files.get(V3_MARKER)!));
      const layout = await ordinaryHighlightArtifact(vault.workspaceRoot, marker.workspaceId, bookId, "create", annotationId);
      const [evidence, terminal] = layout.slots.map(slot => slot.path);
      const entryListeners = vault.listeners.size;
      let vacancyReads = 0, bookWrites = 0, noteWrites = 0;
      let foreignBook: Uint8Array | undefined, foreignNote: Uint8Array | undefined, keptEvidence: Uint8Array | undefined;
      vault.hook = (call, at) => {
        if (foreignBook) return;
        if (at === "after" && call.method === "book-activate") bookWrites++;
        if (at === "after" && call.method === "activate") noteWrites++;
        if (at === "after" && call.method === "exists" && call.path === layout.root) vacancyReads++;
        const swap =
          phase === "before-evidence" && at === "after" && call.method === "exists" && call.path === layout.root && vacancyReads === 2
          || phase === "before-pending" && at === "after" && call.method === "read" && call.path === notePath && vault.files.has(evidence)
          || phase === "before-markdown" && at === "after" && call.method === "read" && call.path === bookPath && bookWrites === 1
          || phase === "before-final" && at === "after" && call.method === "read" && call.path === notePath && noteWrites === 1
          || phase === "callback" && at === "before" && call.method === "book-activate"
          || phase === "after-dispatch" && at === "after" && call.method === "book-activate";
        if (swap) {
          foreignBook = vault.files.get(bookPath)!.slice();
          foreignNote = vault.files.get(notePath)!.slice();
          keptEvidence = vault.files.get(evidence)?.slice();
          vault.files.set(V3_MARKER, encoder.encode(JSON.stringify({ ...marker, workspaceId: "other-workspace" })));
          if (phase === "callback" || phase === "after-dispatch") vault.emit({ kind: "modify", path: V3_MARKER });
        }
      };
      const start = vault.calls.length;
      const saved = await service.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId, locator,
        expectedRevision: book.revision, expectedSource: book.source, sectionPath: ["G4 Chapter"] }), context);
      expect(foreignBook).toBeDefined(); expect(foreignNote).toBeDefined();
      expect(vault.files.get(bookPath)).toEqual(foreignBook);
      expect(vault.files.get(notePath)).toEqual(foreignNote);
      expect(vault.files.get(evidence)).toEqual(keptEvidence);
      expect(vault.files.has(terminal)).toBe(false);
      expect(saved).toMatchObject({ ok: false, error: { code: "partial" } });
      const canonical = mutationCalls(vault, start).filter(call => call.path === bookPath || call.path === notePath);
      const expectedAttempts = { "before-evidence": 0, "before-pending": 0, "before-markdown": 1,
        "before-final": 2, callback: 1, "after-dispatch": 1 };
      expect(canonical).toHaveLength(expectedAttempts[phase]);
      expect(mutationCalls(vault, start).filter(call => call.method === "delete")).toEqual([]);
      expect(vault.listeners.size).toBe(entryListeners);
      if (phase === "before-evidence") expect(vault.dirs.has(layout.root)).toBe(false);
    });

  it("refuses explicit finalization when the workspace changes after the recovery pair read", async () => {
    const { vault, bookId, notePath, bookPath, application, evidencePath, terminal } =
      await interruptHighlight("create", "after");
    const marker = JSON.parse(decoder.decode(vault.files.get(V3_MARKER)!));
    const book = vault.files.get(bookPath)!.slice(), note = vault.files.get(notePath)!.slice(), evidence = vault.files.get(evidencePath)!.slice();
    const entryListeners = vault.listeners.size;
    const expected = [evidencePath, V3_MARKER, notePath, bookPath];
    const reads: string[] = [];
    let swapped = false;
    vault.hook = (call, at) => {
      if (at !== "after" || call.method !== "read" || swapped) return;
      reads.push(call.path);
      if (!expected.every((path, index) => path === reads.at(index - expected.length))) return;
      swapped = true;
      vault.files.set(V3_MARKER, encoder.encode(JSON.stringify({ ...marker, workspaceId: "another-workspace" })));
    };
    const start = vault.calls.length;
    expect(await application.reconcile(bookId, g4FixtureContext(bookId))).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(swapped).toBe(true);
    expect(vault.files.get(bookPath)).toEqual(book);
    expect(vault.files.get(notePath)).toEqual(note);
    expect(vault.files.get(evidencePath)).toEqual(evidence);
    expect(vault.files.has(terminal)).toBe(false);
    expect(mutationCalls(vault, start)).toEqual([]);
    expect(vault.listeners.size).toBe(entryListeners);
  });

  it("Stop after the final Book dispatch retains the original evidence and settles without replay", async () => {
    const fixture = await createG4RuntimeFixture("normal", 4, 2, "embedded");
    const { vault, bookId, notePath, service, book } = fixture;
    installMemoryRetirement(vault);
    const controller = new AbortController();
    const context = { ...g4FixtureContext(bookId), signal: controller.signal };
    const { workspaceId } = JSON.parse(decoder.decode(vault.files.get(V3_MARKER)!)) as { workspaceId: string };
    const annotationId = crypto.randomUUID(), locator = await secondPassageLocator(fixture, context);
    const layout = await ordinaryHighlightArtifact(vault.workspaceRoot, workspaceId, bookId, "create", annotationId);
    const [evidence, terminal] = layout.slots.map(slot => slot.path);
    let dispatched = 0;
    vault.hook = (call, phase) => {
      if (call.method === "book-activate" && phase === "after" && ++dispatched === 2) controller.abort();
    };
    const entryListeners = vault.listeners.size;
    const start = vault.calls.length;
    const saved = await service.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId, locator,
      expectedRevision: book.revision, expectedSource: book.source, sectionPath: ["G4 Chapter"] }), context);
    expect(dispatched).toBe(2);
    expect(saved).toMatchObject({ ok: true, value: { kind: "annotation-created", cleanupWarning: { code: "partial" } } });
    expect(persistedBook(vault, bookId)).toMatchObject({ annotations: expect.arrayContaining([expect.objectContaining({ annotationId, projectionState: "consistent" })]) });
    expect(decoder.decode(vault.files.get(notePath))).toContain(annotationId);
    const raw = vault.files.get(evidence);
    if (!raw) throw new Error("Stop discarded the original evidence");
    expect(Array.from(vault.files.get(terminal)!)).toEqual(Array.from(await ordinaryHighlightTerminalBytes(layout.root, { workspaceId, bookId, notePath }, raw)));
    expect(mutationCalls(vault, start).filter(call => call.method === "delete")).toEqual([]);
    expect(vault.listeners.size).toBe(entryListeners);
  });

  it("does not publish a stale success when Markdown changes after terminal dispatch", async () => {
    const fixture = await createG4RuntimeFixture("normal", 4, 2, "embedded");
    const { vault, bookId, notePath, service, book } = fixture;
    installMemoryRetirement(vault);
    const context = g4FixtureContext(bookId);
    const { workspaceId } = JSON.parse(decoder.decode(vault.files.get(V3_MARKER)!)) as { workspaceId: string };
    const annotationId = crypto.randomUUID();
    const locator = await secondPassageLocator(fixture, context);
    const layout = await ordinaryHighlightArtifact(vault.workspaceRoot, workspaceId, bookId, "create", annotationId);
    const [evidence, terminal] = layout.slots.map(slot => slot.path);
    let external: Uint8Array | undefined;
    vault.hook = (call, phase) => {
      if (call.path === evidence && call.method === "delete" && phase === "before") return createDomainError("failed");
      if (call.path === terminal && call.method === "create" && phase === "after") {
        external = encoder.encode(`${decoder.decode(vault.files.get(notePath))}\nExternal edit after terminal dispatch.\n`);
        vault.files.set(notePath, external);
      }
    };
    const start = vault.calls.length;
    const saved = await service.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId, locator,
      expectedRevision: book.revision, expectedSource: book.source, sectionPath: ["G4 Chapter"] }), context);
    expect(saved).toMatchObject({ ok: false, error: { code: "partial", cause: { phase: "retirement" } } });
    expect(external).toBeDefined();
    expect(vault.files.get(notePath)).toEqual(external);
    expect(vault.files.has(evidence)).toBe(true);
    expect(vault.files.has(terminal)).toBe(true);
    expect(mutationCalls(vault, start).filter(call => call.method === "activate" || call.method === "book-activate")).toHaveLength(3);
    expect(mutationCalls(vault, start).filter(call => call.method === "create" && call.path === terminal)).toHaveLength(1);
  });

  it("records a historical settlement when cleanup refuses an already-verified save", async () => {
    const fixture = await createG4RuntimeFixture("normal", 4, 2, "embedded");
    const { vault, bookId, notePath, service, book } = fixture;
    installMemoryRetirement(vault);
    const context = g4FixtureContext(bookId);
    const { workspaceId } = JSON.parse(decoder.decode(vault.files.get(V3_MARKER)!));
    const annotationId = crypto.randomUUID();
    const layout = await ordinaryHighlightArtifact(vault.workspaceRoot, workspaceId, bookId, "create", annotationId);
    const [evidence, terminal] = layout.slots.map(slot => slot.path);
    vault.hook = (call, phase) => call.method === "delete" && call.path === evidence && phase === "before"
      ? createDomainError("failed", { message: "retirement refused without removing evidence" }) : undefined;
    const locator = await secondPassageLocator(fixture, context);
    const saved = await service.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId, locator,
      expectedRevision: book.revision, expectedSource: book.source, sectionPath: ["G4 Chapter"] }), context);
    expect(saved).toMatchObject({ ok: true, value: { kind: "annotation-created", revision: book.revision + 2, cleanupWarning: { code: "partial" } } });
    if (!saved.ok || saved.value.kind !== "annotation-created") throw new Error("expected a committed highlight create receipt");
    const evidenceRaw = vault.files.get(evidence);
    if (!evidenceRaw) throw new Error("expected retained preimage");
    expect([...vault.files.keys()].filter(path => path.startsWith(`${layout.root}/`)).sort()).toEqual([evidence, terminal].sort());
    expect(Array.from(vault.files.get(terminal)!)).toEqual(Array.from(await ordinaryHighlightTerminalBytes(layout.root, { workspaceId, bookId, notePath }, evidenceRaw)));
    const copy = JSON.parse(decoder.decode(evidenceRaw));
    expect(copy).not.toHaveProperty("pending");
    expect(copy).not.toHaveProperty("final");
    expect(copy.target).toMatchObject({ annotationId, projectionState: "pending" });
    vault.hook = undefined;
    const later = await service.apply(readerDataCommandForIntent({ kind: "set-note", bookId, annotationId,
      expectedEntryHash: saved.value.entryHash, userMarkdown: "Later valid Markdown-owned text." }), g4FixtureContext(bookId));
    expect(later.ok).toBe(true);
    expect(decoder.decode(vault.files.get(notePath))).toContain("Later valid Markdown-owned text.");
    const inspectionStart = vault.calls.length;
    expect(await inspectOrdinaryHighlightMaintenanceEvidence(vault, layout.root, bookId, context, true)).toMatchObject({ ok: true });
    expect(mutationCalls(vault, inspectionStart)).toEqual([]);
  });
});
