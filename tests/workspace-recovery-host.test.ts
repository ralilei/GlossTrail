import { setModalTitle } from "../src/modal-title";
import { sameMarkerBytes, sameStagingEntries, folderIndexGap } from "../src/data/workspace-index-comparison";
import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { captureV3ConfigurationHost, v3ConfigurationHostMethods } from "./helpers/v3-configuration-host";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
import { englishCount, getUiLocale } from "../src/i18n";
import { isWorkspaceRecoveryCheckpoint, workspaceRecoveryCheckpoint, workspaceRecoveryFailureDetail } from "../src/data/reader-data-contracts";
import { inspectRestoreActivations } from "../src/data/backup-restore";
import { createDomainError, isSafeRelativePath, isStableId } from "../src/data/contracts";
import { sameWorkspaceBinding, workspaceBindingPayload, workspaceBindingSnapshot, workspaceSetupSnapshot } from "../src/workspace-binding";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { NEW_LIBRARY_ROOT, normalizeWorkspaceRoot, pathsOverlap } from "../src/data/workspace-location";
import { isWorkspaceDirectorySidecar } from "../src/data/desktop-workspace-inspection";
import { V3_DIRECTORIES, createWorkspacePaths, artifactRootForPath, isV3ManagedPath } from "../src/data/v3-paths";
import { LEGACY_STATS_EXCHANGE } from "../src/data/workspace-artifacts";

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function declaration(name: string): string {
  const node = file.statements.find((item): item is ts.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (node) return node.getText(file);
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const value = statement.declarationList.declarations.find(item => item.name.getText(file) === name);
    if (value) return `const ${value.getText(file)};`;
  }
  throw new Error(`Missing production declaration ${name}`);
}
function method(name: string): string {
  let found: ts.MethodDeclaration | undefined;
  function visit(node: ts.Node): void {
    if (found) return;
    if (ts.isMethodDeclaration(node) && node.name.getText(file) === name) found = node;
    else ts.forEachChild(node, visit);
  }
  visit(file);
  if (!found) throw new Error(`Missing production method ${name}`);
  return found.getText(file).replace(name, "function");
}
function classMethod(className: string, name: string): string {
  let found = "";
  function visit(node: ts.Node): void {
    if (found) return;
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === className
      && node.initializer && ts.isClassExpression(node.initializer)) {
      found = node.initializer.members.find(item => ts.isMethodDeclaration(item) && item.name.getText(file) === name)?.getText(file) || "";
    } else ts.forEachChild(node, visit);
  }
  visit(file);
  if (!found) throw new Error(`Missing production method ${className}.${name}`);
  return found.replace(name, "function");
}
function recoveryElement(tag = "div"): any {
  const node: any = document.createElement(tag);
  node.createEl = (childTag: string, options: any = {}) => {
    const child = recoveryElement(childTag);
    if (options.cls) child.className = options.cls;
    if (options.text !== undefined) child.textContent = String(options.text);
    for (const [key, value] of Object.entries(options.attr || {})) child.setAttribute(key, String(value));
    node.appendChild(child);
    return child;
  };
  node.createDiv = (cls = "") => node.createEl("div", { cls });
  node.createSpan = (options: any = {}) => node.createEl("span", options);
  node.setText = (text: unknown) => { node.textContent = String(text); return node; };
  node.empty = () => { node.replaceChildren(); return node; };
  return node;
}
const names = ["captureV3ConfigurationHost", "configurationBlocksData", "initializationUiAvailable", "readablePluginConfiguration", "configuredV3DataEnabled", "v3DiagnosticDataProperty", "v3WorkspaceDiagnosticPath", "sanitizeV3WorkspaceFailureSnapshot", "snapshotV3WorkspaceFailure",
  "serializeV3WorkspaceDiagnosticsForCopy", "v3WorkspaceRecoveryState", "v3WorkspaceRecoverySame", "v3WorkspaceRecoveryHasDrafts", "v3WorkspaceRecoveryIsCurrent"];
const host = new Function("workspaceRecoveryFailureDetail", "workspaceRecoveryCheckpoint", "isSafeRelativePath", `${["V3_DEFAULT_SETTINGS", ...names].map(declaration).join("\n")}\nreturn {${names.join(",")}};`)(
  workspaceRecoveryFailureDetail, workspaceRecoveryCheckpoint, isSafeRelativePath,
) as Record<string, (...args: any[]) => any>;

function copied(snapshot: unknown, extra: Record<string, unknown> = {}) {
  const io = vi.fn(() => { throw new Error("diagnostics must not access Vault"); });
  const plugin = { _v3WorkspaceFailure: { diagnostics: snapshot }, app: { vault: { read: io, adapter: { read: io } } }, ...extra };
  const text = host.serializeV3WorkspaceDiagnosticsForCopy!(plugin) as string;
  expect(io).not.toHaveBeenCalled();
  return { text, value: JSON.parse(text) };
}

