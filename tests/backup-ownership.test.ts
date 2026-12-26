// @vitest-environment node
import { describe, expect, it } from "vitest";
import { type BackupDirectoryAdapter, importBackupDirectory } from "../src/data/backup-directory-import";
import { captureBackupPackage, publishBackupPackage } from "../src/data/backup-generation";
import { inspectBackupInventory } from "../src/data/backup-inventory";
import { inspectRestoreActivationContents, verifyBackupDirectorySource, verifyBackupPackage } from "../src/data/backup-package";
import { activateStagedRestoreNew, restoreBackupSourceNew, stageRestoreNew, verifyStagedRestoreNew } from "../src/data/backup-restore";
import { openBackupDirectorySource } from "../src/data/backup-source";
import { archivePackageReader } from "../src/data/backup-transfer";
import { decodeAssetImportIntent } from "../src/data/asset-import";
import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { createEmptyBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { createDomainError, okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import type { BackupInventoryRequest, BackupManifest } from "../src/data/reader-data-contracts";
import type { BookDocumentV3 } from "../src/data/v3-models";
import { V3_DIRECTORIES } from "../src/data/v3-paths";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const encoder = new TextEncoder();
const raw = (value: unknown) => encoder.encode(JSON.stringify(value));
const context = (): OperationContext => ({ operationId: "backup-ownership", generation: 0, signal: new AbortController().signal });
const hash = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
const now = () => "2026-11-19T00:00:00.000Z";
const backupId = "123e4567-e89b-42d3-a456-426614174090";
const restoreId = "223e4567-e89b-42d3-a456-426614174090";
const workspaceId = "reading-workspace";
const bookIds = ["a23e4567-e89b-42d3-a456-426614174090", "b23e4567-e89b-42d3-a456-426614174090"] as const;
const manifestPath = "backup-manifest.json", markerPath = "workspace/workspace.json";
const marker = (schemaVersion: 1 | 2 | 3, id = workspaceId) => raw({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion,
  ...(schemaVersion === 1 ? {} : { bookNoteOwnership: schemaVersion === 2 ? "paired-v1" : "markdown-id-v1" }), workspaceId: id, createdAt: now() });
const notePath = (id: string) => `notes/${id}.md`;
const paths = (manifest: BackupManifest) => manifest.files.filter(file => file.kind === "ownership").map(file => file.path).sort();
const mutations = (vault: G3MemoryVault) => vault.calls.filter(call => ["create", "mkdir", "write", "rename", "delete", "activate"].includes(call.method));
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value; }

async function fixture(version: 1 | 2 | 3 = 2, colliding = false) {
  const vault = new G3MemoryVault();
  const root = vault.workspaceRoot, abs = (path: string) => `${root}/${path}`;
  vault.dirs.add(root);
  for (const directory of V3_DIRECTORIES) vault.dirs.add(abs(directory));
  vault.files.set(abs(markerPath), marker(version));
  const claims = new Map<string, Awaited<ReturnType<typeof bookNoteOwnershipFiles>>>();
  for (const [i, bookId] of bookIds.entries()) {
    const source = encoder.encode(`synthetic publication ${bookId}`);
    const book: BookDocumentV3 = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
      metadata: { title: bookId, authors: [], format: "epub" }, annotations: [], createdAt: now(), updatedAt: now(),
      source: { path: `library/${bookId}.epub`, byteSize: source.length, sha256: await hash(source) },
      note: { path: colliding ? `notes/${i ? "STRASSE" : "Straße"}.md` : notePath(bookId), format: "reading-notes-v3" } };
    vault.files.set(abs(book.source.path), source);
    vault.files.set(abs(`workspace/books/${bookId}.json`), raw(book));
    vault.files.set(abs(`workspace/states/${bookId}.json`), raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 }));
    // Legacy Book B has no materialized note; marker 3 requires Note Markdown from publication.
    if ((i === 0 || version === 3) && !colliding) vault.files.set(abs(book.note.path), encoder.encode(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${bookId}\n---\n\n# Original note\n\nKeep free Markdown.\n`));
    const pair = await bookNoteOwnershipFiles(workspaceId, bookId, book.note.path);
    if (version === 2) for (const claim of pair) vault.files.set(abs(claim.path), claim.bytes);
    claims.set(bookId, pair);
  }
  const inspect = (request: BackupInventoryRequest, ctx = context()) => inspectBackupInventory(vault, workspaceId, request, ctx, {
    queryImports: async () => okResult(ctx.operationId, { kind: "import-inventory", imports: [], issues: [] }),
    queryJsonReplacements: async () => okResult(ctx.operationId, { kind: "json-replacement-inventory", workspaceId, replacements: [] }),
  });
  const backup = async (request: BackupInventoryRequest) => {
    const captured = value(await captureBackupPackage({ vault, inspect, newBackupId: () => backupId, now }, request, context()));
    return value(await publishBackupPackage(vault, captured, context()));
  };
  return { vault, abs, inspect, backup, claims };
}

