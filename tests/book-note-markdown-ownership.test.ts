// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { OperationContext } from "../src/data/contracts";
import { v3BookPath, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import type { BookDocumentV3, WorkspaceMarkerV3 } from "../src/data/v3-models";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const bookId = "123e4567-e89b-42d3-a456-426614174000";
const anotherId = "123e4567-e89b-42d3-a456-426614174001";
const stamp = "2026-11-19T00:00:00.000Z";
const marker: WorkspaceMarkerV3 = { kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
  schemaVersion: 3, bookNoteOwnership: "markdown-id-v1", workspaceId: "embedded-owner-fixture", createdAt: stamp };
const book: BookDocumentV3 = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
  metadata: { title: "Sample", authors: [], format: "epub" }, source: { path: "library/sample.epub", byteSize: 1, sha256: "a".repeat(64) },
  note: { path: "notes/Fully independent title.md", format: "reading-notes-v3" }, annotations: [], createdAt: stamp, updatedAt: stamp };
const bookPath = v3BookPath(bookId, "books") as string;
const notePath = `${V3_ROOT}/${book.note.path}`;
const raw = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const note = (id: string) => new TextEncoder().encode(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${id}\n---\n\nA free paragraph that must not be changed.\n`);
const context = (scoped = false): OperationContext => ({ operationId: "embedded-ownership-regression", generation: 0,
  signal: new AbortController().signal, ...(scoped ? { bookId } : {}) });
const write = (store: V3WorkspaceStore, payload: BookDocumentV3) => store.writeBook({ bookId, precondition: { kind: "update", expectedRevision: book.revision },
  expectedDocument: book, payload: { ...payload, revision: book.revision + 1 } }, context(true));
async function fixture() {
  const vault = new G3MemoryVault();
  vault.dirs.add(V3_ROOT);
  for (const dir of V3_DIRECTORIES) vault.dirs.add(`${V3_ROOT}/${dir}`);
  vault.files.set(V3_MARKER, raw(marker));
  vault.files.set(bookPath, raw(book));
  vault.files.set(notePath, note(bookId));
  vault.files.set(v3BookPath(anotherId, "books") as string, raw({ ...book, bookId: anotherId, note: { ...book.note, path: "notes/unrelated.md" } }));
  const store = new V3WorkspaceStore(vault);
  expect(await store.validateExistingWorkspace(context(), marker.workspaceId)).toMatchObject({ ok: true, value: { schemaVersion: 3 } });
  vault.calls.length = 0;
  return { vault, store };
}

describe("embedded BookNotes workspace authority", () => {
  it("reads and writes an arbitrary exact note path with no ownership sidecar or unrelated hot read", async () => {
    const { vault, store } = await fixture();
    const canonicalNote = Uint8Array.from(vault.files.get(notePath)!);
    expect(await store.readBookNoteBinding(bookId, context(true))).toMatchObject({ ok: true, value: { bookId, workspaceId: marker.workspaceId, notePath } });
    expect(new Set(vault.calls.map(call => call.path))).toEqual(new Set([V3_MARKER, bookPath, notePath]));
    expect(vault.calls.every(call => call.method === "read")).toBe(true);
    vault.calls.length = 0;
    expect(await write(store, { ...book, libraryMetadata: { tags: ["embedded"] } })).toMatchObject({ ok: true, value: { revision: 1 } });
    expect(vault.files.get(notePath)).toEqual(canonicalNote);
    expect(vault.calls.some(call => call.path === v3BookPath(anotherId, "books") || call.method === "list"
      || /\.note-(?:book|owner)$/.test(call.path))).toBe(false);
  });

  it.each(["absent", "foreign-book", "malformed"] as const)("does not authorize or synthesize a %s Markdown", async kind => {
    const { vault, store } = await fixture();
    if (kind === "absent") vault.files.delete(notePath);
    else vault.files.set(notePath, kind === "foreign-book" ? note(anotherId) : new TextEncoder().encode("not a BookNotes file"));
    const previous = vault.files.get(bookPath), retained = vault.files.get(notePath);
    expect((await store.readBookNoteBinding(bookId, context(true))).ok).toBe(false);
    expect((await write(store, { ...book, libraryMetadata: { tags: ["embedded"] } })).ok).toBe(false);
    expect(vault.files.get(bookPath)).toEqual(previous);
    expect(vault.files.get(notePath)).toEqual(retained);
    expect([...vault.files.keys()].some(path => /\.note-(?:book|owner)$/.test(path))).toBe(false);
  });

  it("does not authorize a normal Book candidate to change paths, even toward a byte-identical owned note", async () => {
    const { vault, store } = await fixture();
    const next = "notes/Path change is G4 only.md";
    vault.files.set(`${V3_ROOT}/${next}`, note(bookId));
    expect(await write(store, { ...book, note: { ...book.note, path: next } })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(vault.files.get(bookPath)).toEqual(raw(book));
    expect(vault.calls.some(call => call.method === "rename")).toBe(false);
  });

  it("refuses embedded ownership when the fresh marker is switched to paired format", async () => {
    const { vault, store } = await fixture();
    vault.files.set(V3_MARKER, raw({ ...marker, schemaVersion: 2, bookNoteOwnership: "paired-v1" }));
    expect((await store.readBookNoteBinding(bookId, context(true))).ok).toBe(false);
    expect((await write(store, { ...book, libraryMetadata: { tags: ["embedded"] } })).ok).toBe(false);
    expect(vault.calls.every(call => call.method === "read" && call.path === V3_MARKER)).toBe(true);
  });

  it.each(["during-staging", "native-activation-readback"] as const)("rejects a target replaced by foreign Markdown %s", async boundary => {
    const { vault, store } = await fixture();
    const foreign = note(anotherId);
    let injected = false;
    vault.hook = (call, phase) => {
      const activates = boundary === "during-staging" ? call.method === "create" && call.path.endsWith(`/workspace/books/${bookId}.json`)
        : call.method === "rename" && call.next === bookPath;
      if (!injected && phase === "after" && activates) { injected = true; vault.files.set(notePath, foreign); }
    };
    const rejected = await write(store, { ...book, libraryMetadata: { tags: ["embedded"] } });
    expect(injected).toBe(true);
    expect(rejected).toMatchObject({ ok: false, error: { code: boundary === "during-staging" ? "security-rejected" : "partial" } });
    expect(vault.files.get(notePath)).toEqual(foreign);
    if (boundary === "during-staging") expect(vault.files.get(bookPath)).toEqual(raw(book));
    else {
      const prior = raw(book);
      expect([...vault.files].some(([path, bytes]) => path.endsWith(`/${bookId}.json.old`)
        && bytes.length === prior.length && bytes.every((byte, index) => byte === prior[index]))).toBe(true);
    }
  });
});
