import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { chooseBackupFileTarget } from "../src/backup-file-target";
import { getBackupRestoreTaskState, mountBackupRestoreSettings } from "../src/backup-restore-ui.js";
import { createDomainError, okResult } from "../src/data/contracts";

const root = "ob-ebook-backup-2026-11-09_12-00-00-000Z--deadbeef";
const digest = "a".repeat(64), workspaceId = "panel-workspace";
const books = [
  { bookId: "alpha", title: "Alpha", hasNote: true },
  { bookId: "beta", title: "Beta", hasNote: true },
  { bookId: "existing", title: "Existing", hasNote: true },
  { bookId: "candidate", title: "Candidate", hasNote: true },
];
type Context = { operationId: string; signal: AbortSignal };

function fixture(capability?: "chosen-file" | "system-share" | "unsupported", configure?: (view: JSDOM["window"]) => void,
  overrides: Record<string, unknown> = {}) {
  const dom = new JSDOM("<!doctype html><body></body>");
  configure?.(dom.window);
  const previewRestoreNew = vi.fn(async (source: string, ctx: Context) => okResult(ctx.operationId, {
    kind: "restore-preview", root: source, targetRoot: "ob-ebook", manifestSha256: digest,
    manifest: { backupId: "panel-backup", workspaceId, createdAt: "2026-11-09T12:00:00.000Z", profile: "full", files: [] },
    inventory: { issues: [], counts: { books: books.length, notes: 0, states: 0, annotations: 0, bookmarks: 0, sources: 0 } },
    blockers: [], canStage: true,
  }));
  const target: any = {
    app: { vault: {} }, settings: { v3DataEnabled: true, language: "en" }, _dataDisposed: false,
    _v3WorkspaceId: workspaceId, _v3ExpectedWorkspaceId: workspaceId,
    _v3RuntimeState: { enabled: true, application: { readerDataService: { saveBackupArchive: vi.fn(), previewRestoreNew } } },
    _canImportV3BookAssetsFromSettings: () => true,
    _inspectV3BookAssetsFromSettings: vi.fn(async (request: { root: string; bookId: string }, context: Context) => okResult(context.operationId, {
      ...request, status: ["existing", "candidate"].includes(request.bookId) ? request.bookId : "new", token: "b".repeat(64),
      manifestSha256: digest, sourceMissing: false, association: "unproven", reasons: [],
    })),
    _importV3BookAssetsFromSettings: vi.fn(async (request: { bookId: string }, ctx: Context) => okResult(ctx.operationId, {
      kind: "asset-import", bookId: request.bookId, status: "published", sourceMissing: false, association: "proven", reasons: [],
    })),
    _openV3AssetImportNote: vi.fn(async (_request: unknown, context: Context) => okResult(context.operationId, true)),
  };
  const dependencies = {
    runAction: (action: () => Promise<void>) => { void action(); },
    vaultAdapter: () => ({} as never),
    discoverBackups: vi.fn(async (_vault: unknown, context: Context) => okResult(context.operationId, [{ root, kind: "backup", status: "unverified",
      manifest: { backupId: "panel-backup", createdAt: "2026-11-09T12:00:00.000Z", profile: "full", files: [] } }])),
    listAssetImportBooks: vi.fn(async (_vault: unknown, _root: string, context: Context) => okResult(context.operationId, {
      root, manifestSha256: digest, profile: "full" as const, sourceWorkspaceId: workspaceId, books,
    })),
    ...(capability ? { getBackupFileTargetCapability: async () => capability } : {}),
    ...overrides,
  };
  const mountTarget = dom.window.document.querySelector<HTMLElement>(".modal-content") || dom.window.document.body;
  let mounted = mountBackupRestoreSettings(target, mountTarget, dependencies);
  return { dom, doc: dom.window.document, target, dependencies, get mounted() { return mounted; },
    remount() { mounted.dispose(); dom.window.document.body.replaceChildren(); mounted = mountBackupRestoreSettings(target, dom.window.document.body, dependencies); },
    close() { mounted.dispose(); dom.window.close(); } };
}

type Fixture = ReturnType<typeof fixture>;
async function waitTask(f: Fixture, kind: string) {
  await vi.waitFor(() => {
    expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
    expect(getBackupRestoreTaskState(f.target).lastResult?.kind).toBe(kind);
    expect(getBackupRestoreTaskState(f.target).lastResult?.outcome).toBe("completed");
  });
}
function click(f: Fixture, selector: string) { f.doc.querySelector<HTMLButtonElement>(selector)!.click(); }
function change(f: Fixture, selector: string, value: string) {
  const input = f.doc.querySelector<HTMLInputElement>(selector)!;
  input.value = value; input.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
}
async function selectPackage(f: Fixture) {
  click(f, ".obe-v3-workflow-restore");
  click(f, ".obe-v3-backup-source-existing-choice"); await waitTask(f, "discover");
  const choices = f.doc.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!;
  expect(choices.value).toBe("");
  change(f, ".obe-v3-backup-choices", root); await waitTask(f, "preview");
}
function exposeMaintenanceEntry(f: Fixture) {
  f.target._v3RestoreActivationInspection = { blocked: false, records: [{ status: "pending" }] };
  f.remount();
  expect(f.doc.querySelector<HTMLElement>(".obe-v3-backup-maintenance-bar")!.hidden).toBe(false);
}