async function publishFixtureManifest(vault: G3MemoryVault, root: string, manifest: BackupManifest) {
  for (const file of manifest.files) {
    const bytes = vault.files.get(`${root}/${file.path}`)!;
    file.bytes = bytes.length;
    file.sha256 = await hash(bytes);
  }
  vault.files.set(`${root}/${manifestPath}`, raw(manifest));
}

function directoryClone(vault: G3MemoryVault, root: string, selected: string): BackupDirectoryAdapter {
  const original = (path: string) => root + path.slice(selected.length);
  const direct = (parent: string, child: string) => child.startsWith(`${parent}/`) && !child.slice(parent.length + 1).includes("/");
  const stat = (type: "file" | "folder", size: number) => ({ type, size, ctime: 0, mtime: 0 });
  return {
    async stat(path) {
      const key = original(path), file = vault.files.get(key);
      return vault.dirs.has(key) ? stat("folder", 0) : file ? stat("file", file.length) : null;
    },
    async list(path) {
      const key = original(path), children = (entries: Iterable<string>) => [...entries].filter(child => direct(key, child)).map(child => selected + child.slice(root.length));
      return { files: children(vault.files.keys()), folders: children(vault.dirs) };
    },
    async readBinary(path) { return Uint8Array.from(vault.files.get(original(path))!).buffer; },
  };
}

const publication: PublicationService = {
  inspect: async () => { throw new Error("not used by restore"); }, open: async () => { throw new Error("not used by restore"); },
  resolveSourceLocators: async (request, ctx) => { expect(request.locators).toEqual([]); return okResult(ctx.operationId, []); },
};

async function importTarget(f: Awaited<ReturnType<typeof fixture>>, pack: Awaited<ReturnType<typeof f.backup>>) {
  const vault = new G3MemoryVault(), abs = (path: string) => `${vault.workspaceRoot}/${path}`;
  vault.dirs.add(vault.workspaceRoot);
  for (const path of V3_DIRECTORIES) vault.dirs.add(abs(path));
  vault.files.set(abs(markerPath), marker(3, "import-target"));
  const selected = "Reading Backups/Source";
  const imported = value(await importBackupDirectory({ vault, sourceAdapter: directoryClone(f.vault, pack.root, selected) }, selected, context()));
  const makeStore = async () => {
    const store = new V3WorkspaceStore(vault);
    expect(value(await store.validateExistingWorkspace(context())).schemaVersion).toBe(3);
    return store;
  };
  return { vault, abs, makeStore, store: await makeStore(), root: imported.root };
}

