import { createEl } from "./document-elements";
import { setModalTitle } from "./modal-title";
import { DesktopEmptyDirectoryRemoval } from "./data/desktop-empty-directory";
import { FileSystemAdapter, Menu, Modal, Notice, Platform, Scope, TFile, addIcon, setIcon } from "obsidian";
import { G2LibraryImportDirectoryBlocked, formatG2LibraryImportFailure, importG2LibraryFile, resumeG2LibraryImport, retryG2LibrarySeparateCopy } from "./data/g2-library-import";
import { LIBRARY_VIEW_TYPE } from "./library-view";
import { ObsidianVaultAdapter } from "./data/obsidian-vault-adapter";
import { appendSampleDescription, mountSampleUi } from "./initialization-sample-ui";
import { bundledSampleEdition } from "./initialization-sample-identity";
import { applyLibraryDialogChrome } from "./library-dialog-chrome";
import { applyReaderOverlayTheme, subscribeUiLocale, v3ReaderLoadingIsCurrent, v3StateCopyNoticeDetails } from "./v3-reader-orchestration.js";
import { checkedResult, isManagedLibraryEpubPath, loadCandidateBook, observeCandidateFiles, readCandidateFile, readCandidateImportDirectory, readCandidateRegistry, requireCurrent } from "./not-imported-host";
import { createHomeLibraryHost, loadHomeLibraryPreferences, saveHomeLibraryPreferences } from "./home-library-host";
import { createHomeLibraryUi } from "./home-library-ui";
import { createLibrarySurfaceHost } from "./library-surface-host";
import { createWorkspacePaths, portableSourcePathKey } from "./data/v3-paths";
import { isMobileHost, resolveLibraryTheme } from "./reader-layout";
import { findVaultSourceRecoveryCandidates, readVaultSourceRecoveryCandidate } from "./data/vault-source-recovery-candidates";
import { foreignWorkspaceLibraryPath, indexedWorkspaceEvidenceRoots, isWorkspaceEvidencePath } from "./initialization-workspace-discovery";
import { getIntlLocale, uiText } from "./i18n";
import { hasMissingRegisteredOriginal, isSupportedBookFilePath, scanNotImportedBooks } from "./not-imported-scan";
import { appendV3WorkspaceRecoveryActions, initializationUiAvailable } from "./v3-plugin-orchestration.js";
import { isStableId } from "./data/contracts";
import { libraryIdentityLabels, readLibraryBookCover } from "./data/library-cover";
import { libraryImportDirectoryIssue } from "./data/library-import-directory";
import { loadG2DuplicateChoices } from "./data/g2-duplicate-choices";
import { mountBookRecordImport } from "./book-record-import-ui";
import { mountLibraryMobileInsets } from "./library-mobile-insets";
import { mountSourceRecovery, sourcePlacementFailureText } from "./source-recovery-ui";
import { setHomeLibraryIcon } from "./home-library-icons";
import { validateReaderBookProjection } from "./data/reader-data-contracts";

function isBundledSampleCover(source) {
  return typeof source?.sha256 === "string" && bundledSampleEdition(source) !== null;
}

export const pendingNativeBookDeletions = new WeakSet();
export function createG2RemovedBookBackupAction(book, workspaceId, owner, openBackup, translate, getReturnFocus = () => null) {
  const sourceMissing = book?.source?.status === "ready" && book.source.value === "missing";
  const backupBook = Object.freeze({ bookId: book.bookId, title: book.title, workspaceId,
    ...(sourceMissing ? { readingDataOnly: true } : {}) });
  return {
    id: "backup-removed-book",
    label: translate(sourceMissing ? "Back up reading data" : "Back up this book"),
    icon: "archive",
    // The workspace and title are captured when the menu is built, never rebound
    // from the live plugin after an owner/workspace transition.
    run: () => openBackup({ kind: "plugin-page", owner, ownerKind: "library", backupBook: { ...backupBook },
      returnFocus: typeof getReturnFocus === "function" ? getReturnFocus() : null }),
  };
}
// This is the authority of one open removed-book card. A scanner may correctly
// limit an optimistic shelf row to reading data. Never broaden that choice here.
function observeRemovedBookBackup(owner, book, workspaceId, current) {
  const host = owner._g2HomeHost, service = owner._g2Service, vault = owner.app.vault;
  const document = host?.getBookDocument(book.bookId);
  const removedAt = document?.libraryMetadata?.removedFromLibraryAt;
  const source = document?.source;
  const paths = [`${service?.workspaceRoot}/${source?.path}`, `${service?.workspaceRoot}/workspace/books/${book.bookId}.json`];
  const limited = book.source.status === "ready" && book.source.value === "missing";
  let revoked = false, observed;
  return (...changes) => {
    if (revoked) return false;
    // SDK notifications can describe a parent or the old side of a rename.
    // Recreating an entry at the same path does not revive the open control.
    if (!current() || !source || !removedAt || owner._g2HomeHost !== host || owner._g2Service !== service
      || owner.app.vault !== vault || owner.plugin._v3WorkspaceId !== workspaceId
      || changes.some(path => typeof path === "string" && paths.some(item => item === path || item.startsWith(path + "/")))) {
      revoked = true;
      return false;
    }
    const snapshot = owner._g2HomeSnapshot;
    if (observed !== snapshot) {
      const row = snapshot?.books.find(item => item.bookId === book.bookId);
      const fresh = host.getBookDocument(book.bookId);
      revoked = snapshot?.workspaceKey !== workspaceId || snapshot.status !== "ready"
        || row?.libraryMembership?.status !== "ready" || row.libraryMembership.value !== "removed"
        || !limited && (row.source.status !== book.source.status || row.source.value !== book.source.value)
        || fresh?.libraryMetadata?.removedFromLibraryAt !== removedAt
        || fresh.source.path !== source.path || fresh.source.sha256 !== source.sha256 || fresh.source.byteSize !== source.byteSize;
      observed = snapshot;
    }
    return !revoked;
  };
}
export function refreshG2BookRemovalViews(owner, bookId, workspaceId, service) {
  const leaves = owner.app?.workspace?.getLeavesOfType?.(LIBRARY_VIEW_TYPE) || [];
  const targets = leaves.map(leaf => leaf?.view).filter(view => view && view._g2HomeHost
    && view._g2Service === service && view._g2HomeWorkspace === workspaceId
    && view._g2HomeSnapshot?.workspaceKey === workspaceId);
  return Promise.allSettled(targets.map(view => view._g2HomeHost.refreshBook(bookId))).then(results => {
    for (const result of results) if (result.status === "rejected") {
      console.error("GlossTrail: could not refresh a library book after membership changed", bookId, result.reason);
    }
  });
}
export function offerG2LibraryNoteSummary(plugin, workspaceId, service, projection) {
  if (!service || projection.coverage?.workspaceId !== workspaceId
    || plugin._v3RuntimeState?.application?.readerDataService !== service
    || plugin._v3WorkspaceId !== workspaceId) return;
  try {
    const leaves = plugin.app?.workspace?.getLeavesOfType?.(LIBRARY_VIEW_TYPE) ?? [];
    for (const leaf of leaves) {
      const view = leaf?.view;
      if (view?.plugin === plugin && view._g2Service === service && view._g2HomeWorkspace === workspaceId) {
        view._g2HomeHost?.acceptReaderNoteSummary(projection);
      }
    }
  } catch (error) {
    console.error("GlossTrail: could not share the current note summary with Library", error);
  }
}

