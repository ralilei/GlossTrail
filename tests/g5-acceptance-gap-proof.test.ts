import { describe, expect, it } from "vitest";
import { createDomainError, okResult, type OperationContext } from "../src/data/contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import { createReaderDataService } from "../src/data/reader-data-service";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const encoder = new TextEncoder();
const existingBytes = encoder.encode("already active source fixture");
const incomingBytes = encoder.encode("interrupted incoming source fixture");
const existingBookId = "12345678-1234-4234-8234-123456789abc";
const incomingBookId = "87654321-1234-4234-8234-123456789abc";
const importName = "incoming.epub";
const stagePrefix = "ob-ebook-staging-import-";
const operation = (): OperationContext => ({
  operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal,
});
const marker = {
  kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1,
  workspaceId: "it-fault-011-workspace", createdAt: "2026-10-26T00:00:00.000Z",
};

const sameBytes = (left: Uint8Array | undefined, right: Uint8Array) => !!left
  && left.length === right.length && left.every((byte, index) => byte === right[index]);
const snapshot = (vault: G3MemoryVault) => ({
  dirs: [...vault.dirs].sort(),
  files: [...vault.files].sort(([left], [right]) => left.localeCompare(right))
    .map(([path, bytes]) => [path, Array.from(bytes)]),
});
const protectedContents = (vault: G3MemoryVault, paths: string[]): [string, number[]][] => paths.map((path) => {
  const bytes = vault.files.get(path);
  if (!bytes) throw new Error(`expected protected file is missing: ${path}`);
  return [path, Array.from(bytes)];
});
const sha256 = async (bytes: Uint8Array) => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  (byte) => byte.toString(16).padStart(2, "0"),
).join("");

async function runtime() {
  const vault = new G3MemoryVault();
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map((relative) => `${V3_ROOT}/${relative}`)]) vault.dirs.add(path);
  vault.files.set(V3_MARKER, encoder.encode(JSON.stringify(marker)));
  const generatedIds = [existingBookId, incomingBookId];
  let generated = 0;
  const make = () => {
    const store = new V3WorkspaceStore(vault);
    const service = createReaderDataService({
      workspaceStore: store,
      publicationService: {
        inspectBytes: async (_bytes: Uint8Array, _format: "epub", context: OperationContext) => okResult(context.operationId,
          { title: "Same title", authors: [], format: "epub" }),
      } as unknown as PublicationService,
      newBookId: () => generatedIds[generated++],
      now: () => "2026-10-26T00:00:00.000Z",
    });
    return { store, service };
  };
  const initial = make();
  expect((await initial.service.initialize(operation())).ok).toBe(true);
  const seeded = await initial.service.importBook({ fileName: "existing.epub", bytes: existingBytes }, operation());
  expect(seeded).toMatchObject({ ok: true, value: { kind: "imported", bookId: existingBookId } });
  if (!seeded.ok || seeded.value.kind !== "imported") throw new Error("existing book fixture was not imported");
  const seededDocumentResult = validateBookDocumentV3(seeded.value.book);
  expect(seededDocumentResult.ok).toBe(true);
  if (!seededDocumentResult.ok) throw new Error("existing book fixture did not validate");
  const seededDocument = seededDocumentResult.value;

  const bookNotePath = `${V3_ROOT}/${seededDocument.note.path}`;
  const bookNoteBytes = encoder.encode("Existing reading note; import failure must preserve these bytes.");
  vault.files.set(bookNotePath, bookNoteBytes.slice());
  const userNotePath = `${V3_ROOT}/notes/user-owned.md`;
  const userNoteBytes = encoder.encode("User-owned content; failure and recovery must preserve these bytes.");
  vault.files.set(userNotePath, userNoteBytes.slice());
  const protectedPaths = [
    `${V3_ROOT}/${seededDocument.source.path}`,
    `${V3_ROOT}/workspace/books/${existingBookId}.json`,
    `${V3_ROOT}/workspace/states/${existingBookId}.json`,
    bookNotePath,
    userNotePath,
  ];
  const originalProtectedContents = protectedContents(vault, protectedPaths);
  vault.calls.length = 0;
  return { vault, make, service: initial.service, generated: () => generated, protectedPaths, originalProtectedContents };
}

