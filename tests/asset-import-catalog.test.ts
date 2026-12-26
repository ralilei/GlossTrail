import { describe, expect, it } from "vitest";
import { listAssetImportBooks, readAssetImportNote } from "../src/data/asset-import";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import type { Result } from "../src/data/contracts";
import { createG4RuntimeFixture, g4FixtureContext } from "./helpers/g4-runtime-fixtures";

function value<T>(result: Result<T>): T { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; }
const mutations = new Set(["mkdir", "create", "write", "rename", "delete", "cleanup", "activate"]);
async function fixture(profile: "workspace" | "full" | "knowledge" = "workspace") {
  const f = await createG4RuntimeFixture("normal", 2);
  const service = createV3ReaderDataService({ workspaceStore: f.store, bookNotes: f.notes, publicationService: f.publication, vaultAdapter: f.vault });
  const backup = value(await service.createBackup!({ profile }, g4FixtureContext()));
  f.vault.calls.length = 0;
  return { ...f, backup, service };
}

describe("P1 package book choices and native-note source binding", () => {
  it.each(["workspace", "full"] as const)("lists %s book identities and titles without retaining source bytes or writing", async profile => {
    const f = await fixture(profile), before = [...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)]);
    const catalog = value(await listAssetImportBooks(f.vault, f.backup.root, g4FixtureContext()));
    expect(catalog).toMatchObject({ root: f.backup.root, profile, manifestSha256: f.backup.manifestSha256, sourceWorkspaceId: f.backup.manifest.workspaceId });
    expect(catalog.books).toHaveLength(2);
    expect(catalog.books).toEqual(expect.arrayContaining([
      { bookId: f.bookId, title: f.book.metadata.title, hasNote: true },
      expect.objectContaining({ bookId: f.otherBookId, hasNote: false }),
    ]));
    for (const row of catalog.books) expect(Object.keys(row)).toEqual(["bookId", "title", "hasNote"]);
    expect(f.vault.calls.filter(call => mutations.has(call.method))).toEqual([]);
    expect([...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)])).toEqual(before);
    f.service.dispose?.();
  });

  it("does not promote knowledge-only notes to complete import choices", async () => {
    const f = await fixture("knowledge");
    expect(await listAssetImportBooks(f.vault, f.backup.root, g4FixtureContext())).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(f.vault.calls.filter(call => mutations.has(call.method))).toEqual([]);
    f.service.dispose?.();
  });

  it("does not read an arbitrary or active folder as a package", async () => {
    const f = await fixture();
    for (const root of ["ob-ebook", "../outside", "Backups/arbitrary", "ob-ebook-asset-import-123e4567-e89b-12d3-a456-426614174099"]) {
      expect((await listAssetImportBooks(f.vault, root, g4FixtureContext())).ok).toBe(false);
    }
    expect(f.vault.calls).toEqual([]); f.service.dispose?.();
  });

  it("rejects a book changed between package verification and catalog readback", async () => {
    const f = await fixture(), bookPath = `${f.backup.root}/workspace/books/${f.bookId}.json`;
    let reads = 0;
    f.vault.hook = (call, phase) => {
      if (phase === "before" && call.method === "read" && call.path === bookPath && ++reads === 2) {
        f.vault.files.set(bookPath, new TextEncoder().encode("changed"));
      }
    };
    expect((await listAssetImportBooks(f.vault, f.backup.root, g4FixtureContext())).ok).toBe(false);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(f.vault.calls.filter(call => mutations.has(call.method))).toEqual([]); f.service.dispose?.();
  });

  it("derives native source-note access from the selected manifest and book", async () => {
    const f = await fixture();
    const note = value(await readAssetImportNote(f.vault, { root: f.backup.root, bookId: f.bookId, manifestSha256: f.backup.manifestSha256 }, g4FixtureContext(f.bookId)));
    expect(note).toEqual({ path: `${f.backup.root}/${f.book.note.path}`, sha256: f.backup.manifest.files.find(member => member.path === f.book.note.path)!.sha256 });
    expect(f.vault.calls.filter(call => mutations.has(call.method))).toEqual([]); f.service.dispose?.();
  });

  it("does not return a native note path after its reviewed manifest changes", async () => {
    const f = await fixture(), notePath = `${f.backup.root}/${f.book.note.path}`;
    const manifestPath = `${f.backup.root}/backup-manifest.json`, before = f.vault.files.get(manifestPath)!;
    const changed = new TextEncoder().encode(`${new TextDecoder().decode(before)}\n`);
    let manifestReads = 0, directNoteReads = 0;
    f.vault.hook = (call, phase) => {
      if (phase !== "after" || call.method !== "read") return;
      if (call.path === manifestPath) ++manifestReads;
      // The package verifier has now returned its second manifest read.
      if (call.path === notePath && manifestReads === 2 && ++directNoteReads === 1) f.vault.files.set(manifestPath, changed);
    };
    try {
      expect(await readAssetImportNote(f.vault, { root: f.backup.root, bookId: f.bookId, manifestSha256: f.backup.manifestSha256 }, g4FixtureContext(f.bookId)))
        .toMatchObject({ ok: false, error: { code: "stale", message: "Backup manifest changed" } });
      expect(directNoteReads).toBe(1);
      expect(manifestReads).toBe(3);
      expect(f.vault.files.get(manifestPath)).toBe(changed);
      expect(f.vault.calls.filter(call => mutations.has(call.method))).toEqual([]);
    } finally { f.service.dispose?.(); }
  });

  it.each(["digest", "scope", "no-note", "extra-path", "getter"])("fails closed for native-note %s", async kind => {
    const f = await fixture();
    let accessed = false;
    const request = { root: f.backup.root, bookId: kind === "no-note" ? f.otherBookId : f.bookId,
      manifestSha256: kind === "digest" ? "f".repeat(64) : f.backup.manifestSha256 };
    const input = kind === "extra-path" ? { ...request, path: "outside.md" }
      : kind === "getter" ? Object.defineProperty(request, "root", { enumerable: true, get() { accessed = true; return f.backup.root; } }) : request;
    const result = await readAssetImportNote(f.vault, input, g4FixtureContext(kind === "scope" ? f.otherBookId : request.bookId));
    expect(result.ok).toBe(false); expect(accessed).toBe(false);
    expect(f.vault.calls.filter(call => mutations.has(call.method))).toEqual([]); f.service.dispose?.();
  });

  it("returns the actually verified manifest on a fresh per-book plan", async () => {
    const f = await fixture();
    const plan = value(await f.service.inspectBookAssets!({ root: f.backup.root, bookId: f.bookId }, g4FixtureContext(f.bookId)));
    expect(plan.manifestSha256).toBe(f.backup.manifestSha256);
    expect(f.vault.calls.filter(call => mutations.has(call.method))).toEqual([]); f.service.dispose?.();
  });
});
