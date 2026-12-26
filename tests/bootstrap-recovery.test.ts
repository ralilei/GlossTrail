import { describe, expect, it } from "vitest";
import { BOOTSTRAP_ROLES, bootstrapBytes, bootstrapHash } from "../src/data/bootstrap-publication";
import { createDomainError, EPUB_TEXT_NORMALIZATION, type OperationContext, type Result } from "../src/data/contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { workspaceRecoveryCheckpoint } from "../src/data/reader-data-contracts";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { BootstrapVault } from "./helpers/bootstrap-vault";
const ctx = (): OperationContext => ({ operationId: "bootstrap-recovery", generation: 0, signal: new AbortController().signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; }
async function fixture(corruptMarker = true) {
  const vault = new BootstrapVault(), source = bootstrapBytes("immutable-original-epub"), timestamp = "2026-11-06T00:00:00.000Z";
  for (const dir of ["", "library", "notes", "workspace", "workspace/books", "workspace/states", "workspace/artifacts", "workspace/artifacts/old-support"]) vault.dirs.add(dir ? `ob-ebook/${dir}` : "ob-ebook");
  vault.files.set("ob-ebook/library/a.epub", source);
  vault.files.set("ob-ebook/workspace/books/a.json", bootstrapBytes({ kind: "ob-ebook-book", schemaVersion: 1, bookId: "a", revision: 3,
    metadata: { title: "Original", authors: [], format: "epub" }, source: { path: "library/a.epub", byteSize: source.length, sha256: await bootstrapHash(source) },
    note: { path: "notes/a.md", format: "reading-notes-v3" }, annotations: [], createdAt: timestamp, updatedAt: timestamp }));
  vault.files.set("ob-ebook/workspace/states/a.json", bootstrapBytes({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "a", revision: 4 }));
  if (corruptMarker) vault.files.set("ob-ebook/workspace/workspace.json", bootstrapBytes("corrupt-marker-original-bytes"));
  vault.files.set("ob-ebook/workspace/artifacts/old-support/opaque", bootstrapBytes("old support stays exactly here"));
  return { vault, before: new Map([...vault.files].map(([path, bytes]) => [path, bytes.slice()])) };
}
const renames = (vault: BootstrapVault) => vault.calls.filter(call => call.method === "rename");

describe("workspace recovery persisted five-role protocol", () => {
  it.each(["bad-book", "pending-proof"] as const)("preserves exact-path blocked preview diagnostics before duty admission: %s", async fault => {
    const { vault } = await fixture();
    const bookPath = "ob-ebook/workspace/books/a.json";
    if (fault === "bad-book") vault.files.set(bookPath, bootstrapBytes("invalid-book"));
    else {
      const book = JSON.parse(new TextDecoder().decode(vault.files.get(bookPath)));
      const timestamp = "2026-11-06T00:00:00.000Z";
      const pending = { ...book, annotations: [{ annotationId: "gone", type: "highlight", color: "yellow", projectionState: "consistent",
        locator: { kind: "epub-text", href: "chapter.xhtml", range: { unit: "utf16", start: 0, end: 1 }, quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "a", prefix: "", suffix: "" } },
        sectionPath: ["Chapter"], excerpt: "a", createdAt: timestamp, updatedAt: timestamp }],
        tombstones: [{ annotationId: "gone", status: "pending", expectedEntryHash: `sha256:${"a".repeat(64)}`, createdAt: timestamp }] };
      expect(validateBookDocumentV3(pending).ok).toBe(true);
      vault.files.set(bookPath, bootstrapBytes(pending));
    }
    const preview = value(await new V3WorkspaceStore(vault).prepareWorkspaceRecovery({ mode: "new-identity" }, ctx()));
    expect(preview.canCommit).toBe(false);
    expect(preview.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ path: fault === "bad-book" ? "workspace/books/a.json" : "notes/a.md" })]));
    expect(vault.calls.filter(call => ["mkdir", "create", "rename", "delete"].includes(call.method))).toHaveLength(0);
  });

  it("still refuses a valid recovery candidate while another P1 responsibility is pending", async () => {
    const { vault } = await fixture(), root = "ob-ebook/workspace/artifacts/ob-ebook-asset-import-123e4567-e89b-12d3-a456-426614174090";
    vault.dirs.add(root); vault.dirs.add(`${root}/candidate`); vault.files.set(`${root}/candidate/book.json`, bootstrapBytes("unsettled"));
    expect(await new V3WorkspaceStore(vault).prepareWorkspaceRecovery({ mode: "new-identity" }, ctx())).toMatchObject({ ok: false });
    expect(vault.calls.filter(call => ["mkdir", "create", "rename", "delete"].includes(call.method))).toHaveLength(0);
  });

  it.each([false, true])("new identity preserves exact formal bytes (original marker present=%s), not support or candidate", async corruptMarker => {
    const { vault, before } = await fixture(corruptMarker), store = new V3WorkspaceStore(vault);
    const preview = value(await store.prepareWorkspaceRecovery({ mode: "new-identity" }, ctx()));
    expect(preview.canCommit).toBe(true);
    const checkpoint = value(await store.stageWorkspaceRecovery(preview.previewId, ctx()));
    expect(workspaceRecoveryCheckpoint(checkpoint)).toEqual(checkpoint);
    expect(checkpoint.version).toBe(2);
    value(await store.activateWorkspaceRecovery(checkpoint, ctx()));
    for (const [path, bytes] of before) {
      if (path.startsWith("ob-ebook/workspace/artifacts/")) expect(vault.files.get(path)).toEqual(bytes);
      else expect(vault.files.get(`${checkpoint.retainedRoot}/${path.slice("ob-ebook/".length)}`)).toEqual(bytes);
    }
    expect([...vault.files.keys()].some(path => path.startsWith(`${checkpoint.retainedRoot}/workspace/artifacts/`))).toBe(false);
    const targetFirst = renames(vault).findIndex(call => call.path.startsWith(checkpoint.stageRoot));
    expect(targetFirst).toBe(corruptMarker ? 5 : 4);
    expect(renames(vault).slice(targetFirst).map(call => call.next)).toEqual(BOOTSTRAP_ROLES.map(role => `ob-ebook/${role}`));
    expect(value(await new V3WorkspaceStore(vault).validateExistingWorkspace(ctx())).workspaceId).toBe(preview.workspaceId);
    // Completed bootstrap evidence is not a permanent old target inventory authority.
    vault.files.set("ob-ebook/library/later.epub", bootstrapBytes("legitimate later edit"));
    expect(await new V3WorkspaceStore(vault).validateExistingWorkspace(ctx())).toMatchObject({ ok: true });
  });

  for (let boundary = 0; boundary < 10; boundary++) it(`restart after late error at move ${boundary} preserves original checkpoint identity and requires explicit resume`, async () => {
    const { vault } = await fixture(), store = new V3WorkspaceStore(vault);
    const preview = value(await store.prepareWorkspaceRecovery({ mode: "new-identity" }, ctx()));
    const checkpoint = value(await store.stageWorkspaceRecovery(preview.previewId, ctx()));
    let seen = 0;
    vault.hook = (call, phase) => { if (call.method === "rename" && phase === "after" && seen++ === boundary) return createDomainError("failed"); };
    const result = await store.activateWorkspaceRecovery(checkpoint, ctx());
    expect(renames(vault)).toHaveLength(boundary + 1);
    vault.hook = undefined;
    if (boundary === 9) { expect(result.ok).toBe(true); return; }
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    const fresh = new V3WorkspaceStore(vault);
    expect(await fresh.validateExistingWorkspace(ctx())).toMatchObject({ ok: false });
    const resumed = value(await fresh.prepareWorkspaceRecovery({ mode: "resume", checkpoint }, ctx()));
    expect(resumed.canCommit).toBe(true);
    expect(resumed.workspaceId).toBe(preview.workspaceId);
    const confirmed = value(await fresh.stageWorkspaceRecovery(resumed.previewId, ctx()));
    value(await fresh.activateWorkspaceRecovery(confirmed, ctx()));
    expect(value(await new V3WorkspaceStore(vault).validateExistingWorkspace(ctx())).workspaceId).toBe(preview.workspaceId);
    expect(renames(vault).some(call => ["ob-ebook", "ob-ebook/workspace", "ob-ebook/workspace/artifacts"].includes(call.path))).toBe(false);
  });

  it("preserves SDK source objects across the confirmed preview and candidate-copy phase", async () => {
    const { vault } = await fixture(), store = new V3WorkspaceStore(vault);
    const preview = value(await store.prepareWorkspaceRecovery({ mode: "new-identity" }, ctx()));
    let replaced = false;
    vault.hook = (call, phase) => { if (!replaced && call.method === "create" && call.path.endsWith("/bootstrap.json") && phase === "after") { replaced = true; vault.replaceSdkObject("ob-ebook/library/a.epub"); } };
    expect(await store.stageWorkspaceRecovery(preview.previewId, ctx())).toMatchObject({ ok: false });
    expect(replaced).toBe(true); expect(renames(vault)).toHaveLength(0);
  });

  it.each(["new-identity", "original-marker"] as const)("legacy %s checkpoint never falls through to a whole-root move", async mode => {
    const { vault } = await fixture(mode === "new-identity"), preparer = new V3WorkspaceStore(vault);
    const markerBytes = bootstrapBytes({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId: "original-identity", createdAt: "2026-11-06T00:00:00.000Z" });
    const preview = value(await preparer.prepareWorkspaceRecovery(mode === "new-identity" ? { mode } : { mode, markerBytes }, ctx()));
    const prepared = value(await preparer.stageWorkspaceRecovery(preview.previewId, ctx()));
    const { version: _version, intentSha256: _digest, ...fields } = prepared;
    const legacy = { ...fields, stageRoot: `ob-ebook-staging-${prepared.operationId}`, retainedRoot: `ob-ebook-staging-preserved-${prepared.operationId}` };
    for (const path of [...vault.dirs]) if (path === prepared.stageRoot || path.startsWith(`${prepared.stageRoot}/`) && !path.includes("reserved-empty")) vault.dirs.add(`${legacy.stageRoot}${path.slice(prepared.stageRoot.length)}`);
    for (const [path, bytes] of [...vault.files]) if (path.startsWith(`${prepared.stageRoot}/`) && !path.endsWith("bootstrap.json") && !path.endsWith("settled.json")) vault.files.set(`${legacy.stageRoot}${path.slice(prepared.stageRoot.length)}`, bytes.slice());
    const fresh = new V3WorkspaceStore(vault), before = new Map([...vault.files].map(([path, bytes]) => [path, [...bytes]]));
    const observed = value(await fresh.prepareWorkspaceRecovery({ mode: "resume", checkpoint: legacy }, ctx()));
    expect(observed.canCommit).toBe(true);
    const confirmed = value(await fresh.stageWorkspaceRecovery(observed.previewId, ctx()));
    const result = await fresh.activateWorkspaceRecovery(confirmed, ctx());
    if (mode === "new-identity") {
      expect(result).toMatchObject({ ok: false, error: { code: "unsupported" } });
      expect(new Map([...vault.files].map(([path, bytes]) => [path, [...bytes]]))).toEqual(before);
      expect(renames(vault)).toHaveLength(0);
    } else {
      expect(result).toMatchObject({ ok: true });
      expect(renames(vault).map(call => call.next)).toEqual(["ob-ebook/workspace/workspace.json"]);
    }
    expect(renames(vault).some(call => ["ob-ebook", "ob-ebook/workspace", "ob-ebook/workspace/artifacts"].includes(call.path))).toBe(false);
  });

  it("legacy observation carries the selected operation and preserves a listing failure before late cancellation", async () => {
    const { vault } = await fixture(false);
    const preparedStore = new V3WorkspaceStore(vault);
    const original = bootstrapBytes({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId: "original-identity", createdAt: "2026-11-06T00:00:00.000Z" });
    const preview = value(await preparedStore.prepareWorkspaceRecovery({ mode: "original-marker", markerBytes: original }, ctx()));
    const { version: _version, intentSha256: _digest, ...fields } = value(await preparedStore.stageWorkspaceRecovery(preview.previewId, ctx()));
    const legacy = { ...fields, stageRoot: `ob-ebook-staging-${fields.operationId}`, retainedRoot: `ob-ebook-staging-preserved-${fields.operationId}` };
    vault.dirs.add(legacy.stageRoot);
    vault.dirs.add(`${legacy.stageRoot}/workspace`);
    vault.files.set(`${legacy.stageRoot}/workspace/workspace.json`, original);

    const fresh = new V3WorkspaceStore(vault), controller = new AbortController();
    const operation = { operationId: "legacy-read-fault", generation: 3, signal: controller.signal };
    const injected = createDomainError("failed", { message: "synthetic legacy stage listing error" });
    vault.hook = (call, phase) => {
      if (phase === "before" && call.method === "list" && call.path === legacy.stageRoot) {
        controller.abort();
        return injected;
      }
    };
    const from = vault.calls.length;
    const result = await fresh.prepareWorkspaceRecovery({ mode: "resume", checkpoint: legacy }, operation);
    expect(result).toEqual({ ok: false, operationId: operation.operationId, error: injected });
    const observed = vault.calls.slice(from);
    expect(observed.map(call => [call.method, call.path])).toEqual([
      ["exists", legacy.retainedRoot], ["exists", legacy.stageRoot], ["list", legacy.stageRoot],
    ]);
    expect(observed.every(call => call.context.signal === controller.signal && call.context.generation === 3 && call.context.operationId === operation.operationId)).toBe(true);
    expect(renames(vault)).toHaveLength(0);

    vault.hook = undefined;
    expect(value(await fresh.prepareWorkspaceRecovery({ mode: "resume", checkpoint: legacy }, ctx()))).toMatchObject({ canCommit: true, observation: "source-active" });
    expect(renames(vault)).toHaveLength(0);
  });

  it("marker-only checkpoint binds source excluding support and moves only marker", async () => {
    const { vault, before } = await fixture(false), store = new V3WorkspaceStore(vault);
    const marker = bootstrapBytes({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId: "original-identity", createdAt: "2026-11-06T00:00:00.000Z" });
    const preview = value(await store.prepareWorkspaceRecovery({ mode: "original-marker", markerBytes: marker }, ctx()));
    expect(preview.canCommit).toBe(true);
    const checkpoint = value(await store.stageWorkspaceRecovery(preview.previewId, ctx()));
    value(await store.activateWorkspaceRecovery(checkpoint, ctx()));
    expect(renames(vault).map(call => call.next)).toEqual(["ob-ebook/workspace/workspace.json"]);
    for (const [path, bytes] of before) expect(vault.files.get(path)).toEqual(bytes);
  });
});