describe("G4 workspace recovery bounded host diagnostics", () => {
  it("copies workspace failure without a Reader or Vault access and excludes arbitrary contents", () => {
    const result = copied({ phase: "workspace", code: "security-rejected", issues: [
      { path: "ob-ebook/workspace/states/conflict (1).json", actualKind: "file", rule: "unknown-member",
        message: "MESSAGE_SECRET", noteMarkdown: "NOTE_SECRET", stack: "STACK_SECRET" },
    ], cause: "CAUSE_SECRET", markerBytes: "MARKER_SECRET" });
    expect(result.value.failure).toEqual({ phase: "workspace", code: "security-rejected", issues: [
      { path: "ob-ebook/workspace/states/conflict (1).json", actualKind: "file", rule: "unknown-member" },
    ], truncated: false });
    for (const secret of ["MESSAGE_SECRET", "NOTE_SECRET", "STACK_SECRET", "CAUSE_SECRET", "MARKER_SECRET"]) {
      expect(result.text).not.toContain(secret);
    }
  });

  it.each(["marker", "folder", "extra", "missing", "entry", "staging", "aligned"])(
    "classifies desktop index disagreements before copying diagnostics (%s)", async gap => {
      class Folder {
        constructor(readonly path: string, readonly children: unknown[] = []) {}
      }
      class FileEntry { name = "PRIVATE_SECRET.json"; }
      const check = new Function("sameMarkerBytes", "sameStagingEntries", "folderIndexGap", "createWorkspacePaths", "V3_DIRECTORIES", "TFolder", "TFile", "isWorkspaceDirectorySidecar",
        "createDomainError", "uiText", "readDesktopWorkspaceMarker", `return (${declaration("checkDesktopWorkspaceIndex")});`)(
        sameMarkerBytes, sameStagingEntries, folderIndexGap, createWorkspacePaths, V3_DIRECTORIES, Folder, FileEntry, isWorkspaceDirectorySidecar, createDomainError,
        (text: string) => text, async () => ({ bytes: Uint8Array.of(1), workspaceId: "current" }));
      const ok = (value: unknown) => ({ ok: true, value });
      const root = "ob-ebook", books = root + "/workspace/books", entry = { path: books + "/PRIVATE_SECRET.json", kind: "file" };
      const folders = new Map([root, ...V3_DIRECTORIES.map(name => root + "/" + name)].map(path =>
        [path, new Folder(path, path === books && ["extra", "entry"].includes(gap) ? [new FileEntry()] : [])]));
      if (gap === "folder") folders.delete(books);
      const index = { getAbstractFileByPath: (path: string) => folders.get(path) };
      const empty = () => ok([]);
      const staging = { listImportStageRoots: empty, listAssetImportRoots: empty, listJsonStagingRoots: empty, listRestoreActivationRoots: empty };
      const disk = { ...staging, workspaceRoot: root, list: (path: string) =>
        ok(path === books && ["missing", "entry"].includes(gap) ? [entry] : []) };
      const vault = { ...staging, read: () => ok(Uint8Array.of(gap === "marker" ? 2 : 1)),
        listRestoreActivationRoots: () => ok(gap === "staging" ? [entry] : []) };
      const result = check(index, vault, disk, "current", {});
      if (gap === "aligned") return expect(result).resolves.toBeUndefined();
      const issue = await result.catch((error: unknown) => error);
      expect(issue).toMatchObject({ code: "conflict", retryable: true, cause: { kind: "workspace-index-not-current", indexGap: gap } });
      const copy = copied(host.snapshotV3WorkspaceFailure!(issue, "workspace"));
      expect(copy.value.failure.indexGap).toBe(gap);
      expect(copy.text).not.toContain("PRIVATE_SECRET");
    });

  it("copies only recognized index gaps, never the underlying cause or arbitrary paths", () => {
    for (const indexGap of ["marker", "folder", "extra", "missing", "entry", "staging"]) {
      const snapshot = host.snapshotV3WorkspaceFailure!({ code: "conflict", cause: {
        kind: "workspace-index-not-current", indexGap, path: "PRIVATE_SECRET.json",
      } }, "workspace");
      const result = copied(snapshot);
      expect(result.value.failure.indexGap).toBe(indexGap);
      expect(result.text).not.toContain("PRIVATE_SECRET");
      expect(copied({ ...snapshot, indexGap: "/PRIVATE_SECRET" }).text).not.toContain("PRIVATE_SECRET");
    }
  });

  it("omits misplaced and accessor-backed index diagnostics", () => {
    const getter = vi.fn(() => { throw new Error("PRIVATE_SECRET"); });
    const error = { code: "conflict", cause: { kind: "workspace-index-not-current", indexGap: "extra" } };
    for (const [issue, phase] of [
      [error, "identity"],
      [{ ...error, code: "security-rejected" }, "workspace"],
      [{ ...error, cause: { kind: "unrelated", indexGap: "extra" } }, "workspace"],
      [{ ...error, cause: Object.create(error.cause) }, "workspace"],
      [Object.defineProperty({ ...error }, "cause", { get: getter }), "workspace"],
      [{ ...error, cause: Object.defineProperty({ ...error.cause }, "indexGap", { get: getter }) }, "workspace"],
    ]) {
      const snapshot = host.snapshotV3WorkspaceFailure!(issue, phase);
      expect(copied(snapshot).value.failure.indexGap).toBeUndefined();
    }
    const hostile = Object.defineProperty({ phase: "workspace", code: "conflict" }, "indexGap", { get: getter });
    expect(copied(hostile).value.failure.indexGap).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
  });

  it("never evaluates getters on snapshots, issue fields, array slots, or runtime state", () => {
    const getter = vi.fn(() => { throw new Error("GETTER_SECRET"); });
    const issue = Object.defineProperties({ rule: "unknown-member" }, {
      path: { get: getter }, actualKind: { get: getter },
    });
    const issues = [issue, null];
    Object.defineProperty(issues, "1", { get: getter });
    const snapshot = Object.defineProperties({ phase: "workspace", code: "missing", issues }, {
      inspectionComplete: { get: getter }, cause: { get: getter },
    });
    const runtime = Object.defineProperty({}, "enabled", { get: getter });
    const result = copied(snapshot, { _v3RuntimeState: runtime });
    expect(result.value.failure.issues).toEqual([{ rule: "unknown-member" }]);
    expect(result.value.runtimeEnabled).toBe(false);
    expect(getter).not.toHaveBeenCalled();
    expect(result.text).not.toContain("GETTER_SECRET");
  });

  it("omits absolute and unrelated paths while preserving managed relative evidence", () => {
    const result = copied({ phase: "workspace", code: "security-rejected", issues: [
      { path: "/home/PRIVATE_SECRET/file.json", actualKind: "file", rule: "unknown-member" },
      { path: "other/PRIVATE_SECRET.md", actualKind: "file", rule: "unknown-member" },
      { path: "ob-ebook-staging-preserved-test/workspace/workspace.json", actualKind: "file", rule: "invalid-document" },
    ] });
    expect(result.text).not.toContain("PRIVATE_SECRET");
    expect(result.value.failure.issues[2].path).toBe("ob-ebook-staging-preserved-test/workspace/workspace.json");
  });

  it("retains a captured custom root through copying without admitting sibling/default/unrelated paths", () => {
    const root = "阅读资料/My Reading", snapshot = host.snapshotV3WorkspaceFailure!({ code: "partial", cause: {
      kind: "workspace-issues", issues: [{ phase: "layout", path: "notes/blocked.md", kind: "file", rule: "unknown-member", complete: true }],
    } }, "setup", root);
    const result = copied(snapshot);
    expect(result.value.failure).toMatchObject({ phase: "setup", workspaceRoot: root, issues: [{ path: `${root}/notes/blocked.md` }] });
    const rejected = copied({ phase: "workspace", workspaceRoot: root, issues: [
      { path: `${root}-archive/private.md`, rule: "unknown-member" },
      { path: "ob-ebook/notes/private.md", rule: "unknown-member" },
      { path: "other/private.md", rule: "unknown-member" },
    ] });
    expect(rejected.value.failure.issues).toEqual(Array.from({ length: 3 }, () => ({ rule: "unknown-member" })));
  });

  it("bounds evidence and explicitly reports truncated paths and issue lists", () => {
    const issues = Array.from({ length: 50 }, (_, index) => ({
      path: `ob-ebook/notes/${"x".repeat(600)}-${index}.md`, actualKind: "file", rule: "unknown-member",
    }));
    const result = copied({ phase: "workspace", code: "security-rejected", issues, inspectionComplete: false });
    expect(result.value.failure.issues).toHaveLength(32);
    expect(result.value.failure.truncated).toBe(true);
    expect(result.value.failure.inspectionComplete).toBe(false);
    expect(result.value.failure.issues.every((issue: any) => issue.path.length <= 512 && issue.pathTruncated === true)).toBe(true);
  });

  it("escapes control and direction characters rather than visually hiding a rejected name", () => {
    const result = copied({ phase: "workspace", code: "security-rejected", issues: [
      { path: "ob-ebook/notes/a\n‮b.md", actualKind: "file", rule: "unknown-member" },
    ] });
    expect(result.value.failure.issues[0].path).toBe("ob-ebook/notes/a\\u000a\\u202eb.md");
  });

  it("maps actual CORE relative issue facts into an explicit Vault-relative path", () => {
    const snapshot = host.snapshotV3WorkspaceFailure!({ code: "security-rejected", cause: {
      kind: "workspace-issues", issues: [{ phase: "layout", path: "workspace/states/conflict (1).json", kind: "file",
        rule: "unknown-member", complete: false }],
    } }, "workspace");
    expect(snapshot.issues).toEqual([{ path: "ob-ebook/workspace/states/conflict (1).json", actualKind: "file", rule: "unknown-member" }]);
    expect(snapshot.inspectionComplete).toBe(false);
  });

  it("whitelists rule values instead of exporting arbitrary private tokens", () => {
    const result = copied({ phase: "workspace", code: "security-rejected", issues: [
      { path: "ob-ebook/notes/a.md", actualKind: "file", rule: "RULE_SECRET" },
    ] });
    expect(result.value.failure.issues).toEqual([{ path: "ob-ebook/notes/a.md", actualKind: "file" }]);
    expect(result.text).not.toContain("RULE_SECRET");
  });

  it("whitelists phase and domain code instead of copying unknown tokens", () => {
    const result = copied({ phase: "PHASE_SECRET", code: "CODE_SECRET", issues: [] });
    expect(result.value.failure.phase).toBe("unknown");
    expect(result.value.failure.code).toBe("unknown");
    expect(result.text).not.toContain("SECRET");
  });

  it("exports a separately bounded inspection failure without changing the startup failure", () => {
    const result = copied({ phase: "workspace", code: "missing", issues: [] }, {
      _v3WorkspaceRecoveryInspectionFailure: { phase: "recovery", code: "security-rejected", issues: [], message: "PRIVATE_SECRET" },
    });
    expect(result.value.failure.code).toBe("missing");
    expect(result.value.inspectionFailure.code).toBe("security-rejected");
    expect(result.text).not.toContain("PRIVATE_SECRET");
  });
});

