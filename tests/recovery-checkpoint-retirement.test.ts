import { describe, expect, it } from "vitest";
import type { Vault } from "obsidian";
import ts from "typescript";
import { captureV3ConfigurationHost, v3ConfigurationHostMethods } from "./helpers/v3-configuration-host";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
// @ts-ignore Disposable native fixture, not a production Node dependency.
import * as fsPromises from "node:fs/promises";
// @ts-ignore Disposable native fixture.
import * as nodePath from "node:path";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { artifactRootForPath, isV3ManagedPath } from "../src/data/v3-paths";
import { LEGACY_STATS_EXCHANGE } from "../src/data/workspace-artifacts";
import { NEW_LIBRARY_ROOT, normalizeWorkspaceRoot, pathsOverlap } from "../src/data/workspace-location";
import { isWorkspaceRecoveryCheckpoint, workspaceRecoveryCheckpoint } from "../src/data/reader-data-contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import type { PublicationService } from "../src/data/publication-contracts";
import { bootstrapBytes, bootstrapHash } from "../src/data/bootstrap-publication";
import { isStableId, type OperationContext, type Result } from "../src/data/contracts";
import { sameWorkspaceBinding, workspaceBindingPayload, workspaceBindingSnapshot, workspaceSetupSnapshot } from "../src/workspace-binding";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";
const ctx = (operationId = "recovery-real-owner", signal = new AbortController().signal): OperationContext => ({ operationId, generation: 0, signal });
/** The disposable disk adapter exposes folder records through `children`; the production host guard checks this SDK folder boundary. */
class FixtureTFolder {
  static [Symbol.hasInstance](node: unknown) {
    return node !== null && typeof node === "object" && typeof (node as { path?: unknown }).path === "string"
      && Array.isArray((node as { children?: unknown }).children);
  }
}
function value<T>(result: Result<T>): T { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; }
async function fixture(mode: "original-marker" | "new-identity" = "original-marker") {
  const disk = retirementDiskVault({ desktopApp: true, observedRm: true });
  for (const role of ["library", "notes", "workspace/books", "workspace/states"]) disk.mkdir(`ob-ebook/${role}`);
  const markerBytes = bootstrapBytes({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId: "recovered-identity", createdAt: "2026-11-06T00:00:00.000Z" });
  if (mode === "new-identity") {
    const bytes = bootstrapBytes("original-EPUB"), timestamp = "2026-11-06T00:00:00.000Z";
    disk.write("ob-ebook/library/a.epub", bytes);
    disk.write("ob-ebook/workspace/books/a.json", bootstrapBytes({ kind: "ob-ebook-book", schemaVersion: 1, bookId: "a", revision: 3,
      metadata: { title: "A", authors: [], format: "epub" }, source: { path: "library/a.epub", byteSize: bytes.length, sha256: await bootstrapHash(bytes) },
      note: { path: "notes/a.md", format: "reading-notes-v3" }, annotations: [], createdAt: timestamp, updatedAt: timestamp }));
    disk.write("ob-ebook/workspace/states/a.json", bootstrapBytes({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "a", revision: 4 }));
    disk.write("ob-ebook/workspace/workspace.json", bootstrapBytes("original-corrupt-marker"));
  }
  const store = new V3WorkspaceStore(disk.adapter);
  const preview = value(await store.prepareWorkspaceRecovery(mode === "new-identity" ? { mode } : { mode, markerBytes }, ctx("prepare-runtime")));
  const checkpoint = value(await store.stageWorkspaceRecovery(preview.previewId, ctx()));
  return { disk, store, checkpoint };
}

