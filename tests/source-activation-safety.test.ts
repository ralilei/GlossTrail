import { describe, expect, it } from "vitest";
import { createDomainError, type OperationContext } from "../src/data/contracts";
import type { SourceImport } from "../src/data/reader-data-contracts";
import { artifactRootForPath, isJsonStagingRoot, V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const encoder = new TextEncoder();
const active = "ob-ebook/library/import.epub";
const sourceBytes = encoder.encode("source persistence fixture, not an EPUB parser fixture");
const foreignBytes = encoder.encode("externally changed bytes");
const marker = { kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1,
  workspaceId: "source-safety", createdAt: "2026-10-26T00:00:00.000Z" };
const input: SourceImport = { source: { sourceId: "source-1", relativePath: "library/import.epub", format: "epub" },
  metadata: { title: "Import", authors: [], format: "epub" }, bytes: sourceBytes };

async function fixture() {
  const vault = new G3MemoryVault();
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map((relative) => `${V3_ROOT}/${relative}`)]) vault.dirs.add(path);
  vault.files.set(V3_MARKER, encoder.encode(JSON.stringify(marker)));
  const controller = new AbortController();
  const context: OperationContext = { operationId: crypto.randomUUID(), generation: 0, signal: controller.signal };
  const store = new V3WorkspaceStore(vault);
  expect((await store.validateOrInitialize(context)).ok).toBe(true);
  vault.calls.length = 0;
  return { vault, store, context, controller };
}

function expectBytes(vault: G3MemoryVault, path: string, expected: Uint8Array) {
  expect(Array.from(vault.files.get(path) ?? [])).toEqual(Array.from(expected));
}

function expectNoDisposal(vault: G3MemoryVault) {
  expect(vault.calls.some((call) => ["cleanup", "delete", "write"].includes(call.method))).toBe(false);
}
function isSourceStagePath(path: string) {
  const root = artifactRootForPath(path);
  return !!root && isJsonStagingRoot(root);
}

