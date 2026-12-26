import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHomeLibraryVaultDrawer } from "../src/home-library-vault-drawer";
import { createLibrarySurfaceHostFixture } from "./helpers/library-surface-host-fixture";
import { scanNotImportedBooks, type NotImportedScanResult, type NotImportedScanRow, type NotImportedVaultFile } from "../src/not-imported-scan";

type FileRow = Extract<NotImportedScanRow, { kind: "file" }>;
const mounted: Array<() => void> = [];
afterEach(() => { for (const dispose of mounted.splice(0).reverse()) dispose(); vi.restoreAllMocks(); });

function uiText(key: string, ...args: unknown[]): string {
  return args.reduce<string>((message, value, index) => message.replace(`{${index}}`, String(value)), key);
}
function candidate(key: string, paths: string[], currentWorkspaceLibraryPaths?: string[]): FileRow {
  return { kind: "file", key, title: `${key}.epub`, paths, sha256: key.padEnd(64, "a").slice(0, 64), byteSize: 32,
    ...(currentWorkspaceLibraryPaths ? { currentWorkspaceLibraryPaths } : {}) };
}
function result(rows: NotImportedScanRow[], status: NotImportedScanResult["status"] = "complete"): NotImportedScanResult {
  return { status, rows, issues: [] };
}
function makeImportMock() {
  return vi.fn(async (_row: FileRow, _signal: AbortSignal, _path: string) => true);
}
function mount(scan: (signal: AbortSignal, freshDigests?: boolean) => Promise<NotImportedScanResult>, importFile = makeImportMock(),
  beginImportBatch?: (signal: AbortSignal) => () => Promise<unknown>) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const root = dom.window.document.createElement("main"); dom.window.document.body.append(root);
  const surfaces = createLibrarySurfaceHostFixture(root), onClose = vi.fn();
  const drawer = createHomeLibraryVaultDrawer({ root, surfaceHost: surfaces.surfaceHost, uiText, isCurrent: () => true, scan,
    importFile: (row, signal, path) => importFile(row, signal, path), beginImportBatch, onClose });
  mounted.push(() => { drawer.dispose(); surfaces.dispose(); dom.window.close(); });
  drawer.open("vault-trigger");
  const content = surfaces.scope.querySelector<HTMLElement>(".obe-home-library-vault-drawer-host");
  if (!content) throw new Error("Synthetic SDK Modal did not mount the Vault panel content");
  return { dom, root: content, drawer, surfaces, onClose, importFile };
}
function selectAll(root: HTMLElement): void {
  const keys = Array.from(root.querySelectorAll<HTMLInputElement>('[data-action="vault-select"]'))
    .map(checkbox => checkbox.dataset.candidateKey).filter((key): key is string => Boolean(key));
  for (const key of keys) {
    const checkbox = Array.from(root.querySelectorAll<HTMLInputElement>('[data-action="vault-select"]'))
      .find(item => item.dataset.candidateKey === key);
    if (!checkbox) continue;
    checkbox.checked = true;
    checkbox.dispatchEvent(new checkbox.ownerDocument.defaultView!.Event("change", { bubbles: true }));
  }
}
function submitButton(root: HTMLElement): HTMLButtonElement {
  return root.querySelector<HTMLButtonElement>('[data-action="vault-import-selected"]')!;
}
async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 0));
    if (predicate()) return;
  }
  throw new Error("Timed out waiting for the Vault drawer state");
}