describe("G4 workspace recovery host ownership guards", () => {
  it("refuses an old owner, disposed plugin and disabled V3", () => {
    const plugin: any = { settings: { v3DataEnabled: true }, app: { plugins: { plugins: {} } } };
    expect(host.v3WorkspaceRecoveryIsCurrent!(plugin)).toBe(true);
    plugin.app.plugins.plugins["glosstrail"] = {};
    expect(host.v3WorkspaceRecoveryIsCurrent!(plugin)).toBe(false);
    plugin.app.plugins.plugins["glosstrail"] = plugin;
    plugin._dataDisposed = true;
    expect(host.v3WorkspaceRecoveryIsCurrent!(plugin)).toBe(false);
    plugin._dataDisposed = false;
    plugin.settings.v3DataEnabled = false;
    expect(host.v3WorkspaceRecoveryIsCurrent!(plugin)).toBe(false);
  });

  it("blocks every existing in-process draft and Reader obligation without clearing it", () => {
    for (const extra of [
      { _openReaderModal: { _v3Session: {} } },
      { _g2Readers: new Set([{ _v3Session: {} }]) },
      { _v3RetainedDrafts: new Map([["book", { draft: "keep" }]]) },
      { _v3BookmarkOperations: new Map([["book", { attempted: true }]]) },
    ]) {
      expect(host.v3WorkspaceRecoveryHasDrafts!(extra)).toBe(true);
      if ("_v3RetainedDrafts" in extra) expect(extra._v3RetainedDrafts!.size).toBe(1);
      if ("_v3BookmarkOperations" in extra) expect(extra._v3BookmarkOperations!.size).toBe(1);
    }
    expect(host.v3WorkspaceRecoveryHasDrafts!({})).toBe(false);
  });

  it("compares the entire checkpoint rather than accepting an equal target ID", () => {
    const left = activationFixture().checkpoint;
    expect(host.v3WorkspaceRecoverySame!(left, { ...left })).toBe(true);
    expect(host.v3WorkspaceRecoverySame!(left, Object.fromEntries(Object.entries(left).reverse()))).toBe(true);
    expect(host.v3WorkspaceRecoverySame!(left, { ...left, sourceDigest: "foreign" })).toBe(false);
    expect(host.v3WorkspaceRecoverySame!(left, { ...left, phase: "foreign" })).toBe(false);
    expect(host.v3WorkspaceRecoverySame!(null, null)).toBe(true);
    expect(host.v3WorkspaceRecoverySame!(null, left)).toBe(false);
  });
});

function persistenceMethod(name: string): (...args: any[]) => any {
  const dependencies = { captureV3ConfigurationHost, workspaceRecoveryCheckpoint, isStableId, workspaceBindingSnapshot, sameWorkspaceBinding, workspaceBindingPayload, workspaceSetupSnapshot,
    v3WorkspaceRecoveryState: host.v3WorkspaceRecoveryState, v3WorkspaceRecoverySame: host.v3WorkspaceRecoverySame,
    v3WorkspaceRecoveryIsCurrent: host.v3WorkspaceRecoveryIsCurrent, uiText: (text: string) => text };
  return new Function(...Object.keys(dependencies), `return (${method(name)});`)(...Object.values(dependencies));
}

function pluginDataFixture(initial: any) {
  let persisted: any = structuredClone(initial);
  const plugin: any = { settings: { v3DataEnabled: true }, app: { plugins: { plugins: {} } }, _settingsSaveTail: Promise.resolve(),
    loadData: vi.fn(async () => structuredClone(persisted)),
    saveData: vi.fn(async (value: Record<string, unknown>) => { persisted = structuredClone(value); }),
  };
  plugin.app.plugins.plugins["glosstrail"] = plugin;
  Object.assign(plugin, v3ConfigurationHostMethods);
  plugin._v3WorkspaceBinding = workspaceBindingSnapshot(persisted);
  plugin._v3WorkspaceRecoveryState = host.v3WorkspaceRecoveryState!(persisted);
  return { plugin, data: () => persisted };
}

function recoveryUiText(text: string, ...values: unknown[]): string {
  return text.replace(/\{(\d+)\}/g, (_match, index: string) => String(values[Number(index)]));
}

function recoveryModalHarness(plugin: any, run: (plugin: any, record: any) => Promise<boolean>) {
  const appendFacts = new Function("uiText", `${declaration("appendV3WorkspaceFailureFacts")}\nreturn appendV3WorkspaceFailureFacts;`)(recoveryUiText);
  const render = new Function("setModalTitle", "uiText", "invokeV3UiAction", "appendV3WorkspaceFailureFacts", "snapshotV3WorkspaceFailure", "englishCount", "getUiLocale",
    `return (${classMethod("V3WorkspaceRecoveryModal", "_render")});`)(
    setModalTitle, recoveryUiText, (action: () => unknown) => action(), appendFacts, host.snapshotV3WorkspaceFailure, englishCount, getUiLocale,
  );
  const commit = new Function("v3WorkspaceRecoveryHasDrafts", "runV3WorkspaceRecovery", "uiText",
    `return (${classMethod("V3WorkspaceRecoveryModal", "_commit")});`)(host.v3WorkspaceRecoveryHasDrafts, run, recoveryUiText);
  const modal: any = { plugin, contentEl: recoveryElement(), setTitle: vi.fn(), _closed: false, _busy: false,
    _ackOrigin: false, _ackIdentity: false, _ackMaintenance: false, _ackAssociation: false,
    _current: () => host.v3WorkspaceRecoveryIsCurrent!(plugin) && plugin._v3WorkspaceRecoveryModal === modal,
    _pending: () => plugin._v3WorkspaceRecoveryState?.checkpoint || plugin._v3RecoveryVolatileCheckpoint || null,
    _render: render, _commit: commit };
  plugin._v3WorkspaceRecoveryModal = modal;
  return modal;
}

function workspaceInspectionFixture() {
  const storage = pluginDataFixture({ settings: { v3DataEnabled: true }, v3WorkspaceBinding: { version: 1, workspaceId: "old-workspace" } });
  const plugin = storage.plugin;
  plugin._v3ExpectedWorkspaceId = "old-workspace";
  plugin._v3RuntimeState = { enabled: false };
  plugin._v3WorkspaceRecoveryState = { checkpoint: null, invalid: false };
  plugin._v3Startup = Promise.resolve();
  plugin._v3WorkspaceRetry = Promise.resolve();
  plugin._loadV3WorkspaceRecoveryState = vi.fn(async () => ({ checkpoint: null, invalid: false }));
  plugin._validateV3WorkspaceRecoveryRestoreHistory = vi.fn(async () => undefined);
  const preview = { mode: "original-marker", workspaceId: "new-workspace", canCommit: true, blockers: [],
    observation: "source-active", counts: { books: 1, notes: 0, states: 0, bookmarks: 0 } };
  const service = { prepareWorkspaceRecovery: vi.fn(async (_input: unknown) => ({ ok: true, value: preview })) };
  const record: any = { controller: new AbortController(), service, targetRoot: "ob-ebook", dispose: vi.fn() };
  const createOperation = vi.fn(() => record);
  const inspect = new Function("workspaceBindingSnapshot", "workspaceSetupSnapshot", "v3WorkspaceRecoveryHasDrafts", "createV3WorkspaceRecoveryOperation",
    "g2Context", "uiText", "snapshotV3WorkspaceFailure", "console",
    `return (${classMethod("V3WorkspaceRecoveryModal", "_inspect")});`)(
    workspaceBindingSnapshot, workspaceSetupSnapshot, host.v3WorkspaceRecoveryHasDrafts, createOperation,
    (operationId: string, signal: AbortSignal) => ({ operationId, signal }), recoveryUiText,
    host.snapshotV3WorkspaceFailure, { error: vi.fn() },
  );
  const modal: any = { plugin, _current: () => true, _pending: () => null, _inspect: inspect, _request: 0, _busy: false,
    _ownsHost: captureV3ConfigurationHost(plugin), _markerBytes: new Uint8Array([1, 2, 3]), _error: null, _errorDiagnostics: null, _status: "", _render: vi.fn() };
  return { plugin, storage, modal, record, service, preview, createOperation };
}

class RecoveryLocationFolder {
  constructor(readonly path: string) {}
}

