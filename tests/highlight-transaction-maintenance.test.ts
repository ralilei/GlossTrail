// @vitest-environment node
import { describe, expect, it } from "vitest";
import { inspectBootstrapResponsibilities } from "../src/data/bootstrap-responsibilities";
import { createEmptyBookNoteV3, patchSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { verifiesOrdinaryHighlightMarkdown } from "../src/data/ordinary-highlight-execution";
import { decodeOrdinaryHighlightEvidence, encodeOrdinaryHighlightEvidence, ordinaryHighlightArtifact, ordinaryHighlightTerminalBytes, type OrdinaryHighlightChange } from "../src/data/highlight-transaction";
import type { OperationContext } from "../src/data/contracts";
import type { AnnotationV3, BookDocumentV3 } from "../src/data/v3-models";
import { V3_ROOT, V3_DIRECTORIES, V3_MARKER, v3BookPath } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const bookId = "123e4567-e89b-42d3-a456-426614174000", annotationId = "123e4567-e89b-42d3-a456-426614174001";
const workspaceId = "test-highlight-maintenance", stamp = "2026-11-20T00:00:00.000Z";
const marker = { kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 3, bookNoteOwnership: "markdown-id-v1", workspaceId, createdAt: stamp };
const raw = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const context = (): OperationContext => ({ operationId: "test-highlight-maintenance", generation: 0, signal: new AbortController().signal });
const before: BookDocumentV3 = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
  metadata: { title: "Highlight", authors: [], format: "epub" }, source: { path: "library/book.epub", sha256: "a".repeat(64), byteSize: 1 },
  note: { path: "notes/book.md", format: "reading-notes-v3" }, annotations: [], createdAt: stamp, updatedAt: stamp };
const notePath = `${V3_ROOT}/${before.note.path}`, bookPath = v3BookPath(bookId, "books") as string;
const binding = { workspaceId, bookId, notePath };

async function fixture(markerBytes = raw(marker)) {
  const vault = new G3MemoryVault();
  vault.dirs.add(V3_ROOT);
  for (const directory of V3_DIRECTORIES) vault.dirs.add(`${V3_ROOT}/${directory}`);
  const beforeNote = createEmptyBookNoteV3(bookId, before.metadata.title);
  const patched = await patchSemanticBookNoteV3(beforeNote, bookId, workspaceId, {
    bookId, annotationId, precondition: { kind: "create" }, payload: { operation: "create-unit", annotationCreatedAt: stamp,
      excerpt: "proof", requireExistingFile: true },
  });
  if (!patched.ok || !patched.value.receipt.entryHash) throw Error("invalid highlight maintenance fixture");
  const annotation: AnnotationV3 = { annotationId, type: "highlight", color: "yellow", projectionState: "pending", sectionPath: ["Chapter"],
    locator: { kind: "epub-text", href: "chapter.xhtml", range: {}, quote: {} }, excerpt: "proof", createdAt: stamp, updatedAt: stamp };
  const pending: BookDocumentV3 = { ...before, revision: 1, annotations: [annotation] };
  const final: BookDocumentV3 = { ...pending, revision: 2, annotations: [{ ...annotation, projectionState: "consistent" }] };
  const change: OrdinaryHighlightChange = { kind: "create", annotationId, entryHash: patched.value.receipt.entryHash, before, pending, final };
  const layout = await ordinaryHighlightArtifact(V3_ROOT, workspaceId, bookId, change.kind, annotationId);
  const record = await encodeOrdinaryHighlightEvidence(change, binding, context().operationId, markerBytes, raw(before), beforeNote, patched.value.bytes);
  const evidence = layout.slots[0].path;
  for (const directory of layout.directories) vault.dirs.add(directory);
  vault.files.set(V3_MARKER, markerBytes);
  vault.files.set(evidence, record);
  vault.files.set(bookPath, raw(final));
  vault.files.set(notePath, patched.value.bytes);
  return { vault, pending, final, beforeNote, evidence, layout };
}

it("joint removal requires its own evidence version and the exact authorized Markdown splice", async () => {
  const { vault, final: original, evidence } = await fixture();
  const text = new TextDecoder();
  const creation = decodeOrdinaryHighlightEvidence(vault.files.get(evidence)!, binding)!;
  const originalNote = vault.files.get(notePath)!;
  const edited = await patchSemanticBookNoteV3(originalNote, bookId, workspaceId, { bookId, annotationId,
    precondition: { kind: "update", expectedEntryHash: creation.change.entryHash },
    payload: { operation: "set-note", noteMarkdown: "My note — do not silently remove." } });
  if (!edited.ok || !edited.value.receipt.entryHash) throw Error("expected note slot");
  const entryHash = edited.value.receipt.entryHash;
  const removed = await patchSemanticBookNoteV3(edited.value.bytes, bookId, workspaceId, { bookId, annotationId,
    precondition: { kind: "update", expectedEntryHash: entryHash }, payload: { operation: "remove-unit" } });
  if (!removed.ok) throw Error("expected exact unit removal");
  const tombstone = { annotationId, expectedEntryHash: entryHash, status: "pending" as const, createdAt: stamp };
  const pending = { ...original, revision: 3, tombstones: [tombstone] };
  const final = { ...pending, revision: 4, annotations: [], tombstones: [{ ...tombstone, status: "finalized" as const, finalizedAt: stamp }] };
  const change: OrdinaryHighlightChange = { kind: "remove", confirmedNoteRemoval: true, before: original, pending, final, entryHash, annotationId };
  const record = await encodeOrdinaryHighlightEvidence(change, binding, "joint", raw(marker), raw(original), edited.value.bytes, removed.value.bytes);
  const row = JSON.parse(text.decode(record));
  expect(decodeOrdinaryHighlightEvidence(record, binding)?.change.confirmedNoteRemoval).toBe(true);
  for (const patch of [{ type: "ob-ebook-ordinary-highlight-v1" }, { confirmedNoteRemoval: false }, { kind: "create" }, { type: "unknown" }]) {
    expect(decodeOrdinaryHighlightEvidence(raw({ ...row, ...patch }), binding)).toBeUndefined();
  }
  expect(await verifiesOrdinaryHighlightMarkdown(change, binding, edited.value.bytes, removed.value.bytes)).toBe(true);
  expect(await verifiesOrdinaryHighlightMarkdown({ ...change, confirmedNoteRemoval: undefined }, binding, edited.value.bytes, removed.value.bytes)).toBe(false);
  expect(await verifiesOrdinaryHighlightMarkdown(change, binding, edited.value.bytes, new Uint8Array([...removed.value.bytes, 10]))).toBe(false);
});