describe("backup operation panel", () => {
  it("uses real roving tabs without beginning a restore or creating work", () => {
    const f = fixture();
    try {
      const tabs = f.doc.querySelectorAll('[role="tab"]');
      expect(tabs).toHaveLength(2);
      expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
      expect((tabs[1] as HTMLElement).tabIndex).toBe(-1);
      tabs[0]!.dispatchEvent(new f.dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
      expect(f.doc.activeElement).toBe(tabs[1]);
      expect(f.doc.querySelector(".obe-v3-backup-purpose")).toBeNull();
      expect(f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!.disabled).toBe(true);
      expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
      expect(f.dependencies.discoverBackups).not.toHaveBeenCalled();
      expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
      expect(f.doc.querySelectorAll(".obe-v3-backup-footer .obe-v3-backup-primary")).toHaveLength(1);
    } finally { f.close(); }
  });

  it("starts source selection before the verified catalog and keeps recovery tools available without maintenance evidence", async () => {
    const f = fixture();
    try {
      f.target.settings.v3DataEnabled = false;
      f.remount();
      click(f, ".obe-v3-workflow-restore");
      const panel = f.doc.querySelector<HTMLElement>(".obe-v3-backup-restore")!;
      const sourcePicker = f.doc.querySelector<HTMLDetailsElement>(".obe-v3-backup-source-picker")!;
      expect(panel.dataset.obeBackupScreen).toBe("source");
      const footer = panel.querySelector<HTMLElement>(".obe-v3-backup-footer")!;
      expect(footer.hidden).toBe(true);
      expect(panel.hasAttribute("data-backup-footer-hidden")).toBe(true);
      expect(sourcePicker.open).toBe(true);
      expect(f.doc.querySelector(".obe-v3-backup-purpose")).toBeNull();
      expect(f.doc.querySelector<HTMLElement>(".obe-v3-backup-maintenance-bar")!.hidden).toBe(true);
      const advanced = Array.from(f.doc.querySelectorAll<HTMLDetailsElement>(".obe-v3-restore-card details"))
        .find(detail => detail.querySelector("summary")?.textContent === "Advanced restore tools");
      expect(advanced).not.toBeUndefined();
      expect(advanced!.querySelector("button")?.textContent).toBe("Inspect recovery and process files");
      expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
      expect(f.dependencies.discoverBackups).not.toHaveBeenCalled();
      expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();

      click(f, ".obe-v3-backup-source-existing-choice"); await waitTask(f, "discover");
      const headline = () => f.doc.querySelector(".obe-v3-backup-statebar-text")?.textContent;
      expect(headline()).toBe("Plugin backup folders found: 1. ZIP files are not listed; no restore has been performed.");
      expect(f.doc.querySelector(".obe-v3-backup-source-existing-hint")?.textContent)
        .toBe("Searches this Vault's plugin backup folders only. ZIP files are not listed; select a ZIP file manually.");
      expect(panel.dataset.obeBackupScreen).toBe("source");
      expect(f.doc.querySelector<HTMLElement>(".obe-v3-asset-import-panel")!.hidden).toBe(true);
      expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();

      change(f, ".obe-v3-backup-choices", root); await waitTask(f, "preview");
      expect(panel.dataset.obeBackupScreen).toBe("catalog");
      expect(footer.hidden).toBe(false);
      expect(panel.hasAttribute("data-backup-footer-hidden")).toBe(false);
      expect(f.doc.querySelector<HTMLElement>(".obe-v3-asset-import-panel")!.hidden).toBe(false);
      expect(f.doc.querySelector(".obe-v3-asset-import-confirm-checkbox")).toBeNull();
      expect(f.doc.querySelectorAll('.obe-v3-asset-import-checkbox:checked')).toHaveLength(0);
      expect(f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!.disabled).toBe(true);
      expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
      expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it("embeds in host Settings, dismisses only the view, and remounts one existing task", async () => {
    const f = fixture(), slot = f.doc.createElement("div"); f.doc.body.append(slot);
    f.target._v3RestoreActivationInspection = { blocked: false, records: [{ status: "pending" }] };
    let mounted: ReturnType<typeof mountBackupRestoreSettings> = { dispose() {} };
    let resolveDiscovery!: (result: unknown) => void, signal: AbortSignal | undefined;
    f.dependencies.discoverBackups.mockImplementation(async (_vault, context) => {
      signal = context.signal;
      return new Promise(resolve => { resolveDiscovery = resolve; }) as never;
    });
    const closeView = vi.fn(() => { mounted.dispose(); mounted = { dispose() {} }; slot.replaceChildren(); });
    const open = () => { mounted = mountBackupRestoreSettings(f.target, slot, { ...f.dependencies, presentation: "embedded", onClose: closeView }); };
    try {
      open();
      let root = slot.querySelector<HTMLElement>(".obe-v3-backup-restore")!;
      expect(root.dataset.obeBackupPresentation).toBe("embedded");
      const exit = root.querySelector<HTMLButtonElement>(".obe-v3-backup-embedded-close")!;
      expect(exit.getAttribute("aria-label")).toBe("Close backup and restore");
      click(f, ".obe-v3-backup-maintenance-entry"); click(f, ".obe-v3-backup-maintenance-check");
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.target).operation?.kind).toBe("discover"));
      await vi.waitFor(() => expect(f.dependencies.discoverBackups).toHaveBeenCalledOnce());
      const escape = new f.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      root.dispatchEvent(escape);
      expect(escape.defaultPrevented).toBe(true); expect(closeView).toHaveBeenCalledWith(true);
      expect(signal?.aborted).toBe(false); expect(f.dependencies.discoverBackups).toHaveBeenCalledOnce();
      open(); root = slot.querySelector<HTMLElement>(".obe-v3-backup-restore")!;
      expect(getBackupRestoreTaskState(f.target).operation?.kind).toBe("discover");
      expect(f.dependencies.discoverBackups).toHaveBeenCalledOnce();
      root.querySelector<HTMLButtonElement>(".obe-v3-backup-embedded-close")!.click();
      expect(closeView).toHaveBeenCalledTimes(2); expect(signal?.aborted).toBe(false);
      resolveDiscovery(okResult("embedded-discovery", [])); await waitTask(f, "discover");
      expect(f.dependencies.discoverBackups).toHaveBeenCalledOnce();
    } finally { mounted.dispose(); slot.remove(); f.close(); }
  });

  it("keeps a global task and result outside the current workflow, while disposing only a subscription", async () => {
    const f = fixture(); exposeMaintenanceEntry(f);
    let complete!: (value: unknown) => void, signal: AbortSignal | undefined;
    f.dependencies.discoverBackups.mockImplementation(async (_vault, context) => {
      signal = context.signal;
      return new Promise(resolve => { complete = resolve; }) as never;
    });
    try {
      click(f, ".obe-v3-backup-maintenance-entry");
      expect(f.doc.querySelector<HTMLElement>(".obe-v3-backup-maintenance")!.hidden).toBe(false);
      click(f, ".obe-v3-backup-maintenance-check");
      expect(getBackupRestoreTaskState(f.target).operation?.kind).toBe("discover");
      expect(f.doc.querySelector<HTMLElement>(".obe-v3-backup-statebar")!.hidden).toBe(false);
      f.remount();
      expect(signal?.aborted).toBe(false);
      expect(f.dependencies.discoverBackups).toHaveBeenCalledOnce();
      complete(okResult("discovery", [])); await waitTask(f, "discover");
      click(f, ".obe-v3-backup-back"); click(f, ".obe-v3-workflow-backup");
      expect(f.doc.querySelector<HTMLElement>(".obe-v3-backup-task")!.hidden).toBe(false);
      expect(f.doc.querySelector<HTMLElement>(".obe-v3-backup-statebar")!.hidden).toBe(false);
      expect(f.dependencies.discoverBackups).toHaveBeenCalledOnce();
    } finally { f.close(); }
  });

  it.each((["full", "workspace", "knowledge"] as const).flatMap(profile =>
    (["workspace", "book"] as const).map(scope => ({ profile, scope }))))(
    "keeps the initial backup summary to one line (profile=$profile; scope=$scope)", async ({ profile, scope }) => {
      const longTitle = "一本很长的中文书名：范围摘要仍应完整可读 / A long title <em>stays literal</em>";
      const descriptions = {
        full: "Original books and saved reading records",
        workspace: "Saved reading records only",
        knowledge: "Markdown notes only (not restorable)",
      };
      const f = fixture();
      const service = f.target._v3RuntimeState.application.readerDataService;
      service.listBooks = vi.fn(async (context: Context) => okResult(context.operationId, [{ bookId: "alpha", metadata: { title: longTitle } }]));
      try {
        const panel = f.doc.querySelector<HTMLElement>(".obe-v3-backup-restore")!;
        const scopeRadio = f.doc.querySelector<HTMLInputElement>(`.obe-v3-backup-choice-group[aria-label="Backup range"] input[value="${scope}"]`)!;
        expect(scopeRadio.type).toBe("radio"); scopeRadio.click(); expect(scopeRadio.checked).toBe(true);
        if (scope === "book") {
          await waitTask(f, "books"); change(f, ".obe-v3-backup-book", "alpha");
        }
        const profileRadio = f.doc.querySelector<HTMLInputElement>(`.obe-v3-backup-choice-group[aria-label="Backup contents"] input[value="${profile}"]`)!;
        expect(profileRadio.type).toBe("radio"); profileRadio.click(); expect(profileRadio.checked).toBe(true);
        expect(f.doc.querySelector<HTMLSelectElement>(".obe-v3-backup-profile")!.value).toBe(profile);
        expect(f.doc.querySelector<HTMLSelectElement>(".obe-v3-backup-scope")!.value).toBe(scope);
        const summary = f.doc.querySelector<HTMLElement>(".obe-v3-backup-start .obe-v3-backup-summary")!;
        expect(summary.childElementCount).toBe(0);
        expect(summary.textContent).toBe(`${scope === "book" ? longTitle : "Entire reading library"} · ${descriptions[profile]}`);
        expect(f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-start .obe-v3-backup-create")).not.toBeNull();
        expect(panel.dataset.obeBackupScreen).toBe("backup");
        expect(f.doc.querySelector<HTMLElement>(".obe-v3-backup-footer")!.hidden).toBe(true);
        expect(service.listBooks).toHaveBeenCalledTimes(scope === "book" ? 1 : 0);
        expect(service.saveBackupArchive).not.toHaveBeenCalled();
        expect(f.dependencies.discoverBackups).not.toHaveBeenCalled();
        expect(f.target._inspectV3BookAssetsFromSettings).not.toHaveBeenCalled();
        expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
        expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
        expect(getBackupRestoreTaskState(f.target).lastBusinessResult).toBeNull();
      } finally { f.close(); }
    },
  );

  it("cancels backup destination selection before work and commits selected books without a second consent step", async () => {
    const showSaveDialog = vi.fn(async () => ({ canceled: true }));
    const openExclusive = vi.fn(async () => { throw new Error("Cancelled selection must not open an output"); });
    const openReadOnly = vi.fn(async () => { throw new Error("Cancelled selection has no output to read"); });
    const opfs = vi.fn(async () => { throw new Error("Cancelled native selection must not fall through"); });
    let f!: Fixture;
    f = fixture("chosen-file", undefined, {
      chooseBackupFileTarget: (suggestedName: string, signal: AbortSignal) => chooseBackupFileTarget({
        view: f.dom.window as unknown as Window, desktopApp: true, suggestedName, signal,
        testLoaders: { loadNativeDriver: async () => ({ showSaveDialog, openExclusive, openReadOnly }), getOPFSDirectory: opfs },
      }),
    });
    f.target._importV3BookAssetsFromSettings = vi.fn(async (request: { bookId: string }, context: Context) => okResult(context.operationId, {
      kind: "asset-import", bookId: request.bookId, status: "published", sourceMissing: false, association: "proven", reasons: [],
    }));
    try {
      const create = f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-start .obe-v3-backup-create")!;
      await vi.waitFor(() => expect(create.disabled).toBe(false));
      create.click();
      await vi.waitFor(() => {
        expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
        expect(getBackupRestoreTaskState(f.target).lastBusinessResult).toMatchObject({ kind: "create", outcome: "cancelled" });
      });
      const statebar = f.doc.querySelector<HTMLElement>(".obe-v3-backup-statebar")!;
      expect(statebar.hidden).toBe(true);
      expect(statebar.querySelector<HTMLElement>(".obe-v3-backup-statebar-text")!.textContent).toBe("");
      expect(f.doc.querySelector<HTMLDetailsElement>(".obe-v3-backup-task")!.hidden).toBe(true);
      expect(f.doc.querySelector(".obe-v3-backup-result-cancelled,.obe-v3-backup-review-findings")).toBeNull();

      await selectPackage(f);
      const primary = f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!;
      f.doc.querySelector<HTMLInputElement>('.obe-v3-asset-import-checkbox[value="alpha"]')!.click();
      expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
      expect(f.doc.querySelector(".obe-v3-asset-import-confirm-checkbox")).toBeNull();
      expect(f.doc.querySelector(".obe-v3-asset-import-confirm")).toBeNull();
      expect(primary.disabled).toBe(false);
      expect(primary.textContent).toBe("Restore selected");
      expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
      primary.click();
      const stop = f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-statebar .obe-v3-backup-stop")!;
      expect(stop.closest(".obe-v3-backup-footer")).toBeNull();
      expect(primary.hidden).toBe(false);
      expect(primary.disabled).toBe(true);
      expect(primary.getAttribute("aria-busy")).toBe("true");
      primary.click(); // Second click at the original launch control cannot request Stop.
      expect(getBackupRestoreTaskState(f.target).operation?.status).toBe("running");
      await waitTask(f, "asset-import");
      expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.outcome).toBe("completed");
      expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce();
      const request = f.target._importV3BookAssetsFromSettings.mock.calls[0]![0];
      expect(request).toMatchObject({ root, bookId: "alpha" });
      expect(request).not.toHaveProperty("readingStatePolicy"); // The existing service defaults to reset.
      expect(f.target._v3RuntimeState.application.readerDataService.saveBackupArchive).not.toHaveBeenCalled();
      expect(showSaveDialog).toHaveBeenCalledOnce();
      expect(openExclusive).not.toHaveBeenCalled();
      expect(openReadOnly).not.toHaveBeenCalled();
      expect(opfs).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it.each(["footer", "header", "Escape"] as const)("Task29 returns Maintenance focus locally through %s", route => {
    const f = fixture(); exposeMaintenanceEntry(f);
    try {
      const entry = f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-maintenance-entry")!;
      entry.focus(); entry.click();
      const check = f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-maintenance-check")!;
      check.focus();
      if (route === "Escape") check.dispatchEvent(new f.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      else {
        const back = f.doc.querySelector<HTMLButtonElement>(route === "footer" ? ".obe-v3-backup-footer-back" : ".obe-v3-backup-back")!;
        back.focus(); back.click();
      }
      expect(f.doc.querySelector<HTMLElement>(".obe-v3-backup-maintenance")!.hidden).toBe(true);
      expect(f.doc.activeElement === entry).toBe(true);
      expect(entry.disabled).toBe(false); expect(entry.closest("[hidden]")).toBeNull();
      expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
      expect(f.dependencies.discoverBackups).not.toHaveBeenCalled();
      expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it("Task29 preserves filter selection and the actual Recheck focus owner after read-only completion", async () => {
    const f = fixture();
    let complete!: (value: unknown) => void;
    try {
      await selectPackage(f);
      const search = f.doc.querySelector<HTMLInputElement>(".obe-v3-asset-import-search")!;
      search.focus(); search.value = "Beta"; search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      search.setSelectionRange(0, 2, "backward");
      const recheck = f.doc.querySelector<HTMLButtonElement>(".obe-v3-asset-import-recheck-catalog")!;
      f.dependencies.listAssetImportBooks.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }) as never);
      // A real user action focuses Recheck; the filter must retain its selection without taking focus back.
      recheck.focus(); recheck.click();
      expect(search.disabled).toBe(true); expect(recheck.disabled).toBe(true);
      // Model the observed Chromium disabled-control fallback; jsdom otherwise keeps a disabled button focused.
      f.doc.body.tabIndex = -1; f.doc.body.focus(); f.doc.body.removeAttribute("tabindex");
      expect(f.doc.activeElement === f.doc.body).toBe(true);
      complete(okResult("recheck", { root, manifestSha256: digest, profile: "full", sourceWorkspaceId: workspaceId, books }));
      await waitTask(f, "asset-books");
      const currentSearch = f.doc.querySelector<HTMLInputElement>(".obe-v3-asset-import-search")!;
      expect(currentSearch.value).toBe("Beta");
      expect([currentSearch.selectionStart, currentSearch.selectionEnd, currentSearch.selectionDirection]).toEqual([0, 2, "backward"]);
      expect(currentSearch === search).toBe(true);
      expect(f.doc.querySelector(".obe-v3-asset-import-recheck-catalog") === recheck).toBe(true);
      expect(f.doc.activeElement === recheck).toBe(true);
      expect(f.dependencies.listAssetImportBooks).toHaveBeenCalledTimes(2);
      expect(f.target._inspectV3BookAssetsFromSettings).toHaveBeenCalledTimes((books.length + 2) * 2);
      expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
      expect(f.target._v3RuntimeState.application.readerDataService.saveBackupArchive).not.toHaveBeenCalled();
      expect(getBackupRestoreTaskState(f.target).lastBusinessResult).toBeNull();
      expect(JSON.stringify(getBackupRestoreTaskState(f.target))).not.toContain('"token"');
    } finally { f.close(); }
  });

  it("marks only catalog rows whose backup entry has no note action", async () => {
    const f = fixture();
    try {
      f.dependencies.listAssetImportBooks.mockImplementation(async (_vault: unknown, _root: string, context: Context) =>
        okResult(context.operationId, {
          root, manifestSha256: digest, profile: "full" as const, sourceWorkspaceId: workspaceId,
          books: books.map(book => ({ ...book, hasNote: book.bookId !== "alpha" })),
        }));
      await selectPackage(f);
      const rows = Array.from(f.doc.querySelectorAll(".obe-v3-asset-import-book"));
      expect(rows).toHaveLength(books.length);
      for (const row of rows) {
        const hasNote = row.getAttribute("data-obe-asset-book-id") !== "alpha";
        expect(row.classList.contains("obe-v3-asset-import-book-without-note")).toBe(!hasNote);
        expect(!!row.querySelector(":scope > .obe-v3-asset-import-note-action")).toBe(hasNote);
      }
    } finally { f.close(); }
  });

  it("Task29 keeps filter editing state independent of a fresh catalog and retires old row authority", async () => {
    const f = fixture(), nextDigest = "c".repeat(64), nextBooks = [{ bookId: "gamma", title: "Gamma", hasNote: true }];
    try {
      await selectPackage(f);
      const search = f.doc.querySelector<HTMLInputElement>(".obe-v3-asset-import-search")!;
      const selectAll = f.doc.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!;
      const old = f.doc.querySelector<HTMLInputElement>('.obe-v3-asset-import-checkbox[value="alpha"]')!;
      search.value = "Ga"; search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true })); search.setSelectionRange(0, 1);
      const list = () => okResult("fresh-catalog", { root, manifestSha256: nextDigest, profile: "full" as const, sourceWorkspaceId: workspaceId, books: nextBooks });
      f.dependencies.listAssetImportBooks.mockResolvedValueOnce(list());
      click(f, ".obe-v3-asset-import-recheck-catalog");
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.target).lastResult).toMatchObject({ kind: "asset-books", outcome: "failed" }));
      expect(f.doc.querySelector(".obe-v3-asset-import-search") === search).toBe(true);
      expect([search.value, search.selectionStart, search.selectionEnd]).toEqual(["Ga", 0, 1]);
      expect(f.doc.querySelector(".obe-v3-asset-import-select-all") === selectAll).toBe(true);
      expect(old.isConnected).toBe(false); old.click();
      expect(f.target._inspectV3BookAssetsFromSettings).toHaveBeenCalledTimes(books.length + 2);
      expect(f.doc.querySelector('.obe-v3-asset-import-checkbox[value="gamma"]')).toBeNull();
      expect(f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!.disabled).toBe(true);
      expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
      expect(getBackupRestoreTaskState(f.target).lastBusinessResult).toBeNull();
    } finally { f.close(); }
  });

  it.each(["moved", "moved-then-body", "window-blur", "runtime", "plugin-owner", "disposed", "remount", "cancelled"] as const)(
    "Task29 retires a Recheck focus lease after %s without publishing assets", async mode => {
      const f = fixture(); let complete!: (value: unknown) => void;
      try {
        await selectPackage(f);
        const search = f.doc.querySelector<HTMLInputElement>(".obe-v3-asset-import-search")!;
        search.value = "Beta"; search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true })); search.setSelectionRange(0, 2);
        const recheck = f.doc.querySelector<HTMLButtonElement>(".obe-v3-asset-import-recheck-catalog")!;
        f.dependencies.listAssetImportBooks.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }) as never);
        recheck.focus(); recheck.click();
        f.doc.body.tabIndex = -1; f.doc.body.focus(); f.doc.body.removeAttribute("tabindex");
        const restore = vi.spyOn(recheck, "focus"), outside = f.doc.createElement("button"); f.doc.body.append(outside);
        if (mode === "moved" || mode === "moved-then-body") {
          outside.focus(); if (mode === "moved-then-body") outside.blur();
        } else if (mode === "window-blur") f.dom.window.dispatchEvent(new f.dom.window.Event("blur"));
        else if (mode === "runtime") {
          f.target._v3RuntimeState = { ...f.target._v3RuntimeState };
        } else if (mode === "plugin-owner") f.target.app.plugins = { plugins: { "glosstrail": {} } };
        else if (mode === "disposed") f.mounted.dispose();
        else if (mode === "remount") f.remount();
        else {
          const stop = f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-stop")!;
          expect(stop.hidden).toBe(false); stop.focus(); stop.click();
          expect(getBackupRestoreTaskState(f.target).operation?.status).toBe("stopping");
          f.doc.body.tabIndex = -1; f.doc.body.focus(); f.doc.body.removeAttribute("tabindex");
        }
        complete(okResult("recheck", { root, manifestSha256: digest, profile: "full", sourceWorkspaceId: workspaceId, books }));
        await vi.waitFor(() => {
          const snapshot = getBackupRestoreTaskState(f.target);
          expect(snapshot.operation).toBeNull(); expect(snapshot.lastResult?.kind).toBe("asset-books");
          expect(snapshot.lastResult?.outcome).toBe(["runtime", "plugin-owner"].includes(mode) ? "failed" : mode === "cancelled" ? "cancelled" : "completed");
        });
        expect(restore).not.toHaveBeenCalled();
        expect(f.doc.activeElement === (mode === "moved" ? outside : f.doc.body)).toBe(true);
        expect([search.selectionStart, search.selectionEnd]).toEqual([0, 2]);
        expect(f.dependencies.listAssetImportBooks).toHaveBeenCalledTimes(2);
        expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
        expect(f.target._v3RuntimeState.application.readerDataService.saveBackupArchive).not.toHaveBeenCalled();
        expect(getBackupRestoreTaskState(f.target).lastBusinessResult).toBeNull();
      } finally { f.close(); }
    },
  );

  it.each(["moved", "disposed"] as const)("Task29 does not reclaim focus through an obsolete Back action (%s)", mode => {
    const f = fixture(); exposeMaintenanceEntry(f);
    try {
      click(f, ".obe-v3-backup-maintenance-entry");
      const back = f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-footer-back")!, outside = f.doc.createElement("button");
      f.doc.body.append(outside); outside.focus();
      if (mode === "disposed") f.mounted.dispose();
      back.click();
      expect(f.doc.activeElement === outside).toBe(true);
      expect(f.doc.querySelector<HTMLElement>(".obe-v3-backup-maintenance")!.hidden).toBe(mode !== "disposed");
      expect(f.dependencies.discoverBackups).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it("checks catalog eligibility without selecting or retaining tokens, and filters only the in-memory list", async () => {
    const f = fixture();
    try {
      await selectPackage(f);
      expect(f.target._inspectV3BookAssetsFromSettings).toHaveBeenCalledTimes(books.length + 2);
      const inputs = Array.from(f.doc.querySelectorAll<HTMLInputElement>(".obe-v3-asset-import-checkbox"));
      expect(inputs.every(input => !input.checked)).toBe(true);
      expect(inputs.filter(input => input.disabled).map(input => input.value).sort()).toEqual(["candidate", "existing"]);
      const search = f.doc.querySelector<HTMLInputElement>(".obe-v3-asset-import-search")!;
      search.focus(); search.value = "Beta"; search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      expect(f.doc.activeElement).toBe(search);
      expect(f.doc.querySelector('.obe-v3-asset-import-book[data-obe-asset-book-id="alpha"]')).not.toBeNull();
      expect(f.doc.querySelector<HTMLElement>('.obe-v3-asset-import-book[data-obe-asset-book-id="alpha"]')!.hidden).toBe(true);
      click(f, ".obe-v3-asset-import-select-all");
      expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
      expect(inputs.filter(input => input.checked).map(input => input.value)).toEqual(["beta"]);
      expect(f.doc.querySelector<HTMLInputElement>('.obe-v3-asset-import-checkbox[value="beta"]')).toBe(inputs[1]);
      search.value = "Alpha"; search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      expect(f.doc.querySelector(".obe-v3-asset-import-selection-summary")!.textContent).toContain("Hidden by filter: 1");
      click(f, ".obe-v3-asset-import-select-all");
      expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
      expect(inputs.filter(input => input.checked).map(input => input.value)).toEqual(["alpha", "beta"]);
      expect(f.doc.querySelector(".obe-v3-asset-import-impact")).toBeNull();
      expect(f.doc.querySelector(".obe-v3-backup-footer-summary")!.textContent).toBe("Add 2 · No overwrites");
      expect(f.target._inspectV3BookAssetsFromSettings).toHaveBeenCalledTimes(books.length + 2);
      expect(f.dependencies.discoverBackups).toHaveBeenCalledOnce();
      expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
      expect(JSON.stringify(getBackupRestoreTaskState(f.target))).not.toContain('"token"');
    } finally { f.close(); }
  });

  it("does not publish a newly occupied book through stale selectable eligibility", async () => {
    const f = fixture();
    try {
      await selectPackage(f);
      f.target._inspectV3BookAssetsFromSettings.mockImplementation(async (request: { root: string; bookId: string }, context: Context) => okResult(context.operationId, {
        ...request, status: "existing", token: "b".repeat(64), manifestSha256: digest, sourceMissing: false, association: "proven", reasons: [],
      }));
      f.doc.querySelector<HTMLInputElement>('.obe-v3-asset-import-checkbox[value="alpha"]')!.click();
      expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
      click(f, ".obe-v3-backup-primary");
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.target).lastBusinessResult).toMatchObject({ kind: "asset-import", outcome: "partial" }));
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.target).operation).toBeNull());
      click(f, ".obe-v3-asset-import-choose-again");
      const search = f.doc.querySelector<HTMLInputElement>(".obe-v3-asset-import-search")!;
      search.value = "Alpha"; search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      expect(f.doc.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.disabled).toBe(true);
      expect(f.doc.querySelector<HTMLInputElement>('.obe-v3-asset-import-checkbox[value="alpha"]')!.disabled).toBe(true);
      expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it("lets IME own Escape and leaves search composition unfiltered until compositionend", async () => {
    const f = fixture();
    try {
      await selectPackage(f);
      const search = f.doc.querySelector<HTMLInputElement>(".obe-v3-asset-import-search")!;
      search.focus(); search.dispatchEvent(new f.dom.window.CompositionEvent("compositionstart", { bubbles: true }));
      search.value = "Beta"; search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      expect(f.doc.querySelector<HTMLElement>('.obe-v3-asset-import-book[data-obe-asset-book-id="alpha"]')!.hidden).toBe(false);
      const escape = new f.dom.window.KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      expect(f.mounted.handleEscape?.(escape)).toBe(true);
      // The panel owns propagation, but native IME candidate cancellation keeps its default.
      expect(escape.defaultPrevented).toBe(false);
      search.dispatchEvent(new f.dom.window.CompositionEvent("compositionend", { bubbles: true }));
      expect(f.doc.querySelector<HTMLElement>('.obe-v3-asset-import-book[data-obe-asset-book-id="alpha"]')!.hidden).toBe(true);
      expect(f.doc.activeElement).toBe(search);
      expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
    } finally { f.close(); }
  });

  it.each(["quick", "long", "closed", "mobile"] as const)("releases the restore launch footprint after a %s batch", async mode => {
    const mobile = mode === "mobile";
    const f = fixture(undefined, view => {
      view.document.body.innerHTML = `<div class="modal obe-v3-backup-modal${mobile ? " obe-v3-backup-modal-mobile" : ""}"><div class="modal-content"></div></div>`;
    }, { presentation: "modal" });
    let publish = () => {};
    try {
      await selectPackage(f);
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      const modal = f.doc.querySelector<HTMLElement>(".obe-v3-backup-modal")!;
      vi.spyOn(modal, "getBoundingClientRect").mockReturnValue(new f.dom.window.DOMRect(187, 90, 650, 620));
      const height = () => modal.style.getPropertyValue("--obe-v3-backup-launch-height");
      if (mode === "long" || mode === "closed") {
        f.target._importV3BookAssetsFromSettings.mockImplementation(async (request: { bookId: string }, ctx: Context) => {
          await new Promise<void>(resolve => { publish = resolve; });
          expect(ctx.signal.aborted).toBe(false);
          return okResult(ctx.operationId, { kind: "asset-import", bookId: request.bookId, status: "published", sourceMissing: false, association: "proven", reasons: [] });
        });
      }
      const primary = f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!;
      click(f, '.obe-v3-asset-import-checkbox[value="alpha"]');
      expect(height()).toBe("");
      const launch = performance.now();
      primary.click();
      expect(primary.disabled).toBe(true);
      expect(height()).toBe(mobile ? "" : "620px");
      primary.click();
      if (mode === "long" || mode === "closed") {
        await vi.waitFor(() => expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce());
        if (mode === "closed") {
          f.mounted.dispose();
          expect(height()).toBe("");
        } else {
          vi.advanceTimersByTime(1_000);
          expect(getBackupRestoreTaskState(f.target).operation?.kind).toBe("asset-import");
          expect(height()).toBe("620px");
        }
        publish();
      }
      await waitTask(f, "asset-import");
      if (mode === "quick") {
        vi.advanceTimersByTime(400 - (performance.now() - launch));
        expect(height()).toBe("620px");
        vi.advanceTimersByTime(600);
      }
      expect(height()).toBe("");
      expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce();
      if (mode !== "closed") expect(f.doc.querySelector<HTMLElement>(".obe-v3-backup-restore")!.dataset.obeBackupScreen).toBe("result");
    } finally { publish(); f.close(); vi.useRealTimers(); }
  });

  it.each(["chosen-file", "system-share", "unsupported"] as const)("projects actual %s capability without choosing a target", async capability => {
    const f = fixture(capability);
    const vaultBackup = f.target._v3RuntimeState.application.readerDataService.createBackup = vi.fn();
    f.remount();
    try {
      await vi.waitFor(() => {
        const action = f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!;
        const delivery = f.doc.querySelector<HTMLElement>(".obe-v3-backup-delivery")!;
        expect(action.textContent).toBe("Save backup");
        expect(action.disabled).toBe(capability === "unsupported");
        if (capability === "system-share") {
          expect(delivery.hidden).toBe(false);
          expect(delivery.textContent).toContain("opens the system save or share interface");
          expect(delivery.querySelector(".obe-v3-backup-save-file")).toBeNull();
        }
        if (capability === "unsupported") {
          expect(delivery.hidden).toBe(false);
          expect(delivery.textContent).toContain("System ZIP saving or sharing is not available");
          const folder = delivery.querySelector<HTMLButtonElement>(".obe-v3-backup-create-folder")!;
          expect(folder.disabled).toBe(false); expect(folder.closest("details")).toBeNull();
          expect(delivery.textContent).toContain("is not a ZIP and stays inside this Vault");
        }
      });
      expect(vaultBackup).not.toHaveBeenCalled();
      expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
      expect(f.target._v3RuntimeState.application.readerDataService.saveBackupArchive).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it("keeps chrome as stable root siblings across catalog updates", async () => {
    const f = fixture();
    try {
      await selectPackage(f);
      const panel = f.doc.querySelector<HTMLElement>(".obe-v3-backup-restore")!;
      const chrome = [".obe-v3-backup-header", ".obe-v3-backup-statebar", ".obe-v3-backup-workflows",
        ".obe-v3-backup-body", ".obe-v3-backup-maintenance-bar", ".obe-v3-backup-footer"]
        .map(selector => f.doc.querySelector<HTMLElement>(selector)!);
      expect(chrome.every(element => element.parentElement === panel)).toBe(true);
      expect(panel.querySelector(".obe-v3-backup-mobile-scroll")).toBeNull();

      const search = f.doc.querySelector<HTMLInputElement>(".obe-v3-asset-import-search")!;
      search.focus(); search.value = "Beta"; search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      expect(f.doc.activeElement).toBe(search);
      expect(f.doc.querySelector<HTMLInputElement>(".obe-v3-asset-import-search")).toBe(search);
      search.value = ""; search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      f.doc.querySelector<HTMLInputElement>('.obe-v3-asset-import-checkbox[value="alpha"]')!.click(); expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
      expect(chrome.every(element => element.parentElement === panel)).toBe(true);
      expect(f.doc.querySelector<HTMLInputElement>('.obe-v3-asset-import-checkbox[value="alpha"]')!.checked).toBe(true);
      expect(f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!.textContent).toBe("Restore selected");
      expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it("ignores an output-capability response belonging to a disposed mount", async () => {
    const f = fixture();
    const complete: Array<(capability: "chosen-file" | "system-share" | "unsupported") => void> = [];
    f.dependencies.getBackupFileTargetCapability = () => new Promise(resolve => { complete.push(resolve); });
    f.remount();
    try {
      await Promise.resolve();
      const oldRoot = f.doc.querySelector(".obe-v3-backup-restore")!;
      f.remount(); await Promise.resolve();
      expect(complete).toHaveLength(2);
      complete[0]!("chosen-file"); await Promise.resolve(); await Promise.resolve();
      expect(oldRoot.querySelector(".obe-v3-backup-output-capability")!.textContent).toContain("host will check");
      expect(f.doc.querySelector(".obe-v3-backup-output-capability")!.textContent).toContain("host will check");
      complete[1]!("unsupported");
      await vi.waitFor(() => expect(f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.disabled).toBe(true));
      expect(f.doc.querySelector(".obe-v3-backup-delivery")!.textContent).toContain("System ZIP saving or sharing is not available");
    } finally { f.close(); }
  });

  it("finds and settles a selected original book operation from Backup without choosing a source", async () => {
    const f = fixture();
    f.target._v3RestoreActivationInspection = { blocked: false, records: [{ status: "pending" }] };
    const operationRoot = "ob-ebook/workspace/artifacts/ob-ebook-asset-import-11111111-2222-4333-8444-555555555555";
    const record = { operationRoot, bookId: "alpha", readingStatePolicy: "reset", responsibility: "published" };
    const previewId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    Object.assign(f.target, {
      _listOriginalV3BookAssetImportsFromSettings: vi.fn(async (_request: unknown, context: Context) => okResult(context.operationId, [record])),
      _previewV3BookAssetImportFromSettings: vi.fn(async (request: { operationRoot: string; bookId: string; workspaceId: string }, context: Context) => okResult(context.operationId, {
        ...request, previewId, status: "settle", readingStatePolicy: "reset", sourceMissing: false,
        publishedRoles: ["source", "note", "state", "book"], remainingRoles: [],
      })),
      _settleV3BookAssetImportFromSettings: vi.fn(async (_request: unknown, context: Context) => okResult(context.operationId, {
        kind: "asset-import", bookId: "alpha", status: "published", sourceMissing: false, association: "proven", reasons: [],
      })),
      _refreshV3AssetImportViews: vi.fn(async () => true),
    });
    f.remount();
    try {
      click(f, ".obe-v3-backup-maintenance-entry");
      click(f, ".obe-v3-asset-original-check"); await waitTask(f, "asset-original-list");
      expect(f.target._settleV3BookAssetImportFromSettings).not.toHaveBeenCalled();
      click(f, ".obe-v3-asset-original-inspect"); await waitTask(f, "asset-original-preview");
      expect(f.target._previewV3BookAssetImportFromSettings.mock.calls[0][0]).toEqual({ operationRoot, bookId: "alpha", workspaceId });
      expect(f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!.disabled).toBe(true);
      click(f, ".obe-v3-asset-original-consent");
      click(f, ".obe-v3-backup-primary"); await waitTask(f, "asset-resume");
      expect(f.target._settleV3BookAssetImportFromSettings).toHaveBeenCalledOnce();
      expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
      expect(f.dependencies.listAssetImportBooks).not.toHaveBeenCalled();
      expect(f.doc.querySelector(".obe-v3-backup-original-operations")!.textContent).toContain("Selected-book task finished");
      expect(JSON.stringify(getBackupRestoreTaskState(f.target))).not.toContain(previewId);
    } finally { f.close(); }
  });

  it("requires a mount-local fresh original-restore preview before settlement, independent of new-source controls", async () => {
    const f = fixture();
    const evidenceRoot = "ob-ebook-restore-activation-11111111-2222-4333-8444-555555555555";
    const stageRoot = "ob-ebook-staging-restore-11111111-2222-4333-8444-555555555555";
    const record = { root: evidenceRoot, stageRoot, manifestSha256: digest, status: "pending", continuable: false };
    f.target._v3RuntimeState = { enabled: false, reason: "workspace-uninitialized" };
    f.target._v3WorkspaceId = "";
    f.target._v3ExpectedWorkspaceId = "";
    f.target._v3RestoreActivationInspection = { blocked: true, records: [record] };
    f.target._inspectV3RestoreActivations = vi.fn(async (context: Context) => {
      f.target._v3RestoreActivationInspection = { blocked: true, records: [{ ...record }] };
      return okResult(context.operationId, true);
    });
    f.target._settleV3RestoreActivationFromSettings = vi.fn(async () => { throw createDomainError("failed", { message: "fixture dispatch ended" }); });
    const read = vi.fn(async (_path: string, context: Context) => okResult(context.operationId,
      new TextEncoder().encode(JSON.stringify({ version: 3, stageRoot, manifestSha256: digest }))));
    f.dependencies.vaultAdapter = () => ({ read } as never);
    f.remount();
    try {
      click(f, ".obe-v3-backup-maintenance-entry");
      expect(f.doc.querySelector(".obe-v3-restore-original-confirm")).toBeNull();
      click(f, ".obe-v3-restore-original-inspect"); await waitTask(f, "restore-original-preview");
      expect(read).toHaveBeenCalledOnce();
      expect(f.target._settleV3RestoreActivationFromSettings).not.toHaveBeenCalled();
      const old = f.doc.querySelector<HTMLButtonElement>(".obe-v3-restore-original-confirm")!;
      expect(old).not.toBeNull();
      f.remount(); old.click();
      expect(f.target._settleV3RestoreActivationFromSettings).not.toHaveBeenCalled();
      expect(f.doc.querySelector(".obe-v3-restore-original-confirm")).toBeNull();
      click(f, ".obe-v3-restore-original-inspect"); await waitTask(f, "restore-original-preview");
      click(f, ".obe-v3-backup-primary");
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.target).lastResult).toMatchObject({ kind: "settle-restore", outcome: "failed" }));
      expect(f.target._settleV3RestoreActivationFromSettings).toHaveBeenCalledOnce();
      expect(f.target._settleV3RestoreActivationFromSettings.mock.calls[0][0]).toEqual({ root: evidenceRoot, manifestSha256: digest });
      expect(f.dependencies.listAssetImportBooks).not.toHaveBeenCalled();
    } finally { f.close(); }
  });
});