function activationFixture(mode: "new-identity" | "original-marker" = "new-identity", initialIdentity?: string | null) {
  const events: string[] = [], notices: string[] = [];
  const operationId = "c6a15385-70ad-48f4-a754-d8a540803bba";
  const checkpoint = { operationId, mode, targetWorkspaceId: "new-workspace", stageRoot: `ob-ebook-staging-${operationId}`,
    retainedRoot: `ob-ebook-staging-preserved-${operationId}`, sourceDigest: "a".repeat(64), targetDigest: "b".repeat(64), phase: "staged" };
  const initialWorkspaceId = initialIdentity === null ? null : initialIdentity || (mode === "original-marker" ? checkpoint.targetWorkspaceId : "old-workspace");
  const initialData: any = { settings: { v3DataEnabled: true }, foreignExtension: { keep: "opaque" } };
  if (initialWorkspaceId) initialData.v3WorkspaceBinding = { version: 1, workspaceId: initialWorkspaceId };
  const storage = pluginDataFixture(initialData);
  const plugin = storage.plugin;
  // Recovery checks SDK location metadata even before its inactive writers exist.
  // Exercise the real policy, not a permissive capability stub.
  const locationNodes = new Map<string, unknown>([["ob-ebook", new RecoveryLocationFolder("ob-ebook")]]);
  plugin.app.vault = { configDir: ".obsidian", getAbstractFileByPath: vi.fn((path: string) => locationNodes.get(path) || null) };
  const checkLocation = new Function("NEW_LIBRARY_ROOT", "normalizeWorkspaceRoot", "pathsOverlap", "artifactRootForPath", "isV3ManagedPath", "LEGACY_STATS_EXCHANGE", "TFolder", "uiText",
    `return (${method("_checkV3CandidateLocation")});`)(NEW_LIBRARY_ROOT, normalizeWorkspaceRoot, pathsOverlap, artifactRootForPath, isV3ManagedPath,
    LEGACY_STATS_EXCHANGE, RecoveryLocationFolder, (text: string) => text);
  plugin._checkV3CandidateLocation = vi.fn((root: string, previousRoot?: string) => checkLocation.call(plugin, root, previousRoot));
  plugin._v3ExpectedWorkspaceId = initialWorkspaceId || undefined;
  plugin._v3RuntimeState = { enabled: false };
  const service = {
    stageWorkspaceRecovery: vi.fn(async () => { events.push("stage"); return { ok: true, value: checkpoint }; }),
    activateWorkspaceRecovery: vi.fn(async () => {
      events.push("activate");
      return { ok: true, value: { kind: "workspace-recovered", mode, workspaceId: checkpoint.targetWorkspaceId,
        retainedRoot: checkpoint.retainedRoot, checkpoint: { ...checkpoint, phase: "activated" } } };
    }),
  };
  const saveData = plugin.saveData;
  plugin.saveData = vi.fn(async (value: Record<string, unknown>) => {
    events.push(Object.hasOwn(value, "v3WorkspaceRecovery") ? "checkpoint-persist" : "binding-clear");
    return saveData(value);
  });
  const persistActual = persistenceMethod("_persistV3WorkspaceRecoveryCheckpoint");
  const persist = vi.fn(async (...args: any[]) => persistActual.apply(plugin, args));
  plugin._persistV3WorkspaceRecoveryCheckpoint = persist;
  const bindingRepairNeeded = plugin._v3WorkspaceBinding.kind === "invalid"
    || plugin._v3WorkspaceBinding.kind === "bound" && plugin._v3WorkspaceBinding.workspaceId !== checkpoint.targetWorkspaceId
    || !!initialWorkspaceId && initialWorkspaceId !== checkpoint.targetWorkspaceId;
  const record: any = { service, controller: new AbortController(), targetRoot: "ob-ebook", busy: true, phase: "stage", pinnedWorkspaceId: initialWorkspaceId,
    preview: { mode, previewId: "frozen-preview", workspaceId: checkpoint.targetWorkspaceId }, expectedCheckpoint: null,
    expectedBinding: plugin._v3WorkspaceBinding, bindingRepairNeeded,
    // Most successful host cases model a recovery record after the explicit replacement checkbox was confirmed.
    bindingRepairConfirmed: mode === "new-identity" && bindingRepairNeeded,
    dispose: vi.fn(() => { events.push("dispose"); }),
  };
  plugin._v3WorkspaceRecoveryOperation = record;
  plugin._initializeV3RuntimeBoundary = vi.fn(async ({ recoveryCompletion }: { recoveryCompletion: any }) => {
    if (record.phase !== "enable" || record.verifiedWorkspaceId !== recoveryCompletion?.targetWorkspaceId) return false;
    const current = () => !plugin._dataDisposed && plugin.settings.v3DataEnabled === true
      && plugin._v3WorkspaceRecoveryOperation === record && !record.controller.signal.aborted
      && plugin._v3ExpectedWorkspaceId === recoveryCompletion.targetWorkspaceId;
    const verify = vi.fn(async () => {
      events.push("verify");
      if (!current() || record.verifiedWorkspaceId !== recoveryCompletion.targetWorkspaceId) throw new Error("recovered target changed");
    });
    await plugin._persistV3WorkspaceRecoveryCheckpoint(null, recoveryCompletion, {
      workspaceId: record.verifiedWorkspaceId, expected: record.expectedBinding, authorization: record, current, verify,
    });
    plugin._verifyWorkspaceRecoveryTarget = verify;
    events.push("enable");
    plugin._v3RuntimeState.enabled = true;
    return true;
  });
  plugin._refreshV3WorkspaceBoundaryViews = vi.fn(async () => { events.push("refresh"); });
  const vault = new G3MemoryVault();
  const inspect = new Function("inspectRestoreActivations", `return ${method("_inspectV3RestoreActivations")};`)(inspectRestoreActivations);
  plugin._inspectV3RestoreActivations = (context: unknown) => inspect.call(plugin, context, vault);
  plugin._validateV3WorkspaceRecoveryRestoreHistory = new Function("createDomainError", "uiText", `return ${method("_validateV3WorkspaceRecoveryRestoreHistory")};`)(createDomainError, (text: string) => text);
  const run = new Function("workspaceRecoveryFailureDetail", "workspaceRecoveryCheckpoint", "isWorkspaceRecoveryCheckpoint",
    "workspaceBindingSnapshot", "sameWorkspaceBinding", "isSafeRelativePath", "g2Context", "uiText", "Notice", "console",
    `${[...names, "notifyV3WorkspaceRecovery", "runV3WorkspaceRecovery"].map(declaration).join("\n")}\nreturn runV3WorkspaceRecovery;`)(
    workspaceRecoveryFailureDetail, workspaceRecoveryCheckpoint, isWorkspaceRecoveryCheckpoint, workspaceBindingSnapshot, sameWorkspaceBinding, isSafeRelativePath,
    (operationId: string, signal: AbortSignal) => ({ operationId, generation: 0, signal }),
    (text: string, ...values: unknown[]) => text.replace(/\{(\d+)\}/g, (_: string, n: string) => String(values[Number(n)])),
    class { constructor(message: string) { notices.push(message); } }, { error: vi.fn() },
  ) as (plugin: any, record: any) => Promise<boolean>;
  return { plugin, record, checkpoint, service, events, notices, data: storage.data, initialWorkspaceId, locationNodes, run };
}