export function captureG2LibraryRefresh(plugin, workspaceId, service, owner = null) {
  const app = plugin.app, vault = app?.vault, runtime = plugin._v3RuntimeState;
  const current = () => {
    const registered = app?.plugins?.plugins?.["glosstrail"];
    return !plugin._dataDisposed && plugin.app === app && app?.vault === vault && (!registered || registered === plugin)
      && plugin.settings.v3DataEnabled === true && plugin._v3RuntimeState === runtime && runtime?.enabled === true
      && runtime.application?.readerDataService === service && plugin._v3WorkspaceId === workspaceId;
  };
  return (bookIds, { registry = false, includeOwner = true } = {}) => {
    if (!bookIds.size || !current()) return Promise.resolve();
    let leaves;
    try { leaves = app?.workspace?.getLeavesOfType?.(LIBRARY_VIEW_TYPE) || []; }
    catch (error) {
      console.error("GlossTrail: could not find open library leaves after a change", error);
      return Promise.resolve();
    }
    const targets = new Map(leaves.map(leaf => [leaf?.view, leaf]));
    if (!includeOwner) targets.delete(owner);
    let local;
    for (const [view, leaf] of targets) {
      const controller = view?._g2Controller, host = view?._g2HomeHost;
      const owns = () => current() && leaf?.view === view && view?.plugin === plugin && view.app?.vault === vault && host && controller
        && view._g2HomeHost === host && view._g2Controller === controller && !controller.signal.aborted && !view._g2Closed
        && view._g2Service === service && view._g2HomeWorkspace === workspaceId && view._g2HomeSnapshot?.workspaceKey === workspaceId;
      if (!owns()) continue;
      const work = Promise.resolve().then(() => {
        if (!owns()) return;
        return registry ? host.refresh({ changedBookIds: bookIds, isCurrent: owns })
          : Promise.all(Array.from(bookIds, bookId => host.refreshBook(bookId, owns)));
      }).catch(error => console.error("GlossTrail: could not refresh the changed library", error));
      // Another leaf's disk I/O or error must never delay the import/Undo result.
      if (view === owner) local = work;
    }
    return local ?? Promise.resolve();
  };
}
export function createG2LibraryImportChanges(owner, workspaceId, service) {
  const refresh = captureG2LibraryRefresh(owner.plugin, workspaceId, service, owner), bookIds = new Set();
  let publication;
  return {
    record(bookId) { bookIds.add(bookId); },
    get changed() { return bookIds.size > 0; },
    publish() { return publication ??= refresh(bookIds, { registry: true }); },
  };
}
export function openG2ReadingRecordDialog(plugin, target, { title, signal, service, current, scopeCurrent, notePath, refresh,
  selectedBackup, container, embeddedClose, run }) {
  if (!current()) return;
  const canPublish = canonicalNotePath => {
    // Backup's submitted replacement outlives its review lease. Keep publication scoped
    // to the captured live workspace, not to whether its child view is still mounted.
    if (!(container && scopeCurrent ? scopeCurrent() : current())) return false;
    const path = canonicalNotePath ?? notePath();
    return Boolean(path) && !plugin.app.workspace.getLeavesOfType("markdown").some(leaf => leaf.view?.file?.path === path)
      && ![...(plugin._g2Readers || []), plugin._openReaderModal].some(view => view?._v3BookId === target.bookId);
  };
  const mount = (root, close, embeddedBackupReview = false) => mountBookRecordImport(root, target, { title, signal, current,
    selectedBackup, ...(embeddedBackupReview ? { embeddedBackupReview, run } : {}), close,
    list: context => service.listBookRecordImportBackups(target, context),
    preview: (selection, context) => service.previewBookRecordImport(target, selection, context), canPublish,
    commit: (token, context) => service.commitBookRecordImport(target, token, context, canPublish),
    replace: typeof service.commitBookRecordReplacement === "function"
      ? (token, context) => service.commitBookRecordReplacement(target, token, context, canPublish) : undefined,
    refresh: () => { if (current()) refresh(); },
    completed: (outcome, action) => {
      if (embeddedBackupReview) return;
      close();
      const message = action === "replace" ? uiText("Reading records replaced.")
        : action === "fill" ? uiText("Missing reading records restored.") : uiText("Reading records imported.");
      new Notice(outcome.stagingRetained ? `${message} ${uiText("A temporary copy may remain in workspace/artifacts.")}` : message);
    },
  });
  if (container) {
    if (!container.isConnected || typeof embeddedClose !== "function" || typeof run !== "function")
      throw new Error("Backup record review requires its connected host, close action, and task runner");
    let dispose, closed = false;
    const detach = () => {
      if (closed) return;
      closed = true; signal.removeEventListener("abort", onAbort); dispose?.();
    };
    const onAbort = () => detach();
    const close = () => { if (closed) return; detach(); embeddedClose(); };
    signal.addEventListener("abort", onAbort, { once: true });
    dispose = mount(container, close, true);
    if (signal.aborted) detach();
    return { container, close, dispose: detach };
  }
  const modal = new Modal(plugin.app), close = () => modal.close();
  let dispose;
  modal.onClose = () => { signal.removeEventListener("abort", close); dispose?.(); };
  modal.onOpen = () => {
    applyLibraryDialogChrome(modal, "record-import", isMobileHost(plugin.app));
    applyReaderOverlayTheme(modal.modalEl, resolveLibraryTheme(plugin.settings));
    modal.titleEl.setText(uiText("Import reading records"));
    dispose = mount(modal.contentEl, close);
  };
  signal.addEventListener("abort", close, { once: true }); modal.open();
  return modal;
}
export function searchSortG2LibraryBooks(books, query, locale) {
  const localeArg = locale || void 0;
  const needle = String(query || "").trim().toLocaleLowerCase(localeArg);
  const titleOf = (book) => typeof book?.metadata?.title === "string" ? book.metadata.title : "";
  const authorsOf = (book) => Array.isArray(book?.metadata?.authors)
    ? book.metadata.authors.filter((author) => typeof author === "string")
    : [];
  return (Array.isArray(books) ? books : []).filter((book) => {
    if (!needle) return true;
    return titleOf(book).toLocaleLowerCase(localeArg).includes(needle)
      || authorsOf(book).some((author) => author.toLocaleLowerCase(localeArg).includes(needle));
  }).slice().sort((a, b) => titleOf(a).localeCompare(titleOf(b), localeArg)
    || authorsOf(a).join(", ").localeCompare(authorsOf(b).join(", "), localeArg));
}
export function g2Context(operationId, signal = new AbortController().signal) {
  return { operationId: `${operationId}-${crypto.randomUUID()}`, generation: 0, signal };
}
export class G2DuplicateModal extends Modal {
  constructor(app, choices, onChoose, interrupted = false) {
    super(app);
    this.contentEl.addClass("obe-g2-duplicate-import");
    this.choices = choices;
    this.onChoose = onChoose;
    this.interrupted = interrupted;
    this._localeUnsubscribe = null;
  }
  onOpen() {
    this._localeUnsubscribe = this._localeUnsubscribe || subscribeUiLocale(this, () => this.refreshLocale());
    this.refreshLocale();
  }
  refreshLocale() {
    this.contentEl.empty();
    this.contentEl.createEl("h2", { text: uiText(this.interrupted ? "This EPUB has an interrupted import" : "This EPUB is already in the library") });
    for (const { bookId, label, attemptId, token, blocked, removed } of this.choices) {
      const button = this.contentEl.createEl("button", { text: uiText(this.interrupted ? "Continue {0}" : removed ? "Import {0}" : "Open {0}", label) });
      button.disabled = blocked === true;
      button.addEventListener("click", () => {
        this.choice = this.interrupted ? { kind: "resume", attemptId, token } : { kind: removed ? "put-back" : "open", bookId };
        this.close();
      });
    }
    this.contentEl.createEl("button", { text: uiText("Import as separate copy") })
      .addEventListener("click", () => { this.choice = { kind: "copy" }; this.close(); });
  }
  onClose() {
    this._localeUnsubscribe?.();
    this._localeUnsubscribe = null;
    this.onChoose(this.choice || { kind: "cancel" });
  }
}
export const v3LibraryMethods = {
  async openG2Library() {
    const controller = this._g2Controller;
    if (!controller || controller.signal.aborted) return;
    const signal = controller.signal;
    this.modalEl = this.containerEl;
    // The SDK header is a sibling of contentEl; dialog chrome must not skin the leaf.
    this.containerEl.addClass("obe-lib-as-view");
    this.contentEl.removeClass("obe-lib");
    this.contentEl.addClass("obe-home-library-content");
    this.contentEl.empty();
    const plugin = this.plugin;
    if (plugin._v3RuntimeState?.reason === "flag-off") {
      const isDisabledOwner = () => {
        const owner = plugin.app?.plugins?.plugins?.["glosstrail"];
        return this.plugin === plugin && this._g2Controller === controller && !signal.aborted
          && !this._g2Closed && !plugin._dataDisposed && plugin._v3RuntimeState?.reason === "flag-off"
          && (!owner || owner === plugin);
      };
      if (plugin._v3RestoreReloadRequired) {
        appendV3WorkspaceRecoveryActions(plugin, this.contentEl.createDiv(), isDisabledOwner, null,
          { allowTechnicalVisibility: false });
        return;
      }
      const status = this.contentEl.createDiv("obe-lib-noresult");
      status.setAttribute("role", "status");
      status.textContent = uiText("The reading library is disabled in this Vault. Books and notes are unchanged.");
      const restore = this.contentEl.createEl("button", { text: uiText("Restore from backup") });
      restore.addEventListener("click", () => {
        if (isDisabledOwner() && this.contentEl.contains(restore) && !plugin._v3RestoreReloadRequired) {
          plugin._openV3BackupRestoreDialog({ kind: "command", initialWorkflow: "restore", returnFocus: restore });
        }
      });
      return;
    }
    this._buildG2LibraryPresentation();
    if (!initializationUiAvailable(this.plugin)) {
      this._showG2LibraryState("error", uiText("Library unavailable"));
      return;
    }
    this._showG2LibraryState("loading", uiText("Loading…"));
    this._g2Service = null;
    const isCurrent = () => {
      const owner = plugin.app?.plugins?.plugins?.["glosstrail"];
      return this.plugin === plugin && this._g2Controller === controller && !signal.aborted && !this._g2Closed
        && !plugin._dataDisposed && initializationUiAvailable(plugin) && (!owner || owner === plugin);
    };
    const opening = (async () => {
      try {
        if (plugin._v3Startup) await plugin._v3Startup;
        if (!isCurrent()) return;
        if (!plugin._v3RuntimeState?.enabled) {
          this._showG2LibraryState("error", uiText("Could not initialize the reading library."));
          return;
        }
        await this._activateG2Library(isCurrent);
      } catch (error) {
        if (!isCurrent()) return;
        console.error("GlossTrail: V3 Library loading failed", error);
        this._showG2LibraryState("error", uiText("Could not initialize the reading library."));
        throw error;
      }
    })();
    this._g2Opening = opening;
    if (plugin.app?.workspace?.layoutReady === false) {
      // Shell completion releases workspace restoration, not startup or the initial listing.
      // The owned task above reports failure; observing it prevents a detached rejection.
      void opening.catch(() => undefined);
      return;
    }
    await opening;
  },
  async _activateG2Library(isCurrent) {
    if (!isCurrent() || !this.plugin._v3RuntimeState?.enabled) return;
    const plugin = this.plugin, runtime = plugin._v3RuntimeState, service = runtime.application.readerDataService;
    const workspaceKey = plugin._v3WorkspaceId, controller = this._g2Controller;
    if (typeof workspaceKey !== "string" || !controller) return;
    if (this._g2Service !== service || this._g2HomeWorkspace !== workspaceKey || !this._g2HomeHost) {
      this._g2HomeHost?.dispose();
      this._disposeG2LibraryCovers();
      this._g2Service = service;
      if (this._g2HomeWorkspace && this._g2HomeWorkspace !== workspaceKey) this._g2HomeStats = undefined;
      this._g2HomeWorkspace = workspaceKey;
      if (this._g2HomeSnapshot?.workspaceKey !== workspaceKey) {
        this._g2HomeSnapshot = { workspaceKey, status: "loading", books: [], stats: this._g2HomeStats };
        this._mountG2HomeLibraryUi(workspaceKey);
      }
      const vault = this.app.vault, refresh = captureG2LibraryRefresh(plugin, workspaceKey, service, this);
      const owns = () => isCurrent() && this._g2Controller === controller && !controller.signal.aborted
        && this.app.vault === vault && this._g2Service === service && plugin._v3RuntimeState === runtime && plugin._v3WorkspaceId === workspaceKey;
      this._g2HomeHost = createHomeLibraryHost({ service, workspaceKey, signal: controller.signal, isCurrent: owns,
        sourceExists: (path) => vault.adapter.exists(path),
        captureCoverBookWitness: bookId => this._captureG2CoverBookWitness(bookId),
        onMembershipCommitted: bookId => { void refresh(new Set([bookId]), { includeOwner: false }); },
        onSnapshot: (snapshot) => { if (owns()) this._publishG2HomeLibrarySnapshot(snapshot); } });
      if (this._g2HomeStats) this._g2HomeHost.setStats(this._g2HomeStats);
      this._prepareG2LibraryCovers();
      this._watchG2Candidates(owns, service.workspaceRoot);
    }
    // A single plugin/workspace counter feeds all Library leaves; no view owns a timer.
    plugin._getV3LocalReadingStats?.();
    plugin._publishV3LocalReadingStats?.();
    // Normal entry never focuses search. Only the explicit home-search action does so.
    await this.refreshG2Library(isCurrent);
  },
  _buildG2LibraryPresentation() {
    this._g2FileInputCleanup?.();
    this._g2FileInputCleanup = null;
    const content = this.contentEl;
    this._g2HomeHost?.dispose();
    this._g2HomeHost = null;
    const notices = content.createDiv("obe-home-library-notices");
    const status = notices.createDiv("obe-home-library-import-status obe-hidden");
    status.setAttribute("role", "status");
    const imports = notices.createDiv("obe-home-library-imports obe-hidden");
    const recovery = content.createDiv("obe-home-library-recovery");
    recovery.hidden = true;
    this._g2LibraryUi = { status, imports, grid: recovery, notices, dropLabel: null };
    const fileInput = content.createEl("input", { attr: { type: "file", accept: ".epub,application/epub+zip", multiple: "" } });
    fileInput.addClass("obe-hidden");
    // A host file chooser can outlive its view. Release the callback on
    // rebuild and close even when the old input is kept outside our DOM.
    const picked = async () => {
      if (this._g2Closed || this._g2FileInput !== fileInput) return;
      const files = Array.from(fileInput.files || []);
      fileInput.value = "";
      await this._importG2LibraryFiles(files);
    };
    this._g2FileInput = fileInput;
    fileInput.addEventListener("change", picked);
    this._g2FileInputCleanup = () => fileInput.removeEventListener("change", picked);
    // The existing Reader close path focuses its captured source element. A stable local
    // sentinel survives data rerenders and restores the semantic book anchor on return.
    const returnFocus = content.createEl("span", { cls: "obe-home-library-return-focus", attr: { tabindex: "-1" } });
    returnFocus.addEventListener("focus", () => {
      if (this._g2Closed || this._g2Controller?.signal.aborted) return;
      this._g2HomeUi?.restoreSession(this._g2ReturnSession, true);
      if (this._g2ReturningBook) void this._g2HomeHost?.refreshBook(this._g2ReturningBook);
    });
    this._g2ReturnFocus = returnFocus;
    const workspaceKey = this.plugin._v3WorkspaceId || "pending-workspace";
    this._g2HomeSnapshot = { workspaceKey, status: "loading", books: [], stats: this._g2HomeStats };
    this._mountG2HomeLibraryUi(workspaceKey);
    this._setupG2LibraryDropZone();
    this._g2LocaleUnsubscribe = this._g2LocaleUnsubscribe || subscribeUiLocale(this, () => this.refreshG2LibraryLocale());
    this.refreshG2LibraryLocale();
  },
  _mountG2HomeLibraryUi(workspaceKey) {
    const previous = this._g2HomeUi, focused = previous?.element.contains(this.contentEl.ownerDocument.activeElement);
    const session = previous && this._g2HomeSnapshot?.workspaceKey === workspaceKey ? previous.captureSession() : null;
    if (previous) this.plugin._closeV3LocalReadingStats?.(previous.element);
    this._g2MobileInsets?.dispose();
    this._g2MobileInsets = null;
    previous?.dispose();
    let preferences;
    try { preferences = loadHomeLibraryPreferences(this.app, workspaceKey); }
    catch (error) { this._setG2LibraryStatus(uiText("View preferences could not be loaded: {0}", error.message || error)); }
    const controller = this._g2Controller, mobile = isMobileHost(this.app);
    const isCurrent = () => !this._g2Closed && this._g2Controller === controller && !controller?.signal.aborted && !this.plugin._dataDisposed;
    const surfaceHost = createLibrarySurfaceHost({ root: this.contentEl, mobile, iosApp: Platform.isIosApp, isCurrent,
      createModal: () => new Modal(this.app), createMenu: () => new Menu(), createScope: parent => new Scope(parent),
      styleModal: shell => applyReaderOverlayTheme(shell, resolveLibraryTheme(this.plugin.settings)),
      beforePanel: () => this.plugin._closeV3BackupRestoreDialogForOwner?.(this),
      watchRetirement: retire => {
        const workspace = this.app.workspace;
        const ref = workspace?.on?.("active-leaf-change", leaf => { if (leaf?.view !== this) retire(); });
        controller?.signal.addEventListener("abort", retire, { once: true });
        return () => { if (ref) workspace?.offref?.(ref); controller?.signal.removeEventListener("abort", retire); };
      },
    });
    this._g2HomeUi = createHomeLibraryUi({ root: this.contentEl, snapshot: this._g2HomeSnapshot, mobile, surfaceHost,
      phone: mobile && Platform.isPhone === true && Platform.isTablet !== true,
      notices: this._g2LibraryUi.notices, preferences, session: session?.workspaceKey === workspaceKey ? session : undefined,
      isCurrent,
      uiText, locale: getIntlLocale(), icon: (element, name) => setHomeLibraryIcon(element, name, { setIcon, addIcon }),
      onImport: () => this._pickG2LibraryFiles(),
      onImportSample: () => this._openG2BundledSampleImport(),
      scanNotImported: (signal, freshDigests) => this._scanG2Candidates(workspaceKey, signal, freshDigests),
      onImportNotImported: (row, signal, selectedPath) => this._importG2Candidate(workspaceKey, row, signal, selectedPath),
      beginVaultImportBatch: signal => this._beginG2CandidateImportBatch(workspaceKey, signal),
      onDeleteNotImportedFile: (row, path, signal) => this._deleteG2CandidateFile(workspaceKey, row, path, signal),
      onDeleteNotImportedRecords: (row, signal) => this._deleteG2CandidateRecords(workspaceKey, row, signal),
      onViewNotImportedRecords: (bookId, signal) => this._viewG2CandidateRecords(workspaceKey, bookId, signal),
      onRetry: async () => {
        if (!this.plugin._v3RuntimeState?.enabled) await this.plugin._retryV3WorkspaceInitialization();
        else await this.refreshG2Library();
      },
      onOpenBook: (bookId, context) => this._openG2HomeBook(bookId, context),
      onOpenMissingBook: (bookId) => this._openG2HomeMissingBook(bookId),
      onOpenReview: (bookId) => this._openG2HomeBookNote(bookId),
      onOpenMaintenance: (getReturnFocus) => this.plugin._openV3BackupRestoreDialog({ kind: "plugin-page", owner: this, ownerKind: "library",
        returnFocus: typeof getReturnFocus === "function" ? getReturnFocus() : null }),
      onOpenRemovedBookBackup: (book, _context, getReturnFocus) => {
        const isBookTargetCurrent = observeRemovedBookBackup(this, book, workspaceKey, isCurrent);
        if (!isBookTargetCurrent()) {
          new Notice(uiText("This book changed. Reopen its backup menu."));
          return;
        }
        const action = createG2RemovedBookBackupAction(book, workspaceKey, this,
          request => this.plugin._openV3BackupRestoreDialog({ ...request, isBookTargetCurrent }), uiText, getReturnFocus);
        return action.run();
      },
      onOpenStats: typeof this._g2StatsOpen === "function" ? (getReturnFocus) => {
        const home = this._g2HomeUi, route = this._g2HomeSession?.route;
        return this._g2StatsOpen(home.element, getReturnFocus, { surfaceHost, isCurrent: () => isCurrent() && this._g2HomeUi === home
          && this._g2HomeSnapshot?.workspaceKey === workspaceKey && this._g2HomeSession?.route === route });
      } : undefined,
      onPreferencesChange: (value) => saveHomeLibraryPreferences(this.app, workspaceKey, value),
      onSessionChange: (value) => {
        const previousSession = this._g2HomeSession;
        this._g2HomeSession = value;
        if (this._g2HomeUi && previousSession && (previousSession.route !== value.route || previousSession.workspaceKey !== value.workspaceKey)) {
          this.plugin._closeV3LocalReadingStats?.(this._g2HomeUi.element);
        }
      },
      getBookActions: (book) => {
        const host = this._g2HomeHost, removal = host?.getRemovalAction?.(book.bookId);
        const removed = removal?.removed === true || book.libraryMembership?.status === "ready" && book.libraryMembership.value === "removed";
        const actions = removed ? [] : host?.getMarkActions(book.bookId, uiText) || [];
        if (removal && typeof removal.run === "function"
          && (!removal.removed || book.source.status === "ready" && book.source.value === "available")) {
          actions.push({ id: removal.removed ? "restore-book" : "remove-book",
            label: uiText(removal.removed ? "Put back in library" : "Remove from library"),
            icon: removal.removed ? "library" : "archive",
            run: async () => {
              const outcome = await removal.run();
              const undo = outcome?.undo;
              const undoRun = typeof undo === "function" ? undo : typeof undo?.run === "function" ? () => undo.run() : null;
              if (!removal.removed && undoRun) return { kind: "home-library-undo", bookId: book.bookId, bookTitle: book.title, run: undoRun };
            } });
        }
        const service = this._g2Service, controller = this._g2Controller;
        if (!removed && controller && book.source.status === "ready" && book.source.value === "missing") {
          actions.push({ id: "view-reading-records", label: uiText("View records"), icon: "notebook-pen",
            run: () => this._viewG2CandidateRecords(workspaceKey, book.bookId, controller.signal, "active") });
        }
        // A verified registration can have records without a physical EPUB. Only the
        // record service may authorize a replacement; missing never grants file deletion.
        const registration = book.source.status === "ready" && ["available", "missing"].includes(book.source.value)
          ? host?.getBookDocument(book.bookId)?.source : null;
        const target = registration && controller ? { workspaceId: workspaceKey, bookId: book.bookId,
          expectedSource: { path: registration.path, sha256: registration.sha256, byteSize: registration.byteSize } } : null;
        const canRestore = target && book.source.value === "missing" && typeof service?.restoreBookSource === "function";
        if (canRestore) actions.push({ id: "restore-original", label: uiText("Restore original EPUB"), icon: "file-input",
          run: () => this._openG2SourceRecovery(target, book.title, service, host, controller) });
        if (target && typeof service?.listBookRecordImportBackups === "function"
          && typeof service?.previewBookRecordImport === "function" && typeof service?.commitBookRecordImport === "function") {
          actions.push({ id: "import-reading-records", label: uiText("Import reading records"), icon: "file-input",
            run: () => this._openG2BookRecordImport(target, book.title, service, host, controller) });
        }
        if (removed && target && book.source.value === "available" && typeof service?.resolveRemovedBookSource === "function"
          && typeof this.app?.fileManager?.promptForDeletion === "function") {
          actions.push({ id: "trash-original", label: uiText("Delete original file"), icon: "trash", danger: true,
            run: () => this._requestG2NativeDeletion(target, service, host, controller) });
        }
        if (!canRestore && !removed && book.source.status === "ready" && book.source.value !== "available") actions.push({ id: "recover-source", label: uiText("Backup and restore"),
          icon: "archive-restore", run: () => this.plugin._openV3BackupRestoreDialog({ kind: "plugin-page", owner: this, ownerKind: "library" }) });
        return actions;
      },
      onNeedNoteSummaries: bookIds => this._g2HomeHost?.ensureNotes(bookIds),
      onHomeCoverSurface: surface => this._setG2HomeCoverSurface(surface),
      mountCover: (element, bookId) => this._mountG2HomeLibraryCover(element, bookId),
    });
    if (isMobileHost(this.app)) this._g2MobileInsets = mountLibraryMobileInsets(this._g2HomeUi.element);
    this._grid = this._g2HomeUi.scrollElement;
    this.plugin._refreshV3BackupRestoreDialogForOwner?.(this);
    if (session?.workspaceKey === workspaceKey) this._g2HomeUi.restoreSession(session, Boolean(focused));
  },
  _publishG2HomeLibrarySnapshot(snapshot) {
    if (this._g2Closed || this._g2Controller?.signal.aborted) return;
    if (snapshot.status === "ready" && this.plugin._v3RuntimeState?.enabled) {
      this._g2InitializationUi?.dispose(); this._g2InitializationUi = null;
      this._g2HomeUi?.setFirstReadContent(null);
      if (this._g2LibraryUi?.grid) this._g2LibraryUi.grid.hidden = true;
      if (this._g2HomeUi) this._g2HomeUi.element.hidden = false;
    }
    const previousWorkspace = this._g2HomeSnapshot?.workspaceKey;
    this._g2HomeSnapshot = snapshot;
    this.plugin._recheckV3BookBackupForOwner?.(this);
    if (this._g2HomeUi && previousWorkspace !== snapshot.workspaceKey) this.plugin._closeV3LocalReadingStats?.(this._g2HomeUi.element);
    this._g2Books = snapshot.books;
    this._g2LibraryState = { kind: snapshot.status === "ready" ? snapshot.books.length ? "books" : "empty" : snapshot.status, message: snapshot.message || "" };
    if (snapshot.status === "ready") {
      // Recovery controls belong to the failed activation, not to the new ready
      // workspace. Retire their callbacks as well as their visible DOM; the
      // existing import input, controller and Home session live outside this slot.
      this._g2WorkspaceFailureOpening = null;
      this._g2LibraryUi.grid.empty();
      this._g2LibraryUi.grid.hidden = true;
    }
    this._g2HomeUi?.update(snapshot);
  },
  setHomeLibraryStatistics(summary, openPanel) {
    this._g2HomeStats = summary;
    const hadOpener = typeof this._g2StatsOpen === "function";
    if (openPanel !== undefined) this._g2StatsOpen = openPanel;
    if (this._g2HomeHost) this._g2HomeHost.setStats(summary);
    else if (this._g2HomeSnapshot) this._publishG2HomeLibrarySnapshot({ ...this._g2HomeSnapshot, stats: summary });
    if (this._g2HomeUi && hadOpener !== (typeof this._g2StatsOpen === "function")) this._mountG2HomeLibraryUi(this._g2HomeSnapshot.workspaceKey);
  },
  _openG2HomeBook(bookId, context) {
    if (this._g2Closed || this._g2Controller?.signal.aborted) return;
    this._g2ReturnSession = context.session;
    this._g2ReturningBook = bookId;
    return this.plugin.openReaderForBook(bookId, null, { leaf: this.leaf, view: this, focus: this._g2ReturnFocus });
  },
  async _openG2HomeBookNote(bookId) {
    const host = this._g2HomeHost, controller = this._g2Controller;
    if (!host || !controller || controller.signal.aborted || this._g2Closed) throw new Error(uiText("Book note is unavailable"));
    const path = await host.getNotePath(bookId);
    if (host !== this._g2HomeHost || controller !== this._g2Controller || controller.signal.aborted || this._g2Closed) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.path !== path || file.extension !== "md") throw new Error(uiText("No readable Markdown note is available for this book."));
    await this.app.workspace.getLeaf("tab").openFile(file);
  },
  _watchG2Candidates(current, root) {
    this._g2UnwatchCandidates?.();
    this._candidateCache = new WeakMap(); this._candidateRevision = 0; this._candidateFileObservations = null;
    const vault = this.app.vault;
    if (typeof vault.on !== "function" || typeof vault.offref !== "function") return;
    const relevant = (path, event) => typeof path === "string" && (isSupportedBookFilePath(path) || event !== "modify" && isWorkspaceEvidencePath(path)
      || path === `${root}/library` || path.startsWith(`${root}/library/`)
      || path === `${root}/workspace/workspace.json` || path.startsWith(`${root}/workspace/books/`) || path.startsWith(`${root}/workspace/states/`));
    const coverRoots = [`${root}/workspace/books`, `${root}/library`];
    const changed = (event, node, previous) => {
      const folder = Array.isArray(node?.children);
      if (!current() || !folder && !relevant(node?.path, event) && !relevant(previous, event)) return;
      this.plugin._recheckV3BookBackupForOwner?.(this, node?.path, previous);
      const state = this._g2CoverState;
      // The SDK may keep the same stat or emit only a directory event while
      // replacing descendants. Revoke decoration without trusting either shortcut.
      if (state?.fileRevisions.has(node)) {
        state.fileRevisions.set(node, state.fileRevisions.get(node) + 1);
        this._dropStaleG2ReaderCover();
      } else if (state && folder && [node.path, previous].some(path => typeof path === "string"
        && coverRoots.some(dir => dir === path || dir.startsWith(`${path}/`)))) {
        state.coverFolderRevision++;
        this._dropStaleG2ReaderCover();
      }
      if (folder) this._candidateCache = new WeakMap(); else if (node) this._candidateCache.delete(node);
      ++this._candidateRevision;
      // Only an open import drawer or removed-record view reacts by scanning.
      this._g2HomeUi?.refreshNotImported();
    };
    const refs = [], { on, offref } = vault;
    const unwatch = () => {
      // Revoke observations before calling the host to detach the individual subscriptions.
      if (this._g2UnwatchCandidates === unwatch) this._g2UnwatchCandidates = null;
      const errors = [];
      for (const ref of refs.splice(0)) {
        try { offref.call(vault, ref); } catch (cause) { errors.push(cause); }
      }
      if (errors.length) throw errors[0];
    };
    try {
      for (const event of ["create", "rename", "delete", "modify"]) {
        const ref = on.call(vault, event, (node, previous) => changed(event, node, previous));
        if (ref == null) throw new Error("Candidate verification could not observe Vault changes");
        refs.push(ref);
      }
    } catch (cause) {
      try { unwatch(); } catch { /* Preserve the subscription error. */ }
      throw cause;
    }
    this._g2UnwatchCandidates = unwatch;
  },
  _g2CandidateScope(workspaceId, signal) {
    const service = this._g2Service, host = this._g2HomeHost, controller = this._g2Controller;
    const plugin = this.plugin, runtime = plugin._v3RuntimeState, vault = this.app?.vault;
    const current = () => Boolean(service && host && controller && !controller.signal.aborted && !signal.aborted
      && !this._g2Closed && this._g2Controller === controller && this.plugin === plugin && !plugin._dataDisposed
      && this.app?.vault === vault && this._g2Service === service && this._g2HomeHost === host && plugin._v3RuntimeState === runtime
      && runtime?.enabled === true && runtime.application?.readerDataService === service && plugin._v3WorkspaceId === workspaceId);
    requireCurrent(current);
    return { current, service, host, controller, workspaceId, signal };
  },
  _beginG2CandidateImportBatch(workspaceId, signal) {
    const scope = this._g2CandidateScope(workspaceId, signal);
    scope.changes = createG2LibraryImportChanges(this, workspaceId, scope.service);
    const batches = this._g2CandidateImportBatches ??= new WeakMap();
    batches.set(signal, scope);
    return () => {
      if (batches.get(signal) === scope) batches.delete(signal);
      return scope.changes.publish();
    };
  },
  _readG2CandidateImportDirectory(scope) {
    const vault = new ObsidianVaultAdapter(this.app.vault, undefined, scope.service.workspaceRoot);
    return readCandidateImportDirectory(vault, g2Context("candidate-directory", scope.signal), scope.current);
  },
  async _requireG2CandidateImportDirectory(scope) {
    const issue = await this._readG2CandidateImportDirectory(scope);
    requireCurrent(scope.current);
    if (issue) throw new G2LibraryImportDirectoryBlocked(issue);
  },
  async _scanG2Candidates(workspaceId, signal, freshDigests = false) {
    const scope = this._g2CandidateScope(workspaceId, signal), { current, service } = scope, vault = this.app.vault;
    const revision = this._candidateRevision, watch = this._g2UnwatchCandidates;
    const stable = () => current() && revision === this._candidateRevision && this._g2UnwatchCandidates === watch;
    const registry = await readCandidateRegistry(vault, service, workspaceId, g2Context("candidate-registry", signal), stable);
    const scanned = await scanNotImportedBooks({ vault, books: registry.books, workspaceRoot: service.workspaceRoot,
      recordsComplete: !registry.issues.length, cache: freshDigests ? undefined : this._candidateCache, concurrency: Platform.isMobile ? 1 : 2, signal, isCurrent: stable });
    requireCurrent(current);
    if (scanned.status === "cancelled" || !stable()) return { status: "cancelled", rows: [], issues: [] };
    const issue = await this._readG2CandidateImportDirectory(scope);
    if (!stable()) return { status: "cancelled", rows: [], issues: [] };
    const result = issue ? { ...scanned, importDirectoryIssue: issue } : scanned;
    // While a background scan is in flight the UI can still display the previous rows.
    // Retain their observations until a new scan settles; a Vault revision change
    // already invalidates them synchronously in the native deletion guard.
    this._candidateFileObservations = null;
    if (result.status === "complete" && watch && this.app.fileManager?.promptForDeletion) {
      const observed = observeCandidateFiles(result, vault, registry.books, service.workspaceRoot);
      this._candidateFileObservations = { files: observed.files, revision, service, watch };
      return observed.result;
    }
    return registry.issues.length && result.status === "partial" ? { ...result,
      issues: [...result.issues, ...registry.issues.map(path => ({ kind: "records-incomplete", path }))] } : result;
  },
  async _deleteG2CandidateFile(workspaceId, row, path, signal) {
    const scope = this._g2CandidateScope(workspaceId, signal), app = this.app, { vault, fileManager } = app;
    const { adapter, getAbstractFileByPath: lookup, readBinary, on, offref } = vault;
    const root = scope.service.workspaceRoot, prompt = fileManager?.promptForDeletion, watch = this._g2UnwatchCandidates;
    const file = lookup.call(vault, path), observation = this._candidateFileObservations;
    const stamp = observation?.files.get(file);
    const changed = () => new Error(uiText("The file changed. Refresh the list and try again."));
    if (!isManagedLibraryEpubPath(path, root) || !(file instanceof TFile) || observation?.service !== scope.service || !stamp || stamp.key !== row.key
      || row.kind !== "file" || !row.deletablePaths?.includes(path) || stamp.path !== path || stamp.sha256 !== row.sha256
      || stamp.byteSize !== row.byteSize || typeof prompt !== "function" || !watch || observation.watch !== watch) throw changed();
    const authorized = () => scope.current() && this.app === app && app.vault === vault && vault.adapter === adapter
      && app.fileManager === fileManager && fileManager.promptForDeletion === prompt && scope.service.workspaceRoot === root
      && vault.getAbstractFileByPath === lookup && vault.readBinary === readBinary && vault.on === on && vault.offref === offref
      && this._g2UnwatchCandidates === watch && this._candidateRevision === observation.revision;
    const stable = () => authorized() && lookup.call(vault, path) === file && file.path === path
      && file.stat.ctime === stamp.ctime && file.stat.mtime === stamp.mtime && file.stat.size === stamp.byteSize && authorized();
    if (!stable()) throw changed();
    if (pendingNativeBookDeletions.has(file)) return;
    pendingNativeBookDeletions.add(file);
    try {
      // Recheck registry and file eligibility, then hash the selected SDK object, not the first duplicate.
      const fresh = await this._scanG2Candidates(workspaceId, signal);
      if (!stable() || fresh.status !== "complete" || !fresh.rows.some(item => item.key === row.key && item.deletablePaths?.includes(path))) throw changed();
      await readCandidateFile(vault, path, stamp, stable);
      if (!stable()) throw changed();
      if (Platform.isDesktopApp && typeof FileSystemAdapter === "function" && adapter instanceof FileSystemAdapter) {
        // A linked library directory can look local in the Vault index but point outside the workspace.
        await new DesktopEmptyDirectoryRemoval(adapter, { desktopApp: true, view: window }).inspectBookSourcePath(path);
      }
      if (!stable()) throw changed();
      try { await prompt.call(fileManager, file); }
      catch { throw new Error(uiText("Obsidian could not confirm the result. Check the original file.")); }
    } finally { pendingNativeBookDeletions.delete(file); }
  },
  async _candidateTarget(row, scope) {
    const book = await loadCandidateBook(scope.service, row.bookId, g2Context("candidate-book", scope.signal));
    requireCurrent(scope.current);
    if (!book.libraryMetadata?.removedFromLibraryAt || book.source.sha256.toLowerCase() !== row.sha256.toLowerCase()
      || book.source.byteSize !== row.byteSize) throw new Error(uiText("The file changed. Refresh the list and try again."));
    return { book, target: { workspaceId: scope.workspaceId, bookId: book.bookId,
      expectedSource: { path: book.source.path, byteSize: book.source.byteSize, sha256: book.source.sha256 } } };
  },
  async _finishCandidateImport(scope, book, placed) {
    requireCurrent(scope.current);
    const context = { ...g2Context("candidate-membership", scope.signal), bookId: book.bookId };
    try {
      const path = `${scope.service.workspaceRoot}/${book.source.path}`, lookup = g2Context("candidate-owner", scope.signal);
      if (!scope.service.resolveBookIdBySourcePath || checkedResult(await scope.service.resolveBookIdBySourcePath(path, lookup), lookup) !== book.bookId)
        throw new Error(uiText("The file changed. Refresh the list and try again."));
      requireCurrent(scope.current);
      const outcome = checkedResult(await scope.service.setLibraryRemoval({ workspaceId: scope.workspaceId, bookId: book.bookId,
        expectedDocument: book, removed: false }, context), context);
      if (outcome.kind !== "library-removal-updated" || outcome.book.bookId !== book.bookId || outcome.book.libraryMetadata?.removedFromLibraryAt !== undefined)
        throw new Error(uiText("Could not verify the operation result."));
      scope.changes.record(book.bookId);
    } catch (cause) {
      if (placed) throw new Error(uiText("The original EPUB is in place, but adding the book to the library was not confirmed. Refresh and check the book."), { cause });
      throw cause;
    }
  },
  async _continueG2BookImport(scope, book, target, bytes) {
    requireCurrent(scope.current);
    const context = { ...g2Context("candidate-original", scope.signal), bookId: book.bookId };
    const result = await scope.service.restoreBookSource({ ...target, bytes }, context);
    if (result?.operationId === context.operationId && !result.ok && result.error) {
      const message = sourcePlacementFailureText(result.error, `${scope.service.workspaceRoot}/${target.expectedSource.path}`);
      if (message) throw new Error(message);
    }
    const restored = checkedResult(result, context);
    if (restored.bookId !== book.bookId || restored.workspaceId !== target.workspaceId || restored.kind !== "book-source-restored"
      || !["already-present", "restored"].includes(restored.status)) throw new Error(uiText("Could not verify the operation result."));
    if (restored.status === "restored") scope.changes.record(book.bookId);
    await this._finishCandidateImport(scope, book, restored.status === "restored");
    return true;
  },
  async _importG2Candidate(workspaceId, row, signal, selectedPath) {
    const batch = this._g2CandidateImportBatches?.get(signal);
    const scope = batch ?? this._g2CandidateScope(workspaceId, signal);
    if (!batch) scope.changes = createG2LibraryImportChanges(this, workspaceId, scope.service);
    requireCurrent(() => scope.workspaceId === workspaceId && scope.current());
    try {
      if (row.kind === "conflict") throw new Error(uiText("The file changed. Refresh the list and try again."));
      const binding = row.bookId ? await this._candidateTarget(row, scope) : null;
      if (row.kind === "missing" && binding) {
        await this._requireG2CandidateImportDirectory(scope);
        const restored = await this._openG2SourceRecovery(binding.target, row.title, scope.service, scope.host, scope.controller, scope);
        if (!restored) return false;
        await this._finishCandidateImport(scope, binding.book, true);
        return true;
      }
      // A missing source choice must never turn scan order into import authority.
      const path = selectedPath ?? (row.kind === "file" && row.paths.length === 1 ? row.paths[0] : undefined);
      if (row.kind !== "file" || !path || !row.paths.includes(path) || !isSupportedBookFilePath(path)) throw new Error(uiText("The file changed. Refresh the list and try again."));
      // No placement is necessary at the registered path: the existing conditional shelf
      // operation verifies that exact original before and after updating membership.
      if (binding && path === `${scope.service.workspaceRoot}/${binding.book.source.path}`) {
        await this._requireG2CandidateImportDirectory(scope);
        await this._finishCandidateImport(scope, binding.book, false);
        return true;
      }
      const requireUnmanagedSource = path.toLowerCase().includes("/library/") ? () => {
        // A marker/record can arrive after selection, including while the EPUB
        // is being read. Cached rows never authorize copying another library's source.
        if (foreignWorkspaceLibraryPath(path, scope.service.workspaceRoot, indexedWorkspaceEvidenceRoots(this.app.vault))) {
          throw new Error(uiText("The file changed. Refresh the list and try again."));
        }
      } : undefined;
      requireUnmanagedSource?.();
      const bytes = await readCandidateFile(this.app.vault, path, row, scope.current);
      await this._requireG2CandidateImportDirectory(scope);
      requireUnmanagedSource?.();
      if (binding) return await this._continueG2BookImport(scope, binding.book, binding.target, bytes);
      // Opening an existing book or cancelling a duplicate/resume prompt is not a receipt.
      return await this._importG2LibraryFiles([{ name: path.split("/").pop(), arrayBuffer: async () => bytes.buffer }], scope, requireUnmanagedSource) === 1;
    } finally {
      // Back can retire the drawer while an accepted write is still settling. Only
      // its verified receipt counts, even when the retired drawer cannot display it.
      if (!batch) await scope.changes.publish();
    }
  },
  async _viewG2CandidateRecords(workspaceId, bookId, signal, membership = "removed") {
    // The drawer owns its read until it closes; the active book menu belongs to the library view.
    if (!signal || signal.aborted) return;
    const scope = this._g2CandidateScope(workspaceId, signal);
    const route = this._g2HomeSession?.route;
    const context = { ...g2Context("candidate-view", scope.signal), bookId };
    const [book, state, notes] = await Promise.all([loadCandidateBook(scope.service, bookId, context),
      scope.service.loadReadingState(bookId, context), scope.service.queryBook(bookId, context)]);
    requireCurrent(scope.current);
    if (this._g2HomeSession?.route !== route) return;
    if (Boolean(book.libraryMetadata?.removedFromLibraryAt) !== (membership === "removed")) throw new Error(uiText("The file changed. Refresh the list and try again."));
    const projection = notes?.ok && notes.operationId === context.operationId && !validateReaderBookProjection(notes.value)
      && notes.value.book?.bookId === bookId && notes.value.coverage?.workspaceId === workspaceId ? notes.value : null;
    const progress = state?.ok && state.operationId === context.operationId && state.value?.bookId === bookId ? state.value.resume?.progress : undefined;
    const modal = new Modal(this.app), close = () => modal.close();
    modal.onClose = () => scope.signal.removeEventListener("abort", close);
    modal.onOpen = () => {
      applyLibraryDialogChrome(modal, "retained-record", isMobileHost(this.app));
      applyReaderOverlayTheme(modal.modalEl, resolveLibraryTheme(this.plugin.settings));
      modal.titleEl.setText(book.metadata.title);
      const page = modal.contentEl;
      page.classList.add("obe-g2-dialog", "obe-g2-retained-records");
      const body = page.createDiv("obe-g2-dialog-body");
      const progressSection = body.createEl("section", { cls: "obe-g2-retained-progress" });
      progressSection.setAttribute("role", "group"); progressSection.setAttribute("aria-label", uiText("Progress"));
      progressSection.createEl("p", { text: Number.isFinite(progress) ? `${uiText("Progress")}: ${new Intl.NumberFormat(getIntlLocale(), { style: "percent" }).format(progress)}` : uiText("Reading progress unavailable") });
      const bookmarks = book.bookmarks || [];
      const bookmarkSection = body.createEl("section", { cls: "obe-g2-retained-record-section" });
      bookmarkSection.setAttribute("aria-label", uiText("Bookmarks"));
      bookmarkSection.createEl("h3", { text: `${uiText("Bookmarks")} (${bookmarks.length})` });
      const bookmarkList = bookmarkSection.createEl("ul", { cls: "obe-g2-retained-record-list" });
      for (const bookmark of bookmarks) bookmarkList.createEl("li", { text: bookmark.locator?.quote?.exact || bookmark.locator?.href || bookmark.createdAt });
      const entries = projection?.entries ?? book.annotations;
      const recordsSection = body.createEl("section", { cls: "obe-g2-retained-record-section" });
      recordsSection.setAttribute("aria-label", uiText("Notes and exports"));
      recordsSection.createEl("h3", { text: `${uiText("Notes and exports")} (${entries.length})` });
      if (!projection || projection.markdownStatus !== "available") recordsSection.createEl("p", { cls: "obe-g2-retained-record-notice", text: uiText("Notes unavailable") });
      const recordList = recordsSection.createEl("ul", { cls: "obe-g2-retained-record-list" });
      for (const entry of entries) {
        const item = recordList.createEl("li", { cls: "obe-g2-retained-highlight" });
        item.createEl("blockquote", { text: entry.excerpt });
        if (typeof entry.noteMarkdown === "string") item.createEl("p", { text: entry.noteMarkdown });
      }

    };
    scope.signal.addEventListener("abort", close, { once: true }); modal.open();
  },
  async _deleteG2CandidateRecords(workspaceId, row, signal) {
    const scope = this._g2CandidateScope(workspaceId, signal), { service } = scope;
    const changed = () => new Error(uiText("The file changed. Refresh the list and try again."));
    if (!hasMissingRegisteredOriginal(row)) throw changed();
    const { book } = await this._candidateTarget(row, scope);
    const request = { workspaceId, bookId: book.bookId, expectedDocument: book };
    const ensureClosed = () => {
      const notePath = `${service.workspaceRoot}/${book.note.path}`;
      if (this.app.workspace.getLeavesOfType("markdown").some(leaf => leaf.view?.file?.path === notePath)
        || [...(this.plugin._g2Readers || []), this.plugin._openReaderModal].some(view => view?._v3BookId === book.bookId))
        throw new Error(uiText("Close this book and its note before deleting its records."));
    };
    ensureClosed();
    // Missing-source eligibility is checked again before handing any file to Obsidian.
    const fresh = await this._scanG2Candidates(workspaceId, signal, true);
    if (fresh.status !== "complete" || !fresh.rows.some(item => item.key === row.key && hasMissingRegisteredOriginal(item) && item.bookId === book.bookId)) throw changed();
    requireCurrent(scope.current); ensureClosed();
    // Stop handing off further records if the original reappears during a native prompt.
    const guard = new AbortController(), cancel = () => guard.abort();
    const vault = this.app.vault, hierarchyChanged = (node, previous) => {
      if (isSupportedBookFilePath(node?.path) || isSupportedBookFilePath(previous)
        || (Array.isArray(node?.children) && (previous || node.children.length))) cancel();
    };
    const refs = ["create", "modify", "rename", "delete"].map(event => vault.on(event, hierarchyChanged));
    // A Reader modal need not change the active leaf. Check again synchronously at every disposal handoff.
    const hostStillCurrent = () => { try { ensureClosed(); return scope.current() && !guard.signal.aborted; } catch { cancel(); return false; } };
    const editor = this.app.workspace.on("file-open", hostStillCurrent);
    signal.addEventListener("abort", cancel, { once: true }); scope.controller.signal.addEventListener("abort", cancel, { once: true });
    const action = { ...g2Context("delete-removed-records", guard.signal), bookId: book.bookId };
    try {
      const result = await service.deleteRemovedBookRecords(request, action, hostStillCurrent);
      if (result?.operationId === action.operationId && !result.ok) {
        if (result.error?.code === "cancelled" && !guard.signal.aborted) return;
        if (result.error?.code === "partial") {
          const names = paths => Array.isArray(paths) && paths.length ? paths.join(", ") : "—";
          throw new Error(uiText("Deletion stopped. Confirmed removed: {0}. Not confirmed removed: {1}. Refresh the list before continuing.",
            names(result.error.cause?.removed), names(result.error.cause?.remaining)));
        }
      }
      const receipt = checkedResult(result, action);
      if (receipt.kind !== "removed-book-records-deleted" || receipt.bookId !== book.bookId || !Array.isArray(receipt.removed) || !receipt.removed.length)
        throw new Error(uiText("Could not verify the operation result."));
      if (scope.current()) new Notice(uiText("Reading records deleted."));
    } finally {
      refs.forEach(ref => vault.offref(ref)); this.app.workspace.offref(editor);
      signal.removeEventListener("abort", cancel); scope.controller.signal.removeEventListener("abort", cancel);
      if (scope.current()) {
        const views = this.app.workspace.getLeavesOfType(LIBRARY_VIEW_TYPE).map(leaf => leaf.view)
          .filter(view => !view._g2Closed && view._g2Service === service && view._g2HomeWorkspace === workspaceId);
        await Promise.allSettled(views.map(view => view.refreshG2Library()));
      }
    }
  },
  _openG2SourceRecovery(target, title, service, host, controller, importScope) {
    const importSignal = importScope?.signal;
    const current = () => !controller.signal.aborted && !this._g2Closed && this._g2Controller === controller
      && this._g2HomeHost === host && this._g2Service === service && this.plugin._v3WorkspaceId === target.workspaceId
      && this.plugin._v3RuntimeState?.application?.readerDataService === service && (!importScope || importScope.current());
    if (!current()) return;
    const refresh = !importScope && captureG2LibraryRefresh(this.plugin, target.workspaceId, service, this);
    const modal = new Modal(this.app); let dispose, outcome, resolveClosed, dispatched, confirmedSourceWrite = false;
    const closed = new Promise(resolve => { resolveClosed = resolve; });
    const close = () => modal.close();
    modal.onClose = () => {
      controller.signal.removeEventListener("abort", close); importSignal?.removeEventListener("abort", close); dispose?.();
      // Closing the sheet retires its controls, not a source write already dispatched.
      if (importScope && dispatched) void dispatched.then(() => resolveClosed(outcome), () => resolveClosed(outcome));
      else resolveClosed(outcome);
    };
    const trackRestore = (run, context) => {
      confirmedSourceWrite = false;
      dispatched = (async () => {
        const result = await run(), receipt = result?.value;
        if (result?.ok && result.operationId === context.operationId && receipt?.kind === "book-source-restored"
          && receipt.status === "restored" && receipt.workspaceId === target.workspaceId && receipt.bookId === target.bookId) {
          confirmedSourceWrite = true;
          if (importScope) importScope.changes.record(target.bookId);
          else void refresh(new Set([target.bookId]));
        }
        return result;
      })();
      return dispatched;
    };
    modal.onOpen = () => {
      applyLibraryDialogChrome(modal, "source-recovery", isMobileHost(this.app));
      applyReaderOverlayTheme(modal.modalEl, resolveLibraryTheme(this.plugin.settings));
      modal.titleEl.setText(uiText(importSignal ? "Import original EPUB" : "Restore original EPUB"));
      const candidateRequest = async context => {
        const isCurrent = () => current() && !context.signal.aborted;
        requireCurrent(isCurrent);
        const registry = await readCandidateRegistry(this.app.vault, service, target.workspaceId, context, isCurrent);
        requireCurrent(isCurrent);
        if (registry.issues.length) throw new Error(uiText("The reading workspace could not be verified."));
        return { vault: this.app.vault, workspaceRoot: service.workspaceRoot || "ob-ebook", books: registry.books,
          expectedSource: target.expectedSource, isCurrent };
      };
      dispose = mountSourceRecovery(modal.contentEl, target, { title, signal: controller.signal, current, importToLibrary: Boolean(importSignal),
        manualPlacementPath: `${service.workspaceRoot}/${target.expectedSource.path}`,
        beforeRestore: importScope && (context => this._requireG2CandidateImportDirectory({ ...importScope, current, signal: context.signal })),
        restore: (bytes, context) => trackRestore(() => service.restoreBookSource({ ...target, bytes }, context), context),
        restoreFromBackup: typeof service.restoreBookSourceFromBackup === "function"
          ? context => trackRestore(() => service.restoreBookSourceFromBackup(target, context), context) : undefined,
        findVaultCandidates: async context => findVaultSourceRecoveryCandidates(await candidateRequest(context)),
        readVaultCandidate: async (path, context) => readVaultSourceRecoveryCandidate(await candidateRequest(context), path),
        refresh: () => { if (!importScope && !confirmedSourceWrite && current()) void host.refreshBook(target.bookId); },
        completed: result => {
          outcome = result; close(); if (importSignal) return;
          new Notice(outcome.stagingRetained ? uiText("Original EPUB restored. A temporary copy may remain in workspace/artifacts.")
            : outcome.status === "already-present" ? uiText("The original EPUB is already in place and verified.") : uiText("Original EPUB restored."));
        },
      });
    };
    if (importSignal?.aborted) return;
    controller.signal.addEventListener("abort", close, { once: true }); importSignal?.addEventListener("abort", close, { once: true }); modal.open();
    if (importSignal) return closed;
  },
  _openG2BookRecordImport(target, title, service, host, controller) {
    const current = () => !controller.signal.aborted && !this._g2Closed && this._g2Controller === controller
      && this._g2HomeHost === host && this._g2Service === service && this.plugin._v3WorkspaceId === target.workspaceId
      && this.plugin._v3RuntimeState?.application?.readerDataService === service;
    return openG2ReadingRecordDialog(this.plugin, target, { title, service, signal: controller.signal, current,
      notePath: () => {
        const path = host.getBookDocument(target.bookId)?.note?.path;
        return path && `${service.workspaceRoot}/${path}`;
      },
      refresh: () => refreshG2BookRemovalViews(this, target.bookId, target.workspaceId, service),
    });
  },
  async _requestG2NativeDeletion(target, service, host, controller) {
    const current = () => !controller.signal.aborted && !this._g2Closed && this._g2Controller === controller
      && this._g2HomeHost === host && this._g2Service === service && this.plugin._v3WorkspaceId === target.workspaceId
      && this.plugin._v3RuntimeState?.application?.readerDataService === service;
    if (!current()) return;
    const app = this.app, { vault, fileManager } = app, adapter = vault.adapter;
    const { on, offref } = vault, prompt = fileManager?.promptForDeletion, resolve = service.resolveRemovedBookSource;
    const root = service.workspaceRoot;
    const path = `${root}/${target.expectedSource.path}`;
    const file = vault.getAbstractFileByPath(path);
    const changed = () => new Notice(uiText("The original book operation could not be verified. Files were left unchanged."));
    if (typeof on !== "function" || typeof offref !== "function" || typeof resolve !== "function" || typeof prompt !== "function"
      || !isManagedLibraryEpubPath(path, root) || !(file instanceof TFile) || file.path !== path
      || file.stat.size !== target.expectedSource.byteSize) { changed(); return; }
    if (pendingNativeBookDeletions.has(file)) return;
    pendingNativeBookDeletions.add(file);
    const refs = [];
    let handedOff = false, cancelled = false, revoked = false;
    const unwatch = () => {
      controller.signal.removeEventListener("abort", unwatch);
      for (const ref of refs.splice(0)) {
        try { offref.call(vault, ref); } catch { revoked = true; }
      }
    };
    try {
      const { ctime, mtime, size } = file.stat;
      const [sourceKey, markerKey, booksKey] = [path, `${root}/workspace/workspace.json`, `${root}/workspace/books`]
        .map(portableSourcePathKey);
      const libraryPrefix = sourceKey.slice(0, sourceKey.lastIndexOf("/") + 1);
      const relevant = (name, node) => {
        if (typeof name !== "string") return false;
        const key = portableSourcePathKey(name);
        if (key === "" || [sourceKey, markerKey, booksKey].some(watched => watched === key || watched.startsWith(key + "/"))
          || key.startsWith(booksKey + "/")) return true;
        // An SDK without physical file identity checks equal-size siblings for byte aliases.
        const sibling = key.startsWith(libraryPrefix) && !key.slice(libraryPrefix.length).includes("/") && key.endsWith(".epub");
        return sibling && (!(node instanceof TFile) || node.stat.size === size);
      };
      const observe = (node, previous) => {
        if (node === file || relevant(node?.path, node) || relevant(previous, node)) revoked = true;
      };
      const stillCurrent = () => current() && this.app === app && app.vault === vault && vault.adapter === adapter
        && app.fileManager === fileManager && fileManager.promptForDeletion === prompt && service.resolveRemovedBookSource === resolve
        && service.workspaceRoot === root && vault.on === on && vault.offref === offref && file.path === path
        && file.stat.ctime === ctime && file.stat.mtime === mtime && file.stat.size === size && !revoked;
      const stillVerified = () => vault.getAbstractFileByPath(path) === file && stillCurrent();
      controller.signal.addEventListener("abort", unwatch, { once: true });
      for (const event of ["create", "modify", "rename", "delete"]) {
        if (!current()) return;
        const ref = on.call(vault, event, observe);
        if (ref == null) throw new Error("Source verification could not observe Vault changes");
        refs.push(ref);
      }
      if (!stillVerified()) { if (current()) changed(); return; }
      const c = { operationId: crypto.randomUUID(), generation: 0, bookId: target.bookId, signal: controller.signal };
      const resolved = await resolve.call(service, target, c);
      if (!current()) return;
      if (!resolved?.ok || resolved.operationId !== c.operationId || resolved.value !== path || !stillVerified()) { changed(); return; }
      // Keep observations active during the final SDK lookup. From release
      // through dispatch, only read the already captured objects synchronously.
      unwatch();
      if (!stillCurrent()) { if (current()) changed(); return; }
      // Obsidian owns its confirmation preference and the subsequent file operation.
      // The returned boolean must never dispatch a second deletion.
      handedOff = true;
      cancelled = await prompt.call(fileManager, file) === false;
    } catch {
      if (current()) {
        if (handedOff) new Notice(uiText("Obsidian could not confirm the result. Check the original file."));
        else changed();
      }
    } finally {
      unwatch();
      pendingNativeBookDeletions.delete(file);
      if (!cancelled && current()) await refreshG2BookRemovalViews(this, target.bookId, target.workspaceId, service);
    }
  },
  async _openG2HomeMissingBook(bookId) {
    const host = this._g2HomeHost, controller = this._g2Controller;
    if (!host || !controller || controller.signal.aborted || this._g2Closed) return;
    this._g2HomeUi?.showMissingBook(bookId);
  },
  _pickG2LibraryFiles() {
    if (!this._g2Closed) this._g2FileInput?.click();
  },
  _openG2BundledSampleImport() {
    if (this._g2SampleImportModal) return this._g2SampleImportModal;
    const plugin = this.plugin, controller = this._g2Controller, service = this._g2Service;
    const runtime = plugin._v3RuntimeState, workspaceId = plugin._v3WorkspaceId, root = plugin._v3WorkspaceBinding?.root;
    const dataCurrent = () => !this._g2Closed && this.plugin === plugin && this._g2Controller === controller
      && !controller?.signal.aborted && this._g2Service === service && plugin._v3RuntimeState === runtime
      && runtime?.enabled === true && runtime.application?.readerDataService === service
      && plugin._v3WorkspaceId === workspaceId && plugin._v3ExpectedWorkspaceId === workspaceId
      && plugin._v3WorkspaceBinding?.kind === "bound" && plugin._v3WorkspaceBinding.root === root
      && plugin._v3WorkspaceBinding.workspaceId === workspaceId && service?.workspaceRoot === root
      && plugin.settings.v3DataEnabled === true
      && (!plugin.app.plugins?.plugins?.["glosstrail"] || plugin.app.plugins.plugins["glosstrail"] === plugin);
    if (!controller || controller.signal.aborted || !service || !workspaceId || !root || !dataCurrent()) return null;

    const modal = new Modal(this.app);
    this._g2SampleImportModal = modal;
    let live = true, process = null;
    const current = () => live && this._g2SampleImportModal === modal && dataCurrent();
    const closeForRetirement = () => modal.close();
    modal.onOpen = () => {
      if (!current()) { modal.close(); return; }
      setModalTitle(modal, uiText("Add a sample book"));
      modal.modalEl.classList.add("obe-initialization-modal");
      appendSampleDescription(modal.contentEl);
      const enterLibrary = async () => {
        const workspace = this.app.workspace, leaf = this.leaf, active = workspace.activeLeaf;
        if (!current() || leaf.view !== this) return false;
        await workspace.revealLeaf?.(leaf);
        if (!current() || leaf.view !== this || workspace.activeLeaf !== active && workspace.activeLeaf !== leaf) return false;
        if (workspace.activeLeaf !== leaf) workspace.setActiveLeaf(leaf, { focus: true });
        if (!current() || workspace.activeLeaf !== leaf || leaf.view !== this) return false;
        modal.close();
        this.contentEl.querySelector('button[data-focus="library-actions"]')?.focus({ preventScroll: true });
        return true;
      };
      const openBackup = () => {
        if (!current()) return;
        modal.close();
        plugin._openV3BackupRestoreDialog({ kind: "plugin-page", owner: this, ownerKind: "library", returnFocus: this._g2ReturnFocus });
      };
      const host = plugin._makeV3SampleUiHost(root, current, enterLibrary, () => {
        if (!current()) return false;
        modal.close(); return true;
      }, modal.contentEl.ownerDocument, openBackup);
      process = mountSampleUi(modal.contentEl, host);
      modal.contentEl.querySelector("button")?.focus({ preventScroll: true });
    };
    modal.onClose = () => {
      live = false;
      controller.signal.removeEventListener("abort", closeForRetirement);
      process?.dispose(); process = null;
      if (this._g2SampleImportModal === modal) this._g2SampleImportModal = null;
    };
    controller.signal.addEventListener("abort", closeForRetirement, { once: true });
    if (controller.signal.aborted || !dataCurrent()) { closeForRetirement(); return null; }
    modal.open();
    return modal;
  },
  async _refreshV3LibraryStateCopies(generation, continuationIsCurrent = null) {
    const controller = this._g2Controller, service = this._g2Service, plugin = this.plugin;
    const workspaceId = plugin._v3WorkspaceId, runtime = plugin._v3RuntimeState;
    if (!controller || controller.signal.aborted || this._g2Closed || typeof workspaceId !== "string"
      || typeof service?.queryReadingStateCopies !== "function") return false;
    const request = { controller, service, workspaceId, runtime, generation };
    this._g2StateCopyQuery = request;
    const current = () => this._g2StateCopyQuery === request && this._g2Controller === controller
      && this._g2Service === service && !controller.signal.aborted && !this._g2Closed && !plugin._dataDisposed
      && plugin._v3WorkspaceId === workspaceId && plugin._v3RuntimeState === runtime
      && this._g2ListGeneration === generation && (!continuationIsCurrent || continuationIsCurrent());
    try {
      const result = await service.queryReadingStateCopies(g2Context("v3-library-state-copies", controller.signal));
      if (!current()) return false;
      if (result.ok && result.value.workspaceId === workspaceId) {
        this._g2StateCopies = { ...request, snapshot: result.value };
        this._g2StateCopyQueryError = null;
      } else if (result.ok || !["unsupported", "stale", "cancelled"].includes(result.error.code)) {
        this._g2StateCopyQueryError = { ...request, error: result.ok ? { code: "security-rejected" } : result.error };
      }
      this._renderV3LibraryStateCopies();
      return result.ok && result.value.workspaceId === workspaceId;
    } catch (error) {
      if (current()) {
        this._g2StateCopyQueryError = { ...request, error: { code: "failed" } };
        this._renderV3LibraryStateCopies();
        console.warn("GlossTrail: Library state-copy inspection failed", error);
      }
      return false;
    } finally {
      if (this._g2StateCopyQuery === request) this._g2StateCopyQuery = null;
    }
  },
  _renderV3LibraryStateCopies() {
    const ui = this._g2LibraryUi;
    if (!ui || this._g2Closed || this.plugin._dataDisposed) return;
    const owns = (value) => value && value.controller === this._g2Controller && value.service === this._g2Service
      && value.workspaceId === this.plugin._v3WorkspaceId && value.runtime === this.plugin._v3RuntimeState;
    const snapshot = owns(this._g2StateCopies) ? this._g2StateCopies.snapshot : null;
    const error = owns(this._g2StateCopyQueryError) ? this._g2StateCopyQueryError.error : null;
    if (!snapshot?.total && !error) {
      this._g2StateCopyNoticeEl?.remove();
      this._g2StateCopyNoticeEl = null;
      return;
    }
    let node = this._g2StateCopyNoticeEl;
    if (!node?.isConnected) {
      node = this.contentEl.createDiv("obe-v3-state-copy-warning");
      node.setAttribute("role", "status"); node.setAttribute("aria-live", "polite");
      if (ui.notices) ui.notices.append(node);
      else ui.status.closest(".obe-lib-hdr")?.after(node);
      this._g2StateCopyNoticeEl = node;
    }
    const lines = [];
    if (snapshot?.total) {
      lines.push(uiText("Extra reading-state copies were retained: {0}. Open the affected book for details.", snapshot.total));
      for (const group of snapshot.copies.slice(0, 4)) {
        lines.push(...v3StateCopyNoticeDetails({ copies: [group], total: group.total, truncated: group.truncated }, null, 3));
      }
      if (snapshot.truncated || snapshot.copies.length > 4) lines.push(uiText("More state copies are not shown here."));
    }
    if (error) lines.push(uiText("Could not inspect extra reading-state copies: {0}", error.code));
    const text = lines.join("\n");
    if (node.textContent !== text) node.setText(text);
  },
  _setG2LibraryStatus(message) {
    const status = this._g2LibraryUi?.status;
    if (!status) return;
    const text = String(message || "");
    status.setText(text);
    if (text) status.removeClass("obe-hidden");
    else status.addClass("obe-hidden");
  },
  async _refreshV3LibraryImports(generation, continuationIsCurrent = null) {
    const controller = this._g2Controller, service = this._g2Service, plugin = this.plugin;
    const node = this._g2LibraryUi?.imports;
    const workspaceId = plugin?._v3WorkspaceId, runtime = plugin?._v3RuntimeState;
    if (!controller || controller.signal.aborted || this._g2Closed || !node || !plugin
      || typeof workspaceId !== "string" || runtime?.enabled !== true
      || (!service?.queryImports && !service?.queryJsonReplacements)) return;
    // Locale rechecks can share a list generation. Only the latest inspection and
    // its captured runtime/owner may publish either facts or failures.
    const request = {};
    this._g2ImportQuery = request;
    const current = () => {
      const owner = plugin?.app?.plugins?.plugins?.["glosstrail"];
      return this._g2ImportQuery === request && this.plugin === plugin && this._g2Controller === controller
        && this._g2Service === service && !controller.signal.aborted && !this._g2Closed
        && !plugin?._dataDisposed && plugin?._v3WorkspaceId === workspaceId && plugin?._v3RuntimeState === runtime
        && plugin.settings?.v3DataEnabled === true && runtime.enabled === true && (!owner || owner === plugin)
        && generation === this._g2ListGeneration && node === this._g2LibraryUi?.imports
        && (typeof continuationIsCurrent !== "function" || continuationIsCurrent());
    };
    if (!current()) return;
    const inspect = async (method, id, empty) => {
      try { return await (service[method]?.(g2Context(id, controller.signal)) ?? { ok: true, value: empty }); }
      catch (error) { return { ok: false, error: { code: "failed", message: error instanceof Error ? error.message : String(error) } }; }
    };
    const [result, observedJson] = await Promise.all([
      inspect("queryImports", "g2-imports", { imports: [], issues: [] }),
      inspect("queryJsonReplacements", "g2-json-replacements", { replacements: [] }),
    ]);
    if (!current()) return;
    const batch = this._g2FileImportBatch, previous = this._g2JsonReplacementInspection;
    // This exact G3 result means a read-only observer lost its activity fence,
    // not that retained data is corrupt. Only defer it while this owner has a
    // file batch that will run a fresh inspection when its last attempt settles.
    const activityChanged = value => value?.ok === false && value.error.code === "conflict"
      && value.error.message === "Book activity changed during JSON interruption inspection";
    const supersededByBatch = batch?.controller === controller && batch.service === service && activityChanged(observedJson);
    const previousOwned = previous?.controller === controller && previous.service === service && previous.runtime === runtime
      && previous.workspaceId === workspaceId && previous.node === node;
    const lastConclusive = previousOwned && !activityChanged(previous.result) ? previous.result : null;
    const json = supersededByBatch ? lastConclusive : observedJson;
    if (!supersededByBatch) this._g2JsonReplacementInspection = { controller, service, runtime, workspaceId, node, result: json };
    node.empty();
    const { imports, issues } = result.ok ? result.value : { imports: [], issues: [] };
    const replacements = json?.ok ? json.value.replacements : [];
    if (result.ok && (!json || json.ok) && !imports.length && !issues.length && !replacements.length) { node.addClass("obe-hidden"); return; }
    node.removeClass("obe-hidden");
    if (!result.ok) node.createDiv().setText(uiText("Could not inspect interrupted imports: {0}", result.error.code));
    if (json && !json.ok) {
      // Keep genuine inspection failures diagnostic, including conflicts whose
      // reason is not a changing book-activity fence from this batch.
      const detail = json.error.message ? `${json.error.code} — ${json.error.message}` : json.error.code;
      node.createDiv().setText(uiText("Could not inspect retained JSON replacements: {0}", detail));
    }
    if (replacements.length) {
      node.createDiv().setText(uiText("Interrupted JSON replacements: {0}. Retained files need inspection; no version was adopted.", replacements.length));
      for (const entry of replacements.slice(0, 4)) node.createDiv().setText(`${entry.kind}: ${entry.bookId} — ${entry.backupPath}`);
      if (replacements.length > 4) node.createDiv().setText(uiText("More retained JSON replacements are not shown here."));
    }
    if (imports.length) {
      node.createDiv().setText(uiText("Interrupted imports: {0}. Select the original EPUB to inspect and continue.", imports.length));
      node.createEl("button", { text: uiText("Select original EPUB") }).addEventListener("click", () => {
        if (current()) this._g2FileInput?.click();
      });
    }
    if (issues.length) node.createDiv().setText(uiText("Unrecognized import records retained: {0}", issues.length));
  },
  refreshG2LibraryLocale() {
    const ui = this._g2LibraryUi;
    if (!ui) return;
    this._renderV3LibraryStateCopies?.();
    void this._refreshV3LibraryImports?.(this._g2ListGeneration);
    if (this._g2HomeUi) {
      if (ui.dropLabel) ui.dropLabel.textContent = uiText("Drop book files here to add them.");
      this._g2HomeUi.refresh(getIntlLocale());
      if (this._g2LibraryState?.kind === "error" && !this.plugin._v3RuntimeState?.enabled) this._showG2LibraryState("error", this._g2LibraryState.message);
      return;
    }
    ui.title.setText(uiText("Library"));
    ui.maintenanceButton.setAttribute("aria-label", uiText("Backup and restore"));
    ui.maintenanceButton.setAttribute("title", uiText("Backup and restore"));
    ui.maintenanceLabel.setText(uiText("Backup and restore"));
    ui.addButton.setAttribute("aria-label", uiText("Add a book"));
    ui.addLabel.setText(uiText("Add a book"));
    ui.input.setAttribute("placeholder", uiText("Search a book…"));
    if (ui.dropLabel) ui.dropLabel.textContent = uiText("Drop book files here to add them.");
    ui.smallerSize.setAttribute("aria-label", uiText("Smaller covers"));
    ui.largerSize.setAttribute("aria-label", uiText("Larger covers"));
    if (["loading", "error", "empty"].includes(this._g2LibraryState?.kind)) {
      this._showG2LibraryState(this._g2LibraryState.kind, this._g2LibraryState.message);
    } else {
      this._renderG2LibraryBooks();
    }
  },
  async refreshG2Library(continuationIsCurrent = null) {
    const controller = this._g2Controller, service = this._g2Service;
    if (!controller || controller.signal.aborted || this._g2Closed || !service
      || (typeof continuationIsCurrent === "function" && !continuationIsCurrent())) return false;
    const generation = (Number.isSafeInteger(this._g2ListGeneration) ? this._g2ListGeneration : 0) + 1;
    this._g2ListGeneration = generation;
    if (this._g2HomeHost) {
      const host = this._g2HomeHost;
      // A source refresh retires cover reads/cache, not just their generation label.
      // Otherwise a pending old image can block new work and later paint as current.
      this._disposeG2LibraryCovers();
      const refreshed = await host.refresh();
      if (controller.signal.aborted || this._g2Controller !== controller || this._g2Service !== service || this._g2HomeHost !== host
        || this._g2Closed || generation !== this._g2ListGeneration || (typeof continuationIsCurrent === "function" && !continuationIsCurrent())) return false;
      if (refreshed) this._setG2LibraryStatus("");
      void this._refreshV3LibraryStateCopies?.(generation, continuationIsCurrent);
      void this._refreshV3LibraryImports?.(generation, continuationIsCurrent);
      return refreshed;
    }
    this._disposeG2LibraryCovers();
    const result = await service.listBooks(g2Context("g2-list", controller.signal));
    // An older scan must not replace a newer list or claim a completed refresh after ownership changes.
    if (controller.signal.aborted || this._g2Controller !== controller || this._g2Service !== service
      || this._g2Closed || generation !== this._g2ListGeneration
      || (typeof continuationIsCurrent === "function" && !continuationIsCurrent())) return false;
    if (!result.ok) {
      console.error("GlossTrail: G2 list failed", result.error);
      // A failed refresh is not evidence of an empty registered library.
      this._showG2LibraryState("error", uiText("Could not list books: {0}", result.error.message || result.error.code));
      return false;
    }
    this._g2Books = Array.isArray(result.value) ? result.value : [];
    this._setG2LibraryStatus("");
    this._renderG2LibraryBooks();
    void this._refreshV3LibraryStateCopies?.(generation, continuationIsCurrent);
    void this._refreshV3LibraryImports?.(generation, continuationIsCurrent);
    return true;
  },
  _renderG2LibraryBooks() {
    if (this._g2HomeUi) { this._g2HomeUi.update(this._g2HomeSnapshot); return; }
    const ui = this._g2LibraryUi;
    if (!ui) return;
    const registered = this._g2Books || [];
    // The non-Home fallback is a normal bookshelf too. Keep the underlying
    // registry intact for backup workflows; only omit removed rows in display.
    const books = registered.filter(book => !book?.removedFromLibraryAt);
    const shown = searchSortG2LibraryBooks(books, ui.input.value, getIntlLocale());
    const identities = libraryIdentityLabels(registered);
    this._prepareG2LibraryCovers();
    const covers = this._g2CoverState;
    if (covers?.cards) for (const card of covers.cards.values()) {
      if (ui.grid.contains(card.cover)) this._unmountG2LibraryCover(card, covers);
    }
    ui.grid.empty();
    if (!books.length) {
      this._showG2LibraryState("empty", "");
      return;
    }
    ui.count.setText(uiText("Books: {0}", shown.length));
    if (!shown.length) {
      this._g2LibraryState = { kind: "no-results", message: "" };
      ui.grid.createDiv("obe-lib-noresult").setText(uiText("Nothing found"));
      return;
    }
    this._g2LibraryState = { kind: "books", message: "" };
    for (const book of shown) this._renderG2LibraryCard(ui.grid, book, identities.get(book.bookId));
    this._g2CoverState?.updateVisible();
    this._scheduleG2CoverSizing();
  },
  _renderG2LibraryCard(grid, book, identity) {
    if (typeof book?.bookId !== "string" || !book.bookId) return;
    const title = typeof book.metadata?.title === "string" ? book.metadata.title : "";
    const authors = Array.isArray(book.metadata?.authors)
      ? book.metadata.authors.filter((author) => typeof author === "string")
      : [];
    const card = grid.createDiv("obe-lib-card");
    card.setAttribute("data-obe-book-id", book.bookId);
    const cover = card.createDiv("obe-lib-cover");
    const placeholder = cover.createDiv("obe-lib-ph");
    placeholder.createDiv("obe-lib-ph-ext").setText("EPUB");
    placeholder.createDiv("obe-lib-ph-init").setText(title.slice(0, 2).toUpperCase());
    const info = card.createDiv("obe-lib-info");
    info.createDiv("obe-lib-book-title").setText(title);
    info.createDiv("obe-lib-book-meta").setText(authors.join(", "));
    if (identity) {
      const label = uiText("Book ID: {0}", identity);
      info.createDiv("obe-lib-book-identity").setText(label);
      card.setAttribute("aria-label", `${title} — ${authors.join(", ")} — ${label}`);
    }
    card.addEventListener("click", () => {
      if (this._g2Closed || this.plugin._dataDisposed) return;
      this.plugin.openReaderForBook(book.bookId);
    });
    const state = this._g2CoverState;
    if (state) {
      this._registerG2LibraryCover({ bookId: book.bookId, cover, placeholder }, state);
    }
  },
  _g2LibraryCoversCurrent(state) {
    const plugin = this.plugin, owner = plugin.app?.plugins?.plugins?.["glosstrail"];
    return this._g2CoverState === state && this._g2Controller === state.parent && !state.parent.signal.aborted
      && !state.controller.signal.aborted && this._g2ListGeneration === state.generation && !this._g2Closed
      && state.runtime === plugin._v3RuntimeState && state.workspaceId === plugin._v3WorkspaceId
      && state.readerData === this._g2Service && state.vault === this.app.vault
      && !plugin._dataDisposed && plugin.settings.v3DataEnabled === true && (!owner || owner === plugin);
  },
  _disposeG2LibraryCovers() {
    const state = this._g2CoverState;
    this._g2CoverState = null;
    if (!state) return;
    this._dropStaleG2ReaderCover();
    state.controller.abort();
    state.activeController?.abort();
    this._cancelG2HomeCoverBatch(state);
    state.observer?.disconnect();
    state.win.clearTimeout(state.timer);
    state.win.removeEventListener("scroll", state.onScroll, true);
    state.win.removeEventListener("resize", state.updateVisible);
    for (const card of state.cards.values()) this._paintG2LibraryCoverCard(card, null, state);
    state.cards.clear(); state.cardsByBook.clear(); state.homeCards.clear(); state.visibleCards.clear(); state.visible.clear(); state.listVisible.clear(); state.attempted.clear(); state.unavailable.clear(); state.cache.clear();
    state.home.surface = null; state.home.visible.clear(); state.home.published.clear(); state.home.held.clear();
    state.cacheChars = 0;
  },
  _prepareG2LibraryCovers() {
    const runtime = this.plugin._v3RuntimeState, workspaceId = this.plugin._v3WorkspaceId;
    const publications = runtime?.application?.publicationService;
    if (!runtime?.enabled || !workspaceId || runtime.application.readerDataService !== this._g2Service
      || !publications?.readCover || !this._g2Controller || this._g2Closed) return;
    if (this._g2CoverState) return;
    const win = this.contentEl.ownerDocument.defaultView || window;
    const state = { parent: this._g2Controller, controller: new AbortController(), generation: this._g2ListGeneration,
      win, runtime, workspaceId, publications, readerData: this._g2Service, cards: new Map(), cardsByBook: new Map(), homeCards: new Set(), nextCardOrder: 0,
      visibleCards: new Set(), visible: new Set(), listVisible: new Set(), attempted: new Set(),
      vault: this.app.vault, paths: createWorkspacePaths(this._g2Service.workspaceRoot), fileRevisions: new WeakMap(), coverFolderRevision: 0,
      unavailable: new Set(), cache: new Map(), cacheChars: 0, active: null, activeController: null, jobs: new Set(), timer: null, observer: null,
      home: { surface: null, batch: null, visible: new Set(), shown: false, published: new Set(), held: new Set(),
        settling: false, moved: false, bounds: null, top: 0, left: new Map() } };
    this._g2CoverState = state;
    state.updateVisible = () => this._scheduleG2LibraryCoverLoad(state);
    state.onScroll = event => {
      const home = state.home, surface = home.surface, target = event.target, shelf = target?.dataset?.shelf;
      const ownScroll = surface && (target === surface.scroll || shelf && surface.page.contains(target));
      if (ownScroll && (surface.scroll.scrollTop !== home.top || shelf && target.scrollLeft !== (home.left.get(shelf) || 0))) home.moved = true;
      if (ownScroll || !state.observer) state.updateVisible();
    };
    win.addEventListener("scroll", state.onScroll, { capture: true, passive: true });
    win.addEventListener("resize", state.updateVisible, { passive: true });
    if (typeof win.IntersectionObserver === "function") {
      state.observer = new win.IntersectionObserver((entries) => {
        if (!this._g2LibraryCoversCurrent(state)) return;
        for (const entry of entries) {
          const card = state.cards.get(entry.target);
          if (!card || card.home) continue;
          if (entry.isIntersecting) state.visibleCards.add(entry.target);
          else state.visibleCards.delete(entry.target);
        }
        state.updateVisible();
      }, { root: null }); // Shelf and native search Modal have different scroll ancestors in the same window.
    }
  },
  _setG2HomeCoverSurface(surface) {
    const state = this._g2CoverState;
    if (!state || !this._g2LibraryCoversCurrent(state)) return;
    const home = state.home;
    if (home.surface && !surface) this._cancelG2HomeCoverBatch(state);
    home.surface = surface;
    if (surface) {
      // A summary redraw restores these offsets on new nodes. Treat that as
      // layout, not a user scrolling into a new part of the library.
      home.top = surface.scroll.scrollTop;
      home.left = new Map(Array.from(surface.page.querySelectorAll("[data-shelf]"), track => [track.dataset.shelf, track.scrollLeft]));
    }
    state.updateVisible();
  },
  _updateG2LibraryCoverVisibility(state) {
    const previous = new Set(state.visible), { home, win } = state;
    state.visible.clear(); state.listVisible.clear(); home.visible.clear();
    const homeBounds = home.surface?.scroll.getBoundingClientRect();
    const listBounds = !state.observer && this._g2HomeUi?.scrollElement.getBoundingClientRect();
    const viewport = { top: 0, left: 0, bottom: win.innerHeight, right: win.innerWidth };
    const clip = (a, b) => ({ top: Math.max(a.top, b.top), left: Math.max(a.left, b.left), bottom: Math.min(a.bottom, b.bottom), right: Math.min(a.right, b.right) });
    const homeViewport = homeBounds && clip(viewport, homeBounds), tracks = new Map();
    if (homeViewport && homeViewport.right > homeViewport.left && homeViewport.bottom > homeViewport.top) {
      const width = homeViewport.right - homeViewport.left, height = homeViewport.bottom - homeViewport.top;
      if (home.bounds && (width !== home.bounds.width || height !== home.bounds.height)) home.moved = true;
      home.bounds = { width, height };
    }
    // Observer-supported hosts only revisit on-screen list cards and the
    // bounded Home shelves. Keep registration order for the read queue.
    const candidates = state.observer
      ? [...state.homeCards, ...Array.from(state.visibleCards, element => state.cards.get(element))]
        .sort((a, b) => a.order - b.order)
      : state.cards.values();
    for (const card of candidates) {
      const element = card.cover;
      if (!element.isConnected) continue;
      let visible;
      if (card.home) {
        if (!homeViewport || !home.surface.page.contains(element)) continue;
        // Measure the finished Home render. Its IntersectionObserver entries
        // may still refer to old cards while reading metadata replaces them.
        const rect = element.getBoundingClientRect(), track = element.closest("[data-shelf]");
        if (track && !tracks.has(track)) tracks.set(track, clip(homeViewport, track.getBoundingClientRect()));
        const intersection = clip(rect, track ? tracks.get(track) : homeViewport);
        visible = intersection.right > intersection.left && intersection.bottom > intersection.top;
        if (visible) home.visible.add(card.bookId);
      } else if (state.observer) visible = state.visibleCards.has(element);
      else {
        const bounds = element.closest(".obe-home-library-search-results")?.getBoundingClientRect() || listBounds;
        const rect = element.getBoundingClientRect();
        visible = rect.width > 0 && rect.height > 0 && rect.bottom > (bounds?.top || 0)
          && rect.right > (bounds?.left || 0) && rect.top < (bounds?.bottom || win.innerHeight) && rect.left < (bounds?.right || win.innerWidth);
      }
      if (visible) {
        state.visible.add(card.bookId);
        if (!card.home) state.listVisible.add(card.bookId);
      }
    }
    for (const id of previous) if (!state.visible.has(id)) state.attempted.delete(id);
    // Only retire the lazy request after the last visible placement leaves.
    // The first Home batch has its own deadline and cancellation policy.
    if (state.active && !state.visible.has(state.active)) state.activeController?.abort();
  },
  _registerG2LibraryCover(card, state) {
    const { bookId, cover, home } = card;
    card.order = ++state.nextCardOrder;
    state.cards.set(cover, card);
    let matches = state.cardsByBook.get(bookId);
    if (!matches) { matches = new Set(); state.cardsByBook.set(bookId, matches); }
    matches.add(card);
    if (home) state.homeCards.add(card);
    state.observer?.observe(cover);
    const cached = state.cache.get(bookId);
    if (cached) this._paintG2LibraryCoverCard(card, cached.src, state);
  },
  _unmountG2LibraryCover(card, state) {
    const { bookId, cover, home } = card;
    if (state.cards.get(cover) !== card) return;
    if (home) state.homeCards.delete(card);
    state.observer?.unobserve(cover);
    state.cards.delete(cover);
    state.visibleCards.delete(cover);
    const matches = state.cardsByBook.get(bookId);
    matches?.delete(card);
    if (matches?.size === 0) state.cardsByBook.delete(bookId);
  },
  _mountG2HomeLibraryCover(element, bookId) {
    this._prepareG2LibraryCovers();
    const state = this._g2CoverState;
    if (!state) return () => {};
    const placeholder = element.querySelector(".obe-home-library-cover-placeholder");
    const card = { bookId, cover: element, placeholder, home: !!element.closest(".obe-home-library-home-page") };
    this._registerG2LibraryCover(card, state);
    state.updateVisible();
    return () => {
      this._unmountG2LibraryCover(card, state);
      if (this._g2LibraryCoversCurrent(state)) state.updateVisible();
    };
  },
  _paintG2LibraryCover(bookId, src, state) {
    for (const card of state.cardsByBook.get(bookId) || []) this._paintG2LibraryCoverCard(card, src, state);
  },
  _paintG2LibraryCoverCard(card, src, state) {
    if (src) {
      if (card.home && !state.home.published.has(card.bookId)) return;
      card.cover.style.setProperty("background-image", `url("${src}")`, "important");
      card.cover.classList.add("obe-cover-img", "obe-has-cover");
      if (card.placeholder) card.placeholder.hidden = true;
    } else {
      card.cover.style.removeProperty("background-image"); card.cover.style.removeProperty("background-size");
      card.cover.classList.remove("obe-cover-img", "obe-has-cover");
      if (card.placeholder) card.placeholder.hidden = false;
    }
  },
  _scheduleG2LibraryCoverLoad(state) {
    if (!this._g2LibraryCoversCurrent(state) || state.timer !== null) return;
    // Coalesce DOM replacement/observer updates and yield to input before ZIP reads.
    state.timer = state.win.setTimeout(() => {
      state.timer = null;
      if (!this._g2LibraryCoversCurrent(state)) return;
      this._updateG2LibraryCoverVisibility(state);
      this._loadNextG2LibraryCover(state);
    }, 0);
  },
  _cancelG2HomeCoverBatch(state) {
    const batch = state.home.batch;
    if (!batch) return;
    state.home.batch = null;
    batch.controller.abort();
    state.win.clearTimeout(batch.deadline);
    if (batch.frame !== null) state.win.cancelAnimationFrame(batch.frame);
  },
  _showG2HomeCoverBatch(state, batch) {
    const home = state.home;
    if (!this._g2LibraryCoversCurrent(state) || home.batch !== batch || batch.frame !== null) return;
    state.win.clearTimeout(batch.deadline);
    // Include any slots that mounted just before the deadline but have not yet
    // reached the scheduled visibility pass. A late read cannot fill them.
    this._updateG2LibraryCoverVisibility(state);
    if (!home.moved) for (const id of home.visible) batch.ids.add(id);
    const awaitingLayout = home.surface.pending;
    const ready = new Set([...batch.ids].filter(id => state.cache.has(id)));
    batch.controller.abort();
    batch.frame = state.win.requestAnimationFrame(() => {
      if (!this._g2LibraryCoversCurrent(state) || home.batch !== batch) return;
      home.batch = null; home.shown = true; home.settling = awaitingLayout;
      for (const id of batch.ids) {
        if (ready.has(id) && state.cache.has(id)) home.published.add(id);
        else home.held.add(id);
      }
      for (const id of home.published) this._paintG2LibraryCover(id, state.cache.get(id)?.src, state);
      state.updateVisible();
    });
  },
  _loadNextG2LibraryCover(state) {
    const home = state.home;
    if (home.surface && !home.shown && home.visible.size && !home.batch) {
      const batch = { ids: new Set(home.visible), overBudget: new Set(), controller: new AbortController(), deadline: null, frame: null };
      home.batch = batch;
      batch.deadline = state.win.setTimeout(() => this._showG2HomeCoverBatch(state, batch), 300);
    }
    const needsWork = id => !state.cache.has(id) && !state.unavailable.has(id);
    if (home.batch) {
      const batch = home.batch;
      if (batch.frame !== null) return;
      // While initial reading metadata settles, include the new shelves in the
      // same batch, but do not extend the deadline or follow a user's scroll.
      if (!home.moved) for (const id of home.visible) batch.ids.add(id);
      const needsBatchWork = id => needsWork(id) && !batch.overBudget.has(id);
      if (!home.surface.pending && ![...batch.ids].some(needsBatchWork)) {
        this._showG2HomeCoverBatch(state, batch);
        return;
      }
      for (const id of batch.ids) {
        if (state.jobs.size >= 4) break;
        if (needsBatchWork(id) && !state.jobs.has(id)) void this._loadG2LibraryCover(id, state, batch.controller.signal, false);
      }
      return;
    }
    if (home.shown && home.surface) {
      if (home.settling) {
        // If the cutoff beat the initial metadata, keep its late first-screen
        // slots on defaults. A newly resized or scrolled viewport is not that batch.
        if (!home.moved) for (const id of home.visible) if (!home.published.has(id)) home.held.add(id);
        if (home.moved || !home.surface.pending) home.settling = false;
      }
      for (const id of home.visible) {
        const cached = state.cache.get(id);
        if (!cached || home.published.has(id) || home.held.has(id) && !cached.verifiedSample) continue;
        home.published.add(id);
        this._paintG2LibraryCover(id, cached.src, state);
      }
    }
    if (state.active || state.jobs.size >= 4) return;
    const verifiedSample = id => home.held.has(id) && isBundledSampleCover(this._g2HomeHost?.getCoverSource(id));
    const bookId = [...state.visible].find(id => !state.jobs.has(id) && !state.attempted.has(id) && !state.unavailable.has(id)
      && (needsWork(id) || verifiedSample(id) && !state.cache.get(id)?.verifiedSample)
      && (state.listVisible.has(id) || home.shown && home.visible.has(id) && (!home.held.has(id) || verifiedSample(id))));
    if (!bookId) return;
    // Only the known sample can replace a held Home placeholder after the cutoff.
    // Late sample work reuses the bounded lazy lane and verifies the original bytes.
    state.active = bookId; state.attempted.add(bookId);
    state.activeController = new AbortController();
    void this._loadG2LibraryCover(bookId, state, state.activeController.signal, true, verifiedSample(bookId));
  },
  _decodeG2LibraryCover(bookId, src, state, signal) {
    return new Promise(resolve => {
      const image = createEl(this.contentEl.ownerDocument, "img");
      image.className = "obe-lib-cover-probe"; image.hidden = true; image.alt = "";
      let settled = false;
      const settle = value => {
        if (settled) return;
        settled = true;
        image.onload = null; image.onerror = null; image.remove();
        signal.removeEventListener("abort", cancel); resolve(value);
      };
      const cancel = () => { image.removeAttribute("src"); settle(null); };
      if (signal.aborted) { cancel(); return; }
      signal.addEventListener("abort", cancel, { once: true });
      image.onload = () => {
        if (typeof image.decode === "function") void image.decode().then(() => settle(true), () => settle(false));
        else settle(true);
      };
      image.onerror = () => settle(false);
      state.cardsByBook.get(bookId)?.values().next().value?.cover.appendChild(image);
      image.src = src;
    });
  },
  _captureG2CoverFile(state, path) {
    if (typeof path !== "string") return null;
    try {
      const file = state.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile) || file.path !== path || !file.stat) return null;
      const { ctime, mtime, size } = file.stat;
      if (![ctime, mtime, size].every(value => Number.isFinite(value) && value >= 0)) return null;
      if (!state.fileRevisions.has(file)) state.fileRevisions.set(file, 0);
      return { path, file, ctime, mtime, size, revision: state.fileRevisions.get(file) };
    } catch { return null; } // An unavailable SDK observation just disables decorative reuse.
  },
  _g2CoverFileIsCurrent(state, stamp) {
    if (!stamp) return false;
    const now = this._captureG2CoverFile(state, stamp.path);
    return now?.file === stamp.file && now.ctime === stamp.ctime && now.mtime === stamp.mtime
      && now.size === stamp.size && now.revision === stamp.revision;
  },
  _captureG2CoverBookWitness(bookId) {
    const state = this._g2CoverState, unwatch = this._g2UnwatchCandidates;
    if (!unwatch || !state?.cardsByBook.has(bookId) || !this._g2LibraryCoversCurrent(state)) return;
    const { paths, coverFolderRevision } = state, revision = this._candidateRevision;
    const marker = this._captureG2CoverFile(state, paths.V3_MARKER);
    const book = this._captureG2CoverFile(state, paths.v3BookPath(bookId, "books"));
    if (!marker || !book) return;
    // Some hosts deliver an event snapshot, not the File object we observed.
    return () => this._candidateRevision === revision && this._g2UnwatchCandidates === unwatch && this._g2LibraryCoversCurrent(state)
      && state.coverFolderRevision === coverFolderRevision
      && this._g2CoverFileIsCurrent(state, marker) && this._g2CoverFileIsCurrent(state, book);
  },
  _getG2ReaderCover(bookId) {
    const state = this._g2CoverState;
    if (!state || !this._g2LibraryCoversCurrent(state)) return null;
    const cached = state.cache.get(bookId);
    // Stat/object/event checks are presentation hints, never source proof for a Reader.
    return cached?.folderRevision === state.coverFolderRevision
      && cached.versions?.every(stamp => this._g2CoverFileIsCurrent(state, stamp)) ? cached.src : null;
  },
  _dropStaleG2ReaderCover() {
    const owner = this.plugin._v3ReaderLoading;
    if (owner?.showingCover && owner.coverSource?.view === this && v3ReaderLoadingIsCurrent(owner)
      && !this._getG2ReaderCover(owner.bookId)) {
      owner.showingCover = false;
      owner.ui.setCover(null);
    }
  },
  async _loadG2LibraryCover(bookId, state, signal, serial, sampleOnly = false) {
    state.jobs.add(bookId);
    const current = () => this._g2LibraryCoversCurrent(state) && !signal.aborted;
    try {
      const { paths, coverFolderRevision: folderRevision } = state;
      const markerVersion = this._captureG2CoverFile(state, paths.V3_MARKER);
      const bookVersion = this._captureG2CoverFile(state, paths.v3BookPath(bookId, "books"));
      let versions = null;
      const homeHost = this._g2HomeHost;
      const readerData = homeHost?.loadBookForCover ? { loadBook: homeHost.loadBookForCover } : state.readerData;
      const result = await readLibraryBookCover(bookId, readerData, state.publications, g2Context("v3-library-cover", signal), source => {
        const epubVersion = this._captureG2CoverFile(state, paths.v3VaultPath(source.path));
        if (markerVersion && bookVersion && epubVersion?.size === source.byteSize) versions = [markerVersion, bookVersion, epubVersion];
      }, sampleOnly);
      if (!current()) return;
      if (!result.ok || !result.value) { state.unavailable.add(bookId); return; }
      const src = result.value, decoded = await this._decodeG2LibraryCover(bookId, src, state, signal);
      if (!current()) return;
      if (decoded !== true) { state.unavailable.add(bookId); return; }
      if (versions && !versions.every(stamp => this._g2CoverFileIsCurrent(state, stamp))) versions = null;
      state.cacheChars += src.length - (state.cache.get(bookId)?.src.length || 0);
      state.cache.set(bookId, { src, versions, folderRevision, verifiedSample: sampleOnly });
      // Prefer the covers already shown on Home if another route warms the same cache.
      while (state.cache.size > 32 || state.cacheChars > 16 * 1024 * 1024) {
        const keys = [...state.cache.keys()], published = state.home.published;
        const evict = keys.find(id => !published.has(id) && !state.visible.has(id)) || keys.find(id => !published.has(id)) || keys[0];
        state.cacheChars -= state.cache.get(evict).src.length; state.cache.delete(evict);
        const batch = state.home.batch;
        // An image outside the memory budget still finishes its slot without
        // reopening the same EPUB repeatedly while the first screen waits.
        if (batch?.ids.has(evict)) batch.overBudget.add(evict);
        this._paintG2LibraryCover(evict, null, state);
      }
      if (state.cache.has(bookId)) this._paintG2LibraryCover(bookId, src, state);
    } catch {
      if (current()) state.unavailable.add(bookId);
    } finally {
      state.jobs.delete(bookId);
      if (serial) { state.active = null; state.activeController = null; }
      state.updateVisible();
    }
  },
  _cancelG2CoverSizing() {
    const task = this._g2CoverSizing;
    this._g2CoverSizing = null;
    if (!task) return;
    if (task.frame !== null) window.cancelAnimationFrame(task.frame);
    for (const timer of task.timers) window.clearTimeout(timer);
    task.timers.clear();
  },
  _scheduleG2CoverSizing() {
    if (this._g2HomeUi) return;
    this._cancelG2CoverSizing();
    const controller = this._g2Controller, plugin = this.plugin;
    if (!controller || controller.signal.aborted || this._g2Closed) return;
    const task = { frame: null, timers: new Set() };
    this._g2CoverSizing = task;
    const size = () => {
      const owner = plugin.app?.plugins?.plugins?.["glosstrail"];
      if (this._g2CoverSizing !== task || this._g2Controller !== controller || controller.signal.aborted || this._g2Closed
        || this.plugin !== plugin || plugin._dataDisposed || plugin.settings.v3DataEnabled !== true || (owner && owner !== plugin)) return;
      this._sizeCovers();
    };
    // Keep one owned batch; an already queued callback must not touch a newer render or reopened view.
    task.frame = window.requestAnimationFrame(() => { task.frame = null; size(); });
    for (const delay of [120, 350, 650]) {
      const timer = window.setTimeout(() => { task.timers.delete(timer); size(); }, delay);
      task.timers.add(timer);
    }
  },
  async _importG2LibraryFiles(fileList, candidateScope, verifyCandidateSource) {
    const controller = this._g2Controller;
    if (!controller || controller.signal.aborted || this._g2Closed) return;
    const signal = candidateScope?.signal || controller.signal, service = this._g2Service;
    const files = Array.from(fileList || []);
    if (!files.length) {
      this._setG2LibraryStatus(uiText("No files selected"));
      return;
    }
    if (!this._g2Service) {
      this._setG2LibraryStatus(uiText("Could not initialize the reading library."));
      return;
    }
    const scope = candidateScope || this._g2CandidateScope(this.plugin._v3WorkspaceId, signal);
    const authorizeDispatch = () => {
      if (!scope.current()) return false;
      verifyCandidateSource?.();
      return true;
    };
    let batch = null;
    if (!candidateScope) {
      batch = this._g2FileImportBatch;
      if (batch?.controller !== controller || batch.service !== service || batch.host !== scope.host) {
        batch = this._g2FileImportBatch = { controller, service, host: scope.host, pending: 0, failure: "", settlement: "",
          changes: createG2LibraryImportChanges(this, scope.workspaceId, service) };
      }
      batch.pending++;
      scope.changes = batch.changes;
    }
    const observeReceipt = result => {
      if (result?.ok && result.value?.kind === "imported" && isStableId(result.value.bookId)) scope.changes.record(result.value.bookId);
    };
    const reportFailure = message => {
      if (batch) batch.failure = message;
      this._setG2LibraryStatus(message);
    };
    let imported = 0;
    try {
      for (const file of files) {
        if (!scope.current()) return;
        const fileName = String(file?.name || "");
        if (!isSupportedBookFilePath(fileName.trim())) {
          reportFailure(formatG2LibraryImportFailure(fileName));
          continue;
        }
        try {
          // Only the Not imported row has verified the selected Vault file before this call.
          const fromCandidate = Boolean(candidateScope);
          const attempt = await importG2LibraryFile(file, service, g2Context("g2-import", signal), verifyCandidateSource ? authorizeDispatch : scope.current, fromCandidate);
          if (!attempt) return;
          const { bytes } = attempt;
          let { result } = attempt;
          observeReceipt(result);
          if (!scope.current()) return;
          if (result.ok && ["duplicate-source", "interrupted-import"].includes(result.value.kind)) {
            const interrupted = result.value.kind === "interrupted-import";
            const choices = interrupted ? { ok: true, value: result.value.imports.map((item) => ({
              bookId: item.bookId, attemptId: item.attemptId, token: item.token, blocked: item.status === "blocked",
              label: `${item.title} (${item.bookId.slice(0, 8)})${item.issue ? ` — ${item.issue}` : ""}`,
            })) } : await loadG2DuplicateChoices(
              result.value.existingBookIds, service, g2Context("g2-duplicate-choices", signal),
            );
            if (signal.aborted || this._g2Closed) return;
            if (!choices.ok) {
              console.error("GlossTrail: G2 duplicate choices failed", choices.error);
              reportFailure(`Could not inspect existing books: ${choices.error.message || choices.error.code}`);
              continue;
            }
            // A selected file matching exactly one off-shelf history continues that Book. Never
            // open an off-shelf Reader or silently choose between intentional separate copies.
            if (!scope.current()) return;
            if (candidateScope && !interrupted) throw new Error(uiText("The file changed. Refresh the list and try again."));
            const unique = !interrupted && choices.value.length === 1 && choices.value[0].removed;
            const choice = unique ? { kind: "put-back", bookId: choices.value[0].bookId } : await new Promise((resolve) => {
              const modal = new G2DuplicateModal(this.app, choices.value, value => { signal.removeEventListener("abort", close); resolve(value); }, interrupted);
              const close = () => modal.close(); signal.addEventListener("abort", close, { once: true }); modal.open();
            });
            if (!scope.current()) return;
            if (choice.kind === "cancel") continue;
            if (choice.kind === "put-back") {
              const book = await loadCandidateBook(service, choice.bookId, g2Context("candidate-duplicate", signal));
              requireCurrent(scope.current);
              if (!book.libraryMetadata?.removedFromLibraryAt) throw new Error(uiText("The file changed. Refresh the list and try again."));
              await this._continueG2BookImport(scope, book, { workspaceId: scope.workspaceId, bookId: book.bookId,
                expectedSource: { path: book.source.path, byteSize: book.source.byteSize, sha256: book.source.sha256 } }, bytes);
              imported++;
              continue;
            }
            if (choice.kind === "open") { this.plugin.openReaderForBook(choice.bookId); continue; }
            if (signal.aborted) return;
            if (candidateScope) await this._requireG2CandidateImportDirectory(scope);
            // Recheck only the selected candidate's provenance after the native
            // confirmation and directory await, immediately before dispatch.
            if (verifyCandidateSource && !authorizeDispatch()) return;
            const retry = choice.kind === "resume"
              ? await resumeG2LibraryImport(choice, fileName, bytes, service, g2Context("g2-import-resume", signal), fromCandidate)
              : await retryG2LibrarySeparateCopy(choice, fileName, bytes, service, g2Context("g2-import-copy", signal));
            if (!retry) return;
            observeReceipt(retry);
            if (signal.aborted || this._g2Closed) return;
            result = retry;
          }
          if (!scope.current()) return;
          if (!result.ok) {
            if (candidateScope) {
              const issue = libraryImportDirectoryIssue(result.error);
              if (issue) throw new G2LibraryImportDirectoryBlocked(issue);
              throw new Error(formatG2LibraryImportFailure(fileName, result.error));
            }
            console.error("GlossTrail: G2 import failed", result.error);
            reportFailure(formatG2LibraryImportFailure(fileName, result.error));
            void this._refreshV3LibraryImports?.(this._g2ListGeneration);
          } else if (result.value.kind === "imported") {
            imported++;
            if (result.value.settlementPending) {
              const settlement = uiText("Book imported; the import record still needs settlement. Do not import it again as a new book.");
              if (batch) batch.settlement = settlement;
              else this._setG2LibraryStatus(settlement);
            }
          } else {
            this._setG2LibraryStatus("Epub already exists; choose an existing book or a separate copy");
          }
        } catch (error) {
          if (candidateScope) throw error;
          console.error("GlossTrail: G2 import failed", error);
          if (scope.current()) reportFailure(error instanceof Error ? error.message : `Could not import ${fileName}`);
        }
      }
      return imported;
    } finally {
      if (batch && --batch.pending === 0) {
        if (this._g2FileImportBatch === batch) {
          this._g2FileImportBatch = null;
          if (scope.current()) {
            if (batch.changes.changed || batch.failure || batch.settlement)
              this._setG2LibraryStatus([batch.failure, batch.settlement].filter(Boolean).join("\n"));
            void this._refreshV3LibraryImports?.(this._g2ListGeneration);
          }
        }
        await batch.changes.publish();
      }
    }
  }
};
