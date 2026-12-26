import { describe, expect, it, vi } from "vitest";
import type { VaultAdapter } from "../src/data/adapter-contracts";
import { createDomainError, errorResult, okResult, type OperationContext } from "../src/data/contracts";
import { retireSettledWorkingCopy } from "../src/data/working-copy-retirement";
import {
  artifactDiagnostic, describeArtifacts, prepareArtifactDisplay,
  type ArtifactLocation, type ArtifactSpec, type ArtifactVisibilityLease, type ArtifactVisibilityPort,
} from "../src/data/internal-artifact-tools";
import { validateV3PhysicalPath, V3_ARTIFACTS, V3_DIRECTORIES } from "../src/data/v3-paths";
import { READING_STATS_ARTIFACT_PATH } from "../src/data/reading-stats-artifact";

const id = "c620f502-9f3d-4aaf-b546-bf5fe4a4f34e";
const bookId = "c77cc6aa-640d-471d-a0f1-6e1070bfa620";
const context = (): OperationContext => ({ operationId: "artifact-tools-test", bookId, generation: 0, signal: new AbortController().signal });

describe("artifact retirement diagnostics", () => {
  it("preserves the host error without exposing its absolute path or replaying retirement", async () => {
    const root = `ob-ebook-staging-${id}`;
    const path = `${root}/notes/previous.md`;
    const bytes = new TextEncoder().encode("protected previous bytes");
    const hostError = Object.assign(new Error("rm refused /Users/private/Vault/SECRET.md"), {
      code: "ERR_FS_EISDIR", syscall: "rm", errno: 21,
    });
    const remove = vi.fn(async (_request, ctx: OperationContext) => errorResult(ctx.operationId,
      createDomainError("failed", { message: "Vault operation failed", cause: hostError })));
    const vault = {
      list: vi.fn(async (directory: string, ctx: OperationContext) => okResult(ctx.operationId,
        directory === root ? [{ path: `${root}/notes`, kind: "folder" }] : [{ path, kind: "file" }])),
      read: vi.fn(async (_path: string, ctx: OperationContext) => okResult(ctx.operationId, bytes)),
      removeSettledWorkingCopy: remove,
    } as unknown as VaultAdapter;
    const ctx = context();
    const receipt = await retireSettledWorkingCopy(vault, {
      kind: "book-notes", root, directories: [root, `${root}/notes`], files: [{ path, expectedRaw: bytes }],
    }, ctx);
    expect(receipt).toMatchObject({ cleanup: { status: "retained", reason: "failed", diagnostic: {
      kind: "book-notes", phase: "retirement", disposition: "retained", reasonCode: "failed",
      hostCode: "ERR_FS_EISDIR", hostOperation: "rm", hostErrno: 21,
    } } });
    expect(remove).toHaveBeenCalledOnce();
    expect(remove.mock.calls[0]![1]).toBe(ctx);
    expect(JSON.stringify(receipt)).not.toMatch(/Users|private|SECRET|protected previous bytes/);
    expect(vault.list).toHaveBeenCalledTimes(2);
    expect(vault.read).toHaveBeenCalledOnce();
  });
});

function layout(spec: ArtifactSpec): readonly ArtifactLocation[] {
  const result = describeArtifacts(spec);
  if (!Array.isArray(result)) throw new Error(JSON.stringify(result));
  return result;
}
const root = `${V3_ARTIFACTS}/ob-ebook-staging-${id}`;
const memberPaths = ["workspace/workspace.json", `workspace/books/${bookId}.json`, "library/test.epub", "notes/test.md"];