describe("G4 workspace recovery host activation gate", () => {
  it.each([".obsidian/Blocked", "Books/A/Nested", `${LEGACY_STATS_EXCHANGE}/Nested`])("refuses the actual forbidden target before recovery writers: %s", async targetRoot => {
    const f = activationFixture(), before = structuredClone(f.data());
    f.record.targetRoot = targetRoot;
    f.locationNodes.set("Books", new RecoveryLocationFolder("Books"));
    f.locationNodes.set("Books/A", new RecoveryLocationFolder("Books/A"));
    f.locationNodes.set("Books/A/workspace/workspace.json", { path: "Books/A/workspace/workspace.json" });
    const nodes = [...f.locationNodes];
    expect(await f.run(f.plugin, f.record)).toBe(false);
    expect(f.plugin._checkV3CandidateLocation).toHaveBeenCalledWith(targetRoot, "ob-ebook");
    expect(f.service.stageWorkspaceRecovery).not.toHaveBeenCalled();
    expect(f.service.activateWorkspaceRecovery).not.toHaveBeenCalled();
    expect(f.plugin._persistV3WorkspaceRecoveryCheckpoint).not.toHaveBeenCalled();
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    expect(f.data()).toEqual(before); expect([...f.locationNodes]).toEqual(nodes);
    for (const [path, node] of nodes) expect(f.locationNodes.get(path)).toBe(node);
    expect(f.plugin._v3RuntimeState.enabled).toBe(false);
  });

  it("persists the exact checkpoint before dispatch and enables only after a verified receipt", async () => {
    const f = activationFixture();
    expect(await f.run(f.plugin, f.record)).toBe(true);
    expect(f.events).toEqual(["stage", "checkpoint-persist", "activate", "verify", "binding-clear", "enable", "refresh", "dispose"]);
    expect(f.plugin._checkV3CandidateLocation).toHaveBeenCalledTimes(2);
    expect(f.plugin._checkV3CandidateLocation).toHaveBeenNthCalledWith(1, "ob-ebook", "ob-ebook");
    expect(f.plugin._checkV3CandidateLocation).toHaveBeenNthCalledWith(2, "ob-ebook", "ob-ebook");
    expect(f.plugin._checkV3CandidateLocation.mock.invocationCallOrder[0]).toBeLessThan(f.service.stageWorkspaceRecovery.mock.invocationCallOrder[0]);
    expect(f.plugin._checkV3CandidateLocation.mock.invocationCallOrder[1]).toBeLessThan(f.service.activateWorkspaceRecovery.mock.invocationCallOrder[0]);
    expect(f.plugin._persistV3WorkspaceRecoveryCheckpoint).toHaveBeenNthCalledWith(1, f.checkpoint, null);
    expect(f.plugin._persistV3WorkspaceRecoveryCheckpoint).toHaveBeenNthCalledWith(2, null, f.checkpoint,
      expect.objectContaining({ workspaceId: "new-workspace", expected: f.record.expectedBinding, authorization: f.record }));
    expect(f.plugin._initializeV3RuntimeBoundary).toHaveBeenCalledWith({ validationOnly: true, recoveryCompletion: f.checkpoint });
    expect(f.record.verifiedWorkspaceId).toBe("new-workspace");
    expect(f.plugin._v3ExpectedWorkspaceId).toBe("new-workspace");
    expect(f.data()).toEqual({ settings: { v3DataEnabled: true }, v3WorkspaceBinding: { version: 2, workspaceId: "new-workspace", root: "ob-ebook" },
      foreignExtension: { keep: "opaque" } });
    expect(f.plugin._verifyWorkspaceRecoveryTarget).toHaveBeenCalledOnce();
    expect(f.plugin._verifyWorkspaceRecoveryTarget.mock.invocationCallOrder[0]).toBeLessThan(f.plugin.saveData.mock.invocationCallOrder[1]);
    expect(f.plugin.saveData).toHaveBeenCalledTimes(2);
    expect(f.record.busy).toBe(false);
  });

  it("requires the visible association-replacement checkbox before a new-identity commit can dispatch", async () => {
    const f = activationFixture();
    f.record.busy = false;
    f.record.phase = "inspect";
    f.record.bindingRepairConfirmed = false;
    f.record.preview = { mode: "new-identity", previewId: "frozen-preview", workspaceId: f.checkpoint.targetWorkspaceId,
      canCommit: true, blockers: [], observation: "source-active", counts: { books: 1, notes: 0, states: 0, bookmarks: 0 } };
    const modal = recoveryModalHarness(f.plugin, f.run);
    modal._render();

    const association = modal.contentEl.querySelector(
      'input[type="checkbox"][aria-label="I confirm replacing the previous workspace association after this recovery completes"]') as HTMLInputElement | null;
    const identity = modal.contentEl.querySelector('input[type="checkbox"][aria-label="I understand this creates a new workspace identity"]') as HTMLInputElement | null;
    const maintenance = modal.contentEl.querySelector('input[type="checkbox"][aria-label="Other devices are closed and sync is paused"]') as HTMLInputElement | null;
    const confirm = (Array.from(modal.contentEl.querySelectorAll("button")) as HTMLButtonElement[])
      .find((button: HTMLButtonElement) => button.textContent === "Confirm recovery") as HTMLButtonElement;
    expect(association).not.toBeNull(); expect(identity).not.toBeNull(); expect(maintenance).not.toBeNull();
    expect(modal.contentEl.textContent).toContain("old-workspace");
    expect(modal.contentEl.textContent).toContain("new-workspace");
    expect(modal.contentEl.textContent).toContain("Recovery inventory: 1 book, 0 notes, 0 states, 0 bookmarks");
    expect(confirm.disabled).toBe(true);

    identity!.checked = true; identity!.dispatchEvent(new Event("change"));
    maintenance!.checked = true; maintenance!.dispatchEvent(new Event("change"));
    expect(confirm.disabled).toBe(true);
    confirm.click();
    expect(f.record.busy).toBe(false);
    expect(f.service.stageWorkspaceRecovery).not.toHaveBeenCalled();
    expect(f.plugin.saveData).not.toHaveBeenCalled();

    association!.checked = true; association!.dispatchEvent(new Event("change"));
    expect(confirm.disabled).toBe(false);
    confirm.click();
    expect(f.record.bindingRepairConfirmed).toBe(true);
    await f.record.promise;
    expect(f.service.activateWorkspaceRecovery).toHaveBeenCalledOnce();
    expect(f.data().v3WorkspaceBinding).toEqual({ version: 2, workspaceId: "new-workspace", root: "ob-ebook" });
    expect(f.data()).not.toHaveProperty("v3WorkspaceRecovery");
  });

  it("does not require association-replacement confirmation for an unbound new-identity recovery", async () => {
    const f = activationFixture("new-identity", null);
    expect(f.plugin._v3WorkspaceBinding.kind).toBe("unbound");
    f.record.busy = false; f.record.phase = "inspect"; f.record.preview = { mode: "new-identity", previewId: "frozen-preview",
      workspaceId: f.checkpoint.targetWorkspaceId, canCommit: true, blockers: [], observation: "source-active", counts: {} };
    const modal = recoveryModalHarness(f.plugin, f.run);
    modal._render();
    expect(modal.contentEl.querySelector('input[aria-label="I confirm replacing the previous workspace association after this recovery completes"]')).toBeNull();
    const identity = modal.contentEl.querySelector('input[type="checkbox"][aria-label="I understand this creates a new workspace identity"]') as HTMLInputElement | null;
    const maintenance = modal.contentEl.querySelector('input[type="checkbox"][aria-label="Other devices are closed and sync is paused"]') as HTMLInputElement | null;
    const confirm = (Array.from(modal.contentEl.querySelectorAll("button")) as HTMLButtonElement[])
      .find((button: HTMLButtonElement) => button.textContent === "Confirm recovery") as HTMLButtonElement;
    expect(identity).not.toBeNull(); expect(maintenance).not.toBeNull();
    identity!.checked = true; identity!.dispatchEvent(new Event("change"));
    maintenance!.checked = true; maintenance!.dispatchEvent(new Event("change"));
    expect(confirm.disabled).toBe(false);
    confirm.click(); await f.record.promise;
    expect(f.data().v3WorkspaceBinding).toEqual({ version: 2, workspaceId: "new-workspace", root: "ob-ebook" });
  });

  it("original marker success never claims an unmoved workspace was backed up to the reserved sibling", async () => {
    const f = activationFixture("original-marker");
    f.plugin._v3ExpectedWorkspaceId = f.checkpoint.targetWorkspaceId;
    f.record.pinnedWorkspaceId = f.checkpoint.targetWorkspaceId;
    expect(await f.run(f.plugin, f.record)).toBe(true);
    expect(f.record.result.retainedRoot).toBeNull();
    expect(f.notices.join(" ")).not.toContain("retained at");
    expect(f.notices.join(" ")).toContain("existing workspace was not moved");
  });

  it("never dispatches root activation after checkpoint persistence fails", async () => {
    const f = activationFixture();
    f.plugin._persistV3WorkspaceRecoveryCheckpoint.mockRejectedValueOnce(new Error("injected checkpoint write failure"));
    expect(await f.run(f.plugin, f.record)).toBe(false);
    expect(f.service.activateWorkspaceRecovery).not.toHaveBeenCalled();
    expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    expect(f.plugin._v3RecoveryVolatileCheckpoint).toEqual(f.checkpoint);
    expect(f.plugin._v3ExpectedWorkspaceId).toBe("old-workspace");
    expect(f.record.error.message).toContain("checkpoint write failure");
  });

  it("does not accept an original-marker resume as authorization to rotate a known plugin pin", async () => {
    const f = activationFixture("original-marker", "old-workspace");
    expect(await f.run(f.plugin, f.record)).toBe(false);
    expect(f.plugin._persistV3WorkspaceRecoveryCheckpoint).not.toHaveBeenCalled();
    expect(f.service.activateWorkspaceRecovery).not.toHaveBeenCalled();
    expect(f.plugin._v3ExpectedWorkspaceId).toBe("old-workspace");
    expect(f.record.error.message).toContain("verified workspace identity");
  });

  it("rechecks the complete inspected association before staging recovery", async () => {
    const f = activationFixture();
    f.data().v3WorkspaceBinding = { version: 1, workspaceId: "external-change" };
    expect(await f.run(f.plugin, f.record)).toBe(false);
    expect(f.service.stageWorkspaceRecovery).not.toHaveBeenCalled();
    expect(f.plugin._persistV3WorkspaceRecoveryCheckpoint).not.toHaveBeenCalled();
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.data().v3WorkspaceBinding).toEqual({ version: 1, workspaceId: "external-change" });
    expect(f.record.error.message).toContain("association changed");
  });

  it("rotates a mismatched original-marker association only for the explicitly confirmed host record", async () => {
    const f = activationFixture("original-marker", "old-workspace");
    expect(f.record.bindingRepairNeeded).toBe(true);
    f.record.bindingRepairRequested = true;
    f.record.bindingRepairConfirmed = true;
    expect(await f.run(f.plugin, f.record)).toBe(true);
    expect(f.events).toEqual(["stage", "checkpoint-persist", "activate", "verify", "binding-clear", "enable", "refresh", "dispose"]);
    expect(f.data().v3WorkspaceBinding).toEqual({ version: 2, workspaceId: "new-workspace", root: "ob-ebook" });
    expect(f.data()).not.toHaveProperty("v3WorkspaceRecovery");
  });

  it("refuses a pin changed while checkpoint persistence was in flight", async () => {
    const f = activationFixture();
    f.plugin._persistV3WorkspaceRecoveryCheckpoint.mockImplementationOnce(async () => { f.plugin._v3ExpectedWorkspaceId = "later-intent"; });
    expect(await f.run(f.plugin, f.record)).toBe(false);
    expect(f.service.activateWorkspaceRecovery).not.toHaveBeenCalled();
    expect(f.plugin._v3ExpectedWorkspaceId).toBe("later-intent");
  });

  it("refuses a malformed checkpoint before the persistence gate or activation", async () => {
    const f = activationFixture();
    f.service.stageWorkspaceRecovery.mockResolvedValueOnce({ ok: true, value: { ...f.checkpoint, phase: "unknown" } });
    expect(await f.run(f.plugin, f.record)).toBe(false);
    expect(f.plugin._persistV3WorkspaceRecoveryCheckpoint).not.toHaveBeenCalled();
    expect(f.service.activateWorkspaceRecovery).not.toHaveBeenCalled();
  });

  it("rejects a receipt whose complete target snapshot differs despite an equal workspace ID", async () => {
    const f = activationFixture();
    f.service.activateWorkspaceRecovery.mockResolvedValueOnce({ ok: true, value: {
      kind: "workspace-recovered", mode: "new-identity", workspaceId: f.checkpoint.targetWorkspaceId,
      retainedRoot: f.checkpoint.retainedRoot, checkpoint: { ...f.checkpoint, sourceDigest: "c".repeat(64), phase: "activated" },
    } });
    expect(await f.run(f.plugin, f.record)).toBe(false);
    expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    expect(f.plugin._v3ExpectedWorkspaceId).toBe("old-workspace");
    expect(f.data().v3WorkspaceBinding).toEqual({ version: 1, workspaceId: "old-workspace" });
    expect(f.data().v3WorkspaceRecovery).toEqual(f.checkpoint);
    expect(f.plugin.saveData).toHaveBeenCalledOnce();
  });

  it("cannot dispatch activation or refresh the replacement after the plugin owner changes", async () => {
    const f = activationFixture();
    f.plugin._persistV3WorkspaceRecoveryCheckpoint.mockImplementationOnce(async () => { f.plugin.app.plugins.plugins["glosstrail"] = {}; });
    expect(await f.run(f.plugin, f.record)).toBe(false);
    expect(f.service.activateWorkspaceRecovery).not.toHaveBeenCalled();
    expect(f.plugin._refreshV3WorkspaceBoundaryViews).not.toHaveBeenCalled();
    expect(f.record.dispose).toHaveBeenCalledOnce();
    expect(f.notices).toEqual([]);
  });
});

