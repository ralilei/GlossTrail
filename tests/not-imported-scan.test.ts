import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/data/source-bytes";
import {
  countInitialVaultImportCandidates,
  isSupportedBookExtension,
  isSupportedBookFilePath,
  scanNotImportedBooks,
  type NotImportedScanBook,
  type NotImportedScanCache,
  type NotImportedScanRequest,
  type NotImportedScanVault,
  type NotImportedVaultFile,
} from "../src/not-imported-scan";

type FakeFile = NotImportedVaultFile & {
  extension: string;
  stat: { size: number; ctime: number; mtime: number };
  bytes: Uint8Array;
};

class FakeVault implements NotImportedScanVault<FakeFile> {
  readonly configDir = ".obsidian";
  readonly files = new Map<string, FakeFile>();
  async readBinary(file: FakeFile): Promise<ArrayBuffer> { return file.bytes.slice().buffer as ArrayBuffer; }
  getFiles(): readonly FakeFile[] { return [...this.files.values()]; }
  getAbstractFileByPath(path: string): FakeFile | null { return this.files.get(path) ?? null; }
  add(path: string, value: Uint8Array): FakeFile {
    const file: FakeFile = {
      path,
      extension: path.slice(path.lastIndexOf(".") + 1).toLowerCase(),
      stat: { size: value.byteLength, ctime: 1, mtime: 1 },
      bytes: Uint8Array.from(value),
    };
    this.files.set(path, file);
    return file;
  }
}

const bytes = (value: string) => new TextEncoder().encode(value);
async function book(
  bookId: string,
  title: string,
  sourcePath: string,
  sourceBytes: Uint8Array,
  removed = false,
): Promise<NotImportedScanBook> {
  return {
    bookId,
    metadata: { title },
    source: { path: sourcePath, byteSize: sourceBytes.byteLength, sha256: await sha256Hex(sourceBytes) },
    ...(removed ? { libraryMetadata: { removedFromLibraryAt: "2026-01-02T03:04:05.000Z" } } : {}),
  };
}

function scan(
  vault: NotImportedScanVault<FakeFile>,
  books: readonly NotImportedScanBook[],
  overrides: Partial<Pick<NotImportedScanRequest<FakeFile>, "workspaceRoot" | "recordsComplete" | "signal" | "isCurrent" | "concurrency" | "cache">> = {},
) {
  return scanNotImportedBooks({
    vault,
    books,
    workspaceRoot: "ob-ebook",
    recordsComplete: true,
    signal: new AbortController().signal,
    isCurrent: () => true,
    ...overrides,
  });
}

function onlyRow(result: Awaited<ReturnType<typeof scanNotImportedBooks>>) {
  expect(result.rows).toHaveLength(1);
  return result.rows[0];
}

