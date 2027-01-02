import { describe, expect, it } from "vitest";
import type { Vault } from "obsidian";
// @ts-ignore Node modules are confined to the disposable SDK fixture.
import * as fs from "node:fs/promises";
// @ts-ignore Node modules are confined to the disposable SDK fixture.
import * as path from "node:path";
import { bootstrapBytes, bootstrapHash } from "../src/data/bootstrap-publication";
import { createDomainError, errorResult, type OperationContext, type Result } from "../src/data/contracts";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { READING_STATS_ARTIFACT_PATH } from "../src/data/reading-stats-artifact";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";
import { captureLegacyWorkspaceMarker } from "../src/data/workspace-artifacts-bootstrap";
import type { WorkspaceRecoveryCheckpoint } from "../src/data/reader-data-contracts";

const setupId = "123e4567-e89b-12d3-a456-426614174092";
const stage = `${V3_ARTIFACTS}/ob-ebook-staging-${setupId}`;
const date = "2026-11-06T00:00:00.000Z";
const marker = bootstrapBytes({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "historical-identity", createdAt: date });
const ctx = (operationId = "bootstrap-business", signal = new AbortController().signal): OperationContext => ({ operationId, generation: 0, signal });
const fix = () => retirementDiskVault({ desktopApp: true, observedRm: true });
type Disk = ReturnType<typeof fix>;
function take<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}
function fresh(disk: Disk, operationId?: string) {
  const view = { require(id: string) { if (id === "node:fs") return { promises: fs }; if (id === "node:path") return path; throw Error(id); } } as unknown as Window;
  return new V3WorkspaceStore(new ObsidianVaultAdapter(disk.host as unknown as Vault, { desktopApp: true, view }), undefined, { operationId });
}
function formal(disk: Disk) { for (const member of V3_DIRECTORIES) disk.mkdir(`${V3_ROOT}/${member}`); }
function changes(disk: Disk) { return disk.calls.filter(call => ["mkdir", "create", "rename", "write", "delete", "retire-file", "rmdir", "native-rmdir", "trash", "trash-local"].includes(call.method)); }
function renames(disk: Disk) { return changes(disk).filter(call => call.method === "rename").map(call => call.path); }
function deleted(disk: Disk) { return changes(disk).filter(call => call.method === "retire-file").map(call => call.path); }
async function bookSource(disk: Disk) {
  const epub = bootstrapBytes("old EPUB exact bytes"), originalMarker = bootstrapBytes("damaged original marker bytes");
  const document = bootstrapBytes({ kind: "ob-ebook-book", schemaVersion: 1, bookId: "a", revision: 3,
    metadata: { title: "A", authors: [], format: "epub" }, source: { path: "library/a.epub", byteSize: epub.length, sha256: await bootstrapHash(epub) },
    note: { path: "notes/a.md", format: "reading-notes-v3" }, annotations: [], createdAt: date, updatedAt: date });
  const bytes = new Map([["library/a.epub", epub], ["workspace/books/a.json", document], ["workspace/workspace.json", originalMarker],
    ["workspace/states/a.json", bootstrapBytes({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "a", revision: 4 })]]);
  for (const [relative, raw] of bytes) disk.write(`${V3_ROOT}/${relative}`, raw);
  return bytes;
}

