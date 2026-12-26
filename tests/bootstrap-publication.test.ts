import { describe, expect, it } from "vitest";
import { BOOTSTRAP_ROLES, bootstrapBytes, captureBootstrapPublication, captureBootstrapRoles, checkReadingStatsRoleVacancy, ensureBootstrapContainers, logicalEmptyBootstrapTarget,
  observeBootstrapPublication, prepareBootstrapSlots, publishBootstrapRoles, type BootstrapIntent } from "../src/data/bootstrap-publication";
import { READING_STATS_ARTIFACT_PATH } from "../src/data/reading-stats-artifact";
import { createDomainError, type OperationContext, type Result } from "../src/data/contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { BootstrapVault as G3MemoryVault } from "./helpers/bootstrap-vault";

const id = "123e4567-e89b-12d3-a456-426614174092";
const candidate = `ob-ebook/workspace/artifacts/ob-ebook-staging-${id}`;
const retained = `ob-ebook/workspace/artifacts/retained-${id}`;
const context = (signal = new AbortController().signal): OperationContext => ({ operationId: "bootstrap-test", generation: 1, signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; }
function tree(vault: G3MemoryVault, root: string, full: boolean) {
  for (const directory of ["", "library", "notes", "workspace", "workspace/books", "workspace/states"]) vault.dirs.add(directory ? `${root}/${directory}` : root);
  vault.files.set(`${root}/workspace/workspace.json`, bootstrapBytes({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: full ? "old" : "new", createdAt: "2026-11-06T00:00:00.000Z" }));
  if (full) for (const file of ["library/a.epub", "notes/a.md", "workspace/books/a.json", "workspace/states/a.json"]) vault.files.set(`${root}/${file}`, bootstrapBytes({ retained: file }));
}
async function fixture(mode: BootstrapIntent["mode"], initialMask = 0) {
  const vault = new G3MemoryVault();
  value(await ensureBootstrapContainers(vault, context()));
  if (mode === "new-identity" || mode === "marker-only") tree(vault, "ob-ebook", true);
  if (mode !== "new-identity") vault.files.delete("ob-ebook/workspace/workspace.json");
  if (mode === "empty") for (let index = 0; index < 4; index++) if (initialMask & (1 << index)) vault.dirs.add(`ob-ebook/${BOOTSTRAP_ROLES[index]}`);
  const initial = value(await captureBootstrapRoles(vault, "ob-ebook", context()));
  if (mode === "marker-only") {
    vault.dirs.add(candidate); vault.dirs.add(`${candidate}/workspace`);
    vault.files.set(`${candidate}/workspace/workspace.json`, bootstrapBytes({ marker: "new" }));
  } else tree(vault, candidate, mode === "new-identity");
  const target = value(await captureBootstrapRoles(vault, candidate, context()));
  if (mode === "marker-only") for (const role of BOOTSTRAP_ROLES.slice(0, 4)) target[role] = initial[role];
  const intent: BootstrapIntent = { kind: "workspace-role-publication", version: 1, operationId: id, mode, workspaceId: "new", candidateRoot: candidate,
    initial, target, ...(mode === "new-identity" ? { retainedRoot: retained } : {}) };
  value(await prepareBootstrapSlots(vault, intent, context()));
  return { vault, intent };
}
const renames = (vault: G3MemoryVault) => vault.calls.filter(call => call.method === "rename");

describe("finite marker-last bootstrap publication", () => {
  it.each(Array.from({ length: 16 }, (_, mask) => mask))("accepts exact initial empty-folder mask %i without confusing published empties", async mask => {
    const { vault, intent } = await fixture("empty", mask);
    expect(value(await observeBootstrapPublication(vault, intent, context())).prefix).toBe(0);
    value(await publishBootstrapRoles(vault, intent, context()));
    expect(renames(vault).slice(-5).map(call => call.next)).toEqual(BOOTSTRAP_ROLES.map(role => `ob-ebook/${role}`));
    expect(renames(vault).some(call => ["ob-ebook", "ob-ebook/workspace", "ob-ebook/workspace/artifacts"].includes(call.path))).toBe(false);
    for (let index = 0; index < 4; index++) expect(vault.dirs.has(`${candidate}/reserved-empty/${BOOTSTRAP_ROLES[index]}`)).toBe(!!(mask & (1 << index)));
    expect(value(await observeBootstrapPublication(vault, intent, context())).complete).toBe(true);
  });

  for (const mode of ["empty", "new-identity"] as const) {
    const count = mode === "empty" ? 9 : 10;
    for (let boundary = 0; boundary < count; boundary++) {
      it.each(["before-error", "after-error", "after-throw", "after-abort"] as const)(`${mode} boundary ${boundary}: %s stops successors and allows only fresh continuation`, async fault => {
        const { vault, intent } = await fixture(mode, 15), controller = new AbortController();
        let seen = 0;
        vault.hook = (call, phase) => {
          if (call.method !== "rename" || phase !== (fault === "before-error" ? "before" : "after")) return;
          if (seen++ !== boundary) return;
          if (fault === "after-throw") throw Error("fixture late throw");
          if (fault === "after-abort") { controller.abort(); return; }
          return createDomainError("failed", { message: "fixture dispatch failure" });
        };
        const result = await publishBootstrapRoles(vault, intent, context(controller.signal));
        expect(renames(vault)).toHaveLength(boundary + 1);
        const observed = value(await observeBootstrapPublication(vault, intent, context()));
        expect(observed.prefix).toBe(fault === "before-error" ? boundary : boundary + 1);
        expect(result.ok).toBe(observed.complete);
        vault.hook = undefined;
        if (!observed.complete) {
          const before = renames(vault).length;
          expect(await publishBootstrapRoles(vault, intent, context(), "0".repeat(64))).toMatchObject({ ok: false });
          expect(renames(vault)).toHaveLength(before);
          value(await publishBootstrapRoles(vault, intent, context(), observed.observationDigest));
        }
        expect(value(await observeBootstrapPublication(vault, intent, context())).complete).toBe(true);
        if (mode === "new-identity") {
          // The explicit continuation may dispatch a previously refused (never moved) slot once.
          const moved = renames(vault).filter((_call, index) => fault !== "before-error" || index !== boundary);
          expect(moved.slice(0, 5).map(call => call.next)).toEqual(["workspace/workspace.json", ...BOOTSTRAP_ROLES.slice(0, 4)].map(role => `${retained}/${role}`));
          expect(moved.slice(5).map(call => call.next)).toEqual(BOOTSTRAP_ROLES.map(role => `ob-ebook/${role}`));
        }
      });
    }
  }

  it.each(["duplicate", "both-missing", "non-prefix", "unknown", "reserved-arrival"] as const)("rejects %s rather than repairing or choosing a copy", async fault => {
    const { vault, intent } = await fixture("empty", 15);
    if (fault === "duplicate") vault.dirs.add(`${candidate}/reserved-empty/library`);
    if (fault === "both-missing") { vault.dirs.delete(`${candidate}/library`); vault.dirs.delete("ob-ebook/library"); }
    if (fault === "non-prefix") { vault.dirs.delete(`${candidate}/notes`); vault.dirs.delete("ob-ebook/notes"); vault.dirs.add(`${candidate}/reserved-empty/notes`); }
    if (fault === "unknown") vault.files.set(`${candidate}/unexpected`, bootstrapBytes("foreign"));
    if (fault === "reserved-arrival") {
      value(await vault.rename("ob-ebook/library", `${candidate}/reserved-empty/library`, context()));
      vault.files.set(`${candidate}/reserved-empty/library/foreign.epub`, bootstrapBytes("foreign"));
    }
    const before = renames(vault).length;
    expect(await publishBootstrapRoles(vault, intent, context())).toMatchObject({ ok: false });
    expect(renames(vault)).toHaveLength(before);
  });

  it("preserves four old payload roles without dispatching a missing old marker", async () => {
    const { vault, intent } = await fixture("new-identity");
    const markerRole = BOOTSTRAP_ROLES[4];
    vault.files.delete(`ob-ebook/${markerRole}`);
    intent.initial[markerRole] = null;
    expect(value(await observeBootstrapPublication(vault, intent, context()))).toMatchObject({
      prefix: 0, total: 9, complete: false, sourcePreserved: false,
    });
    value(await publishBootstrapRoles(vault, intent, context()));
    expect(renames(vault).map(call => call.next)).toEqual([
      ...BOOTSTRAP_ROLES.slice(0, 4).map(role => `${retained}/${role}`),
      ...BOOTSTRAP_ROLES.map(role => `ob-ebook/${role}`),
    ]);
  });

  it("rejects a listed statistics slot without an extra exact-exists dispatch", async () => {
    const { vault } = await fixture("empty");
    const path = `ob-ebook/${READING_STATS_ARTIFACT_PATH}`;
    vault.dirs.add(path);
    vault.hook = (call, phase) => {
      if (phase === "before" && call.method === "exists" && call.path === path) return createDomainError("failed");
    };
    expect(await checkReadingStatsRoleVacancy(vault, context())).toMatchObject({
      ok: false, error: { code: "conflict", message: "publication requires a vacant reading statistics role" },
    });
    expect(vault.calls.some(call => call.method === "exists" && call.path === path)).toBe(false);
  });

  it("preserves support bytes in place and does not include them in P", async () => {
    const { vault, intent } = await fixture("new-identity");
    const path = "ob-ebook/workspace/artifacts/old-support/unknown";
    vault.dirs.add("ob-ebook/workspace/artifacts/old-support"); vault.files.set(path, bootstrapBytes("support"));
    value(await publishBootstrapRoles(vault, intent, context()));
    expect(vault.files.get(path)).toEqual(bootstrapBytes("support"));
    expect([...vault.files.keys()].some(member => member.startsWith(`${retained}/workspace/artifacts`))).toBe(false);
  });

  it("marker-only moves no formal data roles and refuses a late payload edit", async () => {
    const { vault, intent } = await fixture("marker-only");
    value(await publishBootstrapRoles(vault, intent, context()));
    expect(renames(vault).map(call => call.next)).toEqual(["ob-ebook/workspace/workspace.json"]);
    const changed = await fixture("marker-only");
    changed.vault.files.set("ob-ebook/library/a.epub", bootstrapBytes("changed"));
    expect(await publishBootstrapRoles(changed.vault, changed.intent, context())).toMatchObject({ ok: false });
    expect(renames(changed.vault)).toHaveLength(0);
  });

  it.each(["candidate-role", "source-role", "candidate-child", "source-child", "stable-parent"])("rejects same-byte %s SDK replacement after fresh capture", async fault => {
    const { vault, intent } = await fixture("new-identity");
    const captured = value(await captureBootstrapPublication(vault, intent, context()));
    const path = fault === "candidate-role" ? `${candidate}/library` : fault === "source-role" ? "ob-ebook/library"
      : fault === "candidate-child" ? `${candidate}/library/a.epub` : fault === "source-child" ? "ob-ebook/library/a.epub" : "ob-ebook/workspace";
    vault.replaceSdkObject(path);
    expect(value(await observeBootstrapPublication(vault, intent, context())).observationDigest).toBe(captured.observation.observationDigest);
    expect(await publishBootstrapRoles(vault, intent, context(), captured.observation.observationDigest, [], captured.witness)).toMatchObject({ ok: false });
    expect(renames(vault)).toHaveLength(0);
  });

  it("same-byte member replacement after one move stops successors and poisons the old lease", async () => {
    const { vault, intent } = await fixture("new-identity");
    const captured = value(await captureBootstrapPublication(vault, intent, context())); let changed = false;
    vault.hook = (call, phase) => { if (!changed && call.method === "rename" && phase === "after") { changed = true; vault.replaceSdkObject(`${candidate}/library/a.epub`); } };
    expect(await publishBootstrapRoles(vault, intent, context(), captured.observation.observationDigest, [], captured.witness)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(renames(vault)).toHaveLength(1);
    expect(await captured.witness.verify(context())).toMatchObject({ ok: false });
  });

  it("a late same-byte marker replacement is not claimed as this operation's completed dispatch", async () => {
    const { vault, intent } = await fixture("empty");
    vault.hook = (call, phase) => {
      if (call.method === "rename" && call.next === "ob-ebook/workspace/workspace.json" && phase === "after") {
        vault.replaceSdkObject("ob-ebook/workspace/workspace.json"); return createDomainError("failed");
      }
    };
    expect(await publishBootstrapRoles(vault, intent, context())).toMatchObject({ ok: false, error: { code: "partial" } });
    // Content-only observation is deliberately not enough to claim the original SDK object commit.
    expect(value(await observeBootstrapPublication(vault, intent, context())).complete).toBe(true);
    expect(renames(vault)).toHaveLength(5);
  });

  it("missing witness capability never falls back to digest-only publication", async () => {
    const { vault, intent } = await fixture("empty");
    Object.defineProperty(vault, "captureBootstrapPublicationWitness", { value: undefined });
    expect(await publishBootstrapRoles(vault, intent, context())).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(renames(vault)).toHaveLength(0);
  });

  it("logical emptiness ignores only support, not unknown formal members or occupied marker", async () => {
    const { vault } = await fixture("empty", 15);
    expect(await logicalEmptyBootstrapTarget(vault, context())).toMatchObject({ ok: true });
    vault.files.set("ob-ebook/unknown", bootstrapBytes("foreign"));
    expect(await logicalEmptyBootstrapTarget(vault, context())).toMatchObject({ ok: false });
  });
});

describe("workspace init uses one persisted identity and explicit continuation", () => {
  it.each([0, 15])("publishes marker last with stable containers and initial mask %i", async mask => {
    const vault = new G3MemoryVault();
    if (mask) { vault.dirs.add("ob-ebook"); vault.dirs.add("ob-ebook/workspace"); for (const role of BOOTSTRAP_ROLES.slice(0, 4)) vault.dirs.add(`ob-ebook/${role}`); }
    const initialized = value(await new V3WorkspaceStore(vault).validateOrInitialize(context()));
    expect(initialized.workspaceId).toBeTypeOf("string");
    expect(renames(vault).slice(-5).map(call => call.next)).toEqual(BOOTSTRAP_ROLES.map(role => `ob-ebook/${role}`));
    expect(renames(vault).some(call => ["ob-ebook", "ob-ebook/workspace", "ob-ebook/workspace/artifacts"].includes(call.path))).toBe(false);
    value(await new V3WorkspaceStore(vault).validateExistingWorkspace(context()));
  });

  it("does not adopt an initially empty formal folder replaced during candidate preparation", async () => {
    const vault = new G3MemoryVault();
    for (const path of ["ob-ebook", "ob-ebook/workspace", "ob-ebook/library"]) vault.dirs.add(path);
    let replaced = false;
    vault.hook = (call, phase) => {
      if (!replaced && call.method === "create" && call.path.endsWith("/workspace/workspace.json") && phase === "after") {
        replaced = true; vault.replaceSdkObject("ob-ebook/library");
      }
    };
    expect(await new V3WorkspaceStore(vault).validateOrInitialize(context())).toMatchObject({ ok: false });
    expect(replaced).toBe(true); expect(renames(vault)).toHaveLength(0);
    expect(vault.dirs.has("ob-ebook/library")).toBe(true);
  });

  it("interruption does not create another identity; restart continuation is explicit and one-shot", async () => {
    const vault = new G3MemoryVault(); let tripped = false;
    vault.hook = (call, phase) => { if (!tripped && call.method === "rename" && phase === "after") { tripped = true; return createDomainError("failed"); } };
    expect(await new V3WorkspaceStore(vault).validateOrInitialize(context())).toMatchObject({ ok: false, error: { code: "partial" } });
    const root = [...vault.files.keys()].find(path => path.endsWith("/bootstrap.json"))!.slice(0, -"/bootstrap.json".length);
    const intent = JSON.parse(new TextDecoder().decode(vault.files.get(`${root}/bootstrap.json`)));
    vault.hook = undefined;
    const fresh = new V3WorkspaceStore(vault);
    expect(await fresh.validateOrInitialize(context())).toMatchObject({ ok: false });
    const preview = value(await fresh.previewWorkspaceInitializationContinuation(root, context()));
    const committed = value(await fresh.continueWorkspaceInitialization(preview.previewId as string, context()));
    expect(committed.workspaceId).toBe(intent.workspaceId);
    expect(await fresh.continueWorkspaceInitialization(preview.previewId as string, context())).toMatchObject({ ok: false });
  });
});