describe("G5 source activation ownership", () => {
  it("never moves a foreign active source on failed activation readback", async () => {
    const { vault, store, context } = await fixture();
    vault.hook = (call, phase) => {
      if (call.method === "rename" && call.next === active && phase === "after") vault.files.set(active, foreignBytes.slice());
    };
    const result = await store.stageSource(input, context);
    expectBytes(vault, active, foreignBytes);
    expect(result).toMatchObject({ ok: false, error: { code: "partial", retryable: false, cause: { verifiedCommitted: false } } });
    expect(vault.calls.filter((call) => call.method === "rename")).toHaveLength(1);
    expectNoDisposal(vault);
  });

  it.each(["error", "throw"])("retains active bytes when independent readback reports %s", async (mode) => {
    const { vault, store, context } = await fixture();
    const cause = new Error("injected active read failure");
    vault.hook = (call, phase) => {
      if (call.method === "read" && call.path === active && phase === "before") {
        if (mode === "throw") throw cause;
        return createDomainError("failed", { cause });
      }
    };
    const result = await store.stageSource(input, context);
    expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { path: active, verifiedCommitted: false,
      stage: expect.stringMatching(/^ob-ebook\/workspace\/artifacts\/ob-ebook-staging-/), staged: expect.stringContaining("/library/import.epub") } } });
    expectBytes(vault, active, sourceBytes);
    expect(vault.calls.filter((call) => call.method === "rename")).toHaveLength(1);
    expectNoDisposal(vault);
  });

  it.each(["before", "after"] as const)("reports rename errors and throws %s dispatch outcome without rollback", async (phase) => {
    for (const mode of ["error", "throw"]) {
      const { vault, store, context } = await fixture();
      const cause = new Error("injected rename failure");
      vault.hook = (call, currentPhase) => {
        if (call.method === "rename" && call.next === active && currentPhase === phase) {
          if (mode === "throw") throw cause;
          return createDomainError("failed", { cause });
        }
      };
      expect(await store.stageSource(input, context)).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false } } });
      const moved = vault.calls.find((call) => call.method === "rename")!;
      expectBytes(vault, phase === "before" ? moved.path : active, sourceBytes);
      expect(vault.files.has(phase === "before" ? active : moved.path)).toBe(false);
      expect(vault.calls.filter((call) => call.method === "rename")).toHaveLength(1);
      expectNoDisposal(vault);
    }
  });

  it.each(["foreign.md", "library/foreign.epub", "library/import.epub", "foreign-folder"])("retains %s inserted into the source stage after activation", async (relative) => {
    const { vault, store, context } = await fixture();
    let foreignPath = "";
    vault.hook = (call, phase) => {
      if (call.method === "rename" && call.next === active && phase === "after") {
        foreignPath = `${artifactRootForPath(call.path)!}/${relative}`;
        if (relative === "foreign-folder") vault.dirs.add(foreignPath);
        else vault.files.set(foreignPath, foreignBytes.slice());
      }
    };
    const result = await store.stageSource(input, context);
    expectBytes(vault, active, sourceBytes);
    if (relative === "foreign-folder") expect(vault.dirs.has(foreignPath)).toBe(true);
    else expectBytes(vault, foreignPath, foreignBytes);
    expect(result).toMatchObject({ ok: true, value: { cleanup: { status: "retained", path: artifactRootForPath(foreignPath) } } });
    expectNoDisposal(vault);
  });

  it("preserves a foreign arrival during final readback, without a list-to-trash race", async () => {
    const { vault, store, context } = await fixture();
    let stage = "";
    vault.hook = (call, phase) => {
      if (call.method === "rename" && call.next === active) stage = artifactRootForPath(call.path)!;
      if (call.method === "read" && call.path === active && phase === "after") vault.files.set(`${stage}/library/late.epub`, foreignBytes.slice());
    };
    expect(await store.stageSource(input, context)).toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
    expectBytes(vault, `${stage}/library/late.epub`, foreignBytes);
    expectNoDisposal(vault);
  });

  it.each(["error", "throw", "mismatch"])("keeps failed staging %s outside the active library", async (mode) => {
    const { vault, store, context } = await fixture();
    vault.hook = (call, phase) => {
      if (call.method === "read" && isSourceStagePath(call.path) && phase === "before") {
        if (mode === "throw") throw new Error("injected staging read failure");
        if (mode === "error") return createDomainError("failed");
        vault.files.set(call.path, foreignBytes.slice());
      }
    };
    expect(await store.stageSource(input, context)).toMatchObject({ ok: false, error: { code: "failed" } });
    expect(vault.files.has(active)).toBe(false);
    const staged = [...vault.files.keys()].find((path) => isSourceStagePath(path))!;
    expectBytes(vault, staged, mode === "mismatch" ? foreignBytes : sourceBytes);
    expect(vault.calls.some((call) => call.method === "rename")).toBe(false);
    expectNoDisposal(vault);
  });

  it.each(["initial", "staged-read"])("does not dispatch source activation after %s cancellation", async (boundary) => {
    const { vault, store, context, controller } = await fixture();
    if (boundary === "initial") controller.abort();
    else vault.hook = (call, phase) => {
      if (call.method === "read" && isSourceStagePath(call.path) && phase === "after") controller.abort();
    };
    expect(await store.stageSource(input, context)).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(vault.files.has(active)).toBe(false);
    expect(vault.calls.some((call) => call.method === "rename")).toBe(false);
    if (boundary === "initial") expect(vault.calls).toHaveLength(0);
    expectNoDisposal(vault);
  });

  it("finishes independent source verification after a post-dispatch view abort", async () => {
    const { vault, store, context, controller } = await fixture();
    vault.hook = (call, phase) => {
      if (call.method === "rename" && call.next === active && phase === "after") controller.abort();
    };
    const committed = await store.stageSource(input, context);
    expect(committed).toMatchObject({ ok: true, value: { path: "library/import.epub", byteSize: sourceBytes.length,
      cleanup: { status: "retained", reason: "cancelled" } } });
    expect(controller.signal.aborted).toBe(true);
    expectBytes(vault, active, sourceBytes);
    const reads = vault.calls.filter((call) => call.method === "read" && call.path === active);
    // Commit readback must finish. The cancelled view has no authority to retire staging.
    expect(reads).toHaveLength(1);
    expect(vault.calls.indexOf(reads[0])).toBeGreaterThan(vault.calls.findIndex(call => call.method === "rename" && call.next === active));
    expect(reads.every(call => !call.context.signal.aborted)).toBe(true);
    expectNoDisposal(vault);
  });

  it.each(["before", "after"] as const)("refuses a changed workspace %s source activation without moving active bytes", async (boundary) => {
    const { vault, store, context } = await fixture();
    vault.hook = (call, phase) => {
      if (phase === "after" && (boundary === "before" ? call.method === "create" && call.path.endsWith(".epub")
        : call.method === "rename" && call.next === active)) {
        vault.files.set(V3_MARKER, encoder.encode(JSON.stringify({ ...marker, workspaceId: "foreign-workspace" })));
      }
    };
    expect(await store.stageSource(input, context)).toMatchObject({ ok: false, error: { code: boundary === "before" ? "security-rejected" : "partial" } });
    expect(vault.files.has(active)).toBe(boundary === "after");
    if (boundary === "after") expectBytes(vault, active, sourceBytes);
    expectNoDisposal(vault);
  });

  it("never overwrites a foreign canonical source arriving just before activation", async () => {
    const { vault, store, context } = await fixture();
    vault.hook = (call, phase) => {
      if (call.method === "rename" && call.next === active && phase === "before") vault.files.set(active, foreignBytes.slice());
    };
    expect(await store.stageSource(input, context)).toMatchObject({ ok: false, error: { code: "partial" } });
    expectBytes(vault, active, foreignBytes);
    const staged = vault.calls.find((call) => call.method === "rename")!.path;
    expectBytes(vault, staged, sourceBytes);
    expectNoDisposal(vault);
  });

  it("pins caller bytes and paths before the first await", async () => {
    const { vault, store, context } = await fixture();
    const mutable = { ...input, source: { ...input.source }, bytes: sourceBytes.slice() };
    vault.hook = (call, phase) => {
      if (call.method === "read" && call.path === V3_MARKER && phase === "before") {
        mutable.bytes.fill(0);
        mutable.source.relativePath = "library/changed.epub";
      }
    };
    expect(await store.stageSource(mutable, context)).toMatchObject({ ok: true, value: { path: "library/import.epub" } });
    expectBytes(vault, active, sourceBytes);
    expect(vault.files.has("ob-ebook/library/changed.epub")).toBe(false);
    expectNoDisposal(vault);
  });

  it("pins the explicit duplicate decision and operation context before the first await", async () => {
    const { vault, store, context } = await fixture();
    const expectedOperationId = context.operationId;
    vault.files.set("ob-ebook/library/existing.epub", sourceBytes.slice());
    const mutable: SourceImport = { ...input, duplicateDecision: "separate-copy" };
    const aborted = new AbortController(); aborted.abort();
    vault.hook = (call, phase) => {
      if (call.method === "read" && call.path === V3_MARKER && phase === "before") {
        mutable.duplicateDecision = undefined;
        context.operationId = "changed-operation";
        context.generation = 9;
        context.signal = aborted.signal;
      }
    };
    expect(await store.stageSource(mutable, context)).toMatchObject({ ok: true, operationId: expectedOperationId });
    expectBytes(vault, active, sourceBytes);
    expectBytes(vault, "ob-ebook/library/existing.epub", sourceBytes);
    for (const call of vault.calls) {
      expect(call.context).toMatchObject({ operationId: expectedOperationId, generation: 0 });
      expect(call.context.signal.aborted).toBe(false);
    }
    expectNoDisposal(vault);
  });

  it("retains only empty directory skeletons across healthy separate-copy imports, not source byte copies or trash", async () => {
    const { vault, store, context } = await fixture();
    const protectedBytes = [...vault.files].map(([path, bytes]) => [path, Array.from(bytes)] as const);
    for (let index = 0; index < 3; index++) {
      const relativePath = `library/import-${index}.epub`;
      const operation = { ...context, operationId: crypto.randomUUID() };
      expect(await store.stageSource({ ...input, source: { ...input.source, relativePath }, duplicateDecision: "separate-copy" }, operation))
        .toMatchObject({ ok: true, value: { path: relativePath, byteSize: sourceBytes.length, sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          cleanup: { status: "retained", reason: "safe-cleanup-unavailable" } } });
      expectBytes(vault, `${V3_ROOT}/${relativePath}`, sourceBytes);
    }
    const stages = [...vault.dirs].filter((path) => isSourceStagePath(path));
    expect(stages).toHaveLength(6); // Three roots, each with its empty library child.
    expect(stages.every(path => path.startsWith(`${V3_ARTIFACTS}/ob-ebook-staging-`))).toBe(true);
    expect([...vault.files.keys()].filter((path) => isSourceStagePath(path))).toEqual([]);
    for (const [path, bytes] of protectedBytes) expect(Array.from(vault.files.get(path)!)).toEqual(bytes);
    expect([...vault.files].filter(([path]) => path.startsWith(`${V3_ROOT}/library/`))
      .reduce((sum, [, bytes]) => sum + bytes.length, 0)).toBe(3 * sourceBytes.length);
    expectNoDisposal(vault);
    const restarted = new V3WorkspaceStore(vault);
    expect((await restarted.validateWorkspace(context, marker.workspaceId)).ok).toBe(true);
    expectNoDisposal(vault);
  });
});
