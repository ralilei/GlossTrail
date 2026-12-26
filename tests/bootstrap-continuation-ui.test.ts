import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult } from "../src/data/contracts";
import { V3_ARTIFACTS } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { getBackupRestoreTaskState, mountBackupRestoreSettings } from "../src/backup-restore-ui.js";

const root = `${V3_ARTIFACTS}/ob-ebook-restore-activation-dddddddd-dddd-4ddd-8ddd-dddddddddddd`;
const stageRoot = `${V3_ARTIFACTS}/ob-ebook-staging-restore-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee`;
function fixture() {
  const dom = new JSDOM("<!doctype html><body></body>"), vault = new G3MemoryVault();
  vault.files.set(`${root}/activation.json`, new TextEncoder().encode(JSON.stringify({ version: 3, stageRoot, manifestSha256: "a".repeat(64) })));
  const proceed = vi.fn(async (_request: unknown, context: { operationId: string }) => errorResult(context.operationId, createDomainError("cancelled")));
  const settle = vi.fn();
  const plugin: any = { app: { vault: {} }, settings: { v3DataEnabled: true, language: "en" }, _dataDisposed: false,
    _v3RuntimeState: { enabled: false, reason: "not-wired" },
    _v3RestoreActivationInspection: { blocked: true, records: [{ root, stageRoot, status: "pending", continuable: true }] },
    _continueV3RestoreActivationFromSettings: proceed, _settleV3RestoreActivationFromSettings: settle };
  const inspect = vi.fn(async (context: { operationId: string }) => {
    const fresh = { ...plugin._v3RestoreActivationInspection,
      records: plugin._v3RestoreActivationInspection.records.map((record: any) => ({ ...record })) };
    plugin._v3RestoreActivationInspection = fresh;
    return okResult(context.operationId, fresh);
  });
  plugin._inspectV3RestoreActivations = inspect;
  const mounted = mountBackupRestoreSettings(plugin, dom.window.document.body, {
    vaultAdapter: () => vault, createContext: (operationId: string, signal: AbortSignal) => ({ operationId, generation: 0, signal }),
    runAction: (action: () => Promise<void>) => { void action(); },
  });
  return { dom, vault, plugin, inspect, proceed, settle, mounted };
}
async function waitFor(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error("continuation UI did not settle");
}

describe("explicit restore continuation UI", () => {
  it("requires Review and a successful fresh inspection before Continue; it never settles or replays the source", async () => {
    const f = fixture();
    try {
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
      expect(f.dom.window.document.querySelector(".obe-v3-restore-continue")).toBeNull();
      const review = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-original-inspect")!;
      expect(review).not.toBeNull(); expect(review.disabled).toBe(false); review.click();
      await waitFor(() => f.inspect.mock.calls.length === 1 && getBackupRestoreTaskState(f.plugin).operation === null
        && getBackupRestoreTaskState(f.plugin).lastResult?.kind === "restore-original-preview"
        && getBackupRestoreTaskState(f.plugin).lastResult?.outcome === "completed");
      expect(f.dom.window.document.querySelector(".obe-v3-restore-original-inspect")).not.toBeNull();
      const button = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-continue")!;
      expect(button).not.toBeNull(); expect(button.disabled).toBe(false); button.click();
      await waitFor(() => f.proceed.mock.calls.length === 1 && !getBackupRestoreTaskState(f.plugin).operation);
      expect(f.inspect).toHaveBeenCalledOnce();
      // Review captures mount-local display evidence; Continue independently re-reads the original intent.
      expect(f.vault.calls.filter(call => call.method === "read").map(call => call.path)).toEqual([`${root}/activation.json`, `${root}/activation.json`]);
      expect(f.proceed).toHaveBeenCalledWith({ root, manifestSha256: "a".repeat(64) }, expect.anything(), expect.any(Function), true);
      expect(f.settle).not.toHaveBeenCalled();
      expect(getBackupRestoreTaskState(f.plugin).lastResult).toMatchObject({ kind: "continue-restore", outcome: "cancelled" });
      expect(f.vault.calls.filter(call => ["create", "mkdir", "write", "rename", "delete"].includes(call.method))).toEqual([]);
    } finally { f.mounted.dispose(); f.dom.window.close(); }
  });
  it("does not reuse the inspected Continue button after its activation snapshot is replaced", async () => {
    const f = fixture();
    try {
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
      expect(f.dom.window.document.querySelector(".obe-v3-restore-continue")).toBeNull();
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-original-inspect")!.click();
      await waitFor(() => f.inspect.mock.calls.length === 1 && getBackupRestoreTaskState(f.plugin).operation === null
        && getBackupRestoreTaskState(f.plugin).lastResult?.kind === "restore-original-preview"
        && getBackupRestoreTaskState(f.plugin).lastResult?.outcome === "completed");
      const button = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-continue")!;
      expect(button).not.toBeNull();
      const inspectionReads = f.vault.calls.filter(call => call.method === "read").map(call => call.path);
      expect(inspectionReads).toEqual([`${root}/activation.json`]);
      expect(f.vault.calls.filter(call => ["create", "mkdir", "write", "rename", "delete"].includes(call.method))).toEqual([]);
      f.plugin._v3RestoreActivationInspection = { ...f.plugin._v3RestoreActivationInspection,
        records: f.plugin._v3RestoreActivationInspection.records.map((record: any) => ({ ...record })) };
      button.click(); await Promise.resolve();
      expect(f.inspect).toHaveBeenCalledOnce();
      expect(f.proceed).not.toHaveBeenCalled(); expect(f.settle).not.toHaveBeenCalled();
      expect(f.vault.calls.filter(call => call.method === "read").map(call => call.path)).toEqual(inspectionReads);
      expect(f.vault.calls.filter(call => ["create", "mkdir", "write", "rename", "delete"].includes(call.method))).toEqual([]);
    } finally { f.mounted.dispose(); f.dom.window.close(); }
  });
});
