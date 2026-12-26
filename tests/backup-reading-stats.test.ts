import { describe, expect, it } from "vitest";
import { activateStagedRestoreNew, continueRestoreActivation, previewRestoreActivationContinuation, stageRestoreNew } from "../src/data/backup-restore";
import { validateBackupManifest, verifyBackupPackage } from "../src/data/backup-package";
import { readingStatsArtifactPaths, READING_STATS_ARTIFACT_PATH, READING_STATS_ARTIFACT_MAX_BYTES, validateReadingStatsArtifactMember } from "../src/data/reading-stats-artifact";
import { validateSharedReadingStatsContribution, validateSharedReadingStatsControl } from "../src/data/shared-reading-stats";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { WorkspaceBootstrapArtifacts } from "../src/data/workspace-artifacts";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import type { Result } from "../src/data/contracts";
import type { CreatedBackup } from "../src/data/reader-data-contracts";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const workspaceId = "stats-workspace", createdAt = "2026-12-04T10:00:00.000Z", day = "2026-11-01";
const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", { fatal: true });
const statsRoot = readingStatsArtifactPaths(V3_ROOT).root;
const context = () => ({ operationId: crypto.randomUUID(), generation: 1, signal: new AbortController().signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result)); return result.value; }
function bytes(value: unknown) { return encoder.encode(JSON.stringify(value)); }
function frame(payload: unknown) { return encoder.encode(`  ${JSON.stringify({ workspaceId, format: "ob-ebook-stats-v1", payload }, null, 2)}\r\n`); }
const baseGoal = { currentGoalMinutes: 20, revision: 0, changes: [{ date: day, minutes: 20 }] };
const proposal = { schemaVersion: 1, groupId: "auto-v1", ownerDeviceId: "founder", revision: 0, createdOn: day, goal: baseGoal };
const goal = { ...proposal, revision: 1, goal: { currentGoalMinutes: 40, revision: 1, changes: [...baseGoal.changes, { date: "2026-12-01", minutes: 40 }] } };
const days = Object.fromEntries(Array.from({ length: 121 }, (_, i) => [new Date(Date.UTC(2026, 7, 1 + i)).toISOString().slice(0, 10), i + 0.25]));
const lane = { schemaVersion: 1, groupId: "auto-v1", deviceId: "lane", sourceId: "source", writerId: "founder", epoch: 3, revision: 1, days, withdrawn: false };
const fence = { groupId: "auto-v1", deviceId: "lane", sourceId: "source", epoch: 3 };
const records = {
  "auto-v1/founders/proposal-founder.json": frame(proposal),
  "auto-v1/founders/goal-founder.json": frame(goal),
  "auto-v1/source-lane.json": frame(lane),
  "auto-v1/epoch-3-lane.json": frame(fence),
  "manual-group/group.json": frame({ ...proposal, groupId: "manual-group" }),
};
type Disk = ReturnType<typeof retirementDiskVault>;
function write(fixture: Disk, path: string, raw: Uint8Array) { fixture.mkdir(path.slice(0, path.lastIndexOf("/"))); fixture.write(path, raw); }
function source(fixture: Disk, stats = true) {
  for (const path of V3_DIRECTORIES) fixture.mkdir(`${V3_ROOT}/${path}`);
  fixture.write(V3_MARKER, bytes({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId, createdAt }));
  if (stats) for (const [path, raw] of Object.entries(records)) write(fixture, `${statsRoot}/${path}`, raw);
  return createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(fixture.adapter), vaultAdapter: fixture.adapter,
    publicationService: {
      async inspect() { throw new Error("the statistics-only fixture has no EPUBs"); },
      async open() { throw new Error("the statistics-only fixture has no EPUBs"); },
    } });
}
function copyPackage(input: Disk, target: Disk, backup: CreatedBackup) {
  for (const path of ["backup-manifest.json", ...backup.manifest.files.map(file => file.path)]) {
    write(target, `${backup.root}/${path}`, input.read(`${backup.root}/${path}`));
  }
}
async function stage(fixture: Disk, backup: CreatedBackup) {
  return value(await stageRestoreNew({ vault: fixture.adapter }, { root: backup.root, manifestSha256: backup.manifestSha256 }, context()));
}