function freshAdapter(disk: ReturnType<typeof retirementDiskVault>) {
  const view = { require(id: string) {
    if (id === "node:path") return nodePath;
    if (id === "node:fs") return { promises: fsPromises };
    throw Error(`unexpected fixture module ${id}`);
  } } as unknown as Window;
  return new ObsidianVaultAdapter(disk.host as unknown as Vault, { desktopApp: true, view });
}

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function declaration(name: string) {
  const node = file.statements.find((item): item is ts.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!node) throw Error(`missing host function ${name}`); return node.getText(file);
}
function method(name: string) {
  let found: ts.MethodDeclaration | undefined;
  const visit = (node: ts.Node) => { if (ts.isMethodDeclaration(node) && node.name.getText(file) === name) found = node; else if (!found) ts.forEachChild(node, visit); };
  visit(file); if (!found) throw Error(`missing host method ${name}`); return found.getText(file).replace(name, "function");
}
function hostFixture(f: { store: V3WorkspaceStore; disk: ReturnType<typeof retirementDiskVault> }, dataRef: { value: any }, options: { failClear?: boolean; stopAfterActivation?: boolean; stopAfterClear?: boolean } = {}) {
  const { store, disk } = f, controller = new AbortController(), events: string[] = [];
  dataRef.value = { settings: { v3DataEnabled: true }, foreign: { keep: true }, ...dataRef.value };
  const appVault: any = disk.host;
  const plugin: any = { settings: { v3DataEnabled: true }, app: { vault: appVault }, _v3ExpectedWorkspaceId: null,
    _v3WorkspaceBinding: workspaceBindingSnapshot(dataRef.value),
    _refreshV3WorkspaceBoundaryViews: async () => undefined,
    _validateV3WorkspaceRecoveryRestoreHistory: async () => undefined,
    loadData: async () => { events.push("load-data"); return structuredClone(dataRef.value); },
    saveData: async (next: any) => { events.push(next.v3WorkspaceRecovery ? "save-checkpoint" : "clear-checkpoint");
      if (!next.v3WorkspaceRecovery && options.failClear) throw Error("fixture clear saveData failed"); dataRef.value = structuredClone(next); },
  };
  Object.assign(plugin, v3ConfigurationHostMethods);
  const dependencies = { captureV3ConfigurationHost, workspaceRecoveryCheckpoint, isWorkspaceRecoveryCheckpoint, isStableId, TFolder: FixtureTFolder,
    NEW_LIBRARY_ROOT, normalizeWorkspaceRoot, pathsOverlap, artifactRootForPath, isV3ManagedPath, LEGACY_STATS_EXCHANGE,
    workspaceBindingSnapshot, sameWorkspaceBinding, workspaceBindingPayload, workspaceSetupSnapshot,
    uiText: (text: string) => text, notifyV3WorkspaceRecovery: () => undefined, snapshotV3WorkspaceFailure: () => ({}),
    g2Context: (operation: string, signal: AbortSignal) => ctx(operation, signal), Notice: class {}, console: { error: () => undefined },
  };
  const helpers = ["configurationBlocksData", "v3WorkspaceRecoveryIsCurrent", "v3WorkspaceRecoveryState", "v3WorkspaceRecoverySame", "v3DiagnosticDataProperty"].map(declaration).join("\n");
  plugin._checkV3CandidateLocation = new Function(...Object.keys(dependencies), `return ${method("_checkV3CandidateLocation")};`)(...Object.values(dependencies));
  for (const name of ["_persistV3WorkspaceRecoveryCheckpoint", "_loadV3WorkspaceRecoveryState", "_observeV3WorkspaceRecoveryState"])
    plugin[name] = new Function(...Object.keys(dependencies), `${helpers}\nreturn ${method(name)};`)(...Object.values(dependencies));
  const run = new Function(...Object.keys(dependencies), `${helpers}\nreturn ${declaration("runV3WorkspaceRecovery")};`)(...Object.values(dependencies)) as (plugin: any, record: any) => Promise<boolean>;
  let finished = 0;
  const service = {
    stageWorkspaceRecovery: store.stageWorkspaceRecovery.bind(store),
    activateWorkspaceRecovery: async (...args: Parameters<V3WorkspaceStore["activateWorkspaceRecovery"]>) => {
      const result = await store.activateWorkspaceRecovery(...args); events.push("activated"); if (options.stopAfterActivation) controller.abort(); return result;
    },
    finishWorkspaceRecovery: async (...args: Parameters<V3WorkspaceStore["finishWorkspaceRecovery"]>) => {
      events.push("finish-attempt");
      expect(dataRef.value?.v3WorkspaceRecovery, JSON.stringify(dataRef.value)).toBeUndefined();
      expect(dataRef.value.v3WorkspaceBinding, JSON.stringify(dataRef.value)).toEqual({ version: 2, workspaceId: args[0].targetWorkspaceId, root: "ob-ebook" });
      expect(dataRef.value.foreign, JSON.stringify(dataRef.value)).toEqual({ keep: true });
      finished++; events.push("finish"); return store.finishWorkspaceRecovery(...args);
    },
  };
  plugin._initializeV3RuntimeBoundary = async ({ recoveryCompletion }: any) => {
    const record = plugin._v3WorkspaceRecoveryOperation, target = recoveryCompletion.targetWorkspaceId;
    const current = () => plugin._v3WorkspaceRecoveryOperation === record && !controller.signal.aborted;
    const verify = async () => {
      // The production host calls the reader-data facade, which performs read-only validation.
      // Direct default Store validation migrates a legacy marker and would invalidate its pending checkpoint.
      const validation = createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(freshAdapter(disk)), publicationService: {} as PublicationService });
      const verified = value(await validation.validateExistingWorkspace!(ctx("host-verify-target", controller.signal), target));
      expect(verified.workspaceId).toBe(target); events.push("validate-enabled-workspace");
    };
    await plugin._persistV3WorkspaceRecoveryCheckpoint(null, recoveryCompletion, { workspaceId: target,
      expected: record.expectedBinding, authorization: record, current, verify });
    if (options.stopAfterClear) controller.abort(); return true;
  };
  return { plugin, controller, events, service, run, get finished() { return finished; } };
}