describe("pure existing artifact layouts", () => {
  it.each(["books", "states"] as const)("describes %s JSON without allocating an ID or granting ownership", area => {
    const random = vi.spyOn(crypto, "randomUUID");
    try {
      const [location] = layout({ kind: "json-replacement", id, area, bookId });
      expect(location).toEqual({ kind: "json-replacement", root, role: "working-copy",
        directories: [root, `${root}/workspace`, `${root}/workspace/${area}`], slots: [
          { path: `${root}/workspace/${area}/${bookId}.json`, role: "candidate" },
          { path: `${root}/workspace/${area}/${bookId}.json.old`, role: "preimage" },
        ] });
      expect(random).not.toHaveBeenCalled();
      expect(Object.keys(location!)).toEqual(["kind", "root", "role", "directories", "slots"]);
    } finally { random.mockRestore(); }
  });
  it("keeps all record generations under the same Book root without granting a whole-root lease", async () => {
    const upper = bookId.toUpperCase(), root = `vault-shelf/workspace/artifacts/ob-ebook-staging-${bookId}`;
    const prepare = vi.fn();
    for (const seq of [0, 1, 999999999]) {
      const result = describeArtifacts({ kind: "record-import", id: upper, sequence: seq }, "vault-shelf");
      if ("code" in result) throw new Error(result.message);
      const [location] = result, leaf = `${root}/${upper}.record-import${seq ? `-${seq}` : ""}`;
      expect(location).toMatchObject({ root, sharedRoot: true, role: "evidence", directories: [root],
        slots: [{ path: `${leaf}.json`, role: "checkpoint" }, { path: `${leaf}-settled.json`, role: "terminal" }] });
      expect(await prepareArtifactDisplay(location, context(), { prepare })).toMatchObject({ status: "uncertain" });
    }
    expect(prepare).not.toHaveBeenCalled();
  });
  it("limits the rename role to the old path claim, not the reverse Book slot", () => {
    const claimPath = `workspace/books/${"a".repeat(64)}.note-owner`;
    expect(layout({ kind: "note-rename-claim", id, claimPath })[0]).toMatchObject({ root, role: "evidence",
      slots: [{ path: `${root}/${claimPath}`, role: "claim" }] });
    expect(describeArtifacts({ kind: "note-rename-claim", id, claimPath: `workspace/books/${bookId}.note-book` })).toMatchObject({ code: "invalid-input" });
  });
  it.each([true, false])("describes only the direct copy slots, never the shared parent as owned (probe=%s)", withProbe => {
    const area = layout({ kind: "source-restore-copy", id, withProbe })[0], prefix = `${V3_ARTIFACTS}/ob-ebook-source-recovery-${id}`;
    expect(area).toMatchObject({ root: V3_ARTIFACTS, sharedRoot: true, directories: [], slots: [
      { path: `${prefix}.bin`, role: "candidate" }, ...(withProbe ? [{ path: `${prefix}-probe.bin`, role: "probe" }] : []),
    ] });
  });
  it.each([-1, 0.5, 1000000000])("refuses an invalid record journal sequence (%s)", sequence => {
    expect(describeArtifacts({ kind: "record-import", id, sequence })).toMatchObject({ code: "invalid-input" });
  });
  it("lists both Markdown slots without claiming both files exist", () => {
    const [location] = layout({ kind: "book-notes", id });
    expect(location!.directories).toEqual([root, `${root}/notes`]);
    expect(location!.slots).toEqual([
      { path: `${root}/notes/proposed.md`, role: "candidate" }, { path: `${root}/notes/previous.md`, role: "preimage" },
    ]);
  });
  it("keeps the standalone Store EPUB candidate separate from checkpoint evidence", () => {
    const [location] = layout({ kind: "epub-source", id, sourcePath: "library/source.epub" });
    expect(location).toEqual({ kind: "epub-source", root, role: "candidate", directories: [root, `${root}/library`],
      slots: [{ path: `${root}/library/source.epub`, role: "candidate" }] });
  });
  it.each([undefined, "library/A book.epub"])("keeps the import descriptor and optional source layout (%s)", sourcePath => {
    const [location] = layout({ kind: "epub-import", id, ...(sourcePath ? { sourcePath } : {}) });
    const stage = `${V3_ARTIFACTS}/ob-ebook-staging-import-${id}`;
    expect(location!.root).toBe(stage);
    expect(location!.directories).toEqual([stage, `${stage}/workspace`, ...(sourcePath ? [`${stage}/library`] : [])]);
    expect(location!.slots.slice(0, 3).map(slot => slot.path)).toEqual([
      `${stage}/workspace/import.json`, `${stage}/workspace/import-source.json`, `${stage}/workspace/import-settled.json`,
    ]);
    expect(location!.slots.length).toBe(sourcePath ? 4 : 3);
    if (sourcePath) expect(location!.slots.at(-1)).toEqual({ path: `${stage}/${sourcePath}`, role: "candidate" });
  });
  it("describes mixed P1 candidate/evidence without treating the root as disposable", () => {
    const [location] = layout({ kind: "asset-import", id, outputs: ["note", "book"] });
    const stage = `${V3_ARTIFACTS}/ob-ebook-asset-import-${id}`;
    expect(location!.role).toBe("evidence");
    expect(location!.directories).toEqual([stage, `${stage}/candidate`]);
    expect(location!.slots).toEqual([
      { path: `${stage}/intent.json`, role: "intent" }, { path: `${stage}/result.json`, role: "result" },
      { path: `${stage}/cleanup-complete.json`, role: "terminal" },
      { path: `${stage}/candidate/note.md`, role: "candidate" }, { path: `${stage}/candidate/book.json`, role: "candidate" },
    ]);
  });
  it("describes the old full restore stage with only payload parent directories and manifest last", () => {
    const [location] = layout({ kind: "restore-stage", id, memberPaths });
    const stage = `${V3_ARTIFACTS}/ob-ebook-staging-restore-${id}`;
    expect(location!.role).toBe("evidence");
    expect(location!.directories).toEqual([stage, `${stage}/workspace`, `${stage}/workspace/books`, `${stage}/library`, `${stage}/notes`]);
    expect(location!.slots.map(slot => slot.path)).toEqual([...memberPaths.map(path => `${stage}/${path}`), `${stage}/backup-manifest.json`]);
  });
  it.each(["staged", "direct-source"] as const)("keeps restore %s payload, evidence and reserved-empty roots separate", provenance => {
    const [candidate, evidence, empty] = layout({ kind: "restore-activation", id, provenance, memberPaths });
    expect(candidate!.root).toBe(root); expect(candidate!.role).toBe("candidate");
    expect(candidate!.directories).toEqual([root, ...V3_DIRECTORIES.map(path => `${root}/${path}`)]);
    expect(candidate!.slots.map(slot => slot.path)).toEqual(memberPaths.map(path => `${root}/${path}`));
    expect(candidate!.slots.some(slot => /backup-manifest/.test(slot.path))).toBe(false);
    expect(evidence!.root).toBe(`${V3_ARTIFACTS}/ob-ebook-restore-activation-${id}`);
    expect(evidence!.role).toBe("evidence");
    expect(evidence!.slots.map(slot => slot.role)).toEqual(provenance === "staged" ? ["activation", "settled", "terminal"] : ["activation", "settled", "manifest", "marker", "terminal"]);
    expect(evidence!.slots.find(slot => slot.role === "terminal")!.path).toBe(`${evidence!.root}/cleanup-complete.json`);
    expect(empty).toEqual({ kind: "restore-activation", root: `${V3_ARTIFACTS}/ob-ebook-empty-${id}`, role: "reserved-empty", directories: [`${V3_ARTIFACTS}/ob-ebook-empty-${id}`], slots: [] });
  });
  it("retains full-restore statistics and paired Note payload names in their declared order", () => {
    const stats = `${READING_STATS_ARTIFACT_PATH}/group/source-phone.json`;
    const owner = `workspace/books/${"a".repeat(64)}.note-owner`;
    const paired = `workspace/books/${bookId}.note-book`;
    const members = [stats, paired, owner, "workspace/workspace.json"];
    const [stage, evidence] = layout({ kind: "restore-activation", id, provenance: "direct-source", memberPaths: members });
    expect(stage!.slots).toEqual(members.map(path => ({ path: `${root}/${path}`, role: "payload" })));
    expect(stage!.directories).toEqual([...new Set([root, ...V3_DIRECTORIES.map(path => `${root}/${path}`),
      `${root}/workspace`, `${root}/workspace/artifacts`, `${root}/${READING_STATS_ARTIFACT_PATH}`, `${root}/${READING_STATS_ARTIFACT_PATH}/group`])]);
    expect(evidence!.slots.some(slot => slot.path.includes("source-phone.json"))).toBe(false);
    expect(describeArtifacts({ kind: "workspace-recovery", id, mode: "new-identity", memberPaths: members })).toMatchObject({ code: "invalid-input" });
  });
  it("describes initialization without putting internal data into the canonical target", () => {
    const [stage, empty] = layout({ kind: "workspace-init", id });
    expect(stage!.slots).toEqual([{ path: `${root}/workspace/workspace.json`, role: "marker" }]);
    expect(stage!.directories).toEqual([root, ...V3_DIRECTORIES.map(path => `${root}/${path}`)]);
    expect(empty!.root).toBe(`${V3_ARTIFACTS}/ob-ebook-empty-${id}`);
  });
  it("keeps marker-only recovery small and original-tree preservation out of default display", () => {
    const [marker] = layout({ kind: "workspace-recovery", id, mode: "original-marker" });
    expect(marker!.directories).toEqual([root, `${root}/workspace`]);
    expect(marker!.slots).toEqual([{ path: `${root}/workspace/workspace.json`, role: "marker" }]);
    const [stage, preserved] = layout({ kind: "workspace-recovery", id, mode: "new-identity", memberPaths });
    expect(stage!.slots.map(slot => slot.path)).toEqual(memberPaths.map(path => `${root}/${path}`));
    expect(preserved).toEqual({ kind: "workspace-recovery", root: `${V3_ARTIFACTS}/retained-${id}`, role: "preservation", directories: [], slots: [] });
  });
  it.each([
    null, {}, { kind: "unknown", id }, { kind: "book-notes", id, root: "ob-ebook" },
    { kind: "book-notes", id: "../escape" }, { kind: "book-notes", id: "not-a-uuid" },
    { kind: "json-replacement", id, area: "notes", bookId }, { kind: "json-replacement", id, area: "states", bookId: "a/b" },
    { kind: "asset-import", id: id.toUpperCase(), outputs: ["note"] }, { kind: "asset-import", id, outputs: ["note", "note"] },
    { kind: "asset-import", id, outputs: ["intent"] }, { kind: "asset-import", id, outputs: ["__proto__"] },
    { kind: "epub-source", id, sourcePath: "library/../a.epub" }, { kind: "epub-source", id },
    { kind: "epub-import", id, sourcePath: "notes/a.epub" }, { kind: "epub-import", id, sourcePath: "library/../a.epub" },
    { kind: "restore-stage", id, memberPaths: ["notes/a.md", "notes/a.md"] },
    { kind: "restore-stage", id, memberPaths: ["backup-manifest.json"] },
    { kind: "restore-stage", id, memberPaths: ["workspace/states/a.json.old"] },
    { kind: "restore-stage", id, memberPaths: ["workspace/books"] },
    { kind: "restore-activation", id, provenance: "unknown", memberPaths },
    { kind: "restore-activation", id, provenance: "direct-source", memberPaths: ["/Users/private/file.md"] },
    { kind: "workspace-recovery", id, mode: "original-marker", memberPaths },
    { kind: "workspace-recovery", id, mode: "new-identity" },
  ])("rejects invalid specifications without normalizing or repairing them (%j)", spec => {
    expect(describeArtifacts(spec as ArtifactSpec)).toMatchObject({ code: "invalid-input" });
  });
  it("freezes snapshots without retaining mutable member arrays", () => {
    const paths = [...memberPaths];
    const result = layout({ kind: "restore-activation", id, provenance: "direct-source", memberPaths: paths });
    paths[0] = "notes/changed.md";
    expect(result[0]!.slots[0]!.path).toBe(`${root}/workspace/workspace.json`);
    expect(() => (result as ArtifactLocation[]).pop()).toThrow();
    expect(() => (result[0]!.slots[0] as { path: string }).path = "ob-ebook/notes/foreign.md").toThrow();
    for (const location of result) for (const path of [...location.directories, ...location.slots.map(slot => slot.path)]) expect(validateV3PhysicalPath(path)).toBeNull();
  });
});