describe("IT-FAULT-011 source-activated import failures", () => {
  it.each(["reading-state", "book-document"] as const)(
    "keeps %s write failure pending and recovers only after explicit settlement",
    async (failurePoint) => {
      const f = await runtime();
      const targetBookPath = `${V3_ROOT}/workspace/books/${incomingBookId}.json`;
      const targetStatePath = `${V3_ROOT}/workspace/states/${incomingBookId}.json`;
      const targetSha = await sha256(incomingBytes);
      let injected = false;
      f.vault.hook = (call, phase) => {
        const targetSuffix = failurePoint === "reading-state" ? "/workspace/states" : "/workspace/books";
        if (injected || call.method !== "mkdir" || phase !== "before" || !call.path.endsWith(targetSuffix)) return;
        const activeIncomingSources = [...f.vault.files].filter(([path, bytes]) => path.startsWith(`${V3_ROOT}/library/`)
          && sameBytes(bytes, incomingBytes));
        expect(activeIncomingSources).toHaveLength(1);
        if (failurePoint === "book-document") expect(f.vault.files.has(targetStatePath)).toBe(true);
        injected = true;
        return createDomainError("failed", { message: `simulated ${failurePoint} write refusal` });
      };

      const failed = await f.service.importBook({ fileName: importName, bytes: incomingBytes }, operation());
      expect(injected).toBe(true);
      expect(failed).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(f.vault.files.has(targetBookPath)).toBe(false);
      if (failurePoint === "reading-state") expect(f.vault.files.has(targetStatePath)).toBe(false);
      expect(protectedContents(f.vault, f.protectedPaths)).toEqual(f.originalProtectedContents);
      const initialBooks = await f.service.listBooks(operation());
      expect(initialBooks.ok).toBe(true);
      if (!initialBooks.ok) throw new Error("could not inspect active books after injected write failure");
      expect(initialBooks.value.map((book) => book.bookId)).toEqual([existingBookId]);

      const fresh = f.make();
      expect((await fresh.service.initialize(operation())).ok).toBe(true);
      const inventory = await fresh.service.queryImports!(operation());
      expect(inventory).toMatchObject({
        ok: true,
        value: { imports: [{ bookId: incomingBookId, sha256: targetSha, byteSize: incomingBytes.length, status: "pending", needsSource: false }] },
      });
      if (!inventory.ok) throw new Error("interrupted import was not discoverable for explicit settlement");
      expect(inventory.value.imports).toHaveLength(1);
      const preview = inventory.value.imports[0];
      const checkpointRoot = `${V3_ARTIFACTS}/${stagePrefix}${preview.attemptId}`;
      expect(f.vault.dirs.has(checkpointRoot)).toBe(true);
      expect(f.vault.files.has(`${checkpointRoot}/workspace/import.json`)).toBe(true);
      expect(f.vault.files.has(`${checkpointRoot}/workspace/import-source.json`)).toBe(true);
      const canonicalSource = [...f.vault.files].filter(([path, bytes]) => path.startsWith(`${V3_ROOT}/library/`)
        && sameBytes(bytes, incomingBytes));
      expect(canonicalSource).toHaveLength(1);

      const stateBeforeResume = f.vault.files.get(targetStatePath)?.slice();
      const stateIdentityBeforeResume = f.vault.fileIdentity(targetStatePath);
      if (failurePoint === "book-document") expect(stateBeforeResume).toBeDefined();
      else expect(stateBeforeResume).toBeUndefined();
      const partialSnapshot = snapshot(f.vault);

      // A fresh same-bytes import is intentionally not an implicit recovery authorization.
      const directRetry = await fresh.service.importBook({ fileName: importName, bytes: incomingBytes.slice() }, operation());
      expect(directRetry).toMatchObject({
        ok: true,
        value: { kind: "interrupted-import", imports: [{ attemptId: preview.attemptId, bookId: incomingBookId, status: "pending" }] },
      });
      expect(snapshot(f.vault)).toEqual(partialSnapshot);
      expect(f.generated()).toBe(2);
      expect(await fresh.service.listBooks(operation())).toMatchObject({ ok: true, value: [{ bookId: existingBookId }] });
      expect(protectedContents(f.vault, f.protectedPaths)).toEqual(f.originalProtectedContents);

      const resumed = await fresh.service.importBook({
        fileName: importName,
        bytes: incomingBytes.slice(),
        resumeImport: { attemptId: preview.attemptId, token: preview.token },
      }, operation());
      expect(resumed).toMatchObject({ ok: true, value: { kind: "imported", bookId: incomingBookId } });
      if (!resumed.ok || resumed.value.kind !== "imported") throw new Error("explicit settlement did not publish the pending import");

      const documentResult = validateBookDocumentV3(resumed.value.book);
      expect(documentResult.ok).toBe(true);
      if (!documentResult.ok) throw new Error("resumed BookDocument did not validate");
      const document = documentResult.value;
      expect(document.bookId).toBe(incomingBookId);
      expect(document.source.sha256).toBe(targetSha);
      expect(document.source.byteSize).toBe(incomingBytes.length);
      const finalSource = f.vault.files.get(`${V3_ROOT}/${document.source.path}`);
      expect(finalSource).toBeDefined();
      expect(Array.from(finalSource!)).toEqual(Array.from(incomingBytes));
      expect(JSON.parse(new TextDecoder().decode(f.vault.files.get(targetBookPath)!))).toEqual(document);
      const finalState = JSON.parse(new TextDecoder().decode(f.vault.files.get(targetStatePath)!));
      expect(finalState).toEqual({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: incomingBookId, revision: 0 });
      if (failurePoint === "book-document") {
        expect(Array.from(f.vault.files.get(targetStatePath)!)).toEqual(Array.from(stateBeforeResume!));
        expect(f.vault.fileIdentity(targetStatePath)).toBe(stateIdentityBeforeResume);
      }
      expect(protectedContents(f.vault, f.protectedPaths)).toEqual(f.originalProtectedContents);
      const finalBooks = await fresh.service.listBooks(operation());
      expect(finalBooks.ok).toBe(true);
      if (!finalBooks.ok) throw new Error("could not inspect published books after explicit settlement");
      expect(finalBooks.value.map((book) => book.bookId).sort()).toEqual([existingBookId, incomingBookId].sort());
      expect(await fresh.service.queryImports!(operation())).toMatchObject({ ok: true, value: { imports: [] } });
      expect(f.vault.files.has(`${checkpointRoot}/workspace/import-settled.json`)).toBe(true);
      expect(f.generated()).toBe(2);
    },
  );
});