describe("recovery publication and persisted-checkpoint retirement boundary", () => {
  it.each(["original-marker", "new-identity"] as const)("%s: different runtime operation IDs finish exact records only after checkpoint clear", async mode => {
    const f = await fixture(mode);
    try {
      const before = new Map(["library/a.epub", "workspace/books/a.json", "workspace/states/a.json", "workspace/workspace.json"].filter(path => f.disk.exists(`ob-ebook/${path}`)).map(path => [path, [...f.disk.read(`ob-ebook/${path}`)]]));
      const activated = value(await f.store.activateWorkspaceRecovery(f.checkpoint, ctx("activate-with-different-runtime-id")));
      expect(f.disk.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
      const finished = value(await f.store.finishWorkspaceRecovery(activated.checkpoint, ctx("finish-with-another-runtime-id")));
      expect(finished.cleanup).toMatchObject({ status: "retired", path: f.checkpoint.stageRoot });
      expect(f.disk.exists(f.checkpoint.stageRoot)).toBe(false);
      for (const stable of ["ob-ebook", "ob-ebook/workspace", "ob-ebook/workspace/artifacts"]) expect(f.disk.exists(stable)).toBe(true);
      expect(f.disk.calls.filter(call => call.method === "retire-file").map(call => call.path.split("/").pop())).toEqual(["bootstrap.json", "settled.json"]);
      if (mode === "new-identity") for (const [path, bytes] of before) expect([...f.disk.read(`${f.checkpoint.retainedRoot}/${path}`)]).toEqual(bytes);
      const count = f.disk.calls.filter(call => call.method === "retire-file").length;
      expect(value(await f.store.finishWorkspaceRecovery(activated.checkpoint, ctx("repeat-finish"))).cleanup?.status).toBe("retired");
      expect(f.disk.calls.filter(call => call.method === "retire-file")).toHaveLength(count);
    } finally { f.disk.dispose(); }
  });

  it("retains a checkpoint edited while reading the formal marker on disk", async () => {
    const f = await fixture();
    try {
      let retiring = false;
      const prepare = f.disk.adapter.prepareCompletedWorkspaceRecoveryRetirement.bind(f.disk.adapter);
      f.disk.adapter.prepareCompletedWorkspaceRecoveryRetirement = async (input, context) => {
        const lease = await prepare(input, context);
        if (lease.ok) {
          const retire = lease.value.retire.bind(lease.value);
          lease.value.retire = operation => { retiring = true; return retire(operation); };
        }
        return lease;
      };
      const activated = value(await f.store.activateWorkspaceRecovery(f.checkpoint, ctx("activate")));
      const root = f.checkpoint.stageRoot, intent = `${root}/bootstrap.json`, terminal = `${root}/settled.json`;
      const changed = bootstrapBytes("edited checkpoint");
      let edited = false, lastRead: string | undefined;
      f.disk.state.beforeSourceRead = path => {
        if (retiring && lastRead === terminal && path === "ob-ebook/workspace/workspace.json" && !edited) {
          const before = f.disk.lookup(intent);
          f.disk.write(intent, changed);
          edited = f.disk.lookup(intent) === before;
          f.disk.emit("modify", before);
        }
        lastRead = path;
      };
      const finished = value(await f.store.finishWorkspaceRecovery(activated.checkpoint, ctx("finish")));
      expect(edited).toBe(true);
      expect(f.disk.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
      expect(finished.cleanup?.status).toBe("retained");
      expect([...f.disk.read(intent)]).toEqual([...changed]);
      expect(f.disk.exists(terminal)).toBe(true);
      expect(f.disk.listenerCount()).toBe(0);
    } finally { f.disk.dispose(); }
  });

  it("G3 maintenance facade forwards checkpoint-confirmed finish", async () => {
    const f = await fixture();
    const service = createV3ReaderDataService({ workspaceStore: f.store, publicationService: {} as PublicationService });
    try {
      const activated = value(await f.store.activateWorkspaceRecovery(f.checkpoint, ctx("publish")));
      const finished = value(await service.finishWorkspaceRecovery!(activated.checkpoint, ctx("facade-finish")));
      expect(finished.cleanup).toMatchObject({ status: "retired", path: f.checkpoint.stageRoot });
      expect(f.disk.exists(f.checkpoint.stageRoot)).toBe(false);
    } finally { await service.dispose?.(); f.disk.dispose(); }
  });

  it.each(["cancelled", "same-byte-record-replacement", "foreign-arrival", "same-inode-root-replacement-during-retirement"])("%s preserves process files after publication without rollback", async fault => {
    const f = await fixture();
    try {
      const activated = value(await f.store.activateWorkspaceRecovery(f.checkpoint, ctx("publish")));
      const controller = new AbortController();
      if (fault === "cancelled") controller.abort();
      if (fault === "same-byte-record-replacement") f.disk.replaceIdentity(`${f.checkpoint.stageRoot}/bootstrap.json`, f.disk.read(`${f.checkpoint.stageRoot}/bootstrap.json`));
      if (fault === "foreign-arrival") f.disk.write(`${f.checkpoint.stageRoot}/foreign.txt`, bootstrapBytes("keep"));
      if (fault === "same-inode-root-replacement-during-retirement") {
        let replaced = false;
        f.disk.state.beforeDirectoryStat = path => {
          if (path === "ob-ebook" && !replaced) { replaced = true; f.disk.replaceDirectoryIndex(f.checkpoint.stageRoot); }
        };
      }
      const result = await f.store.finishWorkspaceRecovery(activated.checkpoint, ctx("finish", controller.signal));
      expect(result.ok ? result.value.cleanup?.status : result.error.code).toBe(fault === "cancelled" ? "cancelled" : "retained");
      expect(f.disk.exists(`${f.checkpoint.stageRoot}/bootstrap.json`)).toBe(true);
      expect(f.disk.exists(`${f.checkpoint.stageRoot}/settled.json`)).toBe(true);
      expect(f.disk.exists("ob-ebook/workspace/workspace.json")).toBe(true);
      expect(f.disk.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
    } finally { f.disk.dispose(); }
  });

  it.each([
    ["original-marker", "stop-after-publication"], ["original-marker", "clear-save-failure"],
    ["new-identity", "stop-after-publication"], ["new-identity", "clear-save-failure"],
  ] as const)("%s host %s keeps resume evidence; fresh adapter settlement never repeats a role move", async (mode, fault) => {
    const f = await fixture(mode);
    try {
      const data = { value: {} as any };
      const host = hostFixture(f, data, { stopAfterActivation: fault === "stop-after-publication", failClear: fault === "clear-save-failure" });
      const preview = value(await f.store.prepareWorkspaceRecovery({ mode: "resume", checkpoint: f.checkpoint }, ctx("first-host-preview")));
      const record: any = { controller: host.controller, service: host.service, preview, targetRoot: "ob-ebook", pinnedWorkspaceId: null, expectedBinding: workspaceBindingSnapshot(data.value), expectedCheckpoint: null,
        dispose: () => host.controller.abort() };
      host.plugin._v3WorkspaceRecoveryOperation = record;
      expect(await host.run(host.plugin, record)).toBe(false);
      expect(host.finished).toBe(0); expect(data.value.v3WorkspaceRecovery, JSON.stringify(record.error)).toEqual(f.checkpoint);
      expect(f.disk.exists(`${f.checkpoint.stageRoot}/bootstrap.json`)).toBe(true);
      expect(f.disk.exists(`${f.checkpoint.stageRoot}/settled.json`)).toBe(true);
      const moved = f.disk.calls.filter(call => call.method === "rename").length;
      const restarted = new V3WorkspaceStore(freshAdapter(f.disk));
      const resumed = value(await restarted.prepareWorkspaceRecovery({ mode: "resume", checkpoint: data.value.v3WorkspaceRecovery }, ctx("restart-preview")));
      expect(resumed.observation).toBe("target-active");
      const next = hostFixture({ store: restarted, disk: f.disk }, data);
      const retry: any = { controller: next.controller, service: next.service, preview: resumed, targetRoot: "ob-ebook", pinnedWorkspaceId: null, expectedBinding: workspaceBindingSnapshot(data.value), expectedCheckpoint: data.value.v3WorkspaceRecovery,
        dispose: () => next.controller.abort() };
      next.plugin._v3WorkspaceRecoveryOperation = retry;
      expect(await next.run(next.plugin, retry), JSON.stringify(retry.error)).toBe(true);
      expect(data.value.v3WorkspaceRecovery).toBeUndefined();
      expect(next.finished, JSON.stringify({ events: next.events, result: retry.result, checkpointVersion: retry.checkpoint?.version })).toBe(1);
      expect(next.events.indexOf("finish")).toBeGreaterThan(next.events.indexOf("clear-checkpoint"));
      expect(f.disk.calls.filter(call => call.method === "rename")).toHaveLength(moved);
      expect(f.disk.exists(f.checkpoint.stageRoot)).toBe(false);
      if (mode === "new-identity") expect([...f.disk.read(`${f.checkpoint.retainedRoot}/workspace/workspace.json`)]).toEqual([...bootstrapBytes("original-corrupt-marker")]);
    } finally { f.disk.dispose(); }
  });

  it("abort after confirmed checkpoint clear retains O without blocking normal startup", async () => {
    const f = await fixture();
    try {
      const data = { value: {} as any }, host = hostFixture(f, data, { stopAfterClear: true });
      const preview = value(await f.store.prepareWorkspaceRecovery({ mode: "resume", checkpoint: f.checkpoint }, ctx("preview")));
      const record: any = { controller: host.controller, service: host.service, preview, targetRoot: "ob-ebook", pinnedWorkspaceId: null, expectedBinding: workspaceBindingSnapshot(data.value), expectedCheckpoint: null, dispose: () => host.controller.abort() };
      host.plugin._v3WorkspaceRecoveryOperation = record;
      expect(await host.run(host.plugin, record)).toBe(false);
      expect(data.value.v3WorkspaceRecovery).toBeUndefined(); expect(host.finished).toBe(0);
      expect(f.disk.exists(`${f.checkpoint.stageRoot}/settled.json`), JSON.stringify(record.error)).toBe(true);
      expect(await new V3WorkspaceStore(freshAdapter(f.disk)).validateExistingWorkspace(ctx("normal-startup"), f.checkpoint.targetWorkspaceId)).toMatchObject({ ok: true });
    } finally { f.disk.dispose(); }
  });

  it("interrupted retirement leaves terminal-last evidence and never retries a dispatched file", async () => {
    const f = await fixture();
    try {
      const activated = value(await f.store.activateWorkspaceRecovery(f.checkpoint, ctx("publish")));
      f.disk.state.afterFile = (_path, index) => { if (index === 0) throw Error("fixture late delete error"); };
      const finished = value(await f.store.finishWorkspaceRecovery(activated.checkpoint, ctx("finish")));
      expect(finished.cleanup?.status).toBe("retained");
      expect(f.disk.exists(`${f.checkpoint.stageRoot}/bootstrap.json`)).toBe(false);
      expect(f.disk.exists(`${f.checkpoint.stageRoot}/settled.json`)).toBe(true);
      expect(f.disk.calls.filter(call => call.method === "retire-file")).toHaveLength(1);
      value(await f.store.finishWorkspaceRecovery(activated.checkpoint, ctx("repeat")));
      expect(f.disk.calls.filter(call => call.method === "retire-file")).toHaveLength(1);
      expect(await new V3WorkspaceStore(freshAdapter(f.disk)).validateExistingWorkspace(ctx("startup"), f.checkpoint.targetWorkspaceId)).toMatchObject({ ok: true });
    } finally { f.disk.dispose(); }
  });

  it("does not retire the original operation before the host clears its persisted checkpoint", async () => {
    const f = await fixture();
    try {
      const metadata = { checkpoint: f.checkpoint };
      value(await f.store.activateWorkspaceRecovery(metadata.checkpoint, ctx()));
      expect(f.disk.exists(`${f.checkpoint.stageRoot}/bootstrap.json`)).toBe(true);
      expect(f.disk.exists(`${f.checkpoint.stageRoot}/settled.json`)).toBe(true);
      expect(f.disk.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
    } finally { f.disk.dispose(); }
  });
  it("can explicitly resume a completed publication after restart while the old persisted checkpoint remains", async () => {
    const f = await fixture();
    try {
      const checkpointStillOnDisk = structuredClone(f.checkpoint);
      value(await f.store.activateWorkspaceRecovery(f.checkpoint, ctx()));
      const before = f.disk.calls.filter(call => call.method === "rename").length;
      const restarted = new V3WorkspaceStore(f.disk.adapter);
      const preview = value(await restarted.prepareWorkspaceRecovery({ mode: "resume", checkpoint: checkpointStillOnDisk }, ctx("fresh-explicit-resume")));
      expect(preview).toMatchObject({ canCommit: true, observation: "target-active" });
      const confirmed = value(await restarted.stageWorkspaceRecovery(preview.previewId, ctx("fresh-resume-stage")));
      expect(await restarted.activateWorkspaceRecovery(confirmed, ctx("fresh-resume-settle"))).toMatchObject({ ok: true });
      expect(f.disk.calls.filter(call => call.method === "rename")).toHaveLength(before);
    } finally { f.disk.dispose(); }
  });
});