describe("workspace-init fixed slots on disposable SDK disk", () => {
  it("recognizes an original nested reading statistics role in a Bootstrap witness", async () => {
    const disk = fix();
    try {
      disk.mkdir(V3_ARTIFACTS);
      const adapter = new ObsidianVaultAdapter(disk.host as unknown as Vault);
      const context = ctx();
      const stats = `${stage}/${READING_STATS_ARTIFACT_PATH}`;
      for (const path of [stage, `${stage}/workspace`, `${stage}/workspace/artifacts`, stats, `${stats}/group-1`]) {
        take(await adapter.mkdir(path, context));
      }
      const request = { mode: "empty", candidateRoot: stage, readingStats: true } as const;
      const witness = take(await adapter.captureBootstrapPublicationWitness(request, context));
      witness.release();
      disk.replaceDirectoryIndex(`${stats}/group-1`);
      expect(await adapter.captureBootstrapPublicationWitness(request, context)).toMatchObject({
        ok: false, error: { code: "conflict", message: "original bootstrap role folder was replaced" },
      });
      expect(renames(disk)).toEqual([]);
    } finally { disk.dispose(); }
  });

  it("keeps initialization busy until the existing marker path finishes validating", async () => {
    const disk = fix();
    try {
      formal(disk);
      disk.write(V3_MARKER, bootstrapBytes({
        kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 3,
        bookNoteOwnership: "markdown-id-v1", workspaceId: "existing-identity", createdAt: date,
      }));
      const initialChanges = changes(disk);
      let entered!: () => void, resume!: () => void;
      const reachedMarker = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { resume = resolve; });
      const read = disk.host.readBinary.bind(disk.host);
      let held = false;
      disk.host.readBinary = async file => {
        if (file.path === V3_MARKER && !held) {
          held = true;
          entered();
          await gate;
        }
        return read(file);
      };
      const store = new V3WorkspaceStore(disk.adapter);
      const first = store.validateOrInitialize(ctx("existing-first"));
      try {
        await Promise.race([reachedMarker, first.then(() => { throw new Error("fixture did not reach its marker read"); })]);
        expect(await store.validateOrInitialize(ctx("existing-second"))).toMatchObject({
          ok: false, error: { code: "conflict", message: "another workspace bootstrap is in progress" },
        });
      } finally { resume(); await first; }
      expect(take(await first).workspaceId).toBe("existing-identity");
      expect(changes(disk)).toEqual(initialChanges);
    } finally { disk.dispose(); }
  });
  it("publishes four formal directories then the marker and leaves no process bytes or trash without a host checkpoint", async () => {
    const disk = fix();
    try {
      const result = take(await new V3WorkspaceStore(disk.adapter).validateOrInitialize(ctx(), true));
      expect(result.cleanup).toMatchObject({ status: "retired" });
      const root = deleted(disk)[0].slice(0, -"/bootstrap.json".length);
      expect(renames(disk)).toEqual(["library", "notes", "workspace/books", "workspace/states", "workspace/workspace.json"].map(relative => `${root}/${relative}`));
      expect(deleted(disk)).toEqual([`${root}/bootstrap.json`, `${root}/settled.json`]);
      expect(disk.exists(root)).toBe(false);
      expect(disk.measure()).toEqual({ directories: 7, bytes: disk.read(V3_MARKER).length, trashBytes: 0 });
      expect(take(await fresh(disk).validateExistingWorkspace(ctx(), String(result.workspaceId), "read-only")).workspaceId).toBe(result.workspaceId);
    } finally { disk.dispose(); }
  });

  it("retains the selected operation until the host phase, rejects wrong locator and clears reserved empty roles only", async () => {
    const disk = fix();
    try {
      formal(disk);
      const store = new V3WorkspaceStore(disk.adapter, undefined, { operationId: setupId }), context = ctx();
      const result = take(await store.validateOrInitialize(context, true));
      const locator = { root: V3_ROOT, operationId: setupId, workspaceId: String(result.workspaceId) };
      expect(result.cleanup).toMatchObject({ status: "retained", reason: "host-checkpoint-not-cleared" });
      expect(renames(disk)).toEqual([
        ...["library", "notes", "workspace/books", "workspace/states"].map(relative => `${V3_ROOT}/${relative}`),
        ...["library", "notes", "workspace/books", "workspace/states", "workspace/workspace.json"].map(relative => `${stage}/${relative}`),
      ]);
      expect(deleted(disk)).toEqual([]);
      for (const different of [{ root: "other/workspace" }, { operationId: crypto.randomUUID() }, { workspaceId: "unrelated" }]) {
        expect(await store.finishWorkspaceInitialization({ ...locator, ...different }, context)).toMatchObject({ ok: false });
      }
      expect(deleted(disk)).toEqual([]);
      expect(take(await store.finishWorkspaceInitialization(locator, context)).cleanup).toEqual({ status: "retired", path: stage });
      expect(disk.exists(stage)).toBe(false);
      expect(disk.measure()).toEqual({ directories: 7, bytes: disk.read(V3_MARKER).length, trashBytes: 0 });
    } finally { disk.dispose(); }
  });

  it("late cancelled initialization stops at the exact prefix; rebuilt explicit continuation keeps the original ID and cannot renew cleanup ownership", async () => {
    const disk = fix();
    try {
      const controller = new AbortController(), rename = disk.host.rename;
      disk.host.rename = async (file, next) => { await rename(file, next); controller.abort(); };
      const result = await new V3WorkspaceStore(disk.adapter, undefined, { operationId: setupId }).validateOrInitialize(ctx("init", controller.signal), true);
      expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(renames(disk)).toEqual([`${stage}/library`]);
      expect(disk.exists(V3_MARKER)).toBe(false);
      const intent = JSON.parse(new TextDecoder().decode(disk.read(`${stage}/bootstrap.json`)));
      disk.host.rename = rename;
      const rebuilt = fresh(disk, setupId), preview = take(await rebuilt.previewWorkspaceInitializationContinuation(stage, ctx("preview")));
      expect(preview).toMatchObject({ workspaceId: intent.workspaceId, complete: false, prefix: 1, total: 5 });
      const done = take(await rebuilt.continueWorkspaceInitialization(String(preview.previewId), ctx("confirmed")));
      expect(done).toMatchObject({ workspaceId: intent.workspaceId, cleanup: { status: "retained", reason: "host-checkpoint-not-cleared" } });
      expect(renames(disk)).toHaveLength(5);
      expect(renames(disk).at(-1)).toBe(`${stage}/workspace/workspace.json`);
      // A fresh adapter has no original create witness, even with a valid locator and bytes.
      expect(take(await rebuilt.finishWorkspaceInitialization({ root: V3_ROOT, operationId: setupId, workspaceId: intent.workspaceId }, ctx("finish"))).cleanup)
        .toMatchObject({ status: "retained" });
      expect(deleted(disk)).toEqual([]);
      expect(disk.exists(`${stage}/settled.json`)).toBe(true);
    } finally { disk.dispose(); }
  });

  it.each(["candidate-replaced", "process-replaced", "backup-collision", "foreign-workspace"])("cannot publish a selected initialization with %s", async fault => {
    const disk = fix();
    try {
      const rename = disk.host.rename;
      disk.host.rename = async () => { throw Error("before SDK move"); };
      await new V3WorkspaceStore(disk.adapter, undefined, { operationId: setupId }).validateOrInitialize(ctx());
      disk.host.rename = rename;
      if (fault === "backup-collision") disk.mkdir(`${V3_ARTIFACTS}/ob-ebook-restore-activation-${setupId}`);
      const restarted = fresh(disk, setupId);
      const preview = await restarted.previewWorkspaceInitializationContinuation(fault === "foreign-workspace" ? `other/workspace/artifacts/ob-ebook-staging-${setupId}` : stage, ctx());
      if (fault === "backup-collision" || fault === "foreign-workspace") expect(preview).toMatchObject({ ok: false });
      else {
        const file = fault === "candidate-replaced" ? `${stage}/workspace/workspace.json` : `${stage}/bootstrap.json`;
        disk.replaceIdentity(file, disk.read(file));
        expect(await restarted.continueWorkspaceInitialization(String(take(preview).previewId), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
      }
      expect(disk.exists(V3_MARKER)).toBe(false);
      expect(renames(disk)).toEqual([]);
      expect(disk.exists(`${stage}/bootstrap.json`)).toBe(true);
      expect(deleted(disk)).toEqual([]);
    } finally { disk.dispose(); }
  });

  it("creates the terminal on explicit continuation of a verified completed prefix, without repeating any role moves", async () => {
    const disk = fix();
    try {
      const create = disk.host.createBinary;
      disk.host.createBinary = async (name, bytes) => {
        if (name === `${stage}/settled.json`) throw Error("terminal write interrupted before dispatch");
        return create(name, bytes);
      };
      const store = new V3WorkspaceStore(disk.adapter, undefined, { operationId: setupId });
      expect(await store.validateOrInitialize(ctx(), true)).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(renames(disk)).toHaveLength(5);
      expect(disk.exists(V3_MARKER)).toBe(true);
      expect(disk.exists(`${stage}/settled.json`)).toBe(false);
      expect(deleted(disk)).toEqual([]);
      disk.host.createBinary = create;
      const restarted = fresh(disk, setupId), preview = take(await restarted.previewWorkspaceInitializationContinuation(stage, ctx("restart-preview")));
      expect(preview).toMatchObject({ complete: true, prefix: 5, total: 5 });
      expect(take(await restarted.continueWorkspaceInitialization(String(preview.previewId), ctx("restart-approve"))).workspaceId).toBe(preview.workspaceId);
      expect(renames(disk)).toHaveLength(5);
      expect(disk.exists(`${stage}/settled.json`)).toBe(true);
      expect(deleted(disk)).toEqual([]);
    } finally { disk.dispose(); }
  });

  it("Stop after the last formal move permits terminal bookkeeping but not optional process deletion", async () => {
    const disk = fix();
    try {
      const stop = new AbortController(), rename = disk.host.rename;
      disk.host.rename = async (file, next) => { await rename(file, next); if (next === V3_MARKER) stop.abort(); };
      const result = take(await new V3WorkspaceStore(disk.adapter).validateOrInitialize(ctx("init", stop.signal)));
      const root = renames(disk)[0].slice(0, -"/library".length);
      expect(stop.signal.aborted).toBe(true);
      expect(result.cleanup).toMatchObject({ status: "retained" });
      expect(deleted(disk)).toEqual([]);
      expect(disk.exists(`${root}/settled.json`)).toBe(true);
      expect(take(await fresh(disk).validateExistingWorkspace(ctx(), String(result.workspaceId), "read-only")).workspaceId).toBe(result.workspaceId);
    } finally { disk.dispose(); }
  });

  it("a failed first process delete retains terminal evidence without changing the initialized workspace", async () => {
    const disk = fix();
    try {
      disk.state.afterFile = () => { throw Error("delete moved then threw"); };
      const result = take(await new V3WorkspaceStore(disk.adapter).validateOrInitialize(ctx()));
      expect(result.cleanup).toMatchObject({ status: "retained" });
      const root = deleted(disk)[0].slice(0, -"/bootstrap.json".length);
      expect(deleted(disk)).toEqual([`${root}/bootstrap.json`]);
      expect(disk.exists(`${root}/settled.json`)).toBe(true);
      expect(take(await fresh(disk).validateExistingWorkspace(ctx(), String(result.workspaceId), "read-only")).workspaceId).toBe(result.workspaceId);
      expect(disk.measure().trashBytes).toBe(0);
    } finally { disk.dispose(); }
  });
});

describe("workspace-recovery fixed slots on disposable SDK disk", () => {
  it("pins the selected legacy marker identity before later checkpoint edits", async () => {
    const disk = fix();
    try {
      formal(disk);
      const legacyStage = `ob-ebook-staging-${setupId}`;
      const source = `${legacyStage}/workspace/workspace.json`;
      const checkpoint: WorkspaceRecoveryCheckpoint = {
        operationId: setupId, mode: "original-marker", targetWorkspaceId: "historical-identity",
        stageRoot: legacyStage, retainedRoot: `ob-ebook-staging-preserved-${setupId}`,
        sourceDigest: "a".repeat(64), targetDigest: "b".repeat(64), phase: "staged",
      };
      disk.mkdir(`${legacyStage}/workspace`);
      disk.write(source, marker);
      const transfer = take(await captureLegacyWorkspaceMarker(disk.adapter, checkpoint, ctx("choose-legacy")));
      try {
        checkpoint.targetWorkspaceId = "unrelated-later-identity";
        take(await transfer.publish(marker, ctx("publish-legacy")));
        expect([...disk.read(V3_MARKER)]).toEqual([...marker]);
        const repeated = await transfer.publish(marker, ctx("repeat-legacy"));
        expect(repeated).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(renames(disk)).toEqual([source]);
        expect(deleted(disk)).toEqual([]);
      } finally { transfer.release(); }
    } finally { disk.dispose(); }
  });

  it("marker-only stages exactly its marker, refuses foreign checkpoint scope/digest, and rechecks formal data before host cleanup", async () => {
    const disk = fix();
    try {
      formal(disk);
      const store = new V3WorkspaceStore(disk.adapter);
      const preview = take(await store.prepareWorkspaceRecovery({ mode: "original-marker", markerBytes: marker }, ctx("preview")));
      const checkpoint = take(await store.stageWorkspaceRecovery(preview.previewId, ctx("stage")));
      expect(changes(disk).filter(call => call.method === "create").map(call => call.path)).toEqual([`${checkpoint.stageRoot}/workspace/workspace.json`, `${checkpoint.stageRoot}/bootstrap.json`]);
      const restarted = fresh(disk);
      const foreign = { ...checkpoint, stageRoot: checkpoint.stageRoot.replace(V3_ROOT, "foreign"), retainedRoot: checkpoint.retainedRoot.replace(V3_ROOT, "foreign") };
      const before = changes(disk);
      expect(await restarted.prepareWorkspaceRecovery({ mode: "resume", checkpoint: foreign }, ctx())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
      expect(take(await restarted.prepareWorkspaceRecovery({ mode: "resume", checkpoint: { ...checkpoint, sourceDigest: "f".repeat(64) } }, ctx())).canCommit).toBe(false);
      expect(changes(disk)).toEqual(before);
      expect(await store.finishWorkspaceRecovery(checkpoint, ctx())).toMatchObject({ ok: false });
      const activated = take(await store.activateWorkspaceRecovery(checkpoint, ctx("activate")));
      expect(renames(disk)).toEqual([`${checkpoint.stageRoot}/workspace/workspace.json`]);
      expect([...disk.read(V3_MARKER)]).toEqual([...marker]);
      expect(deleted(disk)).toEqual([]);
      const arrival = `${V3_ROOT}/library/a.epub`;
      disk.write(arrival, bootstrapBytes("formal after the checkpoint"));
      expect(take(await store.finishWorkspaceRecovery(activated.checkpoint, ctx("host-cleared"))).cleanup).toMatchObject({ status: "retained" });
      expect(deleted(disk)).toEqual([]);
      expect(disk.exists(`${checkpoint.stageRoot}/settled.json`)).toBe(true);
      expect(disk.exists(checkpoint.retainedRoot)).toBe(false);
      expect([...disk.read(arrival)]).toEqual([...bootstrapBytes("formal after the checkpoint")]);
    } finally { disk.dispose(); }
  });

  it("new identity restarts from the observed prefix, retires only process, and keeps every original file in permanent preservation", async () => {
    const disk = fix();
    try {
      formal(disk);
      const original = await bookSource(disk), first = new V3WorkspaceStore(disk.adapter);
      const preview = take(await first.prepareWorkspaceRecovery({ mode: "new-identity" }, ctx("preview")));
      const checkpoint = take(await first.stageWorkspaceRecovery(preview.previewId, ctx("stage")));
      const rename = disk.host.rename;
      let moves = 0;
      disk.host.rename = async (file, next) => { await rename(file, next); if (++moves === 5) throw Error("late error after old workspace preservation"); };
      expect(await first.activateWorkspaceRecovery(checkpoint, ctx("activate"))).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(renames(disk)).toHaveLength(5);
      expect(disk.exists(V3_MARKER)).toBe(false);
      for (const [relative, raw] of original) expect([...disk.read(`${checkpoint.retainedRoot}/${relative}`)]).toEqual([...raw]);
      disk.host.rename = rename;
      const rebuilt = fresh(disk), resumed = take(await rebuilt.prepareWorkspaceRecovery({ mode: "resume", checkpoint }, ctx("new preview")));
      expect(resumed).toMatchObject({ canCommit: true, observation: "source-preserved", workspaceId: checkpoint.targetWorkspaceId });
      const approved = take(await rebuilt.stageWorkspaceRecovery(resumed.previewId, ctx("new confirm")));
      const activated = take(await rebuilt.activateWorkspaceRecovery(approved, ctx("new dispatch")));
      expect(renames(disk)).toEqual([
        ...["workspace/workspace.json", "library", "notes", "workspace/books", "workspace/states"].map(relative => `${V3_ROOT}/${relative}`),
        ...["library", "notes", "workspace/books", "workspace/states", "workspace/workspace.json"].map(relative => `${checkpoint.stageRoot}/${relative}`),
      ]);
      expect(deleted(disk)).toEqual([]);
      expect(take(await rebuilt.finishWorkspaceRecovery(activated.checkpoint, ctx("host independently cleared"))).cleanup).toEqual({ status: "retired", path: checkpoint.stageRoot });
      expect(deleted(disk)).toEqual([`${checkpoint.stageRoot}/bootstrap.json`, `${checkpoint.stageRoot}/settled.json`]);
      expect(disk.exists(checkpoint.stageRoot)).toBe(false);
      for (const [relative, raw] of original) expect([...disk.read(`${checkpoint.retainedRoot}/${relative}`)]).toEqual([...raw]);
      expect(take(await fresh(disk).validateExistingWorkspace(ctx(), checkpoint.targetWorkspaceId, "read-only")).workspaceId).toBe(checkpoint.targetWorkspaceId);
      expect(disk.measure().trashBytes).toBe(0);
    } finally { disk.dispose(); }
  });

  it("a mismatched SDK acknowledgement never grants publication authority", async () => {
    const disk = fix();
    try {
      formal(disk);
      const store = new V3WorkspaceStore(disk.adapter);
      const preview = take(await store.prepareWorkspaceRecovery({ mode: "original-marker", markerBytes: marker }, ctx()));
      const original = disk.adapter.create.bind(disk.adapter);
      disk.adapter.create = async (name, bytes, context) => {
        if (name.endsWith("bootstrap.json")) return errorResult("unrelated-runtime", createDomainError("failed"));
        return original(name, bytes, context);
      };
      expect(await store.stageWorkspaceRecovery(preview.previewId, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(disk.exists(V3_MARKER)).toBe(false);
      expect(renames(disk)).toEqual([]);
      expect(deleted(disk)).toEqual([]);
    } finally { disk.dispose(); }
  });
});