/** Real generation and activation against distinct private OS directories using the production adapter. */
describe("whole-library reading statistics backup and restore", () => {
  it("generates a full package and restores canonical statistics bytes and history to a fresh library", async () => {
    const input = retirementDiskVault({ desktopApp: true }), target = retirementDiskVault({ desktopApp: true });
    const service = source(input);
    try {
      value(await service.initialize(context()));
      const excluded = [
        `${V3_ARTIFACTS}/unknown-operation/secret.json`, `${statsRoot}/binding.json`,
        `${statsRoot}/auto-v1/source-lane.json.tmp`, `${statsRoot}/auto-v1/source-lane (conflicted).json`,
        `${statsRoot}/auto-v1/nested/source-other.json`,
      ];
      for (const path of excluded) write(input, path, bytes({ credential: "not a portable asset" }));
      expect(value(await service.inspectBackup!({ profile: "workspace" }, context())).files.some(file => file.kind === "reading-stats")).toBe(false);
      const backup = value(await service.createBackup!({ profile: "full" }, context()));
      expect(backup.manifest.files.filter(file => file.kind === "reading-stats").map(file => file.path)).toEqual(
        Object.keys(records).sort().map(path => `${READING_STATS_ARTIFACT_PATH}/${path}`));
      for (const path of excluded) {
        expect(input.exists(`${backup.root}/${path.slice(V3_ROOT.length + 1)}`)).toBe(false);
        expect(input.calls.some(call => call.method === "read" && call.path === path)).toBe(false);
      }
      expect(input.calls.some(call => call.path === `${V3_ARTIFACTS}/unknown-operation`)).toBe(false);
      copyPackage(input, target, backup);
      const staged = await stage(target, backup);
      expect(target.exists(statsRoot)).toBe(false);
      expect(target.exists(V3_MARKER)).toBe(false);
      const active = value(await activateStagedRestoreNew({ vault: target.adapter },
        { root: staged.root, manifestSha256: staged.manifestSha256 }, context()));
      expect(active).toMatchObject({ activated: true, workspaceId, candidateCleanup: { status: "retired" } });
      expect(target.read(V3_MARKER)).toEqual(input.read(V3_MARKER));
      const moves = target.calls.filter(call => call.method === "rename").map(call => call.path);
      expect(moves.at(-2)?.endsWith(`/${READING_STATS_ARTIFACT_PATH}`)).toBe(true);
      expect(moves.at(-1)?.endsWith("/workspace/workspace.json")).toBe(true);
      for (const [path, raw] of Object.entries(records)) {
        expect([...input.read(`${backup.root}/${READING_STATS_ARTIFACT_PATH}/${path}`)]).toEqual([...raw]);
        expect([...target.read(`${statsRoot}/${path}`)]).toEqual([...raw]);
        expect(validateReadingStatsArtifactMember(path, workspaceId, target.read(`${statsRoot}/${path}`))).toBe(true);
      }
      const restored = (path: string) => JSON.parse(decoder.decode(target.read(`${statsRoot}/${path}`))).payload;
      expect(validateSharedReadingStatsContribution(restored("auto-v1/source-lane.json"))).toEqual(lane);
      expect(validateSharedReadingStatsControl(restored("auto-v1/founders/goal-founder.json"))).toEqual(goal);
      expect(restored("auto-v1/epoch-3-lane.json")).toEqual(fence);
      // Same adapter must still be able to read the relocated nested directory identities.
      expect([...value(await target.adapter.read(`${statsRoot}/auto-v1/founders/goal-founder.json`, context()))]).toEqual([...records["auto-v1/founders/goal-founder.json"]]);
    } finally { service.dispose?.(); input.dispose(); target.dispose(); }
  }, 20_000);

  it("leaves the formal marker unpublished after a late stats rename failure and resumes only by explicit continuation", async () => {
    const input = retirementDiskVault(), target = retirementDiskVault({ desktopApp: true }), service = source(input);
    try {
      value(await service.initialize(context()));
      const backup = value(await service.createBackup!({ profile: "full" }, context()));
      copyPackage(input, target, backup);
      const staged = await stage(target, backup), activationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const deps = { vault: target.adapter, newActivationId: () => activationId };
      const rename = target.host.rename;
      target.host.rename = async (file, next) => {
        await rename(file, next);
        if (next === statsRoot) throw new Error("lost SDK reply after the directory moved");
      };
      const failed = await activateStagedRestoreNew(deps, { root: staged.root, manifestSha256: staged.manifestSha256 }, context());
      expect(failed).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(target.exists(statsRoot)).toBe(true);
      expect(target.exists(V3_MARKER)).toBe(false);
      const root = `${V3_ARTIFACTS}/ob-ebook-restore-activation-${activationId}`;
      const preview = value(await previewRestoreActivationContinuation(deps, { root, manifestSha256: backup.manifestSha256 }, context()));
      expect(preview.prefix).toBe(preview.total - 1);
      const active = value(await continueRestoreActivation(deps, preview.previewId, context()));
      expect(active.activated).toBe(true);
      expect([...target.read(`${statsRoot}/auto-v1/source-lane.json`)]).toEqual([...records["auto-v1/source-lane.json"]]);
      expect(await continueRestoreActivation(deps, preview.previewId, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    } finally { service.dispose?.(); input.dispose(); target.dispose(); }
  }, 20_000);

  it("rejects an oversized or credential-bearing canonical member instead of publishing a partial manifest", async () => {
    const input = retirementDiskVault(), service = source(input, false), path = `${statsRoot}/auto-v1/source-lane.json`;
    try {
      value(await service.initialize(context()));
      write(input, path, new Uint8Array(READING_STATS_ARTIFACT_MAX_BYTES + 1));
      expect(await service.createBackup!({ profile: "full" }, context())).toMatchObject({ ok: false });
      expect(input.calls.some(call => call.method === "read" && call.path === path)).toBe(false);
      input.write(path, frame({ ...lane, credential: "not an exportable field" }));
      expect(value(await service.inspectBackup!({ profile: "full" }, context()))).toMatchObject({
        canPackage: false, issues: expect.arrayContaining([{ path: `${READING_STATS_ARTIFACT_PATH}/auto-v1/source-lane.json`, rule: "invalid-reading-stats-member", severity: "error" }]),
      });
      expect(await service.createBackup!({ profile: "full" }, context())).toMatchObject({ ok: false });
      expect(input.calls.some(call => call.method === "create" && call.path.endsWith("/backup-manifest.json"))).toBe(false);
    } finally { service.dispose?.(); input.dispose(); }
  });

  it("rejects equal decoded JSON keys even when JSON.parse hides the overwritten data", () => {
    const path = "auto-v1/founders/proposal-founder.json", input = decoder.decode(records[path]);
    const masked = [input.replace('"workspaceId":', '"workspace\\u0049d":"private-binding", "workspaceId":'),
      input.replace('"minutes":', '"minut\\u0065s":{"private":"installation-data"}, "minutes":')];
    for (const forged of masked) {
      expect(JSON.parse(forged)).toEqual(JSON.parse(input));
      expect(validateReadingStatsArtifactMember(path, workspaceId, forged)).toBe(false);
      expect(validateReadingStatsArtifactMember(path, workspaceId, encoder.encode(forged))).toBe(false);
    }
    expect(validateReadingStatsArtifactMember(path, workspaceId, input)).toBe(true);
  });

  it("blocks new-identity recovery before creating or moving assets from the previous workspace", async () => {
    const target = retirementDiskVault(), occupied = `${statsRoot}/auto-v1/source-lane.json`, raw = records["auto-v1/source-lane.json"];
    try {
      for (const path of V3_DIRECTORIES) target.mkdir(`${V3_ROOT}/${path}`);
      write(target, occupied, raw);
      const recovery = WorkspaceBootstrapArtifacts.recovery(target.adapter, {
        operationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", mode: "new-identity", targetWorkspaceId: "replacement-workspace",
      });
      if ("code" in recovery) throw new Error("expected valid new-identity operation scope");
      expect(await recovery.pinNew(context())).toMatchObject({ ok: false, error: { code: "conflict", message: expect.stringContaining("reading statistics") } });
      expect(target.exists(recovery.root)).toBe(false);
      expect(target.exists(V3_MARKER)).toBe(false);
      expect([...target.read(occupied)]).toEqual([...raw]);
      expect(target.calls.some(call => ["mkdir", "create", "rename"].includes(call.method))).toBe(false);
    } finally { target.dispose(); }
  });

  it.each(["legacy-member", "move-receipt"] as const)("blocks full but not workspace backup while %s exists", async remaining => {
    const input = retirementDiskVault(), service = source(input, false);
    try {
      value(await service.initialize(context()));
      const legacy = `ob-ebook-reading-stats/${workspaceId}${remaining === "legacy-member" ? "/auto-v1/source-lane.json" : ".move.json"}`;
      write(input, legacy, remaining === "legacy-member" ? records["auto-v1/source-lane.json"] : bytes({ mustRemain: "unsettled" }));
      expect(await service.createBackup!({ profile: "full" }, context())).toMatchObject({ ok: false });
      expect(value(await service.inspectBackup!({ profile: "workspace" }, context())).canPackage).toBe(true);
      expect(input.exists(legacy)).toBe(true);
      expect(input.calls.some(call => call.method === "create" && call.path.endsWith("/backup-manifest.json"))).toBe(false);
    } finally { service.dispose?.(); input.dispose(); }
  });

  it("restores a legacy v1 package with no statistics entries and does not adopt statistics already in the target", async () => {
    const input = retirementDiskVault(), target = retirementDiskVault(), service = source(input, false);
    try {
      value(await service.initialize(context()));
      const backup = value(await service.createBackup!({ profile: "full" }, context()));
      expect(backup.manifest).toMatchObject({ formatVersion: 1, files: [expect.objectContaining({ kind: "marker" })] });
      const unknown = { path: "workspace/artifacts/unknown/cache.json", kind: "reading-stats", bytes: 1, sha256: "0".repeat(64) };
      expect(validateBackupManifest({ ...backup.manifest, files: [...backup.manifest.files, unknown] })).toBeUndefined();
      copyPackage(input, target, backup);
      expect(value(await verifyBackupPackage(target.adapter, backup.root, context())).manifestSha256).toBe(backup.manifestSha256);
      const staged = await stage(target, backup), request = { root: staged.root, manifestSha256: staged.manifestSha256 };
      const occupied = `${statsRoot}/auto-v1/source-lane.json`, raw = records["auto-v1/source-lane.json"];
      write(target, occupied, raw);
      expect(await activateStagedRestoreNew({ vault: target.adapter }, request, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect([...target.read(occupied)]).toEqual([...raw]);
      expect(target.exists(V3_MARKER)).toBe(false);
      const vacant = retirementDiskVault();
      try {
        copyPackage(input, vacant, backup);
        const old = await stage(vacant, backup);
        expect(value(await activateStagedRestoreNew({ vault: vacant.adapter }, { root: old.root, manifestSha256: old.manifestSha256 }, context())).activated).toBe(true);
        expect(vacant.exists(statsRoot)).toBe(false);
      } finally { vacant.dispose(); }
    } finally { service.dispose?.(); input.dispose(); target.dispose(); }
  });
});
