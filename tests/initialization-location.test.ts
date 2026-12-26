import { describe, expect, it } from "vitest";
import { BootstrapVault } from "./helpers/bootstrap-vault";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import type { Result, OperationContext } from "../src/data/contracts";
const context = (): OperationContext => ({ operationId: "initialization-location", generation: 1, signal: new AbortController().signal });
function take<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value; }
import { createWorkspacePaths, artifactRootForPath, artifactBasename } from "../src/data/v3-paths";
import { normalizeWorkspaceRoot, pathsOverlap } from "../src/data/workspace-location";
import { workspaceBindingSnapshot, workspaceBindingPayload, workspaceSetupSnapshot, workspaceSetupPayload } from "../src/workspace-binding";

const operationId = "b687b8d9-fcf2-4cf4-a338-88b589b84e56";
describe("initialization location control boundaries", () => {
  it.each(["阅读资料/ob-ebook", "Books/My Reading", "Books/part[1]"])("captures the entire root %s and rejects the default/foreign root", root => {
    const paths = createWorkspacePaths(root), marker = `${root}/workspace/workspace.json`;
    expect(paths.V3_ROOT).toBe(root);
    expect(paths.v3VaultPath("library/book.epub")).toBe(`${root}/library/book.epub`);
    expect(paths.validateV3PhysicalPath(marker)).toBeNull();
    expect(paths.validateV3PhysicalPath("ob-ebook/workspace/workspace.json")).not.toBeNull();
    expect(paths.validateV3PhysicalPath(`${root}2/workspace/workspace.json`)).not.toBeNull();
    expect(paths.pattern(/^library\/[^/]+\.epub$/).test(`${root}/library/book.epub`)).toBe(true);
    expect(paths.pattern(/^library\/[^/]+\.epub$/).test(`${root}2/library/book.epub`)).toBe(false);
    const stage = paths.internalArtifactRoot(`ob-ebook-staging-${operationId}`);
    expect(artifactRootForPath(`${stage}/bootstrap.json`)).toBe(stage);
    expect(artifactBasename(stage)).toBe(`ob-ebook-staging-${operationId}`);
    expect(paths.validateV3PhysicalPath(`${stage}/bootstrap.json`)).toBeNull();
  });
  it.each(["阅读资料/ob-ebook", "Books/My Reading"])("creates, drops all store state and validates the same custom root %s", async root => {
    const vault = new BootstrapVault(root);
    vault.dirs.add(root.slice(0, root.lastIndexOf("/")));
    const first = take(await new V3WorkspaceStore(vault).validateOrInitialize(context(), true));
    expect(vault.files.has(`${root}/workspace/workspace.json`)).toBe(true);
    expect([...vault.files.keys(), ...vault.dirs].some(path => path === "ob-ebook" || path.startsWith("ob-ebook/"))).toBe(false);
    const fresh = new BootstrapVault(root);
    for (const [path, bytes] of vault.files) fresh.files.set(path, bytes.slice());
    for (const path of vault.dirs) fresh.dirs.add(path);
    const checked = take(await new V3WorkspaceStore(fresh).validateExistingWorkspace(context(), first.workspaceId as string));
    expect(checked.workspaceId).toBe(first.workspaceId);
    expect(fresh.calls.some(call => ["create", "mkdir", "rename", "write", "delete"].includes(call.method))).toBe(false);
  });
  it("normalizes only user separators and rejects unsafe categories", () => {
    expect(normalizeWorkspaceRoot("Books\\My Reading")).toBe("Books/My Reading");
    for (const input of ["", ".", "..", "Books/../A", "/tmp/A", "C:\\A", "\\\\server\\A", "https://example.org/A", "Books//A"]) {
      expect(() => normalizeWorkspaceRoot(input), input).toThrow();
    }
    expect(pathsOverlap("Books/A", "Books/AB")).toBe(false);
    expect(pathsOverlap("Books/A", "Books/A/B")).toBe(true);
  });
  it("interprets only the exact historical v1 as the default location", () => {
    expect(workspaceBindingSnapshot({ v3WorkspaceBinding: { version: 1, workspaceId: "A" } })).toMatchObject({ kind: "bound", root: "ob-ebook" });
    for (const binding of [{ version: 1, workspaceId: "A", root: "Books/A" }, { version: 2, workspaceId: "A" },
      { version: 2, workspaceId: "A", root: "../A" }, { version: 3, workspaceId: "A", root: "Books/A" }]) {
      expect(workspaceBindingSnapshot({ v3WorkspaceBinding: binding })).toMatchObject({ kind: "invalid" });
      expect(workspaceBindingSnapshot({ v3WorkspaceBinding: binding }).root).toBeUndefined();
    }
  });
  it("commits root and identity together while preserving unrelated configuration", () => {
    const before = { foreign: { keep: true }, v3WorkspaceBinding: { version: 1, workspaceId: "A" } }, expected = workspaceBindingSnapshot(before);
    expect(workspaceBindingPayload(before, expected, "B", "阅读资料/My Reading")).toEqual({ foreign: { keep: true },
      v3WorkspaceBinding: { version: 2, workspaceId: "B", root: "阅读资料/My Reading" } });
    expect(() => workspaceBindingPayload({ ...before, v3WorkspaceBinding: { version: 2, workspaceId: "A", root: "Elsewhere" } }, expected, "B", "Books/B")).toThrow("workspace-binding-changed");
  });
  it("keeps one exact setup locator without granting replacement or clearing foreign duties", () => {
    const before = { v3WorkspaceRecovery: { foreign: true }, settings: { v3DataEnabled: true } };
    const locator = { version: 1 as const, kind: "empty-workspace" as const, root: "Books/B", operationId };
    const next = workspaceSetupPayload(before, workspaceSetupSnapshot(before), locator);
    expect(next.v3WorkspaceRecovery).toEqual(before.v3WorkspaceRecovery);
    expect(workspaceSetupSnapshot(next)).toMatchObject({ kind: "pending", locator });
    expect(() => workspaceSetupPayload(next, workspaceSetupSnapshot(before), { ...locator, root: "Books/C" })).toThrow("workspace-setup-changed");
    expect(workspaceSetupPayload(next, workspaceSetupSnapshot(next), null)).toEqual(before);
    expect(workspaceSetupSnapshot({ v3WorkspaceSetup: { ...locator, version: 2 } }).kind).toBe("invalid");
  });
});