function visibilityFixture() {
  const state = { current: undefined as object | undefined, witness: undefined as object | undefined, hidden: false };
  const confirm = vi.fn(async () => state.witness && state.current === state.witness
    ? okResult("artifact-tools-test", undefined)
    : errorResult<void>("artifact-tools-test", createDomainError("conflict", { message: "creation witness changed" })));
  const release = vi.fn(async () => { state.hidden = false; });
  const lease: ArtifactVisibilityLease = { confirmCreated: confirm, release };
  const prepare = vi.fn(async (_location: ArtifactLocation, ctx: OperationContext) => {
    if (state.current) return errorResult<ArtifactVisibilityLease>(ctx.operationId, createDomainError("conflict"));
    state.hidden = true;
    return okResult(ctx.operationId, lease);
  });
  const port: ArtifactVisibilityPort = { prepare };
  const created = () => { state.witness = { path: root }; state.current = state.witness; };
  return { state, confirm, release, prepare, port, lease, created };
}

describe("optional artifact display resource", () => {
  const location = () => layout({ kind: "book-notes", id })[0]!;
  it("does not claim to hide anything without a host capability", async () => {
    const result = await prepareArtifactDisplay(location(), context());
    expect(result).toMatchObject({ status: "unsupported", diagnostic: { phase: "display-prepare", reasonCode: "unsupported" } });
    expect("confirmCreated" in result).toBe(false);
  });
  it("prepares before creation and releases exactly once without doing the create itself", async () => {
    const f = visibilityFixture(), ctx = context();
    const result = await prepareArtifactDisplay(location(), ctx, f.port);
    expect(result.status).toBe("prepared"); expect(f.state.hidden).toBe(true); expect(f.state.current).toBeUndefined();
    if (result.status !== "prepared") throw new Error("not prepared");
    f.created();
    expect(await result.confirmCreated()).toEqual({ status: "confirmed" });
    expect(await result.confirmCreated()).toEqual({ status: "confirmed" });
    expect(f.confirm).toHaveBeenCalledOnce();
    const first = result.release(), second = result.release();
    expect(first).toBe(second); expect(await first).toEqual({ status: "released" });
    expect(f.release).toHaveBeenCalledOnce(); expect(f.state.hidden).toBe(false);
    expect(f.state.current).toBe(f.state.witness);
    expect(await result.confirmCreated()).toMatchObject({ status: "uncertain", diagnostic: { reasonCode: "stale" } });
    expect(f.confirm).toHaveBeenCalledOnce();
  });
  it.each(["missing-witness", "replacement", "canonical-rename"])("revokes rather than adopts a path-only result (%s)", scenario => {
    const f = visibilityFixture();
    return prepareArtifactDisplay(location(), context(), f.port).then(async result => {
      if (result.status !== "prepared") throw new Error("not prepared");
      if (scenario !== "missing-witness") f.created();
      const replacement = { path: scenario === "canonical-rename" ? "ob-ebook/notes/book.md" : root };
      f.state.current = replacement;
      expect(await result.confirmCreated()).toMatchObject({ status: "uncertain", diagnostic: { phase: "display-confirm", reasonCode: "conflict" } });
      expect(f.state.current).toBe(replacement); expect(f.state.hidden).toBe(false); expect(f.release).toHaveBeenCalledOnce();
    });
  });
  it("refuses a pre-existing collision without acquiring a display lease", async () => {
    const f = visibilityFixture(); f.state.current = { path: root };
    expect(await prepareArtifactDisplay(location(), context(), f.port)).toMatchObject({ status: "uncertain", diagnostic: { reasonCode: "conflict" } });
    expect(f.state.hidden).toBe(false); expect(f.confirm).not.toHaveBeenCalled(); expect(f.release).not.toHaveBeenCalled();
  });
  it.each(["ob-ebook", ".trash", `ob-ebook-backup-${id}`, `ob-ebook-preservation-${id}`, `${V3_ARTIFACTS}/retained-${id}`, "/Users/private/root"])("never requests display filtering for %s", path => {
    const f = visibilityFixture();
    return prepareArtifactDisplay({ ...location(), root: path }, context(), f.port).then(result => {
      expect(result.status).toBe("uncertain"); expect(f.prepare).not.toHaveBeenCalled();
    });
  });
  it("does not treat an unsupported host or rejected preparation as prepared", async () => {
    const f = visibilityFixture();
    f.prepare.mockResolvedValueOnce(errorResult("artifact-tools-test", createDomainError("unsupported")));
    expect(await prepareArtifactDisplay(location(), context(), f.port)).toMatchObject({ status: "unsupported" });
    f.prepare.mockRejectedValueOnce(new Error("private note text /Users/private/path"));
    const result = await prepareArtifactDisplay(location(), context(), f.port);
    expect(result).toMatchObject({ status: "uncertain" }); expect(JSON.stringify(result)).not.toMatch(/private|Users|note text/);
    expect(f.release).not.toHaveBeenCalled();
  });
  it("does not call the port with cancelled or invalid contexts", async () => {
    const f = visibilityFixture(), controller = new AbortController(); controller.abort();
    expect(await prepareArtifactDisplay(location(), { ...context(), signal: controller.signal }, f.port)).toMatchObject({ status: "uncertain", diagnostic: { reasonCode: "cancelled" } });
    expect(await prepareArtifactDisplay(location(), { ...context(), generation: -1 }, f.port)).toMatchObject({ status: "uncertain" });
    expect(f.prepare).not.toHaveBeenCalled();
  });
  it("revokes preparation that completes after cancellation", async () => {
    const f = visibilityFixture(), controller = new AbortController();
    let resume!: (result: ReturnType<typeof okResult<ArtifactVisibilityLease>>) => void;
    f.prepare.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
    const pending = prepareArtifactDisplay(location(), { ...context(), signal: controller.signal }, f.port);
    controller.abort(); resume(okResult("artifact-tools-test", f.lease));
    expect(await pending).toMatchObject({ status: "uncertain", diagnostic: { reasonCode: "cancelled" } });
    expect(f.release).toHaveBeenCalledOnce(); expect(f.confirm).not.toHaveBeenCalled();
  });
  it("revokes late confirmation after release without confirming a second time", async () => {
    const f = visibilityFixture();
    let resume!: () => void;
    f.confirm.mockImplementationOnce(() => new Promise(resolve => { resume = () => resolve(okResult("artifact-tools-test", undefined)); }));
    const result = await prepareArtifactDisplay(location(), context(), f.port);
    if (result.status !== "prepared") throw new Error("not prepared");
    const confirmed = result.confirmCreated();
    await result.release(); resume();
    expect(await confirmed).toMatchObject({ status: "uncertain", diagnostic: { reasonCode: "stale" } });
    expect(f.confirm).toHaveBeenCalledOnce(); expect(f.release).toHaveBeenCalledOnce();
  });
  it("keeps cancellation during confirmation independent from any business result", async () => {
    const f = visibilityFixture(), controller = new AbortController();
    let resume!: () => void;
    f.confirm.mockImplementationOnce(() => new Promise(resolve => { resume = () => resolve(okResult("artifact-tools-test", undefined)); }));
    const result = await prepareArtifactDisplay(location(), { ...context(), signal: controller.signal }, f.port);
    if (result.status !== "prepared") throw new Error("not prepared");
    const pending = result.confirmCreated(); controller.abort(); resume();
    expect(await pending).toMatchObject({ status: "uncertain" }); expect(f.release).toHaveBeenCalledOnce();
  });
  it("keeps cancellation ahead of a foreign operation ID if checking the receipt aborts the owner", async () => {
    const f = visibilityFixture(), controller = new AbortController();
    let reads = 0;
    f.prepare.mockResolvedValueOnce({ ok: true, value: f.lease, get operationId() {
      if (++reads === 1) return "artifact-tools-test";
      controller.abort(); return "foreign";
    } });
    expect(await prepareArtifactDisplay(location(), { ...context(), signal: controller.signal }, f.port))
      .toMatchObject({ status: "uncertain", diagnostic: { phase: "display-prepare", reasonCode: "cancelled" } });
    expect(f.release).toHaveBeenCalledOnce(); expect(f.confirm).not.toHaveBeenCalled();
  });
  it("reports failed revocation rather than the cancelled preparation that triggered it", async () => {
    const f = visibilityFixture(), controller = new AbortController();
    let complete!: (result: ReturnType<typeof okResult<ArtifactVisibilityLease>>) => void;
    f.prepare.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    f.release.mockRejectedValueOnce(Object.assign(new Error("private fixture payload"), { code: "EACCES" }));
    const pending = prepareArtifactDisplay(location(), { ...context(), signal: controller.signal }, f.port);
    controller.abort(); complete(okResult("artifact-tools-test", f.lease));
    const result = await pending;
    expect(result).toMatchObject({ status: "uncertain", diagnostic: { phase: "display-release", hostCode: "EACCES" } });
    expect(JSON.stringify(result)).not.toContain("private fixture payload");
    expect(f.release).toHaveBeenCalledOnce(); expect(f.confirm).not.toHaveBeenCalled();
  });
  it("reports release failures without claiming revocation or blindly repeating it", async () => {
    const f = visibilityFixture(); f.release.mockRejectedValueOnce(Object.assign(new Error("private file content"), { code: "EACCES" }));
    const result = await prepareArtifactDisplay(location(), context(), f.port);
    if (result.status !== "prepared") throw new Error("not prepared");
    const first = result.release();
    expect(await first).toMatchObject({ status: "uncertain", diagnostic: { phase: "display-release", hostCode: "EACCES" } });
    expect(result.release()).toBe(first); expect(f.release).toHaveBeenCalledOnce();
  });
  it.each(["prepare", "confirm"])("rejects a result from another operation (%s)", async phase => {
    const f = visibilityFixture();
    if (phase === "prepare") f.prepare.mockResolvedValueOnce(okResult("different-operation", f.lease));
    else f.confirm.mockResolvedValueOnce(okResult("different-operation", undefined));
    const result = await prepareArtifactDisplay(location(), context(), f.port);
    const failure = result.status === "prepared" ? await result.confirmCreated() : result;
    expect(failure).toMatchObject({ status: "uncertain", diagnostic: { reasonCode: "conflict" } });
    expect(f.release).toHaveBeenCalledOnce();
  });
  it("revokes a usable lease even when the preparation envelope is invalid", async () => {
    const f = visibilityFixture();
    f.prepare.mockImplementationOnce(async () => { f.state.hidden = true; return okResult("", f.lease); });
    expect(await prepareArtifactDisplay(location(), context(), f.port)).toMatchObject({
      status: "uncertain", diagnostic: { phase: "display-prepare", reasonCode: "invalid-input" },
    });
    expect(f.release).toHaveBeenCalledOnce(); expect(f.state.hidden).toBe(false); expect(f.confirm).not.toHaveBeenCalled();
  });
  it("isolates throwing lease getters and revokes the already acquired rule", async () => {
    const f = visibilityFixture();
    Object.defineProperty(f.lease, "confirmCreated", { get() { throw new Error("private host getter /Users/private"); } });
    const result = await prepareArtifactDisplay(location(), context(), f.port);
    expect(result).toMatchObject({ status: "uncertain", diagnostic: { phase: "display-prepare" } });
    expect(f.release).toHaveBeenCalledOnce(); expect(f.state.hidden).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/private|Users|getter/);
  });
  it("captures bound lease methods instead of rereading changing host properties", async () => {
    const f = visibilityFixture();
    const result = await prepareArtifactDisplay(location(), context(), f.port);
    if (result.status !== "prepared") throw new Error("not prepared");
    Object.defineProperty(f.lease, "confirmCreated", { get() { throw new Error("changed confirmation getter"); } });
    Object.defineProperty(f.lease, "release", { get() { throw new Error("changed release getter"); } });
    f.created();
    expect(await result.confirmCreated()).toEqual({ status: "confirmed" });
    expect(await result.release()).toEqual({ status: "released" });
    expect(f.confirm).toHaveBeenCalledOnce(); expect(f.release).toHaveBeenCalledOnce(); expect(f.state.hidden).toBe(false);
  });
  it("captures an immutable context and layout without retaining caller-owned arrays", async () => {
    const f = visibilityFixture(), ctx = context();
    const mutable = { ...location(), directories: [root], slots: [{ path: `${root}/notes/previous.md`, role: "preimage" as const }] };
    const pending = prepareArtifactDisplay(mutable, ctx, f.port);
    ctx.operationId = "changed-after-admission"; mutable.directories.push("foreign"); mutable.slots[0]!.path = "foreign";
    const result = await pending;
    expect(f.prepare.mock.calls[0]![0].directories).toEqual([root]);
    expect(f.prepare.mock.calls[0]![0].slots[0]!.path).toBe(`${root}/notes/previous.md`);
    expect(f.prepare.mock.calls[0]![1].operationId).toBe("artifact-tools-test");
    expect(Object.isFrozen(f.prepare.mock.calls[0]![1])).toBe(true);
    if (result.status !== "prepared") throw new Error("not prepared");
    await result.release();
  });
});

