import { expect, it } from "vitest";
import type { Result } from "../src/data/contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { createG4RuntimeFixture, g4FixtureContext } from "./helpers/g4-runtime-fixtures";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

function value<T>(result: Result<T>): T { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; }

it.each(["paired", "embedded"] as const)("reopens a removed %s book on temporary disk; each shelf action writes only the canonical Book once", async format => {
  const f = await createG4RuntimeFixture("normal", 2, 2, format), disk = retirementDiskVault();
  const bookPath = `${V3_ROOT}/workspace/books/${f.bookId}.json`, workspaceId = JSON.parse(new TextDecoder().decode(f.vault.files.get(V3_MARKER))).workspaceId;
  const ctx = g4FixtureContext(f.bookId);
  try {
    for (const folder of V3_DIRECTORIES) disk.mkdir(`${V3_ROOT}/${folder}`);
    for (const { path, bytes } of f.files) disk.write(path, bytes);
    for (const removed of [true, false]) {
      const store = new V3WorkspaceStore(disk.adapter), service = createV3ReaderDataService({ workspaceStore: store, vaultAdapter: disk.adapter, publicationService: f.publication });
      try {
        value(await store.validateExistingWorkspace(g4FixtureContext(), workspaceId));
        const book = validateBookDocumentV3(value(await service.loadBook(f.bookId, ctx))); if (!book.ok) throw Error("Invalid fixture Book");
        expect(!!book.value.libraryMetadata?.removedFromLibraryAt).toBe(!removed);
        const offset = disk.calls.length;
        value(await service.setLibraryRemoval!({ workspaceId, bookId: f.bookId, removed, expectedDocument: book.value }, ctx));
        expect(disk.calls.slice(offset).filter(call => call.method !== "read")).toEqual([{ method: "process", path: bookPath }]);
        expect(!!JSON.parse(new TextDecoder().decode(disk.read(bookPath))).libraryMetadata?.removedFromLibraryAt).toBe(removed);
        for (const { path, bytes } of f.files) if (path !== bookPath) expect([...disk.read(path)]).toEqual([...bytes]);
      } finally { service.dispose?.(); }
    }
  } finally { disk.dispose(); f.service.dispose?.(); }
});
