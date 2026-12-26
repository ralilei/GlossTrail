import { expect, it, vi } from "vitest";
import type { VaultAdapter } from "../src/data/adapter-contracts";
import type { OperationContext } from "../src/data/contracts";
import { ASSET_IMPORT_PROCESS_FILES, decodeAssetImportCleanupTerminal, encodeAssetImportCleanupTerminal } from "../src/data/asset-import-cleanup";
import { readBookRecordImportArtifacts } from "../src/data/workspace-artifacts-record-import";

it("requires two asset fingerprints even if the exported compatibility tuple is shortened", () => {
  const operationId = "abcdef12-3456-4abc-abcd-123456789abc";
  const root = `ob-ebook/workspace/artifacts/ob-ebook-asset-import-${operationId}`;
  const terminal = {
    kind: "asset-import-cleanup-complete", version: 1, operationId, bookId: "book-test",
    files: ASSET_IMPORT_PROCESS_FILES.map(name => ({ path: `${root}/${name}`, byteSize: 1, sha256: "a".repeat(64) })),
  } as const;
  expect(decodeAssetImportCleanupTerminal(encodeAssetImportCleanupTerminal(terminal), root)).toEqual(terminal);
  const bytes = encodeAssetImportCleanupTerminal({ ...terminal, files: [] });
  const processFiles = ASSET_IMPORT_PROCESS_FILES as unknown as string[];
  const original = processFiles.splice(0);
  try {
    expect(decodeAssetImportCleanupTerminal(bytes, root)).toBeUndefined();
  } finally {
    processFiles.push(...original);
  }
});

it("keeps record evidence enumeration bound to the original Book directory", async () => {
  const bookId = "ABCDEF12-3456-4ABC-ABCD-123456789ABC";
  const context: OperationContext = { bookId, operationId: "observe-records", generation: 0, signal: new AbortController().signal };
  const host = { workspaceRoot: "Books/Library", exists: vi.fn(), list: vi.fn(), read: vi.fn() };
  const evidence = readBookRecordImportArtifacts(host as unknown as VaultAdapter, bookId, context);
  const root = `Books/Library/workspace/artifacts/ob-ebook-staging-${bookId.toLowerCase()}`;
  expect(evidence.root).toBe(root);
  const readRoot = (path: string) => (evidence.exists as (ignored: string) => unknown)(path);
  const listRoot = (path: string) => (evidence.list as (ignored: string) => unknown)(path);
  readRoot("Unrelated");
  listRoot("Unrelated");
  evidence.read(3, "terminal");
  expect(host.exists).toHaveBeenCalledExactlyOnceWith(root, context);
  expect(host.list).toHaveBeenCalledExactlyOnceWith(root, context);
  expect(host.read).toHaveBeenCalledExactlyOnceWith(`${root}/${bookId}.record-import-3-settled.json`, context);
  expect(host.read.mock.contexts).toEqual([host]);
  await expect(evidence.read(3, "Unrelated" as "terminal")).resolves.toMatchObject({
    ok: false, operationId: context.operationId, error: { code: "security-rejected" },
  });
  expect(host.read).toHaveBeenCalledTimes(1);
});
