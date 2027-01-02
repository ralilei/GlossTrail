import { createEl } from "./document-elements";
import type { NotImportedScanIssueKind, NotImportedScanResult, NotImportedScanRow } from "./not-imported-scan";
import { homeLibraryImportDirectoryIssueFrom, homeLibraryImportDirectoryIssueText } from "./home-library-import-issue";
import { revalidateHomeLibrarySource, resolveHomeLibrarySource, snapshotHomeLibrarySource } from "./home-library-source-selection";
import { isComposingKey } from "./keyboard-composition";
import type { LibrarySurfaceHandle, LibrarySurfaceHost } from "./library-surface-host";

export type HomeLibraryImportOutcome = boolean;

export interface HomeLibraryVaultDrawerOptions {
  root: HTMLElement;
  surfaceHost: LibrarySurfaceHost;
  uiText: (key: string, ...args: unknown[]) => string;
  icon?: (element: HTMLElement, name: string) => void;
  locale?: string;
  isCurrent: () => boolean;
  scan: (signal: AbortSignal, freshDigests?: boolean) => Promise<NotImportedScanResult>;
  importFile: (row: Extract<NotImportedScanRow, { kind: "file" }>, signal: AbortSignal, selectedPath: string) => HomeLibraryImportOutcome | Promise<HomeLibraryImportOutcome>;
  beginImportBatch?: (signal: AbortSignal) => () => Promise<unknown>;
  onImportSuccess?: () => void | Promise<unknown>;
  onClose: (returnFocus: string | null, restoreFocus: boolean) => void;
}

export interface HomeLibraryVaultDrawer {
  readonly isOpen: boolean;
  open(returnFocus: string | null): void;
  refresh(): void;
  refreshLocale(locale?: string): void;
  close(restoreFocus?: boolean): void;
  dispose(): void;
}

const issueLabels: Record<NotImportedScanIssueKind, string> = {
  "invalid-request": "The scan request was invalid",
  "invalid-workspace-root": "The workspace folder could not be checked",
  "records-incomplete": "Library records are incomplete",
  "invalid-book": "A library record could not be checked",
  "invalid-index-entry": "A book-file entry could not be checked",
  "unsafe-path": "An unsafe book-file path was skipped",
  "vault-unavailable": "Book files could not be listed",
  "read-failed": "A book file could not be read",
  "invalid-file-bytes": "A file could not be verified",
  "file-changed": "A file changed during the scan",
  "index-changed": "The book-file index changed during the scan",
  "books-changed": "The library changed during the scan",
};

let nextVaultDrawerId = 0;

function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || path;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validScan(value: unknown): value is NotImportedScanResult {
  if (!value || typeof value !== "object") return false;
  const result = value as NotImportedScanResult;
  return Array.isArray(result.rows) && Array.isArray(result.issues)
    && ["complete", "partial", "cancelled"].includes(result.status);
}