describe("authoritative BookNotes backup closure", () => {
  it.each([{ profile: "workspace" }, { profile: "workspace", bookId: bookIds[1] }, { profile: "full" },
    { profile: "full", bookId: bookIds[1] }, { profile: "knowledge" }] satisfies BackupInventoryRequest[])("copies exactly the eligible ownership records for %j", async request => {
    const f = await fixture(), built = await f.backup(request);
    const expected = request.profile === "knowledge" ? [] : (request.bookId ? [request.bookId] : bookIds).flatMap(id => f.claims.get(id)!);
    expect(paths(built.manifest)).toEqual(expected.map(item => item.path).sort());
    for (const claim of expected) expect(f.vault.files.get(`${built.root}/${claim.path}`)).toEqual(claim.bytes);
    expect(built.inventory.counts.books).toBe(request.profile === "knowledge" ? 0 : request.bookId ? 1 : 2);
    if (request.bookId) expect(built.manifest.files.some(file => file.path.includes(bookIds[0]))).toBe(false);
  });

  it.each(["missing", "rehash-tamper", "unexpected", "portable-collision"] as const)("rejects %s live ownership even for a selected book", async mode => {
    const f = await fixture(2, mode === "portable-collision"), [claim] = f.claims.get(bookIds[1])!;
    if (mode === "missing") f.vault.files.delete(f.abs(claim.path));
    if (mode === "rehash-tamper") f.vault.files.set(f.abs(claim.path), f.claims.get(bookIds[0])![0].bytes);
    if (mode === "unexpected") {
      const [other] = await bookNoteOwnershipFiles(workspaceId, "unpublished-book", "notes/disconnected.md");
      f.vault.files.set(f.abs(other.path), other.bytes);
    }
    const result = value(await f.inspect({ profile: "workspace", bookId: bookIds[1] }));
    expect(result.canPackage).toBe(false);
    expect(result.issues.filter(i => i.severity === "error").map(i => i.rule)).toContain({ missing: "note-ownership-record-missing",
      "rehash-tamper": "note-ownership-record-mismatch", unexpected: "unexpected-note-ownership-record", "portable-collision": "duplicate-note-ownership" }[mode]);
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it.each(["removed-pair", "rehashed-claim", "injected-claim", "marker-downgrade"] as const)("rejects a package with %s despite a consistent manifest hash list", async mode => {
    const f = await fixture(), built = await f.backup({ profile: "full", bookId: bookIds[1] });
    const { root, manifest } = built, pair = f.claims.get(bookIds[1])!;
    if (mode === "removed-pair") {
      for (const claim of pair) f.vault.files.delete(`${root}/${claim.path}`);
      manifest.files = manifest.files.filter(file => file.kind !== "ownership");
    }
    if (mode === "rehashed-claim") f.vault.files.set(`${root}/${pair[0].path}`, f.claims.get(bookIds[0])![0].bytes);
    if (mode === "injected-claim") {
      const other = f.claims.get(bookIds[0])![1];
      f.vault.files.set(`${root}/${other.path}`, other.bytes);
      manifest.files.push({ path: other.path, kind: "ownership", bytes: 0, sha256: "" });
    }
    if (mode === "marker-downgrade") f.vault.files.set(`${root}/${markerPath}`, marker(1));
    await publishFixtureManifest(f.vault, root, manifest);
    const rule = { "removed-pair": "note-ownership-record-missing", "rehashed-claim": "note-ownership-record-mismatch",
      "injected-claim": "unexpected-note-ownership-record", "marker-downgrade": "unexpected-note-ownership-record" }[mode];
    expect(await verifyBackupPackage(f.vault, root, context())).toMatchObject({ ok: false, error: { code: "security-rejected",
      cause: { issues: expect.arrayContaining([expect.objectContaining({ rule })]) } } });
    const destination = new G3MemoryVault();
    expect(await importBackupDirectory({ vault: destination, sourceAdapter: directoryClone(f.vault, root, "Copies/Reading Backup") },
      "Copies/Reading Backup", context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(mutations(destination)).toHaveLength(0);
  });

  it.each([1, 2, 3] as const)("verifies then restores schema %i from a directory, retaining exact publication bytes", async version => {
    const f = await fixture(version), exported = await f.backup({ profile: "full" });
    const vault = new G3MemoryVault(), selected = "Copies/Reading Backup";
    const imported = value(await importBackupDirectory({ vault, sourceAdapter: directoryClone(f.vault, exported.root, selected) }, selected, context()));
    expect(imported.manifest).toEqual(exported.manifest);
    expect(imported.manifestSha256).toBe(exported.manifestSha256);
    const dependencies = { vault, publicationService: publication, newRestoreId: () => restoreId };
    const staged = value(await stageRestoreNew(dependencies, { root: imported.root, manifestSha256: imported.manifestSha256 }, context()));
    expect(staged.activationBlockers).toEqual(["awaiting-explicit-activation"]);
    expect(value(await verifyStagedRestoreNew(dependencies, staged.root, context())).manifest).toEqual(exported.manifest);
    const activated = value(await activateStagedRestoreNew(dependencies, { root: staged.root, manifestSha256: staged.manifestSha256 }, context()));
    expect(activated.activated).toBe(true);
    expect(vault.files.get(`${vault.workspaceRoot}/${markerPath}`)).toEqual(marker(version));
    const allClaims = [...f.claims.values()].flat();
    for (const claim of allClaims) expect(vault.files.get(`${vault.workspaceRoot}/${claim.path}`)).toEqual(version === 2 ? claim.bytes : undefined);
    for (const id of bookIds) expect(vault.files.get(`${vault.workspaceRoot}/${notePath(id)}`)).toEqual(f.vault.files.get(f.abs(notePath(id))));
    // A fresh store may convert a settled legacy restore. The restore itself must not predate its own proof.
    expect(value(await new V3WorkspaceStore(vault).validateWorkspace(context(), workspaceId)).schemaVersion).toBe(version === 1 ? 2 : version);
    for (const claim of allClaims) expect(vault.files.get(`${vault.workspaceRoot}/${claim.path}`)).toEqual(version === 3 ? undefined : claim.bytes);
    vault.files.delete(`${vault.workspaceRoot}/${version === 3 ? notePath(bookIds[1]) : allClaims[0].path}`);
    // Candidate/canonical proof must not reinterpret a damaged authoritative tree as a successful restore.
    const formalRoot = new G3MemoryVault(vault.workspaceRoot);
    for (const path of [vault.workspaceRoot, ...V3_DIRECTORIES.map(dir => `${vault.workspaceRoot}/${dir}`)]) formalRoot.dirs.add(path);
    for (const member of exported.manifest.files) {
      const path = `${vault.workspaceRoot}/${member.path}`, bytes = vault.files.get(path);
      if (bytes) formalRoot.files.set(path, bytes);
    }
    expect((await inspectRestoreActivationContents(formalRoot, vault.workspaceRoot, exported.manifest, context())).ok).toBe(false);
  });

  it("does not copy a matching partial conversion claim into a legacy package", async () => {
    const f = await fixture(1), [claim] = f.claims.get(bookIds[0])!;
    f.vault.files.set(f.abs(claim.path), claim.bytes);
    const pack = await f.backup({ profile: "full" });
    expect(paths(pack.manifest)).toEqual([]);
    expect(f.vault.files.get(f.abs(claim.path))).toEqual(claim.bytes);
    expect(f.vault.files.get(`${pack.root}/${markerPath}`)).toEqual(marker(1));
  });

  it("does not publish from a staged tree whose ownership changed after verification", async () => {
    const f = await fixture(), pack = await f.backup({ profile: "full" });
    const vault = new G3MemoryVault(), dependencies = { vault, publicationService: publication, newRestoreId: () => restoreId };
    const imported = value(await importBackupDirectory({ vault, sourceAdapter: directoryClone(f.vault, pack.root, "Reading Backups/Set") }, "Reading Backups/Set", context()));
    const staged = value(await stageRestoreNew(dependencies, { root: imported.root, manifestSha256: imported.manifestSha256 }, context()));
    const [claim] = f.claims.get(bookIds[1])!;
    vault.files.delete(`${staged.root}/${claim.path}`);
    vault.calls.length = 0;
    expect(await activateStagedRestoreNew(dependencies, { root: staged.root, manifestSha256: staged.manifestSha256 }, context()))
      .toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(mutations(vault)).toHaveLength(0);
    expect(vault.files.has(`${vault.workspaceRoot}/${markerPath}`)).toBe(false);
  });

  it.each([2, 3] as const)("publishes direct directory restore with only the selected schema %i book's ownership", async version => {
    const f = await fixture(version), pack = await f.backup({ profile: "full", bookId: bookIds[1] });
    const vault = new G3MemoryVault(), selected = "Reading Backups/Single Book";
    const source = value(await openBackupDirectorySource(directoryClone(f.vault, pack.root, selected), selected, context()));
    const restored = value(await restoreBackupSourceNew({ vault, publicationService: publication, newRestoreId: () => restoreId }, source, pack.manifestSha256, context()));
    expect(restored.activated).toBe(true);
    expect(paths(restored.manifest)).toEqual(version === 2 ? f.claims.get(bookIds[1])!.map(claim => claim.path).sort() : []);
    for (const [id, pair] of f.claims) for (const claim of pair) {
      expect(vault.files.get(`${vault.workspaceRoot}/${claim.path}`)).toEqual(version === 2 && id === bookIds[1] ? claim.bytes : undefined);
    }
    expect(vault.files.get(`${vault.workspaceRoot}/${notePath(bookIds[1])}`)).toEqual(f.vault.files.get(f.abs(notePath(bookIds[1]))));
    expect(vault.files.has(`${vault.workspaceRoot}/${notePath(bookIds[0])}`)).toBe(false);
  });

  it.each(["workspace", "full"] as const)("requires a real Note in a marker 3 %s backup, even for an empty book", async profile => {
    const f = await fixture(3), id = bookIds[1], note = notePath(id);
    const pack = await f.backup({ profile, bookId: id });
    expect(paths(pack.manifest)).toEqual([]);
    expect(pack.manifest.files).toContainEqual(expect.objectContaining({ kind: "note", path: note }));
    f.vault.files.delete(f.abs(note));
    f.vault.calls.length = 0;
    const inventory = value(await f.inspect({ profile, bookId: id }));
    expect(inventory).toMatchObject({ canPackage: false, issues: expect.arrayContaining([
      expect.objectContaining({ path: note, rule: "note-missing", severity: "error", bookId: id }),
    ]) });
    expect(mutations(f.vault)).toHaveLength(0);

    // A self-consistent manifest with the Note omitted must still fail semantic verification.
    f.vault.files.delete(`${pack.root}/${note}`);
    pack.manifest.files = pack.manifest.files.filter(file => file.path !== note);
    await publishFixtureManifest(f.vault, pack.root, pack.manifest);
    expect(await verifyBackupPackage(f.vault, pack.root, context())).toMatchObject({ ok: false, error: { code: "security-rejected",
      cause: { issues: expect.arrayContaining([expect.objectContaining({ rule: "note-missing", path: note })]) } } });
  });

  it.each(["different-owner", "sidecar"] as const)("rejects marker 3 %s even when the package hashes agree", async kind => {
    const f = await fixture(3), id = bookIds[1], note = notePath(id), pack = await f.backup({ profile: "full", bookId: id });
    const [claim] = f.claims.get(id)!;
    if (kind === "different-owner") {
      const replacement = createEmptyBookNoteV3(bookIds[0], "another book's note");
      f.vault.files.set(f.abs(note), replacement);
      f.vault.files.set(`${pack.root}/${note}`, replacement);
    } else {
      f.vault.files.set(f.abs(claim.path), claim.bytes);
      f.vault.files.set(`${pack.root}/${claim.path}`, claim.bytes);
      pack.manifest.files.push({ path: claim.path, kind: "ownership", bytes: 0, sha256: "" });
    }
    const rule = kind === "different-owner" ? "note-identity-mismatch" : "unexpected-note-ownership-record";
    expect(value(await f.inspect({ profile: "full", bookId: id }))).toMatchObject({ canPackage: false,
      issues: expect.arrayContaining([expect.objectContaining({ severity: "error", rule })]) });
    await publishFixtureManifest(f.vault, pack.root, pack.manifest);
    expect(await verifyBackupPackage(f.vault, pack.root, context())).toMatchObject({ ok: false, error: { code: "security-rejected",
      cause: { issues: expect.arrayContaining([expect.objectContaining({ rule })]) } } });
  });

  it.each([1, 2, 3] as const)("imports a new book from marker %i without target sidecars", async version => {
    const f = await fixture(version), id = bookIds[1], note = notePath(id), pack = await f.backup({ profile: "full", bookId: id });
    const t = await importTarget(f, pack), request = { root: t.root, bookId: id, readingStatePolicy: "from-backup" as const };
    expect(pack.manifest.files.some(file => file.path === note)).toBe(version === 3);
    const plan = value(await t.store.inspectBookAssets(request, context()));
    expect(plan.status).toBe("new");
    expect(value(await t.store.importBookAssets({ ...request, token: plan.token }, context())))
      .toMatchObject({ status: "published", association: "proven" });
    expect(t.vault.files.get(t.abs(note))).toEqual(version === 3 ? f.vault.files.get(f.abs(note)) : createEmptyBookNoteV3(id, id));
    expect([...t.vault.files.keys()].filter(path => path.startsWith(t.abs("workspace/books/"))))
      .toEqual([t.abs(`workspace/books/${id}.json`)]);
    const restarted = await t.makeStore();
    expect(value(await restarted.inspectBookAssets(request, context())).status).toBe("existing");
    expect(await verifyBackupPackage(t.vault, t.root, context())).toMatchObject({ ok: true, value: { manifestSha256: pack.manifestSha256 } });
  });

  it.each(["orphan-note", "finalized-deletion", "destination-taken"] as const)("does not synthesize an empty note over %s", async kind => {
    const f = await fixture(1), id = bookIds[1], canonicalNote = notePath(id), book = `workspace/books/${id}.json`;
    if (kind === "orphan-note") f.vault.files.set(f.abs("notes/moved.md"), createEmptyBookNoteV3(id, "Original note away from the advertised path"));
    if (kind === "finalized-deletion") {
      const doc = JSON.parse(new TextDecoder().decode(f.vault.files.get(f.abs(book))!));
      f.vault.files.set(f.abs(book), raw({ ...doc, tombstones: [{ annotationId: "old-annotation", status: "finalized",
        expectedEntryHash: `sha256:${"a".repeat(64)}`, createdAt: now(), finalizedAt: now() }] }));
    }
    const t = await importTarget(f, await f.backup({ profile: "full", bookId: id }));
    const request = { root: t.root, bookId: id };
    const plan = value(await t.store.inspectBookAssets(request, context()));
    t.vault.calls.length = 0;
    if (kind === "destination-taken") {
      expect(plan.status).toBe("new");
      const external = createEmptyBookNoteV3(bookIds[0], "Unrelated data at the destination");
      t.vault.files.set(t.abs(canonicalNote), external);
      expect(await t.store.importBookAssets({ ...request, token: plan.token }, context())).toMatchObject({ ok: false, error: { code: "stale" } });
      expect(t.vault.files.get(t.abs(canonicalNote))).toEqual(external);
    } else {
      expect(plan).toMatchObject({ status: "candidate", reasons: expect.arrayContaining(["source-note-absence-unproved"]) });
      expect(value(await t.store.importBookAssets({ ...request, token: plan.token }, context())).status).toBe("candidate");
      expect(t.vault.files.has(t.abs(canonicalNote))).toBe(false);
    }
    expect(mutations(t.vault)).toHaveLength(0);
    expect(t.vault.files.has(t.abs(book))).toBe(false);
  });

  it("continues an interrupted generated-note import across rebuild without recreating its Note", async () => {
    const f = await fixture(2), id = bookIds[1], note = notePath(id), pack = await f.backup({ profile: "workspace", bookId: id });
    const t = await importTarget(f, pack), request = { root: t.root, bookId: id, readingStatePolicy: "from-backup" as const };
    const plan = value(await t.store.inspectBookAssets(request, context()));
    expect(plan.status).toBe("new");
    t.vault.hook = (call, phase) => call.method === "rename" && phase === "before" && call.path.endsWith("/candidate/state.json")
      ? createDomainError("failed", { message: "injected interruption after Note" }) : undefined;
    const stopped = await t.store.importBookAssets({ ...request, token: plan.token }, context());
    t.vault.hook = undefined;
    expect(stopped).toMatchObject({ ok: false, error: { code: "partial" } });
    const original = t.vault.files.get(t.abs(note))!;
    expect(original).toEqual(createEmptyBookNoteV3(id, id));
    expect(t.vault.files.has(t.abs(`workspace/books/${id}.json`))).toBe(false);
    const rebuilt = await t.makeStore();
    const [{ operationRoot }] = value(await rebuilt.listOriginalBookAssetImports({ bookId: id }, context()));
    const intent = decodeAssetImportIntent(t.vault.files.get(`${operationRoot}/intent.json`)!)!;
    expect(intent.target).toMatchObject({ noteMode: "generated", outputs: expect.arrayContaining([
      { role: "note", targetPath: t.abs(note), bytes: original.length, sha256: await hash(original) },
    ]) });
    expect(intent.source.members.map(member => member.role)).not.toContain("note");
    const preview = value(await rebuilt.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    expect(preview).toMatchObject({ status: "continue", publishedRoles: ["note"], remainingRoles: ["state", "book"] });
    t.vault.calls.length = 0;
    expect(value(await rebuilt.continueBookAssetImport({ operationRoot, bookId: id, previewId: preview.previewId }, context())))
      .toMatchObject({ status: "published", association: "proven", sourceMissing: true });
    expect(t.vault.files.get(t.abs(note))).toBe(original);
    expect(mutations(t.vault).some(call => call.path === t.abs(note) || call.next === t.abs(note))).toBe(false);
  });

  it("checks ownership at the stream-reader boundary without generating or decoding a ZIP", async () => {
    const f = await fixture(), exported = await f.backup({ profile: "full" });
    const files = new Map(exported.manifest.files.map(file => [file.path, { name: file.path, directory: false,
      size: file.bytes, crc: 0, local: 0, localEnd: 0, central: 0, centralEnd: 0 }]));
    const read = (path: string) => f.vault.files.get(`${exported.root}/${path}`)!;
    const manifestEntry = { name: manifestPath, directory: false, size: read(manifestPath).length, crc: 0, local: 0, localEnd: 0, central: 0, centralEnd: 0 };
    const archive: Parameters<typeof archivePackageReader>[0] = {
      index: { entries: [manifestEntry, ...files.values()], central: 0 }, files, manifest: exported.manifest, manifestBytes: read(manifestPath),
      async unchanged() {}, async member(entry) { return read(entry.name); },
    };
    const name = "selected-archive", source = archivePackageReader(archive, name);
    expect(value(await verifyBackupDirectorySource(source, name, context())).manifest).toEqual(exported.manifest);
    const [claim] = f.claims.get(bookIds[0])!;
    f.vault.files.set(`${exported.root}/${claim.path}`, claim.bytes.map((byte, index) => index === 0 ? byte ^ 1 : byte));
    expect(await verifyBackupDirectorySource(source, name, context())).toMatchObject({ ok: false, error: { code: "security-rejected",
      cause: { issues: [expect.objectContaining({ rule: "sha256-mismatch", path: claim.path })] } } });
  });
});
