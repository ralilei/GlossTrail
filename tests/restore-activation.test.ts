import { describe, expect, it, vi } from "vitest";
import type { Vault } from "obsidian";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { activateStagedRestoreNew, captureRestoreActivationRequest, continueRestoreActivation, inspectRestoreActivations, previewRestoreActivationContinuation, settleRestoreActivation, stageRestoreNew } from "../src/data/backup-restore";
import { createDomainError, EPUB_TEXT_NORMALIZATION, okResult, validateEpubTextLocator, type OperationContext, type Result } from "../src/data/contracts";
import type { BackupInventoryFile, BackupManifest, BackupProfile } from "../src/data/reader-data-contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import { V3_ARTIFACTS, validateV3PhysicalPath } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { enableEmptyWorkingCopyRemoval } from "./helpers/empty-working-copy-removal";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { V3WorkspaceStore } from "../src/data/workspace-store";

const backupId = "123e4567-e89b-12d3-a456-426614174090", stageId = "123e4567-e89b-12d3-a456-426614174091";
const activationId = "123e4567-e89b-12d3-a456-426614174092";
const backup = `ob-ebook-backup-${backupId}`, stage = `ob-ebook/workspace/artifacts/ob-ebook-staging-restore-${stageId}`;
const candidate = `ob-ebook/workspace/artifacts/ob-ebook-staging-${activationId}`, evidence = `ob-ebook/workspace/artifacts/ob-ebook-restore-activation-${activationId}`, retained = `${candidate}/reserved-empty/library`;
const timestamp = "2026-10-27T00:00:00.000Z", bookId = "123e4567-e89b-12d3-a456-426614174000", workspaceId = "original-workspace";
const encoder = new TextEncoder(), decoder = new TextDecoder(), raw = (value: unknown) => encoder.encode(JSON.stringify(value, null, 3));
const hash = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
const ctx = (signal = new AbortController().signal): OperationContext => ({ operationId: "activation-test", generation: 0, signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; }
const mutations = (vault: G3MemoryVault) => vault.calls.filter(call => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(call.method));
const restoreRoles = ["library", "notes", "workspace/books", "workspace/states", "workspace/workspace.json"] as const;
const roleMoves = (vault: G3MemoryVault, root = candidate) => vault.calls.filter(call => call.method === "rename"
  && restoreRoles.some(role => call.path === `${root}/${role}`)).map(({ path, next }) => [path, next]);
const expectedRoleMoves = (root = candidate) => restoreRoles.map(role => [`${root}/${role}`, `ob-ebook/${role}`]);
const snapshot = (vault: G3MemoryVault) => [...vault.files].map(([path, bytes]) => [path, [...bytes]]);
const locator = { kind: "epub-text", href: "chapter.xhtml", range: { unit: "utf16", start: 0, end: 4 },
  quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "Test", prefix: "", suffix: "" } };
const publication: PublicationService = {
  open: vi.fn(async () => { throw Error("live open forbidden"); }), inspect: vi.fn(async () => { throw Error("live inspect forbidden"); }),
  resolveSourceLocators: async (request, context) => okResult(context.operationId, request.locators.map(input => {
    const parsed = validateEpubTextLocator(input); if (!parsed.ok) throw Error("invalid fixture locator");
    const item = parsed.value;
    return { status: "exact" as const, payload: { href: item.payload.href, start: item.payload.range.start, end: item.payload.range.end, sectionIndex: 0 } };
  })),
};
async function fixture(profile: BackupProfile = "full") {
  const vault = new G3MemoryVault(), files = new Map<string, Uint8Array>();
  const source = encoder.encode("Test original EPUB fixture bytes; fake byte provider explicit"), sourceSha = await hash(source);
  files.set("notes/original.md", encoder.encode(`---\r\nkind: ob-ebook-markdown-book-note\r\nschemaVersion: 1\r\nbookId: ${bookId}\r\n---\r\n\r\n# 自由区\r\n[[link]] é é\r\n[back](obsidian://ob-ebook?workspaceId=${workspaceId}&bookId=${bookId})\r\n`));
  if (profile !== "knowledge") {
    files.set("workspace/workspace.json", raw({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId, createdAt: timestamp }));
    files.set(`workspace/books/${bookId}.json`, raw({ kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 7,
      metadata: { title: "Original", authors: ["作者"], format: "epub" }, source: { path: "library/original.epub", sha256: sourceSha, byteSize: source.length },
      note: { path: "notes/original.md", format: "reading-notes-v3" }, annotations: [{ annotationId: "original-annotation", type: "highlight", color: "yellow", locator,
        sectionPath: ["Chapter"], excerpt: "Test", projectionState: "pending", createdAt: timestamp, updatedAt: timestamp }],
      bookmarks: [{ bookmarkId: "original-bookmark", locator: { ...locator, range: { ...locator.range, end: 0 }, quote: { ...locator.quote, exact: "" } }, createdAt: timestamp }], createdAt: timestamp, updatedAt: timestamp }));
    files.set(`workspace/states/${bookId}.json`, raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 8, resume: { locator, updatedAt: timestamp } }));
  }
  if (profile === "full") files.set("library/original.epub", source);
  if (profile !== "knowledge") {
    const valid = validateBookDocumentV3(JSON.parse(decoder.decode(files.get(`workspace/books/${bookId}.json`))));
    expect(valid.ok, JSON.stringify(valid.issues)).toBe(true);
  }
  const manifest: BackupManifest = { format: "ob-ebook-backup", formatVersion: 1, backupId, createdAt: timestamp, workspaceId,
    profile, sourceIncluded: profile === "full", dataModel: "ob-ebook-v3", files: [] };
  vault.dirs.add(backup);
  for (const [path, bytes] of files) {
    const parts = path.split("/");
    for (let end = 1; end < parts.length; end++) vault.dirs.add(`${backup}/${parts.slice(0, end).join("/")}`);
    vault.files.set(`${backup}/${path}`, bytes.slice());
    const kind: BackupInventoryFile["kind"] = path.startsWith("notes/") ? "note" : path.startsWith("library/") ? "source"
      : path === "workspace/workspace.json" ? "marker" : path.startsWith("workspace/books/") ? "workspace" : "state";
    manifest.files.push({ path, kind, bytes: bytes.length, sha256: await hash(bytes) });
  }
  const manifestBytes = raw(manifest), manifestSha256 = await hash(manifestBytes);
  vault.files.set(`${backup}/backup-manifest.json`, manifestBytes);
  if (profile !== "knowledge") value(await stageRestoreNew({ vault, publicationService: publication, newRestoreId: () => stageId }, { root: backup, manifestSha256 }, ctx()));
  const request = { root: stage, manifestSha256 }, deps = { vault, publicationService: publication, newActivationId: () => activationId };
  vault.calls.length = 0;
  return { vault, files, manifest, request, deps, run: (context = ctx()) => activateStagedRestoreNew(deps, request, context) };
}
function restart(source: G3MemoryVault) {
  const fresh = new G3MemoryVault();
  for (const path of source.dirs) fresh.dirs.add(path);
  for (const [path, bytes] of source.files) fresh.files.set(path, bytes.slice());
  return fresh;
}

