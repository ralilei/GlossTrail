import { describe, it, expect, vi } from "vitest";
import type { Vault } from "obsidian";
import type { ReaderDataService } from "../src/data/reader-data-contracts";
import { sha256Hex } from "../src/data/source-bytes";
import { isManagedLibraryEpubPath, observeCandidateFiles, readCandidateFile, readCandidateRegistry } from "../src/not-imported-host";

const bytes = new Uint8Array([1, 2, 3]);
describe("Not imported host file selection", () => {
  it("keeps unmanaged strings available to callers when a library slot is rejected", () => {
    function label(path: string | null) {
      if (isManagedLibraryEpubPath(path, "Books")) return "managed";
      return path?.toLowerCase() ?? "unavailable";
    }
    expect(label("Books/library/Book.EPUB")).toBe("managed");
    expect(label("Books/library/sub/Book.epub")).toBe("books/library/sub/book.epub");
    expect(label("Other/library/Book.epub")).toBe("other/library/book.epub");
    expect(label("Books/library/Book.md")).toBe("books/library/book.md");
    expect(label(null)).toBe("unavailable");
  });

  it.each(["unchanged", "same-size different edition", "new index object", "renamed", "cancelled"]) ("rechecks bytes, scope and exact selection: %s", async mode => {
    const original = { path: "Inbox/test.epub", stat: { ctime: 1, mtime: 1, size: 3 } }; let currentFile = original, live = true;
    const vault = { getAbstractFileByPath: () => currentFile, readBinary: vi.fn(async () => {
      if (mode === "new index object") currentFile = { ...original };
      if (mode === "renamed") original.path = "elsewhere.epub";
      if (mode === "cancelled") live = false;
      return mode === "same-size different edition" ? new Uint8Array([3, 2, 1]).buffer : bytes.buffer;
    }) };
    const result = readCandidateFile(vault as unknown as Vault, original.path, { sha256: await sha256Hex(bytes), byteSize: 3 }, () => live);
    if (mode === "unchanged") expect(await result).toEqual(bytes); else await expect(result).rejects.toThrow();
    expect(vault.readBinary).toHaveBeenCalledOnce();
  });
  it('offers loose copies individually without authorizing the registered slot or another workspace', () => {
    const paths = ['active/library/book.epub', 'other/library/book.epub', 'active/library/first.epub', 'active/library/second.EPUB', 'Inbox/loose.epub', 'Archive/loose.epub', 'active-copy/library/book.epub', 'Active/library/book.epub', 'active/library/../outside.epub', 'active/workspace/artifacts/book.epub'];
    const nodes = new Map([...paths, 'other/workspace/workspace.json'].map(path => [path, { path, stat: { size: 3, mtime: 1, ctime: 2 } }]));
    const row = { kind: 'file' as const, key: 'edition', paths, title: 'Book', byteSize: 3, sha256: 'a'.repeat(64) };
    const books = [{ bookId: 'book', metadata: { title: 'Book' }, source: { path: 'library/BOOK.epub', byteSize: 3, sha256: row.sha256 } }];
    const vault = { getAbstractFileByPath: (p: string) => nodes.get(p) ?? null } as unknown as Vault;
    const observed = observeCandidateFiles({ rows: [row], issues: [], status: 'complete' }, vault, books, 'active');
    expect(observed.result.rows[0]).toMatchObject({ deletablePaths: paths.slice(2, 4) });
    for (const path of paths.slice(4)) expect(observed.files.has(nodes.get(path) as import('obsidian').TFile)).toBe(false);
    const loose = vault.getAbstractFileByPath(paths[2]!) as import('obsidian').TFile;
    expect(observed.files.get(loose)).toMatchObject({ path: paths[2], key: 'edition', ctime: 2, mtime: 1 });
    expect(observed.files.get({ ...loose } as typeof loose)).toBeUndefined();
    expect(observeCandidateFiles({ rows: [row], issues: [], status: 'partial' }, vault, books, 'active').files.has(loose)).toBe(false);
  });
  it("does not initialize, repair, or call the legacy whole-workspace admission on an unsupported marker", async () => {
    const root = "Custom/Library", marker = { path: `${root}/workspace/workspace.json`, stat: { ctime: 1, mtime: 2, size: 3 } };
    const vault = { getAbstractFileByPath: () => marker, readBinary: async () => new TextEncoder().encode('{"schemaVersion":999}').buffer };
    const service = { workspaceRoot: root, loadBook: vi.fn(), validateWorkspace: vi.fn() };
    const context = { operationId: "discovery", generation: 0, signal: new AbortController().signal };
    await expect(readCandidateRegistry(vault as unknown as Vault, service as unknown as ReaderDataService, "workspace-a", context, () => true)).rejects.toThrow();
    expect(service.loadBook).not.toHaveBeenCalled(); expect(service.validateWorkspace).not.toHaveBeenCalled();
  });

  it("discards a valid marker read whose exact SDK object was replaced before completion", async () => {
    const root = "Custom/QA", workspaceId = "workspace-fixture";
    const path = `${root}/workspace/workspace.json`;
    const marker = { path, stat: { ctime: 1, mtime: 2, size: 3 } };
    let liveMarker = marker;
    const raw = new TextEncoder().encode(JSON.stringify({ schemaVersion: 3, bookNoteOwnership: "markdown-id-v1",
      kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", workspaceId, createdAt: "2026-11-01T00:00:00.000Z" }));
    const lookup = vi.fn((_path: string) => liveMarker), read = vi.fn(async (_candidate: typeof marker) => {
      liveMarker = { ...marker };
      return raw.buffer;
    });
    const vault = { getAbstractFileByPath: lookup, readBinary: read } as unknown as Vault;
    const service = { workspaceRoot: root, loadBook: vi.fn(), validateWorkspace: vi.fn() };
    const context = { operationId: "registry-fixture", generation: 0, signal: new AbortController().signal };
    await expect(readCandidateRegistry(vault, service as unknown as ReaderDataService, workspaceId, context, () => true)).rejects.toThrow("The reading workspace could not be verified.");
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0]?.[0]).toBe(marker);
    expect(lookup.mock.calls).toEqual([[path], [path]]); // No registry enumeration after the rebind.
    expect(service.loadBook).not.toHaveBeenCalled();
    expect(service.validateWorkspace).not.toHaveBeenCalled();
  });
});