describe("bounded diagnostic projection", () => {
  it("keeps the first known host cause, omits messages and handles cycles/getters", () => {
    const nested: any = Object.assign(new Error("SECRET_BODY /Users/private/a.md"), { code: "ERR_FS_EISDIR", syscall: "rm", errno: 21 });
    nested.cause = nested;
    Object.defineProperty(nested, "error", { get() { throw new Error("another secret"); } });
    const error = createDomainError("failed", { cause: { cause: nested, error: { code: "EACCES" }, observation: "same-identity-present" } });
    const result = artifactDiagnostic({ kind: "json-replacement", phase: "retirement", disposition: "retained", context: context(), path: root, error });
    expect(result).toMatchObject({ reasonCode: "failed", hostCode: "ERR_FS_EISDIR", hostOperation: "rm", hostErrno: 21, observation: "same-identity-present", relativePath: root });
    expect(JSON.stringify(result)).not.toMatch(/SECRET|private|Users|stack|message/);
    expect(Object.isFrozen(result)).toBe(true);
  });
  it("does not serialize payloads, arbitrary error fields or unsafe diagnostic paths", () => {
    const error = { message: "SECRET", stack: "SECRET", payload: new Uint8Array(1024 * 1024), path: "/Users/private", code: "private-secret", syscall: "SECRET", errno: Infinity };
    const result = artifactDiagnostic({ kind: "asset-import", phase: "inspection", disposition: "evidence-retained", path: "/Users/private/a.md", error });
    expect(result).toEqual({ kind: "asset-import", phase: "inspection", disposition: "evidence-retained" });
    expect(JSON.stringify(result).length).toBeLessThan(1024);
  });
});