describe("host expected restore identity is a restriction, not authority", () => {
  const rejected = ["other-workspace", "", "../invalid", null, 42] as const;
  const unchanged = (vault: G3MemoryVault) => ({ files: snapshot(vault), dirs: [...vault.dirs] });
  const assertNoMutation = (vault: G3MemoryVault, before: ReturnType<typeof unchanged>) => {
    expect(mutations(vault)).toHaveLength(0);
    expect(vault.calls.filter(call => call.method === "empty-rmdir")).toHaveLength(0);
    expect(unchanged(vault)).toEqual(before);
  };
  async function interrupted(receipt: boolean) {
    const f = await fixture(); let stopped = false;
    f.vault.hook = (call, phase) => {
      if (receipt ? call.method === "create" && call.path === `${evidence}/settled.json` && phase === "before"
        : !stopped && call.method === "rename" && call.path === `${candidate}/library` && phase === "after") {
        stopped = true; return createDomainError("failed");
      }
    };
    expect(await f.run()).toMatchObject({ ok: false, error: { code: "partial" } });
    const vault = restart(f.vault);
    return { ...f, vault, deps: { ...f.deps, vault }, selected: { root: evidence, manifestSha256: f.request.manifestSha256 } };
  }

  it.each(rejected)("stage and activation reject expected %s with zero mutation", async expected => {
    const f = await fixture(), before = unchanged(f.vault), expectedWorkspaceId = expected as string;
    const code = expected === "other-workspace" ? "conflict" : "security-rejected";
    expect(await stageRestoreNew(f.deps, { root: backup, manifestSha256: f.request.manifestSha256, expectedWorkspaceId }, ctx()))
      .toMatchObject({ ok: false, error: { code } });
    expect(await activateStagedRestoreNew(f.deps, { ...f.request, expectedWorkspaceId }, ctx()))
      .toMatchObject({ ok: false, error: { code } });
    assertNoMutation(f.vault, before);
  });

  it.each(["full", "workspace"] as const)("matching %s stage and activation preserve original identity", async profile => {
    const f = await fixture(profile), nextStageId = "123e4567-e89b-12d3-a456-426614174093";
    const staged = value(await stageRestoreNew({ ...f.deps, newRestoreId: () => nextStageId },
      { root: backup, manifestSha256: f.request.manifestSha256, expectedWorkspaceId: workspaceId }, ctx()));
    const activated = value(await activateStagedRestoreNew(f.deps,
      { root: staged.root, manifestSha256: staged.manifestSha256, expectedWorkspaceId: workspaceId }, ctx()));
    expect(activated).toMatchObject({ workspaceId, identityPolicy: "preserve", activated: true });
    expect(activated).not.toHaveProperty("expectedWorkspaceId");
    const intent = JSON.parse(decoder.decode(f.vault.files.get(`${evidence}/activation.json`)));
    expect(intent.workspaceId).toBe(workspaceId); expect(intent).not.toHaveProperty("expectedWorkspaceId");
  });

  it("captures only owned enumerable identity data without invoking getters", () => {
    const getter = vi.fn(() => workspaceId), good = { root: stage, manifestSha256: "a".repeat(64), expectedWorkspaceId: workspaceId };
    const captured = captureRestoreActivationRequest(good);
    good.expectedWorkspaceId = "other-workspace";
    expect(captured?.expectedWorkspaceId).toBe(workspaceId);
    expect(captureRestoreActivationRequest(Object.defineProperty({ ...good }, "expectedWorkspaceId", { enumerable: true, get: getter }))).toBeUndefined();
    expect(captureRestoreActivationRequest(Object.defineProperty({ ...good }, "expectedWorkspaceId", { enumerable: false, value: workspaceId }))).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
  });

  it.each(rejected)("settlement rejects expected %s without receipt, replay or cleanup", async expected => {
    const f = await interrupted(true), before = unchanged(f.vault);
    expect(await settleRestoreActivation(f.deps, { ...f.selected, expectedWorkspaceId: expected as string }, ctx()))
      .toMatchObject({ ok: false, error: { code: expected === "other-workspace" ? "conflict" : "security-rejected" } });
    assertNoMutation(f.vault, before);
    expect(f.vault.files.has(`${evidence}/settled.json`)).toBe(false);
  });

  it("matching settlement only creates the missing receipt; a committed result is never replayed", async () => {
    const f = await interrupted(true), request = { ...f.selected, expectedWorkspaceId: workspaceId };
    expect(await settleRestoreActivation(f.deps, request, ctx())).toMatchObject({ ok: true, value: { workspaceId } });
    expect(mutations(f.vault).map(call => [call.method, call.path])).toEqual([["create", `${evidence}/settled.json`]]);
    f.vault.calls.length = 0; const before = unchanged(f.vault);
    expect(await settleRestoreActivation(f.deps, request, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await settleRestoreActivation(f.deps, { ...request, expectedWorkspaceId: "other-workspace" }, ctx())).toMatchObject({ ok: false });
    assertNoMutation(f.vault, before);
  });

  it.each(rejected)("continuation rejects expected %s before publication and consumes its preview once", async expected => {
    const f = await interrupted(false), before = unchanged(f.vault);
    expect(await previewRestoreActivationContinuation(f.deps, { ...f.selected, expectedWorkspaceId: expected as string }, ctx()))
      .toMatchObject({ ok: false, error: { code: expected === "other-workspace" ? "conflict" : "security-rejected" } });
    assertNoMutation(f.vault, before);
    const preview = value(await previewRestoreActivationContinuation(f.deps, { ...f.selected, expectedWorkspaceId: workspaceId }, ctx()));
    expect(preview).not.toHaveProperty("expectedWorkspaceId");
    // Public DTO edits cannot change the internally retained preview identity.
    preview.workspaceId = "other-workspace";
    f.vault.calls.length = 0;
    expect(await continueRestoreActivation(f.deps, preview.previewId, ctx(), expected as string))
      .toMatchObject({ ok: false, error: { code: expected === "other-workspace" ? "conflict" : "security-rejected" } });
    assertNoMutation(f.vault, before);
    expect(await continueRestoreActivation(f.deps, preview.previewId, ctx(), workspaceId)).toMatchObject({ ok: false, error: { code: "conflict" } });
    assertNoMutation(f.vault, before);
  });

  it.each(["activation", "settlement", "continuation"] as const)("G3 %s forwards host identity restrictions before publication, receipt or cleanup", async entry => {
    const f = entry === "activation" ? await fixture() : await interrupted(entry === "settlement");
    const service = createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(f.vault), vaultAdapter: f.vault, publicationService: publication });
    const request = entry === "activation" ? f.request : { root: evidence, manifestSha256: f.request.manifestSha256 };
    const before = unchanged(f.vault);
    for (const expectedWorkspaceId of ["other-workspace", "../invalid"]) {
      const preview = entry === "continuation" ? value(await service.previewRestoreActivationContinuation!(request, ctx())) : undefined;
      const result = entry === "activation" ? await service.activateStagedRestoreNew!({ ...request, expectedWorkspaceId }, ctx())
        : entry === "settlement" ? await service.settleRestoreActivation!({ ...request, expectedWorkspaceId }, ctx())
        : await service.continueRestoreActivation!(preview!.previewId, ctx(), undefined, expectedWorkspaceId);
      expect(result).toMatchObject({ ok: false, error: { code: expectedWorkspaceId === "other-workspace" ? "conflict" : "security-rejected" } });
      assertNoMutation(f.vault, before);
    }
    const preview = entry === "continuation" ? value(await service.previewRestoreActivationContinuation!({ ...request, expectedWorkspaceId: workspaceId }, ctx())) : undefined;
    const result = entry === "activation" ? await service.activateStagedRestoreNew!({ ...request, expectedWorkspaceId: workspaceId }, ctx())
      : entry === "settlement" ? await service.settleRestoreActivation!({ ...request, expectedWorkspaceId: workspaceId }, ctx())
      : await service.continueRestoreActivation!(preview!.previewId, ctx(), undefined, workspaceId);
    expect(result).toMatchObject({ ok: true, value: { activated: true, workspaceId } });
  });

  it.each([false, true])("matching continuation succeeds with an explicit or retained preview restriction: %s", async retainOnly => {
    const f = await interrupted(false);
    const preview = value(await previewRestoreActivationContinuation(f.deps, { ...f.selected, expectedWorkspaceId: workspaceId }, ctx()));
    f.vault.calls.length = 0;
    expect(await continueRestoreActivation(f.deps, preview.previewId, ctx(), retainOnly ? undefined : workspaceId))
      .toMatchObject({ ok: true, value: { activated: true, workspaceId, identityPolicy: "preserve" } });
    expect(roleMoves(f.vault)).toEqual(expectedRoleMoves().slice(1));
    expect(await continueRestoreActivation(f.deps, preview.previewId, ctx(), workspaceId)).toMatchObject({ ok: false });
  });
});