describe("G5 original-marker association repair admission", () => {
  it("keeps ordinary and advanced original-marker inspection as distinct visible choices", () => {
    const storage = pluginDataFixture({ settings: { v3DataEnabled: true }, v3WorkspaceBinding: { version: 1, workspaceId: "old-workspace" } });
    storage.plugin._v3RuntimeState = { enabled: false };
    storage.plugin._v3WorkspaceRecoveryState = { checkpoint: null, invalid: false };
    const modal = recoveryModalHarness(storage.plugin, vi.fn(async () => false));
    modal._markerBytes = new Uint8Array([1]);
    modal._inspect = vi.fn();
    modal._render();
    const buttons = Array.from(modal.contentEl.querySelectorAll("button")) as HTMLButtonElement[];
    const ordinary = buttons.find(button => button.textContent === "Inspect original marker");
    const advanced = buttons.find(button => button.textContent === "Inspect original marker and repair association (advanced)");
    expect(ordinary).toBeDefined(); expect(advanced).toBeDefined();
    expect(ordinary!.disabled).toBe(false); expect(advanced!.disabled).toBe(false);
    ordinary!.click(); advanced!.click();
    expect(modal._inspect).toHaveBeenNthCalledWith(1, "original-marker");
    expect(modal._inspect).toHaveBeenNthCalledWith(2, "original-marker", true);
  });

  it("refuses a mismatched original-marker commit unless the advanced repair path created the record", async () => {
    const f = activationFixture("original-marker", "old-workspace");
    f.record.busy = false; f.record.phase = "inspect"; f.record.bindingRepairConfirmed = false;
    f.record.preview = { mode: "original-marker", previewId: "frozen-preview", workspaceId: f.checkpoint.targetWorkspaceId,
      canCommit: true, blockers: [], observation: "source-active", counts: {} };
    const modal = recoveryModalHarness(f.plugin, f.run);
    modal._ackOrigin = true; modal._ackMaintenance = true; modal._ackAssociation = true;
    expect(modal._commit(f.record)).toBeUndefined();
    expect(f.record.busy).toBe(false); expect(f.service.stageWorkspaceRecovery).not.toHaveBeenCalled();
    expect(f.plugin.saveData).not.toHaveBeenCalled();

    f.record.bindingRepairRequested = true;
    const committed = modal._commit(f.record);
    expect(f.record.bindingRepairConfirmed).toBe(true);
    await committed;
    expect(f.data().v3WorkspaceBinding).toEqual({ version: 2, workspaceId: "new-workspace", root: "ob-ebook" });
    expect(f.data()).not.toHaveProperty("v3WorkspaceRecovery");
  });

  it("keeps the captured workspace ID on ordinary inspection and omits only that ID for advanced read-only preparation", async () => {
    const ordinary = workspaceInspectionFixture();
    await ordinary.modal._inspect.call(ordinary.modal, "original-marker", false);
    expect(ordinary.service.prepareWorkspaceRecovery).toHaveBeenCalledOnce();
    expect(ordinary.service.prepareWorkspaceRecovery.mock.calls[0][0]).toEqual({
      mode: "original-marker", markerBytes: new Uint8Array([1, 2, 3]), expectedWorkspaceId: "old-workspace",
    });
    expect(ordinary.modal._error.message).toContain("Original marker does not match");
    expect(ordinary.record.dispose).toHaveBeenCalledOnce();

    const advanced = workspaceInspectionFixture();
    await advanced.modal._inspect.call(advanced.modal, "original-marker", true);
    expect(advanced.service.prepareWorkspaceRecovery).toHaveBeenCalledOnce();
    expect(advanced.service.prepareWorkspaceRecovery.mock.calls[0][0]).toEqual({
      mode: "original-marker", markerBytes: new Uint8Array([1, 2, 3]),
    });
    expect(advanced.plugin._v3WorkspaceRecoveryOperation).toBe(advanced.record);
    expect(advanced.record.bindingRepairRequested).toBe(true);
    expect(advanced.record.bindingRepairNeeded).toBe(true);
    expect(advanced.record.expectedBinding.workspaceId).toBe("old-workspace");
    expect(advanced.record.preview.workspaceId).toBe("new-workspace");
    expect(advanced.modal._error).toBeNull();
  });
});

