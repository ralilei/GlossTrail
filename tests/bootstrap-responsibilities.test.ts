import { describe, expect, it } from "vitest";
import { bootstrapBytes, bootstrapHash, inspectBootstrapCandidateResponsibility } from "../src/data/bootstrap-publication";
import { inspectBootstrapResponsibilities } from "../src/data/bootstrap-responsibilities";
import { encodeAssetImportIntent, encodeAssetImportResult, type AssetImportIntent } from "../src/data/asset-import";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { BootstrapVault } from "./helpers/bootstrap-vault";
import { createDomainError, errorResult, type OperationContext, type Result } from "../src/data/contracts";
import type { VaultEntry } from "../src/data/adapter-contracts";
const id = "123e4567-e89b-12d3-a456-426614174092", bookId = "123e4567-e89b-12d3-a456-426614174091";
const A = "ob-ebook/workspace/artifacts", timestamp = "2026-11-06T00:00:00.000Z";
const ctx = (): OperationContext => ({ operationId: "bootstrap-duties", generation: 0, signal: new AbortController().signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; }
function vaultFixture() { const vault = new BootstrapVault(); for (const dir of ["ob-ebook", "ob-ebook/workspace", A]) vault.dirs.add(dir); return vault; }
function book(revision = 0) { return { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision, metadata: { title: "A", authors: [], format: "epub" },
  source: { path: "library/a.epub", sha256: "a".repeat(64), byteSize: 1 }, note: { path: "notes/a.md", format: "reading-notes-v3" }, annotations: [], createdAt: timestamp, updatedAt: timestamp }; }
function p1(vault: BootstrapVault) {
  const root = `${A}/ob-ebook-asset-import-${id}`;
  vault.dirs.add(root); vault.dirs.add(`${root}/candidate`);
  const intent: AssetImportIntent = { kind: "ob-ebook-asset-import-intent", schemaVersion: 1, operationId: id, bookId,
    source: { workspaceId: "old", backupId: id, profile: "workspace", bookRevision: 0, manifestSha256: "a".repeat(64), packagePath: `ob-ebook-backup-${id}`,
      members: [{ role: "marker", path: "workspace/workspace.json", bytes: 1, sha256: "a".repeat(64) },
        { role: "book", path: `workspace/books/${bookId}.json`, bytes: 1, sha256: "a".repeat(64) }, { role: "state", path: `workspace/states/${bookId}.json`, bytes: 1, sha256: "a".repeat(64) }] },
    target: { workspaceId: "old", markerSha256: "a".repeat(64), sourceMode: "missing", noteMode: "absent",
      outputs: [{ role: "state", targetPath: `ob-ebook/workspace/states/${bookId}.json`, bytes: 1, sha256: "a".repeat(64) },
        { role: "book", targetPath: `ob-ebook/workspace/books/${bookId}.json`, bytes: 1, sha256: "a".repeat(64) }] } };
  const raw = encodeAssetImportIntent(intent); vault.files.set(`${root}/intent.json`, raw); return { root, raw };
}
function importRecord(vault: BootstrapVault) {
  const root = `${A}/ob-ebook-staging-import-${id}`;
  vault.dirs.add(root); vault.dirs.add(`${root}/workspace`); vault.dirs.add(`${root}/library`);
  const raw = bootstrapBytes({ kind: "ob-ebook-import", schemaVersion: 1, attemptId: id, workspaceId: "old", markerHash: "a".repeat(64), book: book(),
    state: { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 } });
  vault.files.set(`${root}/workspace/import.json`, raw); return { root, raw };
}

describe("typed bootstrap admission duties", () => {
  it("keeps the provider failure when a typed discovery reply races cancellation", async () => {
    const vault = vaultFixture(), controller = new AbortController();
    const operation = { ...ctx(), signal: controller.signal };
    const providerError = createDomainError("conflict", { message: "fixture discovery lost its listing" });
    const scans: string[] = [];
    vault.listAssetImportRoots = async context => {
      scans.push("asset");
      controller.abort();
      return errorResult<readonly VaultEntry[]>(context.operationId, providerError);
    };
    const next = vault.listImportStageRoots.bind(vault);
    vault.listImportStageRoots = context => { scans.push("epub"); return next(context); };
    expect(await inspectBootstrapResponsibilities(vault, operation)).toMatchObject({
      ok: false, operationId: operation.operationId, error: { code: "partial", cause: providerError },
    });
    expect(controller.signal.aborted).toBe(true);
    expect(scans).toEqual(["asset"]);
  });
  it.each(["P1", "import", "JSON-vacancy", "unknown-bootstrap"])("%s pending blocks init without publishing anything", async kind => {
    const vault = vaultFixture();
    if (kind === "P1") p1(vault);
    else if (kind === "import") importRecord(vault);
    else {
      const root = `${A}/ob-ebook-staging-${id}`; vault.dirs.add(root);
      if (kind === "unknown-bootstrap") vault.files.set(`${root}/bootstrap.json`, bootstrapBytes({ unknown: true }));
      else {
        for (const dir of ["workspace", "workspace/books"]) vault.dirs.add(`${root}/${dir}`);
        vault.files.set(`${root}/workspace/books/${bookId}.json.old`, bootstrapBytes(book()));
      }
    }
    expect(await new V3WorkspaceStore(vault).validateOrInitialize(ctx())).toMatchObject({ ok: false });
    expect(vault.calls.filter(call => ["mkdir", "create", "rename", "delete"].includes(call.method))).toHaveLength(0);
  });
  it.each(["published", "not-published"] as const)("completed P1 %s does not pin old marker or target bytes", async outcome => {
    const vault = vaultFixture(), { root, raw } = p1(vault);
    vault.files.set(`${root}/result.json`, encodeAssetImportResult({ kind: "ob-ebook-asset-import-result", schemaVersion: 1, operationId: id, bookId, intentSha256: await bootstrapHash(raw), outcome, observedAt: timestamp }));
    expect(await inspectBootstrapResponsibilities(vault, ctx())).toMatchObject({ ok: true });
    expect(await new V3WorkspaceStore(vault).validateOrInitialize(ctx())).toMatchObject({ ok: true });
    expect(vault.files.has(`${root}/intent.json`)).toBe(true);
  });
  it("self-contained import terminal survives descriptor retirement and absent old marker/source", async () => {
    const vault = vaultFixture(), { root, raw } = importRecord(vault);
    vault.files.set(`${root}/workspace/import-settled.json`, bootstrapBytes({ kind: "ob-ebook-import-settled", schemaVersion: 2, attemptId: id, bookId,
      descriptorHash: await bootstrapHash(raw), descriptorRaw: new TextDecoder().decode(raw) }));
    vault.files.delete(`${root}/workspace/import.json`);
    expect(await inspectBootstrapResponsibilities(vault, ctx())).toMatchObject({ ok: true });
    expect(await new V3WorkspaceStore(vault).validateOrInitialize(ctx())).toMatchObject({ ok: true });
  });
  it("changed P1 result and duplicate layouts do not choose a winning record", async () => {
    const vault = vaultFixture(), { root, raw } = p1(vault);
    vault.files.set(`${root}/result.json`, encodeAssetImportResult({ kind: "ob-ebook-asset-import-result", schemaVersion: 1, operationId: id, bookId,
      intentSha256: "0".repeat(64), outcome: "published", observedAt: timestamp }));
    expect(await inspectBootstrapResponsibilities(vault, ctx())).toMatchObject({ ok: false });
    vault.files.set(`${root}/result.json`, encodeAssetImportResult({ kind: "ob-ebook-asset-import-result", schemaVersion: 1, operationId: id, bookId,
      intentSha256: await bootstrapHash(raw), outcome: "published", observedAt: timestamp }));
    vault.dirs.add(`ob-ebook-asset-import-${id}`);
    expect(await inspectBootstrapResponsibilities(vault, ctx())).toMatchObject({ ok: false });
  });
  it("a retained old JSON preimage does not pin later consistent canonical revisions", async () => {
    const vault = vaultFixture(), root = `${A}/ob-ebook-staging-${id}`;
    for (const dir of [root, `${root}/workspace`, `${root}/workspace/books`, "ob-ebook/workspace/books"]) vault.dirs.add(dir);
    vault.files.set(`${root}/workspace/books/${bookId}.json.old`, bootstrapBytes(book()));
    vault.files.set(`ob-ebook/workspace/books/${bookId}.json`, bootstrapBytes(book(7)));
    expect(await inspectBootstrapResponsibilities(vault, ctx())).toMatchObject({ ok: true });
    vault.files.delete(`ob-ebook/workspace/books/${bookId}.json`);
    expect(await inspectBootstrapResponsibilities(vault, ctx())).toMatchObject({ ok: false });
  });
  it("completed bootstrap terminal alone and strict empty skeletons do not become permanent history", async () => {
    const vault = vaultFixture();
    value(await new V3WorkspaceStore(vault).validateOrInitialize(ctx()));
    const root = [...vault.files.keys()].find(path => path.endsWith("/bootstrap.json"))!.slice(0, -"/bootstrap.json".length);
    const receipt = JSON.parse(new TextDecoder().decode(vault.files.get(`${root}/settled.json`)));
    expect(receipt).toMatchObject({ version: 2, candidateRoot: root });
    vault.files.delete(`${root}/bootstrap.json`);
    for (const path of [...vault.files.keys()]) if (!path.startsWith(`${A}/`)) vault.files.delete(path);
    for (const role of ["library", "notes", "workspace/books", "workspace/states"]) vault.dirs.delete(`ob-ebook/${role}`);
    expect(value(await inspectBootstrapCandidateResponsibility(vault, root, ctx())).pending).toBe(false);
    expect(await new V3WorkspaceStore(vault).validateOrInitialize(ctx())).toMatchObject({ ok: true });
    expect(vault.files.has(`${root}/settled.json`)).toBe(true); // No discovery-derived cleanup authority.
    const empty = `${A}/ob-ebook-staging-123e4567-e89b-12d3-a456-426614174090`;
    vault.dirs.add(empty); vault.dirs.add(`${empty}/workspace`);
    expect(value(await inspectBootstrapCandidateResponsibility(vault, empty, ctx())).pending).toBe(false);
    vault.files.set(`${empty}/unknown`, bootstrapBytes("foreign"));
    expect(value(await inspectBootstrapCandidateResponsibility(vault, empty, ctx())).pending).toBe(true);
  });
});
