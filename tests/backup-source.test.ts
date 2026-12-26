// @vitest-environment node
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import type { Vault } from "obsidian";
// @ts-ignore Disposable Node fixture; production has no Node ambient dependency.
import { cpSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { AssetImports, decodeAssetImportIntent, decodeAssetImportResult, listAssetImportBooks, readAssetImportSourceNote } from "../src/data/asset-import";
import { captureBackupSourceLocation, captureBackupSourceRequest, holdBackupSource, openBackupArchiveSource, openBackupDirectorySource, openBackupVaultSource,
  releaseBackupSource, resolveBackupSource, retainBackupSource, type VerifiedBackupSource } from "../src/data/backup-source";
import { activateStagedRestoreNew, continueRestoreActivation, finishCompletedRestore, inspectRestoreActivations, previewBackupSourceNew,
  previewRestoreActivationContinuation, restoreBackupSourceNew, settleRestoreActivation, stageRestoreNew, verifyStagedRestoreNew } from "../src/data/backup-restore";
import { patchSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { createDomainError, EPUB_TEXT_NORMALIZATION, okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { BackupDirectoryAdapter } from "../src/data/backup-directory-import";
import type { BackupManifest, BackupProfile } from "../src/data/reader-data-contracts";
import { validateWorkspaceMarkerV3, type BookDocumentV3 } from "../src/data/v3-models";
import { isBackupRoot, V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER } from "../src/data/v3-paths";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { enableEmptyWorkingCopyRemoval } from "./helpers/empty-working-copy-removal";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const encoder = new TextEncoder(), decoder = new TextDecoder(), raw = (input: unknown) => encoder.encode(JSON.stringify(input));
const stamp = "2026-11-02T00:00:00.000Z", ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
const context = (signal = new AbortController().signal): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value; }
const hash = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
const mutations = (vault: G3MemoryVault) => vault.calls.filter(call => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(call.method));
const restoreRoles = ["library", "notes", "workspace/books", "workspace/states", "workspace/workspace.json"] as const;
const rolePublication = (vault: G3MemoryVault, candidateRoot: string) => vault.calls.filter(call => call.method === "rename"
  && restoreRoles.some(role => call.path === `${candidateRoot}/${role}`)).map(({ path, next }) => [path, next]);
const expectedRolePublication = (candidateRoot: string) => restoreRoles.map(role => [`${candidateRoot}/${role}`, `ob-ebook/${role}`]);
const publishedCandidateRoot = (vault: G3MemoryVault) => {
  const first = vault.calls.find(call => call.method === "rename" && call.path.startsWith(`${V3_ARTIFACTS}/ob-ebook-staging-`) && call.path.endsWith("/library"));
  return first?.path.slice(0, -"/library".length);
};
async function fixture(profile: BackupProfile = "full", note = false) {
  const members = new Map<string, Uint8Array>(), manifest: BackupManifest = { format: "ob-ebook-backup", formatVersion: 1,
    backupId: "55555555-5555-4555-8555-555555555555", createdAt: stamp, workspaceId: "source-workspace", profile,
    dataModel: "ob-ebook-v3", sourceIncluded: profile === "full", files: [] };
  const put = async (path: string, kind: BackupManifest["files"][number]["kind"], bytes: Uint8Array) => {
    members.set(path, bytes); manifest.files.push({ path, kind, bytes: bytes.length, sha256: await hash(bytes) });
  };
  if (profile !== "knowledge") await put("workspace/workspace.json", "marker", raw({ kind: "ob-ebook-workspace", schemaVersion: 1,
    dataModel: "ob-ebook-v3", workspaceId: manifest.workspaceId, createdAt: stamp }));
  for (const bookId of ids) {
    const stem = bookId === ids[0] ? "selected-book" : "unselected-book";
    const source = encoder.encode(`Original synthetic EPUB bytes ${bookId}`);
    const book: BookDocumentV3 = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 7,
      metadata: { title: bookId, authors: [], format: "epub" }, source: { path: `library/${stem}.epub`, sha256: await hash(source), byteSize: source.length },
      note: { path: `notes/${stem}.md`, format: "reading-notes-v3" }, annotations: [], createdAt: stamp, updatedAt: stamp };
    if (note) {
      const patched = await patchSemanticBookNoteV3(null, bookId, manifest.workspaceId, { bookId, annotationId: "33333333-3333-4333-8333-333333333333", precondition: { kind: "create" },
        payload: { operation: "create-unit", annotationCreatedAt: stamp, excerpt: "quote", noteMarkdown: "User Markdown <script>not executable</script>\r\n", eol: "\r\n" } });
      if (!patched.ok) throw new Error(patched.reason);
      await put(book.note.path, "note", patched.value.bytes);
      book.annotations = [{ annotationId: "33333333-3333-4333-8333-333333333333", type: "highlight", color: "yellow", locator: { kind: "epub-text", href: "chapter.xhtml",
        range: { unit: "utf16", start: 0, end: 5 }, quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "quote", prefix: "", suffix: "" } },
      excerpt: "quote", sectionPath: [], projectionState: "consistent", createdAt: stamp, updatedAt: stamp }];
    }
    if (profile !== "knowledge") {
      await put(`workspace/books/${bookId}.json`, "workspace", raw(book));
      await put(`workspace/states/${bookId}.json`, "state", raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 4 }));
    }
    if (profile === "full") await put(book.source.path, "source", source);
  }
  const manifestBytes = encoder.encode(`\n${JSON.stringify(manifest, null, 3)}\r\n`);
  members.set("backup-manifest.json", manifestBytes);
  const zip = new JSZip(); for (const [path, bytes] of members) zip.file(path, bytes, { createFolders: false });
  const bytes = await zip.generateAsync({ type: "uint8array", compression: "STORE" });
  const archive = { size: bytes.length, async read(offset: number, length: number, ctx: OperationContext) { return okResult(ctx.operationId, bytes.slice(offset, offset + length)); } };
  const directory = "User backups/Original selection";
  const adapter: BackupDirectoryAdapter = {
    async stat(path) { const relative = path.slice(directory.length + 1), bytes = members.get(relative);
      return bytes ? { type: "file", size: bytes.length, mtime: 0, ctime: 0 } : { type: "folder", size: 0, mtime: 0, ctime: 0 }; },
    async list(path) {
      const prefix = path === directory ? "" : path.slice(directory.length + 1) + "/", files: string[] = [], folders = new Set<string>();
      for (const name of members.keys()) if (name.startsWith(prefix)) { const rest = name.slice(prefix.length), slash = rest.indexOf("/");
        if (slash < 0) files.push(`${path}/${rest}`); else folders.add(`${path}/${rest.slice(0, slash)}`); }
      return { files, folders: [...folders] };
    },
    async readBinary(path) { return members.get(path.slice(directory.length + 1))!.slice().buffer; },
  };
  return { manifest, manifestBytes, members, bytes, archive, directory, adapter };
}
function canonicalPackage(f: Awaited<ReturnType<typeof fixture>>) {
  const vault = new G3MemoryVault(), root = `ob-ebook-backup-${f.manifest.backupId}`;
  vault.dirs.add(root);
  for (const [path, bytes] of f.members) {
    const parts = path.split("/");
    for (let end = 1; end < parts.length; end++) vault.dirs.add(`${root}/${parts.slice(0, end).join("/")}`);
    vault.files.set(`${root}/${path}`, bytes.slice());
  }
  return { vault, root };
}
function restart(source: G3MemoryVault) {
  const fresh = new G3MemoryVault();
  for (const path of source.dirs) fresh.dirs.add(path);
  for (const [path, bytes] of source.files) fresh.files.set(path, bytes.slice());
  return fresh;
}
function writeCanonicalPackage(disk: ReturnType<typeof retirementDiskVault>, root: string, members: Map<string, Uint8Array>) {
  disk.mkdir(root);
  for (const [path, bytes] of members) {
    const parts = path.split("/");
    for (let end = 1; end < parts.length; end++) disk.mkdir(`${root}/${parts.slice(0, end).join("/")}`);
    disk.write(`${root}/${path}`, bytes);
  }
}
async function target(mode?: "read-only") {
  const vault = new G3MemoryVault(); for (const path of ["ob-ebook", ...V3_DIRECTORIES.map(path => `ob-ebook/${path}`)]) vault.dirs.add(path);
  vault.files.set(V3_MARKER, raw({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId: "target-workspace", createdAt: stamp }));
  const store = new V3WorkspaceStore(vault, () => {}); value(await store.validateExistingWorkspace(context(), undefined, mode));
  const assets = new AssetImports({ vault, store, ready: async operation => {
    const observed = await store.validateExistingWorkspace(operation);
    if (!observed.ok) return observed;
    const marker = validateWorkspaceMarkerV3(observed.value);
    if (!marker.ok) throw new Error("Invalid fixture marker");
    return okResult(operation.operationId, marker.value);
  } });
  vault.calls.length = 0; return { vault, store, assets };
}