describe("empty-target restore activation", () => {
  it.each(["full", "workspace"] as const)("publishes %s through four data roles then marker-last, preserving source bytes and stable parents", async profile => {
    const f = await fixture(profile), before = snapshot(f.vault), rootIdentity = f.vault.directoryIdentity("ob-ebook");
    const result = value(await f.run());
    expect(result).toMatchObject({ kind: "restore-activated", root: "ob-ebook", stageRoot: stage, evidenceRoot: evidence,
      workspaceId, activated: true, identityPolicy: "preserve", manifest: f.manifest,
      cleanup: { status: "retained", path: evidence }, candidateCleanup: { status: "retained", path: candidate } });
    for (const [path, bytes] of f.files) expect([...f.vault.files.get(`ob-ebook/${path}`)!]).toEqual([...bytes]);
    for (const [path, bytes] of before) expect([...f.vault.files.get(path as string)!]).toEqual(bytes);
    expect(f.vault.files.has("ob-ebook/backup-manifest.json")).toBe(false);
    expect(f.vault.directoryIdentity("ob-ebook")).toBe(rootIdentity);
    expect(f.vault.dirs.has("ob-ebook/library")).toBe(true);
    expect(f.vault.dirs.has(stage)).toBe(true);
    expect(f.vault.dirs.has(candidate)).toBe(true);
    expect([...f.vault.dirs].filter(path => path === candidate || path.startsWith(`${candidate}/`)).sort())
      .toEqual([candidate, `${candidate}/workspace`].sort());
    expect([...f.vault.files.keys()].some(path => path.startsWith(`${candidate}/`))).toBe(false);
    expect(roleMoves(f.vault)).toEqual(expectedRoleMoves());
    expect(f.vault.calls.filter(call => call.method === "rename" && call.next === "ob-ebook")).toEqual([]);
    expect([...f.vault.files.keys()].filter(path => path.startsWith(`${evidence}/`)).sort())
      .toEqual(["activation.json", "backup-manifest.json", "marker.json", "settled.json"].map(name => `${evidence}/${name}`));
    expect(value(await inspectRestoreActivations(restart(f.vault), ctx()))).toMatchObject({ blocked: false, records: [{ status: "settled", workspaceId, stageRoot: stage }] });
    if (profile === "workspace") expect(result.locatorChecks.some(item => item.status === "source-missing")).toBe(true);
  });
  it("keeps the stable root in place while reserving only a verified empty role slot", async () => {
    const f = await fixture(); f.vault.dirs.add("ob-ebook/library"); enableEmptyWorkingCopyRemoval(f.vault);
    const rootIdentity = f.vault.directoryIdentity("ob-ebook"), emptyLibraryIdentity = f.vault.directoryIdentity("ob-ebook/library");
    const result = value(await f.run());
    expect(result).toMatchObject({ activated: true, cleanup: { status: "retained", path: evidence },
      candidateCleanup: { status: "retired", path: candidate } });
    expect(result).not.toHaveProperty("retainedEmptyRoot");
    expect(f.vault.directoryIdentity("ob-ebook")).toBe(rootIdentity);
    expect(f.vault.dirs.has("ob-ebook")).toBe(true);
    expect(f.vault.dirs.has("ob-ebook/library")).toBe(true);
    expect(f.vault.directoryIdentity(retained)).toBeUndefined();
    expect(f.vault.calls.filter(call => call.method === "rename").map(({ path, next }) => [path, next])).toEqual([
      ["ob-ebook/library", retained], ...expectedRoleMoves(),
    ]);
    expect(emptyLibraryIdentity).not.toBe(f.vault.directoryIdentity("ob-ebook/library"));
    expect(mutations(f.vault).some(call => ["write", "delete", "cleanup"].includes(call.method))).toBe(false);
  });
  it.each(["unknown", "marker", "foreign", "nonempty-library", "file"])("refuses occupied %s target before writes", async mode => {
    const f = await fixture(); f.vault.dirs.add("ob-ebook");
    if (mode === "unknown") f.vault.files.set("ob-ebook/user-data", encoder.encode("untouched"));
    if (mode === "marker" || mode === "foreign") {
      f.vault.dirs.add("ob-ebook/workspace");
      f.vault.files.set("ob-ebook/workspace/workspace.json", raw({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId: mode === "foreign" ? "foreign" : workspaceId, createdAt: timestamp }));
    }
    if (mode === "nonempty-library") { f.vault.dirs.add("ob-ebook/library"); f.vault.files.set("ob-ebook/library/existing.epub", encoder.encode("preserve")); }
    if (mode === "file") { f.vault.dirs.delete("ob-ebook"); f.vault.files.set("ob-ebook", encoder.encode("occupied")); }
    const before = snapshot(f.vault);
    expect((await f.run()).ok).toBe(false); expect(mutations(f.vault)).toHaveLength(0); expect(snapshot(f.vault)).toEqual(before);
  });
  it("rejects stale confirmations, malformed descriptor DTOs, scoped/aborted contexts before mutation", async () => {
    const f = await fixture(), getter = vi.fn(() => stage), good = { ...f.request };
    for (const invalid of [null, {}, { ...good, extra: true }, Object.create(good), { ...good, root: backup }, { ...good, root: "ob-ebook" },
      Object.defineProperty({ ...good }, "root", { enumerable: true, get: getter })]) expect(captureRestoreActivationRequest(invalid)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
    const captured = captureRestoreActivationRequest(good)!; good.root = "ob-ebook"; expect(captured.root).toBe(stage);
    expect((await activateStagedRestoreNew(f.deps, { ...f.request, manifestSha256: "0".repeat(64) }, ctx())).ok).toBe(false);
    const controller = new AbortController(); controller.abort();
    for (const context of [ctx(controller.signal), { ...ctx(), bookId }, { ...ctx(), generation: -1 }]) expect((await f.run(context)).ok).toBe(false);
    expect(mutations(f.vault)).toHaveLength(0);
  });
  it("does not require optional exact locator capability to restore valid bytes, and reports unavailable", async () => {
    const f = await fixture();
    const result = value(await activateStagedRestoreNew({ ...f.deps, publicationService: undefined }, f.request, ctx()));
    expect(result.locatorChecks.every(item => item.status === "unavailable")).toBe(true);
  });
  it("never replays over post-restore edits, including after a fresh instance", async () => {
    const f = await fixture(); value(await f.run());
    const edited = encoder.encode("Later user editing, not stale backup text"); f.vault.files.set("ob-ebook/notes/original.md", edited);
    const fresh = restart(f.vault);
    expect(value(await inspectRestoreActivations(fresh, ctx())).blocked).toBe(false);
    expect((await activateStagedRestoreNew({ ...f.deps, vault: fresh }, f.request, ctx())).ok).toBe(false);
    expect([...fresh.files.get("ob-ebook/notes/original.md")!]).toEqual([...edited]); expect(mutations(fresh)).toHaveLength(0);
  });
});

describe.each(["activation", "restart"] as const)("settled v3 reserved-role cleanup: %s", entry => {
  it.each(["clean", "foreign", "error", "throw", "late-error", "observe-error", "late-abort", "unsupported", "already-absent"] as const)("handles %s without replaying or retiring provenance", async mode => {
    const f = await fixture(); f.vault.dirs.add("ob-ebook/library"); enableEmptyWorkingCopyRemoval(f.vault);
    let vault = f.vault;
    if (entry === "restart") {
      vault.hook = (call, phase) => call.method === "create" && call.path === `${evidence}/settled.json` && phase === "before" ? createDomainError("failed") : undefined;
      expect(await f.run()).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(vault.calls.filter(call => call.method === "empty-rmdir")).toHaveLength(0);
      expect(vault.dirs.has(retained)).toBe(true);
      vault = restart(vault);
    }
    if (mode !== "unsupported") enableEmptyWorkingCopyRemoval(vault);
    else delete (vault as G3MemoryVault & { removeEmptyTemporaryDirectory?: unknown }).removeEmptyTemporaryDirectory;
    const original = snapshot(vault), controller = new AbortController(), context = ctx(controller.signal);
    let receiptRead = false;
    const confirmedAtCleanup: boolean[] = [];
    vault.hook = (call, phase) => {
      if (call.method === "create" && call.path === `${evidence}/settled.json` && phase === "after") {
        if (mode === "late-abort") controller.abort();
        if (mode === "already-absent") vault.dirs.delete(retained);
        if (mode === "foreign") vault.files.set(`${retained}/arrived.md`, encoder.encode("keep sync arrival"));
      }
      if (call.method === "read" && call.path === `${evidence}/settled.json` && phase === "after") receiptRead = true;
      if (call.method === "empty-rmdir" && phase === "before") {
        confirmedAtCleanup.push(receiptRead);
        if (call.path === retained && mode === "error") return createDomainError("failed");
        if (call.path === retained && mode === "throw") throw Error("empty-only response unavailable");
      }
      if (call.method === "empty-rmdir" && call.path === retained && phase === "after" && mode === "late-error") return createDomainError("failed");
      if (receiptRead && mode === "observe-error" && call.method === "exists" && call.path === retained && phase === "before") return createDomainError("failed");
    };
    const result = value(await (entry === "activation" ? f.run(context)
      : settleRestoreActivation({ ...f.deps, vault }, { root: evidence, manifestSha256: f.request.manifestSha256 }, context)));
    expect(result).toMatchObject({ activated: true, stageRoot: stage, evidenceRoot: evidence,
      cleanup: { status: "retained", path: evidence } });
    expect(result).not.toHaveProperty("retainedEmptyRoot");
    const candidateRetained = ["foreign", "error", "throw", "late-error", "observe-error", "late-abort", "unsupported"].includes(mode);
    expect(result.candidateCleanup).toMatchObject({ status: candidateRetained ? "retained" : "retired", path: candidate });
    expect(vault.dirs.has(retained)).toBe(["foreign", "error", "throw", "observe-error", "late-abort", "unsupported"].includes(mode));
    if (mode === "late-abort") {
      expect(result.candidateCleanup?.reason).toBe("cancelled");
      expect(result.cleanup?.reason).toBe("cancelled");
    }
    const cleanupCalls = vault.calls.filter(call => call.method === "empty-rmdir");
    const fullSweep = [`${candidate}/reserved-empty/workspace`, retained, `${candidate}/workspace`, `${candidate}/reserved-empty`, candidate];
    const expectedSweep = mode === "unsupported" || mode === "foreign" || mode === "observe-error" || mode === "late-abort" ? []
      : mode === "error" || mode === "throw" || mode === "late-error" ? fullSweep.slice(0, 2)
        : mode === "already-absent" ? fullSweep.filter(path => path !== retained) : fullSweep;
    expect(cleanupCalls.map(call => call.path)).toEqual(expectedSweep);
    expect(confirmedAtCleanup).toEqual(cleanupCalls.map(() => true));
    for (const call of cleanupCalls) {
      expect(call.context).toMatchObject({ operationId: context.operationId, generation: context.generation });
      expect(call.context.signal.aborted).toBe(false);
    }
    if (mode === "foreign") expect(decoder.decode(vault.files.get(`${retained}/arrived.md`))).toBe("keep sync arrival");
    for (const [path, bytes] of original) expect([...vault.files.get(path as string)!]).toEqual(bytes);
    for (const [path, bytes] of f.files) expect([...vault.files.get(`ob-ebook/${path}`)!]).toEqual([...bytes]);
    expect(value(await vault.list(evidence, ctx())).map(member => member.path).sort())
      .toEqual(["activation.json", "backup-manifest.json", "marker.json", "settled.json"].map(name => `${evidence}/${name}`));
    const candidateDirs = [...vault.dirs].filter(path => path === candidate || path.startsWith(`${candidate}/`)).sort();
    const expectedCandidateDirs = candidateRetained
      ? mode === "late-error" ? [candidate, `${candidate}/workspace`, `${candidate}/reserved-empty`].sort()
        : mode === "error" || mode === "throw" ? [candidate, `${candidate}/workspace`, `${candidate}/reserved-empty`, retained].sort()
          : [candidate, `${candidate}/workspace`, `${candidate}/reserved-empty`, `${candidate}/reserved-empty/workspace`, retained].sort()
      : [];
    expect(candidateDirs).toEqual(expectedCandidateDirs);
    expect([...vault.files.keys()].filter(path => path.startsWith(`${candidate}/`)))
      .toEqual(mode === "foreign" ? [`${retained}/arrived.md`] : []);
    expect(vault.dirs.has(stage)).toBe(true);
    expect(mutations(vault).some(call => ["write", "delete", "cleanup"].includes(call.method))).toBe(false);
    if (entry === "restart") expect(mutations(vault).map(call => [call.method, call.path])).toEqual([["create", `${evidence}/settled.json`]]);
    expect(value(await inspectRestoreActivations(restart(vault), ctx())).blocked).toBe(false);
  });
  it.each(["create", "read"] as const)("never retires an empty root when receipt %s is unconfirmed", async method => {
    const f = await fixture(); f.vault.dirs.add("ob-ebook/library"); enableEmptyWorkingCopyRemoval(f.vault);
    f.vault.hook = (call, phase) => call.method === "create" && call.path === `${evidence}/settled.json` && phase === "before" ? createDomainError("failed") : undefined;
    let vault = f.vault;
    if (entry === "restart") {
      expect((await f.run()).ok).toBe(false);
      vault = restart(vault); enableEmptyWorkingCopyRemoval(vault);
    }
    vault.hook = (call, phase) => call.method === method && call.path === `${evidence}/settled.json` && phase === "before" ? createDomainError("failed") : undefined;
    const result = await (entry === "activation" ? f.run() : settleRestoreActivation({ ...f.deps, vault }, { root: evidence, manifestSha256: f.request.manifestSha256 }, ctx()));
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.calls.filter(call => call.method === "empty-rmdir")).toHaveLength(0);
    expect(vault.dirs.has(retained)).toBe(true);
    expect(vault.dirs.has(stage)).toBe(true);
  });
});

