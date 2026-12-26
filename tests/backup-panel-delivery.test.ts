import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
// @ts-ignore Node-only stylesheet fixture, not a real browser geometry check.
import { readFileSync } from "node:fs";
import { disposeBackupRestoreTaskState, getBackupRestoreTaskState, mountBackupRestoreSettings } from "../src/backup-restore-ui.js";
import { okResult } from "../src/data/contracts";
import { exportBackupArchiveToTarget } from "../src/data/backup-transfer";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import type { PublicationService } from "../src/data/publication-contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { isBackupRoot, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { memoryBackupFilePicker } from "./helpers/backup-file-target";

function context() { return { operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal }; }
async function fixture(kind: "chosen-file" | "system-share", options: {
  onWrite?: (chunk: Uint8Array) => Promise<void>;
  onShare?: (file: File) => Promise<"shared" | "cancelled">;
} = {}) {
  const dom = new JSDOM("<!doctype html><body></body>"), vault = new G3MemoryVault();
  const style = dom.window.document.createElement("style");
  style.textContent = readFileSync("styles.css", "utf8"); dom.window.document.head.append(style);
  const workspaceId = "panel-delivery-library";
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map(directory => `${V3_ROOT}/${directory}`)]) vault.dirs.add(path);
  vault.files.set(V3_MARKER, new TextEncoder().encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
    schemaVersion: 1, workspaceId, createdAt: "2026-11-09T12:00:00.000Z" })));
  const publication = { inspectBytes: async (_bytes: Uint8Array, _format: "epub", operation: { operationId: string }) =>
    okResult(operation.operationId, { title: "Panel delivery fixture", authors: [], format: "epub" as const }) } as unknown as PublicationService;
  const service = createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(vault), vaultAdapter: vault, publicationService: publication });
  const initialized = await service.initialize(context()); if (!initialized.ok) throw initialized.error;
  const imported = await service.importBook({ bytes: new TextEncoder().encode("disposable synthetic EPUB"), fileName: "panel.epub" }, context());
  if (!imported.ok || imported.value.kind !== "imported") throw new Error("Failed to initialize the disposable panel fixture");
  const target = { app: { vault: {} }, settings: { v3DataEnabled: true, language: "en" }, _dataDisposed: false,
    _v3WorkspaceId: workspaceId, _v3ExpectedWorkspaceId: workspaceId,
    _v3RuntimeState: { enabled: true, application: { readerDataService: service } } };
  const picker = memoryBackupFilePicker({ kind, onWrite: options.onWrite, onShare: options.onShare });
  const dependencies = { runAction: (action: () => Promise<void>) => { void action(); }, vaultAdapter: () => vault,
    chooseBackupFileTarget: picker.choose, getBackupFileTargetCapability: async () => kind };
  let mounted = mountBackupRestoreSettings(target, dom.window.document.body, dependencies);
  return { dom, vault, target, picker, service, bookId: imported.value.bookId, get mounted() { return mounted; },
    remount(overrides: Record<string, unknown> = {}) {
      mounted.dispose(); dom.window.document.body.replaceChildren();
      mounted = mountBackupRestoreSettings(target, dom.window.document.body, { ...dependencies, ...overrides });
    },
    close() { mounted.dispose(); disposeBackupRestoreTaskState(target); service.dispose?.(); dom.window.close(); } };
}

async function waitBackup(f: Awaited<ReturnType<typeof fixture>>) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const snapshot = getBackupRestoreTaskState(f.target);
    if (!snapshot.operation && snapshot.lastBusinessResult?.kind === "create") {
      expect(snapshot.lastBusinessResult.outcome).toBe("completed"); return;
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("Backup fixture did not settle");
}