describe("retained ordinary highlight evidence in bootstrap maintenance", () => {
  it("accepts an exact settled pair without authorizing recovery writes or deletion", async () => {
    const { vault, evidence } = await fixture();
    expect(await inspectBootstrapResponsibilities(vault, context())).toMatchObject({ ok: true });
    expect(vault.files.has(evidence)).toBe(true);
    expect(vault.calls.some(call => ["create", "mkdir", "write", "activate", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
  });

  it.each([false, true])("rejects a transaction attributed to an unadmitted schema1 workspace (terminal=%s)", async withTerminal => {
    const { bookNoteOwnership: _, ...legacy } = marker;
    const { vault, layout, evidence } = await fixture(raw({ ...legacy, schemaVersion: 1 }));
    const record = vault.files.get(evidence)!;
    if (withTerminal) vault.files.set(layout.slots[1].path, await ordinaryHighlightTerminalBytes(layout.root, binding, record));
    expect(await inspectBootstrapResponsibilities(vault, context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.files.get(evidence)).toBe(record);
    expect(vault.calls.some(call => ["create", "mkdir", "write", "activate", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
  });

  it("does not block maintenance when only its exact empty shell remains", async () => {
    const { vault, evidence } = await fixture();
    vault.files.delete(evidence);
    expect(await inspectBootstrapResponsibilities(vault, context())).toMatchObject({ ok: true });
    expect(vault.calls.some(call => ["create", "mkdir", "write", "activate", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
  });

  it("accepts an independently bound historical settlement after later Book and Markdown changes", async () => {
    const { vault, evidence, layout, final } = await fixture();
    const terminal = layout.slots[1].path;
    vault.files.set(terminal, await ordinaryHighlightTerminalBytes(layout.root, binding, vault.files.get(evidence)!));
    const laterPath = "notes/renamed.md";
    vault.files.set(bookPath, raw({ ...final, revision: final.revision + 1, note: { ...final.note, path: laterPath } }));
    vault.files.set(`${V3_ROOT}/${laterPath}`, new Uint8Array([...vault.files.get(notePath)!, 10]));
    vault.files.delete(notePath);
    expect(await inspectBootstrapResponsibilities(vault, context())).toMatchObject({ ok: true });
    expect(vault.files.has(terminal)).toBe(true);
    expect(vault.files.has(evidence)).toBe(true);
    expect(vault.calls.some(call => call.method === "read" && (call.path === notePath || call.path === `${V3_ROOT}/${laterPath}`))).toBe(false);
    expect(vault.calls.some(call => ["create", "mkdir", "write", "activate", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
  });

  it.each(["foreign-terminal", "terminal-only", "changed-origin", "extra-file", "later-pending"] as const)(
    "blocks maintenance and preserves the historical records for %s", async mode => {
      const { vault, evidence, layout, pending } = await fixture();
      const original = vault.files.get(evidence)!;
      const terminal = layout.slots[1].path;
      vault.files.set(terminal, await ordinaryHighlightTerminalBytes(mode === "foreign-terminal" ? `${layout.root}-other` : layout.root, binding, original));
      if (mode === "terminal-only") vault.files.delete(evidence);
      if (mode === "changed-origin") vault.files.set(evidence, new Uint8Array([...original, 10]));
      if (mode === "extra-file") vault.files.set(`${layout.root}/unknown.json`, raw({}));
      if (mode === "later-pending") vault.files.set(bookPath, raw(pending));
      expect(await inspectBootstrapResponsibilities(vault, context())).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(vault.files.has(terminal)).toBe(true);
      expect(vault.calls.some(call => ["create", "mkdir", "write", "activate", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
    },
  );

  it.each(["before-book", "pending-book", "old-markdown", "edited-final-book", "edited-final-note", "mixed-members"] as const)(
    "blocks maintenance without overwriting bytes for %s", async mode => {
      const { vault, pending, final, beforeNote, evidence, layout } = await fixture();
      if (mode === "before-book") vault.files.set(bookPath, raw(before));
      if (mode === "pending-book") vault.files.set(bookPath, raw(pending));
      if (mode === "old-markdown") vault.files.set(notePath, beforeNote);
      if (mode === "edited-final-book") vault.files.set(bookPath, raw({ ...final, libraryMetadata: { tags: ["unrelated edit"] } }));
      if (mode === "edited-final-note") vault.files.set(notePath, new Uint8Array([...vault.files.get(notePath)!, 10]));
      if (mode === "mixed-members") vault.files.set(`${layout.root}/another.json`, raw({}));
      expect(await inspectBootstrapResponsibilities(vault, context())).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(vault.files.has(evidence)).toBe(true);
      expect(vault.calls.some(call => ["create", "mkdir", "write", "activate", "rename", "delete"].includes(call.method))).toBe(false);
    },
  );
});