describe("Vault drawer Δ06 import preflight", () => {
  it("marks only direct EPUBs in the scanned workspace Library as read-only source evidence", async () => {
    type TestFile = NotImportedVaultFile & { extension: string; stat: { size: number; ctime: number; mtime: number }; bytes: Uint8Array };
    const entries: TestFile[] = [
      ["workspace-A/library/current.epub", "current"],
      ["workspace-A/library/nested/nested.epub", "nested"],
      ["Archive/library/outside.epub", "outside"],
    ].map(([path, value]) => {
      const bytes = new TextEncoder().encode(value);
      return { path, extension: "epub", stat: { size: bytes.byteLength, ctime: 1, mtime: 1 }, bytes };
    });
    const vault = {
      getFiles: () => entries,
      getAbstractFileByPath: (path: string) => entries.find(file => file.path === path) || null,
      readBinary: async (file: TestFile) => file.bytes.slice().buffer as ArrayBuffer,
    };
    const scanned = await scanNotImportedBooks({ vault, books: [], workspaceRoot: "workspace-A", recordsComplete: true,
      signal: new AbortController().signal, isCurrent: () => true });
    expect(scanned.status).toBe("complete");
    const fileFor = (path: string): FileRow => {
      const row = scanned.rows.find(candidate => candidate.kind === "file" && candidate.paths.includes(path));
      if (!row || row.kind !== "file") throw new Error(`Missing scan row for ${path}`);
      return row;
    };
    expect(fileFor("workspace-A/library/current.epub").currentWorkspaceLibraryPaths).toEqual(["workspace-A/library/current.epub"]);
    expect(fileFor("workspace-A/library/nested/nested.epub").currentWorkspaceLibraryPaths).toEqual([]);
    expect(fileFor("Archive/library/outside.epub").currentWorkspaceLibraryPaths).toEqual([]);
  });

  it("defaults only the unique current-workspace Library source and preserves the ordinary single-path case", async () => {
    const managedPath = "workspace-A/library/Novel.epub";
    const freshScans: boolean[] = [];
    const scan = vi.fn(async (_signal: AbortSignal, freshDigests?: boolean) => {
      freshScans.push(freshDigests === true);
      return result([
        candidate("duplicate", ["Archive/Novel.epub", managedPath], [managedPath]),
        candidate("ordinary", ["Outside/Ordinary.epub"]),
      ]);
    });
    const f = mount(scan);
    await waitFor(() => f.root.querySelectorAll('[data-action="vault-select"]').length === 2);
    const managedChoice = f.root.querySelector<HTMLSelectElement>('[data-source-choice="true"][data-candidate-key="duplicate"]')!;
    expect(managedChoice.value).toBe(managedPath);
    selectAll(f.root);
    expect(submitButton(f.root).disabled).toBe(false);
    expect(f.root.querySelector(".obe-home-library-vault-count")?.textContent).toBe("Importable: 2 · Needs attention: 0");
    submitButton(f.root).click();
    await waitFor(() => !f.drawer.isOpen);
    expect(f.importFile).toHaveBeenCalledTimes(2);
    expect(f.importFile.mock.calls.map(call => call[2])).toEqual([managedPath, "Outside/Ordinary.epub"]);
    expect(freshScans).toContain(true);
  });

  it("allows submit with unresolved sources, blocks every write, preserves selections, and focuses the first missing choice", async () => {
    const ambiguous = candidate("ambiguous", ["Archive/Copy-a.epub", "Archive/Copy-b.epub"]);
    const ordinary = candidate("ordinary", ["Outside/Ordinary.epub"]);
    const importFile = makeImportMock();
    const f = mount(async () => result([ambiguous, ordinary]), importFile);
    await waitFor(() => f.root.querySelectorAll('[data-action="vault-select"]').length === 2);
    selectAll(f.root);
    const preflightSource = f.root.querySelector<HTMLSelectElement>("[data-source-choice='true'][data-candidate-key='ambiguous']")!;
    expect(preflightSource.hasAttribute("aria-invalid")).toBe(false);
    expect(preflightSource.hasAttribute("aria-describedby")).toBe(false);
    expect(submitButton(f.root).disabled).toBe(false);
    submitButton(f.root).click();
    await waitFor(() => f.dom.window.document.activeElement instanceof f.dom.window.HTMLSelectElement
      && (f.dom.window.document.activeElement as HTMLSelectElement).dataset.candidateKey === "ambiguous");
    expect(importFile).not.toHaveBeenCalled();
    expect(Array.from(f.root.querySelectorAll<HTMLInputElement>('[data-action="vault-select"]')).every(item => item.checked)).toBe(true);
    expect(f.root.querySelector(".obe-home-library-vault-action-status")?.textContent).toBe("");
    expect(f.root.querySelectorAll("[data-source-required='true']")).toHaveLength(1);
    expect(f.root.querySelectorAll(".obe-home-library-vault-error")).toHaveLength(0);
    const row = f.root.querySelector<HTMLElement>('[data-candidate-key="ambiguous"]')!;
    const source = row.querySelector<HTMLSelectElement>("[data-source-choice='true']")!;
    const descriptionId = source.getAttribute("aria-describedby");
    const description = descriptionId ? f.dom.window.document.getElementById(descriptionId) : null;
    expect(source.getAttribute("aria-invalid")).toBe("true");
    expect(description).not.toBeNull(); expect(row.contains(description)).toBe(true);
    expect(description?.getAttribute("role")).toBe("status");
    expect(description?.textContent).toBe("Choose a source file before importing.");
    expect(submitButton(f.root).querySelector(".obe-home-library-vault-button-label")?.textContent).toBe("Import");

    source.value = "Archive/Copy-a.epub"; source.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    const resolvedRow = f.root.querySelector<HTMLElement>('[data-candidate-key="ambiguous"]')!;
    const resolved = resolvedRow.querySelector<HTMLSelectElement>("[data-source-choice='true']")!;
    expect(resolved.value).toBe("Archive/Copy-a.epub");
    expect(resolved.hasAttribute("aria-invalid")).toBe(false);
    expect(resolved.hasAttribute("aria-describedby")).toBe(false);
    expect(resolvedRow.querySelector("[data-source-required='true']")).toBeNull();
  });

  it("reveals the final selected multi-path row and its single source prompt only inside the Vault scroller", async () => {
    const entries = Array.from({ length: 24 }, (_, index) => candidate(`candidate-${index}`,
      index === 23 ? ["Archive/Last-a.epub", "Archive/Last-b.epub"] : [`Outside/Book-${index}.epub`]));
    const importFile = makeImportMock(), f = mount(async () => result(entries), importFile);
    await waitFor(() => f.root.querySelectorAll('[data-action="vault-select"]').length === 24);
    const content = f.root.querySelector<HTMLElement>(".obe-home-library-vault-scroll")!;
    const dialog = content.closest<HTMLElement>(".obe-home-library-vault-drawer")!;
    let viewportHeight = 120, messageHeight = 20;
    const rect = (top: number, height: number): DOMRect => ({ x: 0, y: top, width: 340, height, top, bottom: top + height,
      left: 0, right: 340, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(f.dom.window.HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
      if (this === content) return rect(100, viewportHeight);
      if (this.matches("[data-source-choice='true']") || this.dataset.sourceRequired === "true") {
        const row = this.closest<HTMLElement>(".obe-home-library-vault-candidate");
        const index = Number(row?.dataset.candidateKey?.slice("candidate-".length));
        const top = 100 + index * 96 - content.scrollTop;
        return rect(top + (this.matches("select") ? 44 : 92), this.matches("select") ? 44 : messageHeight);
      }
      return rect(0, 0);
    });
    Object.defineProperty(content, "clientHeight", { configurable: true, value: viewportHeight });
    Object.defineProperty(content, "clientTop", { configurable: true, value: 0 });
    const lastKey = "candidate-23";
    const checkbox = f.root.querySelector<HTMLInputElement>(`[data-action="vault-select"][data-candidate-key="${lastKey}"]`)!;
    checkbox.checked = true; checkbox.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    content.scrollTop = 0; f.root.scrollTop = 17; dialog.scrollTop = 29; f.surfaces.mount.scrollTop = 31;
    f.dom.window.document.body.scrollTop = 37; f.dom.window.document.documentElement.scrollTop = 41;
    const outerScroll = [f.root.scrollTop, dialog.scrollTop, f.surfaces.mount.scrollTop,
      f.dom.window.document.body.scrollTop, f.dom.window.document.documentElement.scrollTop];
    expect(submitButton(f.root).disabled).toBe(false);
    submitButton(f.root).click();
    await waitFor(() => f.dom.window.document.activeElement instanceof f.dom.window.HTMLSelectElement
      && (f.dom.window.document.activeElement as HTMLSelectElement).dataset.candidateKey === lastKey);

    const row = f.root.querySelector<HTMLElement>(`[data-candidate-key="${lastKey}"]`)!;
    const source = row.querySelector<HTMLSelectElement>("[data-source-choice='true']")!;
    const message = row.querySelector<HTMLElement>("[data-source-required='true']")!;
    expect(f.dom.window.document.activeElement).toBe(source);
    expect(row.querySelectorAll("[data-source-required='true'], .obe-home-library-vault-error")).toHaveLength(1);
    expect(row.textContent).toContain("Choose a source file before importing.");
    expect(f.root.querySelector(".obe-home-library-vault-action-status")?.textContent).toBe("");
    expect(Array.from(f.root.querySelectorAll<HTMLInputElement>('[data-action="vault-select"]')).filter(item => item.checked).map(item => item.dataset.candidateKey))
      .toEqual([lastKey]);
    expect(importFile).not.toHaveBeenCalled();
    expect(content.scrollTop).toBeGreaterThan(0);
    expect(source.getBoundingClientRect().top).toBeGreaterThanOrEqual(100);
    expect(message.getBoundingClientRect().bottom).toBeLessThanOrEqual(220);
    expect([f.root.scrollTop, dialog.scrollTop, f.surfaces.mount.scrollTop,
      f.dom.window.document.body.scrollTop, f.dom.window.document.documentElement.scrollTop]).toEqual(outerScroll);

    // Synthetic large-text/short-sheet geometry: keep the focused control visible when both notices cannot fit.
    viewportHeight = 60; messageHeight = 45;
    Object.defineProperty(content, "clientHeight", { configurable: true, value: viewportHeight });
    content.scrollTop = 0;
    submitButton(f.root).click();
    await waitFor(() => f.dom.window.document.activeElement instanceof f.dom.window.HTMLSelectElement
      && (f.dom.window.document.activeElement as HTMLSelectElement).dataset.candidateKey === lastKey);
    const shortSource = f.root.querySelector<HTMLSelectElement>(`[data-source-choice='true'][data-candidate-key='${lastKey}']`)!;
    const shortMessage = f.root.querySelector<HTMLElement>(`[data-candidate-key='${lastKey}'] [data-source-required='true']`)!;
    expect(shortSource.getBoundingClientRect().top).toBeGreaterThanOrEqual(100);
    expect(shortSource.getBoundingClientRect().bottom).toBeLessThanOrEqual(160);
    expect(shortMessage.getBoundingClientRect().bottom).toBeGreaterThan(160);
    content.scrollTop += shortMessage.getBoundingClientRect().bottom - 160;
    expect(shortMessage.getBoundingClientRect().top).toBeGreaterThanOrEqual(100);
    expect(shortMessage.getBoundingClientRect().bottom).toBeLessThanOrEqual(160);
    expect(importFile).not.toHaveBeenCalled();
    expect([f.root.scrollTop, dialog.scrollTop, f.surfaces.mount.scrollTop,
      f.dom.window.document.body.scrollTop, f.dom.window.document.documentElement.scrollTop]).toEqual(outerScroll);
  });

  it("does not switch to a replacement path after the selected source disappears", async () => {
    const original = candidate("moving", ["External/Copy.epub", "workspace-A/library/Original.epub"], ["workspace-A/library/Original.epub"]);
    const replaced = candidate("moving", ["External/Copy.epub", "workspace-A/library/Replacement.epub"], ["workspace-A/library/Replacement.epub"]);
    const other = candidate("other", ["Outside/Other.epub"]);
    let scans = 0;
    const scan = vi.fn(async () => result(++scans === 1 ? [original, other] : [replaced, other]));
    const importFile = makeImportMock();
    const f = mount(scan, importFile);
    await waitFor(() => f.root.querySelectorAll('[data-action="vault-select"]').length === 2);
    selectAll(f.root); f.drawer.refresh();
    await waitFor(() => scans === 2 && f.root.querySelector<HTMLSelectElement>('[data-source-choice="true"][data-candidate-key="moving"]')?.value === "");
    expect(submitButton(f.root).disabled).toBe(false);
    submitButton(f.root).click();
    await waitFor(() => f.dom.window.document.activeElement instanceof f.dom.window.HTMLSelectElement
      && (f.dom.window.document.activeElement as HTMLSelectElement).dataset.candidateKey === "moving");
    const source = f.root.querySelector<HTMLSelectElement>('[data-source-choice="true"][data-candidate-key="moving"]')!;
    expect(f.dom.window.document.activeElement).toBe(source);
    expect(source.value).toBe("");
    expect(importFile).not.toHaveBeenCalled();
    expect(Array.from(f.root.querySelectorAll<HTMLInputElement>('[data-action="vault-select"]')).every(item => item.checked)).toBe(true);
    expect(f.root.textContent).toContain("The selected source is no longer available. Choose a current path.");
    expect(submitButton(f.root).querySelector(".obe-home-library-vault-button-label")?.textContent).toBe("Import");
  });

  it("keeps the displayed source synchronized after an explicit choice is deselected and reselected", async () => {
    const managed = "workspace-A/library/Preferred.epub", external = "Archive/Alternate.epub";
    const row = candidate("toggle", [managed, external], [managed]);
    const f = mount(async () => result([row]));
    await waitFor(() => f.root.querySelector('[data-action="vault-select"]') !== null);
    const checkbox = () => f.root.querySelector<HTMLInputElement>('[data-action="vault-select"]')!;
    checkbox().checked = true; checkbox().dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    let source = f.root.querySelector<HTMLSelectElement>("[data-source-choice]")!;
    expect(source.value).toBe(managed);
    source.value = external; source.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    source = f.root.querySelector<HTMLSelectElement>("[data-source-choice]")!;
    expect(source.value).toBe(external);
    checkbox().checked = false; checkbox().dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    expect((f.root.querySelector<HTMLSelectElement>("[data-source-choice]")!).value).toBe(managed);
    checkbox().checked = true; checkbox().dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    expect((f.root.querySelector<HTMLSelectElement>("[data-source-choice]")!).value).toBe(managed);
    submitButton(f.root).click();
    await waitFor(() => !f.drawer.isOpen);
    expect(f.importFile.mock.calls.map(call => call[2])).toEqual([managed]);
  });

  it("reveals a search-hidden selected row before focusing its missing source", async () => {
    const hidden = candidate("hidden", ["Archive/Hidden-a.epub", "Archive/Hidden-b.epub"]);
    const visible = candidate("visible", ["Outside/Visible.epub"]);
    const importFile = makeImportMock();
    const f = mount(async () => result([hidden, visible]), importFile);
    await waitFor(() => f.root.querySelectorAll('[data-action="vault-select"]').length === 2);
    const hiddenCheckbox = f.root.querySelector<HTMLInputElement>('[data-action="vault-select"][data-candidate-key="hidden"]')!;
    hiddenCheckbox.checked = true; hiddenCheckbox.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    const search = f.root.querySelector<HTMLInputElement>('[data-focus="vault-search"]')!;
    search.value = "visible"; search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
    expect(f.root.querySelector('[data-candidate-key="hidden"]')).toBeNull();
    submitButton(f.root).click();
    await waitFor(() => f.dom.window.document.activeElement instanceof f.dom.window.HTMLSelectElement
      && (f.dom.window.document.activeElement as HTMLSelectElement).dataset.candidateKey === "hidden");
    expect(f.root.querySelector('[data-candidate-key="hidden"]')).not.toBeNull();
    expect((f.root.querySelector('[data-focus="vault-search"]') as HTMLInputElement).value).toBe("visible");
    expect(importFile).not.toHaveBeenCalled();
  });

  it("does not count an unselected candidate's invalidated draft source as a batch failure", async () => {
    const before = candidate("draft", ["Archive/A.epub", "Archive/B.epub"]);
    const after = candidate("draft", ["Archive/A.epub", "Archive/C.epub"]);
    const selected = candidate("selected", ["Outside/Selected.epub"]);
    let scans = 0;
    const scan = vi.fn(async () => result(++scans === 1 ? [before, selected] : [after, selected]));
    const f = mount(scan);
    await waitFor(() => f.root.querySelectorAll('[data-action="vault-select"]').length === 2);
    const draftSource = f.root.querySelector<HTMLSelectElement>('[data-source-choice="true"][data-candidate-key="draft"]')!;
    draftSource.value = "Archive/B.epub"; draftSource.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    f.drawer.refresh();
    await waitFor(() => scans === 2 && f.root.querySelector<HTMLSelectElement>('[data-source-choice="true"][data-candidate-key="draft"]')?.value === "");
    const selectedCheckbox = f.root.querySelector<HTMLInputElement>('[data-action="vault-select"][data-candidate-key="selected"]')!;
    selectedCheckbox.checked = true; selectedCheckbox.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    submitButton(f.root).click();
    await waitFor(() => !f.drawer.isOpen);
    expect(f.importFile.mock.calls.map(call => call[2])).toEqual(["Outside/Selected.epub"]);
    expect(f.onClose).toHaveBeenCalledOnce();
  });

  it("reports partial success and retries only failed rows", async () => {
    const first = candidate("first", ["Outside/First.epub"]);
    const second = candidate("second", ["Outside/Second.epub"]);
    const scan = vi.fn(async () => result([first, second]));
    const attempts = new Map<string, number>();
    const importFile = vi.fn(async (row: FileRow, _signal: AbortSignal, _path: string) => {
      const count = (attempts.get(row.key) || 0) + 1;
      attempts.set(row.key, count);
      if (row.key === "second" && count === 1) throw new Error("The EPUB could not be parsed. Try another file.");
      return true;
    });
    const f = mount(scan, importFile);
    await waitFor(() => f.root.querySelectorAll('[data-action="vault-select"]').length === 2);
    selectAll(f.root); submitButton(f.root).click();
    await waitFor(() => f.root.textContent?.includes("Import results: 1 successful, 1 failed. Only failed files remain selected.") === true);
    expect(f.root.textContent).toContain("Action failed: The EPUB could not be parsed. Try another file.");
    expect(submitButton(f.root).querySelector(".obe-home-library-vault-button-label")?.textContent).toBe("Retry failed files");
    expect(f.root.querySelectorAll('[data-action="vault-select"]')).toHaveLength(1);
    expect((f.root.querySelector('[data-action="vault-select"]') as HTMLInputElement).checked).toBe(true);
    submitButton(f.root).click();
    await waitFor(() => !f.drawer.isOpen);
    expect(attempts.get("first")).toBe(1);
    expect(attempts.get("second")).toBe(2);
  });

  it("treats a global Vault index failure as recoverable, not an empty candidate list", async () => {
    let scanAttempts = 0;
    const scan = vi.fn(async () => ++scanAttempts === 1
      ? { status: "partial" as const, rows: [], issues: [{ kind: "vault-unavailable" as const }] }
      : result([]));
    const f = mount(scan);
    await waitFor(() => f.root.querySelector('[data-action="retry-vault-scan"]') !== null);
    expect(f.root.textContent).toContain("Could not scan book files.");
    expect(f.root.querySelector(".obe-home-library-vault-empty")).toBeNull();
    (f.root.querySelector('[data-action="retry-vault-scan"]') as HTMLButtonElement).click();
    await waitFor(() => scan.mock.calls.length === 2 && f.root.querySelector(".obe-home-library-vault-empty") !== null);
    expect(f.root.textContent).toContain("No unimported EPUB files found.");
  });

  it("keeps cancellation in the alert region with the existing retry focus key", async () => {
    const row = candidate("ready", ["Inbox/ready.epub"]);
    const scan = vi.fn(async () => result([row])).mockResolvedValueOnce(result([], "cancelled"));
    const { root, importFile } = mount(scan);
    await waitFor(() => Boolean(root.querySelector('[data-action="retry-vault-scan"]')));
    expect(root.querySelector('.obe-home-library-vault-error[role="alert"]')?.textContent)
      .toBe("Candidate scan was cancelled. Refresh the list to try again.");
    const retry = root.querySelector<HTMLButtonElement>('[data-action="retry-vault-scan"]')!;
    expect(retry.dataset.focus).toBe("vault-retry");
    expect(submitButton(root).disabled).toBe(true);
    retry.click();
    await waitFor(() => Boolean(root.querySelector('[data-candidate-key="ready"]')));
    expect(root.querySelector('[data-action="retry-vault-scan"]')).toBeNull();
    expect(scan).toHaveBeenCalledTimes(2);
    expect(importFile).not.toHaveBeenCalled();
  });

  it("publishes an accepted batch once without allowing it to update a reopened drawer", async () => {
    const rows = [candidate("first", ["Inbox/first.epub"]), candidate("next", ["Inbox/next.epub"])];
    let settleImport!: (accepted: boolean) => void;
    const held = new Promise<boolean>(resolve => { settleImport = resolve; });
    const importFile = makeImportMock().mockImplementationOnce(() => held);
    const publish = vi.fn(async () => {}), begin = vi.fn((_signal: AbortSignal) => publish);
    const { drawer, root, onClose } = mount(async () => result(rows), importFile, begin);
    const choices = () => Array.from(root.querySelectorAll<HTMLInputElement>('[data-action="vault-select"]'));
    try {
      await waitFor(() => choices().length === 2);
      selectAll(root);
      submitButton(root).click();
      await waitFor(() => importFile.mock.calls.length === 1);
      expect(importFile.mock.calls[0]?.[2]).toBe("Inbox/first.epub");
      expect(begin).toHaveBeenCalledOnce();
      const taskSignal = begin.mock.calls[0]?.[0];
      expect(importFile.mock.calls[0]?.[1]).toBe(taskSignal);
      expect(publish).not.toHaveBeenCalled();

      drawer.close(false);
      expect(taskSignal?.aborted).toBe(true);
      drawer.open("next-visit");
      await waitFor(() => choices().length === 2 && choices().every(box => !box.checked && !box.disabled));
      settleImport(true);
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(publish).toHaveBeenCalledOnce();
      expect(importFile).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledExactlyOnceWith("vault-trigger", false);
      expect(drawer.isOpen).toBe(true);
      expect(choices().map(box => [box.dataset.candidateKey, box.checked])).toEqual([["first", false], ["next", false]]);
    } finally {
      settleImport(true);
    }
  });
});