function expectReadableChrome(f: Awaited<ReturnType<typeof fixture>>) {
  const doc = f.dom.window.document, panel = doc.querySelector<HTMLElement>(".obe-v3-backup-restore")!;
  const statebar = panel.querySelector<HTMLElement>(".obe-v3-backup-statebar")!;
  const text = statebar.querySelector<HTMLElement>(".obe-v3-backup-statebar-text")!;
  const details = statebar.querySelector<HTMLButtonElement>("button")!;
  expect(panel.hasAttribute("data-obe-backup-compact")).toBe(false);
  expect(statebar.parentElement).toBe(panel);
  expect(statebar.hidden).toBe(false); expect(text.textContent).not.toBe("");
  expect([".obe-v3-backup-header", ".obe-v3-backup-statebar", ".obe-v3-backup-workflows", ".obe-v3-backup-body",
    ".obe-v3-backup-maintenance-bar", ".obe-v3-backup-footer"].every(selector =>
      panel.querySelector<HTMLElement>(selector)?.parentElement === panel)).toBe(true);
  // These full-stylesheet cascade checks are simulated in jsdom, not Native flex or viewport measurements.
  expect(f.dom.window.getComputedStyle(details).width).toBe("auto");
  expect(f.dom.window.getComputedStyle(details).flexShrink).toBe("0");
  expect(f.dom.window.getComputedStyle(statebar).flexWrap).toBe("wrap");
  expect(f.dom.window.getComputedStyle(text).flexBasis).toBe("12rem");
  for (const button of Array.from(panel.querySelectorAll(".obe-v3-backup-header > button, .obe-v3-backup-footer > button"))) {
    expect(f.dom.window.getComputedStyle(button).width).toBe("auto");
    expect(f.dom.window.getComputedStyle(button).maxWidth).toBe("100%");
  }
  details.click(); expect(panel.querySelector<HTMLDetailsElement>(".obe-v3-backup-task")!.open).toBe(true);
}

async function sourceArchive() {
  const source = await fixture("chosen-file");
  try {
    source.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click(); await waitBackup(source);
    expect(source.picker.targets[0]!.finish).toHaveBeenCalledOnce();
    return source.picker.targets[0]!.bytes();
  } finally { source.close(); }
}