/** A local, read-only candidate selector. Import authority remains with the injected host callback. */
export function createHomeLibraryVaultDrawer(options: HomeLibraryVaultDrawerOptions): HomeLibraryVaultDrawer {
  let locale = options.locale;
  const doc = options.root.ownerDocument, text = options.uiText;
  const mobile = options.root.classList.contains("obe-home-library-mobile");
  let surface: LibrarySurfaceHandle | null = null, composing = false;
  let disposed = false, open = false, busy = false, pendingRefresh = false;
  let scanState: "idle" | "loading" | "ready" | "error" = "idle";
  let result: NotImportedScanResult | null = null, scanError = "", actionStatus = "";
  let directoryBlocked = false;
  let query = "", selected = new Set<string>(), rowErrors = new Map<string, string>(), sourceErrors = new Map<string, string>();
  const sourceRequired = new Set<string>();
  let focusRevealKey: string | null = null;
  let scanController: AbortController | null = null, importController: AbortController | null = null;
  let scanRevision = 0, ownerEpoch = 0, returnFocus: string | null = null;
  let selectedPaths = new Map<string, string>();
  const staleSelectedRows = new Map<string, Extract<NotImportedScanRow, { kind: "file" }>>();
  const staleSelectedChangedPaths = new Map<string, Set<string>>();
  const sourceNeedsReview = new Set<string>();
  const reconfirmationRequired = new Map<string, Set<string>>();
  const completedKeys = new Set<string>();
  const instanceId = ++nextVaultDrawerId;

  const host = createEl(doc, "div");
  host.className = "obe-home-library-vault-drawer-host";
  host.hidden = true;
  const dialog = createEl(doc, "section");
  dialog.className = "obe-home-library-vault-drawer";
  host.append(dialog);

  function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent: HTMLElement, value?: string): HTMLElementTagNameMap[K] {
    const node = createEl(doc, tag); if (cls) node.className = cls;
    if (value !== undefined) node.textContent = value;
    parent.append(node); return node;
  }
  function button(parent: HTMLElement, label: string, action: string, focus?: string, iconName?: string) {
    const node = make("button", "obe-home-library-vault-button", parent);
    node.type = "button"; node.dataset.action = action; node.setAttribute("aria-label", label); node.title = label;
    if (focus) node.dataset.focus = focus;
    if (iconName) {
      const glyph = make("span", "obe-home-library-icon", node); glyph.setAttribute("aria-hidden", "true"); options.icon?.(glyph, iconName);
    }
    if (!iconName || action === "vault-import-selected") make("span", "obe-home-library-vault-button-label", node, label);
    return node;
  }
  const header = make("header", "obe-home-library-vault-header", dialog);
  const title = make("h2", "", header, text("Import from Vault")); title.id = `obe-home-library-vault-title-${instanceId}`;
  const closeButton = button(header, text("Close Vault import"), "close-vault-import", "vault-close", "x");
  const description = make("p", "obe-home-library-vault-description", header, text("Choose files not yet imported into the library."));
  const searchBar = make("div", "obe-home-library-vault-search", dialog);
  const searchLabel = make("label", "obe-home-library-search-entry", searchBar);
  const searchIcon = make("span", "obe-home-library-icon", searchLabel);
  searchIcon.setAttribute("aria-hidden", "true"); options.icon?.(searchIcon, "search");
  const search = make("input", "obe-home-library-vault-search-input", searchLabel);
  search.type = "search"; search.autocomplete = "off"; search.spellcheck = false;
  search.placeholder = text("Search Vault files"); search.setAttribute("aria-label", search.placeholder); search.dataset.focus = "vault-search";
  const searchClear = button(searchBar, text("Clear search"), "vault-clear-search", "vault-clear-search", "x"); searchClear.hidden = true;
  if (mobile) search.enterKeyHint = "search";

  function syncStaticLabels() {
    host.lang = locale ?? "";
    title.textContent = text("Import from Vault");
    const closeLabel = text("Close Vault import");
    closeButton.setAttribute("aria-label", closeLabel);
    closeButton.title = closeLabel;
    description.textContent = text("Choose files not yet imported into the library.");
    search.placeholder = text("Search Vault files");
    search.setAttribute("aria-label", search.placeholder);
    const clearLabel = text("Clear search");
    searchClear.setAttribute("aria-label", clearLabel);
    searchClear.title = clearLabel;
    surface?.setTitle?.(title.textContent);
  }
  const content = make("div", "obe-home-library-vault-scroll", dialog);
  content.setAttribute("aria-busy", "false");
  const footer = make("footer", "obe-home-library-vault-footer", dialog);
  const selectionLabel = make("span", "obe-home-library-vault-selection", footer, text("Selected {0} files", 0));
  selectionLabel.setAttribute("role", "status"); selectionLabel.setAttribute("aria-live", "polite");
  const footerStatus = make("p", "obe-home-library-vault-action-status", footer);
  footerStatus.dataset.empty = "true"; footerStatus.setAttribute("aria-hidden", "true");
  const submit = button(footer, text("Import"), "vault-import-selected", "vault-import-selected", "plus");
  submit.classList.add("obe-home-library-primary");

  function current(): boolean {
    try { return !disposed && open && options.root.isConnected && host.isConnected && options.isCurrent(); }
    catch { return false; }
  }
  function fileRows(source = result): Array<Extract<NotImportedScanRow, { kind: "file" }>> {
    return source?.rows.filter((row): row is Extract<NotImportedScanRow, { kind: "file" }> =>
      row.kind === "file" && row.paths.length > 0 && !completedKeys.has(row.key)) || [];
  }
  function displayedRows(): Array<Extract<NotImportedScanRow, { kind: "file" }>> {
    const currentRows = fileRows(), currentKeys = new Set(currentRows.map(row => row.key));
    return [...currentRows, ...[...staleSelectedRows.entries()]
      .filter(([key]) => selected.has(key) && !currentKeys.has(key)).map(([, row]) => row)];
  }
  function selectedPath(row: Extract<NotImportedScanRow, { kind: "file" }>): string | undefined {
    return resolveHomeLibrarySource(row, selectedPaths.get(row.key), sourceNeedsReview.has(row.key));
  }
  function matchingRows() {
    const folded = query.normalize("NFKC").trim().toLocaleLowerCase(locale);
    const all = displayedRows();
    const rows = all.filter(row => !folded || [row.title, ...row.paths, ...row.paths.map(fileName)]
      .some(value => value.normalize("NFKC").toLocaleLowerCase(locale).includes(folded)));
    if (!focusRevealKey || rows.some(row => row.key === focusRevealKey)) return rows;
    const revealed = all.find(row => row.key === focusRevealKey);
    return revealed ? [revealed, ...rows] : rows;
  }
  function needsAttention(row: Extract<NotImportedScanRow, { kind: "file" }>): boolean {
    return staleSelectedRows.get(row.key) === row || reconfirmationRequired.has(row.key)
      || sourceNeedsReview.has(row.key) || sourceRequired.has(row.key) || sourceErrors.has(row.key) || rowErrors.has(row.key)
      || directoryBlocked || scanState !== "ready" || result?.status !== "complete"
      || row.paths.length > 1 && !selectedPath(row);
  }
  function updateVisibleCount() {
    const count = content.querySelector<HTMLElement>(".obe-home-library-vault-count");
    if (!count) return;
    const rows = matchingRows(), importable = rows.filter(row => !needsAttention(row)).length;
    count.textContent = text("Importable: {0} · Needs attention: {1}", importable, rows.length - importable);
  }
  function notice(parent: HTMLElement, value: string, alert = false) {
    const node = make("p", alert ? "obe-home-library-vault-error" : "obe-home-library-vault-notice", parent, value);
    node.setAttribute("role", alert ? "alert" : "status"); return node;
  }
  function requiredSourcePromptId(key: string): string {
    return `obe-home-library-vault-required-source-${instanceId}-${encodeURIComponent(key)}`;
  }
  function renderIssues(parent: HTMLElement, scan: NotImportedScanResult) {
    if (!scan.issues.length) return;
    const details = make("details", "obe-home-library-vault-issues", parent);
    make("summary", "", details, text("Scan details ({0})", scan.issues.length));
    const list = make("ul", "", details);
    for (const issue of scan.issues) make("li", "", list, issue.path
      ? text("Scan issue at {0}: {1}", issue.path, text(issueLabels[issue.kind]))
      : text("Scan issue: {0}", text(issueLabels[issue.kind])));
  }
  function renderRows() {
    const top = content.scrollTop;
    searchClear.hidden = !search.value; searchClear.disabled = !search.value;
    content.replaceChildren(); content.setAttribute("aria-busy", String(scanState === "loading" || busy));
    if (scanState === "loading") notice(content, text("Scanning book files…"));
    if (scanState === "error") {
      notice(content, scanError || text("Could not scan book files."), true);
      const retry = button(content, text("Retry"), "retry-vault-scan", "vault-retry"); retry.classList.add("obe-home-library-secondary");
    }
    const globalIndexFailure = result?.status === "partial" && result.issues.some(issue => issue.kind === "vault-unavailable");
    if (result?.status === "partial" && !globalIndexFailure) {
      notice(content, text("Partial scan: some files could not be checked."));
      renderIssues(content, result);
    }
    if (globalIndexFailure) {
      notice(content, text("Could not scan book files."), true);
      renderIssues(content, result!);
      const retry = button(content, text("Retry"), "retry-vault-scan", "vault-retry"); retry.classList.add("obe-home-library-secondary");
    }
    if (result?.status === "cancelled" && scanState === "ready") {
      notice(content, text("Candidate scan was cancelled. Refresh the list to try again."), true);
      const retry = button(content, text("Retry"), "retry-vault-scan", "vault-retry"); retry.classList.add("obe-home-library-secondary");
    }
    if (result?.importDirectoryIssue) notice(content, homeLibraryImportDirectoryIssueText(result.importDirectoryIssue, text), true);
    const all = displayedRows();
    if (result && scanState !== "error" && !all.length && !globalIndexFailure && !result.importDirectoryIssue) {
      const empty = make("section", "obe-home-library-vault-empty", content);
      make("h3", "", empty, text(result.status === "partial" ? "No confirmed candidates" : "No unimported EPUB files found."));
      make("p", "", empty, text(result.status === "partial" ? "Only items confirmed by the scan are shown." : "The library and workspace files are up to date."));
    } else if (all.length) {
      const rows = matchingRows();
      if (!rows.length) {
        const empty = make("section", "obe-home-library-vault-empty", content);
        make("h3", "", empty, text("No files match your search."));
        make("p", "", empty, text("Change or clear the Vault search to see files."));
      } else {
        const importableCount = rows.filter(row => !needsAttention(row)).length;
        const attentionCount = rows.length - importableCount;
        if (rows.length) make("p", "obe-home-library-vault-count", content,
          text("Importable: {0} · Needs attention: {1}", importableCount, attentionCount));
        const list = make("div", "obe-home-library-vault-candidates", content);
        for (const row of rows) {
          const stale = staleSelectedRows.get(row.key) === row;
          const item = make("article", "obe-home-library-vault-candidate", list);
          item.dataset.candidateKey = row.key;
          if (stale) item.dataset.staleSource = "true";
          const checkboxLabel = make("label", "obe-home-library-vault-checkbox", item);
          const checkbox = make("input", "", checkboxLabel); checkbox.type = "checkbox"; checkbox.dataset.action = "vault-select";
          checkbox.dataset.candidateKey = row.key; checkbox.checked = selected.has(row.key);
          checkbox.disabled = busy || scanState !== "ready" || result?.status !== "complete";
          checkbox.setAttribute("aria-label", text("Select {0}", fileName(row.paths[0])));
          const copy = make("div", "obe-home-library-vault-copy", checkboxLabel);
          make("h3", "", copy, fileName(row.paths[0]));
          if (row.paths.length > 1) make("p", "", copy, text("{0} copies contain the same verified EPUB.", row.paths.length));
          for (const path of row.paths) make("p", "obe-home-library-vault-path", item, path);
          let source: HTMLSelectElement | null = null, sourceDescription: HTMLElement | null = null;
          if (!stale && (row.paths.length > 1 || sourceNeedsReview.has(row.key))) {
            const sourceLabel = make("label", "obe-home-library-vault-source-label", item, text("Choose a source file for {0}", fileName(row.paths[0])));
            source = make("select", "obe-home-library-vault-source", sourceLabel);
            source.dataset.sourceChoice = "true"; source.dataset.candidateKey = row.key;
            source.disabled = busy || scanState !== "ready" || result?.status !== "complete";
            const placeholder = make("option", "", source, text("Choose a source file"));
            placeholder.value = ""; placeholder.disabled = true;
            for (const path of row.paths) { const option = make("option", "", source, path); option.value = path; }
            source.value = selectedPath(row) || ""; source.dataset.focus = `vault-source:${row.key}`;
            if (!selectedPath(row) && selected.has(row.key) && !sourceErrors.has(row.key)) {
              sourceDescription = notice(item, text("Choose a source file before importing."));
              sourceDescription.dataset.sourceRequired = "true";
            }
          }
          const changedPaths = reconfirmationRequired.get(row.key);
          if (changedPaths?.size) {
            const changedNotice = notice(item, text("File changed at {0}. Select it again to confirm the new version.", [...changedPaths].join(", ")));
            changedNotice.dataset.reconfirmationRequired = "true";
          }
          const staleChangedPaths = staleSelectedChangedPaths.get(row.key);
          if (stale && staleChangedPaths?.size) {
            sourceDescription = notice(item, text("File changed at {0}. Select it again to confirm the new version.", [...staleChangedPaths].join(", ")));
            sourceDescription.dataset.reconfirmationRequired = "true";
          } else {
            const error = stale ? text("Some selected files are no longer available. The list was refreshed.")
              : sourceErrors.get(row.key) || rowErrors.get(row.key);
            if (error) sourceDescription = notice(item, error, true);
          }
          if (stale && sourceDescription) {
            sourceDescription.id = requiredSourcePromptId(row.key);
            checkbox.setAttribute("aria-invalid", "true"); checkbox.setAttribute("aria-describedby", sourceDescription.id);
          }
          if (source && sourceRequired.has(row.key) && sourceDescription) {
            sourceDescription.id = requiredSourcePromptId(row.key);
            source.setAttribute("aria-invalid", "true");
            source.setAttribute("aria-describedby", sourceDescription.id);
          }
        }
      }
    }
    content.scrollTop = top;
  }
  function renderFooter() {
    selectionLabel.textContent = text("Selected {0} files", selected.size);
    const selectedRows = fileRows().filter(row => selected.has(row.key));
    submit.disabled = busy || selected.size === 0 || selectedRows.length !== selected.size
      || scanState !== "ready" || result?.status !== "complete";
    const failedSelected = !directoryBlocked && selectedRows.some(row => rowErrors.has(row.key) && Boolean(selectedPath(row)));
    const submitLabel = text(busy ? "Importing…" : failedSelected ? "Retry failed files" : "Import");
    submit.querySelector(".obe-home-library-vault-button-label")!.textContent = submitLabel;
    submit.setAttribute("aria-label", submitLabel);
    submit.title = submitLabel;
    closeButton.disabled = busy;
    let status = actionStatus;
    // Search may hide the only row explaining why a checked source disappeared
    // or why its replacement needs a new choice. Restore the inline-only message
    // as soon as that row is visible again; never change the selection here.
    if (!status && query && (reconfirmationRequired.size || staleSelectedRows.size)) {
      const visible = new Set(matchingRows().map(row => row.key));
      const visibleChangedPaths = new Set([...reconfirmationRequired, ...staleSelectedChangedPaths]
        .flatMap(([key, paths]) => visible.has(key) ? [...paths] : []));
      const hiddenChangedPaths = new Set([...reconfirmationRequired, ...staleSelectedChangedPaths]
        .flatMap(([key, paths]) => visible.has(key) ? [] : [...paths].filter(path => !visibleChangedPaths.has(path))));
      if (hiddenChangedPaths.size) status = text("File changed at {0}. Select it again to confirm the new version.", [...hiddenChangedPaths].join(", "));
      else if ([...staleSelectedRows.keys()].some(key => !visible.has(key) && !staleSelectedChangedPaths.has(key))) {
        status = text("Some selected files are no longer available. The list was refreshed.");
      }
    }
    footerStatus.textContent = status;
    footerStatus.dataset.empty = String(!status);
    footerStatus.setAttribute("aria-hidden", String(!status));
    footerStatus.setAttribute("role", status ? "status" : "presentation");
  }
  function revealVaultSource(source: HTMLSelectElement, message: HTMLElement | null) {
    const viewport = content.getBoundingClientRect(), visibleTop = viewport.top + content.clientTop;
    const visibleHeight = content.clientHeight || Math.max(0, viewport.height - content.clientTop * 2);
    if (visibleHeight <= 0) return;
    const visibleBottom = visibleTop + visibleHeight;
    const sourceRect = source.getBoundingClientRect(), messageRect = message?.getBoundingClientRect();
    if (sourceRect.height <= 0) return;
    let targetTop = sourceRect.top, targetBottom = sourceRect.bottom;
    if (messageRect && messageRect.height > 0) {
      targetTop = Math.min(targetTop, messageRect.top);
      targetBottom = Math.max(targetBottom, messageRect.bottom);
    }
    // With large text in a short sheet the pair may not fit. Keep the focused select in view; the inline error remains next in this same scroll flow.
    const revealTop = (top: number) => { content.scrollTop = Math.max(0, Math.floor(content.scrollTop + top - visibleTop)); };
    const revealBottom = (bottom: number) => { content.scrollTop = Math.ceil(content.scrollTop + bottom - visibleBottom); };
    if (targetBottom - targetTop > visibleHeight) {
      if (sourceRect.height > visibleHeight) {
        if (sourceRect.top < visibleTop || sourceRect.top >= visibleBottom) revealTop(sourceRect.top);
      } else if (sourceRect.top < visibleTop) revealTop(sourceRect.top);
      else if (sourceRect.bottom > visibleBottom) revealBottom(sourceRect.bottom);
      return;
    }
    // Browser scroll positions can round to whole pixels even when row bounds are fractional.
    if (targetTop < visibleTop) revealTop(targetTop);
    else if (targetBottom > visibleBottom) revealBottom(targetBottom);
  }
  function focusMissingSource(key: string) {
    const source = Array.from(dialog.querySelectorAll<HTMLSelectElement>("[data-source-choice='true']"))
      .find(node => node.dataset.candidateKey === key);
    if (!source) return;
    const candidate = source.closest<HTMLElement>(".obe-home-library-vault-candidate");
    const message = candidate?.querySelector<HTMLElement>("[data-source-required='true'], .obe-home-library-vault-error") || null;
    source.focus({ preventScroll: true });
    revealVaultSource(source, message);
  }
  function render() { syncStaticLabels(); renderRows(); renderFooter(); }
  function stillOwns(owner: { controller: AbortController; revision: number; epoch: number }) {
    return current() && !owner.controller.signal.aborted && owner.revision === scanRevision && owner.epoch === ownerEpoch
      && scanController === owner.controller;
  }
  async function scanNow(force = false, freshDigests = false) {
    if (!current()) return;
    if (busy && !force) { pendingRefresh = true; return; }
    scanController?.abort();
    const controller = new AbortController(), owner = { controller, revision: ++scanRevision, epoch: ownerEpoch };
    scanController = controller; scanState = "loading"; scanError = ""; render();
    try {
      const scanned = await options.scan(controller.signal, freshDigests);
      if (!stillOwns(owner)) return;
      if (!validScan(scanned)) throw new Error("Invalid candidate scan result");
      const previouslyVisibleRows = new Map(fileRows().map(row => [row.key, structuredClone(row)]));
      directoryBlocked = Boolean(scanned.importDirectoryIssue);
      if (scanned.status === "cancelled") {
        result = scanned; scanState = "ready";
      } else {
        result = structuredClone(scanned); scanState = "ready";
        if (scanned.status === "complete") {
          const freshRows = new Map(fileRows(scanned).map(row => [row.key, row]));
          const valid = new Set(freshRows.keys());
          const freshRowsByPath = new Map<string, Extract<NotImportedScanRow, { kind: "file" }>>();
          for (const row of freshRows.values()) for (const path of row.paths) freshRowsByPath.set(path, row);
          const changedSelections = new Set<string>(), changedSelectionPaths = new Map<string, Set<string>>();
          for (const key of new Set([...selected, ...rowErrors.keys()])) {
            const previous = previouslyVisibleRows.get(key) || staleSelectedRows.get(key);
            if (!previous) continue;
            const currentRow = freshRows.get(key);
            for (const path of previous.paths) {
              if (currentRow?.paths.includes(path)) continue;
              const replacement = freshRowsByPath.get(path);
              if (!replacement || replacement.key === key) continue;
              const paths = reconfirmationRequired.get(replacement.key) || new Set<string>();
              paths.add(path); reconfirmationRequired.set(replacement.key, paths);
              changedSelections.add(key);
              const selectionPaths = changedSelectionPaths.get(key) || new Set<string>();
              selectionPaths.add(path); changedSelectionPaths.set(key, selectionPaths);
            }
          }
          if (changedSelections.size) actionStatus = "";
          for (const key of [...reconfirmationRequired.keys()]) if (!valid.has(key)) reconfirmationRequired.delete(key);
          for (const key of [...staleSelectedRows.keys()]) if (valid.has(key)) {
            staleSelectedRows.delete(key); staleSelectedChangedPaths.delete(key);
          }
          for (const key of [...selected]) if (!valid.has(key)) {
            const previous = previouslyVisibleRows.get(key) || staleSelectedRows.get(key);
            if (previous && !rowErrors.has(key)) {
              // An uncommitted checked row must remain selected until the reader
              // explicitly removes it, even when a different byte identity uses its path.
              staleSelectedRows.set(key, structuredClone(previous)); actionStatus = "";
              const changedPaths = changedSelectionPaths.get(key);
              if (changedPaths?.size) staleSelectedChangedPaths.set(key, changedPaths);
              else staleSelectedChangedPaths.delete(key);
            } else {
              // A committed failure is tied to its exact old bytes. Retire it after
              // a same-path change so the replacement stays a fresh, unchecked choice.
              selected.delete(key); selectedPaths.delete(key); sourceNeedsReview.delete(key); sourceRequired.delete(key);
              staleSelectedRows.delete(key); staleSelectedChangedPaths.delete(key);
              if (previous && !changedSelections.has(key)) actionStatus = text("Some selected files are no longer available. The list was refreshed.");
            }
          }
          for (const key of [...rowErrors.keys()]) if (!valid.has(key)) rowErrors.delete(key);
          for (const key of [...sourceErrors.keys()]) if (!valid.has(key)) sourceErrors.delete(key);
          for (const key of [...sourceRequired]) if (!valid.has(key)) sourceRequired.delete(key);
          for (const [key, path] of [...selectedPaths]) {
            const row = freshRows.get(key);
            if (row && !row.paths.includes(path)) {
              selectedPaths.delete(key); sourceNeedsReview.add(key); rowErrors.delete(key);
              if (selected.has(key)) sourceErrors.set(key, text("The selected source is no longer available. Choose a current path."));
              else sourceErrors.delete(key);
            }
          }
        }
      }
      scanController = null; render();
    } catch (error) {
      if (!stillOwns(owner)) return;
      scanController = null; scanState = "error";
      scanError = text("Could not scan book files: {0}", messageOf(error)); render();
    }
  }
  async function importSelected() {
    if (!current() || busy || !selected.size || scanState !== "ready" || result?.status !== "complete") return;
    const originallySelected = new Set(selected);
    const sourceSnapshot = new Map(fileRows().filter(row => originallySelected.has(row.key))
      .map(row => [row.key, snapshotHomeLibrarySource(row, selectedPath(row))]));
    if (sourceSnapshot.size !== originallySelected.size) return;
    const controller = new AbortController(), epoch = ownerEpoch;
    busy = true; importController = controller; pendingRefresh = false; actionStatus = ""; render();
    let imported = 0, failedThisBatch = 0, cancelled = false, preflightFailed = false, focusAfterPreflight: string | null = null;
    let finishBatch: (() => Promise<unknown>) | undefined;
    const publish = async (finish: () => unknown) => {
      try { await finish(); }
      catch (error) {
        if (current() && epoch === ownerEpoch)
          actionStatus = text("Files were imported, but the library could not be refreshed: {0}", messageOf(error));
      }
    };
    try {
      // Bypass the display-scan digest memo and validate the entire selected batch before any write.
      await scanNow(true, true);
      if (!current() || controller.signal.aborted || epoch !== ownerEpoch) return;
      if (scanState !== "ready" || result?.status !== "complete") {
        actionStatus = text("Could not verify selected files. Refresh the list before importing.");
        preflightFailed = true; return;
      }
      if (result.importDirectoryIssue) {
        actionStatus = homeLibraryImportDirectoryIssueText(result.importDirectoryIssue, text);
        preflightFailed = true; return;
      }
      const currentRows = new Map(fileRows().map(row => [row.key, row]));
      const unavailable = [...originallySelected].filter(key => !currentRows.has(key));
      if (unavailable.length) {
        // scanNow either retains an uncommitted stale selection or retires a
        // committed failed identity and renders its changed replacement inline.
        preflightFailed = true; return;
      }
      const planned: Array<{ row: Extract<NotImportedScanRow, { kind: "file" }>; path: string }> = [];
      const missingSources: string[] = [];
      for (const key of originallySelected) {
        const row = currentRows.get(key), before = sourceSnapshot.get(key);
        if (!row || !before || !selected.has(key)) continue;
        const source = revalidateHomeLibrarySource(row, before, sourceNeedsReview.has(key));
        if (source.kind === "changed") {
          selectedPaths.delete(key); sourceNeedsReview.add(key); sourceRequired.add(key); rowErrors.delete(key);
          sourceErrors.set(key, text("The selected source is no longer available. Choose a current path."));
          missingSources.push(key); continue;
        }
        if (source.kind === "missing") {
          sourceRequired.add(key); missingSources.push(key); continue;
        }
        planned.push({ row, path: source.path });
      }
      if (missingSources.length) {
        focusAfterPreflight = missingSources[0]; focusRevealKey = focusAfterPreflight; preflightFailed = true; return;
      }
      try { finishBatch = options.beginImportBatch?.(controller.signal); }
      catch (error) { actionStatus = messageOf(error); preflightFailed = true; return; }
      for (const { row, path } of planned) {
        if (!current() || controller.signal.aborted || epoch !== ownerEpoch) return;
        try {
          const outcome = await options.importFile(row, controller.signal, path);
          // Native Back can dismiss the surface during a host-owned write. The
          // host publishes the actual outcome; a retired visit cannot update the next drawer.
          if (!current() || controller.signal.aborted || epoch !== ownerEpoch) return;
          if (outcome === false) {
            cancelled = true;
            actionStatus = text("Import stopped after {0} confirmed files. Remaining selections were kept.", imported);
            break;
          }
          if (outcome !== true) throw new Error(text("Could not verify the operation result."));
          imported++;
          completedKeys.add(row.key);
          selected.delete(row.key); selectedPaths.delete(row.key); sourceNeedsReview.delete(row.key); sourceRequired.delete(row.key);
          rowErrors.delete(row.key); sourceErrors.delete(row.key); reconfirmationRequired.delete(row.key);
          if (result) result = { ...result, rows: result.rows.filter(candidate => candidate.key !== row.key) };
          render();
        } catch (error) {
          if (controller.signal.aborted || !current() || epoch !== ownerEpoch) return;
          const directoryIssue = homeLibraryImportDirectoryIssueFrom(error);
          if (directoryIssue) {
            directoryBlocked = true; preflightFailed = true;
            actionStatus = error instanceof Error ? error.message : homeLibraryImportDirectoryIssueText(directoryIssue, text);
            break;
          }
          failedThisBatch++;
          sourceErrors.delete(row.key);
          rowErrors.set(row.key, text("Action failed: {0}", messageOf(error)));
        }
      }
      if (finishBatch) {
        const finish = finishBatch; finishBatch = undefined;
        await publish(finish);
      } else if (imported > 0 && options.onImportSuccess) await publish(options.onImportSuccess);
      if (!current() || controller.signal.aborted || epoch !== ownerEpoch) return;
      if (imported > 0 && failedThisBatch > 0 && !cancelled) {
        const summary = text("Import results: {0} successful, {1} failed. Only failed files remain selected.", imported, failedThisBatch);
        actionStatus = actionStatus ? `${summary} ${actionStatus}` : summary;
      }
      if (imported > 0 && planned.length > 0 && selected.size === 0 && !cancelled && !actionStatus) {
        busy = false; close(true); return;
      }
    } finally {
      if (finishBatch) await publish(finishBatch);
      if (importController === controller) {
        importController = null; busy = false;
        if (current() && epoch === ownerEpoch) {
          const refresh = pendingRefresh || imported > 0 || !preflightFailed && rowErrors.size > 0 || cancelled;
          pendingRefresh = false; render();
          if (refresh) await scanNow(true);
          if (focusAfterPreflight) focusMissingSource(focusAfterPreflight);
        }
      }
    }
  }
  function close(restoreFocus = true) {
    if (!open || busy && restoreFocus) return;
    if (surface) surface.close(restoreFocus);
    else finishClose(restoreFocus);
  }
  function finishClose(restoreFocus: boolean) {
    if (!open) return;
    open = false; busy = false; surface = null; ownerEpoch++; scanRevision++;
    scanController?.abort(); scanController = null;
    importController?.abort(); importController = null;
    search.blur(); composing = false;
    host.hidden = true;
    query = ""; search.value = ""; selected.clear(); selectedPaths.clear(); staleSelectedRows.clear(); staleSelectedChangedPaths.clear(); sourceNeedsReview.clear(); reconfirmationRequired.clear(); sourceRequired.clear(); rowErrors.clear(); sourceErrors.clear(); focusRevealKey = null; directoryBlocked = false; actionStatus = "";
    const key = returnFocus; returnFocus = null;
    options.onClose(key, restoreFocus);
  }
  function openDrawer(key: string | null) {
    if (disposed || open || !options.isCurrent()) return;
    open = true; ownerEpoch++; returnFocus = key;
    // A confirmed row suppresses stale scans only during this visit. The book
    // may have been removed since then; the fresh registry owns the next list.
    completedKeys.clear();
    scanState = "idle"; result = null; scanError = ""; actionStatus = ""; query = ""; selected.clear(); selectedPaths.clear(); staleSelectedRows.clear(); staleSelectedChangedPaths.clear(); sourceNeedsReview.clear(); reconfirmationRequired.clear(); sourceRequired.clear(); rowErrors.clear(); sourceErrors.clear(); focusRevealKey = null; directoryBlocked = false;
    search.value = ""; host.hidden = false; render();
    const visit = ownerEpoch;
    const stillOwns = () => !disposed && open && ownerEpoch === visit && options.root.isConnected && options.isCurrent();
    const lease = options.surfaceHost.openPanel({ kind: "vault", label: title.textContent || text("Import from Vault"), content: host,
      isCurrent: stillOwns,
      onOpen() { void scanNow(); closeButton.focus({ preventScroll: true }); },
      onClose(restore) { if (ownerEpoch === visit) finishClose(restore); },
      onEscape(event) {
        if (isComposingKey(event, composing)) return true;
        if (mobile && doc.activeElement === search) { event.preventDefault(); hideKeyboard(); return true; }
        if (busy) { event.preventDefault(); return true; }
        return false;
      },
    });
    if (stillOwns() && lease) surface = lease;
    else { lease?.close(false); if (ownerEpoch === visit) finishClose(false); }
  }
  function click(event: MouseEvent) {
    if (!current()) return;
    const target = event.target as Element | null, node = target?.closest<HTMLElement>("[data-action]");
    if (!node || !host.contains(node) || (node as HTMLButtonElement).disabled) return;
    const action = node.dataset.action;
    if (action === "close-vault-import") { close(true); return; }
    if (action === "vault-clear-search") { search.value = ""; updateQuery(); search.focus({ preventScroll: true }); return; }
    if (action === "retry-vault-scan") { void scanNow(); return; }
    if (action === "vault-import-selected") { void importSelected(); }
  }
  function change(event: Event) {
    if (!current()) return;
    const target = event.target as HTMLInputElement;
    if (target.dataset.action !== "vault-select" || target.disabled) return;
    const key = target.dataset.candidateKey;
    if (!key) return;
    const row = fileRows().find(item => item.key === key);
    const stale = !row && staleSelectedRows.has(key);
    if (!row && !stale) return;
    if (stale && !target.checked) {
      // The old source identity is retained until this explicit acknowledgement.
      selected.delete(key); selectedPaths.delete(key); sourceNeedsReview.delete(key); sourceRequired.delete(key);
      staleSelectedRows.delete(key); staleSelectedChangedPaths.delete(key); rowErrors.delete(key); sourceErrors.delete(key); actionStatus = "";
      render(); return;
    }
    if (!row) return;
    const card = target.closest<HTMLElement>(".obe-home-library-vault-candidate");
    if (target.checked) {
      // Checking a changed byte identity is the explicit user reauthorization.
      reconfirmationRequired.delete(key);
      selected.add(key);
      const path = selectedPath(row);
      if (path) { selectedPaths.set(key, path); sourceRequired.delete(key); sourceErrors.delete(key); }
      rowErrors.delete(key);
    } else {
      selected.delete(key); selectedPaths.delete(key); sourceRequired.delete(key); rowErrors.delete(key); sourceErrors.delete(key);
    }
    if (card) {
      const path = selectedPath(row);
      const source = card.querySelector<HTMLSelectElement>("[data-source-choice='true']");
      if (source) source.value = path || "";
      const sourceNotice = card.querySelector<HTMLElement>("[data-source-required='true']");
      if (path || !selected.has(key)) sourceNotice?.remove();
      else if (!sourceNotice) {
        const required = notice(card, text("Choose a source file before importing."));
        required.dataset.sourceRequired = "true";
      }
      if (!reconfirmationRequired.has(key)) card.querySelector("[data-reconfirmation-required]")?.remove();
      card.querySelector(".obe-home-library-vault-error")?.remove();
    }
    actionStatus = ""; updateVisibleCount(); renderFooter();
  }
  function sourceChanged(event: Event) {
    if (!current()) return;
    const target = event.target as HTMLSelectElement;
    if (target.dataset.sourceChoice !== "true") return;
    const key = target.dataset.candidateKey, row = fileRows().find(item => item.key === key);
    if (!key || !row || !row.paths.includes(target.value)) return;
    const focus = target.dataset.focus;
    selectedPaths.set(key, target.value); sourceNeedsReview.delete(key); sourceRequired.delete(key); rowErrors.delete(key); sourceErrors.delete(key); actionStatus = "";
    render();
    const replacement = Array.from(dialog.querySelectorAll<HTMLElement>("[data-focus]"))
      .find(node => node.dataset.focus === focus);
    replacement?.focus({ preventScroll: true });
  }
  function syncSearchFocus(event: FocusEvent) {
    footer.toggleAttribute("data-search-focused", event.type === "focus");
  }
  function hideKeyboard() { search.blur(); }
  function keydown(event: KeyboardEvent) {
    if (!current() || event.target !== search || event.key !== "Enter") return;
    if (isComposingKey(event, composing)) { event.stopPropagation(); return; }
    if (mobile) { event.preventDefault(); event.stopPropagation(); hideKeyboard(); }
  }
  function updateQuery() {
    if (query === search.value) return;
    query = search.value; focusRevealKey = null; render();
  }
  function input(event: Event) {
    if (current() && !composing && !(event as InputEvent).isComposing) updateQuery();
  }
  function compositionStart() { if (current()) composing = true; }
  function compositionEnd() {
    composing = false;
    if (current()) updateQuery();
  }
  host.addEventListener("click", click);
  host.addEventListener("change", change);
  host.addEventListener("change", sourceChanged);
  host.addEventListener("keydown", keydown);
  search.addEventListener("focus", syncSearchFocus);
  search.addEventListener("blur", syncSearchFocus);
  search.addEventListener("input", input);
  search.addEventListener("compositionstart", compositionStart);
  search.addEventListener("compositionend", compositionEnd);

  return {
    get isOpen() { return open; },
    open: openDrawer,
    refresh() { if (current()) void scanNow(); },
    refreshLocale(nextLocale) {
      if (disposed) return;
      if (nextLocale) locale = nextLocale;
      syncStaticLabels();
      if (open && current()) render();
    },
    close,
    dispose() {
      if (disposed) return;
      disposed = true;
      close(false); finishClose(false);
      search.blur(); scanController?.abort(); importController?.abort();
      host.removeEventListener("click", click); host.removeEventListener("change", change);
      host.removeEventListener("change", sourceChanged); host.removeEventListener("keydown", keydown); search.removeEventListener("input", input);
      search.removeEventListener("focus", syncSearchFocus);
      search.removeEventListener("blur", syncSearchFocus);
      search.removeEventListener("compositionstart", compositionStart); search.removeEventListener("compositionend", compositionEnd);
      host.remove();
    },
  };
}