describe("verified direct backup sources", () => {
  it("opens an existing canonical Vault backup as a pinned, read-only source", async () => {
    const f = await fixture(), canonical = canonicalPackage(f), before = [...canonical.vault.files].map(([path, bytes]) => [path, [...bytes]]);
    const source = value(await openBackupVaultSource(canonical.vault, canonical.root, context()));
    expect(source.location).toEqual({ kind: "vault-backup", root: canonical.root });
    expect(source.report.manifestSha256).toBe(await hash(f.manifestBytes));
    expect(value(await source.read("backup-manifest.json", context()))).toEqual(f.manifestBytes);
    expect([...canonical.vault.files].map(([path, bytes]) => [path, [...bytes]])).toEqual(before);
    expect(mutations(canonical.vault)).toHaveLength(0);
    const invalid = await openBackupVaultSource(canonical.vault, "ob-ebook-staging-restore-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", context());
    expect(invalid).toMatchObject({ ok: false, error: { code: "security-rejected" } });

    canonical.vault.files.set(`${canonical.root}/backup-manifest.json`, raw({ ...f.manifest, backupId: "66666666-6666-4666-8666-666666666666" }));
    expect(await source.verify(context())).toMatchObject({ ok: false, error: { code: "conflict" } });
  });

  it.each(["archive", "directory"] as const)("selects/previews %s with zero Vault mutation and independent owned metadata", async kind => {
    const f = await fixture(), vault = new G3MemoryVault();
    const source = value(kind === "archive" ? await openBackupArchiveSource(f.archive, "original.zip", context()) : await openBackupDirectorySource(f.adapter, f.directory, context()));
    const owner = {}; holdBackupSource(owner, source);
    try {
      expect(resolveBackupSource(source.id)).toBe(source);
      expect(value(await previewBackupSourceNew(source, context()))).toMatchObject({ canStage: true, root: source.id, manifestSha256: source.report.manifestSha256 });
      expect(value(await listAssetImportBooks(vault, source.id, context())).books.map(book => book.bookId)).toEqual(ids);
      source.report.manifest.files.length = 0; source.manifestBytes.fill(0);
      expect(source.report.manifest.files.length).toBe(f.manifest.files.length);
      expect(source.manifestBytes).toEqual(f.manifestBytes);
      expect(mutations(vault)).toHaveLength(0);
    } finally { releaseBackupSource(owner); }
    expect(resolveBackupSource(source.id)).toBeUndefined();
    expect(await listAssetImportBooks(vault, source.id, context())).toMatchObject({ ok: false, error: { code: "stale" } });
  });

  it.each(["knowledge", "workspace", "full"] as const)("preserves %s profile eligibility without copying", async profile => {
    const f = await fixture(profile, profile === "knowledge"), source = value(await openBackupArchiveSource(f.archive, "input.zip", context()));
    expect(value(await previewBackupSourceNew(source, context())).canStage).toBe(profile !== "knowledge");
    expect(await source.read("../../outside", context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
  });

  it("refuses directory member/manifest changes and per-member/aggregate overbudget before reading payloads", async () => {
    const f = await fixture(), source = value(await openBackupDirectorySource(f.adapter, f.directory, context()));
    f.members.set("library/selected-book.epub", encoder.encode("changed"));
    expect(await source.read("library/selected-book.epub", context())).toMatchObject({ ok: false });
    expect(await source.verify(context())).toMatchObject({ ok: false });
    f.members.set("backup-manifest.json", raw({ ...f.manifest, backupId: "66666666-6666-4666-8666-666666666666" }));
    expect(await source.verify(context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    for (const files of [f.manifest.files.map((file, index) => index === 0 ? { ...file, bytes: 32 * 1024 * 1024 + 1 } : file),
      [...Array.from({ length: 17 }, (_, i) => ({ path: `library/book-${i}.epub`, kind: "source", bytes: 32 * 1024 * 1024, sha256: "0".repeat(64) })), f.manifest.files[0]],]) {
      f.members.set("backup-manifest.json", raw({ ...f.manifest, files }));
      expect(await openBackupDirectorySource(f.adapter, f.directory, context())).toMatchObject({ ok: false, error: { code: "security-rejected", message: "Selected source exceeds backup limits" } });
    }
  });

  it("binds handles to their owning application and captures only strict data-descriptor confirmations", async () => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "owned.zip", context())), owner = {}, other = {};
    holdBackupSource(owner, source);
    try {
      expect(resolveBackupSource(source.id, owner)).toBe(source);
      expect(resolveBackupSource(source.id, other)).toBeUndefined();
      const request = { root: source.id, manifestSha256: source.report.manifestSha256 };
      expect(captureBackupSourceRequest(request)).toEqual(request);
      let calls = 0;
      expect(captureBackupSourceRequest({ get root() { calls++; return source.id; }, manifestSha256: request.manifestSha256 })).toBeUndefined();
      expect(captureBackupSourceRequest({ ...request, additional: true })).toBeUndefined();
      expect(captureBackupSourceRequest(Object.assign(Object.create({ inherited: true }), request))).toBeUndefined();
      expect(captureBackupSourceLocation({ kind: "vault-directory", unknown: true })).toBeUndefined();
      expect(captureBackupSourceLocation({ kind: "vault-directory", path: undefined })).toBeUndefined();
      expect(calls).toBe(0);
    } finally { releaseBackupSource(owner); }
  });

  it.each(["archive", "directory", "vault"] as const)("rejects mismatched/malformed expected IDs from a real %s source before any target mutation", async kind => {
    const f = await fixture(), canonical = canonicalPackage(f);
    const source = value(kind === "archive" ? await openBackupArchiveSource(f.archive, "identity.zip", context())
      : kind === "directory" ? await openBackupDirectorySource(f.adapter, f.directory, context())
      : await openBackupVaultSource(canonical.vault, canonical.root, context()));
    const vault = new G3MemoryVault();
    // This is only a public deep-copy DTO, not the identity the restore must trust.
    source.report.manifest.workspaceId = "expected-workspace";
    for (const expected of ["expected-workspace", "", "../invalid", null, 42]) {
      const before = { files: [...vault.files], dirs: [...vault.dirs] };
      expect(await restoreBackupSourceNew({ vault }, source, source.report.manifestSha256, context(), expected as string))
        .toMatchObject({ ok: false, error: { code: expected === "expected-workspace" ? "conflict" : "security-rejected" } });
      expect({ files: [...vault.files], dirs: [...vault.dirs] }).toEqual(before);
      expect(vault.calls).toHaveLength(0);
    }
    expect(source.report.manifest.workspaceId).toBe(f.manifest.workspaceId);
    expect(mutations(canonical.vault)).toHaveLength(0);
  });

  it.each(["full", "workspace"] as const)("restores matching expected %s identity without changing provenance or publication order", async profile => {
    const f = await fixture(profile), source = value(await openBackupArchiveSource(f.archive, "matching.zip", context())), vault = new G3MemoryVault();
    const restored = value(await restoreBackupSourceNew({ vault }, source, source.report.manifestSha256, context(), f.manifest.workspaceId));
    expect(restored).toMatchObject({ workspaceId: f.manifest.workspaceId, stageRoot: source.id, activated: true, identityPolicy: "preserve" });
    const candidateRoot = publishedCandidateRoot(vault)!;
    expect(rolePublication(vault, candidateRoot)).toEqual(expectedRolePublication(candidateRoot));
    expect(restored).not.toHaveProperty("expectedWorkspaceId");
    const intent = JSON.parse(decoder.decode(vault.files.get(`${restored.evidenceRoot}/activation.json`)));
    expect(intent).toMatchObject({ workspaceId: f.manifest.workspaceId, stageRoot: source.id, source: source.location });
    expect(intent).not.toHaveProperty("expectedWorkspaceId");
    expect(vault.files.get(`${restored.evidenceRoot}/backup-manifest.json`)).toEqual(f.manifestBytes);
  });

  it("a matching expected identity neither authorizes an occupied target nor makes knowledge restorable", async () => {
    for (const profile of ["full", "knowledge"] as const) {
      const f = await fixture(profile, profile === "knowledge"), source = value(await openBackupArchiveSource(f.archive, "restricted.zip", context())), vault = new G3MemoryVault();
      vault.dirs.add("ob-ebook"); vault.files.set("ob-ebook/user.md", encoder.encode("keep unowned data"));
      const before = [...vault.files].map(([path, bytes]) => [path, [...bytes]]);
      expect(await restoreBackupSourceNew({ vault }, source, source.report.manifestSha256, context(), f.manifest.workspaceId))
        .toMatchObject({ ok: false, error: { code: profile === "knowledge" ? "security-rejected" : "conflict" } });
      expect(mutations(vault)).toHaveLength(0);
      expect([...vault.files].map(([path, bytes]) => [path, [...bytes]])).toEqual(before);
    }
  });

  it("does not admit a forged source capability or restore its proposed bytes", async () => {
    const vault = new G3MemoryVault(), fake = { id: `backup-source-${crypto.randomUUID()}` } as never;
    expect(() => holdBackupSource({}, fake)).toThrow();
    expect(await restoreBackupSourceNew({ vault }, fake, "a".repeat(64), context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(mutations(vault)).toHaveLength(0);
  });

  it("pins the manifest throughout a directory verifier pass rather than reading new unconfirmed members", async () => {
    const f = await fixture(), source = value(await openBackupDirectorySource(f.adapter, f.directory, context()));
    const original = f.adapter.readBinary.bind(f.adapter); let manifestReads = 0, memberReads = 0;
    f.adapter.readBinary = async path => {
      if (path.endsWith("/backup-manifest.json")) {
        manifestReads++;
        if (manifestReads === 2) f.members.set("backup-manifest.json", raw({ ...f.manifest, backupId: "66666666-6666-4666-8666-666666666666" }));
      } else memberReads++;
      return original(path);
    };
    expect(await source.verify(context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(memberReads).toBe(0);
  });

  it("publishes only the selected assets, records actual external provenance and deduplicates after reselection", async () => {
    const f = await fixture(), owner = {}, t = await target();
    const source = value(await openBackupArchiveSource(f.archive, "external-original.zip", context())); holdBackupSource(owner, source);
    try {
      const request = { root: source.id, bookId: ids[0] }, plan = value(await t.assets.inspect(request, context()));
      expect(plan.status).toBe("new"); expect(mutations(t.vault)).toHaveLength(0);
      expect(value(await t.assets.import({ ...request, token: plan.token }, context()))).toMatchObject({ status: "published", association: "proven" });
      const paths = [...t.vault.files.keys()];
      expect(paths.some(path => isBackupRoot(path.split("/", 1)[0]) || path.includes(ids[1]))).toBe(false);
      const intentPath = paths.find(path => path.endsWith("/intent.json"))!, intent = decodeAssetImportIntent(t.vault.files.get(intentPath)!);
      expect(intent).toMatchObject({ schemaVersion: 2, source: { location: { kind: "archive", name: "external-original.zip", byteLength: f.bytes.length } } });
      expect(intent!.source).not.toHaveProperty("packagePath");
      expect(decodeAssetImportResult(t.vault.files.get(intentPath.replace("intent.json", "result.json"))!)).toMatchObject({ outcome: "published" });
      releaseBackupSource(owner);
      const selectedAgain = value(await openBackupArchiveSource(f.archive, "renamed.zip", context())); holdBackupSource(owner, selectedAgain);
      t.vault.calls.length = 0;
      expect(value(await t.assets.inspect({ root: selectedAgain.id, bookId: ids[0] }, context()))).toMatchObject({ status: "existing", association: "unproven", reasons: [] });
      expect(mutations(t.vault)).toHaveLength(0);
    } finally { releaseBackupSource(owner); }
  });

  it("does not reuse a legacy-marker asset confirmation after explicit ownership promotion", async () => {
    const f = await fixture(), owner = {}, t = await target("read-only");
    const source = value(await openBackupArchiveSource(f.archive, "legacy-target.zip", context())); holdBackupSource(owner, source);
    try {
      const request = { root: source.id, bookId: ids[0] }, plan = value(await t.assets.inspect(request, context()));
      expect(plan.status).toBe("new");
      expect(await t.assets.import({ ...request, token: crypto.randomUUID() }, context())).toMatchObject({ ok: false });
      expect(t.vault.calls.filter(call => call.method === "activate")).toEqual([]);
      expect(mutations(t.vault)).toEqual([]);
      expect(await t.assets.import({ ...request, token: plan.token }, context())).toMatchObject({ ok: false, error: { code: "stale" } });
      expect(t.vault.calls.filter(call => call.method === "activate").map(call => call.path)).toEqual([V3_MARKER]);
      expect([...t.vault.files.keys()]).toEqual([V3_MARKER]);
      expect(mutations(t.vault)).toEqual([]);
      const confirmed = value(await t.assets.inspect(request, context()));
      expect(confirmed.token).not.toBe(plan.token);
      expect(value(await t.assets.import({ ...request, token: confirmed.token }, context()))).toMatchObject({ status: "published" });
    } finally { releaseBackupSource(owner); }
  });

  it("previews source Markdown read-only and retains a complete Vault package only on explicit request", async () => {
    const f = await fixture("full", true), owner = {}, vault = new G3MemoryVault();
    const source = value(await openBackupArchiveSource(f.archive, "notes.zip", context())); holdBackupSource(owner, source);
    try {
      const note = value(await readAssetImportSourceNote(vault, { root: source.id, bookId: ids[0], manifestSha256: source.report.manifestSha256 }, context()));
      expect(note.markdown).toContain("<script>not executable</script>"); expect(note).not.toHaveProperty("path");
      expect(mutations(vault)).toHaveLength(0);
      const retained = value(await retainBackupSource(vault, source, context()));
      expect(retained.root).toMatch(/^GlossTrail-backup-/);
      expect(vault.files.get(`${retained.root}/backup-manifest.json`)).toEqual(f.manifestBytes);
      expect(vault.calls.filter(call => call.method === "create").at(-1)?.path).toBe(`${retained.root}/backup-manifest.json`);
    } finally { releaseBackupSource(owner); }
  });
});

describe("direct source canonical-only restore", () => {
  it.each(["full", "workspace"] as const)("restores an existing canonical %s backup through one consumed candidate and preserves its bytes", async profile => {
    const f = await fixture(profile), canonical = canonicalPackage(f), original = [...canonical.vault.files].map(([path, bytes]) => [path, [...bytes]]);
    const source = value(await openBackupVaultSource(canonical.vault, canonical.root, context())), target = new G3MemoryVault();
    const restored = value(await restoreBackupSourceNew({ vault: target }, source, source.report.manifestSha256, context()));
    expect(restored).toMatchObject({ root: "ob-ebook", stageRoot: source.id, activated: true, identityPolicy: "preserve" });
    expect(source.location).toEqual({ kind: "vault-backup", root: canonical.root });
    const candidateRoot = target.calls.find(call => call.method === "mkdir" && call.path.startsWith(`${V3_ARTIFACTS}/ob-ebook-staging-`)
      && !call.path.slice(V3_ARTIFACTS.length + 1).includes("/"))?.path;
    expect(candidateRoot).toBeDefined();
    expect([...target.dirs].filter(path => path === candidateRoot || path.startsWith(`${candidateRoot}/`)).sort())
      .toEqual([candidateRoot, `${candidateRoot}/workspace`].sort());
    expect(rolePublication(target, candidateRoot!)).toEqual(expectedRolePublication(candidateRoot!));
    expect(target.calls.some(call => call.method === "rename" && call.next === "ob-ebook")).toBe(false);
    expect(target.calls.filter(call => call.method === "mkdir" && call.path === candidateRoot)).toHaveLength(1);
    expect([...target.dirs].filter(path => path === candidateRoot || path.startsWith(`${candidateRoot}/`)).sort())
      .toEqual([candidateRoot, `${candidateRoot}/workspace`].sort());
    expect([...target.files.keys()].some(path => path.startsWith(`${candidateRoot}/`))).toBe(false);
    expect([...canonical.vault.files].map(([path, bytes]) => [path, [...bytes]])).toEqual(original);
    expect(target.files.get(`${restored.evidenceRoot}/backup-manifest.json`)).toEqual(f.manifestBytes);
    expect(target.files.has("ob-ebook/backup-manifest.json")).toBe(false);
    for (const file of f.manifest.files) expect(target.files.get(`ob-ebook/${file.path}`)).toEqual(f.members.get(file.path));
  });

  it.each(["direct", "prepared"] as const)("uses only the intended on-disk trees for the %s restore and rebuilds without the original source", async mode => {
    const f = await fixture("full", true), disk = retirementDiskVault({ desktopApp: true });
    const root = `ob-ebook-backup-${f.manifest.backupId}`;
    let selected: VerifiedBackupSource | undefined;
    try {
      writeCanonicalPackage(disk, root, f.members);
      const before = disk.measure();
      selected = value(await openBackupVaultSource(disk.adapter, root, context()));
      const preview = value(await previewBackupSourceNew(selected, context()));
      expect(preview.manifestSha256).toBe(await hash(f.manifestBytes));
      expect(disk.measure()).toEqual(before);
      expect(disk.calls.filter(call => ["mkdir", "create", "rename", "retire-file", "trash"].includes(call.method))).toEqual([]);
      const staged = mode === "prepared" ? value(await stageRestoreNew({ vault: disk.adapter }, { root, manifestSha256: preview.manifestSha256 }, context())) : undefined;
      const fresh = new ObsidianVaultAdapter(disk.host as unknown as Vault);
      const inputBytes = [...f.members].reduce((sum, [, content]) => sum + content.length, 0);
      if (staged) {
        expect(disk.measure().bytes - before.bytes).toBe(inputBytes);
        expect(disk.calls.filter(call => call.method === "create").at(-1)?.path).toBe(`${staged.root}/backup-manifest.json`);
        expect(value(await verifyStagedRestoreNew({ vault: fresh }, staged.root, context())).manifestSha256).toBe(preview.manifestSha256);
      }
      const activationStart = disk.calls.length;
      const restored = value(await (staged ? activateStagedRestoreNew({ vault: fresh }, { root: staged.root, manifestSha256: preview.manifestSha256 }, context())
        : restoreBackupSourceNew({ vault: disk.adapter }, selected, preview.manifestSha256, context())));
      const rebuilt = new ObsidianVaultAdapter(disk.host as unknown as Vault);
      expect(restored).toMatchObject({ activated: true, cleanup: { status: "retired" }, candidateCleanup: { status: "retired" } });
      const candidate = restored.candidateCleanup!.path;
      const activationCalls = disk.calls.slice(activationStart);
      expect(activationCalls.filter(call => call.method === "rename").map(call => call.path)).toEqual(restoreRoles.map(role => `${candidate}/${role}`));
      expect(activationCalls.filter(call => call.method === "create" && !call.path.startsWith(`${restored.evidenceRoot}/`)).map(call => call.path))
        .toEqual(f.manifest.files.map(file => `${candidate}/${file.path}`));
      if (staged) expect(activationCalls.some(call => call.method === "read" && call.path.startsWith(`${root}/`))).toBe(false);
      expect(value(await inspectRestoreActivations(rebuilt, context())).blocked).toBe(false);
      expect(disk.measure()).toMatchObject({ bytes: before.bytes + (staged ? inputBytes : 0) + inputBytes - f.manifestBytes.length, trashBytes: 0 });
      for (const [name, bytes] of f.members) {
        expect(disk.read(`${root}/${name}`)).toEqual(bytes);
        if (staged) expect(value(await rebuilt.read(`${staged.root}/${name}`, context()))).toEqual(bytes);
        if (name !== "backup-manifest.json") expect(value(await rebuilt.read(`ob-ebook/${name}`, context()))).toEqual(bytes);
      }
    } finally {
      if (selected) releaseBackupSource(selected);
      disk.dispose();
    }
  });

  it("keeps an interrupted prepared copy and an external arrival without publishing or retrying its manifest", async () => {
    const f = await fixture(), disk = retirementDiskVault({ desktopApp: true });
    const root = `ob-ebook-backup-${f.manifest.backupId}`, stageId = "22222222-aaaa-4aaa-8aaa-222222222222";
    const stage = `${V3_ARTIFACTS}/ob-ebook-staging-restore-${stageId}`, foreign = `${stage}/foreign.md`, bytes = encoder.encode("external sync arrival");
    try {
      writeCanonicalPackage(disk, root, f.members);
      const create = disk.host.createBinary;
      disk.host.createBinary = async (path, content) => {
        const file = await create(path, content);
        if (path === `${stage}/workspace/workspace.json`) disk.write(foreign, bytes);
        return file;
      };
      const request = { root, manifestSha256: await hash(f.manifestBytes) }, dependencies = { vault: disk.adapter, newRestoreId: () => stageId };
      expect(await stageRestoreNew(dependencies, request, context())).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(disk.read(foreign)).toEqual(bytes);
      expect(disk.exists(`${stage}/backup-manifest.json`)).toBe(false);
      expect(disk.exists(V3_MARKER)).toBe(false);
      const created = disk.calls.filter(call => call.method === "create").map(call => call.path);
      expect(created).toEqual(f.manifest.files.map(file => `${stage}/${file.path}`));
      expect(await stageRestoreNew(dependencies, request, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(disk.calls.filter(call => call.method === "create").map(call => call.path)).toEqual(created);
      for (const [name, content] of f.members) {
        expect(disk.read(`${root}/${name}`)).toEqual(content);
        if (name !== "backup-manifest.json") expect(disk.read(`${stage}/${name}`)).toEqual(content);
      }
      expect(disk.calls.filter(call => ["rename", "retire-file", "rmdir", "native-rmdir", "trash"].includes(call.method))).toEqual([]);
      expect(disk.measure().trashBytes).toBe(0);
    } finally { disk.dispose(); }
  });

  it.each(["direct", "continue"] as const)("acknowledges a %s restore stopped after marker publication without cleaning any artifacts", async mode => {
    const f = await fixture(), disk = retirementDiskVault({ desktopApp: true }), stop = new AbortController();
    const root = `ob-ebook-backup-${f.manifest.backupId}`;
    try {
      writeCanonicalPackage(disk, root, f.members);
      const source = value(await openBackupVaultSource(disk.adapter, root, context()));
      try {
        const move = disk.host.rename;
        let cleanupVault = disk.adapter, previewId: string | undefined;
        if (mode === "continue") {
          disk.host.rename = async (file, next) => {
            await move(file, next);
            if (next === "ob-ebook/library") throw Error("lost first role response");
          };
          expect(await restoreBackupSourceNew({ vault: disk.adapter }, source, source.report.manifestSha256, context()))
            .toMatchObject({ ok: false, error: { code: "partial" } });
          cleanupVault = new ObsidianVaultAdapter(disk.host as unknown as Vault);
          const pending = value(await inspectRestoreActivations(cleanupVault, context())).records[0];
          previewId = value(await previewRestoreActivationContinuation({ vault: cleanupVault },
            { root: pending.root, manifestSha256: source.report.manifestSha256 }, context())).previewId;
        }
        disk.host.rename = async (file, next) => { await move(file, next); if (next === V3_MARKER) stop.abort(); };
        const restored = value(await (previewId ? continueRestoreActivation({ vault: cleanupVault }, previewId, context(stop.signal))
          : restoreBackupSourceNew({ vault: cleanupVault }, source, source.report.manifestSha256, context(stop.signal))));
        expect(stop.signal.aborted).toBe(true);
        expect(restored).toMatchObject({ activated: true, cleanup: { status: "retained", reason: "cancelled" }, candidateCleanup: { status: "retained", reason: "cancelled" } });
        expect(disk.exists(restored.candidateCleanup!.path)).toBe(true);
        expect(disk.exists(`${restored.evidenceRoot}/settled.json`)).toBe(true);
        expect(disk.exists(`${restored.evidenceRoot}/cleanup-complete.json`)).toBe(false);
        expect(disk.calls.filter(call => call.method === "rename").map(call => call.path)).toEqual(restoreRoles.map(role => `${restored.candidateCleanup!.path}/${role}`));
        expect(disk.calls.filter(call => ["retire-file", "rmdir", "native-rmdir", "trash"].includes(call.method))).toEqual([]);
        const rebuilt = new ObsidianVaultAdapter(disk.host as unknown as Vault);
        expect(value(await inspectRestoreActivations(rebuilt, context()))).toMatchObject({ blocked: false, records: [{ root: restored.evidenceRoot, status: "settled" }] });
        for (const [name, bytes] of f.members) {
          expect(disk.read(`${root}/${name}`)).toEqual(bytes);
          if (name !== "backup-manifest.json") expect(value(await rebuilt.read(`ob-ebook/${name}`, context()))).toEqual(bytes);
        }
      } finally { releaseBackupSource(source); }
    } finally { disk.dispose(); }
  });

  it("rejects a canonical source changed after opening before creating any restore artifacts", async () => {
    const f = await fixture(), canonical = canonicalPackage(f), source = value(await openBackupVaultSource(canonical.vault, canonical.root, context()));
    canonical.vault.files.set(`${canonical.root}/library/selected-book.epub`, encoder.encode("external change"));
    const target = new G3MemoryVault();
    expect(await restoreBackupSourceNew({ vault: target }, source, source.report.manifestSha256, context())).toMatchObject({ ok: false });
    expect(mutations(target)).toHaveLength(0);
  });

  it("uses the production Vault adapter and nonrecursive empty-only rmdir on a disposable filesystem", async () => {
    const f = await fixture(), root = `ob-ebook-backup-${f.manifest.backupId}`, suffix = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const candidateRoot = `${V3_ARTIFACTS}/ob-ebook-staging-${suffix}`;
    const disk = retirementDiskVault();
    try {
      writeCanonicalPackage(disk, root, f.members);
      disk.mkdir("ob-ebook");
      const source = value(await openBackupVaultSource(disk.adapter, root, context()));
      const restored = value(await restoreBackupSourceNew({ vault: disk.adapter, newActivationId: () => suffix }, source, source.report.manifestSha256, context()));
      expect(restored).toMatchObject({ root: "ob-ebook", stageRoot: source.id, activated: true });
      expect(disk.calls.filter(call => call.method === "rmdir")).toEqual([
        { method: "rmdir", path: `${candidateRoot}/workspace`, recursive: false },
        { method: "rmdir", path: candidateRoot, recursive: false },
        { method: "rmdir", path: restored.evidenceRoot, recursive: false },
      ]);
      expect(disk.exists("ob-ebook")).toBe(true);
      expect(disk.exists("ob-ebook/workspace")).toBe(true);
      expect(disk.exists(V3_ARTIFACTS)).toBe(true);
      expect(disk.exists(candidateRoot)).toBe(false);
      for (const file of f.manifest.files) expect(disk.read(`${root}/${file.path}`)).toEqual(f.members.get(file.path));
      expect(disk.exists("ob-ebook/backup-manifest.json")).toBe(false);
      expect(restored.cleanup).toEqual({ status: "retired", path: restored.evidenceRoot });
      expect(disk.exists(restored.evidenceRoot)).toBe(false);
    } finally { disk.dispose(); }
  });

  it.each(["missing-manifest", "changed-marker", "unknown-member"])("keeps a proven completed restore independent of %s process data", async mode => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "completed.zip", context())), vault = new G3MemoryVault();
    const restored = value(await restoreBackupSourceNew({ vault }, source, source.report.manifestSha256, context()));
    if (mode === "missing-manifest") vault.files.delete(`${restored.evidenceRoot}/backup-manifest.json`);
    if (mode === "changed-marker") vault.files.set(`${restored.evidenceRoot}/marker.json`, encoder.encode("changed process copy"));
    if (mode === "unknown-member") vault.files.set(`${restored.evidenceRoot}/foreign.md`, encoder.encode("keep"));
    vault.calls.length = 0;
    const inspection = value(await inspectRestoreActivations(vault, context()));
    expect(inspection).toMatchObject({ blocked: false, records: [{ status: "settled", root: restored.evidenceRoot }] });
    const formalRoleRoots = restoreRoles.map(role => `ob-ebook/${role}`);
    expect(vault.calls.some(call => formalRoleRoots.some(path => call.path === path || call.path.startsWith(`${path}/`)))).toBe(false);
    expect(mutations(vault)).toHaveLength(0);
  });

  it("retires a completed restore's process records and original root on the observed desktop SDK", async () => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "completed.zip", context()));
    const disk = retirementDiskVault({ observedRm: true, desktopApp: true });
    try {
      const restored = value(await restoreBackupSourceNew({ vault: disk.adapter }, source, source.report.manifestSha256, context()));
      expect(disk.exists(restored.evidenceRoot)).toBe(false);
      for (const file of f.manifest.files) expect([...disk.read(`ob-ebook/${file.path}`)]).toEqual([...f.members.get(file.path)!]);
      releaseBackupSource(source);
      expect(value(await inspectRestoreActivations(disk.adapter, context()))).toEqual({ kind: "restore-activation-inspection", blocked: false, records: [] });
      expect(disk.measure().trashBytes).toBe(0);
    } finally { disk.dispose(); }
  });

  it.each([0, 1, 2, 3, 4])("keeps completion across deletion boundary %s and resumes only after a fresh explicit selection", async stopAfter => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "interrupted-cleanup.zip", context()));
    const disk = retirementDiskVault({ desktopApp: true });
    try {
      disk.state.afterFile = (_path, index) => { if (index === stopAfter) throw Error("response lost after deletion"); };
      const restored = value(await restoreBackupSourceNew({ vault: disk.adapter }, source, source.report.manifestSha256, context()));
      expect(restored.activated).toBe(true); expect(restored.cleanup?.status).toBe("retained");
      releaseBackupSource(source);
      const fresh = new ObsidianVaultAdapter(disk.host as unknown as Vault), before = disk.calls.filter(call => call.method === "retire-file").length;
      const inspection = value(await inspectRestoreActivations(fresh, context(), true));
      expect(inspection.blocked).toBe(false);
      if (stopAfter < 4) expect(inspection.records).toMatchObject([{ root: restored.evidenceRoot, status: "settled" }]);
      else expect(inspection.records).toEqual([]);
      expect(disk.calls.filter(call => call.method === "retire-file")).toHaveLength(before);
      const bookPath = `ob-ebook/workspace/books/${ids[0]}.json`, edited = JSON.parse(decoder.decode(disk.read(bookPath)));
      edited.revision++; edited.metadata.title = "Legitimate later edit";
      const editedBytes = raw(edited); disk.write(bookPath, editedBytes);
      disk.state.afterFile = undefined;
      const request = inspection.records[0]?.cleanupRequest ?? inspection.emptyRoots?.[0]; expect(request).toBeDefined();
      const result = value(await finishCompletedRestore({ vault: fresh }, request!, context()));
      expect(result.cleanup).toEqual({ status: "retired", path: restored.evidenceRoot });
      expect(disk.exists(restored.evidenceRoot)).toBe(false);
      expect([...disk.read(bookPath)]).toEqual([...editedBytes]);
      const activationSuffix = restored.evidenceRoot.slice(restored.evidenceRoot.lastIndexOf("ob-ebook-restore-activation-") + "ob-ebook-restore-activation-".length);
      const candidateRoot = `${V3_ARTIFACTS}/ob-ebook-staging-${activationSuffix}`;
      expect(disk.calls.filter(call => call.method === "rename").map(call => call.path)).toEqual(
        restoreRoles.map(role => `${candidateRoot}/${role}`));
      expect(disk.measure().trashBytes).toBe(0);
    } finally { disk.dispose(); }
  });

  it.each(["fresh-adapter", "member-replaced", "root-replaced", "at-dispatch", "cancelled"] as const)("does not spend a stale historical cleanup selection: %s", async mode => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "historical-selection.zip", context()));
    const disk = retirementDiskVault({ desktopApp: true }), controller = new AbortController();
    try {
      disk.state.afterFile = () => { throw Error("lose the initial cleanup reply after deleting one member"); };
      const restored = value(await restoreBackupSourceNew({ vault: disk.adapter }, source, source.report.manifestSha256, context()));
      const root = restored.evidenceRoot, markerPath = `${root}/marker.json`;
      expect(restored.cleanup).toMatchObject({ status: "retained", path: root });
      disk.state.afterFile = undefined;
      const adapter = new ObsidianVaultAdapter(disk.host as unknown as Vault);
      const selected = value(await inspectRestoreActivations(adapter, context(), true)).records[0].cleanupRequest!;
      expect(selected).toBeDefined();
      const fresh = mode === "fresh-adapter" ? new ObsidianVaultAdapter(disk.host as unknown as Vault) : adapter;
      const cleanupCalls = () => disk.calls.filter(call => ["create", "retire-file", "rmdir", "native-rmdir", "trash"].includes(call.method)).length;
      const before = cleanupCalls();
      if (mode === "root-replaced") disk.replaceDirectoryIndex(root);
      if (mode === "member-replaced") disk.replaceIdentity(markerPath, disk.read(markerPath));
      if (mode === "cancelled") controller.abort();
      const remove = adapter.removeCompletedRestoreArtifacts;
      if (mode === "at-dispatch") adapter.removeCompletedRestoreArtifacts = async (...args) => {
        disk.replaceIdentity(markerPath, disk.read(markerPath));
        return Reflect.apply(remove, adapter, args) as ReturnType<typeof remove>;
      };
      const outcome = await finishCompletedRestore({ vault: fresh }, selected, context(controller.signal));
      expect(outcome).toMatchObject(mode === "at-dispatch" ? { ok: true, value: { cleanup: { status: "retained" } } }
        : { ok: false, error: { code: mode === "cancelled" ? "cancelled" : "conflict" } });
      expect(cleanupCalls()).toBe(before);
      expect(disk.exists(markerPath)).toBe(true);
      adapter.removeCompletedRestoreArtifacts = remove;
      const next = value(await inspectRestoreActivations(adapter, context(), true)).records[0].cleanupRequest!;
      expect(next.evidenceDigest).not.toBe(selected.evidenceDigest);
      expect(await finishCompletedRestore({ vault: adapter }, selected, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(value(await finishCompletedRestore({ vault: adapter }, next, context())).cleanup.status).toBe("retired");
      expect(await finishCompletedRestore({ vault: adapter }, next, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(disk.exists(root)).toBe(false);
      expect(disk.measure().trashBytes).toBe(0);
    } finally { releaseBackupSource(source); disk.dispose(); }
  });

  it.each(["abort", "source-replaced", "source-arrival", "target-arrival"] as const)("rechecks exact empty-role dispatch after async directory registration: %s", async mode => {
    const disk = retirementDiskVault({ desktopApp: true }), controller = new AbortController();
    const sourceRole = "ob-ebook/library", reservedRole = `${V3_ARTIFACTS}/ob-ebook-staging-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/reserved-empty/library`;
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    let held = false;
    try {
      const candidateRoot = reservedRole.slice(0, reservedRole.indexOf("/reserved-empty"));
      for (const path of ["ob-ebook", "ob-ebook/workspace", V3_ARTIFACTS, sourceRole, candidateRoot, `${candidateRoot}/workspace`,
        `${candidateRoot}/reserved-empty`, `${candidateRoot}/reserved-empty/workspace`]) disk.mkdir(path);
      const witness = value(await disk.adapter.captureBootstrapPublicationWitness!({ candidateRoot, mode: "empty" }, context()));
      disk.state.beforeDirectoryStat = async () => { if (!held) { held = true; entered(); await gate; } };
      const pending = witness.rename(sourceRole, reservedRole, context(controller.signal));
      await started;
      if (mode === "abort") controller.abort();
      if (mode === "source-replaced") disk.replaceDirectoryIndex(sourceRole);
      if (mode === "source-arrival") disk.write(`${sourceRole}/foreign.md`, encoder.encode("keep"));
      if (mode === "target-arrival") { disk.mkdir(reservedRole); disk.write(`${reservedRole}/foreign.md`, encoder.encode("keep")); }
      release();
      const result = await pending;
      expect(result.ok).toBe(false);
      if (mode === "abort") expect(result).toMatchObject({ ok: false, error: { code: "cancelled" } });
      else if (!result.ok) expect(["conflict", "failed"]).toContain(result.error.code);
      witness.release();
      expect(disk.calls.filter(call => call.method === "rename")).toEqual([]);
      expect(disk.exists("ob-ebook")).toBe(true);
      expect(disk.exists(sourceRole)).toBe(true);
      if (mode === "source-arrival") expect(decoder.decode(disk.read(`${sourceRole}/foreign.md`))).toBe("keep");
      if (mode === "target-arrival") expect(decoder.decode(disk.read(`${reservedRole}/foreign.md`))).toBe("keep");
    } finally { release(); disk.dispose(); }
  });

  it.each(["terminal-before", "terminal-after", "terminal-read", "foreign", "file-replaced", "root-replaced", "physical-replaced", "physical-during-read"] as const)("retains completed cleanup on %s without deleting changed or unowned data", async mode => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "cleanup-fault.zip", context()));
    const suffix = "abababab-abab-4bab-8bab-abababababab", candidateRoot = `${V3_ARTIFACTS}/ob-ebook-staging-${suffix}`;
    const evidenceRoot = `${V3_ARTIFACTS}/ob-ebook-restore-activation-${suffix}`;
    const disk = retirementDiskVault({ desktopApp: true }), processEvidence = new Map<string, Uint8Array>();
    try {
      const create = disk.host.createBinary, readBinary = disk.host.readBinary;
      let terminalReads = 0;
      const replacePhysicalRoot = (root: string) => {
        const original = disk.physical(root), preserved = disk.physical("preserved-original-process");
        renameSync(original, preserved); cpSync(preserved, original, { recursive: true });
      };
      disk.host.readBinary = async file => {
        if (mode === "terminal-read" && file.path.endsWith("/cleanup-complete.json")) throw Error("terminal read unavailable");
        const bytes = await readBinary(file);
        if (file.path.endsWith("/cleanup-complete.json") && ++terminalReads === 2 && mode === "physical-during-read") {
          replacePhysicalRoot(file.path.slice(0, file.path.lastIndexOf("/")));
        }
        return bytes;
      };
      disk.host.createBinary = async (path, bytes) => {
        if (path.startsWith(`${evidenceRoot}/`)) processEvidence.set(path, Uint8Array.from(new Uint8Array(bytes)));
        if (!path.endsWith("/cleanup-complete.json")) return create(path, bytes);
        if (mode === "terminal-before") { processEvidence.delete(path); throw Error("terminal create refused"); }
        const created = await create(path, bytes), root = path.slice(0, path.lastIndexOf("/"));
        if (mode === "terminal-after") throw Error("terminal created but response lost");
        if (mode === "foreign") disk.write(`${root}/foreign.md`, encoder.encode("keep external content"));
        if (mode === "file-replaced") disk.replaceIdentity(`${root}/marker.json`, disk.read(`${root}/marker.json`));
        if (mode === "root-replaced") disk.replaceDirectoryIndex(root);
        if (mode === "physical-replaced") replacePhysicalRoot(root);
        return created;
      };
      const restored = value(await restoreBackupSourceNew({ vault: disk.adapter, newActivationId: () => suffix }, source, source.report.manifestSha256, context()));
      expect(restored.activated).toBe(true); expect(restored.cleanup?.status).toBe("retained");
      expect(disk.calls.filter(call => call.method === "retire-file")).toEqual([]);
      expect(disk.calls.filter(call => call.method === "rmdir")).toEqual([
        { method: "rmdir", path: `${candidateRoot}/workspace`, recursive: false },
        { method: "rmdir", path: candidateRoot, recursive: false },
      ]);
      expect(disk.calls.filter(call => ["native-rmdir", "trash"].includes(call.method))).toEqual([]);
      expect([...processEvidence.keys()]).toEqual([
        `${evidenceRoot}/backup-manifest.json`, `${evidenceRoot}/marker.json`, `${evidenceRoot}/activation.json`, `${evidenceRoot}/settled.json`,
        ...(mode === "terminal-before" ? [] : [`${evidenceRoot}/cleanup-complete.json`]),
      ]);
      for (const [path, bytes] of processEvidence) expect([...disk.read(path)]).toEqual([...bytes]);
      expect(disk.exists(restored.evidenceRoot)).toBe(true);
      expect(value(await inspectRestoreActivations(disk.adapter, context()))).toMatchObject({ blocked: false, records: [{ status: "settled" }] });
      if (mode === "foreign") expect(decoder.decode(disk.read(`${restored.evidenceRoot}/foreign.md`))).toBe("keep external content");
      for (const file of f.manifest.files) expect([...disk.read(`ob-ebook/${file.path}`)]).toEqual([...f.members.get(file.path)!]);
    } finally { disk.dispose(); }
  });

  it.each(["settled", "replacement"] as const)("observes %s host index after native restore-root deletion without another removal", async outcome => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "index.zip", context()));
    const disk = retirementDiskVault({ observedRm: true, desktopApp: true, staleDirectoryIndex: true });
    try {
      disk.state.afterNativeRmdir = path => {
        if (outcome === "replacement") disk.replaceDirectoryIndex(path);
        else setTimeout(() => disk.reconcileDirectoryIndexes(), 5);
      };
      const restored = value(await restoreBackupSourceNew({ vault: disk.adapter }, source, source.report.manifestSha256, context()));
      const activationSuffix = restored.evidenceRoot.slice(restored.evidenceRoot.lastIndexOf("ob-ebook-restore-activation-") + "ob-ebook-restore-activation-".length);
      const candidateRoot = `${V3_ARTIFACTS}/ob-ebook-staging-${activationSuffix}`;
      expect(restored.cleanup?.status).toBe(outcome === "settled" ? "retired" : "retained");
      expect(restored.candidateCleanup).toMatchObject({ status: outcome === "settled" ? "retired" : "retained", path: candidateRoot });
      expect(disk.exists(restored.evidenceRoot)).toBe(false);
      expect(disk.calls.filter(call => call.method === "native-rmdir").map(call => call.path)).toEqual([
        `${candidateRoot}/workspace`, ...(outcome === "settled" ? [candidateRoot] : []), restored.evidenceRoot,
      ]);
      // A replacement SDK child is not ours. Stop before deleting its parent,
      // even when the OS no longer shows the original physical child.
      expect(disk.exists(candidateRoot)).toBe(outcome === "replacement");
      expect(disk.exists(`${candidateRoot}/workspace`)).toBe(false);
      if (outcome === "replacement") expect(disk.lookup(`${candidateRoot}/workspace`)).not.toBeNull();
      expect(disk.listenerCount()).toBe(0);
      expect(value(await inspectRestoreActivations(disk.adapter, context())).blocked).toBe(false);
    } finally { disk.dispose(); }
  });

  it("does not load Node on mobile and never turns an undeletable empty scaffold into pending recovery", async () => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "mobile.zip", context()));
    const disk = retirementDiskVault({ observedRm: true, desktopApp: false });
    try {
      const restored = value(await restoreBackupSourceNew({ vault: disk.adapter }, source, source.report.manifestSha256, context()));
      expect(restored.cleanup?.status).toBe("retained"); expect(disk.exists(restored.evidenceRoot)).toBe(true);
      expect(disk.state.moduleLoads).toEqual([]);
      const inspection = value(await inspectRestoreActivations(disk.adapter, context(), true));
      expect(inspection.blocked).toBe(false); expect(inspection.records).toEqual([]); expect(inspection.emptyRoots).toHaveLength(1);
      expect(disk.calls.filter(call => call.method === "native-rmdir")).toHaveLength(0);
    } finally { disk.dispose(); }
  });

  it("cleans only an explicitly selected completed old root without adopting other history", async () => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "old-complete.zip", context())), old = new G3MemoryVault();
    const restored = value(await restoreBackupSourceNew({ vault: old }, source, source.report.manifestSha256, context()));
    const disk = retirementDiskVault();
    try {
      for (const directory of old.dirs) disk.mkdir(directory);
      for (const [path, bytes] of old.files) disk.write(path, bytes);
      const other = "ob-ebook-restore-activation-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      disk.mkdir(other); disk.write(`${other}/foreign.md`, encoder.encode("untouched"));
      const inspection = value(await inspectRestoreActivations(disk.adapter, context(), true));
      const selected = inspection.records.find(record => record.root === restored.evidenceRoot)!;
      expect(disk.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
      expect(value(await finishCompletedRestore({ vault: disk.adapter }, selected.cleanupRequest!, context())).cleanup.status).toBe("retired");
      expect(disk.exists(restored.evidenceRoot)).toBe(false);
      expect(decoder.decode(disk.read(`${other}/foreign.md`))).toBe("untouched");
      expect(disk.calls.filter(call => call.method === "retire-file").every(call => call.path.startsWith(`${restored.evidenceRoot}/`))).toBe(true);
      for (const file of f.manifest.files) expect([...disk.read(`ob-ebook/${file.path}`)]).toEqual([...f.members.get(file.path)!]);
    } finally { disk.dispose(); }
  });

  it.each(["root-symlink", "ancestor-symlink", "lstat-error", "missing-loader", "loader-throws"] as const)("distinguishes unavailable desktop capability from observed cleanup registration failure: %s", async mode => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "selected-old.zip", context())), old = new G3MemoryVault();
    const restored = value(await restoreBackupSourceNew({ vault: old }, source, source.report.manifestSha256, context()));
    const disk = retirementDiskVault({ desktopApp: true });
    const movedBase = `${disk.base}-pinned-original`;
    let baseMoved = false, baseLinked = false;
    try {
      for (const directory of old.dirs) disk.mkdir(directory);
      for (const [path, bytes] of old.files) disk.write(path, bytes);
      if (mode === "root-symlink") {
        renameSync(disk.physical(restored.evidenceRoot), disk.physical("unselected-process-data"));
        symlinkSync(disk.physical("unselected-process-data"), disk.physical(restored.evidenceRoot), "dir");
      }
      if (mode === "ancestor-symlink") {
        renameSync(disk.base, movedBase); baseMoved = true;
        symlinkSync(movedBase, disk.base, "dir"); baseLinked = true;
      }
      if (mode === "lstat-error") disk.state.beforeDirectoryStat = () => { throw Object.assign(Error("physical identity unreadable"), { code: "EACCES" }); };
      const unavailable = mode === "missing-loader" || mode === "loader-throws";
      const adapter = unavailable ? new ObsidianVaultAdapter(disk.host as unknown as Vault, { desktopApp: true,
        view: (mode === "missing-loader" ? {} : { require() { throw Error("Node module unavailable"); } }) as unknown as Window }) : disk.adapter;
      const inspection = value(await inspectRestoreActivations(adapter, context(), true));
      const record = inspection.records.find(record => record.root === restored.evidenceRoot)!;
      expect(record.status).toBe("settled");
      const request = record.cleanupRequest;
      disk.calls.length = 0;
      if (unavailable) {
        expect(request).toBeDefined();
        expect(value(await finishCompletedRestore({ vault: adapter }, request!, context())).cleanup.status).toBe("retired");
      } else {
        // An observed physical path failure now bars issuance, not just the later deletion dispatch.
        expect(request).toBeUndefined();
        expect(await finishCompletedRestore({ vault: adapter }, { root: restored.evidenceRoot, evidenceDigest: "0".repeat(64) }, context()))
          .toMatchObject({ ok: false, error: { code: "conflict" } });
      }
      expect(disk.calls.filter(call => ["create", "retire-file", "rmdir", "native-rmdir", "trash"].includes(call.method)))
        .toEqual(unavailable ? expect.arrayContaining([expect.objectContaining({ method: "rmdir", path: restored.evidenceRoot, recursive: false })]) : []);
      expect(disk.calls.filter(call => call.method === "native-rmdir")).toHaveLength(0);
      for (const [path, bytes] of old.files) if (!unavailable || !path.startsWith(`${restored.evidenceRoot}/`)) expect([...disk.read(path)]).toEqual([...bytes]);
      if (!unavailable) expect(disk.exists(`${restored.evidenceRoot}/cleanup-complete.json`)).toBe(false);
    } finally {
      if (baseLinked) unlinkSync(disk.base);
      if (baseMoved) renameSync(movedBase, disk.base);
      disk.dispose();
    }
  });

  it("consumes one candidate, retains only self-contained small evidence and does not consult full stage after restart", async () => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "restore.zip", context())), vault = new G3MemoryVault();
    const restored = value(await restoreBackupSourceNew({ vault }, source, source.report.manifestSha256, context()));
    expect(restored).toMatchObject({ root: "ob-ebook", stageRoot: source.id, activated: true, identityPolicy: "preserve" });
    const candidateRoot = publishedCandidateRoot(vault)!;
    expect(rolePublication(vault, candidateRoot)).toEqual(expectedRolePublication(candidateRoot));
    expect([...vault.dirs].filter(path => path === candidateRoot || path.startsWith(`${candidateRoot}/`)).sort())
      .toEqual([candidateRoot, `${candidateRoot}/workspace`].sort());
    expect([...vault.files.keys()].some(path => path.startsWith(`${candidateRoot}/`))).toBe(false);
    expect([...vault.files.keys()].filter(path => path.startsWith(`${restored.evidenceRoot}/`)).map(path => path.slice(restored.evidenceRoot.length + 1)).sort())
      .toEqual(["activation.json", "backup-manifest.json", "marker.json", "settled.json"]);
    expect(vault.files.has("ob-ebook/backup-manifest.json")).toBe(false);
    expect(vault.files.get(`${restored.evidenceRoot}/backup-manifest.json`)).toEqual(f.manifestBytes);
    for (const file of f.manifest.files) expect(vault.files.get(`ob-ebook/${file.path}`)).toEqual(f.members.get(file.path));
    vault.calls.length = 0;
    // A historical settled receipt must not read/replay live members, even after later legitimate edits.
    vault.files.set("ob-ebook/library/selected-book.epub", encoder.encode("Later user edit"));
    expect(value(await inspectRestoreActivations(vault, context()))).toMatchObject({ blocked: false, records: [{ status: "settled" }] });
    const formalRoleRoots = restoreRoles.map(role => `ob-ebook/${role}`);
    expect(vault.calls.some(call => formalRoleRoots.some(path => call.path === path || call.path.startsWith(`${path}/`))
      || call.path === candidateRoot || call.path.startsWith(`${candidateRoot}/`))).toBe(false);
    expect(mutations(vault)).toHaveLength(0);
  });

  it("allows a freshly confirmed restore after the active tree is absent without a permanent history prohibition", async () => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "original.zip", context())), vault = new G3MemoryVault();
    value(await restoreBackupSourceNew({ vault }, source, source.report.manifestSha256, context()));
    for (const path of [...vault.files.keys()]) if (path.startsWith("ob-ebook/")) vault.files.delete(path);
    for (const path of [...vault.dirs]) if (path === "ob-ebook" || path.startsWith("ob-ebook/")) vault.dirs.delete(path);
    const selectedAgain = value(await openBackupArchiveSource(f.archive, "selected-again.zip", context()));
    expect(selectedAgain.id).not.toBe(source.id);
    vault.calls.length = 0;
    expect(await restoreBackupSourceNew({ vault }, selectedAgain, selectedAgain.report.manifestSha256, context()))
      .toMatchObject({ ok: true, value: { activated: true, root: "ob-ebook" } });
    const candidateRoot = publishedCandidateRoot(vault)!;
    expect(rolePublication(vault, candidateRoot)).toEqual(expectedRolePublication(candidateRoot));
    expect(vault.calls.some(call => call.method === "rename" && call.next === "ob-ebook")).toBe(false);
    for (const file of f.manifest.files) expect(vault.files.get(`ob-ebook/${file.path}`)).toEqual(f.members.get(file.path));
  });

  it("keeps occupied targets protected while allowing a new confirmed restore to an absent target", async () => {
    const f = await fixture(), canonical = canonicalPackage(f), source = value(await openBackupVaultSource(canonical.vault, canonical.root, context()));
    const occupied = new G3MemoryVault(); occupied.dirs.add("ob-ebook"); occupied.files.set("ob-ebook/user.txt", encoder.encode("preserve"));
    expect(await restoreBackupSourceNew({ vault: occupied }, source, source.report.manifestSha256, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(mutations(occupied)).toHaveLength(0); expect(occupied.files.get("ob-ebook/user.txt")).toEqual(encoder.encode("preserve"));

    const target = new G3MemoryVault();
    value(await restoreBackupSourceNew({ vault: target }, source, source.report.manifestSha256, context()));
    for (const path of [...target.files.keys()]) if (path.startsWith("ob-ebook/")) target.files.delete(path);
    for (const path of [...target.dirs]) if (path === "ob-ebook" || path.startsWith("ob-ebook/")) target.dirs.delete(path);
    target.calls.length = 0;
    expect(await restoreBackupSourceNew({ vault: target }, source, source.report.manifestSha256, context())).toMatchObject({ ok: true, value: { activated: true } });
    const candidateRoot = publishedCandidateRoot(target)!;
    expect(rolePublication(target, candidateRoot)).toEqual(expectedRolePublication(candidateRoot));
    expect(target.calls.some(call => call.method === "rename" && call.next === "ob-ebook")).toBe(false);
    for (const file of f.manifest.files) expect(target.files.get(`ob-ebook/${file.path}`)).toEqual(f.members.get(file.path));
  });

  it("reserves only a frozen empty role slot and never removes a late arrival", async () => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "empty-role.zip", context()));
    const suffix = "dddddddd-dddd-4ddd-8ddd-dddddddddddd", candidateRoot = `${V3_ARTIFACTS}/ob-ebook-staging-${suffix}`;
    const reservedLibrary = `${candidateRoot}/reserved-empty/library`;
    for (const arrived of [false, true]) {
      const target = new G3MemoryVault(); target.dirs.add("ob-ebook"); target.dirs.add("ob-ebook/library"); enableEmptyWorkingCopyRemoval(target);
      const stableRootIdentity = target.directoryIdentity("ob-ebook"), emptyLibraryIdentity = target.directoryIdentity("ob-ebook/library");
      target.hook = (call, phase) => {
        if (phase === "after" && call.method === "rename" && call.path === "ob-ebook/library" && call.next === reservedLibrary && arrived) {
          target.files.set(`${reservedLibrary}/sync-arrival.md`, encoder.encode("keep unowned arrival"));
        }
      };
      const result = await restoreBackupSourceNew({ vault: target, newActivationId: () => suffix }, source, source.report.manifestSha256, context());
      expect(target.directoryIdentity("ob-ebook")).toBe(stableRootIdentity);
      expect(target.dirs.has("ob-ebook")).toBe(true);
      if (arrived) {
        expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
        expect(target.dirs.has("ob-ebook/library")).toBe(false);
        expect(target.directoryIdentity(reservedLibrary)).toBe(emptyLibraryIdentity);
        expect(target.files.get(`${reservedLibrary}/sync-arrival.md`)).toEqual(encoder.encode("keep unowned arrival"));
        expect(rolePublication(target, candidateRoot)).toEqual([]);
        expect(target.calls.filter(call => call.method === "empty-rmdir")).toEqual([]);
      } else {
        expect(result).toMatchObject({ ok: true, value: { activated: true } });
        expect(rolePublication(target, candidateRoot)).toEqual(expectedRolePublication(candidateRoot));
        expect(target.dirs.has("ob-ebook/library")).toBe(true);
        expect(target.dirs.has(reservedLibrary)).toBe(false);
        expect(target.calls.filter(call => call.method === "empty-rmdir").every(call => call.path.startsWith(`${candidateRoot}/`) || call.path === candidateRoot)).toBe(true);
      }
      expect(target.calls.some(call => call.method === "rename" && call.path === "ob-ebook")).toBe(false);
    }
  });

  it.each(["error", "throw", "abort"] as const)("independently settles a committed candidate after late marker-role %s", async mode => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "restore.zip", context())), vault = new G3MemoryVault(), controller = new AbortController();
    const suffix = "cccccccc-cccc-4ccc-8ccc-cccccccccccc", candidateRoot = `${V3_ARTIFACTS}/ob-ebook-staging-${suffix}`;
    vault.hook = (call, phase) => {
      if (call.method === "rename" && call.path === `${candidateRoot}/workspace/workspace.json` && phase === "after") {
        if (mode === "throw") throw new Error("Committed then threw");
        if (mode === "abort") controller.abort(); else return createDomainError("failed");
      }
    };
    expect(await restoreBackupSourceNew({ vault, newActivationId: () => suffix }, source, source.report.manifestSha256, context(controller.signal)))
      .toMatchObject({ ok: true, value: { activated: true } });
    expect(rolePublication(vault, candidateRoot)).toEqual(expectedRolePublication(candidateRoot));
    expect(vault.calls.filter(call => call.method === "rename" && call.next === "ob-ebook")).toEqual([]);
  });

  it("settles an interrupted receipt after restart without a source handle or old stage, and never replays committed assets", async () => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "restore.zip", context())), vault = new G3MemoryVault();
    vault.hook = (call, phase) => call.method === "create" && call.path.endsWith("/settled.json") && phase === "before" ? createDomainError("failed") : undefined;
    const failed = await restoreBackupSourceNew({ vault }, source, source.report.manifestSha256, context());
    expect(failed).toMatchObject({ ok: false, error: { code: "partial" } });
    vault.hook = undefined;
    const pending = value(await inspectRestoreActivations(vault, context())).records[0];
    expect(pending.status).toBe("pending"); vault.calls.length = 0;
    const restored = value(await settleRestoreActivation({ vault }, { root: pending.root, manifestSha256: source.report.manifestSha256 }, context()));
    expect(restored.activated).toBe(true);
    expect(mutations(vault).map(call => [call.method, call.path])).toEqual([["create", `${pending.root}/settled.json`]]);
    vault.calls.length = 0;
    expect(await settleRestoreActivation({ vault }, { root: pending.root, manifestSha256: source.report.manifestSha256 }, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(mutations(vault)).toHaveLength(0);
  });

  it.each(["clean", "foreign", "unconfirmed"] as const)("settles a v3 receipt after restart with %s candidate cleanup and no source handle", async mode => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "restart.zip", context()));
    const suffix = "dddddddd-dddd-4ddd-8ddd-dddddddddddd", candidateRoot = `${V3_ARTIFACTS}/ob-ebook-staging-${suffix}`;
    const evidenceRoot = `${V3_ARTIFACTS}/ob-ebook-restore-activation-${suffix}`, reservedLibrary = `${candidateRoot}/reserved-empty/library`;
    const initial = new G3MemoryVault(); initial.dirs.add("ob-ebook"); initial.dirs.add("ob-ebook/library");
    initial.hook = (call, phase) => call.method === "create" && call.path === `${evidenceRoot}/settled.json` && phase === "before" ? createDomainError("failed") : undefined;
    expect(await restoreBackupSourceNew({ vault: initial, newActivationId: () => suffix }, source, source.report.manifestSha256, context()))
      .toMatchObject({ ok: false, error: { code: "partial" } });
    expect(rolePublication(initial, candidateRoot)).toEqual(expectedRolePublication(candidateRoot));
    expect(initial.calls.filter(call => call.method === "empty-rmdir")).toHaveLength(0);
    const manifestSha256 = source.report.manifestSha256; releaseBackupSource(source);
    const vault = restart(initial);
    enableEmptyWorkingCopyRemoval(vault);
    const before = [...vault.files].map(([path, bytes]) => [path, [...bytes]]);
    vault.hook = (call, phase) => {
      if (call.path !== `${evidenceRoot}/settled.json`) return;
      if (mode === "unconfirmed" && call.method === "read" && phase === "before") return createDomainError("failed");
      if (mode === "foreign" && call.method === "create" && phase === "after") vault.files.set(`${reservedLibrary}/arrived.md`, encoder.encode("keep"));
    };
    const result = await settleRestoreActivation({ vault }, { root: evidenceRoot, manifestSha256 }, context());
    if (mode === "unconfirmed") {
      expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(vault.calls.filter(call => call.method === "empty-rmdir")).toHaveLength(0);
      expect(vault.dirs.has(candidateRoot)).toBe(true);
    } else {
      const restored = value(result); expect(restored.activated).toBe(true);
      expect(restored).not.toHaveProperty("retainedEmptyRoot");
      if (mode === "foreign") {
        expect(restored.candidateCleanup).toMatchObject({ status: "retained", path: candidateRoot });
        expect(restored.cleanup).toMatchObject({ status: "retained", path: evidenceRoot });
        expect(vault.files.get(`${reservedLibrary}/arrived.md`)).toEqual(encoder.encode("keep"));
        expect(vault.dirs.has(reservedLibrary)).toBe(true);
        expect(vault.calls.filter(call => call.method === "empty-rmdir")).toHaveLength(0);
      } else {
        expect(vault.dirs.has(candidateRoot)).toBe(false);
        expect(vault.calls.filter(call => call.method === "empty-rmdir").every(call => call.path.startsWith(`${candidateRoot}/`) || call.path === candidateRoot)).toBe(true);
      }
    }
    for (const [path, bytes] of before) expect([...vault.files.get(path as string)!]).toEqual(bytes);
    expect([...vault.files.keys()].filter(path => path.startsWith(`${evidenceRoot}/`)).sort()).toEqual(
      ["activation.json", "backup-manifest.json", "marker.json", "settled.json"].map(name => `${evidenceRoot}/${name}`));
    const candidateDirs = [...vault.dirs].filter(path => path === candidateRoot || path.startsWith(`${candidateRoot}/`)).sort();
    expect(candidateDirs).toEqual(mode === "clean" ? [] : [candidateRoot, `${candidateRoot}/workspace`, `${candidateRoot}/reserved-empty`,
      `${candidateRoot}/reserved-empty/workspace`, reservedLibrary].sort());
    expect(vault.files.has(`${evidenceRoot}/cleanup-complete.json`)).toBe(false);
    expect(mutations(vault).map(call => [call.method, call.path])).toEqual([["create", `${evidenceRoot}/settled.json`]]);
  });

  it.each([false, true])("uses nonrecursive empty cleanup for same-instance C but retains restarted C while terminal-cleaning E (observed rm: %s)", async observedRm => {
    const f = await fixture(), root = `ob-ebook-backup-${f.manifest.backupId}`, suffix = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const candidateRoot = `${V3_ARTIFACTS}/ob-ebook-staging-${suffix}`;
    for (const entry of ["staged", "settlement"] as const) {
      const disk = retirementDiskVault({ observedRm, desktopApp: true });
      const remove = disk.adapter.removeCompletedRestoreArtifacts.bind(disk.adapter), cleanupLoads: [string[], string[]][] = [];
      disk.adapter.removeCompletedRestoreArtifacts = async (request, ctx) => {
        const loadedBeforeCleanup = [...disk.state.moduleLoads];
        try { return await remove(request, ctx); }
        finally { cleanupLoads.push([loadedBeforeCleanup, [...disk.state.moduleLoads]]); }
      };
      try {
        writeCanonicalPackage(disk, root, f.members); disk.mkdir("ob-ebook");
        const dependencies = { vault: disk.adapter, newActivationId: () => suffix }, manifestSha256 = await hash(f.manifestBytes);
        let restored;
        if (entry === "staged") {
          const staged = value(await stageRestoreNew({ vault: disk.adapter }, { root, manifestSha256 }, context()));
          restored = value(await activateStagedRestoreNew(dependencies, { root: staged.root, manifestSha256 }, context()));
          expect(disk.exists(staged.root)).toBe(true);
        } else {
          const source = value(await openBackupVaultSource(disk.adapter, root, context())), create = disk.host.createBinary;
          disk.host.createBinary = async (path, bytes) => {
            if (path.endsWith("/settled.json")) throw Error("receipt not dispatched");
            return create(path, bytes);
          };
          expect(await restoreBackupSourceNew(dependencies, source, manifestSha256, context())).toMatchObject({ ok: false, error: { code: "partial" } });
          expect(disk.calls.filter(call => call.method === "rmdir")).toHaveLength(0);
          disk.host.createBinary = create; releaseBackupSource(source);
          restored = value(await settleRestoreActivation(dependencies, { root: `${V3_ARTIFACTS}/ob-ebook-restore-activation-${suffix}`, manifestSha256 }, context()));
        }
        expect(restored.activated).toBe(true);
        expect(restored).not.toHaveProperty("retainedEmptyRoot");
        expect(restored.cleanup).toEqual({ status: "retired", path: restored.evidenceRoot });
        expect(restored.candidateCleanup).toMatchObject({ status: entry === "staged" ? "retired" : "retained", path: candidateRoot });
        expect(disk.calls.filter(call => call.method === "rmdir")).toEqual(entry === "staged" ? [
          { method: "rmdir", path: `${candidateRoot}/workspace`, recursive: false },
          { method: "rmdir", path: candidateRoot, recursive: false },
          { method: "rmdir", path: restored.evidenceRoot, recursive: false },
        ] : [{ method: "rmdir", path: restored.evidenceRoot, recursive: false }]);
        expect(disk.exists(candidateRoot)).toBe(entry !== "staged");
        if (entry === "settlement") expect([...disk.lookup(candidateRoot).children.map((child: { path: string }) => child.path)]).toEqual([`${candidateRoot}/workspace`]);
        expect(disk.exists("ob-ebook")).toBe(true);
        expect(disk.exists("ob-ebook/workspace")).toBe(true);
        expect(disk.exists(V3_ARTIFACTS)).toBe(true);
        expect(disk.exists(restored.evidenceRoot)).toBe(false);
        expect(disk.calls.filter(call => call.method === "native-rmdir").map(call => call.path)).toEqual(observedRm
          ? [...(entry === "staged" ? [`${candidateRoot}/workspace`, candidateRoot] : []), restored.evidenceRoot] : []);
        expect(disk.calls.filter(call => call.method === "trash")).toEqual([]);
        expect(disk.calls.filter(call => call.method === "retire-file").map(call => call.path)).toEqual(
          ["backup-manifest.json", "marker.json", "activation.json", "settled.json", "cleanup-complete.json"]
            .map(name => `${restored.evidenceRoot}/${name}`));
        expect(cleanupLoads).toHaveLength(1);
        for (const [before, after] of cleanupLoads) expect(after).toEqual(before);
        expect(disk.measure().trashBytes).toBe(0);
        for (const file of f.manifest.files) {
          expect([...disk.read(`${root}/${file.path}`)]).toEqual([...f.members.get(file.path)!]);
          expect([...disk.read(`ob-ebook/${file.path}`)]).toEqual([...f.members.get(file.path)!]);
        }
      } finally { disk.dispose(); }
    }
  });

  it("keeps an empty stable root in place and refuses a late unknown root member", async () => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "restore.zip", context()));
    const suffix = "ffffffff-ffff-4fff-8fff-ffffffffffff", candidateRoot = `${V3_ARTIFACTS}/ob-ebook-staging-${suffix}`;
    for (const arrived of [false, true]) {
      const vault = new G3MemoryVault(); vault.dirs.add("ob-ebook");
      const rootIdentity = vault.directoryIdentity("ob-ebook");
      vault.hook = (call, phase) => {
        if (arrived && phase === "after" && call.method === "create" && call.path === `${V3_ARTIFACTS}/ob-ebook-restore-activation-${suffix}/activation.json`)
          vault.files.set("ob-ebook/sync-arrival.txt", encoder.encode("External arrival: retain"));
      };
      const result = await restoreBackupSourceNew({ vault, newActivationId: () => suffix }, source, source.report.manifestSha256, context());
      expect(vault.dirs.has("ob-ebook")).toBe(true);
      expect(vault.directoryIdentity("ob-ebook")).toBe(rootIdentity);
      expect(vault.calls.some(call => call.method === "rename" && call.path === "ob-ebook")).toBe(false);
      if (arrived) {
        expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
        expect(vault.files.get("ob-ebook/sync-arrival.txt")).toEqual(encoder.encode("External arrival: retain"));
        expect(rolePublication(vault, candidateRoot)).toEqual([]);
      } else {
        expect(result).toMatchObject({ ok: true, value: { activated: true } });
        expect(rolePublication(vault, candidateRoot)).toEqual(expectedRolePublication(candidateRoot));
      }
    }
  });

  it("retains failed candidates and refuses unknown contents, occupied targets, and pre-write cancellation", async () => {
    const f = await fixture(), source = value(await openBackupArchiveSource(f.archive, "restore.zip", context()));
    for (const mode of ["occupied", "cancelled", "copy-error"] as const) {
      const vault = new G3MemoryVault(), controller = new AbortController();
      if (mode === "occupied") { vault.dirs.add("ob-ebook"); vault.files.set("ob-ebook/user.txt", encoder.encode("Do not overwrite")); }
      if (mode === "cancelled") controller.abort();
      if (mode === "copy-error") vault.hook = (call, phase) => call.method === "create" && call.path.includes("/library/") && phase === "after" ? createDomainError("failed") : undefined;
      expect(await restoreBackupSourceNew({ vault }, source, source.report.manifestSha256, context(controller.signal))).toMatchObject({ ok: false, error: { code: mode === "copy-error" ? "partial" : mode === "occupied" ? "conflict" : "cancelled" } });
      expect(vault.calls.some(call => call.method === "rename" && call.next === "ob-ebook")).toBe(false);
      if (mode !== "copy-error") expect(mutations(vault)).toHaveLength(0);
      else expect([...vault.dirs].some(path => path.startsWith(`${V3_ARTIFACTS}/ob-ebook-staging-`))).toBe(true);
    }
  });
});