describe("backup panel delivery facts", () => {
  it.each(["same book", "reading data", "changed profile", "whole library", "other book", "other workspace",
    "replaced service", "new Vault", "expired card", "expired during click", "stale share button", "changed after creation"] as const)(
    "rechecks handoff authority for both the inline and details buttons (%s)", async phase => {
      const f = await fixture("system-share"), doc = f.dom.window.document;
      const book = { bookId: f.bookId, workspaceId: f.target._v3WorkspaceId, title: "Panel book" };
      const card = { backupBook: book };
      const inline = () => doc.querySelector<HTMLButtonElement>(".obe-v3-backup-delivery .obe-v3-backup-save-file");
      let current = true;
      const changeProfile = () => {
        const profile = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-profile")!;
        profile.value = "workspace";
        profile.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
      };
      try {
        if (phase !== "whole library" && phase !== "stale share button") f.remount(card);
        if (phase === "reading data") changeProfile();
        doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
        await waitBackup(f);
        const target = f.picker.targets[0]!;
        const bytes = target.bytes();
        expect(bytes.byteLength).toBeGreaterThan(0);
        expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({
          delivery: "prepared", profile: phase === "reading data" ? "workspace" : "full",
          workspaceId: book.workspaceId, sourceFiles: phase === "reading data" ? 0 : 1,
        });
        const original = inline()!;
        expect(original.disabled).toBe(false);
        if (phase === "stale share button") {
          changeProfile();
          original.click();
          expect(target.share).not.toHaveBeenCalled();
          expect(inline()).toBeNull();
          // History still names the original profile and permits a separate, explicit handoff.
          const details = doc.querySelector<HTMLButtonElement>(".obe-v3-backup-task .obe-v3-backup-save-file")!;
          expect(details.disabled).toBe(false);
          expect(doc.querySelector(".obe-v3-backup-task")?.textContent).toContain("Books and reading data (recommended)");
          details.click();
          expect(target.share).toHaveBeenCalledOnce();
          return;
        }
        if (phase === "other workspace") f.target._v3WorkspaceId = "another-panel-library";
        if (phase === "replaced service") f.target._v3RuntimeState.application.readerDataService = Object.create(f.service);
        if (phase === "new Vault") f.target.app.vault = {};
        if (phase === "expired card") current = false;
        const restricted = ["reading data", "changed profile", "whole library"].includes(phase);
        f.remount({
          backupBook: { ...book, readingDataOnly: restricted, workspaceId: f.target._v3WorkspaceId,
            bookId: phase === "other book" ? "different-book" : book.bookId },
          isBookTargetCurrent: () => current,
        });
        original.click();
        expect(target.share).not.toHaveBeenCalled();
        const allowed = ["same book", "reading data"].includes(phase);
        const deferred = ["expired during click", "changed after creation"].includes(phase);
        if (allowed || deferred) expect(inline()?.disabled).toBe(false);
        if (phase === "expired during click") current = false;
        if (phase === "changed after creation") f.target._v3RuntimeState.enabled = false;
        const buttons = Array.from(doc.querySelectorAll<HTMLButtonElement>(".obe-v3-backup-save-file")).filter(item => !item.disabled);
        for (const action of buttons) action.click();
        expect(target.share).toHaveBeenCalledTimes(allowed ? 1 : 0);
        if (!allowed && !deferred) expect(buttons).toHaveLength(0);
        if (!allowed) {
          expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain(target.fileName);
          expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({ delivery: "prepared" });
        }
        expect(target.bytes()).toEqual(bytes);
        expect(f.picker.choose).toHaveBeenCalledOnce();
      } finally { f.close(); }
    },
  );

  it.each(["before dispatch", "during picker", "during write"] as const)(
    "stops a ZIP when the active Vault changes %s", async phase => {
      const f = await fixture("chosen-file", { onWrite: async () => {
        if (phase === "during write") f.target.app.vault = {};
      } });
      try {
        f.remount({
          runAction: async (action: () => Promise<void>) => {
            if (phase === "before dispatch") f.target.app.vault = {};
            await action();
          },
          chooseBackupFileTarget: async (name: string, signal: AbortSignal) => {
            if (phase === "during picker") f.target.app.vault = {};
            return f.picker.choose(name, signal);
          },
        });
        const doc = f.dom.window.document;
        doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
        await vi.waitFor(() => {
          const task = getBackupRestoreTaskState(f.target);
          expect(task.operation).toBeNull();
          expect(task.lastBusinessResult).toMatchObject({ kind: "create", outcome: phase === "during write" ? "partial" : "failed" });
        }, { timeout: 4000 });
        expect(doc.body.textContent).not.toContain("saved and verified at the selected location");
        if (phase === "before dispatch") expect(f.picker.choose).not.toHaveBeenCalled();
        else {
          const target = f.picker.targets[0]!;
          expect(target.write).toHaveBeenCalledTimes(phase === "during write" ? 1 : 0);
          expect(target.finish).not.toHaveBeenCalled();
          expect(target.release).toHaveBeenCalledOnce();
          if (phase === "during write") expect(target.abort).toHaveBeenCalledOnce();
        }
      } finally { f.close(); }
    },
  );

  it.each(["same", "changed during picker", "changed on retry", "changed before folder export", "changed receipt"] as const)(
    "pins the verified manifest rather than the path for a historical ZIP (%s)", async change => {
      const f = await fixture("chosen-file"), doc = f.dom.window.document;
      try {
        const click = (selector: string) => doc.querySelector<HTMLButtonElement>(selector)!.click();
        const select = (selector: string, value: string) => {
          const input = doc.querySelector<HTMLSelectElement>(selector)!;
          input.value = value;
          expect(input.value).toBe(value);
          input.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
        };
        const state = () => getBackupRestoreTaskState(f.target);
        const settled = async (kind: string) => vi.waitFor(() => {
          expect(state().operation).toBeNull();
          expect(state().lastResult?.kind).toBe(kind);
        }, { timeout: 4000 });
        const source = await f.service.createBackup!({ profile: "workspace" }, context());
        const full = await f.service.createBackup!({ profile: "full" }, context());
        if (!source.ok || !full.ok) throw new Error("Expected two verified folders");
        const replacement = full.value.root;
        let first = source.value.root;
        const substitute = () => {
          for (const [path, bytes] of [...f.vault.files]) {
            if (path.startsWith(replacement + "/")) f.vault.files.set(first + path.slice(replacement.length), bytes.slice());
          }
          for (const path of [...f.vault.dirs]) {
            if (path.startsWith(replacement + "/")) f.vault.dirs.add(first + path.slice(replacement.length));
          }
        };
        let selections = 0;
        f.remount({
          chooseBackupFileTarget: async (name: string, signal: AbortSignal) => {
            selections++;
            if (change === "changed during picker" || change === "changed on retry" && selections === 2) substitute();
            const target = await f.picker.choose(name, signal);
            if (change === "changed on retry" && selections === 1) target.write.mockRejectedValueOnce(new Error("interrupted"));
            return target;
          },
          ...(change === "changed receipt" ? { exportArchiveToTarget: async (...args: Parameters<typeof exportBackupArchiveToTarget>) => {
            const result = await exportBackupArchiveToTarget(...args);
            return result.ok ? { ...result, value: { ...result.value, manifestSha256: full.value.manifestSha256 } } : result;
          } } : {}),
        });
        let expected = source.value.manifestSha256;
        if (change === "changed before folder export") {
          select(".obe-v3-backup-profile", "workspace");
          click(".obe-v3-backup-create-folder");
          await waitBackup(f);
          const result = state().lastBusinessResult?.result as { root: string; manifestSha256: string };
          first = result.root; expected = result.manifestSha256;
          substitute();
          click(".obe-v3-backup-task .obe-v3-backup-export");
        } else {
          click(".obe-v3-workflow-restore");
          select(".obe-v3-backup-source-mode", "existing");
          click(".obe-v3-backup-discover"); await settled("discover");
          select(".obe-v3-backup-choices", first); await settled("preview");
          expect(state().lastResult?.result).toMatchObject({ manifestSha256: expected, profile: "workspace", sourceFiles: 0 });
          click(".obe-v3-restore-selection .obe-v3-backup-export");
        }
        await settled("export");
        if (change === "changed on retry") {
          expect(state().lastBusinessResult?.outcome).not.toBe("completed");
          click(".obe-v3-backup-task .obe-v3-backup-export");
          await settled("export");
        }
        expect(selections).toBe(change === "changed on retry" ? 2 : 1);
        const target = f.picker.targets[selections - 1]!;
        if (change === "same") {
          expect(state().lastBusinessResult).toMatchObject({ outcome: "completed", kind: "export",
            result: { manifestSha256: expected, profile: "workspace", delivery: "saved", sourceFiles: 0 } });
          expect(target.finish).toHaveBeenCalledOnce();
        } else {
          expect(state().lastBusinessResult?.outcome).not.toBe("completed");
          expect(doc.body.textContent).not.toContain("saved and verified at the selected location");
          if (change !== "changed receipt") {
            expect(state().lastBusinessResult?.result).toMatchObject({ code: "stale" });
            expect(doc.body.textContent).toContain("The selected backup changed. Select it again before exporting.");
            expect(doc.querySelector(".obe-v3-backup-task .obe-v3-backup-export")).toBeNull();
            expect(target.write).not.toHaveBeenCalled();
            expect(target.finish).not.toHaveBeenCalled();
            expect(target.bytes()).toHaveLength(0);
            expect(target.abort).toHaveBeenCalledOnce();
            expect(f.vault.files.get(first + "/backup-manifest.json")).toEqual(f.vault.files.get(replacement + "/backup-manifest.json"));
          }
        }
        expect(target.release).toHaveBeenCalledOnce();
      } finally { f.close(); }
    },
  );

  it.each(["saved", "write-failure", "source-read"] as const)(
    "retains content-sized chrome for a real %s state", async outcome => {
      const archive = outcome === "source-read" ? await sourceArchive() : null;
      const writeFailure = "Controlled external write failure with a deliberately long diagnostic; the selected file was not confirmed.";
      const f = await fixture("chosen-file", outcome === "write-failure"
        ? { onWrite: async () => { throw new Error(writeFailure); } } : {});
      const before = new Map([...f.vault.files].map(([path, bytes]) => [path, bytes.slice()])), directories = new Set(f.vault.dirs);
      const callOffset = f.vault.calls.length, save = vi.spyOn(f.service, "saveBackupArchive"), folder = vi.spyOn(f.service, "createBackup");
      const mutations = () => f.vault.calls.slice(callOffset).filter(call =>
        ["mkdir", "create", "write", "activate", "state-activate", "rename", "delete", "cleanup"].includes(call.method));
      try {
        const doc = f.dom.window.document;
        let sourceReadCount = () => 0;
        if (outcome === "source-read") {
          doc.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
          expect(doc.querySelector(".obe-v3-backup-purpose")).toBeNull();
          const chooseSource = doc.querySelector<HTMLButtonElement>(".obe-v3-backup-import")!;
          const input = doc.querySelector<HTMLInputElement>(".obe-v3-backup-import-file")!;
          const openPicker = vi.spyOn(input, "click");
          expect(chooseSource.isConnected).toBe(true); expect(chooseSource.disabled).toBe(false);
          expect(chooseSource.closest("[hidden]")).toBeNull();
          expect(doc.querySelector<HTMLDetailsElement>(".obe-v3-backup-source-picker")!.open).toBe(true);
          chooseSource.click(); expect(openPicker).toHaveBeenCalledOnce();
          // Only inject the chooser's File payload; source opening, ZIP verification and preview stay real.
          const fileName = "来自真实生成ZIP的长来源名称-source-read.zip";
          const file = new f.dom.window.File([archive!.slice().buffer], fileName, { type: "application/zip" });
          const sourceReads = vi.spyOn(file, "slice"); sourceReadCount = () => sourceReads.mock.calls.length;
          Object.defineProperty(input, "files", { configurable: true, value: [file] });
          input.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
          await vi.waitFor(() => {
            expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
            expect(getBackupRestoreTaskState(f.target).lastResult).toMatchObject({ kind: "import", outcome: "completed", request: { fileName } });
          });
          const sourceResult = getBackupRestoreTaskState(f.target).lastResult;
          expect(getBackupRestoreTaskState(f.target).lastBusinessResult).toBeNull();
          expect(sourceResult).toMatchObject({ result: { directSource: true } });
          expect(sourceReads).toHaveBeenCalled();
          expect(doc.querySelector(".obe-v3-restore-selection")?.textContent).toContain("Package contents");
          // This target already owns a library: source verification must not authorize an entire-library restore.
          const restoreRun = doc.querySelector<HTMLButtonElement>(".obe-v3-restore-run")!;
          expect(restoreRun.hidden).toBe(true); expect(restoreRun.disabled).toBe(true);
          expect(doc.querySelector<HTMLElement>(".obe-v3-restore-target-warning")!.hidden).toBe(true);
          expect(doc.querySelector<HTMLElement>(".obe-v3-restore-confirmation")!.hidden).toBe(true);
          expect(f.picker.choose).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
        } else {
          const create = doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!;
          await vi.waitFor(() => expect(create.disabled).toBe(false)); create.click();
          await vi.waitFor(() => {
            expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
            expect(getBackupRestoreTaskState(f.target).lastBusinessResult).toMatchObject({
              kind: "create", outcome: outcome === "saved" ? "completed" : "partial",
            });
          });
          expect(save).toHaveBeenCalledOnce(); expect(f.picker.choose).toHaveBeenCalledOnce();
          const target = f.picker.targets[0]!;
          expect(target.release).toHaveBeenCalledOnce(); expect(target.share).not.toHaveBeenCalled();
          if (outcome === "saved") {
            expect(target.finish).toHaveBeenCalledOnce(); expect(target.bytes().length).toBeGreaterThan(0);
            expect(target.abort).not.toHaveBeenCalled();
            expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({ delivery: "saved", profile: "full" });
          } else {
            expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({ externalOutput: true, targetChosen: true, targetKind: "chosen-file" });
            expect(target.write).toHaveBeenCalledOnce(); expect(target.finish).not.toHaveBeenCalled(); expect(target.abort).toHaveBeenCalledOnce();
            expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain(writeFailure);
            expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain("may contain an incomplete file");
            expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).not.toContain("Backup saved and verified");
          }
          expect(create.hidden).toBe(false); expect(create.disabled).toBe(false);
        }
        const expectedHeadline = outcome === "saved" ? "Backup saved and independently verified"
          : outcome === "source-read" ? "Selected ZIP verified; no restore has been performed." : "Operation needs attention; view details";
        const expectedDetail = outcome === "saved" ? "Backup saved and verified"
          : outcome === "source-read" ? "Backup source verified and selected" : "Backup creation did not complete";
        expect(doc.querySelector(".obe-v3-backup-statebar-text")?.textContent).toBe(expectedHeadline);
        expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain(expectedDetail);
        expectReadableChrome(f);
        const taskBeforeRemount = getBackupRestoreTaskState(f.target), readsBeforeRemount = sourceReadCount();
        expect(folder).not.toHaveBeenCalled(); expect(mutations()).toEqual([]);
        expect(new Map(f.vault.files)).toEqual(before); expect(new Set(f.vault.dirs)).toEqual(directories);
        f.remount(); expectReadableChrome(f);
        expect(doc.querySelector(".obe-v3-backup-statebar-text")?.textContent).toBe(expectedHeadline);
        if (outcome === "source-read") {
          expect(doc.querySelector<HTMLButtonElement>(".obe-v3-restore-run")!.disabled).toBe(true);
          expect(getBackupRestoreTaskState(f.target).lastResult).toMatchObject({ kind: "import", outcome: "completed" });
        } else expect(doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.disabled).toBe(false);
        expect(getBackupRestoreTaskState(f.target)).toEqual(taskBeforeRemount);
        expect(sourceReadCount()).toBe(readsBeforeRemount);
        expect(f.picker.choose).toHaveBeenCalledTimes(outcome === "source-read" ? 0 : 1);
        expect(save).toHaveBeenCalledTimes(outcome === "source-read" ? 0 : 1);
        expect(folder).not.toHaveBeenCalled(); expect(mutations()).toEqual([]);
        expect(new Map(f.vault.files)).toEqual(before); expect(new Set(f.vault.dirs)).toEqual(directories);
      } finally { f.close(); }
    },
  );
  it("keeps whole-library and single-book receipts out of each other's main status, not out of history", async () => {
    const f = await fixture("chosen-file"), doc = f.dom.window.document;
    const headline = () => doc.querySelector<HTMLElement>(".obe-v3-backup-statebar-text")!;
    const save = () => doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
    try {
      const profile = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-profile")!;
      profile.value = "workspace";
      profile.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
      save(); await waitBackup(f);
      expect(headline().textContent).toBe("Backup saved and independently verified");
      f.remount({ backupBook: { bookId: f.bookId, workspaceId: f.target._v3WorkspaceId, title: "Panel delivery fixture" } });
      expect(doc.querySelector<HTMLSelectElement>(".obe-v3-backup-scope")!.value).toBe("book");
      expect(headline().hidden).toBe(true);
      expect(doc.querySelector<HTMLDetailsElement>(".obe-v3-backup-task")!.open).toBe(false);
      const history = doc.querySelector(".obe-v3-backup-task-status")?.textContent;
      expect(history).toContain(f.picker.targets[0]!.fileName);
      expect(history).toContain("Backup range: Entire library");
      expect(history).toContain("Reading data only, without original books");
      expect(f.picker.choose).toHaveBeenCalledOnce();
      save(); await waitBackup(f);
      expect(headline().textContent).toBe("Backup saved and independently verified");
      expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.request).toMatchObject({ bookId: f.bookId });
      expect(f.picker.choose).toHaveBeenCalledTimes(2);

      const singleBookZip = f.picker.targets[1]!;
      f.remount();
      const scope = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-scope")!;
      expect(scope.value).toBe("workspace");
      expect(headline().hidden).toBe(true);
      expect(doc.querySelector<HTMLDetailsElement>(".obe-v3-backup-task")!.open).toBe(false);
      expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain(singleBookZip.fileName);
      expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain("Backup range: One book");

      scope.value = "book";
      scope.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
      const select = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-book")!;
      await vi.waitFor(() => expect(Array.from(select.options).some(option => option.value === f.bookId)).toBe(true));
      expect(headline().textContent).not.toContain("Backup saved");
      select.value = f.bookId;
      select.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
      save(); await waitBackup(f);
      expect(headline().textContent).toBe("Backup saved and independently verified");
      scope.value = "workspace";
      scope.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
      expect(headline().hidden).toBe(true);
      expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain(f.picker.targets[2]!.fileName);
      expect(f.picker.choose).toHaveBeenCalledTimes(3);
    } finally { f.close(); }
  });

  it("offers a real Vault folder explicitly when the system cannot save ZIPs", async () => {
    const f = await fixture("system-share"), doc = f.dom.window.document;
    const create = vi.spyOn(f.service, "createBackup"), save = vi.spyOn(f.service, "saveBackupArchive");
    try {
      f.remount({ getBackupFileTargetCapability: async () => "unsupported" });
      let alternative!: HTMLButtonElement;
      await vi.waitFor(() => {
        const delivery = doc.querySelector<HTMLElement>(".obe-v3-backup-delivery")!;
        expect(delivery.hidden).toBe(false);
        expect(delivery.textContent).toContain("is not a ZIP and stays inside this Vault");
        expect(doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")?.disabled).toBe(true);
        alternative = delivery.querySelector<HTMLButtonElement>(".obe-v3-backup-create-folder")!;
        expect(alternative.disabled).toBe(false);
      });
      expect(create).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled(); expect(f.picker.choose).not.toHaveBeenCalled();
      alternative.click(); await waitBackup(f);
      const result = getBackupRestoreTaskState(f.target).lastBusinessResult?.result as { root: string; delivery?: string };
      expect(create).toHaveBeenCalledOnce(); expect(save).not.toHaveBeenCalled(); expect(f.picker.choose).not.toHaveBeenCalled();
      expect(result.delivery).toBeUndefined();
      expect(f.vault.dirs.has(result.root)).toBe(true);
      expect(f.vault.files.has(`${result.root}/backup-manifest.json`)).toBe(true);
      expect([...f.vault.files.keys()].some(path => path.endsWith(".zip"))).toBe(false);
    } finally { f.close(); }
  });

  it.each(["active", "expired", "new-gesture", "closed", "cancelled"] as const)(
    "uses the first save gesture only while it still belongs to the backup (%s)", async mode => {
      let releaseWrite!: () => void, finishShare!: (outcome: "shared" | "cancelled") => void;
      const slowWrite = new Promise<void>(resolve => { releaseWrite = resolve; });
      const firstShare = new Promise<"shared" | "cancelled">(resolve => { finishShare = resolve; });
      const share = vi.fn<(file: File) => Promise<"shared" | "cancelled">>()
        .mockReturnValueOnce(firstShare).mockResolvedValue("shared");
      const f = await fixture("system-share", { onWrite: () => slowWrite, onShare: share });
      const { window } = f.dom, doc = window.document;
      const activation = { isActive: true };
      Object.defineProperty(window.navigator, "userActivation", { value: activation });
      const result = () => getBackupRestoreTaskState(f.target).lastBusinessResult?.result;
      const retry = () => doc.querySelector<HTMLButtonElement>(".obe-v3-backup-delivery .obe-v3-backup-save-file");
      try {
        doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
        await vi.waitFor(() => expect(f.picker.targets[0]?.write).toHaveBeenCalled());
        expect(share).not.toHaveBeenCalled();
        expect(f.picker.targets[0]!.finish).not.toHaveBeenCalled();
        if (mode === "expired") activation.isActive = false;
        if (mode === "new-gesture") doc.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "x", bubbles: true }));
        if (mode === "closed") f.remount();
        releaseWrite();
        await waitBackup(f);
        expect(result()).toMatchObject({ delivery: "prepared" });
        expect(f.picker.targets[0]!.finish).toHaveBeenCalledOnce();
        if (mode === "active" || mode === "cancelled") {
          expect(share).toHaveBeenCalledOnce();
          expect(retry()).toBeNull();
          finishShare(mode === "active" ? "shared" : "cancelled");
          if (mode === "cancelled") {
            await vi.waitFor(() => expect(retry()?.disabled).toBe(false));
            expect(result()).toMatchObject({ delivery: "prepared" });
            retry()!.click();
          }
        } else {
          expect(share).not.toHaveBeenCalled();
          expect(retry()?.disabled).toBe(false);
          finishShare("shared");
          retry()!.click();
        }
        await vi.waitFor(() => expect(result()).toMatchObject({ delivery: "shared" }));
        expect(doc.querySelectorAll(".obe-v3-backup-save-file")).toHaveLength(0);
        expect(share).toHaveBeenCalledTimes(mode === "cancelled" ? 2 : 1);
        expect(f.picker.choose).toHaveBeenCalledOnce();
        expect(f.picker.targets[0]!.finish).toHaveBeenCalledOnce();
        for (const [file] of share.mock.calls) {
          expect(file.name).toBe(f.picker.targets[0]!.fileName);
          expect(new Uint8Array(await file.arrayBuffer())).toEqual(f.picker.targets[0]!.bytes());
        }
      } finally { releaseWrite(); finishShare("cancelled"); f.close(); }
    },
  );

  it("keeps a verified ZIP available after a read-only inventory replaces the latest result", async () => {
    const f = await fixture("system-share"), doc = f.dom.window.document;
    try {
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click(); await waitBackup(f);
      const receipt = getBackupRestoreTaskState(f.target).lastBusinessResult!;
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-inspect")!.click();
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.target).lastBusinessResult).toMatchObject({ kind: "inventory", outcome: "completed" }));
      f.remount();
      expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain(f.picker.targets[0]!.fileName);
      const retry = doc.querySelector<HTMLButtonElement>(".obe-v3-backup-delivery .obe-v3-backup-save-file")!;
      expect(retry?.disabled).toBe(false); retry.click();
      await vi.waitFor(() => expect(doc.querySelector(".obe-v3-backup-delivery")?.textContent).toContain("handed to the system"));
      expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.kind).toBe("inventory");
      expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain(f.picker.targets[0]!.fileName);
      expect(receipt.result).toMatchObject({ delivery: "prepared" });
      expect(f.picker.choose).toHaveBeenCalledOnce();
      expect(f.picker.targets[0]!.share).toHaveBeenCalledOnce();
    } finally { f.close(); }
  });

  it("keeps historical ZIP export and its system handoff in details, outside the current backup form's status", async () => {
    const f = await fixture("system-share"), doc = f.dom.window.document;
    try {
      f.remount({ backupBook: { bookId: f.bookId, workspaceId: f.target._v3WorkspaceId, title: "Panel delivery fixture" } });
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create-folder")!.click(); await waitBackup(f);
      f.remount();
      const details = doc.querySelector<HTMLDetailsElement>(".obe-v3-backup-task")!;
      expect(doc.querySelector<HTMLSelectElement>(".obe-v3-backup-scope")?.value).toBe("workspace");
      details.querySelector<HTMLButtonElement>(".obe-v3-backup-export")!.click();
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.target).lastBusinessResult).toMatchObject({ kind: "export", result: { delivery: "prepared" } }));
      expect(details.open).toBe(true);
      expect(doc.querySelector<HTMLElement>(".obe-v3-backup-statebar-text")?.hidden).toBe(true);
      expect(doc.querySelector(".obe-v3-backup-delivery .obe-v3-backup-save-file")).toBeNull();
      const retry = details.querySelector<HTMLButtonElement>(".obe-v3-backup-save-file")!;
      expect(retry?.disabled).toBe(false); retry.click();
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({ delivery: "shared" }));
      expect(doc.querySelector<HTMLElement>(".obe-v3-backup-statebar-text")?.hidden).toBe(true);
      expect(doc.querySelector(".obe-v3-backup-delivery")?.textContent).not.toContain("handed to the system");
    } finally { f.close(); }
  });

  it("makes a verified system-share ZIP and its retry reachable without opening task details", async () => {
    const share = vi.fn<(file: File) => Promise<"shared" | "cancelled">>()
      .mockResolvedValueOnce("cancelled").mockRejectedValueOnce(new Error("System destination refused this file")).mockResolvedValueOnce("shared");
    const f = await fixture("system-share", { onShare: share }), doc = f.dom.window.document;
    const delivery = () => doc.querySelector<HTMLElement>(".obe-v3-backup-delivery")!;
    const action = () => delivery().querySelector<HTMLButtonElement>(".obe-v3-backup-save-file")!;
    const result = () => getBackupRestoreTaskState(f.target).lastBusinessResult?.result;
    const before = new Map([...f.vault.files].map(([path, bytes]) => [path, bytes.slice()]));
    try {
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click(); await waitBackup(f);
      expect(result()).toMatchObject({ delivery: "prepared" }); expect(share).not.toHaveBeenCalled();
      expect(delivery().hidden).toBe(false); expect(action().closest("details")).toBeNull();
      expect(doc.querySelectorAll(".obe-v3-backup-save-file")).toHaveLength(1);
      expect(doc.querySelector<HTMLDetailsElement>(".obe-v3-backup-task")?.open).toBe(false);
      action().click();
      await vi.waitFor(() => expect(delivery().textContent).toContain("System saving was cancelled"));
      expect(result()).toMatchObject({ delivery: "prepared" });
      f.remount(); expect(action().disabled).toBe(false);
      action().click();
      await vi.waitFor(() => expect(delivery().textContent).toContain("System destination refused this file"));
      expect(result()).toMatchObject({ delivery: "prepared" });
      expect(delivery().querySelector(".obe-v3-backup-create-folder")).not.toBeNull();
      action().click();
      await vi.waitFor(() => expect(result()).toMatchObject({ delivery: "shared" }));
      expect(delivery().textContent).toContain("does not confirm off-device protection");
      expect(delivery().textContent).not.toContain("Backup saved");
      const folderOptions = doc.querySelector(".obe-v3-backup-create-folder")?.closest("details");
      expect(folderOptions?.firstElementChild?.tagName).toBe("SUMMARY");
      expect(f.picker.choose).toHaveBeenCalledOnce(); expect(f.picker.targets[0]!.finish).toHaveBeenCalledOnce();
      const archive = f.picker.targets[0]!.bytes();
      expect(share).toHaveBeenCalledTimes(3);
      for (const [file] of share.mock.calls) {
        expect(file.name).toBe(f.picker.targets[0]!.fileName);
        expect(new Uint8Array(await file.arrayBuffer())).toEqual(archive);
      }
      expect(new Map(f.vault.files)).toEqual(before);
    } finally { f.close(); }
  });

  it.each(["chosen-file", "system-share"] as const)("retains verified %s facts across remount without recapture or a permanent Vault copy", async kind => {
    const f = await fixture(kind), before = new Map([...f.vault.files].map(([path, bytes]) => [path, bytes.slice()]));
    try {
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
      await waitBackup(f);
      expect(f.picker.choose).toHaveBeenCalledOnce();
      expect(f.picker.targets[0]!.finish).toHaveBeenCalledOnce();
      expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({ delivery: kind === "chosen-file" ? "saved" : "prepared" });
      if (kind === "system-share") {
        expect(f.picker.targets[0]!.share).not.toHaveBeenCalled();
        // A separate user click hands off the already verified archive, never captures it again.
        f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-save-file")!.click();
        for (let attempt = 0; attempt < 100 && (getBackupRestoreTaskState(f.target).lastBusinessResult?.result as Record<string, unknown>)?.delivery !== "shared"; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(f.picker.targets[0]!.share).toHaveBeenCalledOnce();
        expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({ delivery: "shared" });
      }
      f.remount();
      expect(f.dom.window.document.querySelector(".obe-v3-backup-statebar")!.textContent).toContain(kind === "chosen-file"
        ? "Backup saved and independently verified" : "Handed to system share; final saving is not confirmed");
      expect(f.picker.choose).toHaveBeenCalledOnce();
      expect(f.picker.targets[0]!.finish).toHaveBeenCalledOnce();
      expect([...f.vault.dirs].some(isBackupRoot)).toBe(false);
      expect(new Map(f.vault.files)).toEqual(before);
    } finally { f.close(); }
  });
});