describe("restore dispatch ambiguity and durable startup gate", () => {
  it.each(["abort", "error", "throw"])("settles the marker-last role dispatch after %s without replay", async mode => {
    const f = await fixture(), controller = new AbortController(), markerSource = `${candidate}/workspace/workspace.json`;
    f.vault.hook = (call, phase) => {
      if (call.method !== "rename" || call.path !== markerSource || phase !== "after") return;
      if (mode === "abort") controller.abort(); else if (mode === "throw") throw Error("host lost response after commit"); else return createDomainError("failed");
    };
    expect(await f.run(ctx(controller.signal))).toMatchObject({ ok: true, value: { activated: true } });
    expect(roleMoves(f.vault)).toEqual(expectedRoleMoves());
    expect(f.vault.calls.filter(call => call.method === "rename" && call.path === markerSource)).toHaveLength(1);
    expect(value(await inspectRestoreActivations(restart(f.vault), ctx())).blocked).toBe(false);
  });
  it.each(["error", "throw", "abort"])("settles completion receipt ambiguity after %s", async mode => {
    const f = await fixture(), controller = new AbortController();
    f.vault.hook = (call, phase) => {
      if (call.method !== "create" || call.path !== `${evidence}/settled.json` || phase !== "after") return;
      if (mode === "abort") controller.abort(); else if (mode === "throw") throw Error("receipt response lost"); else return createDomainError("failed");
    };
    expect(await f.run(ctx(controller.signal))).toMatchObject({ ok: true });
    expect(f.vault.calls.filter(call => call.method === "create" && call.path === `${evidence}/settled.json`)).toHaveLength(1);
  });
  it("does not adopt or call success when a host rename leaves a valid marker over an incomplete role set", async () => {
    const f = await fixture(), markerSource = `${candidate}/workspace/workspace.json`;
    f.vault.hook = (call, phase) => {
      if (call.method === "rename" && call.path === markerSource && phase === "after") {
        f.vault.files.delete(`ob-ebook/workspace/books/${bookId}.json`); throw Error("partial host move");
      }
    };
    expect(await f.run()).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.vault.files.has("ob-ebook/workspace/workspace.json")).toBe(true);
    expect(roleMoves(f.vault)).toEqual(expectedRoleMoves());
    const fresh = restart(f.vault), before = snapshot(fresh);
    expect(value(await inspectRestoreActivations(fresh, ctx()))).toMatchObject({ blocked: true, records: [{ status: "pending" }] });
    expect((await activateStagedRestoreNew({ ...f.deps, vault: fresh }, f.request, ctx())).ok).toBe(false);
    expect(snapshot(fresh)).toEqual(before); expect(mutations(fresh)).toHaveLength(0);
  });
  it("a crash/readback failure after complete commit remains pending on restart instead of claiming success", async () => {
    const f = await fixture(); let committed = false;
    f.vault.hook = (call, phase) => {
      if (call.method === "rename" && call.path === `${candidate}/workspace/workspace.json` && phase === "after") committed = true;
      if (committed && call.method === "read" && call.path.startsWith("ob-ebook/") && phase === "before") return createDomainError("failed");
    };
    expect(await f.run()).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(roleMoves(f.vault)).toEqual(expectedRoleMoves());
    expect(f.vault.files.has("ob-ebook/workspace/workspace.json")).toBe(true);
    expect(f.vault.files.has(`${evidence}/settled.json`)).toBe(false);
    expect(value(await inspectRestoreActivations(restart(f.vault), ctx())).blocked).toBe(true);
  });
  it("retains cancellation before commit without creating an incomplete canonical tree", async () => {
    const f = await fixture(), controller = new AbortController();
    f.vault.hook = (call, phase) => { if (call.method === "create" && call.path === `${evidence}/activation.json` && phase === "after") controller.abort(); };
    expect(await f.run(ctx(controller.signal))).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.vault.dirs.has("ob-ebook")).toBe(true);
    expect(f.vault.dirs.has("ob-ebook/workspace")).toBe(true);
    expect(f.vault.dirs.has("ob-ebook/workspace/artifacts")).toBe(true);
    expect(f.vault.dirs.has(candidate)).toBe(true);
    expect(roleMoves(f.vault)).toEqual([]);
    expect(value(await inspectRestoreActivations(restart(f.vault), ctx())).blocked).toBe(true);
  });
  it("never deletes a sync arrival in the reserved role slot", async () => {
    const f = await fixture(); f.vault.dirs.add("ob-ebook/library");
    f.vault.hook = (call, phase) => {
      if (call.method === "rename" && call.path === "ob-ebook/library" && call.next === retained && phase === "after")
        f.vault.files.set(`${retained}/arrived.md`, encoder.encode("user sync arrival"));
    };
    expect(await f.run()).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(decoder.decode(f.vault.files.get(`${retained}/arrived.md`))).toBe("user sync arrival");
    expect(f.vault.dirs.has("ob-ebook")).toBe(true);
    expect(roleMoves(f.vault)).toEqual([]);
    expect(mutations(f.vault).some(call => ["delete", "cleanup", "write"].includes(call.method))).toBe(false);
  });
  it("treats an empty process scaffold as having no recovery authority without deleting it", async () => {
    const f = await fixture(); f.vault.dirs.add(evidence);
    expect(value(await inspectRestoreActivations(f.vault, ctx()))).toEqual({ kind: "restore-activation-inspection", blocked: false, records: [] });
    expect(f.vault.dirs.has(evidence)).toBe(true);
    expect(mutations(f.vault)).toHaveLength(0);
  });
  it.each(["unknown", "receipt-only", "fake-receipt"])("blocks %s evidence without touching it", async mode => {
    const f = await fixture();
    if (mode === "fake-receipt") { value(await f.run()); f.vault.files.set(`${evidence}/settled.json`, raw({ kind: "restore-activation-settled", version: 1, intentSha256: "0".repeat(64) })); }
    else { f.vault.dirs.add(evidence); f.vault.files.set(`${evidence}/${mode === "unknown" ? "unknown" : "settled.json"}`, raw({ kind: "restore-activation-settled" })); }
    f.vault.calls.length = 0; const before = snapshot(f.vault);
    expect(value(await inspectRestoreActivations(f.vault, ctx())).blocked).toBe(true);
    expect((await f.run()).ok).toBe(false); expect(mutations(f.vault)).toHaveLength(0); expect(snapshot(f.vault)).toEqual(before);
  });
  it("rejects a candidate changing after verification, and target arrival at native commit never overwrites", async () => {
    const f = await fixture();
    f.vault.hook = (call, phase) => {
      if (call.method === "rename" && call.path === `${candidate}/library` && phase === "before") {
        f.vault.files.set("ob-ebook/foreign.md", encoder.encode("foreign user data"));
      }
    };
    expect(await f.run()).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(decoder.decode(f.vault.files.get("ob-ebook/foreign.md"))).toBe("foreign user data");
    expect(roleMoves(f.vault)).toEqual([[`${candidate}/library`, "ob-ebook/library"]]);
    expect(f.vault.files.has("ob-ebook/workspace/workspace.json")).toBe(false);
    expect(f.vault.dirs.has(candidate)).toBe(true);
  });
  it("allows a new explicit activation after formal roles are absent without moving stable parents or replaying history", async () => {
    const f = await fixture(); value(await f.run());
    const rootIdentity = f.vault.directoryIdentity("ob-ebook"), workspaceIdentity = f.vault.directoryIdentity("ob-ebook/workspace");
    for (const role of restoreRoles) {
      const path = `ob-ebook/${role}`;
      f.vault.files.delete(path);
      for (const file of [...f.vault.files.keys()]) if (file.startsWith(`${path}/`)) f.vault.files.delete(file);
      for (const directory of [...f.vault.dirs]) if (directory === path || directory.startsWith(`${path}/`)) f.vault.dirs.delete(directory);
    }
    const nextId = "123e4567-e89b-12d3-a456-426614174093", nextCandidate = `ob-ebook/workspace/artifacts/ob-ebook-staging-${nextId}`;
    f.vault.calls.length = 0;
    expect((await activateStagedRestoreNew({ ...f.deps, newActivationId: () => nextId }, f.request, ctx())).ok).toBe(true);
    expect(roleMoves(f.vault, nextCandidate)).toEqual(expectedRoleMoves(nextCandidate));
    expect(f.vault.calls.filter(call => call.method === "rename" && call.next === "ob-ebook")).toEqual([]);
    expect(f.vault.directoryIdentity("ob-ebook")).toBe(rootIdentity);
    expect(f.vault.directoryIdentity("ob-ebook/workspace")).toBe(workspaceIdentity);
    expect(f.vault.dirs.has(stage)).toBe(true);
    for (const [path, bytes] of f.files) expect([...f.vault.files.get(`ob-ebook/${path}`)!]).toEqual([...bytes]);
  });
  it("explicitly settles an unchanged committed target after restart by only creating a receipt", async () => {
    const f = await fixture();
    f.vault.hook = (call, phase) => { if (call.method === "create" && call.path === `${evidence}/settled.json` && phase === "before") return createDomainError("failed"); };
    expect(await f.run()).toMatchObject({ ok: false, error: { code: "partial" } });
    const fresh = restart(f.vault), before = snapshot(fresh);
    // Recorded from the pre-replacement implementation. A new implementation must settle
    // pending activation evidence written before the upgrade, not just its own new intents.
    const intent = JSON.parse(decoder.decode(fresh.files.get(`${evidence}/activation.json`)));
    expect(intent.inventoryDigest).toMatchInlineSnapshot(`"57a47b06d79e9edcb5adc1796bed833818b25216601dc7a526e422bfd8f6932f"`);
    expect(value(await inspectRestoreActivations(fresh, ctx())).blocked).toBe(true);
    expect(await settleRestoreActivation({ ...f.deps, vault: fresh }, { root: evidence, manifestSha256: f.request.manifestSha256 }, ctx()))
      .toMatchObject({ ok: true, value: { activated: true, workspaceId, evidenceRoot: evidence,
        cleanup: { status: "retained", path: evidence }, candidateCleanup: { status: "retained", path: candidate } } });
    expect(mutations(fresh)).toMatchObject([{ method: "create", path: `${evidence}/settled.json` }]);
    for (const [path, bytes] of before) expect([...fresh.files.get(path as string)!]).toEqual(bytes);
    expect(value(await inspectRestoreActivations(restart(fresh), ctx())).blocked).toBe(false);
  });
  it.each(["edited", "incomplete", "candidate-member"])("explicit settlement refuses %s state and never repairs", async mode => {
    const f = await fixture();
    f.vault.hook = (call, phase) => { if (call.method === "create" && call.path === `${evidence}/settled.json` && phase === "before") return createDomainError("failed"); };
    expect((await f.run()).ok).toBe(false);
    const fresh = restart(f.vault);
    if (mode === "edited") fresh.files.set("ob-ebook/notes/original.md", encoder.encode("later edits"));
    if (mode === "incomplete") fresh.files.delete(`ob-ebook/workspace/books/${bookId}.json`);
    if (mode === "candidate-member") fresh.files.set(`${candidate}/foreign.md`, encoder.encode("unknown candidate member"));
    const before = snapshot(fresh);
    expect((await settleRestoreActivation({ ...f.deps, vault: fresh }, { root: evidence, manifestSha256: f.request.manifestSha256 }, ctx())).ok).toBe(false);
    expect(mutations(fresh)).toHaveLength(0); expect(snapshot(fresh)).toEqual(before);
  });
  it("settlement receipt dispatch survives late abort and is never rewritten on repeat", async () => {
    const f = await fixture();
    f.vault.hook = (call, phase) => { if (call.method === "create" && call.path === `${evidence}/settled.json` && phase === "before") return createDomainError("failed"); };
    expect((await f.run()).ok).toBe(false);
    const fresh = restart(f.vault), controller = new AbortController();
    fresh.hook = (call, phase) => { if (call.method === "create" && call.path === `${evidence}/settled.json` && phase === "after") controller.abort(); };
    const request = { root: evidence, manifestSha256: f.request.manifestSha256 };
    expect((await settleRestoreActivation({ ...f.deps, vault: fresh }, request, ctx(controller.signal))).ok).toBe(true);
    fresh.calls.length = 0;
    expect((await settleRestoreActivation({ ...f.deps, vault: fresh }, request, ctx())).ok).toBe(false);
    expect(mutations(fresh)).toHaveLength(0);
  });
  it("native adapter lists only exact evidence roots and rejects evidence mutation/moves", async () => {
    const folder = (path: string) => ({ path, children: [] });
    const host = { getRoot: vi.fn(() => ({ children: [folder(evidence), folder(`${evidence}/child`), folder(stage), folder("unrelated"),
      { path: evidence.replace("174092", "174093"), stat: {}, extension: "" }] })),
      getAbstractFileByPath: vi.fn(() => null), modifyBinary: vi.fn(), rename: vi.fn(), trash: vi.fn() };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    expect(value(await adapter.listRestoreActivationRoots(ctx()))).toEqual([{ path: evidence, kind: "folder" }, { path: evidence.replace("174092", "174093"), kind: "file" }]);
    expect(await adapter.write(`${evidence}/activation.json`, raw({}), ctx())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await adapter.rename(evidence, "ob-ebook", ctx())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect((await adapter.removeEmptyTemporaryDirectory(evidence, ctx())).ok).toBe(false);
    expect((await adapter.delete(evidence, ctx())).ok).toBe(false);
    expect(host.getAbstractFileByPath).toHaveBeenCalledTimes(1);
    expect(host.getAbstractFileByPath).toHaveBeenCalledWith(V3_ARTIFACTS);
    for (const method of [host.modifyBinary, host.rename, host.trash]) expect(method).not.toHaveBeenCalled();
  });
  it("startup evidence discovery rejects getters and duplicate portable names without adopting contents", async () => {
    const f = await fixture(), getter = vi.fn(() => evidence);
    vi.spyOn(f.vault, "listRestoreActivationRoots").mockResolvedValue(okResult(ctx().operationId,
      [Object.defineProperty({ kind: "folder" }, "path", { enumerable: true, get: getter })] as never));
    expect((await inspectRestoreActivations(f.vault, ctx())).ok).toBe(false); expect(getter).not.toHaveBeenCalled();
    vi.mocked(f.vault.listRestoreActivationRoots).mockResolvedValue(okResult(ctx().operationId, [{ path: evidence, kind: "folder" }, { path: evidence.toUpperCase(), kind: "folder" }]));
    expect((await inspectRestoreActivations(f.vault, ctx())).ok).toBe(false); expect(mutations(f.vault)).toHaveLength(0);
  });
  it("keeps evidence path authority narrow", () => {
    for (const path of [evidence, `${evidence}/activation.json`, `${evidence}/settled.json`]) expect(validateV3PhysicalPath(path)).toBeNull();
    for (const path of [`${evidence}/notes`, `${evidence}/workspace/workspace.json`, `${evidence}/settled.json/child`, `${evidence}/../escape`]) expect(validateV3PhysicalPath(path)?.code).toBe("security-rejected");
  });
});
