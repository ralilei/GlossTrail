import { describe, expect, it } from "vitest";
import { sameWorkspaceBinding, workspaceBindingPayload, workspaceBindingSnapshot } from "../src/workspace-binding";

const binding = (workspaceId: string) => ({ version: 1, workspaceId });
describe("workspace identity configuration values", () => {
  it("distinguishes absent, valid, invalid and future-version records", () => {
    expect(workspaceBindingSnapshot(null)).toMatchObject({ kind: "unbound", present: false });
    expect(workspaceBindingSnapshot({ settings: {} })).toMatchObject({ kind: "unbound", present: false });
    expect(workspaceBindingSnapshot({ v3WorkspaceBinding: binding("workspace-A") })).toMatchObject({ kind: "bound", workspaceId: "workspace-A" });
    for (const raw of [null, false, "A", [], { version: 1 }, { version: 1, workspaceId: "../A" }, { version: 1, workspaceId: "A", extra: true }]) {
      expect(workspaceBindingSnapshot({ v3WorkspaceBinding: raw })).toMatchObject({ kind: "invalid", present: true, readable: true });
    }
    expect(workspaceBindingSnapshot({ v3WorkspaceBinding: { version: 3, workspaceId: "A" } })).toMatchObject({ kind: "invalid", unsupportedVersion: true });
    expect(workspaceBindingSnapshot([])).toMatchObject({ kind: "invalid", readable: false });
  });

  it("pins the complete original value rather than an invalid classification or object key order", () => {
    const first = workspaceBindingSnapshot({ v3WorkspaceBinding: { version: 2, nested: { one: 1, two: 2 } } });
    const reordered = workspaceBindingSnapshot({ v3WorkspaceBinding: { nested: { two: 2, one: 1 }, version: 2 } });
    const changed = workspaceBindingSnapshot({ v3WorkspaceBinding: { version: 2, nested: { one: 1, two: 3 } } });
    expect(sameWorkspaceBinding(first, reordered)).toBe(true);
    expect(sameWorkspaceBinding(first, changed)).toBe(false);
    expect(sameWorkspaceBinding(workspaceBindingSnapshot({}), workspaceBindingSnapshot({ v3WorkspaceBinding: null }))).toBe(false);
  });

  it("does not retain aliases to the input record", () => {
    const raw = { version: 2, nested: { field: "before" } };
    const captured = workspaceBindingSnapshot({ v3WorkspaceBinding: raw });
    raw.nested.field = "after";
    expect(captured.raw).toEqual({ version: 2, nested: { field: "before" } });
    expect(sameWorkspaceBinding(captured, workspaceBindingSnapshot({ v3WorkspaceBinding: raw }))).toBe(false);
  });

  it("conditionally replaces only the binding and preserves fresh settings/checkpoints/unknown values", () => {
    const old = workspaceBindingSnapshot({ v3WorkspaceBinding: binding("A") });
    const fresh = { settings: { v3DataEnabled: false, unknown: "keep" }, v3WorkspaceBinding: binding("A"),
      v3WorkspaceRecovery: { opaque: "pending" }, foreign: { nested: 1 } };
    const before = structuredClone(fresh);
    const next = workspaceBindingPayload(fresh, old, "B");
    expect(next).toEqual({ ...before, v3WorkspaceBinding: { version: 2, workspaceId: "B", root: "ob-ebook" } });
    expect(fresh).toEqual(before);
    expect(() => workspaceBindingPayload({ ...fresh, v3WorkspaceBinding: binding("C") }, old, "B")).toThrow("workspace-binding-changed");
  });

  it("supports an explicitly selected repair only while the entire invalid record remains unchanged", () => {
    const fresh = { v3WorkspaceBinding: { version: 9, future: { value: "old" } } };
    const original = workspaceBindingSnapshot(fresh);
    expect(workspaceBindingPayload(fresh, original, "B")).toEqual({ v3WorkspaceBinding: { version: 2, workspaceId: "B", root: "ob-ebook" } });
    expect(() => workspaceBindingPayload({ v3WorkspaceBinding: { version: 9, future: { value: "new" } } }, original, "B"))
      .toThrow("workspace-binding-changed");
    expect(() => workspaceBindingPayload(fresh, original, "../bad")).toThrow("invalid-workspace-identity");
  });
});