function checkpointPersistenceFixture() {
  const storage = pluginDataFixture({ settings: { v3DataEnabled: true, language: "en" }, progress: { legacy: ["opaque"] },
    foreignExtension: { revision: 7, unicode: "保留" } });
  const { plugin } = storage;
  const persist = persistenceMethod("_persistV3WorkspaceRecoveryCheckpoint") as (this: any, checkpoint: unknown, expected?: unknown, bindingUpdate?: unknown) => Promise<void>;
  const load = new Function("workspaceRecoveryCheckpoint", "captureV3ConfigurationHost",
    `${["v3WorkspaceRecoveryState", "v3WorkspaceRecoverySame", "v3WorkspaceRecoveryIsCurrent"].map(declaration).join("\n")}\nreturn (${method("_loadV3WorkspaceRecoveryState")});`)(
    workspaceRecoveryCheckpoint, captureV3ConfigurationHost,
  ) as (this: any) => Promise<unknown>;
  const observe = new Function("workspaceRecoveryCheckpoint", "v3WorkspaceRecoveryState", "v3WorkspaceRecoverySame",
    `return (${method("_observeV3WorkspaceRecoveryState")});`)(workspaceRecoveryCheckpoint, host.v3WorkspaceRecoveryState, host.v3WorkspaceRecoverySame);
  plugin._observeV3WorkspaceRecoveryState = observe;
  return { plugin, persist, load, observe, checkpoint: activationFixture().checkpoint, data: storage.data };
}

function retryMetadataFixture(kind = "pending") {
  const checkpoint = activationFixture().checkpoint;
  const { load, observe } = checkpointPersistenceFixture();
  const plugin: any = { settings: { v3DataEnabled: true }, app: {}, _v3Startup: Promise.resolve(), _v3RuntimeState: { enabled: false },
    _v3WorkspaceRecoveryState: kind === "pending" ? { checkpoint, invalid: false } : { checkpoint: null, invalid: kind === "invalid" },
    loadData: vi.fn(async () => ({ settings: { v3DataEnabled: true } })),
    _loadV3WorkspaceRecoveryState: vi.fn(async () => load.call(plugin)),
    _initializeV3RuntimeBoundary: vi.fn(async () => {
      const pending = plugin._v3WorkspaceRecoveryState;
      return !pending.checkpoint && !pending.invalid && !plugin._v3RecoveryVolatileCheckpoint;
    }),
    _refreshV3WorkspaceBoundaryViews: vi.fn(async () => {}),
  };
  Object.assign(plugin, v3ConfigurationHostMethods);
  plugin._observeV3WorkspaceRecoveryState = observe;
  const dependencies = { ...host, workspaceRecoveryCheckpoint, workspaceBindingSnapshot, workspaceSetupSnapshot, uiText: (text: string) => text };
  plugin._configurationUnavailable = new Function(...Object.keys(dependencies), `return (${method("_configurationUnavailable")});`)(...Object.values(dependencies));
  plugin._configurationNeedsReload = new Function(`return (${method("_configurationNeedsReload")});`)();
  const retry = new Function(...Object.keys(dependencies), `return (${method("_retryV3WorkspaceInitialization")});`)(...Object.values(dependencies)) as (this: any) => Promise<boolean>;
  return { plugin, checkpoint, retry };
}