describe("read-only not-imported book scan", () => {
  it("first-read count matches the picker by content and reads only eligible paths", async () => {
    const vault = new FakeVault();
    const reads: string[] = [];
    const readBinary = vault.readBinary.bind(vault);
    vault.readBinary = (file) => { reads.push(file.path); return readBinary(file); };
    const request = { vault, workspaceRoot: "Shelf", signal: new AbortController().signal, isCurrent: () => true };
    for (const path of [".trash/old.epub", ".obsidian/plugin.epub", "Shelf/workspace/artifacts/tmp.epub", "Inbox/book.pdf"]) vault.add(path, bytes("excluded"));
    expect(await countInitialVaultImportCandidates(request)).toBe(0);
    expect(reads).toEqual([]);

    // A renamed copy is one choice; identical filenames and byte sizes don't make distinct books the same.
    vault.add("Inbox/novel.EPUB", bytes("novel"));
    vault.add("Other/copy.epub", bytes("novel"));
    vault.add("Shelf/library/novel.EPUB", bytes("other"));
    const count = await countInitialVaultImportCandidates(request);
    expect(reads.sort()).toEqual(["Inbox/novel.EPUB", "Other/copy.epub", "Shelf/library/novel.EPUB"]);
    const picker = await scan(vault, [], { workspaceRoot: request.workspaceRoot });
    expect(picker.status).toBe("complete");
    expect(count).toBe(picker.rows.filter((row) => row.kind === "file" && row.paths.length > 0).length);
    expect(count).toBe(2);
  });

  it("does not convert an incomplete index or payload read failure into an empty or partial count", async () => {
    const vault = new FakeVault();
    vault.add("Books/readable.epub", bytes("readable"));
    const unreadable = vault.add("Books/unreadable.epub", bytes("another"));
    const readBinary = vault.readBinary.bind(vault);
    vault.readBinary = async (file) => {
      if (file === unreadable) throw new Error("read denied");
      return readBinary(file);
    };
    const request = { vault, workspaceRoot: "Shelf", signal: new AbortController().signal, isCurrent: () => true };
    await expect(countInitialVaultImportCandidates(request)).rejects.toThrow("vault-scan-incomplete");
    vault.readBinary = readBinary;
    expect(await countInitialVaultImportCandidates(request)).toBe(2);
    vault.getAbstractFileByPath = () => null;
    await expect(countInitialVaultImportCandidates(request)).rejects.toThrow("vault-scan-incomplete");
  });

  it("revalidates an initially empty index before reporting zero", async () => {
    const vault = new FakeVault();
    const request = { vault, workspaceRoot: "Shelf", signal: new AbortController().signal, isCurrent: () => true };
    const count = countInitialVaultImportCandidates(request);
    vault.add("Books/arrived.epub", bytes("arrived during scan"));
    await expect(count).rejects.toThrow("vault-scan-incomplete");
    expect(await countInitialVaultImportCandidates(request)).toBe(1);
  });

  it.each(["owner", "signal"] as const)("stops counting and scheduling reads when the %s becomes stale", async (fence) => {
    const vault = new FakeVault(), controller = new AbortController();
    vault.add("Books/first.epub", bytes("first"));
    vault.add("Books/next.epub", bytes("next"));
    let owned = true;
    const invalidate = fence === "owner" ? () => { owned = false; } : () => controller.abort();
    const readBinary = vault.readBinary.bind(vault);
    const reads: string[] = [];
    let release!: () => void;
    const pendingRead = new Promise<void>((resolve) => { release = resolve; });
    vault.readBinary = async (file) => { reads.push(file.path); await pendingRead; return readBinary(file); };
    const request = { vault, workspaceRoot: "Shelf", signal: controller.signal, isCurrent: () => owned, concurrency: 1 };
    const count = countInitialVaultImportCandidates(request);
    expect(reads).toEqual(["Books/first.epub"]);
    invalidate();
    release();
    await expect(count).rejects.toThrow("initial-discovery-stale");
    await expect(countInitialVaultImportCandidates(request)).rejects.toThrow("initial-discovery-stale");
    expect(reads).toEqual(["Books/first.epub"]);
  });
  it("does not deliver a completed empty count after ownership is retired", async () => {
    const vault = new FakeVault();
    let owned = true, firstIndexRead = true;
    const getFiles = vault.getFiles.bind(vault);
    vault.getFiles = () => {
      // Retire after the scan's synchronous final index comparison, before the count resumes.
      if (!firstIndexRead) queueMicrotask(() => { owned = false; });
      firstIndexRead = false;
      return getFiles();
    };
    await expect(countInitialVaultImportCandidates({
      vault, workspaceRoot: "Shelf", signal: new AbortController().signal, isCurrent: () => owned,
    })).rejects.toThrow("initial-discovery-stale");
  });

  it("exports one EPUB extension rule and accepts uppercase suffixes", () => {
    expect(isSupportedBookExtension("epub")).toBe(true);
    expect(isSupportedBookExtension(".EPUB")).toBe(true);
    expect(isSupportedBookExtension("pdf")).toBe(false);
    expect(isSupportedBookFilePath("Books/Novel.EPUB")).toBe(true);
    expect(isSupportedBookFilePath("Books/Novel.pdf")).toBe(false);
    expect(isSupportedBookFilePath("Books/../Novel.epub")).toBe(false);
  });

  it("groups duplicate file paths and treats unregistered workspace Library EPUBs as ordinary candidates", async () => {
    const vault = new FakeVault();
    const duplicate = bytes("new book");
    const libraryOnly = bytes("formal library candidate");
    vault.add("Books/Novel.epub", duplicate);
    vault.add("Archive/Novel copy.EPUB", duplicate);
    vault.add("ob-ebook/library/unregistered.epub", libraryOnly);
    vault.add(".obsidian/plugins/example/private.epub", bytes("technical"));
    vault.add("ob-ebook/workspace/artifacts/backup.epub", bytes("technical"));

    const result = await scan(vault, []);

    expect(result.status).toBe("complete");
    expect(result.issues).toEqual([]);
    expect(result.rows).toHaveLength(2);
    expect(result.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "file",
        byteSize: duplicate.byteLength,
        sha256: await sha256Hex(duplicate),
        paths: ["Archive/Novel copy.EPUB", "Books/Novel.epub"],
      }),
      expect.objectContaining({
        kind: "file",
        byteSize: libraryOnly.byteLength,
        sha256: await sha256Hex(libraryOnly),
        paths: ["ob-ebook/library/unregistered.epub"],
      }),
    ]));
    expect(result.rows.every((row) => row.kind === "file" && !row.bookId)).toBe(true);
  });

  it("keeps ordinary custom-root folders searchable and excludes known technical artifacts under other roots", async () => {
    const vault = new FakeVault();
    const root = "Archive/current";
    const paths = [
      `${root}/Incoming/incoming.epub`,
      `${root}/notes/user.epub`,
      `${root}/library/formal.epub`,
      "node_modules/vendor/book.epub",
      "Backup/Book.epub",
    ];
    paths.forEach((path, index) => vault.add(path, bytes(`custom-${index}`)));
    vault.add(`${root}/workspace/artifacts/private.epub`, bytes("technical-artifact"));
    vault.add(`${root}/workspace/books/record.epub`, bytes("technical-record"));
    vault.add("Archive/other/workspace/artifacts/ob-ebook-staging-import-123e4567-e89b-12d3-a456-426614174000/candidate/source.epub",
      bytes("other-workspace-technical-artifact"));
    vault.add("Archive/other/workspace/artifacts/ob-ebook-backup-123e4567-e89b-12d3-a456-426614174000/library/original.epub",
      bytes("other-workspace-full-backup"));

    const result = await scan(vault, [], { workspaceRoot: root });

    expect(result.status).toBe("complete");
    expect(result.rows.flatMap((row) => row.kind === "file" ? row.paths : []).sort((left, right) => left.localeCompare(right)))
      .toEqual(paths.slice().sort((left, right) => left.localeCompare(right)));
  });

  it("never returns an active Book, including when its source bytes are missing", async () => {
    const vault = new FakeVault();
    const activeBytes = bytes("active book");
    vault.add("Copies/active-copy.epub", activeBytes);
    const activeAvailable = await book("active-copy", "Active copy", "library/active-copy.epub", activeBytes);
    const activeMissing = await book("active-missing", "Active missing", "library/active-missing.epub", bytes("missing active source"));

    const result = await scan(vault, [activeAvailable, activeMissing]);

    expect(result.status).toBe("complete");
    expect(result.rows).toEqual([]);
  });

  it("links one removed Book to the available matching source and lists all byte-identical copies", async () => {
    const vault = new FakeVault();
    const original = bytes("removed source");
    vault.add("Books/Original copy.epub", original);
    vault.add("Archive/Original second copy.epub", original);
    vault.add("ob-ebook/library/original.epub", original);
    const removed = await book("removed-one", "Removed title", "library/original.epub", original, true);

    const result = await scan(vault, [removed]);

    expect(result.status).toBe("complete");
    expect(onlyRow(result)).toEqual({
      kind: "file",
      key: `file:${original.byteLength}:${await sha256Hex(original)}:removed-one`,
      title: "Removed title",
      paths: ["ob-ebook/library/original.epub", "Archive/Original second copy.epub", "Books/Original copy.epub"],
      currentWorkspaceLibraryPaths: ["ob-ebook/library/original.epub"],
      sha256: await sha256Hex(original),
      byteSize: original.byteLength,
      bookId: "removed-one",
    });
  });

  it("distinguishes a missing registered original from an available, read-only loose copy", async () => {
    const vault = new FakeVault(), original = bytes("removed source");
    vault.add("Inbox/original.epub", original);
    const removed = await book("removed-one", "Removed", "library/original.epub", original, true);
    const result = await scan(vault, [removed]);
    expect(result.status).toBe("complete");
    expect(onlyRow(result)).toMatchObject({ kind: "file", bookId: removed.bookId, registeredOriginalMissing: true,
      paths: ["Inbox/original.epub"] });
  });

  it("returns a missing row only for a unique removed record with no matching bytes", async () => {
    const vault = new FakeVault();
    const original = bytes("no copy left");
    const removed = await book("removed-missing", "Missing title", "library/missing.epub", original, true);

    const result = await scan(vault, [removed]);

    expect(result.status).toBe("complete");
    expect(onlyRow(result)).toEqual({
      kind: "missing",
      key: `missing:${original.byteLength}:${await sha256Hex(original)}:removed-missing`,
      title: "Missing title",
      paths: [],
      sha256: await sha256Hex(original),
      byteSize: original.byteLength,
      bookId: "removed-missing",
    });
  });

  it("reports a changed registered original as conflict instead of also claiming it is missing", async () => {
    const vault = new FakeVault();
    const original = bytes("registered original");
    const changed = bytes("changed occupant");
    const occupiedPath = "ob-ebook/library/original.epub";
    vault.add(occupiedPath, changed);
    const removed = await book("removed-original", "Original", "library/original.epub", original, true);

    const result = await scan(vault, [removed]);

    expect(result.status).toBe("complete");
    expect(onlyRow(result)).toEqual({
      kind: "conflict",
      key: `conflict:${changed.byteLength}:${await sha256Hex(changed)}`,
      title: "Original",
      paths: [occupiedPath],
      sha256: await sha256Hex(changed),
      byteSize: changed.byteLength,
    });
  });

  it("does not offer a matching copy when the removed Book's registered destination is occupied", async () => {
    const vault = new FakeVault();
    const original = bytes("registered original elsewhere");
    const changed = bytes("changed occupant elsewhere");
    const occupiedPath = "ob-ebook/library/original-elsewhere.epub";
    const looseCopyPath = "Archive/original-backup.epub";
    vault.add(occupiedPath, changed);
    vault.add(looseCopyPath, original);
    const removed = await book("removed-original", "Original", "library/original-elsewhere.epub", original, true);

    const result = await scan(vault, [removed]);

    expect(result.status).toBe("complete");
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.every((row) => row.kind === "conflict")).toBe(true);
    expect(result.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "conflict", paths: [occupiedPath] }),
      expect.objectContaining({ kind: "conflict", paths: [looseCopyPath] }),
    ]));
    expect(result.rows.some((row) => row.kind === "file" || row.kind === "missing")).toBe(false);
  });

  it("does not treat one exact spelling as unique when portable path ownership has multiple Books", async () => {
    const vault = new FakeVault();
    const original = bytes("portable owner collision");
    const physicalPath = "ob-ebook/library/Case.epub";
    vault.add(physicalPath, original);
    const first = await book("removed-case-a", "Case A", "library/Case.epub", original, true);
    const second = await book("removed-case-b", "Case B", "library/case.epub", original, true);

    const result = await scan(vault, [first, second]);

    expect(result.status).toBe("complete");
    expect(onlyRow(result)).toEqual({
      kind: "conflict",
      key: `conflict:${original.byteLength}:${await sha256Hex(original)}`,
      title: "Case A / Case B",
      paths: [physicalPath],
      sha256: await sha256Hex(original),
      byteSize: original.byteLength,
    });
  });

  it("returns a conflict rather than selecting one of several removed histories for the same bytes", async () => {
    const vault = new FakeVault();
    const original = bytes("ambiguous removed source");
    vault.add("Other/possible-copy.epub", original);
    const first = await book("removed-a", "History A", "library/a.epub", original, true);
    const second = await book("removed-b", "History B", "library/b.epub", original, true);

    const result = await scan(vault, [first, second]);

    expect(result.status).toBe("complete");
    expect(onlyRow(result)).toEqual({
      kind: "conflict",
      key: `conflict:${original.byteLength}:${await sha256Hex(original)}`,
      title: "History A / History B",
      paths: ["Other/possible-copy.epub"],
      sha256: await sha256Hex(original),
      byteSize: original.byteLength,
    });
    expect("bookId" in result.rows[0]).toBe(false);
  });

  it("emits separate rows for multiple removed histories with their own registered copies", async () => {
    const vault = new FakeVault();
    const shared = bytes("separate removed copies");
    vault.add("ob-ebook/library/a.epub", shared);
    vault.add("ob-ebook/library/b.epub", shared);
    const first = await book("removed-a", "History A", "library/a.epub", shared, true);
    const second = await book("removed-b", "History B", "library/b.epub", shared, true);

    const result = await scan(vault, [first, second]);

    expect(result.status).toBe("complete");
    expect(result.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "file", bookId: "removed-a", paths: ["ob-ebook/library/a.epub"] }),
      expect.objectContaining({ kind: "file", bookId: "removed-b", paths: ["ob-ebook/library/b.epub"] }),
    ]));
    expect(result.rows).toHaveLength(2);
  });

  it("keeps multiple missing removed histories in conflict instead of defaulting to one", async () => {
    const vault = new FakeVault();
    const original = bytes("ambiguous missing source");
    const first = await book("removed-a", "History A", "library/a.epub", original, true);
    const second = await book("removed-b", "History B", "library/b.epub", original, true);

    const result = await scan(vault, [first, second]);

    expect(result.status).toBe("complete");
    expect(onlyRow(result)).toEqual({
      kind: "conflict",
      key: `conflict:${original.byteLength}:${await sha256Hex(original)}`,
      title: "History A / History B",
      paths: [],
      sha256: await sha256Hex(original),
      byteSize: original.byteLength,
    });
  });

  it("reports unowned copies as conflict when active and removed records share the same bytes", async () => {
    const vault = new FakeVault();
    const shared = bytes("shared identity");
    vault.add("Copies/shared.epub", shared);
    const active = await book("active", "Active", "library/active.epub", shared);
    const removed = await book("removed", "Removed", "library/removed.epub", shared, true);

    const result = await scan(vault, [active, removed]);

    expect(result.status).toBe("complete");
    expect(onlyRow(result)).toMatchObject({ kind: "conflict", title: "Removed", paths: ["Copies/shared.epub"] });
    expect("bookId" in result.rows[0]).toBe(false);
  });

  it("returns only the removed Book's exact registered copy beside an active byte-identical Book", async () => {
    const vault = new FakeVault();
    const shared = bytes("separate copies");
    vault.add("ob-ebook/library/active.epub", shared);
    vault.add("ob-ebook/library/removed.epub", shared);
    const active = await book("active", "Active", "library/active.epub", shared);
    const removed = await book("removed", "Removed", "library/removed.epub", shared, true);

    const result = await scan(vault, [active, removed]);

    expect(result.status).toBe("complete");
    expect(onlyRow(result)).toMatchObject({ kind: "file", bookId: "removed", paths: ["ob-ebook/library/removed.epub"] });
  });

  it("reports a removed copy as missing when only the active Book's registered original remains", async () => {
    const vault = new FakeVault();
    const shared = bytes("shared but missing identity");
    vault.add("ob-ebook/library/active.epub", shared);
    const active = await book("active", "Active", "library/active.epub", shared);
    const removed = await book("removed", "Removed", "library/removed.epub", shared, true);

    const result = await scan(vault, [active, removed]);

    expect(result.status).toBe("complete");
    expect(onlyRow(result)).toMatchObject({ kind: "missing", bookId: "removed", title: "Removed", paths: [] });
  });

  it("requires a complete registry before reporting ordinary or missing rows", async () => {
    const vault = new FakeVault();
    const candidate = bytes("would otherwise be new");
    vault.add("Books/candidate.epub", candidate);
    const removed = await book("removed", "Removed", "library/missing.epub", bytes("original"), true);
    let reads = 0;
    vault.readBinary = async () => { reads++; return candidate.slice().buffer as ArrayBuffer; };

    const result = await scan(vault, [removed], { recordsComplete: false });

    expect(result.status).toBe("partial");
    expect(result.issues).toEqual([{ kind: "records-incomplete" }]);
    expect(result.rows).toEqual([]);
    expect(reads).toBe(0);
  });

  it("does not classify any file or removed record after a partial read failure", async () => {
    const vault = new FakeVault();
    vault.add("Books/Unreadable.epub", bytes("cannot prove this"));
    const removed = await book("removed", "Removed", "library/absent.epub", bytes("expected but absent"), true);
    vault.readBinary = async () => { throw new Error("read denied"); };

    const result = await scan(vault, [removed]);

    expect(result.status).toBe("partial");
    expect(result.issues).toContainEqual({ kind: "read-failed", path: "Books/Unreadable.epub" });
    expect(result.rows).toEqual([]);
  });

  it("rejects a file-object replacement during an awaited read", async () => {
    const vault = new FakeVault();
    const candidate = bytes("candidate");
    const original = vault.add("Books/replace.epub", candidate);
    let finishRead!: () => void;
    let started!: () => void;
    const startedReading = new Promise<void>((resolve) => { started = resolve; });
    const releaseRead = new Promise<void>((resolve) => { finishRead = resolve; });
    vault.readBinary = async (file) => {
      started();
      await releaseRead;
      return file.bytes.slice().buffer as ArrayBuffer;
    };

    const pending = scan(vault, []);
    await startedReading;
    vault.files.set(original.path, { ...original, bytes: Uint8Array.from(candidate) });
    finishRead();
    const result = await pending;

    expect(result.status).toBe("partial");
    expect(result.issues).toContainEqual({ kind: "file-changed", path: original.path });
    expect(result.rows).toEqual([]);
  });

  it("reuses digest cache only for the same file object and complete unchanged stat", async () => {
    const vault = new FakeVault();
    const originalBytes = bytes("same data");
    const file = vault.add("Incoming/cached.epub", originalBytes);
    const cache: NotImportedScanCache = new WeakMap();
    const readBinary = vault.readBinary.bind(vault);
    let reads = 0;
    vault.readBinary = async (selected) => { reads++; return readBinary(selected); };

    const first = await scan(vault, [], { cache });
    expect(first.status).toBe("complete");
    expect(reads).toBe(1);
    expect(cache.get(file)).toMatchObject({ path: file.path, byteSize: originalBytes.byteLength, ctime: 1, mtime: 1,
      sha256: await sha256Hex(originalBytes) });

    await scan(vault, [], { cache });
    expect(reads).toBe(1);

    const changedBytes = bytes("next data");
    file.bytes = changedBytes;
    file.stat.mtime++;
    const changed = await scan(vault, [], { cache });
    expect(changed.status).toBe("complete");
    expect(reads).toBe(2);
    expect(changed.rows).toMatchObject([{ sha256: await sha256Hex(changedBytes) }]);

    cache.delete(file); // The host watcher may invalidate the exact object on delete/rename.
    await scan(vault, [], { cache });
    expect(reads).toBe(3);

    const replacement = { ...file, bytes: Uint8Array.from(changedBytes), stat: { ...file.stat } };
    vault.files.set(file.path, replacement);
    await scan(vault, [], { cache });
    expect(reads).toBe(4);
  });

  it("never reuses a cached digest when any required stat component is missing", async () => {
    const vault = new FakeVault();
    const file = vault.add("Incoming/incomplete-stat.epub", bytes("content"));
    const cache: NotImportedScanCache = new WeakMap();
    let reads = 0;
    const readBinary = vault.readBinary.bind(vault);
    vault.readBinary = async (selected) => { reads++; return readBinary(selected); };
    await scan(vault, [], { cache });
    expect(reads).toBe(1);
    file.stat = { size: file.bytes.byteLength, ctime: 1, mtime: undefined as unknown as number };

    const result = await scan(vault, [], { cache });

    expect(result.status).toBe("complete");
    expect(reads).toBe(2);
    expect(cache.get(file)).toBeUndefined();
  });

  it("honors cancellation and a stale caller fence", async () => {
    const vault = new FakeVault();
    vault.add("Books/Candidate.epub", bytes("candidate"));
    const controller = new AbortController();
    controller.abort();
    expect(await scan(vault, [], { signal: controller.signal })).toMatchObject({ status: "cancelled", rows: [] });
    expect(await scan(vault, [], { isCurrent: () => false })).toMatchObject({ status: "cancelled", rows: [] });
  });

  it("bounds concurrent reads even when the caller requests more workers", async () => {
    const vault = new FakeVault();
    for (let index = 0; index < 9; index++) vault.add(`Books/${index}.epub`, bytes(`book-${index}`));
    let active = 0;
    let maximum = 0;
    const readBinary = vault.readBinary.bind(vault);
    vault.readBinary = async (file) => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      try { return await readBinary(file); }
      finally { active--; }
    };

    const result = await scan(vault, [], { concurrency: 100 });

    expect(result.status).toBe("complete");
    expect(maximum).toBeLessThanOrEqual(4);
    expect(maximum).toBeGreaterThan(1);
  });

  it("falls back to the public root children index when getFiles is unavailable", async () => {
    const file: FakeFile = {
      path: "Books/Fallback.epub",
      extension: "epub",
      stat: { size: 1, ctime: 1, mtime: 1 },
      bytes: bytes("x"),
    };
    const folder = { path: "Books", children: [file] };
    const vault: NotImportedScanVault<FakeFile> = {
      configDir: ".obsidian",
      getRoot: () => ({ children: [folder] }),
      readBinary: async (selected) => selected.bytes.slice().buffer as ArrayBuffer,
    };

    const result = await scan(vault, []);

    expect(result.status).toBe("complete");
    expect(result.rows).toMatchObject([{ kind: "file", paths: [file.path] }]);
  });

  it("rejects same-path object replacement on the final index without a direct lookup port", async () => {
    const backing = new FakeVault();
    const first = backing.add("Books/replaced.epub", bytes("same fixture"));
    const replacement = { ...first, stat: { ...first.stat } };
    let indexReads = 0;
    const readTargets: FakeFile[] = [];
    const vault: NotImportedScanVault<FakeFile> = {
      getFiles() { return [++indexReads >= 3 ? replacement : first]; },
      readBinary(file) { readTargets.push(file); return backing.readBinary(file); },
      configDir: backing.configDir,
    };
    const result = await scan(vault, []);
    expect(result).toEqual({ status: "partial", rows: [], issues: [{ kind: "index-changed" }] });
    expect(indexReads).toBe(3);
    expect(readTargets).toHaveLength(1);
    expect(readTargets[0]).toBe(first);
  });
});