describe("G4 workspace recovery Retry metadata freshness", () => {
  it("rechecks cached invalid metadata with no known checkpoint after the persisted record was repaired", async () => {
    const { plugin, retry } = retryMetadataFixture("invalid");
    expect(await retry.call(plugin)).toBe(true);
    expect(plugin.loadData).toHaveBeenCalledOnce();
    expect(plugin._initializeV3RuntimeBoundary).toHaveBeenCalledWith({ validationOnly: true, firstReadRetry: null });
    expect(plugin._refreshV3WorkspaceBoundaryViews).toHaveBeenCalledOnce();
  });

  it("preserves a known pending intent as volatile when persisted metadata disappeared", async () => {
    const { plugin, checkpoint, retry } = retryMetadataFixture();
    expect(await retry.call(plugin)).toBe(false);
    expect(plugin.loadData).toHaveBeenCalledOnce();
    expect(plugin._v3RecoveryVolatileCheckpoint).toEqual(checkpoint);
    expect(plugin._initializeV3RuntimeBoundary).toHaveBeenCalledWith({ validationOnly: true, firstReadRetry: null });
  });

  it("fails closed if the persisted checkpoint cannot be re-read", async () => {
    const { plugin, retry, checkpoint } = retryMetadataFixture();
    plugin.loadData.mockRejectedValueOnce(new Error("injected metadata read failure"));
    expect(await retry.call(plugin)).toBe(false);
    expect(plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    expect(plugin._v3WorkspaceRecoveryState.invalid).toBe(true);
    expect(plugin._v3WorkspaceRecoveryState.checkpoint).toEqual(checkpoint);
    expect(plugin._v3RecoveryVolatileCheckpoint).toEqual(checkpoint);
    expect(plugin._v3WorkspaceFailure.phase).toBe("configuration");
    expect(plugin._v3WorkspaceFailure.error.message).toContain("无法读取阅读库配置");
  });

  it("does not forget its own unresolved volatile intent when persisted metadata disappeared", async () => {
    const { plugin, retry, checkpoint } = retryMetadataFixture();
    plugin._v3RecoveryVolatileCheckpoint = checkpoint;
    expect(await retry.call(plugin)).toBe(false);
    expect(plugin._loadV3WorkspaceRecoveryState).not.toHaveBeenCalled();
    expect(plugin._v3RecoveryVolatileCheckpoint).toEqual(checkpoint);
  });

  it("cannot start validation after losing its owner while refreshing metadata", async () => {
    const { plugin, retry } = retryMetadataFixture();
    plugin.app.plugins = { plugins: { "glosstrail": plugin } };
    plugin.loadData.mockImplementationOnce(async () => { plugin.app.plugins.plugins["glosstrail"] = {}; return { settings: { v3DataEnabled: true } }; });
    expect(await retry.call(plugin)).toBe(false);
    expect(plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    expect(plugin._refreshV3WorkspaceBoundaryViews).not.toHaveBeenCalled();
  });

  it.each([true, undefined])("refreshes all control facts with one profile read and no separate checkpoint read (saved V3=%s)", async saved => {
    const { plugin, retry } = retryMetadataFixture("none");
    plugin.loadData.mockResolvedValueOnce({ settings: saved === undefined ? {} : { v3DataEnabled: saved } });
    expect(await retry.call(plugin)).toBe(true);
    expect(plugin.loadData).toHaveBeenCalledOnce();
    expect(plugin._loadV3WorkspaceRecoveryState).not.toHaveBeenCalled();
    expect(plugin._initializeV3RuntimeBoundary).toHaveBeenCalledWith({ validationOnly: true, firstReadRetry: null });
  });
});

describe("G4 workspace recovery existing plugin data persistence", () => {
  it("preserves a known checkpoint intent when a fresh metadata read finds the field missing", async () => {
    const f = checkpointPersistenceFixture();
    f.plugin._v3WorkspaceRecoveryState = { checkpoint: f.checkpoint, invalid: false };
    await f.load.call(f.plugin);
    expect(f.plugin._v3RecoveryVolatileCheckpoint).toEqual(f.checkpoint);
    expect(f.plugin._v3WorkspaceRecoveryState).toEqual({ checkpoint: null, invalid: false });
    expect(f.plugin.saveData).not.toHaveBeenCalled();
  });

  it("does not silently replace a known operation with a different valid checkpoint", async () => {
    const f = checkpointPersistenceFixture();
    f.plugin._v3WorkspaceRecoveryState = { checkpoint: f.checkpoint, invalid: false };
    const operationId = "34cdbcbf-711f-4a91-b821-897fa734e2d8";
    f.data().v3WorkspaceRecovery = { ...f.checkpoint, operationId, stageRoot: `ob-ebook-staging-${operationId}`,
      retainedRoot: `ob-ebook-staging-preserved-${operationId}`, targetDigest: "c".repeat(64) };
    await f.load.call(f.plugin);
    expect(f.plugin._v3RecoveryVolatileCheckpoint).toEqual(f.checkpoint);
    expect(f.plugin._v3WorkspaceRecoveryState.invalid).toBe(true);
    expect(f.plugin._v3WorkspaceRecoveryState.checkpoint).toEqual(f.checkpoint);
    expect(f.plugin.saveData).not.toHaveBeenCalled();
  });

  it("accepts a phase-only update for the same operation without declaring it settled", async () => {
    const f = checkpointPersistenceFixture();
    f.plugin._v3WorkspaceRecoveryState = { checkpoint: f.checkpoint, invalid: false };
    f.data().v3WorkspaceRecovery = { ...f.checkpoint, phase: "activated" };
    await f.load.call(f.plugin);
    expect(f.plugin._v3WorkspaceRecoveryState).toEqual({ checkpoint: { ...f.checkpoint, phase: "activated" }, invalid: false });
    expect(f.plugin._v3RecoveryVolatileCheckpoint).toBeUndefined();
    expect(f.plugin.saveData).not.toHaveBeenCalled();
  });

  it("reads inside the shared settings queue and preserves newly arrived opaque fields", async () => {
    const f = checkpointPersistenceFixture();
    let release!: () => void;
    f.plugin._settingsSaveTail = new Promise<void>((resolve) => { release = resolve; });
    const saved = f.persist.call(f.plugin, f.checkpoint);
    f.data().foreignExtension.arrivedWhileQueued = "latest";
    release(); await saved;
    expect(f.data().v3WorkspaceRecovery).toEqual(f.checkpoint);
    expect(f.data().foreignExtension).toEqual({ revision: 7, unicode: "保留", arrivedWhileQueued: "latest" });
    expect(f.data().progress).toEqual({ legacy: ["opaque"] });
    expect(f.data().settings).toEqual({ v3DataEnabled: true, language: "en" });
    expect(f.plugin.saveData).toHaveBeenCalledOnce();
    expect(f.plugin.loadData).toHaveBeenCalledTimes(2);
  });

  it("revalidates the recovery target after the settings queue and before the joint identity/checkpoint write", async () => {
    const f = checkpointPersistenceFixture();
    await f.persist.call(f.plugin, f.checkpoint);
    const targetWorkspaceId = "verified-new-workspace";
    const controller = new AbortController(), runtime = { enabled: false };
    const operation: any = { phase: "enable", verifiedWorkspaceId: targetWorkspaceId, checkpoint: f.checkpoint, controller };
    f.plugin._v3WorkspaceRecoveryOperation = operation;
    f.plugin._v3ExpectedWorkspaceId = targetWorkspaceId;
    f.plugin._v3RuntimeState = runtime;
    const expected = workspaceBindingSnapshot(f.data());
    const current = () => f.plugin._v3WorkspaceRecoveryOperation === operation && !controller.signal.aborted
      && f.plugin._v3ExpectedWorkspaceId === targetWorkspaceId && f.plugin._v3RuntimeState === runtime;
    const verify = vi.fn(async () => { if (!current()) throw new Error("workspace-action-stale"); });
    let release!: () => void;
    f.plugin._settingsSaveTail = new Promise<void>(resolve => { release = resolve; });
    const saving = f.persist.call(f.plugin, null, f.checkpoint, {
      workspaceId: targetWorkspaceId, expected, authorization: operation, current, verify,
    });
    await Promise.resolve();
    expect(verify).not.toHaveBeenCalled();
    expect(f.plugin.saveData).toHaveBeenCalledOnce();
    f.data().foreignExtension.arrivedWhileQueued = "latest";
    release(); await saving;

    expect(verify).toHaveBeenCalledOnce();
    expect(verify.mock.invocationCallOrder[0]).toBeLessThan(f.plugin.saveData.mock.invocationCallOrder[1]);
    expect(f.plugin.loadData).toHaveBeenCalledTimes(5);
    expect(f.plugin.saveData).toHaveBeenCalledTimes(2);
    expect(f.data()).toEqual({ settings: { v3DataEnabled: true, language: "en" }, progress: { legacy: ["opaque"] },
      foreignExtension: { revision: 7, unicode: "保留", arrivedWhileQueued: "latest" },
      v3WorkspaceBinding: { version: 2, workspaceId: targetWorkspaceId, root: "ob-ebook" } });
  });

  it("does not overwrite a foreign complete checkpoint with the same target identity", async () => {
    const f = checkpointPersistenceFixture();
    const foreign = { ...f.checkpoint, targetDigest: "c".repeat(64) };
    f.data().v3WorkspaceRecovery = foreign;
    await expect(f.persist.call(f.plugin, f.checkpoint)).rejects.toThrow("checkpoint changed");
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.data().v3WorkspaceRecovery).toEqual(foreign);
    expect(f.plugin._v3WorkspaceRecoveryState.checkpoint).toEqual(foreign);
  });

  it("observes an after-write failure idempotently without a second metadata write", async () => {
    const f = checkpointPersistenceFixture();
    f.plugin.saveData.mockImplementationOnce(async (value: any) => {
      Object.assign(f.data(), structuredClone(value));
      throw new Error("injected after-write failure");
    });
    await expect(f.persist.call(f.plugin, f.checkpoint)).rejects.toThrow("after-write failure");
    expect(f.data().v3WorkspaceRecovery).toEqual(f.checkpoint);
    await f.persist.call(f.plugin, f.checkpoint);
    expect(f.plugin.saveData).toHaveBeenCalledOnce();
    expect(f.plugin._v3WorkspaceRecoveryState.checkpoint).toEqual(f.checkpoint);
  });

  it("settles only the matching checkpoint and preserves every unrelated plugin field", async () => {
    const f = checkpointPersistenceFixture();
    await f.persist.call(f.plugin, f.checkpoint);
    f.plugin._v3RecoveryVolatileCheckpoint = f.checkpoint;
    const before = structuredClone(f.data());
    await f.persist.call(f.plugin, null, f.checkpoint);
    delete before.v3WorkspaceRecovery;
    expect(f.data()).toEqual(before);
    expect(f.plugin._v3WorkspaceRecoveryState).toEqual({ checkpoint: null, invalid: false });
    expect(f.plugin._v3RecoveryVolatileCheckpoint).toBeNull();
  });

  it("refuses an invalid accessor checkpoint without invoking it or saving plugin data", async () => {
    const f = checkpointPersistenceFixture();
    const getter = vi.fn(() => { throw new Error("must not evaluate"); });
    const raw = Object.defineProperty({}, "v3WorkspaceRecovery", { get: getter });
    f.plugin.loadData.mockResolvedValueOnce(raw);
    await expect(f.persist.call(f.plugin, f.checkpoint)).rejects.toThrow("checkpoint changed");
    expect(getter).not.toHaveBeenCalled();
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.plugin._v3WorkspaceRecoveryState.invalid).toBe(true);
  });
});
