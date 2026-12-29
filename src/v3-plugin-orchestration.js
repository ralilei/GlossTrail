import { createEl, createFragment } from "./document-elements";
import { isComposingKey } from "./keyboard-composition";
import { setModalTitle } from "./modal-title";
import { sameMarkerBytes, sameStagingEntries, folderIndexGap } from "./data/workspace-index-comparison";
import { beginClipboardWrite } from "./clipboard-write";
import { CapacitorAdapter, FileSystemAdapter, FuzzySuggestModal, Menu, Modal, Notice, Platform, PluginSettingTab, Scope, Setting, TFile, TFolder, getLanguage, requireApiVersion } from "obsidian";
import { ConfirmModal } from "./reader-actions";
import { LEGACY_STATS_EXCHANGE, migrateLegacyReadingStats } from "./data/workspace-artifacts";
import { LIBRARY_VIEW_TYPE } from "./library-view";
import { ObsidianVaultAdapter } from "./data/obsidian-vault-adapter";
import { PluginConfigurationReadError, readPluginConfiguration } from "./plugin-configuration";
import { V3MobileReaderModal } from "./reader-host/v3-hosts";
import { V3_DEFAULT_SETTINGS, autoFocus, isMobileHost, resolveLibraryTheme, resolveReaderTheme } from "./reader-layout";
import { V3WorkspaceStore } from "./data/workspace-store";
import { V3_DIRECTORIES, artifactRootForPath, artifactWorkspaceRoot, createWorkspacePaths, isInternalArtifactRoot, isV3ManagedPath } from "./data/v3-paths";
import { V3_VIEW_TYPE, adoptV3ReaderLoading, applyReaderOverlayTheme, beginV3OrdinaryLeafRoute, captureUiState, captureV3ReaderSource, claimV3ReaderOverlay, closeOwnedV3ReaderHost, disposeV3ReaderLoading, failV3ReaderLoading, failV3ReaderOpening, formatV3ReaderQuote, invokeV3UiAction, openV3LocalReadingStatsSettings, prepareV3ReaderOverlay, publishV3ReaderRoute, releaseV3ReaderOverlay, resolveV3ReaderLayout, restoreUiState, retireV3ReaderRoute, retryV3LocalReadingStats, setV3ReaderStatus, settleV3OrdinaryLeafRoute, subscribeUiLocale, v3BacklinkRequestOwnsHost, v3HostIsCurrent, v3PositionAttemptSettled, v3ReaderIcon, v3ReaderLoadingIsCurrent, winOf } from "./v3-reader-orchestration.js";
import { addBundledSample, adoptExistingBundledSample } from "./initialization-sample";
import { appendSampleDescription, mountSampleUi } from "./initialization-sample-ui";
import { applyLibraryDialogChrome } from "./library-dialog-chrome";
import { captureAssetImportCommitRequest, captureAssetImportContinuationCommitRequest, captureAssetImportContinuationRequest, captureAssetImportRequest, readAssetImportNote } from "./data/asset-import";
import { captureBackupSourceRequest, resolveBackupSource } from "./data/backup-source";
import { captureCompletedRestoreCleanupRequest, captureRestoreActivationRequest, captureRestoreActivationSettlementRequest, captureRestoreNewRequest, finishCompletedRestore, inspectRestoreActivations, restoreBackupSourceNew, stageRestoreNew, verifyStagedRestoreNew } from "./data/backup-restore";
import { captureG2LibraryRefresh, g2Context, openG2ReadingRecordDialog, refreshG2BookRemovalViews } from "./v3-library-orchestration.js";
import { captureV3PluginPreferencePatch, mergeV3PluginPreferencePatch, readV3PluginPreferences } from "./v3-plugin-preferences";
import { chooseBackupFileTarget, getBackupFileTargetCapability } from "./backup-file-target";
import { countInitialVaultImportCandidates, countMaintenanceVaultEpubFiles } from "./not-imported-scan";
import { createDesktopWorkspaceInspection, isWorkspaceDirectorySidecar } from "./data/desktop-workspace-inspection";
import { createDomainError, errorResult, isResult, isSafeRelativePath, isStableId, okResult, operationContextError, sameJsonValue } from "./data/contracts";
import { createLibrarySurfaceHost } from "./library-surface-host";
import { createLocalReadingStatsHost } from "./local-reading-stats-host";
import { createLocalReadingStatsUi } from "./local-reading-stats-ui";
import { createV3CompositionInput } from "./data/v3-composition-input";
import { createV3Runtime } from "./data/v3-runtime";
import { decodeBootstrapIntent, logicalEmptyBootstrapTarget } from "./data/bootstrap-publication";
import { englishCount, getIntlLocale, getUiLocale, resolveUiLocale, setUiLocale, uiSearchAliases, uiText } from "./i18n";
import { getPluginDisplayName } from "./plugin-display-name";
import { indexedWorkspaceEvidenceRoots } from "./initialization-workspace-discovery";
import { inspectBootstrapResponsibilities } from "./data/bootstrap-responsibilities";
import { installWorkspaceExplorerVisibility } from "./workspace-explorer-visibility";
import { isProjectionCoverageV1, isWorkspaceRecoveryCheckpoint, workspaceActivationFailureDetail, workspaceRecoveryCheckpoint, workspaceRecoveryFailureDetail } from "./data/reader-data-contracts";
import { loadCandidateBook, readCandidateRegistry, requireCurrent } from "./not-imported-host";
import { mountBackupRestoreSettings } from "./backup-restore-ui";
import { mountInitializationUi } from "./initialization-ui";
import { mountBackupOverlayViewport, mountLibraryOverlayViewport } from "./library-overlay-viewport";
import { mountLocalReadingStatsSettings } from "./local-reading-stats-settings";
import { mountV3PluginSettingsUi, openV3StatsClearDialog } from "./v3-plugin-settings-ui";
import { DEFAULT_WORKSPACE_ROOT, NEW_LIBRARY_ROOT, normalizeWorkspaceRoot, pathsOverlap } from "./data/workspace-location";
import { readReaderContentsLayout } from "./reader-ui";
import { resolveReadingStatsScope } from "./shared-reading-stats-ui-port";
import { sameWorkspaceBinding, workspaceBindingPayload, workspaceBindingSnapshot, workspaceSetupPayload, workspaceSetupSnapshot } from "./workspace-binding";
import { sharedReadingStatsHost } from "./shared-reading-stats-host";
import { summarizeLocalReadingStats } from "./data/local-reading-stats";
import { validateWorkspaceMarkerV3 } from "./data/v3-models";
import { verifyBackupPackage } from "./data/backup-package";

export function runtimeWorkspaceVault(app, root) {
  return new ObsidianVaultAdapter(app.vault, { desktopApp: Platform.isDesktopApp, view: window }, root,
    { desktopApp: Platform.isDesktopApp, FileSystemAdapter, CapacitorAdapter }, file => app.fileManager.promptForDeletion(file));
}
export function desktopWorkspaceInspection(app, root) {
  const adapter = app.vault.adapter;
  // The stale-directory replacement is reproduced on Linux. Keep the existing
  // SDK path on desktop filesystems whose filename semantics were not verified.
  return Platform.isDesktopApp && Platform.isLinux && typeof FileSystemAdapter === "function" && adapter instanceof FileSystemAdapter
    ? createDesktopWorkspaceInspection(adapter, window, root) : undefined;
}
export async function readDesktopWorkspaceMarker(disk, context) {
  const raw = await disk.read(createWorkspacePaths(disk.workspaceRoot).V3_MARKER, context);
  if (!raw.ok) throw raw.error;
  const valid = validateWorkspaceMarkerV3(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.value)));
  if (!valid.ok) throw createDomainError("failed", { message: uiText("The current workspace could not be verified. Keep the files and use workspace recovery.") });
  return { workspaceId: valid.value.workspaceId, bytes: raw.value };
}
export async function checkDesktopWorkspaceIndex(host, vault, disk, workspaceId, context) {
  const { V3_ROOT: root, V3_MARKER: markerPath } = createWorkspacePaths(disk.workspaceRoot);
  const indexPending = indexGap => createDomainError("conflict", { retryable: true, cause: { kind: "workspace-index-not-current", indexGap },
    message: uiText("Obsidian has not indexed the saved reading library yet. Recheck the original location when its files appear in Obsidian.") });
  const checked = result => { if (!result.ok) throw result.error; return result.value; };
  const observed = await readDesktopWorkspaceMarker(disk, context), marker = observed.bytes;
  if (observed.workspaceId !== workspaceId) throw createDomainError("security-rejected", { message: "V3 workspace identity changed",
    cause: { kind: "workspace-marker-identity-mismatch" } });
  const indexedMarker = await vault.read(markerPath, context);
  if (!indexedMarker.ok && indexedMarker.error.code !== "missing") throw indexedMarker.error;
  if (!indexedMarker.ok || !sameMarkerBytes(marker, indexedMarker.value)) throw indexPending("marker");

  const lookup = path => host.getAbstractFileByPath(path);
  const kindOf = node => node instanceof TFolder ? "folder" : node instanceof TFile ? "file" : undefined;
  const directories = [root, ...V3_DIRECTORIES.map(name => root + "/" + name)];
  for (const directory of directories) {
    const physical = checked(await disk.list(directory, context));
    const parent = lookup(directory);
    if (!(parent instanceof TFolder) || parent.path !== directory) throw indexPending("folder");
    const visible = parent.children.filter(node => !(node instanceof TFile && isWorkspaceDirectorySidecar(node.name)));
    const gap = folderIndexGap(physical, visible, lookup, kindOf);
    if (gap) throw indexPending(gap);
  }
  for (const role of ["listImportStageRoots", "listAssetImportRoots", "listJsonStagingRoots", "listRestoreActivationRoots"]) {
    const physical = checked(await disk[role](context)), indexed = await vault[role](context);
    if (!indexed.ok && indexed.error.code !== "missing") throw indexed.error;
    if (!indexed.ok || !sameStagingEntries(physical, indexed.value)) throw indexPending("staging");
  }
}
function pauseForWorkspaceIndex(signal, delay) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const settle = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", settle);
      resolve();
    };
    const timer = window.setTimeout(settle, delay);
    signal.addEventListener("abort", settle, { once: true });
  });
}
// A saved binding or a recovery locator always wins. Probe only fixed SDK
// entries here. Validation and the ambiguity check still precede association.
function unboundLibraryRoot(vault, forRestore = false) {
  if (vault.getAbstractFileByPath?.(`${DEFAULT_WORKSPACE_ROOT}/workspace`)) return DEFAULT_WORKSPACE_ROOT;
  if (vault.getAbstractFileByPath?.(`${NEW_LIBRARY_ROOT}/workspace`)) return NEW_LIBRARY_ROOT;
  // A new destination is proposed only on an explicit user path. Unbound
  // startup retains the legacy read-only probe for earlier recovery duties.
  return forRestore ? NEW_LIBRARY_ROOT : DEFAULT_WORKSPACE_ROOT;
}
function restoreLibraryRoot(plugin) {
  return plugin._v3WorkspaceBinding?.root || plugin._v3KnownWorkspaceSetup?.locator?.root
    || plugin._v3WorkspaceFailure?.workspaceRoot || unboundLibraryRoot(plugin.app.vault, true);
}
export function v3WorkspacePaths(plugin) {
  const runtime = plugin._v3RuntimeState;
  const capturedRoot = runtime?.enabled ? runtime.application?.vaultAdapter?.workspaceRoot : undefined;
  const binding = plugin._v3WorkspaceBinding;
  if (!capturedRoot && binding?.kind === "invalid") throw new Error(uiText("The workspace association record is invalid. Inspect and explicitly repair it below; the current files are retained."));
  return createWorkspacePaths(capturedRoot || binding?.root || unboundLibraryRoot(plugin.app.vault));
}
export function configurationBlocksData(plugin) {
  return !!(plugin?._v3ConfigurationLoadFailure || plugin?._v3ConfigurationReloadRequired);
}
function captureV3ConfigurationHost(plugin) {
  const vault = plugin.app.vault, adapter = vault?.adapter;
  return () => {
    const owner = plugin.app.plugins?.plugins?.["glosstrail"];
    return !plugin._dataDisposed && (!owner || owner === plugin) && plugin.app.vault === vault && vault?.adapter === adapter;
  };
}
export function initializationUiAvailable(plugin) {
  return plugin?.settings?.v3DataEnabled === true || configurationBlocksData(plugin);
}
export function readablePluginConfiguration(data) {
  if (data === null || data === undefined) return true; // Supported absent/new-install payload.
  if (typeof data !== "object" || Array.isArray(data)) return false;
  const settings = data.settings;
  return settings === undefined || settings !== null && typeof settings === "object" && !Array.isArray(settings)
    && (settings.v3DataEnabled === undefined || typeof settings.v3DataEnabled === "boolean");
}
export function configuredV3DataEnabled(data) {
  if (!readablePluginConfiguration(data)) return undefined;
  return data?.settings?.v3DataEnabled ?? V3_DEFAULT_SETTINGS.v3DataEnabled;
}
export const V3_SETTING_KEYS = [
  "v3DataEnabled", "showTechnicalWorkspace", "theme", "libTheme", "fontSize", "fontFamily",
  "lineHeight", "columns", "textAlign", "vAlign", "einkMode", "readMode", "maxLineCh", "firstLineIndent",
  "navMode", "pageTurnAnimation", "immersive", "mobileTopInset", "libCoverSize", "libCategory",
  "readerAdvOpen", "readerHistOpen", "perDevice", "exportColors", "noteOpenMode",
  "onboarded", "lastSeenVersion", "whatsNewNote", "timerEnabled", "dailyGoalMin",
];
export function obsidianUiLanguage() {
  // getLanguage() is newer than our minimum supported Obsidian version.
  try { return String(getLanguage && getLanguage() || ""); }
  catch { return ""; }
}
export function v3SettingsSnapshot(settings) {
  const snapshot = {};
  for (const key of V3_SETTING_KEYS) if (Object.prototype.hasOwnProperty.call(settings, key)) snapshot[key] = settings[key];
  return snapshot;
}
export function mergeV3Settings(fresh, snapshot, profile) {
  const settings = { ...(fresh?.settings || {}), ...snapshot };
  if (profile) {
    const profiles = fresh?.settings?.deviceProfiles ?? {};
    if (typeof profiles !== "object" || Array.isArray(profiles)) throw new Error("invalid-device-profiles");
    const device = profiles[profile.key] ?? {};
    if (typeof device !== "object" || Array.isArray(device)) throw new Error("invalid-device-profile");
    settings.deviceProfiles = { ...profiles, [profile.key]: { ...device, ...profile.values } };
  }
  return { ...(fresh || {}), settings };
}
export const v3PluginMethods = {
  async _setV3TechnicalWorkspaceVisible(visible) {
    const current = () => !this._dataDisposed && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this);
    if (!current()) return false;
    const before = this.settings.showTechnicalWorkspace === true;
    this.settings.showTechnicalWorkspace = visible === true;
    try {
      await this._saveLocalData({ showTechnicalWorkspace: visible === true });
      if (!current()) return false;
      this._v3WorkspaceExplorerVisibility?.refresh();
      return true;
    } catch {
      if (current() && this.settings.showTechnicalWorkspace === (visible === true)) {
        this.settings.showTechnicalWorkspace = before;
        this._v3WorkspaceExplorerVisibility?.refresh();
        new Notice(uiText("Could not save the technical workspace display setting."));
      }
      return false;
    }
  },
  _installV3WorkspaceExplorerVisibility() {
    const workspace = this.app.workspace, handles = new Map(), closed = new WeakSet(), enabled = this.settings.v3DataEnabled === true;
    const state = { handles, disposed: false, refresh: null, dispose: null };
    this._v3WorkspaceExplorerVisibility = state;
    const current = () => enabled && !state.disposed && !this._dataDisposed && this._v3WorkspaceExplorerVisibility === state
      && this.settings.v3DataEnabled === true
      && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this);
    const apply = handle => {
      const runtime = this._v3RuntimeState;
      const root = runtime?.enabled && runtime.application?.vaultAdapter?.workspaceRoot || this._v3WorkspaceBinding?.root || "ob-ebook";
      handle.setRoot?.(root);
      handle.setHidden(current() && this._v3WorkspaceBinding?.kind !== "invalid" && this.settings.showTechnicalWorkspace !== true);
    };
    const include = doc => {
      if (!current() || !doc?.body || closed.has(doc) || doc.defaultView?.closed) return;
      let handle = handles.get(doc);
      if (!handle) {
        handle = installWorkspaceExplorerVisibility({ doc, defaultHidden: this.settings.showTechnicalWorkspace !== true, isCurrent: current });
        handles.set(doc, handle);
      }
      apply(handle);
    };
    state.refresh = () => {
      if (state.disposed) return;
      include(workspace.containerEl?.ownerDocument || window.document);
      workspace.iterateAllLeaves?.(leaf => include(leaf.containerEl?.ownerDocument || leaf.view?.containerEl?.ownerDocument));
      for (const handle of handles.values()) apply(handle);
    };
    state.dispose = () => {
      if (state.disposed) return;
      state.disposed = true;
      for (const handle of handles.values()) handle.dispose();
      handles.clear();
      if (this._v3WorkspaceExplorerVisibility === state) this._v3WorkspaceExplorerVisibility = null;
    };
    this.registerEvent(workspace.on("window-open", (_window, view) => { if (!state.disposed) include(view?.document); }));
    this.registerEvent(workspace.on("window-close", (_window, view) => {
      const doc = view?.document;
      if (doc) { closed.add(doc); handles.get(doc)?.dispose(); handles.delete(doc); }
    }));
    this.registerEvent(workspace.on("layout-change", state.refresh));
    this.register(state.dispose);
    state.refresh();
  },
  onunload() {
    if (this._dataDisposed) return;
    disposeV3ReaderLoading(this._v3ReaderLoading);
    for (const reader of this._g2Readers || []) {
      if (reader.plugin !== this) continue;
      disposeV3ReaderLoading(reader._v3Loading);
      const systemBars = reader._v3SystemBars;
      reader._v3SystemBars = null;
      systemBars?.dispose();
    }
    this._dataDisposed = true;
    this.closeReaderGuide?.();
    this._v3WorkspaceExplorerVisibility?.dispose();
    this._v3BindingOperation?.controller?.abort();
    this._v3LibraryCreation?.controller?.abort();
    this._v3SampleImport?.controller.abort();
    this._v3BindingHelpModal?.close();
    this._v3InitializationChoiceModal?.close();
    this._v3InitializationModal?.close();
    this._disposeV3MaintenanceJob?.();
    this._v3RestoreActivation?.controller.abort();
    this._v3RestoreCleanup?.controller.abort();
    this._v3InitializationContinuation?.controller.abort();
    this._v3BackupRestoreDialog?.close();
    this._v3MaintenanceChanged();
    this._disposeV3RuntimeBoundary();
    this._v3WorkspaceRecoveryModal?.close();
    try { this._v3WorkspaceRecoveryOperation?.dispose?.(); }
    catch (error) { console.error("GlossTrail: workspace recovery cleanup failed", error); }
    this._v3WorkspaceSettingsState = null;
    // Workspace leaves may survive plugin unload; release only this owner's V3 Library resources.
    for (const leaf of this.app.workspace.getLeavesOfType?.(LIBRARY_VIEW_TYPE) || []) {
      const view = leaf.view;
      if (view?.plugin !== this || !view._g2Controller) continue;
      try { view.onClose(); }
      catch (error) { console.error("GlossTrail: V3 Library cleanup failed", error); }
    }
  },
  refreshLocale() {
    for (const entry of this._localizedCommands || []) {
      if (!entry.command) continue;
      entry.command.name = uiText(entry.nameKey, ...(entry.nameArgs || []));
    }
    const label = uiText("{0} — Library", getPluginDisplayName(this, uiText("Book reader")));
    if (this._libraryRibbonEl) {
      this._libraryRibbonEl.setAttribute("aria-label", label);
      this._libraryRibbonEl.setAttribute("title", label);
    }
  },
  _revealReaderTarget(reader) {
    if (!reader) return;
    if (!this.app.isMobile) {
      const leaf = this.app.workspace.getLeavesOfType(V3_VIEW_TYPE).find((item) => item.view === reader);
      if (leaf) {
        this.app.workspace.revealLeaf?.(leaf);
        if (typeof this.app.workspace.setActiveLeaf === "function") this.app.workspace.setActiveLeaf(leaf, { focus: true });
      }
    }
    const target = reader.contentEl || reader.containerEl;
    const focus = () => {
      if (!target || target.isConnected === false) return;
      if (typeof target.getAttribute === "function" && !target.getAttribute("tabindex")) target.setAttribute("tabindex", "-1");
      try { target.focus({ preventScroll: true }); }
      catch { try { target.focus(); } catch { /* focus is optional for older hosts */ } }
    };
    focus();
    const win = winOf(target);
    if (win && typeof win.requestAnimationFrame === "function") win.requestAnimationFrame(focus);
  },
  _getV3LocalReadingStats() {
    const key = this._v3WorkspaceId;
    if (this._dataDisposed || this.settings?.v3DataEnabled !== true || !this._v3RuntimeState?.enabled
      || !isStableId(key) || key !== this._v3ExpectedWorkspaceId) return null;
    const root = this._v3RuntimeState.application?.vaultAdapter?.workspaceRoot;
    if (this._v3LocalStats?.key === key && this._v3LocalStats.root === root) return this._v3LocalStats.host;
    this._disposeV3LocalReadingStats();
    const view = this.app.workspace.containerEl?.ownerDocument?.defaultView || window;
    const host = createLocalReadingStatsHost({ app: this.app, workspaceKey: key, view, requireApiVersion, startAfter: this._v3LocalStatsRetirement });
    const owner = { key, root, host, shared: null, panels: new Set(), unsubscribe: null, sharedUnsubscribe: null };
    this._v3LocalStats = owner;
    if (root && !pathsOverlap(root.toLowerCase(), LEGACY_STATS_EXCHANGE) && typeof this.app.vault?.on === "function") {
      owner.shared = sharedReadingStatsHost(this.app, host, key, root, view, () => !this._dataDisposed && this._v3LocalStats === owner
        && this._v3WorkspaceId === key && this._v3ExpectedWorkspaceId === key && this._v3RuntimeState?.enabled
        && this._v3RuntimeState.application?.vaultAdapter?.workspaceRoot === root, requireApiVersion);
    }
    owner.unsubscribe = host.subscribe(() => this._publishV3LocalReadingStats(owner));
    owner.sharedUnsubscribe = owner.shared?.ui.subscribe(() => this._publishV3LocalReadingStats(owner)) || null;
    void host.ready.then(() => { if (this._v3LocalStats === owner) this._publishV3LocalReadingStats(owner); });
    return host;
  },
  _publishV3LocalReadingStats(owner = this._v3LocalStats) {
    if (!owner || this._v3LocalStats !== owner || this._dataDisposed) return;
    const state = owner.host.snapshot(), shared = owner.shared?.ui.snapshot();
    const source = resolveReadingStatsScope(state.enabled, shared);
    const readingDate = date => new Date(`${date}T12:00:00`);
    let summary = { status: state.status === "loading" ? "loading" : "error", message: state.error || state.ownershipReason };
    if (source === "pending") {
      summary = { status: shared?.status === "loading" ? "loading" : "error" };
    } else if (source === "shared") {
      if (shared?.status === "loading") summary = { status: "loading" };
      else if (shared?.status === "issue" || shared?.status === "unavailable" || !shared?.data) summary = { status: "error" };
      else {
        const week = summarizeLocalReadingStats(shared.data.days, readingDate(shared.today));
        summary = { status: "ready", value: { enabled: true, scope: "shared", hasRecords: week.hasRecords,
          todaySeconds: week.todaySeconds, weekSeconds: week.weekSeconds, weekDays: week.readingDays, unsaved: shared.unsaved } };
      }
    } else if (state.status === "ready" && state.data && !state.error && !state.ownershipReason) {
      const week = summarizeLocalReadingStats(state.data.days, readingDate(state.today));
      summary = { status: "ready", value: { enabled: state.enabled, scope: "local", hasRecords: week.hasRecords,
        todaySeconds: week.todaySeconds, weekSeconds: week.weekSeconds, weekDays: week.readingDays, unsaved: state.unsaved } };
    }
    for (const leaf of this.app.workspace.getLeavesOfType?.(LIBRARY_VIEW_TYPE) || []) {
      const library = leaf.view;
      if (library?.plugin !== this || library._g2HomeWorkspace !== owner.key || library._g2Closed) continue;
      library.setHomeLibraryStatistics(summary, (root, getReturnFocus, scope) => this._openV3LibraryReadingStats(root, getReturnFocus, scope));
    }
  },
  _openV3LocalReadingStats(root, reader = null, getReturnFocus = null, scope = null) {
    if (!reader) return false;
    const host = this._getV3LocalReadingStats(), owner = this._v3LocalStats;
    if (!host || !owner || !root?.isConnected || !prepareV3ReaderOverlay(reader)) return false;
    const doc = root.ownerDocument, trigger = doc.activeElement;
    const requestedFocus = typeof getReturnFocus === "function" ? getReturnFocus() : trigger;
    const returnFocus = requestedFocus && root.contains(requestedFocus) ? requestedFocus
      : trigger && root.contains(trigger) ? trigger : reader._readerUi?.menuButton || null;
    const token = reader._v3Token, session = reader._v3Session, generation = session?.currentGeneration;
    let view, lease, record, closed = false, overlayClaimed = false;
    const current = () => !closed && !this._dataDisposed && this._v3LocalStats === owner && root.isConnected
      && owner.panels.has(record) && v3HostIsCurrent(reader, token, session, generation);
    const finish = (restoreFocus) => {
      if (closed) return;
      closed = true; owner.panels.delete(record); view.dispose();
      if (reader._v3StatsPanel === record) {
        reader._v3StatsPanel = null;
        if (overlayClaimed) releaseV3ReaderOverlay(reader, "statistics", restoreFocus);
      }
      if (this._v3LocalStats === owner) host.refresh();
    };
    const surfaceHost = scope?.surfaceHost || createLibrarySurfaceHost({ root, mobile: isMobileHost(this.app), iosApp: Platform.isIosApp,
      isCurrent: current, createModal: () => new Modal(this.app), createMenu: () => new Menu(), createScope: parent => new Scope(parent),
      styleModal: shell => applyReaderOverlayTheme(shell, resolveReaderTheme(this.settings)),
      watchRetirement: retire => {
        const workspace = reader.app?.workspace;
        if (!reader.leaf || !workspace?.on) return () => {};
        const ref = workspace.on("active-leaf-change", leaf => { if (leaf !== reader.leaf || reader.leaf.view !== reader) retire(); });
        return () => workspace.offref?.(ref);
      },
    });
    view = createLocalReadingStatsUi({ root, getSnapshot: () => host.snapshot(), subscribe: listener => host.subscribe(listener),
      isCurrent: current, uiText, icon: v3ReaderIcon, locale: getIntlLocale(),
      sharedStats: owner.shared?.ui,
      saveGoal: (minutes, edit) => host.stats.saveGoal(minutes, edit),
      retry: () => retryV3LocalReadingStats(host, current),
      openSettings: () => openV3LocalReadingStatsSettings(this, current),
      nativeContent: { requestClose: () => lease?.dismiss ? lease.dismiss(true) : lease?.close(true),
        setTitle: label => lease?.setTitle?.(label) },
    });
    record = { readerRoot: root, element: view.element, dispose: () => { lease?.close(false); finish(false); },
      dismiss: () => lease?.dismiss ? lease.dismiss(true) : (lease ? (lease.close(true), true) : false) };
    owner.panels.add(record); reader._v3StatsPanel = record;
    if (!claimV3ReaderOverlay(reader, view.element, () => record.dismiss(), "statistics", () => record.dispose(), returnFocus)) {
      record.dispose(); return false;
    }
    overlayClaimed = true;
    host.refresh();
    lease = surfaceHost.openPanel({ kind: "stats", label: uiText("Reading statistics"), content: view.element, isCurrent: current,
      interceptDismiss: () => view.interceptDismiss(),
      onOpen: () => {
        if (current()) host.refresh();
        if (!current() || !view.show()) record.dispose();
      },
      onClose: finish });
    if (!lease || !current()) { record.dispose(); return false; }
    return true;
  },
  _openV3LibraryReadingStats(root, getReturnFocus, scope) {
    if (!root?.isConnected || !scope?.surfaceHost || !scope.isCurrent()) return false;
    const host = this._getV3LocalReadingStats(), owner = this._v3LocalStats;
    if (!host || !owner) return false;
    if ([...owner.panels].some(panel => panel.libraryRoot === root)) return true;
    const doc = root.ownerDocument, trigger = doc.activeElement;
    const focusOwners = owner.libraryFocusOwners ??= new WeakMap(), focusToken = {};
    focusOwners.set(root, focusToken);
    let lease, closed = false;
    const liveOwner = () => !this._dataDisposed && this._v3LocalStats === owner && root.isConnected && scope.isCurrent();
    const current = () => !closed && liveOwner() && owner.panels.has(record);
    const finish = (restoreFocus) => {
      if (closed) return;
      const oldFocus = doc.activeElement;
      closed = true; owner.panels.delete(record); view.dispose();
      // Publish the resumed summary before resolving an entry that may be rerendered.
      if (this._v3LocalStats === owner) host.refresh();
      if (!restoreFocus || !liveOwner() || focusOwners.get(root) !== focusToken
        || doc.activeElement !== doc.body && doc.activeElement !== oldFocus) return;
      const target = typeof getReturnFocus === "function" ? getReturnFocus() : trigger;
      if (target?.isConnected && root.contains(target) && !target.matches(':disabled, [aria-disabled="true"]')
        && !target.closest('[hidden], [inert], [aria-hidden="true"]')) target.focus({ preventScroll: true });
    };
    const view = createLocalReadingStatsUi({ root, getSnapshot: () => host.snapshot(), subscribe: listener => host.subscribe(listener),
      isCurrent: current, uiText, icon: v3ReaderIcon, locale: getIntlLocale(),
      sharedStats: owner.shared?.ui,
      saveGoal: (minutes, edit) => host.stats.saveGoal(minutes, edit),
      retry: () => retryV3LocalReadingStats(host, current),
      openSettings: () => openV3LocalReadingStatsSettings(this, current),
      nativeContent: { requestClose: () => lease?.dismiss ? lease.dismiss(true) : lease?.close(true),
        setTitle: label => lease?.setTitle?.(label) } });
    const record = { libraryRoot: root, element: view.element, dispose: () => { lease?.close(false); finish(false); } };
    // The same set pauses Reader counting, even when the SDK mounts us outside the Library leaf.
    owner.panels.add(record);
    lease = scope.surfaceHost.openPanel({ kind: "stats", label: uiText("Reading statistics"), content: view.element, isCurrent: current,
      interceptDismiss: () => view.interceptDismiss(),
      onOpen: () => {
        if (current()) host.refresh();
        if (!current() || !view.show()) record.dispose();
      },
      onClose: finish });
    if (!lease || !current()) { record.dispose(); return false; }
    return true;
  },
  _closeV3LocalReadingStats(root) {
    const owner = this._v3LocalStats;
    if (!owner) return;
    for (const panel of [...owner.panels]) {
      if (root && !root.contains(panel.libraryRoot || panel.readerRoot || panel.element)) continue;
      panel.dispose();
    }
  },
  _disposeV3LocalReadingStats() {
    const owner = this._v3LocalStats;
    if (!owner) return;
    this._v3LocalStats = null;
    owner.unsubscribe?.(); owner.sharedUnsubscribe?.();
    for (const panel of [...owner.panels]) panel.dispose();
    owner.panels.clear();
    for (const reader of new Set([...(this._g2Readers || []), this._openReaderModal].filter(Boolean))) {
      reader._v3StatsDetach?.(); reader._v3StatsDetach = null;
      if (reader._v3StatsPanel) {
        reader._v3StatsPanel = null; releaseV3ReaderOverlay(reader, "statistics", false);
      }
    }
    // SDK teardown is synchronous; the core itself drains snapshots and releases
    // its actual Web Lock asynchronously, without sending anything to the Vault.
    this._v3LocalStatsRetirement = Promise.all([owner.host.dispose(), owner.shared?.dispose()]).then(([saved]) => {
      if (!saved) console.warn("GlossTrail: local reading statistics could not be fully saved on close");
    }).catch((error) => console.error("GlossTrail: local statistics cleanup failed", error));
  },
  _disposeV3RuntimeBoundary() {
    this._disposeV3LocalReadingStats();
    const dispose = this._v3RuntimeDispose;
    this._v3RuntimeDispose = null;
    try { dispose?.(); }
    catch (error) { console.error("GlossTrail: V3 runtime cleanup failed", error); }
  },
  async _loadV3WorkspaceRecoveryState() {
    await (this._settingsSaveTail || Promise.resolve());
    if (!v3WorkspaceRecoveryIsCurrent(this)) throw new Error("plugin-disposed");
    const known = workspaceRecoveryCheckpoint(this._v3RecoveryVolatileCheckpoint)
      || workspaceRecoveryCheckpoint(this._v3WorkspaceRecoveryState?.checkpoint);
    const ownsHost = this._v3WorkspaceRecoveryOperation?.ownsHost || captureV3ConfigurationHost(this);
    const fresh = await this._readV3OperationConfiguration(() => ownsHost() && v3WorkspaceRecoveryIsCurrent(this));
    return this._observeV3WorkspaceRecoveryState(fresh, known);
  },
  _observeV3WorkspaceRecoveryState(fresh, known = workspaceRecoveryCheckpoint(this._v3RecoveryVolatileCheckpoint)
    || workspaceRecoveryCheckpoint(this._v3WorkspaceRecoveryState?.checkpoint)) {
    let state = v3WorkspaceRecoveryState(fresh);
    if (known && (!state.checkpoint || !v3WorkspaceRecoverySame({ ...known, phase: state.checkpoint.phase }, state.checkpoint))) {
      // Removing a metadata field is not proof that a dispatched recovery was settled.
      if (!this._v3RecoveryVolatileCheckpoint) this._v3RecoveryVolatileCheckpoint = known;
      if (state.invalid || state.checkpoint) state = { checkpoint: known, invalid: true };
    }
    this._v3WorkspaceRecoveryState = state;
    return state;
  },
  _persistV3WorkspaceBinding(workspaceId, { expected = this._v3WorkspaceBinding || workspaceBindingSnapshot(null), authorization = null, verify = null, root = authorization?.targetRoot || expected.root || "ob-ebook",
    beforeDispatch = null, verifyMarker = authorization?.verifyMarker, current = () => !this._dataDisposed && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this) } = {}) {
    const ownsAuthorization = () => authorization && authorization.bindingConfirmed === true && authorization.targetWorkspaceId === workspaceId && (authorization.targetRoot || "ob-ebook") === root
      && [this._v3BindingOperation, this._v3LibraryCreation, this._v3InitializationContinuation, this._v3RestoreActivation].includes(authorization)
      && sameWorkspaceBinding(authorization.expectedBinding, expected);
    if (!isStableId(workspaceId) || !expected.readable
      || !(expected.kind === "unbound" || expected.kind === "bound" && expected.workspaceId === workspaceId && expected.root === root || ownsAuthorization())) {
      return Promise.reject(new Error(uiText("Inspect and confirm the workspace association before changing it.")));
    }
    const ownsHost = captureV3ConfigurationHost(this);
    const admitted = () => ownsHost() && current();
    const next = (this._settingsSaveTail || Promise.resolve()).then(async () => {
      let fresh = await this._readV3OperationConfiguration(admitted);
      const verifyTarget = verify || authorization?.verify;
      if (verifyTarget) {
        if (!admitted()) throw new Error("plugin-disposed");
        await verifyTarget();
        fresh = await this._readV3OperationConfiguration(admitted);
      }
      const observed = workspaceBindingSnapshot(fresh), recovery = v3WorkspaceRecoveryState(fresh);
      const setup = workspaceSetupSnapshot(fresh), knownSetup = this._v3KnownWorkspaceSetup;
      const ownSetup = ownsAuthorization() && authorization.setupLocator && setup.kind === "pending"
        && authorization.expectedSetup?.serialized === setup.serialized && setup.locator.root === root
        && setup.locator.operationId === authorization.setupLocator.operationId;
      if (setup.kind !== "absent" && !ownSetup || knownSetup && (!ownSetup || knownSetup.serialized !== setup.serialized)) {
        throw new Error(uiText("The previous workspace setup has not settled. Inspect the original operation."));
      }
      if (recovery.invalid || recovery.checkpoint || this._v3RecoveryVolatileCheckpoint) throw new Error(uiText("An unfinished workspace recovery requires review before startup."));
      const alreadyApplied = authorization?.bindingSaveDispatched === true && observed.kind === "bound" && observed.workspaceId === workspaceId && observed.root === root;
      if (!sameWorkspaceBinding(expected, observed) && !alreadyApplied) throw new Error(uiText("The workspace association changed. Inspect it again."));
      if (!(expected.kind === "unbound" || expected.kind === "bound" && expected.workspaceId === workspaceId && expected.root === root || ownsAuthorization())) {
        throw new Error(uiText("Inspect and confirm the workspace association before changing it."));
      }
      let saveError;
      if (observed.kind !== "bound" || observed.workspaceId !== workspaceId || observed.root !== root) {
        const updated = workspaceBindingPayload(fresh, expected, workspaceId, root);
        // The settings reread can yield after the full target digest check.
        // Re-pin the selected desktop identity close to dispatch, not as a lock.
        if (verifyMarker) await verifyMarker();
        if (!admitted()) throw new Error("plugin-disposed");
        beforeDispatch?.();
        if (!ownsHost()) throw new Error("plugin-disposed");
        if (authorization) authorization.bindingSaveDispatched = true;
        try { await this.saveData(updated); } catch (error) { saveError = error; }
      }
      // A late save error is observed, never replayed or rolled back by path.
      const readback = await this._readV3OperationConfiguration(ownsHost, { settlement: true });
      const confirmed = workspaceBindingSnapshot(readback), checkpoint = v3WorkspaceRecoveryState(readback);
      const applied = confirmed.kind === "bound" && confirmed.workspaceId === workspaceId && confirmed.root === root;
      const pluginCurrent = ownsHost();
      // UI cancellation cannot undo a dispatched M. Keep the confirmed durable
      // association even when its view intent is obsolete; never reactivate that UI.
      if (applied && pluginCurrent) {
        this._v3WorkspaceBinding = confirmed;
        if (authorization) authorization.associationCommitted = { root, workspaceId };
        try { this._v3WorkspaceExplorerVisibility?.refresh(); }
        catch (error) { console.error("GlossTrail: saved workspace visibility refresh failed", error); }
        if (!current() && !this._v3RuntimeState?.enabled) this._v3ExpectedWorkspaceId = workspaceId;
      }
      const afterSetup = workspaceSetupSnapshot(readback);
      if (pluginCurrent) {
        // Publish the duties already observed by this readback, so a committed-
        // only UI cannot offer the stale pre-save repair. Never forget an older
        // known setup merely because another field arrived or disappeared.
        this._v3WorkspaceSetup = afterSetup;
        if (afterSetup.kind === "pending" && !this._v3KnownWorkspaceSetup) this._v3KnownWorkspaceSetup = afterSetup;
        this._v3WorkspaceRecoveryState = checkpoint;
      }
      if (pluginCurrent) this._requireV3OperationMode(readback);
      if (!applied || checkpoint.invalid || checkpoint.checkpoint || !afterSetup.readable
        || afterSetup.present !== setup.present || afterSetup.serialized !== setup.serialized) {
        throw saveError || new Error(uiText("The workspace association could not be saved. Files were retained."));
      }
      if (!pluginCurrent) throw new Error("plugin-disposed");
      return confirmed;
    });
    this._settingsSaveTail = next.then(() => undefined, () => undefined);
    return next;
  },
  _persistV3WorkspaceSetup(locator, record, verify = null) {
    const cancellingUnstarted = locator === null && record.cancelUnstarted === true;
    const expected = record.expectedSetup, binding = locator === null && !cancellingUnstarted ? this._v3WorkspaceBinding : record.expectedBinding;
    const ownsHost = captureV3ConfigurationHost(this);
    const current = () => ownsHost() && record.current?.() && [this._v3LibraryCreation, this._v3InitializationContinuation].includes(record);
    const next = (this._settingsSaveTail || Promise.resolve()).then(async () => {
      if (!current() || !expected?.readable || !binding?.readable) throw new Error("workspace-setup-stale");
      let fresh = await this._readV3OperationConfiguration(current);
      if (verify) {
        await verify();
        fresh = await this._readV3OperationConfiguration(current);
      }
      if (!current() || !sameWorkspaceBinding(binding, workspaceBindingSnapshot(fresh))) throw new Error("workspace-setup-stale");
      const recovery = v3WorkspaceRecoveryState(fresh), observed = workspaceSetupSnapshot(fresh);
      if (recovery.invalid || recovery.checkpoint || this._v3RecoveryVolatileCheckpoint || observed.kind === "invalid"
        || observed.present !== expected.present || observed.serialized !== expected.serialized) throw new Error("workspace-setup-changed");
      if (locator !== null && observed.kind !== "absent") throw new Error("workspace-setup-already-pending");
      if (locator === null && (observed.kind !== "pending" || !record.setupLocator
        || observed.locator.root !== record.setupLocator.root || observed.locator.operationId !== record.setupLocator.operationId
        || (cancellingUnstarted ? typeof verify !== "function" || record.kind !== "continue"
          : binding.kind !== "bound" || binding.root !== record.targetRoot || binding.workspaceId !== record.targetWorkspaceId))) throw new Error("workspace-setup-not-settled");
      const payload = workspaceSetupPayload(fresh, expected, locator);
      if (!current()) throw new Error("workspace-setup-stale");
      if (locator !== null) {
        record.requireNoExistingLibrary?.();
        this._v3KnownWorkspaceSetup = workspaceSetupSnapshot(payload);
      }
      let saveError;
      try { await this.saveData(payload); } catch (error) { saveError = error; }
      // An already dispatched save is observed independently, never repeated or rolled back.
      const readback = await this._readV3OperationConfiguration(ownsHost, { settlement: true });
      const actual = workspaceSetupSnapshot(readback), afterBinding = workspaceBindingSnapshot(readback);
      const afterRecovery = v3WorkspaceRecoveryState(readback), intended = workspaceSetupSnapshot(payload);
      if (actual.readable && actual.present === intended.present && actual.serialized === intended.serialized
        && sameWorkspaceBinding(binding, afterBinding) && !afterRecovery.invalid && !afterRecovery.checkpoint) {
        this._v3WorkspaceSetup = actual;
        this._v3KnownWorkspaceSetup = actual.kind === "pending" ? actual : null;
        record.expectedSetup = actual;
        this._requireV3OperationMode(readback);
        return actual;
      }
      this._requireV3OperationMode(readback);
      throw saveError || new Error("workspace-setup-readback-failed");
    });
    this._settingsSaveTail = next.then(() => undefined, () => undefined);
    return next;
  },
  _persistV3WorkspaceRecoveryCheckpoint(checkpoint, expected = null, bindingUpdate = null) {
    const frozen = checkpoint === null ? null : workspaceRecoveryCheckpoint(checkpoint);
    if (frozen === undefined) return Promise.reject(new Error("invalid-recovery-checkpoint"));
    const targetRoot = bindingUpdate?.root || this._v3WorkspaceRecoveryOperation?.targetRoot || this._v3WorkspaceBinding?.root || "ob-ebook";
    const expectedBinding = bindingUpdate?.expected || this._v3WorkspaceRecoveryOperation?.expectedBinding
      || this._v3WorkspaceBinding || workspaceBindingSnapshot(null);
    const bindingAuthorized = () => bindingUpdate && frozen === null && bindingUpdate.authorization === this._v3WorkspaceRecoveryOperation
      && bindingUpdate.authorization?.phase === "enable" && bindingUpdate.authorization.verifiedWorkspaceId === bindingUpdate.workspaceId
      && v3WorkspaceRecoverySame(bindingUpdate.authorization.checkpoint, expected);
    if (bindingUpdate && (!isStableId(bindingUpdate.workspaceId) || !bindingAuthorized())) return Promise.reject(new Error("workspace-binding-not-confirmed"));
    const recoveryOperation = this._v3WorkspaceRecoveryOperation, expectedPin = this._v3ExpectedWorkspaceId, runtime = this._v3RuntimeState;
    const ownsHost = recoveryOperation?.ownsHost || captureV3ConfigurationHost(this);
    const current = () => ownsHost() && v3WorkspaceRecoveryIsCurrent(this) && this._v3WorkspaceRecoveryOperation === recoveryOperation
      && !recoveryOperation?.controller?.signal.aborted && this._v3ExpectedWorkspaceId === expectedPin && this._v3RuntimeState === runtime
      && (!bindingUpdate?.current || bindingUpdate.current());
    const next = (this._settingsSaveTail || Promise.resolve()).then(async () => {
      let fresh = await this._readV3OperationConfiguration(current);
      if (bindingUpdate?.verify) {
        await bindingUpdate.verify();
        fresh = await this._readV3OperationConfiguration(current);
      }
      const before = v3WorkspaceRecoveryState(fresh), beforeBinding = workspaceBindingSnapshot(fresh), beforeSetup = workspaceSetupSnapshot(fresh);
      if (beforeSetup.kind !== "absent" || this._v3KnownWorkspaceSetup) throw new Error(uiText("The previous workspace setup has not settled. Inspect the original operation."));
      this._v3WorkspaceRecoveryState = before;
      const bindingAlreadyApplied = bindingUpdate?.authorization.bindingSaveDispatched === true && frozen === null
        && before.checkpoint === null && beforeBinding.kind === "bound" && beforeBinding.workspaceId === bindingUpdate.workspaceId && beforeBinding.root === targetRoot;
      if (!sameWorkspaceBinding(expectedBinding, beforeBinding) && !bindingAlreadyApplied) throw new Error(uiText("The workspace association changed. Inspect it again."));
      if (bindingUpdate && !bindingAuthorized()) throw new Error("workspace-binding-not-confirmed");
      if (before.invalid || (!v3WorkspaceRecoverySame(before.checkpoint, expected)
        && !v3WorkspaceRecoverySame(before.checkpoint, frozen))) {
        throw new Error(uiText("The checkpoint changed; inspect the pending recovery again."));
      }
      let saveError;
      if (!v3WorkspaceRecoverySame(before.checkpoint, frozen)
        || bindingUpdate && (beforeBinding.kind !== "bound" || beforeBinding.workspaceId !== bindingUpdate.workspaceId || beforeBinding.root !== targetRoot)) {
        if (fresh !== null && fresh !== undefined && (typeof fresh !== "object" || Array.isArray(fresh))) {
          throw new Error("invalid-plugin-data");
        }
        const updated = bindingUpdate ? workspaceBindingPayload(fresh, expectedBinding, bindingUpdate.workspaceId, targetRoot) : { ...(fresh || {}) };
        if (frozen === null) delete updated.v3WorkspaceRecovery;
        else updated.v3WorkspaceRecovery = frozen;
        if (bindingUpdate?.verifyMarker) await bindingUpdate.verifyMarker();
        if (!current()) throw new Error("plugin-disposed");
        if (bindingUpdate) bindingUpdate.authorization.bindingSaveDispatched = true;
        try { await this.saveData(updated); } catch (error) { if (!bindingUpdate) throw error; saveError = error; }
        if (!current()) throw new Error("plugin-disposed");
      }
      const readback = await this._readV3OperationConfiguration(ownsHost, { settlement: true });
      if (!current()) throw new Error("plugin-disposed");
      const observed = v3WorkspaceRecoveryState(readback);
      this._v3WorkspaceRecoveryState = observed;
      const observedBinding = workspaceBindingSnapshot(readback), afterSetup = workspaceSetupSnapshot(readback);
      if (bindingUpdate && observedBinding.kind === "bound" && observedBinding.workspaceId === bindingUpdate.workspaceId && observedBinding.root === targetRoot) {
        // An unrelated newly observed responsibility can reject enablement, but
        // cannot erase the independently confirmed M or authorize replaying it.
        this._v3WorkspaceBinding = observedBinding;
        bindingUpdate.authorization.associationCommitted = { root: targetRoot, workspaceId: observedBinding.workspaceId };
      }
      this._v3WorkspaceSetup = afterSetup;
      if (afterSetup.kind === "pending") this._v3KnownWorkspaceSetup = afterSetup;
      if (!afterSetup.readable || afterSetup.present !== beforeSetup.present || afterSetup.serialized !== beforeSetup.serialized
        || observed.invalid || !v3WorkspaceRecoverySame(observed.checkpoint, frozen)
        || !bindingUpdate && !sameWorkspaceBinding(expectedBinding, observedBinding)
        || bindingUpdate && (observedBinding.kind !== "bound" || observedBinding.workspaceId !== bindingUpdate.workspaceId || observedBinding.root !== targetRoot)) {
        this._requireV3OperationMode(readback);
        throw saveError || new Error(uiText("The checkpoint changed; inspect the pending recovery again."));
      }
      this._v3WorkspaceBinding = observedBinding;
      if (frozen === null) this._v3RecoveryVolatileCheckpoint = null;
      this._requireV3OperationMode(readback);
    });
    this._settingsSaveTail = next.then(() => undefined, () => undefined);
    return next;
  },
  async _inspectV3RestoreActivations(context, vault, forCleanup = false) {
    const owner = {}, host = this.app.vault;
    this._v3RestoreInspectionOwner = owner;
    this._v3RestoreCleanupSelection = null;
    vault ??= new ObsidianVaultAdapter(host, forCleanup ? { desktopApp: Platform.isDesktopApp, view: window } : undefined, v3WorkspacePaths(this).V3_ROOT);
    const result = await inspectRestoreActivations(vault, context, forCleanup);
    if (this._v3RestoreInspectionOwner === owner && !this._dataDisposed && !context.signal.aborted) {
      this._v3RestoreActivationInspection = result.ok ? result.value : { blocked: true, records: [] };
      if (result.ok && forCleanup) this._v3RestoreCleanupSelection = { host, vault, inspection: result.value };
    }
    return result;
  },
  async _finishV3CompletedRestoreFromSettings(request, context) {
    const captured = captureCompletedRestoreCleanupRequest(request);
    if (!captured || this._dataDisposed || this._v3RestoreCleanup || this._v3RestoreActivation
      || this._v3WorkspaceRecoveryOperation || this._v3LibraryCreation || this._v3InitializationContinuation) {
      return errorResult(context?.operationId, createDomainError("conflict", { message: "Restore process cleanup is unavailable or another operation is active" }));
    }
    const record = { controller: new AbortController() };
    const abort = () => record.controller.abort();
    context.signal.addEventListener("abort", abort, { once: true });
    if (context.signal.aborted) abort();
    this._v3RestoreCleanup = record;
    const operation = { ...context, signal: record.controller.signal };
    const current = () => !this._dataDisposed && this._v3RestoreCleanup === record
      && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this);
    try {
      await this._v3Startup;
      if (!current() || operation.signal.aborted) return errorResult(operation.operationId, createDomainError("cancelled"));
      // A serialized root/digest is not a fresh selection. Use the same SDK adapter and
      // workspace shown to the user; never construct a deletion scope from the request's path.
      const selection = this._v3RestoreCleanupSelection;
      if (!selection || selection.host !== this.app.vault || selection.inspection !== this._v3RestoreActivationInspection
        || selection.vault.workspaceRoot !== v3WorkspacePaths(this).V3_ROOT) {
        return errorResult(operation.operationId, createDomainError("stale", { message: "Inspect the completed restore again before cleanup" }));
      }
      this._v3RestoreCleanupSelection = null;
      const vault = selection.vault;
      const result = await finishCompletedRestore({ vault }, captured, operation);
      if (current() && !operation.signal.aborted) await this._inspectV3RestoreActivations(operation, vault, true);
      return result;
    } finally {
      context.signal.removeEventListener("abort", abort);
      if (this._v3RestoreCleanup === record) this._v3RestoreCleanup = null;
    }
  },
  async _validateV3WorkspaceRecoveryRestoreHistory(mode, context, vault) {
    const inspection = await this._inspectV3RestoreActivations(context, vault);
    if (!inspection.ok) throw inspection.error;
    if (inspection.value.blocked) throw createDomainError("conflict", {
      message: uiText("An unfinished restore activation requires explicit settlement. Files were left unchanged.") });
    // Completed restore records do not add another identity policy to ordinary V3 recovery.
  },
  _initializeV3RuntimeBoundary({ validationOnly = false, recoveryCompletion = null, createEmpty = false, bindingAuthorization = null, firstReadRetry = null, waitForIndex = false } = {}) {
    if (this._dataDisposed || configurationBlocksData(this) || this._v3RestoreReloadRequired || this._v3RestoreActivation?.phase === "activating"
      || this._v3InitializationContinuation && this._v3InitializationContinuation.phase !== "enabling") return Promise.resolve(false);
    if (this._v3InitializationAttempt) return this._v3InitializationAttempt.promise;
    const enabled = this.settings.v3DataEnabled === true;
    if (validationOnly && !enabled) return Promise.resolve(false);
    if (enabled && this._v3RuntimeState?.enabled) return Promise.resolve(true);
    const binding = this._v3WorkspaceBinding || workspaceBindingSnapshot(null);
    const targetRoot = bindingAuthorization?.targetRoot || (recoveryCompletion ? artifactWorkspaceRoot(recoveryCompletion.stageRoot) : null)
      || binding.root || (enabled && binding.kind === "unbound" ? unboundLibraryRoot(this.app.vault) : DEFAULT_WORKSPACE_ROOT);
    const authorized = () => bindingAuthorization && bindingAuthorization.bindingConfirmed === true
      && [this._v3BindingOperation, this._v3LibraryCreation, this._v3InitializationContinuation, this._v3RestoreActivation].includes(bindingAuthorization)
      && sameWorkspaceBinding(bindingAuthorization.expectedBinding, binding);
    const recoveryAuthorized = recoveryCompletion && this._v3WorkspaceRecoveryOperation?.phase === "enable"
      && this._v3WorkspaceRecoveryOperation.verifiedWorkspaceId === recoveryCompletion.targetWorkspaceId;
    const attempt = { controller: new AbortController(), promise: null, expectedPin: this._v3ExpectedWorkspaceId,
      runtime: this._v3RuntimeState };
    this._v3InitializationAttempt = attempt;
    const expectedWorkspaceId = authorized() && createEmpty ? undefined : authorized() && bindingAuthorization.targetWorkspaceId
      || this._v3ExpectedWorkspaceId || this._v3WorkspaceId || binding.workspaceId || undefined;
    const autoBindDefault = binding.kind === "unbound" && [DEFAULT_WORKSPACE_ROOT, NEW_LIBRARY_ROOT].includes(targetRoot) && !expectedWorkspaceId
      && !bindingAuthorization && !recoveryCompletion && !createEmpty;
    const choiceRequired = new Error("workspace-choice-required");
    let defaultOriginals = [];
    const requireUnambiguousDefault = () => {
      let hasOtherEvidence;
      try { hasOtherEvidence = indexedWorkspaceEvidenceRoots(this.app.vault).some(root => root !== targetRoot); }
      catch { throw choiceRequired; }
      if (this.app.workspace.layoutReady === false || hasOtherEvidence) throw choiceRequired;
      try {
        for (const { path, byteSize } of defaultOriginals) {
          const file = this.app.vault.getAbstractFileByPath(path);
          if (!(file instanceof TFile) || file.path !== path || file.stat?.size !== byteSize) throw choiceRequired;
        }
      } catch { throw choiceRequired; }
    };
    const startingVault = this.app.vault, startingAdapter = startingVault?.adapter;
    const current = () => {
      const owner = this.app.plugins?.plugins?.["glosstrail"];
      return this._v3InitializationAttempt === attempt && this.app.vault === startingVault && startingVault?.adapter === startingAdapter && !attempt.controller.signal.aborted
        && (!firstReadRetry || firstReadRetry.current())
        && (!bindingAuthorization?.current || bindingAuthorization.current())
        && this._v3ExpectedWorkspaceId === attempt.expectedPin && this._v3RuntimeState === attempt.runtime
        && !this._dataDisposed && this.settings.v3DataEnabled === enabled && (!owner || owner === this);
    };
    let application, stopExternalFiles, disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      attempt.controller.abort();
      try { stopExternalFiles?.(); }
      catch (error) { console.error("GlossTrail: V3 external watch cleanup failed", error); }
      try { application?.readerDataService.dispose?.(); }
      catch (error) { console.error("GlossTrail: V3 application cleanup failed", error); }
      finally { if (this._v3RuntimeDispose === dispose) this._v3RuntimeDispose = null; }
    };
    const unavailable = (error, phase) => {
      if (current()) {
        const activation = workspaceActivationFailureDetail(error);
        if (activation && !this._v3ExpectedWorkspaceId && !expectedWorkspaceId) this._v3ExpectedWorkspaceId = activation.expectedWorkspaceId;
        this._v3WorkspaceId = null;
        this._v3RuntimeState = { enabled: false, reason: "not-wired" };
        const workspaceIdentityConflict = binding.kind === "bound" && binding.root === targetRoot
          && (error?.workspaceIdentityConflict === true || error?.code === "security-rejected"
            && error?.message === "V3 workspace identity changed" && error?.cause?.kind === "workspace-marker-identity-mismatch");
        this._v3WorkspaceFailure = { error, phase, expectedWorkspaceId: this._v3ExpectedWorkspaceId || expectedWorkspaceId,
          workspaceIdentityConflict, workspaceRoot: targetRoot, diagnostics: snapshotV3WorkspaceFailure(error, phase, targetRoot) };
        console.error("GlossTrail: G3 workspace initialization failed", error);
        new Notice(uiText("Workspace unavailable: {0}", error.message || error.code));
      }
      dispose();
      return false;
    };
    const operation = async () => {
      try {
        if (!current()) return false;
        if (enabled && (binding.kind === "invalid" && !authorized() && !recoveryAuthorized || createEmpty && !authorized())) {
          return unavailable({ code: "conflict", retryable: false, userAction: "repair",
            message: uiText("Inspect and confirm the workspace association before changing it.") }, "identity");
        }
        const setup = this._v3KnownWorkspaceSetup || this._v3WorkspaceSetup;
        const setupAuthorized = authorized() && bindingAuthorization.setupLocator && setup?.kind === "pending"
          && setup.locator.root === targetRoot && setup.locator.operationId === bindingAuthorization.setupLocator.operationId;
        if (enabled && setup && setup.kind !== "absent" && !setupAuthorized) return unavailable({ code: "partial", retryable: false, userAction: "repair",
          message: uiText("The previous workspace setup has not settled. Inspect the original operation.") }, "setup");
        const pendingRecovery = this._v3WorkspaceRecoveryState?.checkpoint || this._v3RecoveryVolatileCheckpoint;
        const completionMatches = !!pendingRecovery && isWorkspaceRecoveryCheckpoint(recoveryCompletion)
          && v3WorkspaceRecoverySame(pendingRecovery, recoveryCompletion);
        if (enabled && (this._v3WorkspaceRecoveryState?.invalid || (pendingRecovery && !completionMatches)
          || (recoveryCompletion !== null && !completionMatches))) {
          return unavailable({ code: "partial", retryable: false, userAction: "repair", message: uiText(this._v3WorkspaceRecoveryState?.invalid
            ? "Workspace recovery checkpoint is invalid; files were left unchanged."
            : "An unfinished workspace recovery requires review before startup.") }, "checkpoint");
        }
        if (enabled) {
          try { this._checkV3CandidateLocation(targetRoot, binding.root); }
          catch (cause) {
            // A syntactically valid persisted root is not a host location
            // capability. Reapply the same policy before constructing writers.
            return unavailable({ code: "security-rejected", retryable: false, userAction: "repair",
              message: "配置中的阅读库位置不符合当前 Vault 的位置政策；原关联和文件保持不变。", cause }, "location");
          }
        }
        let composition;
        if (enabled) composition = createV3CompositionInput(runtimeWorkspaceVault(this.app, targetRoot), {
          kind: isMobileHost(this.app) ? "mobile" : "desktop", subscribeLifecycle: () => () => undefined,
        }, { operationId: bindingAuthorization?.setupLocator?.operationId });
        const result = createV3Runtime("plugin-startup", { v3DataEnabled: enabled }, composition);
        if (!result.ok) return unavailable(result.error, "composition");
        if (!result.value.enabled) {
          if (current()) { this._v3RuntimeState = result.value; this._v3WorkspaceFailure = null; }
          return false;
        }
        application = result.value.application;
        // Each attempt owns its cleanup, including cancellation before the first Vault await.
        this._v3RuntimeDispose = dispose;
        const context = { ...g2Context(validationOnly ? "g4-workspace-revalidate" : "g2-startup"), signal: attempt.controller.signal };
        const disk = binding.kind === "bound" && binding.root === targetRoot && !createEmpty && !recoveryCompletion
          ? desktopWorkspaceInspection(this.app, targetRoot) : undefined;
        const checkIndex = async () => {
          const history = await this._inspectV3RestoreActivations(context, disk);
          if (!history.ok || history.value.blocked) return { phase: "checkpoint", error: history.ok
            ? createDomainError("partial", { userAction: "repair", message: uiText("An unfinished restore activation requires explicit settlement. Files were left unchanged.") })
            : history.error };
          // This is the same read-only layout/identity/legacy-duty check as the
          // SDK startup, not another backup inventory or assumption of emptiness.
          const physical = await new V3WorkspaceStore(disk).validateExistingWorkspace(context, expectedWorkspaceId, "read-only");
          if (!physical.ok) return { phase: "workspace", error: physical.error };
          try { await checkDesktopWorkspaceIndex(startingVault, composition.vaultAdapter, disk, physical.value.workspaceId, context); }
          catch (cause) { return { phase: "workspace", error: cause?.code ? cause : createDomainError("failed", { cause,
            message: uiText("The current workspace could not be verified. Keep the files and use workspace recovery.") }) }; }
          return null;
        };
        let indexWaited = false;
        const verifyStartupAuthority = async (expectedBinding = binding) => {
          let fresh;
          try { fresh = await this._readV3OperationConfiguration(current); }
          catch { dispose(); return false; }
          if (!current()) { dispose(); return false; }
          const setup = workspaceSetupSnapshot(fresh);
          this._v3WorkspaceSetup = setup;
          if (setup.kind === "pending" && !this._v3KnownWorkspaceSetup) this._v3KnownWorkspaceSetup = setup;
          const recovery = this._observeV3WorkspaceRecoveryState(fresh);
          if (setup.kind !== "absent" || this._v3KnownWorkspaceSetup) {
            return unavailable(createDomainError("partial", { userAction: "repair",
              message: uiText("The previous workspace setup has not settled. Inspect the original operation.") }), "setup");
          }
          if (recovery.invalid || recovery.checkpoint || this._v3RecoveryVolatileCheckpoint
            || this._v3RestoreActivation && this._v3RestoreActivation !== bindingAuthorization) {
            return unavailable(createDomainError("partial", { userAction: "repair",
              message: uiText("An unfinished workspace recovery requires review before startup.") }), "checkpoint");
          }
          if (configurationBlocksData(this) || this._v3RestoreReloadRequired || !sameWorkspaceBinding(expectedBinding, workspaceBindingSnapshot(fresh))
            || !sameWorkspaceBinding(expectedBinding, this._v3WorkspaceBinding)) {
            return unavailable(createDomainError("conflict", { message: uiText("The workspace association changed. Inspect it again.") }), "identity");
          }
          return true;
        };
        // Wait only for a transient disagreement between the proven disk layout
        // and the SDK index. The user's association confirmation is already settled.
        if (disk) {
          let issue = await checkIndex();
          for (const delay of waitForIndex ? [250, 750, 2000] : []) {
            if (!current() || issue?.phase !== "workspace" || issue.error.cause?.kind !== "workspace-index-not-current") break;
            await pauseForWorkspaceIndex(context.signal, delay);
            if (!await verifyStartupAuthority()) return false;
            indexWaited = true;
            issue = await checkIndex();
          }
          if (!current()) { dispose(); return false; }
          if (issue) return unavailable(issue.error, issue.phase);
        }
        const activations = await this._inspectV3RestoreActivations(context, composition.vaultAdapter);
        if (!current()) { dispose(); return false; }
        if (!activations.ok) return unavailable(activations.error, "checkpoint");
        if (activations.value.blocked) return unavailable({ code: "partial", retryable: false, userAction: "repair",
          message: uiText("An unfinished restore activation requires explicit settlement. Files were left unchanged.") }, "checkpoint");
        if (!validationOnly && !createEmpty) {
          const vault = composition.vaultAdapter;
          const exists = await vault.exists(targetRoot, context);
          if (!current()) { dispose(); return false; }
          if (!exists.ok) return unavailable(exists.error, "workspace");
          const entries = exists.value ? await vault.list(targetRoot, context) : null;
          if (!current()) { dispose(); return false; }
          if (entries && !entries.ok) return unavailable(entries.error, "workspace");
          if (!exists.value || entries?.value.length === 0) {
            // Startup must not occupy the restore-new destination before the user chooses creation or recovery.
            if (expectedWorkspaceId) return unavailable({ code: "missing", retryable: false, userAction: "repair", message: "The existing workspace is missing; no empty replacement was created" }, "workspace");
            this._v3RuntimeState = { enabled: false, reason: "workspace-uninitialized" };
            this._v3WorkspaceFailure = null;
            dispose();
            return false;
          }
        }
        if (createEmpty && bindingAuthorization?.requireNoExistingLibrary) {
          // The locator's save/readback can suspend after dispatch. If another
          // workspace arrived, retain the still-unstarted duty; do not write R.
          try { bindingAuthorization.requireNoExistingLibrary(); }
          catch (cause) { return unavailable({ code: "partial", retryable: false, userAction: "repair",
            message: uiText("The previous workspace setup has not settled. Inspect the original operation."), cause }, "setup"); }
        }
        if (indexWaited && !await verifyStartupAuthority()) return false;
        if (!current()) { dispose(); return false; }
        if (createEmpty) await this._readV3OperationConfiguration(current);
        const initialized = createEmpty
          ? await application.readerDataService.initializeEmptyWorkspace(context)
          : await application.readerDataService.validateExistingWorkspace(context, expectedWorkspaceId);
        if (!current()) { dispose(); return false; }
        if (!initialized.ok) {
          if (autoBindDefault && initialized.error.code === "missing" && !workspaceActivationFailureDetail(initialized.error)) {
            const roots = indexedWorkspaceEvidenceRoots(this.app.vault);
            if (roots.includes(targetRoot) && roots.some(root => root !== targetRoot)) {
              const duties = await inspectBootstrapResponsibilities(composition.vaultAdapter, context);
              if (!current()) { dispose(); return false; }
              if (!duties.ok) return unavailable(duties.error, "workspace");
              throw choiceRequired;
            }
          }
          if (!validationOnly && !createEmpty && !expectedWorkspaceId && initialized.error.code === "missing") {
            // A selected full stage can be the only content below R. Probe role names first so
            // a damaged nonempty library never pays a full source-byte scan merely to reject emptiness.
            const vault = composition.vaultAdapter;
            let emptyRoles = true;
            for (const relative of ["library", "notes", "workspace/books", "workspace/states"]) {
              const path = `${targetRoot}/${relative}`, present = await vault.exists(path, context);
              if (!current()) { dispose(); return false; }
              if (!present.ok) return unavailable(present.error, "workspace");
              if (!present.value) continue;
              const members = await vault.list(path, context);
              if (!current()) { dispose(); return false; }
              if (!members.ok) return unavailable(members.error, "workspace");
              if (members.value.length) { emptyRoles = false; break; }
            }
            if (emptyRoles) {
              const empty = await logicalEmptyBootstrapTarget(vault, context);
              if (!current()) { dispose(); return false; }
              if (empty.ok) {
                const duties = await inspectBootstrapResponsibilities(vault, context);
                if (!current()) { dispose(); return false; }
                if (!duties.ok) return unavailable(duties.error, "workspace");
                this._v3RuntimeState = { enabled: false, reason: "workspace-uninitialized" };
                this._v3WorkspaceFailure = null;
                dispose(); return false;
              }
            }
          }
          return unavailable(initialized.error, "workspace");
        }
        const workspaceId = initialized.value?.workspaceId;
        if (typeof workspaceId !== "string" || (expectedWorkspaceId && workspaceId !== expectedWorkspaceId)) {
          const workspaceIdentityConflict = binding.kind === "bound" && binding.root === targetRoot
            && isStableId(expectedWorkspaceId) && expectedWorkspaceId === binding.workspaceId
            && isStableId(workspaceId) && workspaceId !== expectedWorkspaceId;
          return unavailable({ code: "conflict", retryable: false, workspaceIdentityConflict,
            message: "Workspace identity changed; existing files were left unchanged" }, "identity");
        }
        const markerChanged = () => createDomainError("conflict", { workspaceIdentityConflict: binding.kind === "bound",
          message: "Workspace identity changed; existing files were left unchanged" });
        const startupMarker = await readDesktopWorkspaceMarker(composition.vaultAdapter, context);
        if (!current()) { dispose(); return false; }
        if (startupMarker.workspaceId !== workspaceId) return unavailable(markerChanged(), "identity");
        const verifyStartupMarker = async () => {
          const after = await readDesktopWorkspaceMarker(composition.vaultAdapter, context);
          if (!current() || after.workspaceId !== workspaceId || after.bytes.length !== startupMarker.bytes.length
            || !startupMarker.bytes.every((byte, i) => byte === after.bytes[i])) throw markerChanged();
        };
        if (authorized()) {
          if (bindingAuthorization.targetWorkspaceId && bindingAuthorization.targetWorkspaceId !== workspaceId) {
            return unavailable({ code: "conflict", retryable: false, message: "Workspace identity changed; existing files were left unchanged" }, "identity");
          }
          bindingAuthorization.targetWorkspaceId = workspaceId;
        }
        const verifyLateBinding = async () => {
          // A binding observed by first-read retry is not an activation receipt.
          // Require a complete observation of that exact identity, without
          // relaxing ordinary repair for a binding which was already loaded.
          const inventory = await application.readerDataService.inspectBackup({ profile: "full" }, context);
          if (!current() || !inventory.ok || inventory.value.workspaceId !== workspaceId || !inventory.value.canPackage) throw new Error("late-workspace-not-ready");
        };
        if (firstReadRetry && binding.kind === "bound") {
          // A different, even complete tree is not the library this UI was
          // verifying. Preserve the observed binding for the ordinary repair UI.
          if (firstReadRetry.previouslyVerified.length && !firstReadRetry.previouslyVerified.some(candidate =>
            candidate.root === targetRoot && candidate.workspaceId === workspaceId)) {
            return unavailable({ code: "conflict", retryable: true, userAction: "repair",
              message: uiText("The workspace association changed. Inspect it again.") }, "identity");
          }
          try { await verifyLateBinding(); }
          catch (cause) { return unavailable({ code: "partial", retryable: true, userAction: "repair",
            message: uiText("The current workspace could not be verified. Keep the files and use workspace recovery."), cause }, "workspace"); }
        }
        const checkDefaultOriginals = async () => {
          requireUnambiguousDefault();
          let registry;
          try { registry = await readCandidateRegistry(this.app.vault, application.readerDataService, workspaceId, context, current); }
          catch { throw choiceRequired; }
          if (registry.issues.length) throw choiceRequired;
          defaultOriginals = registry.books.map(({ source }) => ({ path: `${targetRoot}/${source.path}`, byteSize: source.byteSize }));
          requireUnambiguousDefault();
        };
        // Sole default admission stays automatic only when its registered
        // originals are observable. Explicit association can admit records-only.
        if (autoBindDefault) await checkDefaultOriginals();
        if (indexWaited && !await verifyStartupAuthority()) return false;
        if (!current()) { dispose(); return false; }
        const watching = application.readerDataService.startExternalFileEvents?.(g2Context("g4-external-files-start"));
        if (!current()) { if (watching?.ok) watching.value?.(); dispose(); return false; }
        if (!watching?.ok || typeof watching.value !== "function") {
          return unavailable(watching?.error || { code: "unsupported", retryable: false, message: "External file watching is unavailable" }, "watch");
        }
        stopExternalFiles = watching.value;
        // Metadata may wait behind another save. Reobserve the target inside that queue,
        // not only before waiting; this narrows the race without claiming a cross-device CAS.
        const verify = async () => {
          const checked = await application.readerDataService.validateExistingWorkspace(context, workspaceId);
          if (!current() || !checked?.ok || checked.value.workspaceId !== workspaceId) throw new Error("workspace-target-changed");
          if (autoBindDefault) await checkDefaultOriginals();
        };
        const retainConfirmedIdentity = () => {
          if (!current() || this._v3WorkspaceBinding?.kind !== "bound" || this._v3WorkspaceBinding.root !== targetRoot
            || this._v3WorkspaceBinding.workspaceId !== workspaceId) return;
          // M has committed even if subsequent locator settlement/startup fails.
          // Advance identity fences together without publishing an enabled graph.
          if (bindingAuthorization) bindingAuthorization.expectedPin = workspaceId;
          attempt.expectedPin = workspaceId;
          this._v3ExpectedWorkspaceId = workspaceId;
        };
        try {
          if (recoveryCompletion) {
            await this._persistV3WorkspaceRecoveryCheckpoint(null, recoveryCompletion, { workspaceId, root: targetRoot,
              expected: this._v3WorkspaceRecoveryOperation?.expectedBinding || binding, authorization: this._v3WorkspaceRecoveryOperation, current, verify, verifyMarker: verifyStartupMarker });
          } else {
            await this._persistV3WorkspaceBinding(workspaceId, { expected: binding, root: targetRoot, authorization: authorized() ? bindingAuthorization : null,
              current, verify, verifyMarker: verifyStartupMarker, beforeDispatch: autoBindDefault ? requireUnambiguousDefault : null });
          }
        } catch (cause) {
          if (cause === choiceRequired) throw cause;
          retainConfirmedIdentity();
          return unavailable({ code: "partial", retryable: true, userAction: "repair",
            message: uiText(recoveryCompletion ? "Recovery checkpoint could not be settled; validated files were retained."
              : this._v3WorkspaceBinding?.kind === "bound" && this._v3WorkspaceBinding.root === targetRoot && this._v3WorkspaceBinding.workspaceId === workspaceId
                ? "Workspace association is saved; startup or settlement of the original operation still needs attention." : "The workspace association could not be saved. Files were retained."), cause }, recoveryCompletion ? "checkpoint" : "identity");
        }
        retainConfirmedIdentity();
        if (!current()) { dispose(); return false; }
        if (bindingAuthorization?.setupLocator) {
          const locator = { root: bindingAuthorization.setupLocator.root, operationId: bindingAuthorization.setupLocator.operationId, workspaceId };
          try { await this._persistV3WorkspaceSetup(null, bindingAuthorization, verify); }
          catch (cause) { return unavailable({ code: "partial", retryable: true, message: uiText("Workspace association is saved; setup finalization or recovery still needs review."), cause }, "setup"); }
          if (!current()) { dispose(); return false; }
          await this._readV3OperationConfiguration(current);
          await verifyStartupMarker();
          // Clearing the host locator is part of commit. Empty-directory/record retirement is not;
          // its refusal cannot make the new library unavailable or authorize a second initialization.
          const ownerSignal = bindingAuthorization.controller?.signal, abort = () => attempt.controller.abort();
          ownerSignal?.addEventListener("abort", abort, { once: true });
          let retired = false;
          try {
            if (ownerSignal?.aborted) abort();
            const finish = await application.workspaceStore.finishWorkspaceInitialization?.(locator, context);
            retired = finish?.ok && finish.operationId === context.operationId && finish.value?.cleanup?.status === "retired";
          } catch { /* Unknown cleanup result is retained, not a new create. */ }
          finally { ownerSignal?.removeEventListener("abort", abort); }
          if (!retired && current()) new Notice(uiText("Workspace association is saved; setup finalization or recovery still needs review."));
        }
        if (!current()) { dispose(); return false; }
        if (disk) {
          const issue = await checkIndex();
          if (!current()) { dispose(); return false; }
          if (issue) return unavailable(issue.error, issue.phase);
        }
        if (!await verifyStartupAuthority(this._v3WorkspaceBinding)) return false;
        // Statistics format errors may degrade independently. A changed marker
        // invalidates the library admission even when the move itself throws.
        const oldStats = `${LEGACY_STATS_EXCHANGE}/${workspaceId}`;
        let migrateStats = false;
        try { migrateStats = !!(startingVault.getAbstractFileByPath?.(oldStats) || startingVault.getAbstractFileByPath?.(`${oldStats}.move.json`)); }
        catch (error) { console.warn("GlossTrail: reading statistics assets could not be located", error); }
        if (migrateStats) {
          await verifyStartupMarker();
          if (!await verifyStartupAuthority(this._v3WorkspaceBinding)) return false;
          try { await migrateLegacyReadingStats(startingVault, workspaceId, targetRoot, current); }
          catch (error) { console.warn("GlossTrail: reading statistics assets could not be relocated", error); }
          if (!await verifyStartupAuthority(this._v3WorkspaceBinding)) return false;
          await verifyStartupMarker();
          if (disk) {
            const issue = await checkIndex();
            if (!current()) { dispose(); return false; }
            if (issue) return unavailable(issue.error, issue.phase);
          }
          if (!await verifyStartupAuthority(this._v3WorkspaceBinding)) return false;
        }
        try { await verifyStartupMarker(); }
        catch { return unavailable(markerChanged(), "identity"); }
        if (!current()) { dispose(); return false; }
        if (bindingAuthorization) { bindingAuthorization.expectedPin = workspaceId; bindingAuthorization.runtime = result.value; }
        attempt.expectedPin = workspaceId;
        this._v3ExpectedWorkspaceId = workspaceId;
        this._v3RuntimeState = result.value;
        this._v3WorkspaceId = workspaceId;
        this._v3WorkspaceFailure = null;
        return true;
      } catch (cause) {
        if (cause === choiceRequired) {
          if (current()) {
            this._v3RuntimeState = { enabled: false, reason: "workspace-uninitialized" };
            this._v3WorkspaceFailure = null;
          }
          dispose(); return false;
        }
        return unavailable({ code: "failed", retryable: true, message: "Workspace validation failed", cause }, "exception");
      }
    };
    attempt.promise = operation().finally(() => {
      if (this._v3InitializationAttempt === attempt) this._v3InitializationAttempt = null;
    });
    return attempt.promise;
  },
  async _openV3BookRecordImportFromBackup(request, owner) {
    const runtime = this._v3RuntimeState, service = runtime?.enabled && runtime.application.readerDataService;
    const { workspaceId, bookId, selection, sourceLabel } = request;
    const app = this.app, vault = app?.vault, pluginOwner = app?.plugins?.plugins?.["glosstrail"];
    const expectedWorkspaceId = this._v3ExpectedWorkspaceId, binding = this._v3WorkspaceBinding;
    const scopeCurrent = () => !this._dataDisposed && this.app === app && app?.vault === vault
      && app?.plugins?.plugins?.["glosstrail"] === pluginOwner && (!pluginOwner || pluginOwner === this)
      && this.settings?.v3DataEnabled === true && runtime?.enabled === true && runtime.application?.readerDataService === service
      && this._v3RuntimeState === runtime && workspaceId === this._v3WorkspaceId && expectedWorkspaceId === workspaceId
      && this._v3ExpectedWorkspaceId === expectedWorkspaceId && this._v3WorkspaceBinding === binding;
    const legacyCurrent = () => !this._dataDisposed && service && this._v3RuntimeState === runtime && workspaceId === this._v3WorkspaceId;
    const current = () => (owner?.container ? scopeCurrent() : legacyCurrent()) && owner?.signal && !owner.signal.aborted
      && typeof owner.current === "function" && owner.current();
    if (!current() || selection?.kind !== "selected-backup" || selection.bookId !== bookId)
      throw new Error(uiText("Could not verify the operation result."));
    if (owner.container && (typeof owner.close !== "function" || typeof owner.run !== "function"))
      throw new Error("Backup record review requires close and task-runner adapters");
    const book = await loadCandidateBook(service, bookId, g2Context("backup-record-target", owner.signal));
    requireCurrent(current);
    const target = { workspaceId, bookId, expectedSource: { path: book.source.path, byteSize: book.source.byteSize, sha256: book.source.sha256 } };
    return openG2ReadingRecordDialog(this, target, { title: book.metadata.title, signal: owner.signal, service, current, scopeCurrent,
      selectedBackup: { selection: { ...selection }, label: sourceLabel }, notePath: () => `${service.workspaceRoot}/${book.note.path}`,
      container: owner.container, embeddedClose: owner.close, run: owner.run,
      refresh: () => { if (!current()) return; void refreshG2BookRemovalViews(this, bookId, workspaceId, service); owner.refresh(); },
    });
  },
  _openV3BackupRestoreDialog(context) {
    if (this._dataDisposed || !context || !["command", "plugin-page", "host-settings"].includes(context.kind)) return null;
    const target = context.backupBook, targetRuntime = this._v3RuntimeState;
    if (target && (context.kind !== "plugin-page" || !target.bookId || !target.workspaceId || target.workspaceId !== this._v3WorkspaceId)) return null;
    const existing = this._v3BackupRestoreDialog;
    const oldContext = existing?._obeBackupRestoreContext || existing?.context;
    if (existing && (context.kind === "command" && oldContext?.kind === "command"
      || context.kind === "host-settings" && oldContext?.kind === "host-settings" && oldContext.container === context.container
      || context.kind === "plugin-page" && oldContext?.kind === "plugin-page" && oldContext.owner === context.owner
        && oldContext.backupBook?.bookId === target?.bookId && oldContext.backupBook?.workspaceId === target?.workspaceId
        && oldContext.isBookTargetCurrent?.() !== false
        && (oldContext.backupBook?.readingDataOnly === true) === (target?.readingDataOnly === true))
      && existing.refreshOwner?.() !== false) {
      if (typeof context.onReturn === "function" && oldContext) oldContext.onReturn = context.onReturn;
      return existing;
    }
    if (existing) {
      this._v3BackupRestoreDialog = null;
      existing.close?.({ restoreFocus: false });
    }
    let initialWorkflow = context.initialWorkflow === "restore" ? "restore" : undefined;
    const makeDependencies = (container, presentation, onClose) => ({
      presentation, onClose, workspaceRoot: restoreLibraryRoot(this), firstReadSettings: context.firstReadSettings === true,
      ...(target ? { backupBook: target, isBookTargetCurrent: () => this._v3RuntimeState === targetRuntime
        && context.isBookTargetCurrent?.() !== false } : {}),
      takeInitialWorkflow: () => {
        // Locale/layout remounts must not redispatch the entry's initial tab.
        const workflow = initialWorkflow; initialWorkflow = undefined; return workflow;
      },
      createContext: (operationId, signal) => g2Context(operationId, signal),
      runAction: (action) => invokeV3UiAction(action),
      getBackupFileTargetCapability: () => getBackupFileTargetCapability({
        view: container.ownerDocument.defaultView, desktopApp: Platform.isDesktopApp,
      }),
      chooseBackupFileTarget: (suggestedName, signal) => chooseBackupFileTarget({
        view: container.ownerDocument.defaultView, desktopApp: Platform.isDesktopApp, suggestedName, signal,
      }),
    });

    if (context.kind === "host-settings") {
      const container = context.container;
      if (!container?.isConnected || typeof context.onClose !== "function") return null;
      if (context.nativeModal === true) {
        if (context.isCurrent?.() === false) return null;
        return this._openV3BackupRestoreNativeModal(context, makeDependencies);
      }
      const mounted = mountBackupRestoreSettings(this, container, makeDependencies(container, "embedded", restoreFocus => context.onClose(restoreFocus)));
      let closed = false, resolveClosed;
      const closedPromise = new Promise(resolve => { resolveClosed = resolve; });
      const handle = { context, contentEl: container, containerEl: container, modalEl: container, ready: Promise.resolve(), closed: closedPromise,
        restoredHomeTarget: mounted.restoredHomeTarget,
        close: ({ notifyOwner = true } = {}) => {
          if (closed) return;
          closed = true; mounted.dispose(); container.replaceChildren(); resolveClosed();
          if (this._v3BackupRestoreDialog === handle) this._v3BackupRestoreDialog = null;
          if (notifyOwner) context.onClose(false);
        } };
      this._v3BackupRestoreDialog = handle;
      if (context.firstReadSettings) {
        const heading = container.querySelector(".obe-v3-backup-heading");
        if (heading) {
          heading.tabIndex = -1;
          heading.scrollIntoView?.({ block: "start", inline: "nearest", behavior: "instant" });
          heading.focus({ preventScroll: true });
        }
      } else container.querySelector(".obe-v3-backup-embedded-close")?.focus({ preventScroll: true });
      return handle;
    }
    if (context.kind === "plugin-page") return this._openV3BackupRestorePluginPage(context, makeDependencies, isMobileHost(this.app));
    return this._openV3BackupRestoreNativeModal(context, makeDependencies);
  },
  _openV3BackupRestoreNativeModal(context, makeDependencies, page = null) {
    const modal = new Modal(this.app);
    modal._obeBackupRestoreContext = context;
    const mobile = page?.mobile ?? isMobileHost(this.app);
    const doc = modal.contentEl.ownerDocument;
    const hostSettings = context.kind === "host-settings";
    const settingsOwnerCurrent = () => typeof context.isCurrent === "function" ? context.isCurrent() : !!context.container?.isConnected;
    const previousFocus = page ? page.previousFocus : context.returnFocus || doc.activeElement;
    const closeControl = () => modal.modalEl.querySelector(".obe-g2-sheet-close, .modal-close-button, .modal-header-button")
      || modal.containerEl?.querySelector(".modal-close-button, .modal-header-button");
    // Library menu actions remove their busy menu and rerender its trigger after opening us.
    // Keep the semantic anchor inside that exact Library owner, never a global lookalike.
    const returnOwner = previousFocus?.closest?.(".obe-home-library");
    const returnKey = returnOwner?.querySelector('[data-focus][aria-expanded="true"]')?.dataset.focus || previousFocus?.dataset?.focus;
    const focusScope = { runtime: this._v3RuntimeState, workspaceId: this._v3WorkspaceId, expectedWorkspaceId: this._v3ExpectedWorkspaceId };
    const canReturnFocus = (target) => {
      if (!target?.isConnected || typeof target.focus !== "function" || target === doc.body
        || target.matches(':disabled, [aria-disabled="true"]') || target.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
      for (let node = target; node; node = node.parentElement) {
        const css = doc.defaultView?.getComputedStyle(node);
        if (css?.display === "none" || css?.visibility === "hidden") return false;
      }
      return true;
    };
    let mounted, unsubscribe, activeLeafRef, resolveClosed, disposeViewport, closed = false, returnFocusOwned = true, restoreFocusOnClose = true;
    let panelTitleFromState = null;
    const workspace = this.app.workspace;
    const retire = () => modal.close({ restoreFocus: false });
    if (page || hostSettings) {
      modal.closed = new Promise(resolve => { resolveClosed = resolve; });
      modal.context = context;
      const nativeClose = modal.close.bind(modal);
      modal.close = ({ restoreFocus = true } = {}) => {
        if (closed) return;
        restoreFocusOnClose = restoreFocus;
        nativeClose();
      };
      modal.refreshOwner = () => {
        if (page ? page.current() : settingsOwnerCurrent()) return true;
        retire(); return false;
      };
    }
    const onFocusOwnerChange = (event) => {
      // A mobile picker or nested host modal can temporarily take focus. The
      // panel owns the handoff again only after focus actually re-enters it.
      if ((page || hostSettings) && event.type === "focusin" && modal.modalEl.contains(event.target)) returnFocusOwned = true;
      // A retiring Library menu may return focus inside its own page. A move to
      // another owner, even one that later blurs back to BODY, ends our handoff.
      else if (event.type === "blur" || event.target !== doc.body && !modal.modalEl.contains(event.target)
        && !page?.root.contains(event.target)) returnFocusOwned = false;
    };
    const current = () => !closed && !this._dataDisposed && this._v3BackupRestoreDialog === modal
      && (!page || page.current()) && (!hostSettings || settingsOwnerCurrent());
    const syncPanelFrame = (event) => {
      const root = modal.contentEl.querySelector(".obe-v3-backup-restore");
      if (mobile) modal.modalEl.dataset.obeBackupScreen = root?.dataset.obeBackupScreen ?? "";
      const busy = root?.dataset.obeBackupBusy === "true";
      closeControl()?.setAttribute("aria-label", uiText(busy ? "Hide backup and restore panel" : "Close backup and restore"));
      const eventTitle = typeof event?.detail?.title === "string" ? event.detail.title.trim() : "";
      if (eventTitle) panelTitleFromState = eventTitle;
      const title = eventTitle || panelTitleFromState || root?.querySelector(".obe-v3-backup-heading")?.textContent?.trim();
      if (title) setModalTitle(modal, title);
    };
    const onKeyDown = (event) => {
      if (event.key !== "Escape" || !current()) return;
      // IME keeps its native Escape action, but it must not reach the host's modal closer.
      if (isComposingKey(event)) { event.stopPropagation(); return; }
      if (event.defaultPrevented) return;
      // The mount also tracks composition independently of KeyboardEvent flags.
      // Let it consume IME/detail Escape before deciding to prevent native input.
      if (mounted?.handleEscape?.(event)) { event.stopPropagation(); return; }
      event.preventDefault(); event.stopPropagation(); modal.close();
    };
    const render = () => {
      if (!current()) return;
      const snapshot = (page || hostSettings) && modal.contentEl.contains(doc.activeElement) ? captureUiState(modal.contentEl) : null;
      panelTitleFromState = null;
      setModalTitle(modal, uiText("Backup and restore"));
      modal.modalEl.classList.add("obe-v3-backup-modal");
      modal.modalEl.classList.toggle("obe-v3-backup-modal-mobile", mobile);
      // The mobile backup sheet uses Obsidian's palette, independent of Reader and Library settings.
      if (!mobile) applyReaderOverlayTheme(modal.modalEl, page ? resolveLibraryTheme(this.settings) : resolveReaderTheme(this.settings));
      mounted?.dispose(); modal.contentEl.empty();
      const requestClose = hostSettings && typeof context.onClose === "function"
        ? restoreFocus => context.onClose(restoreFocus) : undefined;
      mounted = mountBackupRestoreSettings(this, modal.contentEl, makeDependencies(modal.contentEl, "modal", requestClose));
      syncPanelFrame();
      if (snapshot && current()) restoreUiState(modal.contentEl, snapshot);
    };
    // Modal keymaps may run before a bubbling DOM listener. A child scope owns
    // Escape while inheriting every other SDK binding; the parent's default
    // closer cannot bypass a detail/confirmation layer or cancel an IME action.
    const escapeScope = modal.scope ? new Scope(modal.scope) : null;
    if (escapeScope) modal.scope = escapeScope;
    const escapeBinding = escapeScope?.register(null, "Escape", (event) => {
      onKeyDown(event);
      // SDK KeymapEventListener: false automatically prevents the native action.
      return event.defaultPrevented ? false : true;
    });
    modal.onOpen = () => {
      if ((page || hostSettings) && !current()) { retire(); return; }
      // Quote and backup surfaces share native lifecycle chrome; the backup keeps
      // only its task-specific body and action layout inside that shell.
      applyLibraryDialogChrome(modal, "v3-backup", mobile);
      if (mobile) {
        // The native Modal overlay owns the full viewport; only its panel receives sheet geometry.
        modal.containerEl.classList.add("obe-v3-backup-sheet-host");
        disposeViewport = mountBackupOverlayViewport(modal.containerEl, modal.modalEl, modal.contentEl);
      }
      if (page) {
        page.signal.addEventListener("abort", retire, { once: true });
        activeLeafRef = workspace?.on?.("active-leaf-change", leaf => { if (leaf?.view !== context.owner) retire(); });
      }
      modal.modalEl.addEventListener("keydown", onKeyDown);
      doc.addEventListener("focusin", onFocusOwnerChange);
      doc.defaultView?.addEventListener("blur", onFocusOwnerChange);
      modal.contentEl.addEventListener("obe-backup-panel-state", syncPanelFrame);
      render(); unsubscribe = subscribeUiLocale(this, render);
      // Claim focus before the Library menu's awaiting action retires. SDK open
      // does not promise synchronous focus, and its old menu must not regain it.
      // Locale renders and later publications never repeat this initial handoff.
      if (current() && modal.modalEl.isConnected && !modal.modalEl.contains(doc.activeElement)) {
        const actions = [...modal.contentEl.querySelectorAll('button,input:not([type="hidden"]),select,[tabindex="0"]')];
        const candidates = page ? [closeControl(), ...actions] : [...actions, closeControl()];
        candidates.find(canReturnFocus)?.focus({ preventScroll: true });
      }
    };
    modal.onClose = () => {
      if (closed) return;
      closed = true;
      const restoredTarget = mounted?.restoredHomeTarget?.() || null;
      disposeViewport?.(); disposeViewport = null;
      page?.signal.removeEventListener("abort", retire);
      if (activeLeafRef) workspace?.offref?.(activeLeafRef);
      doc.removeEventListener("focusin", onFocusOwnerChange);
      doc.defaultView?.removeEventListener("blur", onFocusOwnerChange);
      if (escapeBinding) escapeScope.unregister(escapeBinding);
      modal.modalEl.removeEventListener("keydown", onKeyDown);
      modal.contentEl.removeEventListener("obe-backup-panel-state", syncPanelFrame);
      if (mobile) delete modal.modalEl.dataset.obeBackupScreen;
      unsubscribe?.(); mounted?.dispose(); resolveClosed?.();
      if (this._v3BackupRestoreDialog === modal) {
        this._v3BackupRestoreDialog = null;
        const active = doc.activeElement, owner = this.app.plugins?.plugins?.["glosstrail"];
        const focusOwnerCurrent = restoreFocusOnClose && returnFocusOwned && !this._dataDisposed && (!owner || owner === this)
          && (page ? page.current() : focusScope.runtime === this._v3RuntimeState
            && focusScope.workspaceId === this._v3WorkspaceId && focusScope.expectedWorkspaceId === this._v3ExpectedWorkspaceId)
          && (!hostSettings || settingsOwnerCurrent())
          && !(active && active !== doc.body && active !== previousFocus && !modal.modalEl.contains(active) && !page?.root.contains(active));
        if (focusOwnerCurrent) {
          const direct = (!page || page.root.contains(previousFocus))
            && canReturnFocus(previousFocus) ? previousFocus : null;
          const local = page ? page.localReturnTarget() : returnOwner?.isConnected && returnKey
            ? Array.from(returnOwner.querySelectorAll("[data-focus]")).find(node => node.dataset.focus === returnKey) : null;
          const target = direct || (canReturnFocus(local) ? local : null);
          target?.focus({ preventScroll: true });
        }
        if (focusOwnerCurrent && this._v3RuntimeState?.enabled !== true) context.onReturn?.();
      }
      if (hostSettings) context.onDismiss?.({ restoreFocus: restoreFocusOnClose, restoredHomeTarget: restoredTarget });
    };
    modal.focusPanel = () => {
      const target = closeControl();
      if (canReturnFocus(target)) target.focus({ preventScroll: true });
    };
    this._v3BackupRestoreDialog = modal;
    modal.open();
    return modal;
  },
  _openV3BackupRestorePluginPage(context, makeDependencies, mobile) {
    const owner = context.owner, ownerRoot = context.ownerKind === "library" ? owner?.contentEl : null;
    const controller = owner?._g2Controller;
    const ownerPresentationRoot = () => owner?._g2HomeUi?.element?.isConnected ? owner._g2HomeUi.element
      : owner?._g2LibraryUi?.grid?.isConnected ? owner._g2LibraryUi.grid : null;
    const registeredOwner = this.app.plugins?.plugins?.["glosstrail"];
    // Uninitialized/failed Library pages have a plugin-owned recovery grid before
    // the normal Home UI exists; it is an owner surface, not permission to initialize.
    if (context.ownerKind !== "library" || owner?.plugin !== this || !ownerRoot?.isConnected || !ownerPresentationRoot() || owner._g2Closed
      || !controller || controller.signal.aborted || registeredOwner && registeredOwner !== this) return null;
    const currentOwner = () => !this._dataDisposed && owner.plugin === this && !owner._g2Closed && owner._g2Controller === controller
      && !controller.signal.aborted && owner.contentEl === ownerRoot && ownerRoot.isConnected && ownerPresentationRoot()?.isConnected
      && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this);
    const doc = ownerRoot.ownerDocument;
    const requestedReturnFocus = context.returnFocus?.isConnected && ownerRoot.contains(context.returnFocus) ? context.returnFocus : null;
    const previousFocus = requestedReturnFocus || doc.activeElement;
    // Library menu actions retire the menu item after opening. Resolve its stable
    // semantic control only inside this exact Library owner when closing the sheet.
    const returnOwner = previousFocus?.closest?.(".obe-home-library");
    const returnKey = returnOwner && ownerRoot.contains(returnOwner)
      ? returnOwner.querySelector('[data-focus][aria-expanded="true"]')?.dataset.focus || previousFocus?.dataset?.focus : null;
    const localReturnTarget = () => {
      const page = ownerPresentationRoot();
      if (returnKey && page) {
        const semantic = Array.from(page.querySelectorAll("[data-focus]")).find(node => node.dataset.focus === returnKey);
        if (semantic) return semantic;
      }
      return page?.querySelector('.obe-v3-open-restore, .obe-v3-binding-restore, button[data-action="page-menu"]')
        || ownerRoot.querySelector('button[data-action="page-menu"]');
    };
    owner._g2HomeUi?.closeSurfaces?.();
    this._closeV3LocalReadingStats?.(ownerRoot);
    return this._openV3BackupRestoreNativeModal(context, makeDependencies, {
      root: ownerRoot, current: currentOwner, signal: controller.signal, previousFocus, localReturnTarget, mobile,
    });
  },
  _recheckV3BookBackupForOwner(owner, ...paths) {
    const active = this._v3BackupRestoreDialog, context = active?.context;
    if (context?.owner !== owner || !context.backupBook || context.isBookTargetCurrent?.(...paths) !== false) return;
    active.close({ restoreFocus: false });
    new Notice(uiText("This book changed. Reopen its backup menu."));
  },
  _refreshV3BackupRestoreDialogForOwner(owner) {
    const active = this._v3BackupRestoreDialog;
    if (active?.context?.kind === "plugin-page" && active.context.owner === owner) active.refreshOwner?.();
  },
  _closeV3BackupRestoreDialogForOwner(owner) {
    const active = this._v3BackupRestoreDialog;
    if (active?.context?.kind === "plugin-page" && active.context.owner === owner) active.close({ restoreFocus: false });
  },
  _getV3AssetImportRuntime(workspaceId = this._v3WorkspaceId) {
    const owner = this.app.plugins?.plugins?.["glosstrail"], runtime = this._v3RuntimeState;
    const service = runtime?.enabled === true ? runtime.application?.readerDataService : null;
    if (this._dataDisposed || this.settings?.v3DataEnabled !== true || (owner && owner !== this)
      || !isStableId(workspaceId) || workspaceId !== this._v3WorkspaceId || workspaceId !== this._v3ExpectedWorkspaceId
      || this._v3RestoreActivation || this._v3RestoreReloadRequired || this._v3RestoreActivationInspection?.blocked
      || this._v3WorkspaceRecoveryOperation || this._v3WorkspaceRecoveryState?.checkpoint || this._v3WorkspaceRecoveryState?.invalid
      || this._v3RecoveryVolatileCheckpoint || this._v3InitializationAttempt || this._v3InitializationContinuation || this._v3WorkspaceRetry || this._v3LibraryCreation
      || typeof service?.validateExistingWorkspace !== "function" || typeof service?.inspectBookAssets !== "function"
      || typeof service?.importBookAssets !== "function") return null;
    return { runtime, service, workspaceId, root: runtime.application.vaultAdapter.workspaceRoot || "ob-ebook" };
  },
  _canImportV3BookAssetsFromSettings() {
    return this._getV3AssetImportRuntime() !== null;
  },
  _inspectV3BookAssetsFromSettings(request, context) {
    return this._runV3BookAssetsFromSettings(request, context, false);
  },
  _importV3BookAssetsFromSettings(request, context) {
    return this._runV3BookAssetsFromSettings(request, context, true);
  },
  async _runV3BookAssetsFromSettings(input, context, commit) {
    const operationId = context?.operationId || "asset-import-host", contextError = operationContextError(context);
    if (contextError) return errorResult(operationId, contextError);
    const captured = captureV3AssetImportHostRequest(input, commit ? "import" : "inspect");
    if (!captured || context.bookId !== undefined && context.bookId !== captured.request.bookId) {
      return errorResult(operationId, createDomainError("security-rejected", { message: uiText("Invalid reading asset request.") }));
    }
    const accepted = this._getV3AssetImportRuntime(captured.workspaceId), operation = { ...context, bookId: captured.request.bookId };
    if (!accepted) return errorResult(operationId, createDomainError("conflict", { message: uiText("To import reading assets, open a reading library that is enabled and ready.") }));
    let dispatched = false;
    try {
      if (operation.signal.aborted) return errorResult(operationId, createDomainError("cancelled"));
      const checked = await accepted.service.validateExistingWorkspace(operation, accepted.workspaceId);
      if (operation.signal.aborted) return errorResult(operationId, createDomainError("cancelled"));
      if (!v3AssetImportRuntimeIsCurrent(this, accepted)) return errorResult(operationId, createDomainError("conflict", {
        message: uiText("The reading library changed. Select the backup and books again."),
      }));
      if (!isResult(checked) || checked.operationId !== operationId) throw new Error(uiText("Reading asset import returned an invalid result."));
      if (!checked.ok) return checked;
      if (checked.value?.workspaceId !== accepted.workspaceId) return errorResult(operationId, createDomainError("conflict", {
        message: uiText("The reading library changed. Select the backup and books again."),
      }));
      dispatched = commit;
      const result = await (commit ? accepted.service.importBookAssets(captured.request, operation)
        : accepted.service.inspectBookAssets(captured.request, operation));
      if (!isResult(result) || result.operationId !== operationId || result.ok && result.value?.bookId !== captured.request.bookId) {
        throw new Error(uiText("Reading asset import returned an invalid result."));
      }
      // A dispatched commit settles in the data service. Unload/owner change must not erase an actual publication.
      if (!commit && (operation.signal.aborted || !v3AssetImportRuntimeIsCurrent(this, accepted))) {
        return errorResult(operationId, createDomainError(operation.signal.aborted ? "cancelled" : "conflict"));
      }
      return result;
    } catch (cause) {
      return errorResult(operationId, createDomainError(dispatched ? "partial" : "failed", { cause, retryable: false,
        message: uiText(dispatched ? "Reading asset import was interrupted. Keep the backup and check the affected book." : "Could not inspect reading assets."),
      }));
    }
  },
  async _listOriginalV3BookAssetImportsFromSettings(input, context) {
    const operationId = context?.operationId || "asset-import-discovery-host", contextError = operationContextError(context);
    if (contextError) return errorResult(operationId, contextError);
    let workspaceId;
    try {
      const prototype = input && typeof input === "object" && !Array.isArray(input) ? Object.getPrototypeOf(input) : undefined;
      const field = input && Object.getOwnPropertyDescriptor(input, "workspaceId");
      if (prototype !== Object.prototype && prototype !== null || Reflect.ownKeys(input).length !== 1
        || !field?.enumerable || !("value" in field) || !isStableId(field.value) || context.bookId !== undefined) throw new Error("invalid-discovery-request");
      workspaceId = field.value;
    } catch { return errorResult(operationId, createDomainError("security-rejected", { message: uiText("Invalid reading asset request.") })); }
    const accepted = this._getV3AssetImportRuntime(workspaceId);
    if (!accepted || typeof accepted.service.listOriginalBookAssetImports !== "function") return errorResult(operationId, createDomainError("conflict"));
    try {
      const checked = await accepted.service.validateExistingWorkspace(context, workspaceId);
      if (context.signal.aborted || !v3AssetImportRuntimeIsCurrent(this, accepted)) return errorResult(operationId, createDomainError("stale"));
      if (!isResult(checked) || checked.operationId !== operationId) throw new Error(uiText("Reading asset import returned an invalid result."));
      if (!checked.ok) return checked;
      if (checked.value?.workspaceId !== workspaceId) return errorResult(operationId, createDomainError("conflict"));
      const result = await accepted.service.listOriginalBookAssetImports({}, context);
      if (!isResult(result) || result.operationId !== operationId || result.ok && (!Array.isArray(result.value) || result.value.length > 32)) {
        throw new Error(uiText("Reading asset import returned an invalid result."));
      }
      if (context.signal.aborted || !v3AssetImportRuntimeIsCurrent(this, accepted)) return errorResult(operationId, createDomainError("stale"));
      return result;
    } catch (cause) { return errorResult(operationId, createDomainError("failed", { cause, message: uiText("Could not inspect reading assets.") })); }
  },
  _previewV3BookAssetImportFromSettings(request, context) {
    return this._runV3BookAssetContinuationFromSettings(request, context, "preview");
  },
  _continueV3BookAssetImportFromSettings(request, context) {
    return this._runV3BookAssetContinuationFromSettings(request, context, "continue");
  },
  _settleV3BookAssetImportFromSettings(request, context) {
    return this._runV3BookAssetContinuationFromSettings(request, context, "settle");
  },
  async _runV3BookAssetContinuationFromSettings(input, context, action) {
    const operationId = context?.operationId || "asset-import-continuation-host", contextError = operationContextError(context);
    if (contextError) return errorResult(operationId, contextError);
    const captured = captureV3AssetContinuationHostRequest(input, action === "preview");
    if (!captured || context.bookId !== undefined && context.bookId !== captured.request.bookId) {
      return errorResult(operationId, createDomainError("security-rejected", { message: uiText("Invalid reading asset request.") }));
    }
    const accepted = this._getV3AssetImportRuntime(captured.workspaceId), operation = { ...context, bookId: captured.request.bookId };
    const method = { preview: "previewBookAssetImport", continue: "continueBookAssetImport", settle: "settleBookAssetImport" }[action];
    if (!accepted || !method || typeof accepted.service[method] !== "function") return errorResult(operationId, createDomainError("conflict", {
      message: uiText("To import reading assets, open a reading library that is enabled and ready."),
    }));
    let dispatched = false;
    try {
      const checked = await accepted.service.validateExistingWorkspace(operation, accepted.workspaceId);
      if (operation.signal.aborted) return errorResult(operationId, createDomainError("cancelled"));
      if (!v3AssetImportRuntimeIsCurrent(this, accepted)) return errorResult(operationId, createDomainError("stale"));
      if (!isResult(checked) || checked.operationId !== operationId) throw new Error(uiText("Reading asset import returned an invalid result."));
      if (!checked.ok) return checked;
      if (checked.value?.workspaceId !== accepted.workspaceId) return errorResult(operationId, createDomainError("conflict"));
      dispatched = action !== "preview";
      const result = await accepted.service[method](captured.request, operation);
      if (!isResult(result) || result.operationId !== operationId || result.ok && result.value?.bookId !== captured.request.bookId) {
        throw new Error(uiText("Reading asset import returned an invalid result."));
      }
      if (!dispatched && (operation.signal.aborted || !v3AssetImportRuntimeIsCurrent(this, accepted))) {
        return errorResult(operationId, createDomainError(operation.signal.aborted ? "cancelled" : "stale"));
      }
      return result;
    } catch (cause) {
      return errorResult(operationId, createDomainError(dispatched ? "partial" : "failed", { cause, retryable: false,
        message: uiText(dispatched ? "Reading asset import was interrupted. Keep the backup and check the affected book." : "Could not inspect reading assets."),
      }));
    }
  },
  async _refreshV3AssetImportViews(workspaceId) {
    const accepted = this._getV3AssetImportRuntime(workspaceId);
    if (!accepted) return false;
    try {
      const checked = await accepted.service.validateExistingWorkspace(g2Context("asset-import-refresh"), workspaceId);
      if (!checked?.ok || checked.value?.workspaceId !== workspaceId || !v3AssetImportRuntimeIsCurrent(this, accepted)) return false;
      let refreshed = true;
      for (const leaf of this.app.workspace.getLeavesOfType?.(LIBRARY_VIEW_TYPE) || []) {
        const view = leaf.view, controller = view?._g2Controller;
        if (view?.plugin !== this || view._g2Closed) continue;
        if (!controller || controller.signal.aborted || view._g2Service !== accepted.service
          || typeof view.refreshG2Library !== "function") { refreshed = false; continue; }
        const isCurrent = () => v3AssetImportRuntimeIsCurrent(this, accepted) && view.plugin === this
          && view._g2Service === accepted.service && view._g2Controller === controller && !controller.signal.aborted && !view._g2Closed;
        try {
          const completed = await view.refreshG2Library(isCurrent);
          if (completed === false || !isCurrent()) refreshed = false;
        } catch { refreshed = false; }
        if (view._g2LibraryState?.kind === "error") refreshed = false;
        if (!v3AssetImportRuntimeIsCurrent(this, accepted)) return false;
      }
      this._v3WorkspaceSettingsState?.refresh();
      return refreshed && v3AssetImportRuntimeIsCurrent(this, accepted);
    } catch { return false; }
  },
  async _openV3AssetImportNote(input, context) {
    const operationId = context?.operationId || "asset-note-host", contextError = operationContextError(context);
    if (contextError) return errorResult(operationId, contextError);
    const captured = captureV3AssetImportHostRequest(input, "note");
    if (!captured || context.bookId !== undefined && context.bookId !== captured.request.bookId) {
      return errorResult(operationId, createDomainError("security-rejected", { message: uiText("Invalid reading asset request.") }));
    }
    const accepted = this._getV3AssetImportRuntime(captured.workspaceId), operation = { ...context, bookId: captured.request.bookId };
    if (!accepted || operation.signal.aborted) return errorResult(operationId, createDomainError(operation.signal.aborted ? "cancelled" : "conflict"));
    try {
      const checked = await accepted.service.validateExistingWorkspace(operation, accepted.workspaceId);
      if (!checked?.ok || checked.value?.workspaceId !== accepted.workspaceId) return errorResult(operationId, createDomainError("conflict"));
      if (!v3AssetImportRuntimeIsCurrent(this, accepted) || operation.signal.aborted) return errorResult(operationId, createDomainError("cancelled"));
      let path, fromBackup = false;
      const queried = captured.origin !== "backup" && typeof accepted.service.queryBook === "function"
        ? await accepted.service.queryBook(captured.request.bookId, operation) : null;
      if (!v3AssetImportRuntimeIsCurrent(this, accepted) || operation.signal.aborted) return errorResult(operationId, createDomainError("cancelled"));
      const projection = queried?.ok ? queried.value : null, coverage = projection?.coverage;
      if (projection?.markdownStatus === "available" && projection.book?.bookId === captured.request.bookId && isProjectionCoverageV1(coverage)
        && coverage.bookId === captured.request.bookId && coverage.workspaceId === accepted.workspaceId
        && coverage.notePath === `${accepted.root}/${projection.book.note?.path}`) path = coverage.notePath;
      else {
        const original = await readAssetImportNote(new ObsidianVaultAdapter(this.app.vault, undefined, accepted.root), captured.request, operation);
        if (!original.ok) return original;
        path = original.value.path;
        fromBackup = true;
      }
      if (!v3AssetImportRuntimeIsCurrent(this, accepted) || operation.signal.aborted) return errorResult(operationId, createDomainError("cancelled"));
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile) || file.path !== path || file.extension !== "md") return errorResult(operationId, createDomainError("missing", {
        message: uiText("No readable Markdown note is available for this book."),
      }));
      await this.app.workspace.getLeaf("tab").openFile(file);
      if (fromBackup && v3AssetImportRuntimeIsCurrent(this, accepted)) {
        new Notice(uiText("Opened the note from the selected backup. The current reading library was not changed."));
      }
      return okResult(operationId, true);
    } catch (cause) { return errorResult(operationId, createDomainError("failed", { cause, message: uiText("Could not open this book's Markdown note.") })); }
  },
  _v3MaintenanceChanged({ savingPaused = false, taskKind = "create" } = {}) {
    const waiting = savingPaused && !this._dataDisposed;
    if (this._v3BackupCaptureWaiting === waiting) return;
    this._v3BackupCaptureWaiting = waiting;
    this._v3BackupWaitNotice?.hide?.();
    this._v3BackupWaitNotice = null;
    // This persistent, nonmodal notice does not resize/reflow the Reader or replace its draft/error feedback.
    if (waiting && [...(this._g2Readers || [])].some((reader) => reader.plugin === this && reader._v3BookId && !reader._v3Closing)) {
      this._v3BackupWaitNotice = new Notice(taskKind === "preserve"
        ? uiText("Selected-file preservation is in progress. New saves are waiting; closing or switching books may wait.")
        : uiText("Backup capture is in progress. New saves are waiting; closing or switching books may wait."), 0);
    }
  },
  _v3BackupDraftsPresent() {
    if ([...(this._v3RetainedDrafts?.values?.() || [])].some((draft) => draft.kind === "note" && draft.committed !== true)) return true;
    for (const reader of this._g2Readers || []) {
      if (reader.plugin !== this) continue;
      const editor = reader._readerUiNoteModal;
      if (!editor || editor._closed) continue;
      const text = editor._exitDraft ?? editor.contentEl?.querySelector(".obe-cmt-input")?.value ?? editor.initial;
      if (editor._isDirty(text)) return true;
    }
    return false;
  },
  _continueV3WorkspaceInitialization(context = g2Context("workspace-init-continue"), selectedRoot = null, sourceIsCurrent = () => true) {
    if (this._v3InitializationContinuation) return this._v3InitializationContinuation.promise;
    const failure = this._v3WorkspaceFailure, detail = selectedRoot ? { stage: selectedRoot } : failure?.error && workspaceActivationFailureDetail(failure.error);
    if (!detail || !isInternalArtifactRoot(detail.stage) || !context?.signal || this._dataDisposed) return Promise.resolve(false);
    const record = { kind: "continue", controller: new AbortController(), phase: "checking", service: null, promise: null, sourceIsCurrent, bindingConfirmed: false, targetRoot: artifactWorkspaceRoot(detail.stage),
      setupOperationId: detail.stage.slice(detail.stage.lastIndexOf("/") + 1).slice("ob-ebook-staging-".length) };
    this._v3InitializationContinuation = record;
    const abort = () => record.controller.abort(); context.signal.addEventListener("abort", abort, { once: true });
    if (context.signal.aborted) abort();
    const operation = { ...context, signal: record.controller.signal };
    const owned = () => this._v3InitializationContinuation === record && !this._dataDisposed && !operation.signal.aborted
      && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this);
    record.promise = (async () => {
      try {
        await this._captureV3BindingAction(record);
        const baseCurrent = record.current;
        record.current = () => baseCurrent() && this._v3WorkspaceFailure === failure;
        if (!record.current()) return false;
        const composition = createV3CompositionInput(runtimeWorkspaceVault(this.app, record.targetRoot), {
          kind: isMobileHost(this.app) ? "mobile" : "desktop", subscribeLifecycle: () => () => undefined,
        }, { operationId: record.setupLocator?.operationId });
        const runtime = createV3Runtime("workspace-init-continue", { v3DataEnabled: true }, composition);
        if (!runtime.ok || !runtime.value.enabled) return false;
        record.service = runtime.value.application.readerDataService;
        const preview = await record.service.previewWorkspaceInitializationContinuation?.(detail.stage, operation);
        if (!preview?.ok || !record.current()) { if (preview && !preview.ok) new Notice(uiText("Workspace unavailable: {0}", preview.error.message || preview.error.code)); return false; }
        if (preview.value.root !== detail.stage || !isStableId(preview.value.workspaceId) || typeof preview.value.previewId !== "string"
          || detail.expectedWorkspaceId && preview.value.workspaceId !== detail.expectedWorkspaceId) return false;
        record.targetWorkspaceId = preview.value.workspaceId;
        const replace = record.expectedBinding.kind === "invalid" || record.expectedBinding.kind === "bound"
          && record.expectedBinding.workspaceId !== record.targetWorkspaceId || record.expectedPin && record.expectedPin !== record.targetWorkspaceId;
        const accepted = replace ? await this._confirmV3BindingAction(record, "Continue setup and replace the previous association?",
          "Continue original setup {0} for workspace {1}. The previous association changes only after setup completes. Already confirmed steps are not replayed.",
          [detail.stage, record.targetWorkspaceId], "Continue")
          : await this._confirmV3BootstrapContinuation(preview.value, operation.signal, record.current, false);
        if (!accepted || !record.current()) return false;
        await this._recheckV3BindingAction(record);
        record.bindingConfirmed = true;
        const continued = await record.service.continueWorkspaceInitialization?.(preview.value.previewId, operation);
        if (!continued?.ok || !record.current()) { if (continued && !continued.ok) new Notice(uiText("Workspace unavailable: {0}", continued.error.message || continued.error.code)); return false; }
        if (continued.value.workspaceId !== record.targetWorkspaceId) return false;
        record.phase = "enabling";
        const ready = await this._initializeV3RuntimeBoundary({ validationOnly: true, bindingAuthorization: record });
        return owned() && ready;
      } catch (error) {
        if (owned()) new Notice(uiText("Workspace unavailable: {0}", error?.message || error?.code || "unknown"));
        return false;
      } finally {
        context.signal.removeEventListener("abort", abort);
        try { record.service?.dispose?.(); }
        catch (error) { console.error("GlossTrail: initialization continuation cleanup failed", error); }
        if (this._v3InitializationContinuation === record) this._v3InitializationContinuation = null;
        if (!this._dataDisposed) {
          try { await this._refreshV3WorkspaceBoundaryViews(); }
          catch (error) { console.error("GlossTrail: initialized workspace view refresh failed", error); }
        }
      }
    })();
    return record.promise;
  },
  _checkV3CandidateLocation(root, previousRoot = null) {
    const normalized = normalizeWorkspaceRoot(root);
    const fold = path => path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
    const reserved = [this.app.vault.configDir, ".trash", LEGACY_STATS_EXCHANGE].filter(path => typeof path === "string" && path);
    if (reserved.some(path => pathsOverlap(fold(normalized), fold(path))) || artifactRootForPath(normalized)
      || isV3ManagedPath(normalized) && normalized.split("/", 1)[0] !== "ob-ebook") throw new Error(uiText("This location is reserved for configuration, trash, or protected operations. Choose another folder."));
    if (previousRoot && normalized !== previousRoot && pathsOverlap(fold(normalized), fold(previousRoot))) throw new Error(uiText("The new location cannot be a parent or child of the current reading library."));
    // Do not create a second spelling of the default on case-sensitive
    // hosts. An existing exact, explicitly chosen folder remains usable.
    if (normalized === NEW_LIBRARY_ROOT && !this.app.vault.getAbstractFileByPath(normalized)
      && this.app.vault.getRoot?.()?.children?.some(node => typeof node?.path === "string" && fold(node.path) === fold(normalized))) {
      throw new Error(uiText("The selected location is a file or unverified folder. Keep the path and choose another location."));
    }
    const parts = normalized.split("/");
    for (let end = 1; end <= parts.length; end++) {
      const path = parts.slice(0, end).join("/"), node = this.app.vault.getAbstractFileByPath(path);
      if (node && (!(node instanceof TFolder) || node.path !== path)) throw new Error(uiText("The selected location is a file or unverified folder. Keep the path and choose another location."));
      if (end < parts.length && this.app.vault.getAbstractFileByPath(`${path}/workspace/workspace.json`)) throw new Error(uiText("The selected location is inside another reading library. Choose a non-overlapping folder."));
    }
    return normalized;
  },
  _v3LocationHasReadingWork() {
    return v3WorkspaceRecoveryHasDrafts(this) || this._v3BackupDraftsPresent() || this._openReaderModal
      || this._readerSessions?.size || this._readingDirty || this._rescueChain || this._hlFileChain
      || this._v3OrdinaryOpening || this._v3ReaderLoading?.ui?.active || this._v3SampleImport
      || [...(this._g2Readers || [])].some(reader => reader.plugin === this && !reader._v3Closing);
  },
  async _retireV3RuntimeForLocation(record) {
    await this._prepareV3RuntimeRetirementForLocation(record);
    this._commitV3RuntimeRetirementForLocation(record);
  },
  async _prepareV3RuntimeRetirementForLocation(record) {
    const runtime = this._v3RuntimeState;
    if (!runtime?.enabled) return;
    if (!record.current() || runtime !== record.switchRuntime || this._v3LocationHasReadingWork()) throw new Error(uiText("Save and close the current reading session and finish ongoing operations before switching reading libraries."));
    const context = g2Context("workspace-switch-check", record.controller.signal), vault = runtime.application.vaultAdapter;
    const duties = await inspectBootstrapResponsibilities(vault, context);
    if (!duties.ok || !record.current() || this._v3LocationHasReadingWork()) throw new Error(uiText("The current reading library still has unfinished operations. Inspect the original operation before switching."));
    await this._validateV3WorkspaceRecoveryRestoreHistory("switch", context, vault);
  },
  _commitV3RuntimeRetirementForLocation(record) {
    const runtime = this._v3RuntimeState;
    if (!runtime?.enabled) return;
    // A Reader or draft can be admitted while the checks await. Keep the final
    // work check adjacent to the synchronous claim and disposal.
    if (!record.current() || runtime !== record.switchRuntime || this._v3LocationHasReadingWork()) throw new Error(uiText("Save and close the current reading session and finish ongoing operations before switching reading libraries."));
    const claimed = runtime.application.readerDataService.retireForWorkspaceChange?.(g2Context("workspace-switch-check", record.controller.signal));
    if (!claimed?.ok) throw claimed?.error || new Error(uiText("Wait for the reading library operation to finish, then try again."));
    // No await between the one-way admission claim and disposal. A is still the
    // persisted association; only its inactive graph is retired, never its assets.
    this._disposeV3RuntimeBoundary();
    this._v3RuntimeState = { enabled: false, reason: "workspace-switch" };
    this._v3WorkspaceId = null;
    // Library leaves can remain mounted while the new binding is saved.
    for (const leaf of this.app.workspace.getLeavesOfType?.(LIBRARY_VIEW_TYPE) || []) {
      if (leaf.view?.plugin === this) leaf.view._disposeG2LibraryCovers?.();
    }
    record.runtime = this._v3RuntimeState;
    record.switchRuntime = null;
  },
  _v3BindingActionBusy(record = null) {
    return this._dataDisposed || configurationBlocksData(this) || this._v3RuntimeState?.enabled && this._v3RuntimeState !== record?.switchRuntime || this._v3RestoreReloadRequired
      || this._v3BindingOperation && this._v3BindingOperation !== record || this._v3LibraryCreation && this._v3LibraryCreation !== record
      || this._v3InitializationAttempt || this._v3InitializationContinuation && this._v3InitializationContinuation !== record || this._v3WorkspaceRetry
      || this._v3WorkspaceRecoveryOperation || this._v3WorkspaceRecoveryState?.checkpoint || this._v3WorkspaceRecoveryState?.invalid
      || this._v3RecoveryVolatileCheckpoint || this._v3RestoreActivation && this._v3RestoreActivation !== record || this._v3RestoreCleanup
      || v3WorkspaceRecoveryHasDrafts(this) || this._v3BackupDraftsPresent();
  },
  async _captureV3BindingAction(record) {
    record.ownsHost = captureV3ConfigurationHost(this);
    await this._v3Startup;
    await (this._settingsSaveTail || Promise.resolve());
    if (["create", "associate"].includes(record.kind) && this._v3RuntimeState?.enabled && !this._v3LocationHasReadingWork()) record.switchRuntime = this._v3RuntimeState;
    if (!record.ownsHost() || this.settings.v3DataEnabled !== true || record.controller.signal.aborted || this._v3BindingActionBusy(record)) {
      throw new Error(uiText("Finish the current reading or recovery work before changing the workspace association."));
    }
    record.expectedPin = this._v3ExpectedWorkspaceId;
    record.runtime = this._v3RuntimeState;
    record.current = () => record.ownsHost() && !record.controller.signal.aborted && this.settings.v3DataEnabled === true
      && (!record.sourceIsCurrent || record.sourceIsCurrent())
      && [this._v3BindingOperation, this._v3LibraryCreation, this._v3InitializationContinuation, this._v3RestoreActivation].includes(record)
      && this._v3ExpectedWorkspaceId === record.expectedPin && this._v3RuntimeState === record.runtime;
    const fresh = await this._readV3OperationConfiguration(record.current);
    if (!record.current()) throw new Error("workspace-action-stale");
    record.expectedBinding = workspaceBindingSnapshot(fresh);
    // A Settings choice is about the association it showed, not a newer
    // binding that may have appeared while the user was choosing a folder.
    const intent = record.locationIntent;
    if (intent && (!sameWorkspaceBinding(intent.binding, record.expectedBinding)
      || intent.kind === "switch" && intent.runtime !== record.switchRuntime
      || intent.kind !== "switch" && (record.runtime?.enabled || intent.kind === "setup" && record.expectedPin))) {
      throw new Error(uiText("The workspace association changed. Inspect it again."));
    }
    const recovery = v3WorkspaceRecoveryState(fresh);
    if (!record.expectedBinding.readable || recovery.invalid || recovery.checkpoint || configuredV3DataEnabled(fresh) !== true) {
      throw new Error(uiText("Inspect the plugin configuration and unfinished recovery before changing the workspace association."));
    }
    record.expectedSetup = workspaceSetupSnapshot(fresh);
    const setup = this._v3KnownWorkspaceSetup || record.expectedSetup;
    if (setup.kind !== "absent") {
      if (setup.kind !== "pending" || record.kind !== "continue" || setup.serialized !== record.expectedSetup.serialized
        || setup.locator.root !== record.targetRoot || setup.locator.operationId !== record.setupOperationId) throw new Error(uiText("The previous workspace setup has not settled. Inspect the original operation."));
      record.setupLocator = setup.locator;
    }
    const targetRoot = this._checkV3CandidateLocation(record.targetRoot || "ob-ebook", record.expectedBinding.root);
    Object.defineProperty(record, "targetRoot", { value: targetRoot, enumerable: true, writable: false });
    this._v3WorkspaceBinding = record.expectedBinding;
    return record;
  },
  _confirmV3BindingAction(record, titleKey, bodyKey, bodyArgs, okKey = "Confirm") {
    if (!record.current() || record.controller.signal.aborted) return Promise.resolve(false);
    return new Promise(resolve => {
      let finished = false, modal;
      const finish = accepted => {
        if (finished) return;
        finished = true; record.controller.signal.removeEventListener("abort", abort); resolve(accepted);
      };
      const abort = () => { finish(false); modal?.close(); };
      modal = new ConfirmModal(this.app, { titleKey, bodyKey, bodyArgs, okKey, cancelKey: "Cancel", workspaceAction: true, readerTheme: resolveReaderTheme(this.settings),
        associationIdentity: record.kind === "associate" && record.expectedBinding.kind === "unbound" ? record.targetWorkspaceId : undefined,
        associationIdentities: record.kind === "associate" && record.expectedBinding.kind === "bound" ? [
          { key: "Current workspace identity: {0}", workspaceId: record.expectedBinding.workspaceId },
          { key: "Selected workspace identity: {0}", workspaceId: record.targetWorkspaceId },
        ] : undefined,
        onYes: () => finish(record.current() && !record.controller.signal.aborted), onNo: () => finish(false) });
      record.controller.signal.addEventListener("abort", abort, { once: true });
      if (!record.current() || record.controller.signal.aborted) abort(); else modal.open();
    });
  },
  async _recheckV3BindingAction(record) {
    if (!record.current()) throw new Error("workspace-action-stale");
    const fresh = await this._readV3OperationConfiguration(record.current);
    if (!record.current() || !sameWorkspaceBinding(record.expectedBinding, workspaceBindingSnapshot(fresh))) {
      throw new Error(uiText("The workspace association changed. Inspect it again."));
    }
    const setup = workspaceSetupSnapshot(fresh);
    if (setup.kind === "invalid" || record.expectedSetup && (setup.present !== record.expectedSetup.present || setup.serialized !== record.expectedSetup.serialized)) throw new Error("workspace-setup-changed");
    this._checkV3CandidateLocation(record.targetRoot || "ob-ebook", record.expectedBinding.root);
    const recovery = v3WorkspaceRecoveryState(fresh);
    if (recovery.invalid || recovery.checkpoint || this._v3RecoveryVolatileCheckpoint || configuredV3DataEnabled(fresh) !== true) {
      throw new Error(uiText("An unfinished workspace recovery requires review before startup."));
    }
  },
  _inspectAndReassociateV3Workspace(sourceIsCurrent = () => true, targetRoot = this._v3WorkspaceBinding?.root || "ob-ebook", expectedWorkspaceId, onTargetRecheck, locationIntent) {
    if (this._v3BindingOperation) return this._v3BindingOperation.promise;
    const record = { kind: "associate", controller: new AbortController(), promise: null, service: null, bindingConfirmed: false, sourceIsCurrent, targetRoot, locationIntent };
    this._v3BindingOperation = record;
    record.promise = (async () => {
      let committed = false;
      const targetChanged = new Error("association-target-changed");
      const targetUnverified = new Error(uiText("Could not verify the selected reading library at {0}. Recheck it before continuing.", record.targetRoot));
      const assertCurrent = () => { if (!record.current()) throw new Error("workspace-action-stale"); };
      try {
        await this._captureV3BindingAction(record);
        const disk = expectedWorkspaceId !== undefined ? desktopWorkspaceInspection(this.app, record.targetRoot) : undefined;
        const composition = createV3CompositionInput(disk ?? runtimeWorkspaceVault(this.app, record.targetRoot), {
          kind: isMobileHost(this.app) ? "mobile" : "desktop", subscribeLifecycle: () => () => undefined,
        });
        const runtime = createV3Runtime("workspace-association-inspect", { v3DataEnabled: true }, composition);
        if (!runtime.ok || !runtime.value.enabled) throw targetUnverified;
        record.service = runtime.value.application.readerDataService;
        const context = () => g2Context("workspace-association-inspect", record.controller.signal);
        const validateTarget = async expectedId => {
          const checked = await record.service.validateExistingWorkspace(context(), expectedId);
          assertCurrent();
          if (checked?.error?.code === "security-rejected" && checked.error.cause?.kind === "workspace-marker-identity-mismatch") throw targetChanged;
          if (!checked?.ok || !isStableId(checked.value?.workspaceId)) throw targetUnverified;
          if (expectedId !== undefined && checked.value.workspaceId !== expectedId) throw targetChanged;
          return checked.value.workspaceId;
        };
        const inspectTarget = async () => {
          const inventory = await record.service.inspectBackup?.({ profile: "workspace" }, context());
          assertCurrent();
          if (!inventory?.ok || !isStableId(inventory.value?.workspaceId)) throw targetUnverified;
          if (inventory.value.workspaceId !== record.targetWorkspaceId) throw targetChanged;
          if (!inventory.value.canPackage) throw targetUnverified;
          return inventory.value;
        };
        // A complete formal tree may still belong to an unsettled restore operation.
        await this._validateV3WorkspaceRecoveryRestoreHistory("association", context(), composition.vaultAdapter);
        assertCurrent();
        // An original-library search may never authorize a different identity,
        // even if a fresh inspection now sees a complete library at that path.
        record.targetWorkspaceId = await validateTarget(locationIntent?.kind === "original" ? record.expectedBinding.workspaceId : expectedWorkspaceId);
        const inspected = await inspectTarget();
        const digest = inspected.observationDigest;
        record.verifyMarker = async () => {
          const vault = composition.vaultAdapter;
          const exact = await vault.exists(record.targetRoot, context());
          const latest = exact.ok && exact.value ? await readDesktopWorkspaceMarker(vault, context()).catch(() => null) : null;
          assertCurrent();
          if (!latest) throw targetUnverified;
          if (latest.workspaceId !== record.targetWorkspaceId) throw targetChanged;
        };
        record.verify = async () => {
          await validateTarget(record.targetWorkspaceId);
          const inventory = await inspectTarget();
          if (inventory.observationDigest !== digest) {
            throw new Error(uiText("The workspace changed during inspection. Inspect it again."));
          }
          await this._validateV3WorkspaceRecoveryRestoreHistory("association", context(), composition.vaultAdapter);
          if (!record.current()) throw new Error("workspace-action-stale");
        };
        let accepted;
        if (locationIntent?.kind === "switch") {
          if (record.targetRoot === record.expectedBinding.root || record.targetWorkspaceId === record.expectedBinding.workspaceId) {
            throw new Error(uiText("Choose a different reading library to switch."));
          }
          accepted = await this._confirmV3BindingAction(record, "Switch reading library?", V3_LIBRARY_SWITCH_CONFIRMATION,
            [record.expectedBinding.root, record.targetRoot], "Switch reading library");
        } else if (locationIntent?.kind === "original") {
          accepted = await this._confirmV3BindingAction(record, "Relink the original reading library?",
            "The library at {1} matches the saved identity at {0}. Only the association will change; no files will move. Cancel leaves the association unchanged.",
            [record.expectedBinding.root, record.targetRoot]);
        } else if (record.expectedBinding.kind === "unbound" && !record.expectedPin) {
          accepted = await this._confirmV3BindingAction(record, "Confirm existing reading library",
            "Use the reading library at {0}? Its books, notes and shelf membership will not change.", [record.targetRoot]);
        } else if (record.expectedBinding.kind === "bound") {
          accepted = await this._confirmV3BindingAction(record, "Reassociate this reading library?",
            "Change the reading library association from {0} to {1}? The books and files in both locations remain where they are. This does not recover or move the previous library. The selected library contains {2} books.",
            [record.expectedBinding.root, record.targetRoot, inspected.counts.books]);
        } else {
          accepted = await this._confirmV3BindingAction(record, "Reassociate this reading library?",
            "Change the association from {0} to {1} ({2} books). Existing books and notes are not changed. This does not recover the previous library.",
            [uiText("Unknown or unsupported association"), record.targetWorkspaceId, inspected.counts.books]);
        }
        if (!accepted) {
          // Null distinguishes an active user dismissal without becoming truthy to boolean callers.
          return record.current() && !record.controller.signal.aborted ? null : false;
        }
        await this._recheckV3BindingAction(record);
        record.bindingConfirmed = true;
        if (record.runtime?.enabled && record.targetRoot === record.expectedBinding.root && record.targetWorkspaceId === this._v3WorkspaceId) {
          await record.verify();
          return true;
        }
        await this._prepareV3RuntimeRetirementForLocation(record);
        // Keep the current library live until queued target verification and
        // the final metadata checks have both passed. The synchronous claim
        // still closes admission immediately before dispatching the save.
        await this._persistV3WorkspaceBinding(record.targetWorkspaceId, { expected: record.expectedBinding, root: record.targetRoot, authorization: record,
          current: record.current, beforeDispatch: () => this._commitV3RuntimeRetirementForLocation(record) });
        committed = true;
        if (!record.ownsHost()) return committed;
        record.expectedPin = record.targetWorkspaceId;
        this._v3ExpectedWorkspaceId = record.targetWorkspaceId;
        const ready = await this._initializeV3RuntimeBoundary({ validationOnly: true, waitForIndex: true });
        if (!this._dataDisposed && this._v3BindingOperation === record) {
          new Notice(uiText(ready ? "Workspace association saved" : "Workspace association saved; reader startup still requires attention."));
          await this._refreshV3WorkspaceBoundaryViews();
        }
        return true;
      } catch (error) {
        const fact = record.associationCommitted;
        if (record.ownsHost?.() && this._v3BindingOperation === record
          && fact?.root === record.targetRoot && fact.workspaceId === record.targetWorkspaceId
          && this._v3WorkspaceBinding?.root === fact.root && this._v3WorkspaceBinding.workspaceId === fact.workspaceId) {
          committed = true; record.expectedPin = fact.workspaceId; this._v3ExpectedWorkspaceId = fact.workspaceId;
        }
        const targetRecheck = error === targetChanged ? "changed" : error === targetUnverified ? "unverified" : undefined;
        if (!committed && targetRecheck && onTargetRecheck && record.current()) {
          onTargetRecheck(targetRecheck);
        } else if (!committed && targetRecheck === "changed" && record.current()) {
          new Notice(uiText("The reading library at {0} has changed. The current association has not changed. Recheck the selected library.", record.targetRoot));
        } else if (!this._dataDisposed && this._v3BindingOperation === record && (committed || record.current?.() !== false)) {
          new Notice(uiText(committed ? "Workspace association saved; reader startup still requires attention."
            : "Could not change the workspace association: {0}", error.message || error.code || "failed"));
        }
        return committed;
      } finally {
        record.service?.dispose?.();
        if (this._v3BindingOperation === record) this._v3BindingOperation = null;
      }
    })();
    return record.promise;
  },
  async _discoverV3ExistingWorkspaces(signal, isCurrent) {
    const assertCurrent = () => {
      if (signal.aborted || !isCurrent() || this.app.workspace.layoutReady === false) throw new Error("workspace-discovery-stale");
    };
    assertCurrent();
    const vault = this.app.vault, roots = indexedWorkspaceEvidenceRoots(vault), workspaces = [];
    let uncertain = false;
    for (const root of roots) {
      assertCurrent();
      try { workspaces.push(await this._inspectV3InitializationLocation(root, signal, true)); }
      catch { uncertain = true; }
    }
    assertCurrent();
    // New indexed evidence during the read is not a verified absence. Retry
    // against the new inventory instead of falling through to import/create.
    const after = indexedWorkspaceEvidenceRoots(vault);
    if (after.length !== roots.length || after.some((root, index) => root !== roots[index])) return { workspaces: [], uncertain: true };
    return { workspaces, uncertain };
  },
  async _inspectV3InitializationLocation(input, signal, existingOnly = false, explicitRecheck = false) {
    const root = this._checkV3CandidateLocation(input, this._v3WorkspaceBinding?.root);
    const disk = explicitRecheck ? desktopWorkspaceInspection(this.app, root) : undefined;
    const vault = disk ?? (existingOnly ? new ObsidianVaultAdapter(this.app.vault, undefined, root) : runtimeWorkspaceVault(this.app, root));
    const context = g2Context("initialization-location-inspect", signal);
    const fresh = await this.loadData(), recovery = v3WorkspaceRecoveryState(fresh);
    const setup = this._v3KnownWorkspaceSetup || workspaceSetupSnapshot(fresh);
    if (setup.kind !== "absent" || recovery.invalid || recovery.checkpoint || this._v3RecoveryVolatileCheckpoint || signal.aborted) throw new Error("workspace-setup-pending");
    if (existingOnly) {
      // Do not replace the restore UI's own selection/inspection observation.
      const history = await inspectRestoreActivations(vault, context);
      if (!history.ok || history.value.blocked || signal.aborted) throw new Error("workspace-inspection-incomplete");
    } else await this._validateV3WorkspaceRecoveryRestoreHistory("initialization-inspect", context, vault);
    const composed = createV3CompositionInput(vault, { kind: isMobileHost(this.app) ? "mobile" : "desktop", subscribeLifecycle: () => () => undefined });
    const runtime = createV3Runtime("initialization-location-inspect", { v3DataEnabled: true }, composed);
    if (!runtime.ok || !runtime.value.enabled) throw new Error("workspace-inspection-unavailable");
    const service = runtime.value.application.readerDataService;
    try {
      const existing = await service.validateExistingWorkspace(context);
      if (signal.aborted) throw new Error("initialization-inspection-stale");
      if (existing.ok) {
        const inventory = await service.inspectBackup({ profile: "workspace" }, context);
        if (!inventory.ok || !inventory.value.canPackage || inventory.value.workspaceId !== existing.value.workspaceId
          || signal.aborted) throw new Error("workspace-inspection-incomplete");
        const shelf = await service.listBooks(context);
        if (signal.aborted || !shelf.ok || shelf.value.length !== inventory.value.counts.books) throw new Error("workspace-inspection-incomplete");
        return { kind: "existing", root, workspaceId: existing.value.workspaceId, books: shelf.value.length,
          removed: shelf.value.filter(book => book.removedFromLibraryAt).length,
          ...(existingOnly && inventory.value.issues.some(issue => issue.rule === "source-missing" || issue.rule === "source-changed")
            ? { sourceIncomplete: true } : {}) };
      }
      if (existingOnly) throw new Error("workspace-inspection-incomplete");
      const empty = await logicalEmptyBootstrapTarget(vault, context), duties = await inspectBootstrapResponsibilities(vault, context);
      if (signal.aborted) throw new Error("initialization-inspection-stale");
      if (!duties.ok && duties.error.cause?.kind === "bootstrap-duty") throw new Error("workspace-setup-pending");
      if (!empty.ok && empty.error.code === "conflict") {
        // Only describe an occupied location after a successful directory read.
        // This explanation never grants permission to create or associate it.
        const entries = await vault.list(root, context);
        if (!signal.aborted && entries.ok && entries.value.length) throw new Error("workspace-location-occupied");
      }
      if (!empty.ok || !duties.ok) throw new Error("workspace-inspection-incomplete");
      return { kind: "empty", root };
    } finally { service.dispose?.(); }
  },
  _chooseV3InitializationFolder(signal) {
    return new Promise(resolve => {
      let done = false, selected = null;
      const finish = () => { if (done) return; done = true; signal.removeEventListener("abort", abort); resolve(selected); };
      const app = this.app;
      // Directory metadata is enumerated only after the explicit picker action.
      // No legacy/source bytes, no welcome-time whole-Vault discovery or probes.
      const folders = [], pending = [...(app.vault.getRoot().children || [])];
      while (pending.length) { const node = pending.shift(); if (node instanceof TFolder) { folders.push(node); pending.push(...node.children); } }
      const Picker = class extends FuzzySuggestModal {
        getItems() { return folders; }
        getItemText(folder) { return folder.path; }
        onChooseItem(folder) { selected = folder.path; finish(); }
        onClose() { super.onClose(); queueMicrotask(finish); }
      };
      const picker = new Picker(app), abort = () => { picker.close(); finish(); };
      picker.setPlaceholder(uiText("Choose a folder in the current Vault"));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort(); else picker.open();
    });
  },
  _addV3BundledSample(target, resume = undefined) {
    const previous = this._v3SampleImport, key = resume ? JSON.stringify([resume.attemptId, resume.token]) : "add";
    if (previous) return previous.target.service === target.service && previous.key === key ? previous.promise
      : Promise.resolve(errorResult("sample-busy", createDomainError("conflict", { message: "Another sample operation is still active" })));
    const record = { target, key, controller: new AbortController(), promise: null };
    this._v3SampleImport = record;
    // UI retirement revokes only navigation. The ordinary operation owns data
    // cancellation/checkpoints and is cancelled only with this plugin lifetime.
    record.promise = addBundledSample(target, g2Context("bundled-sample-add", record.controller.signal), resume)
      .finally(() => { if (this._v3SampleImport === record) this._v3SampleImport = null; });
    return record.promise;
  },
  _makeV3SampleUiHost(root, sourceIsCurrent, enterLibrary, onOpened = () => undefined, ownerDocument = typeof activeDocument === "undefined" ? window.document : activeDocument, openBackupRestore = null, inlineLibraryView = null) {
    const runtime = this._v3RuntimeState, workspaceId = this._v3WorkspaceId;
    if (!runtime?.enabled || runtime.application.vaultAdapter.workspaceRoot !== root || !workspaceId
      || this._v3WorkspaceBinding?.root !== root || this._v3WorkspaceBinding.workspaceId !== workspaceId
      || this._v3ExpectedWorkspaceId !== workspaceId) throw new Error("sample-runtime-not-ready");
    const dataCurrent = () => !this._dataDisposed && this._v3RuntimeState === runtime && this._v3WorkspaceId === workspaceId
      && this._v3ExpectedWorkspaceId === workspaceId && this._v3WorkspaceBinding?.root === root
      && this._v3WorkspaceBinding.workspaceId === workspaceId && this.settings.v3DataEnabled === true
      && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this);
    const service = runtime.application.readerDataService, refresh = captureG2LibraryRefresh(this, workspaceId, service);
    const target = Object.freeze({ root, workspaceId, service, publication: runtime.application.publicationService, isCurrent: dataCurrent,
      onLibraryChanged: bookId => { void refresh(new Set([bookId]), { registry: true }); } });
    const current = () => dataCurrent() && sourceIsCurrent();
    const choices = new Set(), verified = new Set();
    // Automatic interest starts with this process, not when its import finishes.
    // A backlink can accept a newer intent before it activates any leaf.
    const automaticRoute = this._readerUiRoute || 0, automaticBacklink = this._v3BacklinkRequest || 0;
    let opening = null, openingTarget = null, openingRoute = null, openingOwner = null, openingToken = null, opened = false;
    let accepting = null, failedReader = null, failedBookId = null;
    const closeFailedReader = () => {
      const failure = failedReader;
      failedReader = null;
      if (!failure || !dataCurrent()) return;
      const { reader, target, owner, token, switchRequest } = failure;
      // Owning a Book ID does not own every leaf displaying it. A reused leaf,
      // another switch on the same Reader, or a joined route must stay open.
      if (!reader._v3Closing && !reader._v3HostClosePromise && !reader._v3PresentationReady
        && reader._v3Token === token && reader._v3SwitchRequest === switchRequest
        && (target === reader ? this._openReaderModal === reader : owner && target.view === reader && target._v3RouteOwner === owner && !owner.retired)) {
        closeOwnedV3ReaderHost(reader);
      }
    };
    const captureAcceptingLeafRoute = () => {
      const candidate = this._v3OrdinaryOpening, owner = candidate?.target?._v3RouteOwner;
      if (!accepting || !dataCurrent() || !candidate || candidate === accepting.previous
        || candidate.bookId !== accepting.bookId || candidate.route !== accepting.route
        || candidate.route !== this._readerUiRoute || candidate.cancelled || !owner || owner.retired
        || owner.plugin !== this || owner.token !== candidate.routeToken) return;
      // Capture even if the source UI just retired: synchronous SDK observers
      // can close it before openReaderForBook returns. This grants cancellation only;
      // joining another operation never satisfies the new-route ownership test.
      opening = candidate; openingTarget = candidate.target; openingRoute = candidate.route;
      openingOwner = owner; openingToken = candidate.routeToken;
    };
    const isAcceptedActivation = leaf => {
      captureAcceptingLeafRoute();
      const owner = leaf?._v3RouteOwner;
      // SDK activity notifications can be synchronous or deferred. Exempt only
      // this process's exact newly accepted route, never an unrelated leaf/intent.
      return current() && opening && !opening.cancelled && this._v3OrdinaryOpening === opening
        && leaf === openingTarget && this._readerUiRoute === openingRoute
        && owner === openingOwner && owner?.token === openingToken && !owner.retired;
    };
    const observe = result => {
      if (current() && result.ok) {
        if (result.value.kind === "ready") verified.add(result.value.bookId);
        if (result.value.kind === "choose-existing") for (const id of result.value.bookIds) choices.add(id);
      }
      return result;
    };
    const cancelOpening = () => {
      captureAcceptingLeafRoute();
      if (opened || !opening || this._v3OrdinaryOpening !== opening || this._readerUiRoute !== openingRoute
        || opening.target !== openingTarget || failedReader?.opening === opening) return;
      const owner = openingTarget?._v3RouteOwner;
      if (openingToken && (owner !== openingOwner || owner?.token !== openingToken || owner.retired)) return;
      // Only creation confers cancellation ownership. Joining the normal
      // same-book route merely adds UI interest; closing us cannot retire it.
      opening.cancelled = true; opening.request = null;
      if (owner && owner === openingOwner && owner.token === openingToken) retireV3ReaderRoute(owner);
      if (this._v3OrdinaryOpening === opening) this._v3OrdinaryOpening = null;
      this._readerUiRoute++;
      const reader = openingTarget?.view || openingTarget;
      if (reader?.plugin === this && reader._v3BookId === opening.bookId && !reader._v3PresentationReady) closeOwnedV3ReaderHost(reader);
    };
    return {
      isCurrent: current,
      add: async resume => observe(await this._addV3BundledSample(target, resume)),
      chooseExisting: async bookId => !current() || !choices.has(bookId)
        ? errorResult("sample-choice", createDomainError("stale"))
        : observe(await adoptExistingBundledSample(target, bookId, g2Context("bundled-sample-existing"))),
      enterLibrary: async () => {
        if (!current()) return false;
        cancelOpening();
        if (await enterLibrary() === false) return false;
        closeFailedReader();
        if (failedBookId) void refresh(new Set([failedBookId]));
        return true;
      },
      refreshLibrary: async () => { if (dataCurrent()) await this._refreshV3WorkspaceBoundaryViews(); },
      openBackup: returnFocus => { if (current()) openBackupRestore?.(returnFocus); },
      onNavigationCancelled: cancel => {
        const workspace = this.app.workspace, leaf = workspace.activeLeaf;
        const ref = workspace.on("active-leaf-change", next => {
          // After a desktop handoff, returning to the source leaf also leaves
          // our route. Mobile Modal opening does not change that source leaf.
          if (!isAcceptedActivation(next) && (next !== leaf || openingOwner && next !== openingTarget)) cancel();
        });
        const hide = () => { if (ownerDocument.hidden) cancel(); }, blur = () => cancel();
        ownerDocument.addEventListener("visibilitychange", hide); ownerDocument.defaultView?.addEventListener("blur", blur);
        return () => { workspace.offref(ref); ownerDocument.removeEventListener("visibilitychange", hide); ownerDocument.defaultView?.removeEventListener("blur", blur); };
      },
      cancelOpening,
      open: async (bookId, automatic = false) => {
        if (!current() || !verified.has(bookId)) return false;
        if (automatic && ((this._readerUiRoute || 0) !== automaticRoute || (this._v3BacklinkRequest || 0) !== automaticBacklink)) {
          failedBookId = bookId; return false;
        }
        const retryFailed = failedBookId === bookId;
        const beforeOpening = this._v3OrdinaryOpening, expectedRoute = (this._readerUiRoute || 0) + 1;
        opened = false; failedBookId = bookId;
        let target;
        // Ordinary open allocates the next route before SDK callbacks. A later
        // reentrant same-book intent must never inherit this UI's cancellation.
        accepting = { bookId, previous: beforeOpening, route: expectedRoute };
        try { target = retryFailed ? this.openReaderForBook(bookId, null, null, { retryFailed }) : this.openReaderForBook(bookId); }
        finally { accepting = null; }
        const accepted = this._v3OrdinaryOpening, route = this._readerUiRoute;
        if (accepted && accepted !== beforeOpening && route === expectedRoute && accepted.bookId === bookId && accepted.target === target) {
          opening = accepted; openingTarget = target; openingRoute = route;
          openingOwner = target?._v3RouteOwner || null; openingToken = accepted.routeToken || null;
        } else if (opening !== accepted || openingTarget !== target || openingRoute !== route) {
          opening = openingTarget = openingRoute = openingOwner = openingToken = null;
        }
        if (!target) return false;
        // Activate the replacement first. Detaching the active failed leaf
        // beforehand can let SDK fallback activation cancel the new handoff.
        if (retryFailed && failedReader && target !== failedReader.target && this.app.workspace.activeLeaf !== failedReader.target) closeFailedReader();
        const routeReady = target._v3RouteReady, routeOwner = target._v3RouteOwner || null;
        const joiningReader = target.view || target, joiningSwitch = joiningReader._v3SwitchRequest;
        const reader = await routeReady;
        const request = accepted?.target === target && accepted.bookId === bookId ? accepted.request : null;
        // A deferred new host has no switch yet: its original request binds the
        // first switch (mobile has no leaf request and starts at switch 1).
        const switchRequest = joiningSwitch ?? request?.switchRequest ?? 1;
        const ownsRoute = candidate => dataCurrent() && candidate && !candidate._v3Closing && candidate._v3BookId === bookId
          && this._readerUiRoute === route && target._v3RouteReady === routeReady
          && (!routeOwner || target._v3RouteOwner === routeOwner && !routeOwner.retired)
          && !accepted?.cancelled && candidate._v3SwitchRequest === switchRequest
          && (target === candidate ? this._openReaderModal === candidate : target.view === candidate);
        const failed = () => {
          const candidate = target.view || target, loading = candidate._v3Loading;
          if (accepted && opening === accepted && openingTarget === target && openingRoute === route
            && openingOwner === routeOwner && ownsRoute(candidate) && !candidate._v3PresentationReady
            && loading?.failed && loading.reader === candidate && loading.token === candidate._v3Token) {
            failedReader = { opening: accepted, reader: candidate, target, owner: routeOwner, token: loading.token, switchRequest };
            // A mobile Reader Modal covers the original sample controls. Desktop
            // leaves can remain until an explicit Retry or Return; put the inline
            // Home controls back in view only while our failed Reader has activity.
            if (target === candidate) closeFailedReader();
            else if (current() && this.app.workspace.activeLeaf === target && inlineLibraryView
              && !inlineLibraryView._g2Closed && inlineLibraryView.leaf?.view === inlineLibraryView) {
              this.app.workspace.setActiveLeaf(inlineLibraryView.leaf, { focus: true });
            }
          }
          return false;
        };
        // Earlier route-ready consumers can publicly switch this same Reader.
        // Validate the captured route/switch before reading its mutable host task;
        // never join the replacement task and keep sample controls busy on B.
        if (!ownsRoute(reader)) return failed();
        // The accepted switch may still be flushing its predecessor at join:
        // its new token is assigned only after that flush, before route-ready.
        // Freeze the token here, after switch ownership is independently proven.
        const hostOpening = reader._v3HostOpening, hostToken = reader._v3Token;
        // Mobile layout precedes presentation; still wait the exact original H.
        await hostOpening;
        if (!ownsRoute(reader) || reader._v3HostOpening !== hostOpening || reader._v3Token !== hostToken
          || reader._v3PresentationReady?.bookId !== bookId) return failed();
        opened = true; failedBookId = null;
        if (retryFailed) void refresh(new Set([bookId]));
        // A refresh can unmount the initiating form. Dismiss only its own overlay,
        // after presentation succeeded and before that ownership is lost.
        if (current() && onOpened() === true && ownsRoute(reader) && reader.areaEl?.isConnected) {
          if (!reader.areaEl.hasAttribute("tabindex")) reader.areaEl.tabIndex = -1;
          reader.areaEl.focus({ preventScroll: true });
        }
        await this._refreshV3WorkspaceBoundaryViews();
        return true;
      },
    };
  },
  _mountV3ManualSample(parent, sourceIsCurrent, openBackupRestore, onOpened) {
    const root = this._v3WorkspaceBinding?.root;
    if (!root || !this._v3RuntimeState?.enabled) return null;
    const section = parent.createDiv("obe-initialization-settings obe-v3-sample-settings");
    section.createEl("h3", { text: uiText("Add a sample book") }); appendSampleDescription(section);
    let live = true;
    const owns = () => live && section.isConnected && sourceIsCurrent();
    const enter = async () => {
      if (!owns()) return false;
      const workspace = this.app.workspace, active = workspace.activeLeaf;
      const library = () => workspace.getLeavesOfType(LIBRARY_VIEW_TYPE).find(leaf => leaf.view.plugin === this && !leaf.view._g2Closed);
      if (await this._refreshV3WorkspaceBoundaryViews() === false || !owns() || workspace.activeLeaf !== active) return false;
      let leaf = library();
      if (leaf) await workspace.revealLeaf?.(leaf);
      else { await this.openLibrary(); leaf = library(); }
      if (!owns() || !leaf || leaf.view?.plugin !== this || leaf.view._g2Closed
        || workspace.activeLeaf !== active && workspace.activeLeaf !== leaf) return false;
      if (workspace.activeLeaf !== leaf) workspace.setActiveLeaf(leaf, { focus: true });
      if (!owns() || workspace.activeLeaf !== leaf) return false;
      onOpened?.(); // The same still-owned Settings window can cover a successful Library handoff.
      return true;
    };
    const process = mountSampleUi(section, this._makeV3SampleUiHost(root, owns, enter, onOpened, parent.ownerDocument, openBackupRestore));
    return { dispose() { if (!live) return; live = false; process.dispose(); section.remove(); } };
  },
  _mountV3InitializationUi(parent, sourceIsCurrent, options = {}) {
    let acceptedRoot = null, creationLeaf = null, childContent = null;
    const intent = options.locationIntent;
    const switching = intent?.kind === "switch", findingOriginal = intent?.kind === "original";
    const firstRead = !switching && !options.elsewhere && !options.useExisting;
    // The SDK folder picker and association confirmation own input while open.
    // Keep the originating form's drafts, not a second interactive dialog.
    const withNativeChild = async action => {
      const modal = (childContent?.isConnected ? childContent : parent).closest(".modal-container");
      const suspend = modal && !modal.hasAttribute("inert");
      if (suspend) modal.setAttribute("inert", "");
      try { return await action(); }
      finally { if (suspend) modal.removeAttribute("inert"); }
    };
    const runtimeReady = root => this._v3RuntimeState?.enabled === true && this._v3RuntimeState.application.vaultAdapter.workspaceRoot === root
      && this._v3WorkspaceBinding?.kind === "bound" && this._v3WorkspaceBinding.root === root
      && this._v3WorkspaceBinding.workspaceId === this._v3WorkspaceId && this._v3ExpectedWorkspaceId === this._v3WorkspaceId;
    const current = () => !this._dataDisposed && this.settings.v3DataEnabled === true && parent.isConnected && sourceIsCurrent()
      && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this)
      && (!acceptedRoot || runtimeReady(acceptedRoot));
    const showLibrary = async () => {
      if (!current()) return false;
      const workspace = this.app.workspace, active = workspace.activeLeaf, runtime = this._v3RuntimeState;
      const view = options.libraryView, controller = view?._g2Controller;
      // Activating a committed library can retire its inline setup form. Only that
      // exact Library leaf may finish the handoff after its form is unmounted.
      const owns = () => this._v3RuntimeState === runtime && !this._dataDisposed && this.settings.v3DataEnabled === true
        && (!acceptedRoot || runtimeReady(acceptedRoot)) && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this)
        && (view ? view.leaf.view === view && !view._g2Closed && view._g2Controller === controller && !controller?.signal.aborted : current());
      const refreshed = await this._refreshV3WorkspaceBoundaryViews();
      if (!owns() || workspace.activeLeaf !== active) return false;
      if (runtime?.enabled && refreshed === false) throw new Error("library-view-not-ready");
      let leaf = view?.leaf || workspace.getLeavesOfType(LIBRARY_VIEW_TYPE).find(item => item.view.plugin === this && !item.view._g2Closed);
      if (leaf) await workspace.revealLeaf?.(leaf);
      else { await this.openLibrary(); leaf = workspace.activeLeaf; }
      if (!owns() || (workspace.activeLeaf !== active && workspace.activeLeaf !== leaf)) return false;
      if (!leaf || leaf.view?.plugin !== this || !workspace.getLeavesOfType(LIBRARY_VIEW_TYPE).includes(leaf)) throw new Error("library-view-not-ready");
      if (workspace.activeLeaf !== leaf) workspace.setActiveLeaf(leaf, { focus: true });
      if (!owns() || workspace.activeLeaf !== leaf) return false;
      options.onNavigate?.();
      if (acceptedRoot && firstRead) {
        if (leaf.view._g2HomeSession?.route === "library") leaf.view._g2HomeUi?.showHome();
        leaf.view._g2HomeUi?.element.querySelector('[data-focus="library-entry"]')?.focus({ preventScroll: true });
      }
      return true;
    };
    const openBackupRestore = (returnFocus, onReturn, draft) => { if (current()) return options.openBackupRestore?.(returnFocus, onReturn, draft); };
    return mountInitializationUi(parent, {
      isCurrent: current, vaultName: this.app.vault.getName?.() || uiText("Current Vault"),
      onTitleChange: options.onTitleChange,
      openLayer: options.libraryView ? (title, back) => {
        const layer = current() && options.libraryView._g2HomeUi?.openFirstReadLayer(title, back);
        childContent = layer?.content; return layer || null;
      } : undefined,
      // Only explicitly rechecking a chosen location requests the desktop disk view.
      // Discovery calls the method directly and stays on the indexed view.
      inspect: async (root, signal, existingOnly) => {
        if (switching && root === intent.binding.root) throw new Error("workspace-switch-same");
        const candidate = await this._inspectV3InitializationLocation(root, signal, existingOnly || findingOriginal, existingOnly || findingOriginal);
        if (findingOriginal && candidate.workspaceId !== intent.binding.workspaceId) throw new Error("workspace-original-identity-mismatch");
        if (switching && candidate.workspaceId === intent.binding.workspaceId) throw new Error("workspace-switch-same");
        return candidate;
      },
      recheckWorkspaceBinding: firstRead ? async (owns, previouslyVerified) => {
        if (!owns() || this._v3RuntimeState?.reason !== "workspace-uninitialized") return "blocked";
        const result = await this._retryV3WorkspaceInitialization({ current: () => current() && owns(), previouslyVerified });
        if (result === null) return "none";
        const root = this._v3WorkspaceBinding?.root;
        if (!result || !root || !runtimeReady(root)) return "blocked";
        // Inline Home was refreshed in place by the retry. If the recheck came
        // from Settings, fence its explicit return to this accepted runtime.
        acceptedRoot = root;
        return "ready";
      } : undefined,
      discoverExistingWorkspaces: firstRead ? signal => {
        const runtime = this._v3RuntimeState, binding = this._v3WorkspaceBinding;
        return this._discoverV3ExistingWorkspaces(signal, () => current() && runtime?.reason === "workspace-uninitialized"
          && binding?.kind === "unbound" && this._v3RuntimeState === runtime && this._v3WorkspaceBinding === binding && !this._v3ExpectedWorkspaceId);
      } : undefined,
      discoverVaultBooks: async (root, signal) => {
        if (!current() || signal.aborted || this.app.workspace.layoutReady === false) throw new Error("initial-discovery-stale");
        return countMaintenanceVaultEpubFiles(this.app.vault, root);
      },
      discoverImportableBooks: async (root, signal) => {
        const runtime = this._v3RuntimeState, binding = this._v3WorkspaceBinding;
        const isCurrent = () => current() && !signal.aborted && this.app.workspace.layoutReady !== false
          && this._v3RuntimeState === runtime && this._v3WorkspaceBinding === binding;
        if (!isCurrent()) throw new Error("initial-discovery-stale");
        return countInitialVaultImportCandidates({ vault: this.app.vault, workspaceRoot: root, signal, isCurrent,
          concurrency: isMobileHost(this.app) ? 1 : 2 });
      },
      openVaultImport: async root => {
        if (!current() || root !== acceptedRoot || !runtimeReady(root) || this.app.workspace.activeLeaf !== creationLeaf) throw new Error("library-import-handoff-stale");
        const runtime = this._v3RuntimeState, workspace = this.app.workspace, active = workspace.activeLeaf;
        const view = options.libraryView, controller = view?._g2Controller;
        const stillBound = () => !this._dataDisposed && this._v3RuntimeState === runtime && runtimeReady(root)
          && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this);
        // Activating Home retires the inline setup form. Only its exact live view (or
        // the still-owned settings dialog) may complete the handoff, not a later library.
        const owns = () => stillBound() && (view ? view.plugin === this && !view._g2Closed
          && view._g2Controller === controller && !controller?.signal.aborted && view.leaf.view === view : current());
        if (await this._refreshV3WorkspaceBoundaryViews() === false || !owns() || workspace.activeLeaf !== active) throw new Error("library-import-handoff-stale");
        let leaf = view?.leaf || workspace.getLeavesOfType(LIBRARY_VIEW_TYPE).find(item => item.view.plugin === this && !item.view._g2Closed);
        if (leaf) await workspace.revealLeaf?.(leaf);
        else { await this.openLibrary(); leaf = workspace.activeLeaf; }
        if (!owns() || (workspace.activeLeaf !== active && workspace.activeLeaf !== leaf)) throw new Error("library-import-handoff-stale");
        if (leaf?.view?.plugin !== this || leaf.view._g2Service !== runtime.application.readerDataService
          || leaf.view._g2HomeSnapshot?.workspaceKey !== this._v3WorkspaceId || !leaf.view._g2HomeUi) throw new Error("library-import-view-not-ready");
        if (workspace.activeLeaf !== leaf) workspace.setActiveLeaf(leaf, { focus: true });
        if (!owns() || workspace.activeLeaf !== leaf) throw new Error("library-import-handoff-stale");
        options.onNavigate?.();
        if (!options.elsewhere && !options.useExisting && leaf.view._g2HomeSession?.route === "library") leaf.view._g2HomeUi.showHome();
        leaf.view._g2HomeUi.openVaultImport("library-entry"); // The original CTA is gone; close back to a real Home control.
      },
      create: async (root, owns) => {
        creationLeaf = this.app.workspace.activeLeaf;
        let record;
        const create = () => {
          const promise = this._createV3EmptyWorkspaceFromSettings(owns, root, {
            confirmed: true, navigate: false, firstRead, locationIntent: intent,
          });
          record = this._v3LibraryCreation;
          return promise;
        };
        const ready = await (switching ? withNativeChild(create) : create()), fact = record?.associationCommitted;
        const associationCommitted = ready || fact?.root === root && this._v3WorkspaceBinding?.root === root
          && this._v3WorkspaceBinding.workspaceId === fact.workspaceId;
        const usable = !!associationCommitted && runtimeReady(root);
        if (usable) acceptedRoot = root;
        return { associationCommitted: !!associationCommitted, runtimeReady: usable,
          ...(record?.confirmationDeclined ? { cancelled: true } : {}) };
      },
      associate: async (root, owns, expectedWorkspaceId) => {
        creationLeaf = this.app.workspace.activeLeaf;
        let targetRecheck;
        const result = await withNativeChild(() => this._inspectAndReassociateV3Workspace(owns, root, expectedWorkspaceId,
          reason => { targetRecheck = reason; }, intent));
        const cancelled = result === null;
        const associationCommitted = result === true;
        // M can be independently confirmed while a new responsibility refuses
        // startup. Only a usable runtime may tighten the post-success UI fence.
        const usable = associationCommitted && runtimeReady(root);
        if (usable) acceptedRoot = root;
        return { associationCommitted, runtimeReady: usable, ...(cancelled ? { cancelled: true } : targetRecheck ? { targetRecheck } : {}) };
      },
      chooseFolder: signal => withNativeChild(() => this._chooseV3InitializationFolder(signal)),
      openBackup: openBackupRestore,
      inspectOriginal: root => { if (current()) this._inspectV3InterruptedWorkspaceSetup(current, root); },
      ready: automatic => automatic && (this.app.workspace.activeLeaf !== creationLeaf || parent.ownerDocument.hidden)
        ? Promise.resolve(false) : showLibrary(),
      showRemaining: showLibrary,
      sampleHost: (root, owns) => {
        const host = this._makeV3SampleUiHost(root, () => current() && owns(), showLibrary, options.onNavigate, parent.ownerDocument, openBackupRestore, options.libraryView);
        if (this.app.workspace.activeLeaf === creationLeaf && !parent.ownerDocument.hidden) return host;
        // The write was requested, but its initiating view lost foreground during creation.
        // Do not lend a newly created sample host a fresh automatic navigation intent.
        return { ...host, open: (id, automatic) => automatic ? Promise.resolve(false) : host.open(id, false) };
      },
    }, { ...options, switchLibrary: switching, findOriginal: findingOriginal, settingsSetup: intent?.kind === "setup" });
  },
  _openV3InitializationDialog(options = {}) {
    if (this._dataDisposed || this.settings.v3DataEnabled !== true) return null;
    if (this._v3InitializationModal) return this._v3InitializationModal;
    let mounted, disposeViewport;
    // SDK back/close gestures must unwind a first-read substep just like Escape.
    // Successful handoffs and plugin teardown explicitly dismiss the outer host.
    const modal = new class extends Modal {
      close() {
        if (current() && mounted?.back?.()) return;
        super.close();
      }
      dismiss() { super.close(); }
    }(this.app), doc = modal.contentEl.ownerDocument;
    const invoker = options.returnFocus?.isConnected && options.returnFocus.ownerDocument === doc ? options.returnFocus : doc.activeElement;
    let handedOff = false;
    this._v3InitializationModal = modal;
    const current = () => this._v3InitializationModal === modal && !this._dataDisposed;
    const escape = event => {
      if (!current()) return true;
      if (isComposingKey(event) || mounted?.isComposing()) { event.stopPropagation(); return true; }
      event.preventDefault(); event.stopPropagation();
      modal.close();
      return false;
    };
    const scope = modal.scope ? new Scope(modal.scope) : null;
    if (scope) modal.scope = scope;
    const escapeBinding = scope?.register(null, "Escape", escape);
    modal.onOpen = () => {
      modal.modalEl.classList.add("obe-initialization-modal");
      if (isMobileHost(this.app)) {
        applyLibraryDialogChrome(modal, "initialization", true);
        disposeViewport = mountLibraryOverlayViewport(modal.containerEl, modal.modalEl, { inputArea: modal.contentEl });
      }
      mounted = this._mountV3InitializationUi(modal.contentEl, current, { ...options,
        onTitleChange: title => { if (current()) { setModalTitle(modal, title); modal.modalEl.setAttribute("aria-label", title); } },
        openBackupRestore: (returnFocus, onReturn, draft) => {
          if (!current() || typeof options.openBackupRestore !== "function") return;
          // Only the applied creation draft belongs to this return. The field can
          // still contain a cancelled location or an unrelated association candidate.
          const pathDraft = draft?.initialPath;
          const workspace = this.app.workspace, originLeaf = workspace.activeLeaf;
          const returnToPrior = restored => {
            if (restored) {
              const runtime = this._v3RuntimeState;
              const owns = () => !this._dataDisposed && this._v3RuntimeState === runtime && runtime?.enabled
                && runtime.application.vaultAdapter.workspaceRoot === restored.root && this._v3WorkspaceBinding?.kind === "bound"
                && this._v3WorkspaceBinding.root === restored.root && this._v3WorkspaceBinding.workspaceId === restored.workspaceId
                && this._v3WorkspaceId === restored.workspaceId && this._v3ExpectedWorkspaceId === restored.workspaceId
                && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this);
              // Publishing the recovered association rebuilds the location row and
              // retires its original button. The exact live Settings tab owns exit.
              if (draft?.initialStep !== "prior" || !owns() || workspace.activeLeaf !== originLeaf || doc.hidden
                || options.closeOriginSettings?.() !== true) return;
              invokeV3UiAction(async () => {
                if (!owns() || workspace.activeLeaf !== originLeaf) return;
                const find = () => workspace.getLeavesOfType(LIBRARY_VIEW_TYPE).find(item => item.view.plugin === this && !item.view._g2Closed);
                let leaf = find();
                if (leaf) await workspace.revealLeaf?.(leaf);
                else { await this.openLibrary(); leaf = find(); }
                if (!owns() || !leaf || find() !== leaf || workspace.activeLeaf !== originLeaf && workspace.activeLeaf !== leaf) return;
                if (workspace.activeLeaf !== leaf) workspace.setActiveLeaf(leaf, { focus: true });
                if (workspace.activeLeaf !== leaf) return;
                if (leaf.view._g2HomeSession?.route === "library") leaf.view._g2HomeUi?.showHome();
                leaf.view._g2HomeUi?.element.querySelector('[data-focus="library-entry"]')?.focus({ preventScroll: true });
              });
              return;
            }
            if (this._dataDisposed || this._v3RuntimeState?.reason !== "workspace-uninitialized") return;
            onReturn?.();
            const owner = this.app.plugins?.plugins?.["glosstrail"];
            if (draft?.initialStep !== "prior" || typeof options.closeOriginSettings !== "function"
              || this._v3InitializationModal || owner && owner !== this || !invoker?.isConnected
              || invoker.matches(":disabled, [aria-disabled='true']") || invoker.closest("[hidden], [inert]")) return;
            this._openV3InitializationDialog({ ...options,
              ...(pathDraft !== undefined ? { initialPath: pathDraft } : {}),
              initialStep: draft.initialStep, returnFocus: invoker });
          };
          // Retire this setup dialog before handing focus to its original
          // surface. Settings must not open an embedded panel behind a Modal.
          handedOff = true; modal.dismiss(); options.openBackupRestore(invoker, returnToPrior, draft);
        },
        onNavigate: () => { if (!current()) return false; handedOff = true; modal.dismiss(); options.closeOriginSettings?.(); return true; } });
      mounted.focus();
    };
    modal.onClose = () => {
      const focused = doc.activeElement, returnOwned = focused === doc.body || modal.modalEl.contains(focused);
      disposeViewport?.(); disposeViewport = null;
      mounted?.dispose(); if (escapeBinding) scope.unregister(escapeBinding);
      if (this._v3InitializationModal === modal) this._v3InitializationModal = null;
      // SDK hosts differ on whether onClose precedes DOM removal. Return after
      // removal, and never override a new focus owner or a successful navigation.
      queueMicrotask(() => {
        if (!handedOff && returnOwned && !this._dataDisposed && !this._v3InitializationModal
          && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this)
          && invoker?.isConnected && !invoker.matches(":disabled, [aria-disabled='true']") && !invoker.closest("[hidden], [inert]")
          && (doc.activeElement === doc.body || doc.activeElement === focused)) invoker.focus({ preventScroll: true });
      });
    };
    modal.contentEl.addEventListener("keydown", event => {
      if (!current()) return;
      if (event.key === "Escape") { escape(event); return; }
      if (isComposingKey(event)) return;
      if (event.key === "Tab") {
        const controls = [...modal.contentEl.querySelectorAll("input:not(:disabled),button:not(:disabled),summary")].filter(node => !node.closest("[hidden]") && (!node.closest("details") || node.closest("details").open || node.tagName === "SUMMARY"));
        const first = controls[0], last = controls.at(-1), focused = modal.contentEl.ownerDocument.activeElement;
        if (event.shiftKey && focused === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && focused === last) { event.preventDefault(); first?.focus(); }
      }
    });
    modal.open(); return modal;
  },
  _createV3EmptyWorkspaceFromSettings(sourceIsCurrent = () => true, targetRoot = NEW_LIBRARY_ROOT, { confirmed = false, navigate = true, firstRead = false, locationIntent } = {}) {
    if (this._v3LibraryCreation) return this._v3LibraryCreation.promise;
    const record = { kind: "create", controller: new AbortController(), promise: null, bindingConfirmed: false, sourceIsCurrent, targetRoot, locationIntent };
    const requireNoExistingLibrary = () => {
      if (!firstRead) return;
      if (!record.current() || record.expectedBinding.kind !== "unbound" || record.expectedPin
        || record.runtime?.reason !== "workspace-uninitialized" || this.app.workspace.layoutReady === false
        || indexedWorkspaceEvidenceRoots(this.app.vault).length) {
        throw new Error(uiText("Check for existing reading libraries again before creating a new one."));
      }
    };
    if (firstRead) record.requireNoExistingLibrary = requireNoExistingLibrary;
    this._v3LibraryCreation = record;
    record.promise = (async () => {
      try {
        await this._captureV3BindingAction(record);
        const vault = runtimeWorkspaceVault(this.app, record.targetRoot);
        const empty = await logicalEmptyBootstrapTarget(vault, g2Context("workspace-create-check", record.controller.signal));
        if (!record.current() || !empty.ok) throw new Error(uiText("A new library requires an empty target. Keep the current files and use workspace recovery."));
        requireNoExistingLibrary();
        const replace = record.expectedBinding.kind !== "unbound" || !!record.expectedPin;
        const switching = locationIntent?.kind === "switch";
        const accepted = switching
          ? await this._confirmV3BindingAction(record, "Create an empty library and switch?", V3_LIBRARY_SWITCH_CONFIRMATION,
            [record.expectedBinding.root, record.targetRoot], "Create an empty library and switch")
          : confirmed && !replace || await this._confirmV3BindingAction(record, "Create a new empty reading library?", replace
            ? "This creates a new identity and replaces the previous association only after creation succeeds. It will not recover previous books or notes. Existing nonempty data is never overwritten."
            : "Create an empty reading library here? This will not recover any previously deleted books or notes.", [], "Create");
        if (!accepted) {
          record.confirmationDeclined = switching && record.current();
          return false;
        }
        await this._recheckV3BindingAction(record);
        record.bindingConfirmed = true;
        await this._retireV3RuntimeForLocation(record);
        if (!record.current()) throw new Error("workspace-action-stale");
        record.setupLocator = Object.freeze({ version: 1, kind: "empty-workspace", root: record.targetRoot, operationId: crypto.randomUUID() });
        await this._persistV3WorkspaceSetup(record.setupLocator, record, async () => {
          const checked = await logicalEmptyBootstrapTarget(vault, g2Context("workspace-create-final", record.controller.signal));
          const duties = await inspectBootstrapResponsibilities(vault, g2Context("workspace-create-duties", record.controller.signal));
          if (!record.current() || !checked.ok || !duties.ok) throw new Error("workspace-create-target-changed");
        });
        const created = await this._initializeV3RuntimeBoundary({ createEmpty: true, bindingAuthorization: record });
        if (created && navigate && !this._dataDisposed && this._v3LibraryCreation === record) {
          await this._refreshV3WorkspaceBoundaryViews();
          if (record.current()) await this.openLibrary();
        }
        return created;
      } catch (error) {
        if (!this._dataDisposed && this._v3LibraryCreation === record) new Notice(uiText(record.associationCommitted
          ? "The reading library was created and its association saved; startup or view refresh still needs attention." : "Could not create the reading library: {0}", error.message || error.code || "failed"));
        return false;
      } finally {
        if (this._v3LibraryCreation === record) {
          this._v3LibraryCreation = null;
          if (firstRead && !this._dataDisposed && this._v3WorkspaceFailure?.phase === "setup" && record.setupLocator
            && this._v3KnownWorkspaceSetup?.locator?.operationId === record.setupLocator.operationId) {
            try { await this._refreshV3WorkspaceBoundaryViews(); }
            catch (cause) { console.error("GlossTrail: pending setup view refresh failed", cause); }
          }
        }
      }
    })();
    return record.promise;
  },
  _cancelV3UnstartedWorkspaceSetup(locator, sourceIsCurrent = () => true) {
    if (this._v3InitializationContinuation || this._v3BindingActionBusy()) return Promise.resolve(false);
    const record = { kind: "continue", cancelUnstarted: true, controller: new AbortController(), sourceIsCurrent,
      targetRoot: locator.root, setupOperationId: locator.operationId, promise: null };
    this._v3InitializationContinuation = record;
    record.promise = (async () => {
      try {
        await this._captureV3BindingAction(record);
        const vault = runtimeWorkspaceVault(this.app, record.targetRoot);
        const verifyUnstarted = async () => {
          if (!record.current()) throw new Error("workspace-setup-stale");
          const context = g2Context("workspace-setup-cancel-unstarted", record.controller.signal);
          const present = await vault.exists(record.targetRoot, context);
          const physical = this.app.vault.adapter;
          if (!present.ok || await physical.exists(record.targetRoot) !== present.value) throw new Error("workspace-setup-unknown");
          if (present.value) {
            const sdk = await vault.list(record.targetRoot, context), stat = await physical.stat(record.targetRoot), entries = await physical.list(record.targetRoot);
            if (!sdk.ok || sdk.value.length || stat?.type !== "folder" || !Array.isArray(entries.files) || !Array.isArray(entries.folders)
              || entries.files.length || entries.folders.length) throw new Error(uiText("This location contains files; the unknown setup cannot be canceled. Keep the files and inspect the original operation."));
          }
          const duties = await inspectBootstrapResponsibilities(vault, context);
          if (!duties.ok || !record.current()) throw new Error("workspace-setup-unknown");
        };
        await verifyUnstarted();
        const accepted = await this._confirmV3BindingAction(record, "取消尚未开始的阅读库设置？",
          "仅在原位置仍不存在或确认为空、且没有原操作证据时解除定位记录。不会删除任何文件，也不会改变原阅读库关联。", [], "取消设置");
        if (!accepted || !record.current()) return false;
        await this._recheckV3BindingAction(record);
        await this._persistV3WorkspaceSetup(null, record, verifyUnstarted);
        record.phase = "enabling";
        await this._initializeV3RuntimeBoundary({ validationOnly: true });
        return true;
      } catch (error) {
        if (!this._dataDisposed && this._v3InitializationContinuation === record) new Notice(uiText("Could not cancel setup: {0}", error.message || error.code || "failed"));
        return false;
      } finally {
        if (this._v3InitializationContinuation === record) this._v3InitializationContinuation = null;
        if (!this._dataDisposed) {
          try { await this._refreshV3WorkspaceBoundaryViews(); }
          catch (error) { console.error("GlossTrail: cancelled setup view refresh failed", error); }
        }
      }
    })();
    return record.promise;
  },
  async _inspectV3InterruptedWorkspaceSetup(sourceIsCurrent = () => true, targetRoot = this._v3KnownWorkspaceSetup?.locator?.root || this._v3WorkspaceBinding?.root || "ob-ebook") {
    if (this._dataDisposed || this._v3BindingActionBusy()) return false;
    this._v3InitializationChoiceModal?.close();
    const modal = new Modal(this.app), controller = new AbortController();
    modal.modalEl.classList.add("obe-v3-workspace-settings-dialog");
    this._v3InitializationChoiceModal = modal;
    const current = () => !this._dataDisposed && !controller.signal.aborted && this._v3InitializationChoiceModal === modal && sourceIsCurrent()
      && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this);
    modal.titleEl.setText(uiText("Inspect interrupted library setup"));
    const list = modal.contentEl.createDiv("obe-v3-initialization-choices");
    list.setText(uiText("Checking setup records…"));
    modal.onClose = () => { controller.abort(); if (this._v3InitializationChoiceModal === modal) this._v3InitializationChoiceModal = null; };
    modal.open();
    try {
      const vault = runtimeWorkspaceVault(this.app, targetRoot);
      const context = g2Context("workspace-setup-discovery", controller.signal);
      const roots = await vault.listJsonStagingRoots(context);
      if (!current()) return false;
      if (!roots.ok) throw roots.error;
      const candidates = [];
      for (const entry of roots.value) {
        if (!current()) return false;
        if (entry.kind !== "folder" || !entry.path.startsWith(`${targetRoot}/workspace/artifacts/`)) continue;
        const present = await vault.exists(`${entry.path}/bootstrap.json`, context);
        if (!current()) return false;
        if (!present.ok) throw present.error;
        if (!present.value) continue;
        const bytes = await vault.read(`${entry.path}/bootstrap.json`, context);
        if (!current()) return false;
        if (!bytes.ok) throw bytes.error;
        let intent;
        if (bytes.value.length <= 262144) {
          try { intent = decodeBootstrapIntent(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.value))); } catch { /* Metadata never authorizes continuation. */ }
        }
        if (intent?.mode === "empty" && intent.candidateRoot === entry.path) candidates.push({ root: entry.path, workspaceId: intent.workspaceId });
      }
      if (!current()) return false;
      list.empty();
      list.createEl("p", { text: uiText("Original setup location: {0}", targetRoot) });
      if (!candidates.length) {
        list.createEl("p", { text: uiText("No verifiable interrupted setup was found. Keep the files and use workspace recovery or an empty Vault.") });
        const setup = this._v3KnownWorkspaceSetup || this._v3WorkspaceSetup;
        if (setup?.kind === "pending" && setup.locator.root === targetRoot) {
          const cancel = list.createEl("button", { cls: "obe-setup-btn obe-v3-cancel-unstarted-setup", text: uiText("Cancel setup that has not started") });
          cancel.type = "button";
          cancel.addEventListener("click", () => {
            if (!current() || cancel.disabled) return;
            cancel.disabled = true; modal.close();
            invokeV3UiAction(() => this._cancelV3UnstartedWorkspaceSetup(setup.locator, sourceIsCurrent));
          });
        }
      }
      for (const candidate of candidates) {
        const choose = list.createEl("button", { cls: "obe-setup-btn obe-v3-initialization-choice", text: `${candidate.root} · ${candidate.workspaceId}` });
        choose.type = "button";
        choose.addEventListener("click", () => {
          if (!current() || choose.disabled) return;
          choose.disabled = true; modal.close();
          invokeV3UiAction(() => this._continueV3WorkspaceInitialization(g2Context("workspace-init-continue"), candidate.root, sourceIsCurrent));
        });
      }
      return true;
    } catch (error) {
      if (current()) list.setText(uiText("Could not inspect setup records: {0}", error.message || error.code || "failed"));
      return false;
    }
  },
  _showV3WorkspaceStartElsewhere() {
    this._v3BindingHelpModal?.close();
    const modal = new Modal(this.app);
    this._v3BindingHelpModal = modal;
    modal.modalEl.classList.add("obe-v3-workspace-settings-dialog");
    modal.titleEl.setText(uiText("Keep the current Vault and start in an empty Vault"));
    for (const key of ["Pause the relevant sync and other devices before recovery. Keep the original Vault unchanged.",
      "Use Obsidian's Vault management to open a new empty Vault, then enable this plugin and create a library or restore a verified backup.",
      "To continue in this Vault, first back up and isolate the damaged files outside the app, then check the empty target again. This plugin does not move or delete unknown files.",
      "A lost library cannot be recovered without its original files or a backup. You can still explicitly create a new empty library."]) {
      modal.contentEl.createEl("p", { text: uiText(key) });
    }
    const close = modal.contentEl.createEl("button", { text: uiText("Close") });
    close.addEventListener("click", () => modal.close());
    modal.onClose = () => { if (this._v3BindingHelpModal === modal) this._v3BindingHelpModal = null; };
    modal.open();
  },
  async _checkV3BackupRestoreTarget(context, activation = null, targetRoot = activation?.targetRoot || this._v3WorkspaceBinding?.root || "ob-ebook") {
    const paths = createWorkspacePaths(targetRoot), ownsHost = captureV3ConfigurationHost(this);
    const cancelled = () => {
      return !context?.signal || context.signal.aborted || !ownsHost()
        || activation?.current && !activation.current();
    };
    const pinBlocked = () => {
      const binding = activation?.expectedBinding || this._v3WorkspaceBinding || workspaceBindingSnapshot(null);
      const confirmed = activation && this._v3RestoreActivation === activation && activation.bindingConfirmed === true
        && isStableId(activation.targetWorkspaceId) && activation.current?.();
      return this._v3ExpectedWorkspaceId && !(confirmed || binding.kind === "bound" && binding.workspaceId === this._v3ExpectedWorkspaceId
        || binding.kind === "invalid" && binding.readable);
    };
    const busy = () => this._v3RuntimeState?.enabled || pinBlocked() || this._v3WorkspaceId || this._v3BindingOperation
      || this._v3WorkspaceRecoveryState?.checkpoint || this._v3WorkspaceRecoveryState?.invalid || this._v3RecoveryVolatileCheckpoint
      || this._v3WorkspaceRecoveryOperation || this._v3LibraryCreation || this._v3InitializationAttempt || this._v3InitializationContinuation || this._v3WorkspaceRetry
      || this._v3RestoreCleanup || this._v3RestoreReloadRequired && !activation || this._v3RestoreActivation && this._v3RestoreActivation !== activation
      || this._openReaderModal || this._readerSessions?.size || this._readingDirty || this._rescueChain || this._hlFileChain
      || this._v3OrdinaryOpening || this._v3ReaderLoading?.ui?.active || v3WorkspaceRecoveryHasDrafts(this) || this._v3BackupDraftsPresent()
      || [...(this._g2Readers || [])].some((reader) => reader.plugin === this && !reader._v3Closing)
      ;
    const conflict = (occupied = false) => errorResult(context?.operationId || "restore-target", createDomainError("conflict", {
      message: "Restore requires an empty target with no active reading or recovery work",
      ...(occupied ? { cause: { kind: "restore-target-occupied" } } : {}) }));
    try {
      if (cancelled()) return errorResult(context?.operationId || "restore-target", createDomainError("cancelled"));
      if (busy()) return conflict();
      // Internal activation already owns/drains the settings queue; never await that queue from inside itself.
      if (!activation) await (this._settingsSaveTail || Promise.resolve());
      if (cancelled()) return errorResult(context.operationId, createDomainError("cancelled"));
      const fresh = await this._readV3OperationConfiguration(() => !cancelled(),
        { enabled: activation?.enabled ?? (this.settings.v3DataEnabled === true) });
      if (cancelled()) return errorResult(context.operationId, createDomainError("cancelled"));
      const recovery = v3WorkspaceRecoveryState(fresh), setup = workspaceSetupSnapshot(fresh);
      if (setup.kind !== "absent" || this._v3KnownWorkspaceSetup) return conflict();
      if (busy() || recovery.invalid || recovery.checkpoint || !workspaceBindingSnapshot(fresh).readable
        || activation?.expectedBinding && !sameWorkspaceBinding(activation.expectedBinding, workspaceBindingSnapshot(fresh))
        || fresh != null && (typeof fresh !== "object" || Array.isArray(fresh))
        || fresh?.settings != null && (typeof fresh.settings !== "object" || Array.isArray(fresh.settings))) return conflict();
      this._checkV3CandidateLocation(targetRoot, (activation?.expectedBinding || workspaceBindingSnapshot(fresh)).root);
      const vault = new ObsidianVaultAdapter(this.app.vault, undefined, targetRoot);
      const inspection = await inspectRestoreActivations(vault, context);
      if (cancelled()) return errorResult(context.operationId, createDomainError("cancelled"));
      if (!inspection.ok) return inspection;
      // Only the host-owned, explicitly selected pending settlement may inspect an occupied root.
      // Ordinary UI preflight never receives this record and must always prove an empty destination.
      if (activation?.settlement) {
        const selected = inspection.value.records.find((item) => item.root === activation.request.root && item.status === "pending");
        if (!selected || inspection.value.records.some((item) => item.root !== selected.root
          && item.status !== "settled")) return conflict();
      } else {
        if (inspection.value.blocked) return conflict();
        // The Vault index can lag sync arrivals. Prove physical emptiness too, without adopting or creating anything.
        const adapter = this.app.vault.adapter;
        if (typeof adapter?.exists !== "function" || typeof adapter.stat !== "function" || typeof adapter.list !== "function") {
          return errorResult(context.operationId, createDomainError("unsupported", { message: "Physical restore target inspection is unavailable" }));
        }
        const envelopes = new Map([
          [targetRoot, [`${targetRoot}/library`, `${targetRoot}/notes`, `${targetRoot}/workspace`]],
          [`${targetRoot}/workspace`, [`${targetRoot}/workspace/books`, `${targetRoot}/workspace/states`, paths.V3_ARTIFACTS]],
          [`${targetRoot}/library`, []], [`${targetRoot}/notes`, []],
          [`${targetRoot}/workspace/books`, []], [`${targetRoot}/workspace/states`, []],
        ]);
        // R/W/A may remain. Physical canonical roles must still be absent or genuinely empty;
        // the SDK and domain recheck below must not turn index lag into overwrite authority.
        for (const [path, allowedFolders] of envelopes) {
          const present = await adapter.exists(path);
          if (cancelled()) return errorResult(context.operationId, createDomainError("cancelled"));
          if (typeof present !== "boolean") return conflict();
          if (!present) continue;
          const stat = await adapter.stat(path);
          if (cancelled()) return errorResult(context.operationId, createDomainError("cancelled"));
          if (stat?.type === "file") return conflict(true);
          if (stat?.type !== "folder") return conflict();
          const entries = await adapter.list(path);
          if (cancelled()) return errorResult(context.operationId, createDomainError("cancelled"));
          if (!Array.isArray(entries?.files) || !Array.isArray(entries?.folders)
            || new Set(entries.folders).size !== entries.folders.length) return conflict();
          if (entries.files.length || entries.folders.some(folder => !allowedFolders.includes(folder))) return conflict(true);
          if (entries.folders.includes(paths.V3_ARTIFACTS)) {
            const support = await adapter.stat(paths.V3_ARTIFACTS);
            if (cancelled()) return errorResult(context.operationId, createDomainError("cancelled"));
            if (support?.type !== "folder") return conflict();
          }
        }
        const empty = await logicalEmptyBootstrapTarget(vault, context);
        if (cancelled()) return errorResult(context.operationId, createDomainError("cancelled"));
        if (!empty.ok) return empty;
      }
      // Physical/source checks await I/O; their success does not freeze host
      // ancestry. Keep location admission fresh for the caller's dispatch.
      this._checkV3CandidateLocation(targetRoot, (activation?.expectedBinding || workspaceBindingSnapshot(fresh)).root);
      return busy() ? conflict() : okResult(context.operationId, true);
    } catch (cause) {
      return errorResult(context?.operationId || "restore-target", createDomainError("failed", {
        message: "Restore target could not be checked; files were left unchanged", cause }));
    }
  },
  _prepareV3BackupRestoreFromSettings(request, context = g2Context("restore-stage"), onProgress, targetRoot) {
    return this._activateV3StagedRestoreFromSettings(request, context, onProgress, false, false, false, false, true, targetRoot);
  },
  _restoreV3BackupSourceFromSettings(request, context = g2Context("restore-source"), onProgress, explicitOptIn = false, targetRoot) {
    return this._activateV3StagedRestoreFromSettings(request, context, onProgress, false, explicitOptIn, true, false, false, targetRoot);
  },
  _settleV3RestoreActivationFromSettings(request, context = g2Context("restore-settle"), onProgress, explicitOptIn = false) {
    return this._activateV3StagedRestoreFromSettings(request, context, onProgress, true, explicitOptIn);
  },
  _continueV3RestoreActivationFromSettings(request, context = g2Context("restore-continue"), onProgress, explicitOptIn = false) {
    return this._activateV3StagedRestoreFromSettings(request, context, onProgress, true, explicitOptIn, false, true);
  },
  _confirmV3BootstrapContinuation(preview, signal, current, restore = true) {
    if (signal.aborted || !current()) return Promise.resolve(false);
    return new Promise(resolve => {
      let finished = false, modal;
      const finish = accepted => {
        if (finished) return;
        finished = true; signal.removeEventListener("abort", abort); resolve(accepted);
      };
      const abort = () => { finish(false); modal?.close(); };
      modal = new ConfirmModal(this.app, {
        titleKey: restore ? "Continue interrupted restore?" : "Continue workspace setup?",
        bodyKey: "Continue the original operation in {0} ({1}/{2} steps confirmed). Existing books and notes will not be overwritten.",
        bodyArgs: [preview.root, preview.prefix, preview.total], okKey: "Continue", cancelKey: "Cancel", workspaceAction: true,
        readerTheme: resolveReaderTheme(this.settings), onYes: () => finish(current() && !signal.aborted), onNo: () => finish(false),
      });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted || !current()) abort(); else modal.open();
    });
  },
  _activateV3StagedRestoreFromSettings(request, context = g2Context("restore-final"), onProgress, settlement = false, explicitOptIn = false, directSource = false, continuation = false, stageOnly = false, targetRoot = this._v3WorkspaceBinding?.root || "ob-ebook") {
    if (configurationBlocksData(this)) return Promise.resolve(errorResult(context?.operationId || "restore-final", createDomainError("conflict", {
      message: "请先核对可读取的配置并完成所需重新加载，再处理备份恢复。" })));
    const input = directSource ? captureBackupSourceRequest(request) : stageOnly ? captureRestoreNewRequest(request)
      : settlement ? captureRestoreActivationSettlementRequest(request) : captureRestoreActivationRequest(request);
    // Discard caller-supplied identity hints. The host supplies its own constraint below.
    const captured = input && { root: input.root, manifestSha256: input.manifestSha256 };
    if (!captured || !context?.signal) return Promise.resolve(errorResult(context?.operationId || "restore-final", createDomainError("security-rejected")));
    if (this._v3RestoreReloadRequired) return Promise.resolve(errorResult(context.operationId, createDomainError("conflict", {
      message: uiText("Reading library setting saved. Reload Obsidian to apply it.") })));
    if (this._v3RestoreActivation) return Promise.resolve(errorResult(context.operationId, createDomainError("conflict", { message: "Another restore activation is running" })));
    const source = directSource ? resolveBackupSource(captured.root, this) : null;
    if (directSource && !source) return Promise.resolve(errorResult(context.operationId, createDomainError("stale", {
      message: uiText("Select the original backup source again after restarting the plugin.") })));
    const record = { kind: "restore", controller: new AbortController(), phase: "waiting", service: null, promise: null,
      targetRoot: settlement || continuation ? artifactWorkspaceRoot(captured.root) : targetRoot,
      settlement, request: captured, source, bindingConfirmed: false, bindingSaved: false, ownsHost: captureV3ConfigurationHost(this) };
    this._v3RestoreActivation = record;
    const abort = () => record.controller.abort();
    context.signal.addEventListener("abort", abort, { once: true });
    if (context.signal.aborted) abort();
    const operation = { ...context, signal: record.controller.signal };
    const current = () => {
      return this._v3RestoreActivation === record && record.ownsHost()
        && (!record.captured || this._v3ExpectedWorkspaceId === record.expectedPin && this._v3RuntimeState === record.runtime
          && this.settings.v3DataEnabled === record.enabled)
        && (!directSource || resolveBackupSource(captured.root, this) === record.source);
    };
    record.current = () => current() && !operation.signal.aborted;
    record.promise = (async () => {
      let activated;
      try {
        await this._v3Startup;
        if (!current() || operation.signal.aborted) return errorResult(operation.operationId, createDomainError("cancelled"));
        const inspection = await this._inspectV3RestoreActivations(operation, new ObsidianVaultAdapter(this.app.vault, undefined, record.targetRoot));
        if (!inspection.ok) return inspection;
        if (!current() || operation.signal.aborted) return errorResult(operation.operationId, createDomainError("cancelled"));
        const selected = settlement ? inspection.value.records.find((item) => item.root === captured.root && item.status === "pending") : null;
        if (settlement ? !selected || inspection.value.records.some((item) => item.root !== captured.root
          && item.status !== "settled") : inspection.value.blocked) {
          return errorResult(operation.operationId, createDomainError("conflict", { message: "Existing restore activation evidence requires review before this action" }));
        }
        const needsOptIn = !stageOnly && this.settings.v3DataEnabled !== true;
        if (needsOptIn && explicitOptIn !== true || this._v3RuntimeState?.enabled || this._v3WorkspaceId || this._v3BindingOperation
          || this._v3WorkspaceRecoveryState?.checkpoint || this._v3WorkspaceRecoveryState?.invalid || this._v3RecoveryVolatileCheckpoint
          || this._v3WorkspaceRecoveryOperation || this._v3LibraryCreation || this._v3InitializationAttempt || this._v3InitializationContinuation
          || this._v3WorkspaceRetry || this._v3RestoreCleanup || v3WorkspaceRecoveryHasDrafts(this) || this._v3BackupDraftsPresent()) {
          return errorResult(operation.operationId, createDomainError("conflict", { message: "Restore requires an empty target with no active reading or recovery work" }));
        }
        await (this._settingsSaveTail || Promise.resolve());
        if (!record.current()) return errorResult(operation.operationId, createDomainError("cancelled"));
        record.expectedPin = this._v3ExpectedWorkspaceId;
        record.runtime = this._v3RuntimeState;
        record.enabled = this.settings.v3DataEnabled;
        record.captured = true;
        const before = await this._readV3OperationConfiguration(record.current, { enabled: record.enabled });
        const beforeRecovery = v3WorkspaceRecoveryState(before);
        record.expectedBinding = workspaceBindingSnapshot(before);
        if (!record.current()) return errorResult(operation.operationId, createDomainError("cancelled"));
        if (!record.expectedBinding.readable || beforeRecovery.invalid || beforeRecovery.checkpoint
          || configuredV3DataEnabled(before) !== record.enabled
          || record.expectedPin && record.expectedBinding.kind === "unbound" && !settlement) {
          return errorResult(operation.operationId, createDomainError("conflict", { message: "Plugin settings or recovery state changed; restore was not started" }));
        }
        this._checkV3CandidateLocation(record.targetRoot, record.expectedBinding.root);
        const composition = createV3CompositionInput(runtimeWorkspaceVault(this.app, record.targetRoot), {
          kind: isMobileHost(this.app) ? "mobile" : "desktop", subscribeLifecycle: () => () => undefined,
        });
        const runtime = createV3Runtime("restore-final", { v3DataEnabled: true }, composition);
        if (!runtime.ok) return runtime;
        if (!runtime.value.enabled) return errorResult(operation.operationId, createDomainError("unsupported"));
        record.service = runtime.value.application.readerDataService;
        let target;
        if (stageOnly) {
          const report = await verifyBackupPackage(composition.vaultAdapter, captured.root, operation, onProgress);
          if (!report.ok) return report;
          if (report.value.manifestSha256 === captured.manifestSha256 && report.value.manifest.profile !== "knowledge") target = report.value.manifest.workspaceId;
        } else if (directSource) {
          // This report belongs to the original live source capability, not a UI summary.
          const report = record.source.report;
          if (report.manifestSha256 === captured.manifestSha256 && report.manifest?.profile !== "knowledge") target = report.manifest?.workspaceId;
        } else if (settlement) {
          const preview = await record.service.previewRestoreActivationContinuation?.(captured, operation);
          if (preview?.ok && preview.value.root === captured.root && preview.value.manifestSha256 === captured.manifestSha256) {
            record.preview = preview.value;
            target = preview.value.workspaceId;
          } else if (continuation) return preview || errorResult(operation.operationId, createDomainError("unsupported"));
          else {
            // Old settlement protocols may have no role-continuation preview. Independently
            // verify the published workspace or original stage; a discovery row alone is not authority.
            const verified = await record.service.validateExistingWorkspace(operation);
            if (verified?.ok) {
              const inventory = await record.service.inspectBackup?.({ profile: "workspace" }, operation);
              if (inventory?.ok && inventory.value.canPackage && inventory.value.workspaceId === verified.value.workspaceId) target = verified.value.workspaceId;
            }
            if (!target && selected?.stageRoot) {
              const staged = await verifyStagedRestoreNew({ vault: composition.vaultAdapter,
                publicationService: runtime.value.application.publicationService }, selected.stageRoot, operation);
              if (staged.ok && staged.value.manifestSha256 === captured.manifestSha256) target = staged.value.manifest.workspaceId;
            }
          }
        } else {
          const staged = await verifyStagedRestoreNew({ vault: composition.vaultAdapter,
            publicationService: runtime.value.application.publicationService }, captured.root, operation);
          if (!staged.ok) return staged;
          if (staged.value.manifestSha256 === captured.manifestSha256) target = staged.value.manifest.workspaceId;
        }
        if (!record.current()) return errorResult(operation.operationId, createDomainError("cancelled"));
        if (!isStableId(target)) return errorResult(operation.operationId, createDomainError("conflict", { message: "The selected restore identity could not be verified; files were left unchanged" }));
        record.targetWorkspaceId = target;
        const replace = record.expectedBinding.kind === "invalid" || record.expectedBinding.kind === "bound" && record.expectedBinding.workspaceId !== target
          || record.expectedPin && record.expectedPin !== target;
        if (replace) {
          const previous = record.expectedBinding.kind === "bound" ? record.expectedBinding.workspaceId : record.expectedPin || uiText("Unknown or unsupported association");
          const accepted = await this._confirmV3BindingAction(record, stageOnly ? "Prepare a recovery copy for another workspace?" : "Restore and replace the previous workspace association?",
            stageOnly ? "Prepare a recovery copy of workspace {1}. The current association {0} is kept. Activation will require another confirmation."
              : "Restore workspace {1} from the selected backup, then change the association from {0} to {1}. This does not recover workspace {0}. Existing nonempty data is never overwritten.",
            [previous, target], stageOnly ? "Prepare recovery copy" : "Restore");
          if (!accepted || !record.current()) return errorResult(operation.operationId, createDomainError("cancelled"));
        }
        record.bindingConfirmed = true;
        this._v3WorkspaceBinding = record.expectedBinding;
        await (this._settingsSaveTail || Promise.resolve());
        const admitted = await this._checkV3BackupRestoreTarget(operation, record);
        if (!admitted.ok) return admitted;
        if (needsOptIn) {
          const persist = (this._settingsSaveTail || Promise.resolve()).then(async () => {
            // Read within queue admission, then recheck immediately before changing this instance's data mode.
            let fresh = await this._readV3OperationConfiguration(record.current, { enabled: false });
            if (!current() || operation.signal.aborted) return errorResult(operation.operationId, createDomainError("cancelled"));
            const recovery = v3WorkspaceRecoveryState(fresh);
            if (recovery.invalid || recovery.checkpoint || !sameWorkspaceBinding(record.expectedBinding, workspaceBindingSnapshot(fresh))
              || fresh != null && (typeof fresh !== "object" || Array.isArray(fresh))
              || fresh?.settings != null && (typeof fresh.settings !== "object" || Array.isArray(fresh.settings))) {
              return errorResult(operation.operationId, createDomainError("conflict", { message: "Plugin settings or recovery state changed; restore was not started" }));
            }
            const checked = await this._checkV3BackupRestoreTarget(operation, record);
            if (!checked.ok) return checked;
            fresh = await this._readV3OperationConfiguration(record.current, { enabled: false });
            if (!record.current()) return errorResult(operation.operationId, createDomainError("cancelled"));
            const latestRecovery = v3WorkspaceRecoveryState(fresh);
            if (!sameWorkspaceBinding(record.expectedBinding, workspaceBindingSnapshot(fresh)) || latestRecovery.invalid || latestRecovery.checkpoint
              || fresh?.settings != null && (typeof fresh.settings !== "object" || Array.isArray(fresh.settings))) {
              return errorResult(operation.operationId, createDomainError("conflict", { message: "Plugin settings or recovery state changed; restore was not started" }));
            }
            this._checkV3CandidateLocation(record.targetRoot, record.expectedBinding.root);
            // Legacy registration and hydrated settings are not hot-switchable. Fence future legacy work;
            // preserve every opaque field, and require reload even if this dispatched settings write fails.
            this._v3Exclusive = true;
            this._v3RestoreReloadRequired = true;
            await this.saveData({ ...(fresh || {}), settings: { ...(fresh?.settings || {}), v3DataEnabled: true } });
            const readback = await this._readV3OperationConfiguration(record.ownsHost, { settlement: true });
            this._requireV3OperationMode(readback);
            if (readback?.settings?.v3DataEnabled !== true || !sameWorkspaceBinding(record.expectedBinding, workspaceBindingSnapshot(readback))) {
              throw new Error(uiText("Could not confirm the reading library setting. Reload Obsidian before continuing."));
            }
            if (current()) { this.settings.v3DataEnabled = true; record.enabled = true; }
            return okResult(operation.operationId, true);
          });
          this._settingsSaveTail = persist.then(() => undefined, () => undefined);
          const saved = await persist;
          if (!saved.ok) return saved;
        }
        if (!current() || operation.signal.aborted) return errorResult(operation.operationId, createDomainError("cancelled"));
        const checked = await this._checkV3BackupRestoreTarget(operation, record);
        if (!checked.ok) return checked;
        // Only the host can supply this ID: it came from the original source/stage/operation proof.
        const authorizedRequest = { root: captured.root, manifestSha256: captured.manifestSha256, expectedWorkspaceId: record.targetWorkspaceId };
        const activate = stageOnly ? (request, currentOperation, progress) => stageRestoreNew({ vault: composition.vaultAdapter,
          publicationService: runtime.value.application.publicationService, onProgress: progress }, request, currentOperation)
          : continuation ? async (_request, currentOperation, progress) => {
          const preview = { ok: true, value: record.preview };
          if (!preview.value) return errorResult(currentOperation.operationId, createDomainError("unsupported"));
          if (!current() || currentOperation.signal.aborted) return errorResult(currentOperation.operationId, createDomainError("cancelled"));
          const accepted = await this._confirmV3BootstrapContinuation(preview.value, currentOperation.signal, current);
          if (!accepted || !current() || currentOperation.signal.aborted) return errorResult(currentOperation.operationId, createDomainError("cancelled"));
          const checked = await this._checkV3BackupRestoreTarget(currentOperation, record);
          if (!checked.ok) return checked;
          return record.service.continueRestoreActivation?.(preview.value.previewId, currentOperation, progress, record.targetWorkspaceId)
            || errorResult(currentOperation.operationId, createDomainError("unsupported"));
        } : directSource ? (_request, currentOperation, progress) => {
          if (resolveBackupSource(captured.root, this) !== record.source) return Promise.resolve(errorResult(currentOperation.operationId,
            createDomainError("stale", { message: "Selected backup source changed before restore" })));
          return restoreBackupSourceNew({ vault: composition.vaultAdapter,
            publicationService: runtime.value.application.publicationService, onProgress: progress },
          record.source, captured.manifestSha256, currentOperation, record.targetWorkspaceId);
        } : settlement ? record.service.settleRestoreActivation : record.service.activateStagedRestoreNew;
        if (typeof activate !== "function") return errorResult(operation.operationId, createDomainError("unsupported"));
        if (!current() || operation.signal.aborted) return errorResult(operation.operationId, createDomainError("cancelled"));
        if (!stageOnly && this.settings.v3DataEnabled !== true) return errorResult(operation.operationId, createDomainError("conflict", {
          message: uiText("The reading library setting changed before restoring. Files were left unchanged.") }));
        this._checkV3CandidateLocation(record.targetRoot, record.expectedBinding.root);
        record.phase = "activating";
        const result = await activate.call(record.service, authorizedRequest, operation, onProgress);
        if (!result.ok) return result;
        const value = result.value;
        if (stageOnly) {
          if (value.kind !== "restore-staged" || value.manifestSha256 !== captured.manifestSha256 || value.manifest?.workspaceId !== record.targetWorkspaceId) {
            return errorResult(operation.operationId, createDomainError("partial", { message: "The recovery copy could not be confirmed; files were retained" }));
          }
          return result;
        }
        if (value.kind !== "restore-activated" || value.root !== record.targetRoot
          || (settlement ? value.evidenceRoot !== captured.root : value.stageRoot !== captured.root)
          || value.manifestSha256 !== captured.manifestSha256 || value.activated !== true || value.identityPolicy !== "preserve"
          || value.workspaceId !== record.targetWorkspaceId || value.workspaceId !== value.manifest?.workspaceId) {
          return errorResult(operation.operationId, createDomainError("partial", { message: "Restore activation result could not be confirmed; files were retained" }));
        }
        activated = value;
        record.phase = "enabling";
        let runtimeReady = false;
        if (record.current()) {
          // G3 recovery intentionally retires its service into maintenance mode. Verify through
          // a fresh inactive application instead of reopening that service or replaying recovery.
          const retiredService = record.service;
          record.service = null;
          try { retiredService.dispose?.(); }
          catch (cause) { console.error("GlossTrail: restore service cleanup failed", cause); }
          const validationComposition = createV3CompositionInput(runtimeWorkspaceVault(this.app, record.targetRoot), {
            kind: isMobileHost(this.app) ? "mobile" : "desktop", subscribeLifecycle: () => () => undefined,
          });
          const validationRuntime = createV3Runtime("restore-association-validation", { v3DataEnabled: true }, validationComposition);
          if (!validationRuntime.ok) throw validationRuntime.error;
          if (!validationRuntime.value.enabled) throw new Error("restore-verification-unavailable");
          record.service = validationRuntime.value.application.readerDataService;
          record.verify = async () => {
            const verified = await record.service.validateExistingWorkspace(operation, record.targetWorkspaceId);
            if (!record.current() || !verified?.ok || verified.value.workspaceId !== record.targetWorkspaceId) throw new Error("workspace-action-stale");
            const inventory = await record.service.inspectBackup?.({ profile: "workspace" }, operation);
            if (!record.current() || !inventory?.ok || !inventory.value.canPackage || inventory.value.workspaceId !== record.targetWorkspaceId) {
              throw new Error(uiText("The restored reading library could not be verified; restored files were retained."));
            }
          };
          // Also persist for flag-off/reload paths. A verified receipt is not a durable association.
          await this._persistV3WorkspaceBinding(value.workspaceId, { expected: record.expectedBinding, root: record.targetRoot, authorization: record, current: record.current });
          record.bindingSaved = true;
          record.expectedPin = value.workspaceId;
          this._v3ExpectedWorkspaceId = value.workspaceId;
          if (this.settings.v3DataEnabled === true && !this._v3RestoreReloadRequired && !operation.signal.aborted) {
            runtimeReady = await this._initializeV3RuntimeBoundary({ validationOnly: true, bindingAuthorization: record });
            if (current() && !operation.signal.aborted) runtimeReady = (await this._refreshV3WorkspaceBoundaryViews()) !== false && runtimeReady;
            else runtimeReady = false;
          }
        }
        runtimeReady = current() && !operation.signal.aborted && runtimeReady;
        return okResult(operation.operationId, { ...activated, runtimeReady, associationPending: !record.bindingSaved,
          runtimeRequiresReload: this._v3RestoreReloadRequired === true,
          runtimeError: !record.bindingSaved ? uiText("Files were restored, but the workspace association is pending. Inspect and reassociate this library; do not restore the backup again.")
            : this._v3RestoreReloadRequired ? uiText("Fully quit and reopen Obsidian to read the restored library")
            : runtimeReady ? "" : this._v3WorkspaceFailure?.error?.message || uiText("The restored reading library could not be enabled; restored files were retained.") });
      } catch (cause) {
        // A late refusal may follow M readback. Preserve that confirmed fact and
        // its pin without enabling through the newly observed responsibility.
        const fact = record.associationCommitted;
        if (record.ownsHost() && this._v3RestoreActivation === record && fact?.root === record.targetRoot && fact.workspaceId === record.targetWorkspaceId
          && this._v3WorkspaceBinding?.root === fact.root && this._v3WorkspaceBinding.workspaceId === fact.workspaceId) {
          record.bindingSaved = true; record.expectedPin = fact.workspaceId; this._v3ExpectedWorkspaceId = fact.workspaceId;
        }
        // A runtime/view failure cannot undo committed restore data or authorize copying it again.
        if (activated) return okResult(operation.operationId, { ...activated, runtimeReady: false, associationPending: !record.bindingSaved,
          runtimeRequiresReload: this._v3RestoreReloadRequired === true,
          runtimeError: uiText(record.bindingSaved ? "The restored reading library could not be enabled; restored files were retained."
            : "Files were restored, but the workspace association is pending. Inspect and reassociate this library; do not restore the backup again.") });
        return errorResult(operation.operationId, createDomainError("failed", { message: this._v3RestoreReloadRequired
          ? uiText("Could not confirm the reading library setting or the restore. Reload Obsidian before continuing. Any new files were kept.")
          : "Restore activation failed; any new files were retained", cause }));
      } finally {
        context.signal.removeEventListener("abort", abort);
        try { record.service?.dispose?.(); }
        catch (cause) { console.error("GlossTrail: restore service cleanup failed", cause); }
        if (this._v3RestoreActivation === record) this._v3RestoreActivation = null;
      }
    })();
    return record.promise;
  },
  _retryV3WorkspaceInitialization(firstReadRetry = null) {
    if (this._v3RestoreReloadRequired || this._v3ConfigurationReloadRequired) {
      if (!this._dataDisposed) new Notice(uiText("Reading library setting saved. Reload Obsidian to apply it."));
      return Promise.resolve(false);
    }
    if (this._dataDisposed || !initializationUiAvailable(this) || this._v3WorkspaceRecoveryOperation?.busy || this._v3RestoreActivation) return Promise.resolve(false);
    if (this._v3RuntimeState?.enabled) return Promise.resolve(true);
    if (this._v3WorkspaceRetry) return this._v3WorkspaceRetry;
    const retry = (async () => {
      // Startup can still be waiting for layout. Recovery never creates a second initializer beside it.
      try { await this._v3Startup; }
      catch { /* The startup handler already records the original failure. Revalidate, never initialize. */ }
      const current = () => !this._dataDisposed && initializationUiAvailable(this)
        && (!firstReadRetry || firstReadRetry.current())
        && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this);
      if (!current()) return false;
      const coldUnknownMode = !!this._v3ConfigurationLoadFailure && this.settings.v3DataEnabled !== true;
      if (coldUnknownMode) {
        // No data mode was admitted at startup. Read the repaired settings, but
        // never hot-hydrate legacy if the repaired configuration disables V3.
        await this.loadAll();
        const activeOwner = this.app.plugins?.plugins?.["glosstrail"];
        if (this._dataDisposed || activeOwner && activeOwner !== this) return false;
        if (!this._v3ConfigurationLoadFailure && this.settings.v3DataEnabled !== true) this._configurationNeedsReload();
      } else {
        await (this._settingsSaveTail || Promise.resolve());
        if (!current()) return false;
        try {
          const fresh = await this.loadData();
          if (!current()) return false;
          if (!readablePluginConfiguration(fresh)) throw new Error("invalid-plugin-configuration");
          const observedBinding = workspaceBindingSnapshot(fresh), observedSetup = workspaceSetupSnapshot(fresh);
          if (firstReadRetry && observedBinding.kind === "unbound" && this._v3WorkspaceBinding?.kind === "unbound"
            && !this._v3ExpectedWorkspaceId && observedSetup.kind === "absent" && !this._v3KnownWorkspaceSetup
            && !this._v3RecoveryVolatileCheckpoint && !this._v3WorkspaceRecoveryState?.checkpoint && !this._v3WorkspaceRecoveryState?.invalid
            && configuredV3DataEnabled(fresh) === true) {
            const recovery = v3WorkspaceRecoveryState(fresh);
            // No new control facts; return to read-only discovery, not the
            // default runtime startup path that could otherwise auto-bind.
            if (!recovery.invalid && !recovery.checkpoint) return null;
          }
          this._v3ConfigurationLoadFailure = null;
          // Publish only observed control facts. Keep a confirmed identity pin
          // and known setup/recovery duties; disappearance is not settlement.
          this._v3WorkspaceBinding = observedBinding;
          this._v3WorkspaceSetup = observedSetup;
          if (this._v3WorkspaceSetup.kind === "pending" && !this._v3KnownWorkspaceSetup) this._v3KnownWorkspaceSetup = this._v3WorkspaceSetup;
          if (this._v3WorkspaceBinding.kind === "bound" && !this._v3ExpectedWorkspaceId) this._v3ExpectedWorkspaceId = this._v3WorkspaceBinding.workspaceId;
          this._observeV3WorkspaceRecoveryState(fresh);
          if (configuredV3DataEnabled(fresh) !== true) this._configurationNeedsReload();
        } catch (cause) {
          if (!current()) return false;
          this._configurationUnavailable(cause);
        }
      }
      if (!current()) return false;
      if (configurationBlocksData(this)) { await this._refreshV3WorkspaceBoundaryViews(); return false; }
      const waitForIndex = !firstReadRetry && !coldUnknownMode
        && this._v3WorkspaceFailure?.error?.cause?.kind === "workspace-index-not-current";
      const recovered = await this._initializeV3RuntimeBoundary({ validationOnly: !coldUnknownMode,
        firstReadRetry: firstReadRetry ? { current, previouslyVerified: firstReadRetry.previouslyVerified } : null,
        ...(waitForIndex ? { waitForIndex } : {}) });
      // Refresh existing leaves in place. The retry does not own reveal/focus,
      // and a retired first-read surface cannot publish a delayed refresh.
      if (current()) await this._refreshV3WorkspaceBoundaryViews();
      return recovered;
    })();
    this._v3WorkspaceRetry = retry;
    const release = () => { if (this._v3WorkspaceRetry === retry) this._v3WorkspaceRetry = null; };
    void retry.then(release, release);
    return retry;
  },
  async _refreshV3WorkspaceBoundaryViews() {
    const owner = this.app.plugins?.plugins?.["glosstrail"];
    if (this._dataDisposed || !initializationUiAvailable(this) || (owner && owner !== this)) return false;
    let refreshed = true;
    for (const leaf of this.app.workspace.getLeavesOfType?.(LIBRARY_VIEW_TYPE) || []) {
      const view = leaf.view, controller = view?._g2Controller;
      if (view?.plugin !== this || !view._g2LibraryUi || !controller || controller.signal.aborted || view._g2Closed) continue;
      const isCurrent = () => view.plugin === this && view._g2Controller === controller && !controller.signal.aborted
        && !view._g2Closed && !this._dataDisposed && initializationUiAvailable(this)
        && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this);
      if (this._v3RuntimeState?.enabled) {
        if (view._g2Service !== this._v3RuntimeState.application.readerDataService) {
          try { await view._activateG2Library(isCurrent); }
          catch (error) {
            refreshed = false;
            if (isCurrent()) view._showG2LibraryState("error", uiText("Could not refresh the recovered library"));
            console.error("GlossTrail: recovered Library refresh failed", error);
          }
        }
        if (isCurrent() && (view._g2Service !== this._v3RuntimeState.application.readerDataService || view._g2LibraryState?.kind === "error")) refreshed = false;
      } else if (isCurrent()) {
        refreshed = false;
        view._showG2LibraryState("error", uiText("Workspace unavailable: {0}",
          this._v3WorkspaceFailure?.error?.message || this._v3WorkspaceFailure?.error?.code || "unknown"));
      }
    }
    this._v3WorkspaceSettingsLocation?.refresh();
    this._v3WorkspaceSettingsState?.refresh();
    return refreshed;
  },
  openReaderForBook(bookId, backlinkRequest = null, uiSource = null, { retryFailed = false } = {}) {
    if (this._dataDisposed || this.settings.v3DataEnabled !== true || !this._v3RuntimeState?.enabled) {
      new Notice(uiText("Reader unavailable"));
      return;
    }
    const mobile = isMobileHost(this.app);
    const loading = this._v3ReaderLoading;
    const loadingReader = loading?.reader || loading?.predecessor;
    // A sample retry may have joined (but cannot detach) someone else's failed
    // Reader. A settled failure is not an in-flight open to deduplicate against.
    const settledFailure = retryFailed && loading?.failed && loading.hostSettled && loading.bookId === bookId;
    if (!backlinkRequest && loading?.bookId === bookId && loadingReader && v3ReaderLoadingIsCurrent(loading)
      && !settledFailure && !loadingReader._v3Closing && !loadingReader._v3HostClosePromise
      && (!loading.hostSettled || loading.failed && !loading.retryable)) {
      return mobile ? loadingReader : loadingReader.leaf;
    }
    const canRecordRoute = this._dataDisposed !== true && this.settings.v3DataEnabled === true
      && this._v3RuntimeState?.enabled === true;
    const pending = this._v3OrdinaryOpening;
    if (!backlinkRequest && pending?.bookId === bookId) {
      const reader = mobile ? pending.target : pending.target.view;
      const current = mobile ? this._openReaderModal === reader
        : reader?.getViewType?.() === V3_VIEW_TYPE && (!reader.plugin || reader.plugin === this);
      const presented = reader?._v3PresentationReady;
      const ready = presented?.bookId === bookId && presented.session === reader?._v3Session
        && presented.hostToken === reader?._v3Token && presented.session?.isCurrent(presented.generation);
      if (current && !reader?._v3Closing && !ready && !(settledFailure && loading.target === pending.target)) return pending.target;
    }
    const source = uiSource || this._openReaderModal?._readerUiSource || captureV3ReaderSource(this);
    this._readerUiRoute = (this._readerUiRoute || 0) + 1;
    if (!backlinkRequest) {
      this._v3BacklinkRequest = (this._v3BacklinkRequest || 0) + 1;
      disposeV3ReaderLoading(this._v3ReaderLoading);
    }
    if (canRecordRoute) recordV3Diagnostic(this, { phase: "reader-load-result", code: "started",
      operation: "v3-route", bookId });
    if (mobile) {
      const previous = this._openReaderModal;
      // Ordinary opening must not mistake a failed same-book Session for a ready UI.
      if (backlinkRequest && previous?._v3BookId === bookId && previous._v3Session?.currentBookId === bookId
        && previous._v3PresentationReady?.session === previous._v3Session
        && !previous._v3Closing && !previous._v3HostClosePromise) {
        if (canRecordRoute && this._openReaderModal === previous && !previous._v3Closing) {
          recordV3Diagnostic(this, { phase: "reader-load-result", code: "reused", operation: "v3-route", bookId });
        }
        return previous;
      }
      const reader = new V3MobileReaderModal(this.app, this, null, bookId);
      reader._readerUiSource = source;
      if (backlinkRequest) reader._v3PendingBacklink = backlinkRequest;
      // Modal.open is void; the existing layout settlement, not the SDK return, owns readiness.
      reader._v3RouteReady = new Promise((resolve) => { reader._v3ResolveRouteReady = resolve; });
      if (!backlinkRequest) {
        const opening = { bookId, target: reader };
        this._v3OrdinaryOpening = opening;
        void reader._v3RouteReady.then(async () => {
          await reader._v3HostOpening;
          if (this._v3OrdinaryOpening === opening) this._v3OrdinaryOpening = null;
        }).catch((error) => console.error("GlossTrail: ordinary opening settlement failed", error));
      }
      const predecessor = previous?._v3Session, predecessorBookId = predecessor?.currentBookId;
      const publish = () => {
        // This observation does not join an in-flight application or settle its responsibility.
        if (predecessor?.hasUnsettledBookResponsibility(predecessorBookId)) {
          setV3ReaderStatus(previous, "Could not close the book: pending changes were not saved. Retry or continue reading.");
          reader._v3ResolveRouteReady?.(null); return;
        }
        // Closing fences data, but only SDK close hides the previous Modal.
        previous?.close();
        this._g2Readers.add(reader);
        this._openReaderModal = reader;
        adoptV3ReaderLoading(reader, bookId, reader._v3SwitchRequest, false, uiSource);
        if (canRecordRoute && this._openReaderModal === reader) {
          recordV3Diagnostic(this, { phase: "reader-load-result", code: "started", operation: "v3-modal-open", bookId });
        }
        try { reader.open(); }
        catch (error) { failV3ReaderOpening(reader, error, () => resolveV3ReaderLayout(reader, null)); }
      };
      const highlightDrain = predecessor?.hasPendingHighlightActions
        ? predecessor.flushPendingWrites(g2Context("v3-modal-switch-highlight-flush")) : null;
      if (predecessor?.supportsBufferedWrites && (highlightDrain || predecessor.pendingWrites.length || previous._v3BufferedPositionCommits?.size
        || !v3PositionAttemptSettled(previous._v3PositionAttempt))) {
        const route = this._readerUiRoute;
        previous._readerUi?.setClosing(true);
        const prepared = (async () => {
          try {
            await previous._v3PendingPositionSaves;
            const highlightResult = highlightDrain && await highlightDrain;
            const flushed = highlightResult?.ok === false ? highlightResult : await predecessor.flushReadingState(g2Context("v3-modal-switch-flush"));
            if (this._dataDisposed || this._readerUiRoute !== route || this._openReaderModal !== previous) {
              reader._v3ResolveRouteReady?.(null); return;
            }
            if (!flushed.ok || predecessor.hasPendingHighlightActions || predecessor.pendingWrites.length || predecessor.readingStateDraft) {
              setV3ReaderStatus(previous, "Could not close the book: pending changes were not saved. Retry or continue reading.");
              reader._v3ResolveRouteReady?.(null); return;
            }
            publish();
            await reader._v3RouteReady;
          } catch (error) {
            console.error("GlossTrail: buffered book switch failed", error);
            reader._v3ResolveRouteReady?.(null);
          } finally {
            if (this._openReaderModal === previous && !previous._v3Closing) previous._readerUi?.setClosing(false);
          }
        })();
        reader._v3HostOpening = prepared;
      } else publish();
      return reader;
    }
    const leaf = (backlinkRequest && this.app.workspace.getLeavesOfType(V3_VIEW_TYPE).find((item) => item.view._v3BookId === bookId
      && item.view._v3PresentationReady?.session === item.view._v3Session && !!item.view._v3Session
      && !item.view._v3Closing && !item.view._v3HostClosePromise))
      || this.app.workspace.getLeaf("tab");
    if (source?.leaf !== leaf) leaf._readerUiSource = source;
    if (backlinkRequest) leaf._v3PendingBacklink = backlinkRequest;
    const ordinaryRoute = backlinkRequest ? null : beginV3OrdinaryLeafRoute(this, leaf, bookId, true, uiSource);
    const opening = ordinaryRoute?.opening || null;
    const backlinkOpening = backlinkRequest ? { bookId, target: leaf, plugin: this, backlinkRequest,
      runtime: this._v3RuntimeState, application: this._v3RuntimeState?.application,
      service: this._v3RuntimeState?.application?.readerDataService } : null;
    const linkState = backlinkRequest ? { bookId, workspaceId: backlinkRequest.workspaceId,
      _v3BacklinkRoute: backlinkRequest.id } : null;
    const routeOwner = ordinaryRoute?.owner || { token: Symbol("v3-reader-route"), plugin: this, leaf,
      kind: "backlink", promise: Promise.resolve(null), retired: false };
    if (backlinkOpening) {
      backlinkOpening.routeToken = routeOwner.token;
      leaf._v3RouteOwner = routeOwner;
      leaf._v3RouteReady = routeOwner.promise;
      leaf._v3BacklinkOpening = backlinkOpening;
    }
    const backlinkIsCurrent = () => !this._dataDisposed && this.settings.v3DataEnabled === true
      && this._v3RuntimeState?.enabled === true && backlinkRequest?.id === this._v3BacklinkRequest
      && leaf._v3BacklinkOpening === backlinkOpening;
    const ordinaryIsCurrent = () => !!opening && !this._dataDisposed && this.settings.v3DataEnabled === true
      && this._v3RuntimeState?.enabled === true && !opening.cancelled && this._v3OrdinaryOpening === opening
      && this._readerUiRoute === opening.route && leaf._v3RouteOwner === routeOwner && !routeOwner.retired;
    const failBacklinkRoute = (error) => {
      const request = backlinkOpening.request;
      if (request) {
        const settle = () => resolveV3ReaderLayout(request.reader, null, request.resolveLayout, request.resolveRoute);
        if (!backlinkIsCurrent()) { settle(); return; }
        // Loader rejection belongs to its captured operation, never the latest view or resolver.
        failV3ReaderOpening(request.reader, error, settle, { opening: backlinkOpening, request });
      } else if (backlinkIsCurrent()) {
        console.error("GlossTrail: V3 reader route failed", error);
        new Notice(uiText("Could not display book safely"));
      }
    };
    let routeReady;
    try {
      const setting = leaf.setViewState({ type: V3_VIEW_TYPE,
        state: opening ? { bookId, _v3OpeningRoute: opening.route } : linkState, active: false });
      // Ordinary open owns activation now, not after slow setState/layout work.
      // An async active:true SDK request or later reveal can otherwise override
      // a Markdown/other-leaf choice made while this Reader is still opening.
      if (ordinaryIsCurrent()) this.app.workspace.setActiveLeaf(leaf, { focus: true });
      routeReady = setting.then(async () => {
        if (backlinkOpening) {
          let request = backlinkOpening.request;
          if (!backlinkIsCurrent() || (leaf.view?.plugin && leaf.view.plugin !== this)
            || (request && !v3BacklinkRequestOwnsHost(backlinkOpening, request))) return null;
          // Background DeferredViews must load without stealing focus; locator success owns reveal.
          if (typeof leaf.loadIfDeferred === "function") await leaf.loadIfDeferred();
          if (request && backlinkOpening.request !== request) return null;
          // A lazy view binds during loading; an existing binding may not adopt a replacement.
          request = request || backlinkOpening.request;
          if (!backlinkIsCurrent() || !v3BacklinkRequestOwnsHost(backlinkOpening, request)) return null;
          const reader = request.reader;
          if (leaf.view !== reader || reader.getViewType?.() !== V3_VIEW_TYPE
            || reader._v3BookId !== bookId || reader._v3Closing) return null;
          const deferred = reader._v3DeferredOpening;
          if (deferred) {
            if (deferred.opening !== backlinkOpening || deferred.bookId !== bookId
              || deferred.switchRequest !== request.switchRequest || deferred.token !== request.token
              || deferred.layout !== request.layout || reader._v3Session) return null;
            // Authorize one exact recovery before setState; unrelated switches cannot rebind the route.
            backlinkOpening.resume = request;
            reader._v3DeferredOpening = null;
            try { await reader.setState(linkState); }
            finally { backlinkOpening.resume = null; }
            const resumed = backlinkOpening.request;
            if (resumed === request || resumed?.reader !== reader
              || resumed.switchRequest !== request.switchRequest + 1) return null;
            request = resumed;
          }
          if (!backlinkIsCurrent() || !v3BacklinkRequestOwnsHost(backlinkOpening, request)) return null;
          const layout = await request.layout;
          if (!backlinkIsCurrent() || !v3BacklinkRequestOwnsHost(backlinkOpening, request)
            || leaf.view !== reader || reader._v3BookId !== bookId || reader._v3Closing
            || !layout || layout.bookId !== bookId || layout.session !== reader._v3Session
            || layout.hostToken !== request.token) return null;
          return reader;
        }
        // A backlink still reveals only after its current request has resolved.
        if (opening) {
          if (!ordinaryIsCurrent() || (leaf.view.plugin && leaf.view.plugin !== this)) return null;
          // Load a DeferredView without reclaiming activity from a newer choice.
          // The accepted ordinary route already activated this leaf synchronously.
          if (typeof leaf.loadIfDeferred === "function") await leaf.loadIfDeferred();
          const reader = leaf.view;
          if (!ordinaryIsCurrent() || reader.plugin !== this || reader._v3BookId !== bookId
            || reader._v3Closing || reader._v3HostClosePromise) return null;
          const deferred = reader._v3DeferredOpening;
          if (deferred?.opening === opening && deferred.bookId === bookId
            && deferred.switchRequest === reader._v3SwitchRequest && deferred.token === reader._v3Token
            && deferred.layout === reader._v3LayoutReady && !reader._v3Session) {
            // Consume before await: only the exact ownership-deferred ordinary request may resume.
            reader._v3DeferredOpening = null;
            await reader.setState({ bookId, _v3OpeningRoute: opening.route });
          }
          const layout = await reader._v3LayoutReady;
          if (!ordinaryIsCurrent() || leaf.view !== reader || reader._v3Closing || reader._v3HostClosePromise
            || !layout || layout.bookId !== bookId || layout.session !== reader._v3Session
            || layout.hostToken !== reader._v3Token || !layout.session.isCurrent(layout.generation)) return null;
        }
        return leaf.view;
      }).catch((error) => {
        if (backlinkOpening) { failBacklinkRoute(error); return null; }
        if (opening && !ordinaryIsCurrent()) return null;
        if (backlinkRequest && backlinkRequest.id !== this._v3BacklinkRequest) return null;
        const reader = leaf.view?.plugin === this ? leaf.view : opening?.request?.reader;
        if (opening?.request && opening.request.switchRequest !== null
          && reader?._v3SwitchRequest !== opening.request.switchRequest) return null;
        if (reader) failV3ReaderOpening(reader, error, () => resolveV3ReaderLayout(reader, null));
        else {
          console.error("GlossTrail: V3 reader route failed", error);
          new Notice(uiText("Could not display book safely"));
          failV3ReaderLoading(this._v3ReaderLoading, uiText("Could not display book safely"));
        }
        return null;
      });
    } catch (error) {
      if (backlinkOpening) failBacklinkRoute(error);
      else {
        const reader = leaf.view?.plugin === this ? leaf.view : opening?.request?.reader;
        if (reader) failV3ReaderOpening(reader, error, () => resolveV3ReaderLayout(reader, null));
        else {
          console.error("GlossTrail: V3 reader route failed", error);
          new Notice(uiText("Could not display book safely"));
          failV3ReaderLoading(this._v3ReaderLoading, uiText("Could not display book safely"));
        }
      }
      routeReady = Promise.resolve(null);
      if (this._v3OrdinaryOpening === opening) this._v3OrdinaryOpening = null;
    }
    if (opening) settleV3OrdinaryLeafRoute(ordinaryRoute, routeReady);
    else publishV3ReaderRoute(leaf, routeOwner, routeReady);
    if (backlinkOpening) void routeReady.then(() => {
      if (leaf._v3BacklinkOpening === backlinkOpening) leaf._v3BacklinkOpening = null;
    });
    return leaf;
  },
  async loadData() {
    // All configuration consumers (including binding/setup/recovery readbacks)
    // must see disk, not Obsidian's potentially stale or optimistic SDK value.
    let data;
    try { data = await readPluginConfiguration(this.app.vault.adapter, this.manifest.dir); }
    catch (cause) {
      if (cause instanceof PluginConfigurationReadError && cause.kind === "invalid") this._pluginConfigurationObserved = true;
      throw cause;
    }
    // Removing an unreadable target is not proof of first use. Recover from
    // the established startup/reload barrier only after reading actual data.
    if (data === null && (this._pluginConfigurationObserved || this._v3ConfigurationLoadFailure)) {
      throw new PluginConfigurationReadError("missing");
    }
    if (data !== null) this._pluginConfigurationObserved = true;
    if (!readablePluginConfiguration(data)) throw new PluginConfigurationReadError("invalid");
    return data;
  },
  async _readV3OperationConfiguration(current, { enabled = true, settlement = false } = {}) {
    if (!current() || !settlement && configurationBlocksData(this)) throw new Error("workspace-configuration-stale");
    let fresh;
    try { fresh = await this.loadData(); }
    catch (cause) {
      if (current()) {
        const dispose = this._v3RuntimeState?.enabled === true && this._v3RuntimeDispose;
        this._configurationUnavailable(cause);
        if (dispose) dispose();
      }
      throw cause;
    }
    if (!current()) throw new Error("workspace-configuration-stale");
    if (!settlement) this._requireV3OperationMode(fresh, enabled);
    return fresh;
  },
  _requireV3OperationMode(fresh, enabled = true) {
    if (configuredV3DataEnabled(fresh) === enabled) return;
    // A mode change must be admitted on reload. Never start another data mode
    // or replay an operation from a fresh configuration read.
    const dispose = this._v3RuntimeState?.enabled === true && this._v3RuntimeDispose;
    this._configurationNeedsReload();
    if (dispose) dispose();
    throw new Error("workspace-configuration-mode-changed");
  },
  async _saveVerifiedPluginConfiguration(updated, scope) {
    // Keep the SDK write path; a resolved saveData can still be only a cache
    // update. Confirm the fields this action owns against a fresh disk read.
    // Existing callers without a scope still require the entire JSON object.
    const expected = JSON.parse(JSON.stringify(updated));
    await this.saveData(updated);
    if (scope && !scope.current()) throw new Error("plugin-disposed");
    const persisted = await this.loadData();
    if (scope) {
      const { keys, profile } = scope;
      const savedSettings = persisted?.settings;
      const profileConfirmed = !profile || Object.keys(profile.values).every(key => sameJsonValue(
        savedSettings?.deviceProfiles?.[profile.key]?.[key], expected.settings.deviceProfiles[profile.key][key],
      ));
      const confirmed = savedSettings && keys.every(key => sameJsonValue(savedSettings[key], expected.settings[key]))
        && profileConfirmed && configuredV3DataEnabled(persisted) === configuredV3DataEnabled(expected)
        && sameWorkspaceBinding(workspaceBindingSnapshot(persisted), workspaceBindingSnapshot(expected));
      if (!confirmed) throw new Error("plugin-configuration-write-unconfirmed");
    } else if (!sameJsonValue(persisted, expected)) {
      throw new Error("plugin-configuration-write-unconfirmed");
    }
    return persisted;
  },
  _configurationUnavailable(cause) {
    // Unknown opt-in is not permission to hydrate or save legacy defaults. This
    // is an in-memory admission barrier, never a persisted feature-flag change.
    this._v3Exclusive = true;
    this._v3ConfigurationLoadFailure = cause;
    const known = workspaceRecoveryCheckpoint(this._v3RecoveryVolatileCheckpoint)
      || workspaceRecoveryCheckpoint(this._v3WorkspaceRecoveryState?.checkpoint);
    if (known) {
      if (!this._v3RecoveryVolatileCheckpoint) this._v3RecoveryVolatileCheckpoint = known;
      this._v3WorkspaceRecoveryState = { checkpoint: known, invalid: true };
    }
    this._v3RuntimeState = { enabled: false, reason: "configuration-unreadable" };
    const error = { code: "failed", retryable: true, userAction: "repair", message: "无法读取阅读库配置；原配置和文件未更改。" };
    this._v3WorkspaceFailure = { error, phase: "configuration", diagnostics: snapshotV3WorkspaceFailure(error, "configuration") };
  },
  _configurationNeedsReload() {
    this._v3ConfigurationLoadFailure = null;
    this._v3ConfigurationReloadRequired = true;
    this._v3RuntimeState = { enabled: false, reason: "configuration-reload-required" };
  },
  _publishV3PluginPreferences(savedSettings) {
    const preferences = Object.freeze(readV3PluginPreferences(savedSettings));
    this._v3PluginPreferences = preferences;
    Object.assign(this.settings, preferences);
    this.settings.language = resolveUiLocale({
      systemLocale: obsidianUiLanguage(), savedLocale: preferences.language, languagePicked: preferences.languagePicked,
    });
    setUiLocale(this.settings.language);
  },
  async _saveV3PluginPreferences(input) {
    const patch = captureV3PluginPreferencePatch(input);
    const current = () => this._v3Exclusive === true && this.settings.v3DataEnabled === true && !this._dataDisposed
      && !configurationBlocksData(this)
      && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === this);
    if (!current()) throw new Error("plugin-configuration-unavailable");
    // Share the queue with Reader and workspace writers; read inside it rather
    // than merging onto the configuration that existed when the page opened.
    const next = (this._settingsSaveTail || Promise.resolve()).then(async () => {
      if (!current()) throw new Error("plugin-configuration-unavailable");
      const fresh = await this.loadData();
      if (!current() || configuredV3DataEnabled(fresh) !== true) throw new Error("plugin-configuration-unavailable");
      const updated = mergeV3PluginPreferencePatch(fresh, patch);
      const persisted = await this._saveVerifiedPluginConfiguration(updated);
      if (!current()) throw new Error("plugin-configuration-unavailable");
      this._publishV3PluginPreferences(persisted.settings);
    });
    this._settingsSaveTail = next.then(() => undefined, () => undefined);
    return next;
  }
};
export const V3_DIAGNOSTIC_PHASES = Object.freeze([
  "query-result", "paint-capture-result", "note-present-result", "reader-load-result",
  "session-dispose-start", "session-dispose-result",
]);
export const V3_DIAGNOSTIC_TOKEN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const V3_DIAGNOSTIC_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const V3_DIAGNOSTIC_BOOLEAN_FIELDS = Object.freeze([
  "sessionCurrent", "bookMatch", "hashMatch", "noteMatch", "closing", "disposed", "sourceOpen",
]);
export const V3_DIAGNOSTIC_BUILD_TAG = typeof __GLOSSTRAIL_BUILD_TAG__ === "string" ? __GLOSSTRAIL_BUILD_TAG__ : "unbundled-source";
export const V3_DIAGNOSTIC_RUNTIME_REASONS = Object.freeze(["not-wired", "notinitialized", "unknown"]);
export const V3_DIAGNOSTIC_FAILURE_SITES = Object.freeze([
  "desktop-original-ui", "mobile-original-ui", "host-prepare", "startup", "session-create", "session-load",
  "publication-content", "pages", "page-ui-toc", "book-subscribe", "projection", "restore", "mobile-resize-setup",
]);
export const V3_DIAGNOSTIC_EXCEPTION_CLASSES = Object.freeze([
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "URIError", "EvalError", "AggregateError", "unknown",
]);
export function v3DiagnosticDataProperty(value, field) {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    return descriptor && Object.prototype.hasOwnProperty.call(descriptor, "value") ? descriptor.value : undefined;
  } catch {
    // Uninspectable inputs are omitted; never fall back to property access that could invoke a getter.
    return undefined;
  }
}
export function v3OpeningExceptionFields(error) {
  let name = v3DiagnosticDataProperty(error, "name");
  if (name === undefined && error && typeof error === "object") {
    try { name = v3DiagnosticDataProperty(Object.getPrototypeOf(error), "name"); }
    catch { /* A hostile prototype is not evidence of a known exception class. */ }
  }
  const fields = { exceptionClass: V3_DIAGNOSTIC_EXCEPTION_CLASSES.includes(name) ? name : "unknown" };
  const stack = v3DiagnosticDataProperty(error, "stack");
  const message = v3DiagnosticDataProperty(error, "message");
  if (typeof stack !== "string" || typeof message !== "string" || typeof name !== "string") return fields;
  // The complete own-data header may contain newlines that resemble frames; none are code evidence.
  const header = message ? `${name}: ${message}` : name;
  const frames = stack.startsWith(`${header}\r\n`) ? stack.slice(header.length + 2)
    : stack.startsWith(`${header}\n`) ? stack.slice(header.length + 1) : null;
  if (frames === null) return fields;
  // Only direct Obsidian frames identify this plugin's production bundle. Never infer ownership
  // from a generic main.js, an eval's enclosing frame, a message, or a user/Vault path.
  for (const frame of frames.split("\n")) {
    const position = frame.match(/^\s*at (?:[^()\r\n]+ \()?plugin:glosstrail:([1-9][0-9]*):([1-9][0-9]*)\)?\s*$/)
      || frame.match(/^[^@\s()]*@plugin:glosstrail:([1-9][0-9]*):([1-9][0-9]*)\s*$/);
    if (!position) continue;
    const line = Number(position[1]);
    const column = Number(position[2]);
    if (Number.isSafeInteger(line) && Number.isSafeInteger(column)) {
      fields.bundleLine = line;
      fields.bundleColumn = column;
      break;
    }
  }
  return fields;
}
export function beginV3OpeningEvidence(reader, bookId) {
  const plugin = reader.plugin;
  const opening = plugin?._v3OrdinaryOpening;
  const ownsTarget = reader instanceof Modal ? plugin?._openReaderModal === reader : !reader.leaf || reader.leaf.view === reader
    || (opening?.target === reader.leaf && opening.request?.reader === reader
      && (opening.request.switchRequest === null || opening.request.switchRequest === reader._v3SwitchRequest)
      && (!reader.leaf.view?.plugin || reader.leaf.view.plugin === plugin)
      && !plugin._g2Readers?.has(reader.leaf.view));
  if (!ownsTarget || plugin?._dataDisposed || plugin?.settings?.v3DataEnabled !== true
    || typeof bookId !== "string" || !V3_DIAGNOSTIC_ID.test(bookId)) return null;
  const binding = { bookId, switchRequest: reader._v3SwitchRequest, token: reader._v3Token };
  reader._v3OpeningEvidence = binding;
  // A new opening, including a same-book retry, owns a fresh load slot; other five slots stay bounded.
  const state = reader.plugin?._v3Diagnostics;
  if (state?.bookId === bookId && state.phases) delete state.phases["reader-load-result"];
  return binding;
}
export function recordV3OpeningException(reader, error, failureSite, binding) {
  const plugin = reader.plugin;
  if (!binding || reader._v3OpeningEvidence !== binding || reader._v3SwitchRequest !== binding.switchRequest
    || reader._v3Token !== binding.token || (binding.session && reader._v3Session !== binding.session)
    || (reader._v3Closing && !binding.preparing)
    || plugin?._dataDisposed || plugin?.settings?.v3DataEnabled !== true
    || (!binding.preparing && reader._v3BookId && reader._v3BookId !== binding.bookId)) return;
  const opening = plugin._v3OrdinaryOpening;
  const ownsTarget = reader instanceof Modal ? plugin._openReaderModal === reader : !reader.leaf || reader.leaf.view === reader
    || (opening?.target === reader.leaf && opening.request?.reader === reader
      && (opening.request.switchRequest === null || opening.request.switchRequest === binding.switchRequest)
      && (!reader.leaf.view?.plugin || reader.leaf.view.plugin === plugin)
      && !plugin._g2Readers?.has(reader.leaf.view));
  if (!ownsTarget) return;
  const previous = plugin._v3Diagnostics?.bookId === binding.bookId
    ? sanitizeV3DiagnosticSnapshot(plugin._v3Diagnostics.phases?.["reader-load-result"]) : null;
  if (previous?.failureSite) return;
  recordV3Diagnostic(plugin, { ...previous, phase: "reader-load-result", code: "failed",
    operation: previous?.operation || (reader instanceof Modal ? "v3-mobile-ui" : "v3-open-host"),
    bookId: binding.bookId, failureSite, ...v3OpeningExceptionFields(error) });
}
export function sanitizeV3DiagnosticSnapshot(value) {
  if (!value || typeof value !== "object") return null;
  // Storage and copy share the same own-data-property whitelist; neither may invoke a getter.
  const data = {};
  for (const field of ["phase", "code", "operation", "bookId", "annotationId", "generation", "markdownStatus",
    "entryCount", "markerCount", ...V3_DIAGNOSTIC_BOOLEAN_FIELDS, "failureSite", "exceptionClass", "bundleLine", "bundleColumn"]) {
    data[field] = v3DiagnosticDataProperty(value, field);
  }
  value = data;
  const snapshot = {};
  if (V3_DIAGNOSTIC_PHASES.includes(value.phase)) snapshot.phase = value.phase;
  if (!snapshot.phase) return null;
  if (typeof value.code === "string" && V3_DIAGNOSTIC_TOKEN.test(value.code)) snapshot.code = value.code;
  if (typeof value.operation === "string" && V3_DIAGNOSTIC_TOKEN.test(value.operation)) snapshot.operation = value.operation;
  for (const field of ["bookId", "annotationId"]) {
    if (typeof value[field] === "string" && V3_DIAGNOSTIC_ID.test(value[field])) snapshot[field] = value[field];
  }
  if (Number.isSafeInteger(value.generation) && value.generation >= 0) snapshot.generation = value.generation;
  if (value.markdownStatus === "available" || value.markdownStatus === "missing") snapshot.markdownStatus = value.markdownStatus;
  for (const field of ["entryCount", "markerCount"]) {
    if (Number.isSafeInteger(value[field]) && value[field] >= 0) snapshot[field] = value[field];
  }
  for (const field of V3_DIAGNOSTIC_BOOLEAN_FIELDS) {
    if (typeof value[field] === "boolean") snapshot[field] = value[field];
  }
  if (snapshot.phase === "reader-load-result") {
    if (V3_DIAGNOSTIC_FAILURE_SITES.includes(value.failureSite)) snapshot.failureSite = value.failureSite;
    if (V3_DIAGNOSTIC_EXCEPTION_CLASSES.includes(value.exceptionClass)) snapshot.exceptionClass = value.exceptionClass;
    for (const field of ["bundleLine", "bundleColumn"]) {
      if (Number.isSafeInteger(value[field]) && value[field] > 0) snapshot[field] = value[field];
    }
  }
  return snapshot;
}
export function recordV3Diagnostic(plugin, value) {
  const snapshot = sanitizeV3DiagnosticSnapshot(value);
  if (!plugin || !snapshot?.bookId) return;
  let state = plugin._v3Diagnostics;
  // Switching can fail before reader._v3BookId changes. Closing its previous Session is still
  // mandatory, but that old book's disposal must not evict the new opening's first exception.
  if (state?.bookId !== snapshot.bookId
    && (snapshot.phase === "session-dispose-start" || snapshot.phase === "session-dispose-result")
    && V3_DIAGNOSTIC_FAILURE_SITES.includes(v3DiagnosticDataProperty(state?.phases?.["reader-load-result"], "failureSite"))) return;
  if (!state || state.bookId !== snapshot.bookId || !state.phases) {
    state = { bookId: snapshot.bookId, phases: Object.create(null) };
    plugin._v3Diagnostics = state;
  }
  // The first exception keeps the facts known before settlement/cleanup, not their later values.
  if (snapshot.phase === "reader-load-result"
    && V3_DIAGNOSTIC_FAILURE_SITES.includes(v3DiagnosticDataProperty(state.phases[snapshot.phase], "failureSite"))) return;
  state.phases[snapshot.phase] = snapshot;
}
export function serializeV3DiagnosticsForCopy(plugin, bookId, contentsElement) {
  const state = plugin?._v3Diagnostics;
  const diagnostics = state && state.bookId === bookId
    ? V3_DIAGNOSTIC_PHASES.flatMap((phase) => {
      const snapshot = sanitizeV3DiagnosticSnapshot(state.phases?.[phase]);
      return snapshot?.phase === phase && snapshot.bookId === bookId ? [snapshot] : [];
    })
    : [];
  const runtimeState = plugin?._v3RuntimeState;
  const runtimeReason = runtimeState && typeof runtimeState === "object"
    ? V3_DIAGNOSTIC_RUNTIME_REASONS.includes(runtimeState.reason) ? runtimeState.reason : "unknown"
    : "notinitialized";
  const payload = {
    runtime: {
      buildTag: V3_DIAGNOSTIC_BUILD_TAG,
      v3Flag: plugin?.settings?.v3DataEnabled === true,
      runtimeEnabled: runtimeState?.enabled === true,
      runtimeReason,
      disposed: plugin?._dataDisposed === true,
      hasDiag: diagnostics.length > 0,
    },
    contentsLayout: readReaderContentsLayout(contentsElement),
    diagnostics,
  };
  if (typeof bookId === "string" && V3_DIAGNOSTIC_ID.test(bookId)) payload.bookId = bookId;
  return JSON.stringify(payload, null, 2);
}
export async function copyV3DiagnosticsForPlugin(plugin) {
  const latest = beginClipboardWrite();
  const bookId = plugin?._v3Diagnostics?.bookId;
  const current = () => latest() && !plugin?._dataDisposed && plugin?._v3Diagnostics?.bookId === bookId;
  try {
    // A settings/command copy has no reader argument. Use only an unambiguous live
    // registered host for this diagnostic book; never guess across readers/books.
    const readers = [...(plugin?._g2Readers || [])].filter((reader) => reader._v3BookId === bookId
      && !reader._v3Closing && reader._v3ContentsUi?.element?.isConnected
      && (reader.leaf ? reader.leaf.view === reader : plugin._openReaderModal === reader));
    const element = readers.length === 1 ? readers[0]._v3ContentsUi.element : undefined;
    const clipboard = typeof activeDocument === "undefined" ? navigator.clipboard : activeDocument.defaultView?.navigator?.clipboard;
    await clipboard.writeText(serializeV3DiagnosticsForCopy(plugin, bookId, element));
    if (current()) new Notice(uiText("Diagnostics copied"));
  } catch (error) {
    if (current()) new Notice(uiText("Could not copy diagnostics"));
    throw error;
  }
}
export async function copyV3Diagnostics(reader) {
  const bookId = reader._v3BookId;
  const hostToken = reader._v3Token;
  const switchRequest = reader._v3SwitchRequest;
  const session = reader._v3Session;
  const generation = session?.currentGeneration;
  const statusKey = reader._v3StatusKey;
  const statusArgs = reader._v3StatusArgs;
  const latest = beginClipboardWrite(), owner = reader.contentEl?.ownerDocument || reader.areaEl?.ownerDocument;
  // Clipboard completion must not replace a newer book's or operation's failure feedback.
  const isCurrent = () => latest() && (reader.contentEl?.ownerDocument || reader.areaEl?.ownerDocument) === owner
    && !reader._v3Closing && reader.plugin?._dataDisposed !== true
    && reader._v3BookId === bookId && reader._v3Token === hostToken
    && reader._v3SwitchRequest === switchRequest && reader._v3Session === session
    && session?.currentGeneration === generation
    && reader._v3StatusKey === statusKey && reader._v3StatusArgs === statusArgs;
  try {
    const clipboard = owner ? owner.defaultView?.navigator?.clipboard : navigator.clipboard;
    await clipboard.writeText(serializeV3DiagnosticsForCopy(reader.plugin, bookId, reader._v3ContentsUi?.element));
    if (isCurrent()) setV3ReaderStatus(reader, "Diagnostics copied");
  } catch (error) {
    if (isCurrent()) setV3ReaderStatus(reader, "Could not copy diagnostics");
    throw error;
  }
}
export function captureV3AssetImportHostRequest(input, action) {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    const prototype = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const backupNote = action === "note" && Object.prototype.hasOwnProperty.call(input, "origin");
    const hasPolicy = action !== "note" && Object.prototype.hasOwnProperty.call(input, "readingStatePolicy");
    const keys = ["workspaceId", "root", "bookId", ...(action === "import" ? ["token"] : action === "note" ? ["manifestSha256"] : []),
      ...(backupNote ? ["origin"] : []), ...(hasPolicy ? ["readingStatePolicy"] : [])];
    const fields = Object.getOwnPropertyDescriptors(input), names = Reflect.ownKeys(fields);
    if (names.length !== keys.length || names.some(key => !keys.includes(key))
      || keys.some(key => !fields[key]?.enumerable || !("value" in fields[key])) || !isStableId(fields.workspaceId.value)) return null;
    const inputRequest = { root: fields.root.value, bookId: fields.bookId.value,
      ...(hasPolicy ? { readingStatePolicy: fields.readingStatePolicy.value } : {}) };
    const request = action === "import"
      ? captureAssetImportCommitRequest({ ...inputRequest, token: fields.token.value })
      : captureAssetImportRequest(inputRequest);
    if (!request || backupNote && fields.origin.value !== "backup"
      || action === "note" && (typeof fields.manifestSha256.value !== "string" || !/^[0-9a-f]{64}$/.test(fields.manifestSha256.value))) return null;
    return { workspaceId: fields.workspaceId.value, ...(backupNote ? { origin: "backup" } : {}), request: { ...request,
      ...(action === "note" ? { manifestSha256: fields.manifestSha256.value } : {}) } };
  } catch { return null; }
}
export function captureV3AssetContinuationHostRequest(input, preview) {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    const prototype = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const fields = Object.getOwnPropertyDescriptors(input), names = Reflect.ownKeys(fields);
    const hasSource = preview && Object.prototype.hasOwnProperty.call(fields, "sourceRoot");
    const keys = ["workspaceId", "operationRoot", "bookId", ...(preview ? hasSource ? ["sourceRoot"] : [] : ["previewId"])];
    if (names.length !== keys.length || names.some(key => !keys.includes(key))
      || keys.some(key => !fields[key]?.enumerable || !("value" in fields[key])) || !isStableId(fields.workspaceId.value)) return null;
    const request = { operationRoot: fields.operationRoot.value, bookId: fields.bookId.value,
      ...(hasSource ? { sourceRoot: fields.sourceRoot.value } : {}), ...(!preview ? { previewId: fields.previewId.value } : {}) };
    const captured = preview ? captureAssetImportContinuationRequest(request) : captureAssetImportContinuationCommitRequest(request);
    return captured ? { workspaceId: fields.workspaceId.value, request: captured } : null;
  } catch { return null; }
}
export function v3AssetImportRuntimeIsCurrent(plugin, captured) {
  const current = captured && plugin._getV3AssetImportRuntime(captured.workspaceId);
  return !!current && current.runtime === captured.runtime && current.service === captured.service;
}
export function v3WorkspaceRecoveryIsCurrent(plugin) {
  const owner = plugin?.app?.plugins?.plugins?.["glosstrail"];
  return !!plugin && !plugin._dataDisposed && plugin.settings?.v3DataEnabled === true
    && plugin._v3RestoreActivation?.phase !== "activating" && (!owner || owner === plugin);
}
export function v3WorkspaceRecoveryState(persisted) {
  if (!persisted || typeof persisted !== "object") return { checkpoint: null, invalid: false };
  const property = Object.getOwnPropertyDescriptor(persisted, "v3WorkspaceRecovery");
  if (!property) return { checkpoint: null, invalid: false };
  const checkpoint = "value" in property ? workspaceRecoveryCheckpoint(property.value) : undefined;
  return checkpoint ? { checkpoint, invalid: false } : { checkpoint: null, invalid: true };
}
export function v3WorkspaceRecoverySame(left, right) {
  if (left === null || right === null) return left === null && right === null;
  const a = workspaceRecoveryCheckpoint(left), b = workspaceRecoveryCheckpoint(right);
  return !!a && !!b && JSON.stringify(a) === JSON.stringify(b);
}
export function v3WorkspaceRecoveryHasDrafts(plugin) {
  return !!plugin._openReaderModal?._v3Session || [...(plugin._g2Readers || [])].some((reader) => !!reader?._v3Session)
    || (plugin._v3RetainedDrafts?.size || 0) > 0 || (plugin._v3BookmarkOperations?.size || 0) > 0;
}
export function v3WorkspaceDiagnosticPath(value, root = "ob-ebook") {
  if (typeof value !== "string" || !(root && (value === root || value.startsWith(`${root}/`))
    || /^ob-ebook-(?:staging|empty)-[A-Za-z0-9_-]{1,128}(?:\/|$)/.test(value))) return undefined;
  return value.slice(0, 512).replace(/[\p{Cc}‎‏‪-‮⁦-⁩]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
export function sanitizeV3WorkspaceFailureSnapshot(value) {
  const knownPhases = ["composition", "workspace", "identity", "watch", "exception", "checkpoint", "recovery", "setup"];
  const knownCodes = ["missing", "security-rejected", "failed", "conflict", "partial", "cancelled", "unsupported", "stale"];
  const phase = v3DiagnosticDataProperty(value, "phase"), code = v3DiagnosticDataProperty(value, "code");
  const snapshot = { phase: knownPhases.includes(phase) ? phase : "unknown", code: knownCodes.includes(code) ? code : "unknown", issues: [] };
  // Copy only the mismatch category, including when the stored snapshot is sanitized again.
  const gap = v3DiagnosticDataProperty(value, "indexGap");
  if (phase === "workspace" && code === "conflict" && ["marker", "folder", "extra", "missing", "entry", "staging"].includes(gap)) {
    snapshot.indexGap = gap;
  }
  const location = v3DiagnosticDataProperty(value, "workspaceRoot");
  const root = location === undefined ? "ob-ebook" : typeof location === "string" && location.length <= 512
    && isSafeRelativePath(location) && !location.includes(":") ? location : "";
  if (root && root !== "ob-ebook") snapshot.workspaceRoot = root;
  const issues = v3DiagnosticDataProperty(value, "issues");
  if (Array.isArray(issues)) {
    const length = v3DiagnosticDataProperty(issues, "length");
    const count = Number.isSafeInteger(length) && length >= 0 ? length : 0;
    for (let index = 0; index < Math.min(count, 32); index++) {
      const issue = v3DiagnosticDataProperty(issues, String(index));
      const path = v3DiagnosticDataProperty(issue, "path"), kind = v3DiagnosticDataProperty(issue, "actualKind");
      const rule = v3DiagnosticDataProperty(issue, "rule");
      const safe = {};
      const safePath = v3WorkspaceDiagnosticPath(path, root);
      if (safePath !== undefined) safe.path = safePath;
      if (["file", "folder", "missing", "unknown"].includes(kind)) safe.actualKind = kind;
      if (["unknown-member", "missing-member", "duplicate-entry", "invalid-document", "identity-mismatch", "source-mismatch",
        "note-binding", "unsafe-backlink", "pending-proof", "marker-present", "unknown-schema", "snapshot-changed"].includes(rule)) safe.rule = rule;
      if (typeof path === "string" && path.length > 512) safe.pathTruncated = true;
      if (Object.keys(safe).length) snapshot.issues.push(safe);
    }
    snapshot.truncated = count > 32 || snapshot.issues.some((issue) => issue.pathTruncated);
  }
  const complete = v3DiagnosticDataProperty(value, "inspectionComplete");
  if (typeof complete === "boolean") snapshot.inspectionComplete = complete;
  if (v3DiagnosticDataProperty(value, "truncated") === true) snapshot.truncated = true;
  return snapshot;
}
export function snapshotV3WorkspaceFailure(error, phase, root = "ob-ebook") {
  const detail = workspaceRecoveryFailureDetail(error);
  const issues = detail?.issues;
  const cause = v3DiagnosticDataProperty(error, "cause");
  const indexGap = v3DiagnosticDataProperty(cause, "kind") === "workspace-index-not-current"
    ? v3DiagnosticDataProperty(cause, "indexGap") : undefined;
  return sanitizeV3WorkspaceFailureSnapshot({ phase, workspaceRoot: root, indexGap, code: v3DiagnosticDataProperty(error, "code"),
    issues: issues?.map((issue) => ({ path: issue.path === "." ? root : `${root}/${issue.path}`,
      actualKind: issue.kind, rule: issue.rule })),
    inspectionComplete: issues ? issues.every((issue) => issue.complete) : undefined });
}
export function serializeV3WorkspaceDiagnosticsForCopy(plugin) {
  const snapshot = v3DiagnosticDataProperty(v3DiagnosticDataProperty(plugin, "_v3WorkspaceFailure"), "diagnostics");
  const inspection = v3DiagnosticDataProperty(plugin, "_v3WorkspaceRecoveryInspectionFailure");
  const runtime = v3DiagnosticDataProperty(plugin, "_v3RuntimeState");
  const recovery = v3DiagnosticDataProperty(plugin, "_v3WorkspaceRecoveryState");
  return JSON.stringify({ schemaVersion: 1, component: "v3-workspace-recovery",
    runtimeEnabled: v3DiagnosticDataProperty(runtime, "enabled") === true,
    recoveryPending: !!v3DiagnosticDataProperty(recovery, "checkpoint") || v3DiagnosticDataProperty(recovery, "invalid") === true,
    failure: snapshot ? sanitizeV3WorkspaceFailureSnapshot(snapshot) : null,
    inspectionFailure: inspection ? sanitizeV3WorkspaceFailureSnapshot(inspection) : null }, null, 2);
}
export async function copyV3WorkspaceDiagnostics(plugin, owner = typeof activeDocument === "undefined" ? undefined : activeDocument) {
  if (!v3WorkspaceRecoveryIsCurrent(plugin)) return;
  const latest = beginClipboardWrite();
  try {
    const clipboard = owner ? owner.defaultView?.navigator?.clipboard : navigator.clipboard;
    await clipboard.writeText(serializeV3WorkspaceDiagnosticsForCopy(plugin));
    if (latest() && v3WorkspaceRecoveryIsCurrent(plugin)) new Notice(uiText("Diagnostics copied"));
  } catch (error) {
    if (latest() && v3WorkspaceRecoveryIsCurrent(plugin)) new Notice(uiText("Could not copy diagnostics"));
    throw error;
  }
}
export function appendV3WorkspaceFailureFacts(parent, snapshot) {
  if (!snapshot) return;
  for (const issue of snapshot.issues || []) {
    parent.createDiv("obe-v3-workspace-issue").setText([issue.path, issue.actualKind, issue.rule].filter(Boolean).join(" · "));
  }
  if (snapshot.truncated || snapshot.inspectionComplete === false) {
    parent.createDiv("obe-v3-workspace-issue").setText(uiText("Recovery details are incomplete; do not activate this workspace."));
  }
}
export function mountBackupRestoreSettingsEntry(plugin, parent, labelKey = "Backup and restore", existingButton = null, slotAnchor = null, nativeModal = false) {
  const doc = parent.ownerDocument;
  const entry = existingButton || createEl(doc, "button");
  entry.classList.add("obe-v3-backup-settings-open");
  if (!existingButton) {
    entry.className = "obe-setup-btn obe-v3-backup-settings-open";
    entry.textContent = uiText(labelKey);
    entry.type = "button";
    parent.append(entry);
  }
  const slot = nativeModal ? null : createEl(doc, "div");
  if (slot) {
    slot.className = "obe-v3-backup-settings-slot"; slot.hidden = true;
    (slotAnchor ?? entry).insertAdjacentElement("afterend", slot);
  }
  let active = true, handle = null, returnFocus = entry, returnCallback = null;
  const current = () => active && parent.isConnected && !plugin._dataDisposed
    && (!plugin.app?.plugins?.plugins?.["glosstrail"] || plugin.app.plugins.plugins["glosstrail"] === plugin);
  const canFocus = target => target?.isConnected && parent.contains(target) && typeof target.focus === "function"
    && !target.matches(":disabled,[aria-disabled='true']") && !target.closest("[hidden],[inert],[aria-hidden='true'],details:not([open])");
  const closePanel = (restoreFocus = false) => {
    const onReturn = restoreFocus ? returnCallback : null;
    returnCallback = null;
    const restored = onReturn && handle?.restoredHomeTarget?.();
    const mounted = handle; handle = null;
    if (slot) slot.hidden = true;
    mounted?.close({ notifyOwner: false });
    slot?.replaceChildren();
    if (restoreFocus && current()) (canFocus(returnFocus) ? returnFocus : canFocus(entry) ? entry : null)?.focus({ preventScroll: true });
    if (onReturn && current() && (restored || plugin._v3RuntimeState?.enabled !== true)) onReturn(restored || undefined);
    if (mounted?.context?.firstReadSettings && current()) plugin._v3WorkspaceSettingsLocation?.refresh();
  };
  const closeOwnedPanel = (restoreFocus = false) => {
    if (nativeModal) handle?.close({ restoreFocus });
    else closePanel(restoreFocus);
  };
  const openPanel = (origin = entry, initialWorkflow, onReturn, firstReadSettings = false) => {
    if (!current()) return null;
    // Guarded recovery actions temporarily disable their trigger during dispatch;
    // retain its identity now and check focusability only when returning.
    returnFocus = origin?.isConnected && parent.contains(origin) && typeof origin.focus === "function" ? origin : entry;
    // Setup/recovery actions share this exact owner. Reopening is not a synthetic
    // click (which would toggle it closed or invent another panel).
    if (handle && handle.context?.firstReadSettings === firstReadSettings && (initialWorkflow !== "restore" || handle.context?.initialWorkflow === "restore")) {
      returnCallback = typeof onReturn === "function" ? onReturn : null;
      if (nativeModal) handle.focusPanel?.();
      else slot?.querySelector(".obe-v3-backup-embedded-close")?.focus({ preventScroll: true });
      return handle;
    }
    if (handle) closeOwnedPanel(false);
    returnCallback = typeof onReturn === "function" ? onReturn : null;
    if (nativeModal) {
      let opened = null;
      opened = plugin._openV3BackupRestoreDialog({ kind: "host-settings", nativeModal: true, container: parent, returnFocus,
        isCurrent: current, firstReadSettings, onClose: restoreFocus => opened?.close({ restoreFocus }),
        onDismiss: ({ restoreFocus = true, restoredHomeTarget = null } = {}) => {
          if (handle !== opened) return;
          handle = null;
          const callback = restoreFocus ? returnCallback : null;
          returnCallback = null;
          if (callback && current() && (restoredHomeTarget || plugin._v3RuntimeState?.enabled !== true)) callback(restoredHomeTarget || undefined);
          if (firstReadSettings && current()) plugin._v3WorkspaceSettingsLocation?.refresh();
        },
        ...(initialWorkflow === "restore" ? { initialWorkflow } : {}) });
      handle = opened;
      if (!handle) returnCallback = null;
    } else {
      slot.hidden = false;
      handle = plugin._openV3BackupRestoreDialog({ kind: "host-settings", container: slot, onClose: closePanel, firstReadSettings,
        ...(initialWorkflow === "restore" ? { initialWorkflow } : {}) });
      if (!handle) { slot.hidden = true; returnCallback = null; }
    }
    return handle;
  };
  const togglePanel = () => { if (handle) closeOwnedPanel(true); else openPanel(entry); };
  entry.addEventListener("click", togglePanel);
  return {
    entry, open: openPanel,
    dispose() {
      if (!active) return;
      active = false; entry.removeEventListener("click", togglePanel);
      closeOwnedPanel(false); slot?.remove(); if (!existingButton) entry.remove();
    },
  };
}
export const V3_LIBRARY_SWITCH_CONFIRMATION = "Current reading library: {0}. Target reading library: {1}. These are Vault-relative paths. Books and notes in the original library stay where they are; nothing will be moved or merged. Cancel leaves the association unchanged.";
export function v3InitializationFailurePresentation(plugin) {
  const binding = plugin._v3WorkspaceBinding, failure = plugin._v3WorkspaceFailure;
  const setup = plugin._v3KnownWorkspaceSetup || plugin._v3WorkspaceSetup;
  const pending = plugin._v3WorkspaceRecoveryState?.checkpoint || plugin._v3RecoveryVolatileCheckpoint;
  const location = binding?.root ? `原位置：${binding.root}。` : "阅读库位置尚未确认。";
  if (plugin._v3ConfigurationLoadFailure || binding?.readable === false) return {
    title: uiText("Could not read the reading library configuration"),
    message: uiText("Check that the configuration can be read. Existing settings and files are unchanged; the library will not be reset to the default location."),
    primaryLabel: uiText("Read configuration again"), action: "retry", alternatives: false,
  };
  if (plugin._v3ConfigurationReloadRequired) return {
    title: uiText("Configuration can be read; reload is required"),
    message: uiText("Save your unfinished work, then reload or reopen Obsidian to apply the configuration. Rechecking will not switch reading modes automatically."),
    primaryLabel: uiText("Show reload instructions"), action: "reload", alternatives: false,
  };
  if (plugin._v3RestoreReloadRequired) return { title: "请完全退出并重新打开 Obsidian", message: "请先保存正在阅读或编辑的内容，再完全退出并重新打开 Obsidian。只关闭库窗口不能启用恢复后的阅读库；已恢复的数据会保留，无需再次恢复。", action: "restore-reload", alternatives: false };
  if (plugin._v3RuntimeState?.reason === "flag-off") return {
    title: uiText("Library unavailable"), message: uiText("The reading library is disabled in this Vault. Books and notes are unchanged."),
    primaryLabel: uiText("Restore from backup"), action: "backup", alternatives: false,
  };
  if (setup?.kind === "pending") return { title: "上次阅读库设置尚未完成", message: `原操作位置：${setup.locator.root}。请检查原操作，只处理尚未完成的步骤，不会从头覆盖。`, action: "setup", alternatives: false };
  if (setup?.kind === "invalid") return { title: "无法确认上次设置记录", message: "设置记录损坏或版本不受支持。原记录和文件已保留，不能把它当作没有未完成操作。", action: "retry", alternatives: false };
  if (pending) return { title: "上次阅读库恢复尚未结算", message: `${location}请明确检查原恢复操作，不会重新复制已完成的数据。`, action: "recover", alternatives: false };
  if (plugin._v3RestoreActivationInspection?.blocked) return { title: "备份恢复仍有未完成步骤", message: "请在备份恢复中检查原操作及已保留的数据，不能通过另建空库绕过。", action: "backup", alternatives: false };
  if (plugin._v3WorkspaceRecoveryState?.invalid) return { title: "无法确认恢复记录", message: "恢复记录无法验证。请保留原记录和文件，完成检查后再继续。", action: "retry", alternatives: false };
  const activation = failure?.error && workspaceActivationFailureDetail(failure.error);
  if (isInternalArtifactRoot(activation?.stage)) return { title: "阅读库设置仍有剩余步骤", message: `${location}请检查可核验的原操作，只继续剩余步骤。`, action: "continue", alternatives: false };
  if (failure?.phase === "location") return { title: "阅读库位置不符合当前规则", message: "配置中的位置属于保留范围或位于另一阅读库内。请明确检查一个合法的 Vault 内阅读库；原关联和文件保持不变，不会回退默认位置。", action: "associate", alternatives: false };
  if (binding?.kind === "invalid") return { title: "无法确认阅读库关联", message: binding.unsupportedVersion
    ? `${uiText("This association record belongs to an unsupported version. Use a compatible plugin or explicitly repair the association below.")} ${uiText("The original association record will not be replaced automatically.")}`
    : "关联记录无法验证。请检查并明确确认要使用的阅读库；不会猜测默认位置或覆盖现有文件。", action: "associate", alternatives: true };
  if (failure?.workspaceIdentityConflict === true && binding?.kind === "bound" && failure.workspaceRoot === binding.root) return {
    title: uiText("The reading library identity at {0} does not match the saved association", binding.root),
    message: uiText("The folder {0} contains a different reading library identity. The saved association and all existing files are unchanged. Check the workspace identity or its original recovery operation before continuing.", binding.root),
    primaryLabel: uiText("Check workspace identity or the original recovery operation"), recheckLabel: uiText("Recheck the reading library"), action: "recover", alternatives: true,
    originalLocation: true,
  };
  if (failure?.error?.cause?.kind === "workspace-index-not-current" && binding?.kind === "bound") return {
    title: uiText("The reading library association is saved"), message: failure.error.message,
    primaryLabel: uiText("Recheck the reading library"), action: "retry", alternatives: false,
  };
  if (failure?.phase === "identity" && binding?.kind === "bound") return { title: "阅读库关联或启动仍需核对", message: `${location}当前关联身份已保留。请检查目标与已完成的关联事实，不要重新创建阅读库。`, action: "retry", alternatives: true };
  if (failure?.error?.code === "missing" && binding?.kind === "bound") return {
    title: uiText("The original reading library is unavailable"),
    message: uiText("Original location: {0}. The folder or required files may be missing. The association is unchanged; no replacement library was created.", binding.root),
    primaryLabel: uiText("Check the original reading library"), action: "retry", alternatives: true, originalLocation: true,
  };
  if (["security-rejected", "unsupported", "conflict"].includes(failure?.error?.code)) return { title: "阅读库尚不符合启用条件", message: `${location}请检查标识、版本或目录结构。已有内容会保留，关联其他位置不能代替修复当前文件。`, action: "recover", alternatives: true };
  return { title: "尚未完成阅读库检查", message: `${location}目前还不能确定阅读库是否可用。请完成检查；这不表示数据已丢失或恢复已经失败。`, action: "retry", alternatives: true };
}
export function appendV3WorkspaceRecoveryActions(plugin, parent, isCurrent, openBackupRestore, { allowTechnicalVisibility = true, settingsLocation = false, closeOriginSettings } = {}) {
  const presentation = v3InitializationFailurePresentation(plugin);
  parent.classList.add("obe-initialization", "obe-initialization-failure");
  parent.createEl("h2", { text: presentation.title });
  const original = settingsLocation && presentation.originalLocation && plugin._v3WorkspaceBinding?.kind === "bound";
  if (original) parent.createEl("p", { text: uiText("Original association location: {0}", plugin._v3WorkspaceBinding.root) });
  const status = parent.createEl("p", { text: presentation.message });
  status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite"); status.setAttribute("aria-atomic", "true");
  const failure = plugin._v3WorkspaceFailure, bindingAtRender = plugin._v3WorkspaceBinding;
  const setupAtRender = plugin._v3KnownWorkspaceSetup || plugin._v3WorkspaceSetup;
  const button = (target, text, cls, action, primary = false) => {
    const control = target.createEl("button", { cls: `obe-setup-btn ${cls}${primary ? " obe-initialization-primary" : ""}`, text });
    control.type = "button";
    control.addEventListener("click", () => invokeV3UiAction(async () => {
      const setupNow = plugin._v3KnownWorkspaceSetup || plugin._v3WorkspaceSetup;
      const bindingSame = plugin._v3WorkspaceBinding === bindingAtRender || bindingAtRender && plugin._v3WorkspaceBinding
        && sameWorkspaceBinding(bindingAtRender, plugin._v3WorkspaceBinding);
      const setupSame = setupNow === setupAtRender || setupNow && setupAtRender && setupNow.kind === setupAtRender.kind
        && setupNow.readable === setupAtRender.readable && setupNow.present === setupAtRender.present && setupNow.serialized === setupAtRender.serialized;
      if (!isCurrent() || !parent.contains(control) || control.disabled || plugin._v3WorkspaceFailure !== failure || !bindingSame || !setupSame) return;
      control.disabled = true;
      try { await action(control); } finally { if (isCurrent() && parent.contains(control)) control.disabled = false; }
    }));
    return control;
  };
  const openInitialization = (control, options) => plugin._openV3InitializationDialog({ ...options, returnFocus: control, openBackupRestore, closeOriginSettings });
  const actions = {
    retry: [settingsLocation ? uiText("Recheck") : plugin._v3WorkspaceBinding?.kind === "bound" ? "检查原位置" : "重新检查", "obe-v3-workspace-retry", () => plugin._retryV3WorkspaceInitialization()],
    setup: ["检查原建库操作", "obe-v3-binding-setup", () => plugin._inspectV3InterruptedWorkspaceSetup(isCurrent, setupAtRender.locator.root)],
    continue: ["检查并继续原设置", "obe-v3-workspace-init-continue", () => plugin._continueV3WorkspaceInitialization(undefined, null, isCurrent)],
    recover: ["检查原恢复操作", "obe-v3-workspace-recover", () => openV3WorkspaceRecovery(plugin)],
    backup: ["检查备份恢复", "obe-v3-binding-restore", control => openBackupRestore?.(control)],
    associate: [settingsLocation ? uiText("Check reading library association") : "检查阅读库关联", "obe-v3-binding-inspect", control => openInitialization(control, { useExisting: true })],
    // Obsidian exposes no public programmatic reload API here. Do not bypass
    // unsaved-content protection with private commands or location.reload().
    reload: [presentation.primaryLabel, "obe-v3-workspace-reload", () => new Notice(presentation.message)],
    "restore-reload": ["查看完全退出步骤", "obe-v3-workspace-reload", () => new Notice(presentation.message)],
  };
  const selected = actions[presentation.action];
  button(parent, presentation.primaryLabel ?? selected[0], selected[1], selected[2], true);
  if (presentation.alternatives && presentation.action === "recover") button(parent, presentation.recheckLabel || "重新检查", "obe-v3-workspace-retry", actions.retry[2]);
  if (presentation.alternatives) {
    const choices = parent.createEl("details", { cls: "obe-initialization-other-actions" });
    choices.createEl("summary", { text: uiText("Other recovery options") });
    if (original) button(choices, uiText("Look for the original library in another folder"), "obe-v3-binding-find-original",
      control => openInitialization(control, { useExisting: true, locationIntent: { kind: "original", binding: bindingAtRender } }));
    if (presentation.action !== "associate") button(choices, uiText(original ? "Associate a different reading library" : "Use an existing reading library"),
      "obe-v3-binding-inspect", actions.associate[2]);
    if (presentation.action !== "recover") button(choices, uiText("Check workspace identity or the original recovery operation"), "obe-v3-workspace-recover", () => openV3WorkspaceRecovery(plugin));
    button(choices, uiText("Create a reading library elsewhere"), "obe-v3-binding-elsewhere", control => openInitialization(control, { elsewhere: true }));
    button(choices, uiText("Restore from backup"), "obe-v3-binding-restore", control => openBackupRestore?.(control));
  }
  const details = parent.createEl("details", { cls: "obe-v3-binding-record" });
  details.createEl("summary", { text: uiText("Association details") });
  const binding = plugin._v3WorkspaceBinding;
  if (binding?.kind === "bound") details.createEl("p", { text: uiText("Current association: {0} · {1}", binding.root, binding.workspaceId) });
  details.createEl("pre", { text: binding?.serialized || uiText("No readable association record. The original configuration was not changed.") });
  appendV3WorkspaceFailureFacts(details, failure?.diagnostics);
  if (allowTechnicalVisibility && !configurationBlocksData(plugin) && binding?.readable !== false) button(details, uiText("Show technical workspace (advanced)"), "obe-v3-binding-show-files", () => plugin._setV3TechnicalWorkspaceVisible(true));
  details.createEl("p", { text: uiText("Diagnostics include file names and paths, not book or note contents. Nothing is uploaded automatically.") });
  button(details, uiText("Copy diagnostics"), "obe-v3-workspace-copy", control => copyV3WorkspaceDiagnostics(plugin, control.ownerDocument));
}
export function mountV3WorkspaceSettingsFailure(plugin, parent, openBackupRestore, options) {
  const root = parent.createDiv("obe-v3-workspace-settings-state");
  const state = { root, refresh: null };
  const isCurrent = () => !plugin._dataDisposed && initializationUiAvailable(plugin)
    && (!plugin.app.plugins?.plugins?.["glosstrail"] || plugin.app.plugins.plugins["glosstrail"] === plugin)
    && plugin._v3WorkspaceSettingsState === state && root.isConnected;
  const render = () => {
    root.empty();
    const summary = root.createDiv("obe-v3-workspace-settings-summary");
    summary.setAttribute("role", "status");
    if (plugin._v3RuntimeState?.enabled && !options?.showFailure) {
      const result = plugin._v3WorkspaceRecoveryResult;
      summary.setText(uiText(result?.mode === "original-marker" ? "Original marker restored; the existing workspace was not moved." : "Workspace recovered"));
      if (result?.retainedRoot) {
        root.createDiv().setText(uiText("Recovery completed. The original files were retained at {0}.", result.retainedRoot));
        root.createDiv().setText(uiText("The retained original files are not included in backups of the active workspace."));
      }
      if (result?.mode === "new-identity") root.createDiv().setText(
        uiText("After successful recovery, resume sync and let it finish, then reload every shared device before reading."));
      return;
    }
    summary.remove();
    appendV3WorkspaceRecoveryActions(plugin, root, isCurrent, openBackupRestore, options);
  };
  state.refresh = () => {
    if (isCurrent()) render();
    else if (plugin._v3WorkspaceSettingsState === state && !root.isConnected) plugin._v3WorkspaceSettingsState = null;
  };
  plugin._v3WorkspaceSettingsState = state;
  render();
  return () => { root.remove();
    if (plugin._v3WorkspaceSettingsState === state) plugin._v3WorkspaceSettingsState = null; };
}
export function openV3WorkspaceRecovery(plugin) {
  if (!v3WorkspaceRecoveryIsCurrent(plugin) || plugin._v3RuntimeState?.enabled || plugin._v3InitializationContinuation) return null;
  if (plugin._v3WorkspaceRecoveryModal) {
    autoFocus(plugin._v3WorkspaceRecoveryModal.contentEl.querySelector("button"));
    return plugin._v3WorkspaceRecoveryModal;
  }
  const modal = new V3WorkspaceRecoveryModal(plugin.app, plugin);
  plugin._v3WorkspaceRecoveryModal = modal;
  modal.open();
  return modal;
}
export function notifyV3WorkspaceRecovery(plugin, record, status) {
  if (!v3WorkspaceRecoveryIsCurrent(plugin) || plugin._v3WorkspaceRecoveryOperation !== record) return;
  if (status) record.status = status;
  plugin._v3WorkspaceRecoveryModal?._render();
}
export function createV3WorkspaceRecoveryOperation(plugin, selectedRoot) {
  const controller = new AbortController();
  const checkpoint = plugin._v3WorkspaceRecoveryState?.checkpoint || plugin._v3RecoveryVolatileCheckpoint;
  if (!checkpoint && plugin._v3WorkspaceBinding?.kind === "invalid" && !selectedRoot) throw new Error(uiText("Could not verify the workspace location. Select the folder to inspect first."));
  const targetRoot = checkpoint ? artifactWorkspaceRoot(checkpoint.stageRoot)
    : selectedRoot || plugin._v3WorkspaceBinding?.root || plugin._v3WorkspaceFailure?.workspaceRoot || unboundLibraryRoot(plugin.app.vault);
  // Binding/checkpoint paths select a target, not a host location capability.
  // Check the final root before constructing even the inactive recovery writers.
  plugin._checkV3CandidateLocation(targetRoot, plugin._v3WorkspaceBinding?.root);
  const composition = createV3CompositionInput(runtimeWorkspaceVault(plugin.app, targetRoot), {
    kind: isMobileHost(plugin.app) ? "mobile" : "desktop", subscribeLifecycle: () => () => undefined,
  });
  const runtime = createV3Runtime("workspace-recovery", { v3DataEnabled: true }, composition);
  if (!runtime.ok || !runtime.value.enabled) throw new Error("workspace-recovery-unavailable");
  const service = runtime.value.application.readerDataService;
  if (typeof service.prepareWorkspaceRecovery !== "function" || typeof service.stageWorkspaceRecovery !== "function"
    || typeof service.activateWorkspaceRecovery !== "function") {
    service.dispose?.();
    throw new Error("workspace-recovery-unsupported");
  }
  const record = { controller, service, vaultAdapter: composition.vaultAdapter, busy: false, phase: "inspect", status: "", preview: null, expectedCheckpoint: null,
    ownsHost: captureV3ConfigurationHost(plugin) };
  Object.defineProperty(record, "targetRoot", { value: targetRoot, enumerable: true, writable: false });
  record.dispose = () => {
    controller.abort();
    service.dispose?.();
    record.service = null;
    record.dispose = null;
  };
  return record;
}
export async function runV3WorkspaceRecovery(plugin, record) {
  const ownsHost = record.ownsHost || captureV3ConfigurationHost(plugin);
  const current = () => ownsHost() && v3WorkspaceRecoveryIsCurrent(plugin) && plugin._v3WorkspaceRecoveryOperation === record
    && !record.controller.signal.aborted && !configurationBlocksData(plugin);
  const context = (operation) => g2Context(operation, record.controller.signal);
  const checkPin = () => {
    if ((plugin._v3ExpectedWorkspaceId || null) !== record.pinnedWorkspaceId) {
      throw new Error(uiText("The checkpoint changed; inspect the pending recovery again."));
    }
  };
  try {
    await plugin._validateV3WorkspaceRecoveryRestoreHistory(record.preview.mode, context("workspace-recovery-restore-history"), record.vaultAdapter);
    if (!current()) return false;
    checkPin();
    const freshBinding = workspaceBindingSnapshot(await plugin._readV3OperationConfiguration(current));
    if (!current()) return false;
    if (!sameWorkspaceBinding(record.expectedBinding, freshBinding)) throw new Error(uiText("The workspace association changed. Inspect it again."));
    checkPin();
    const selectedMode = record.preview.mode === "resume" ? record.expectedCheckpoint?.mode : record.preview.mode;
    if (selectedMode === "original-marker" && record.pinnedWorkspaceId && record.preview.workspaceId !== record.pinnedWorkspaceId
      && record.bindingRepairConfirmed !== true) throw new Error(uiText("Original marker does not match the verified workspace identity"));
    // Ancestor markers may arrive after inspection/confirmation. Recheck at
    // dispatch, without weakening the service's object/absence witnesses.
    plugin._checkV3CandidateLocation(record.targetRoot, freshBinding.root);
    const staged = await record.service.stageWorkspaceRecovery(record.preview.previewId, context("workspace-recovery-stage"));
    if (!current()) return false;
    if (!staged.ok) throw staged.error;
    const checkpoint = workspaceRecoveryCheckpoint(staged.value);
    if (!checkpoint || checkpoint.targetWorkspaceId !== record.preview.workspaceId) {
      throw new Error("workspace-recovery-checkpoint-mismatch");
    }
    checkPin();
    if (checkpoint.mode === "original-marker" && record.pinnedWorkspaceId && checkpoint.targetWorkspaceId !== record.pinnedWorkspaceId
      && record.bindingRepairConfirmed !== true) {
      throw new Error(uiText("Original marker does not match the verified workspace identity"));
    }
    record.checkpoint = checkpoint;
    plugin._v3RecoveryVolatileCheckpoint = record.checkpoint;
    record.phase = "checkpoint";
    notifyV3WorkspaceRecovery(plugin, record, "Saving the recovery checkpoint…");
    // No active root may move before this exact intent survives a read-back of plugin data.
    await plugin._persistV3WorkspaceRecoveryCheckpoint(record.checkpoint, record.expectedCheckpoint);
    if (!current()) return false;
    checkPin();
    await plugin._validateV3WorkspaceRecoveryRestoreHistory(record.checkpoint.mode, context("workspace-recovery-restore-history"), record.vaultAdapter);
    if (!current()) return false;
    checkPin();
    const admitted = await plugin._readV3OperationConfiguration(current);
    if (!current()) return false;
    const checkpointState = v3WorkspaceRecoveryState(admitted);
    if (!sameWorkspaceBinding(freshBinding, workspaceBindingSnapshot(admitted)) || checkpointState.invalid
      || !v3WorkspaceRecoverySame(checkpointState.checkpoint, record.checkpoint)) {
      throw new Error(uiText("The checkpoint changed; inspect the pending recovery again."));
    }
    plugin._checkV3CandidateLocation(record.targetRoot, freshBinding.root);
    record.phase = "activate";
    notifyV3WorkspaceRecovery(plugin, record, "Activating the verified workspace…");
    const activated = await record.service.activateWorkspaceRecovery(record.checkpoint, context("workspace-recovery-activate"));
    if (!current()) return false;
    if (!activated.ok) throw activated.error;
    if (activated.value.kind !== "workspace-recovered" || activated.value.workspaceId !== record.checkpoint.targetWorkspaceId
      || activated.value.mode !== record.checkpoint.mode || !isWorkspaceRecoveryCheckpoint(activated.value.checkpoint)
      || !v3WorkspaceRecoverySame(activated.value.checkpoint, { ...record.checkpoint, phase: "activated" })
      || (record.checkpoint.mode === "new-identity" && activated.value.retainedRoot !== record.checkpoint.retainedRoot)) {
      throw new Error("workspace-recovery-identity-mismatch");
    }
    checkPin();
    record.verifiedWorkspaceId = activated.value.workspaceId;
    record.phase = "enable";
    // Only this explicitly confirmed activation may rotate the startup pin. Ordinary Retry never does.
    plugin._v3ExpectedWorkspaceId = record.checkpoint.targetWorkspaceId;
    const enabled = await plugin._initializeV3RuntimeBoundary({ validationOnly: true, recoveryCompletion: record.checkpoint });
    if (!current()) return false;
    if (!enabled) throw plugin._v3WorkspaceFailure?.error || new Error(uiText("The recovered workspace could not be enabled."));
    let cleanup = activated.value.cleanup;
    if (record.checkpoint.version === 2 && typeof record.service.finishWorkspaceRecovery === "function") {
      // O is still resume evidence until checkpoint absence survives an independent settings
      // readback. Cleanup failure after that boundary cannot undo verified publication/startup.
      try {
        const settled = await plugin._loadV3WorkspaceRecoveryState();
        if (!current()) return false;
        if (settled.invalid || settled.checkpoint || plugin._v3RecoveryVolatileCheckpoint) {
          cleanup = { status: "retained", path: record.checkpoint.stageRoot, reason: "checkpoint-clear-unconfirmed" };
        } else {
          const finished = await record.service.finishWorkspaceRecovery(activated.value.checkpoint, context("workspace-recovery-finish"));
          if (!current()) return false;
          cleanup = finished.ok && finished.value.kind === "workspace-recovered" && finished.value.workspaceId === activated.value.workspaceId
            && v3WorkspaceRecoverySame(finished.value.checkpoint, activated.value.checkpoint)
            ? finished.value.cleanup : { status: "retained", path: record.checkpoint.stageRoot, reason: "recovery-finish-unconfirmed" };
        }
      } catch {
        cleanup = { status: "retained", path: record.checkpoint.stageRoot, reason: "recovery-finish-unconfirmed" };
      }
    }
    if (!current()) return false;
    record.result = { workspaceId: activated.value.workspaceId, mode: record.checkpoint.mode, cleanup,
      retainedRoot: record.checkpoint.mode === "new-identity" ? activated.value.retainedRoot : null };
    plugin._v3WorkspaceRecoveryResult = record.result;
    record.phase = "complete";
    record.status = record.result.mode === "original-marker" ? "Original marker restored; the existing workspace was not moved." : "Workspace recovered";
    await plugin._refreshV3WorkspaceBoundaryViews();
    if (current()) new Notice(record.result.retainedRoot
      ? uiText("Recovery completed. The original files were retained at {0}.", record.result.retainedRoot)
      : uiText("Original marker restored; the existing workspace was not moved."));
    return true;
  } catch (error) {
    if (current()) {
      const code = v3DiagnosticDataProperty(error, "code"), message = v3DiagnosticDataProperty(error, "message");
      record.error = { code: typeof code === "string" ? code : "failed",
        message: typeof message === "string" ? message : uiText("Workspace files were retained; recovery is not complete.") };
      record.diagnostics = snapshotV3WorkspaceFailure(error, "recovery", record.targetRoot || "ob-ebook");
      if (plugin._v3WorkspaceFailure?.error !== error) {
        plugin._v3WorkspaceFailure = { error: record.error, phase: "recovery", diagnostics: record.diagnostics };
      }
      record.status = "Workspace files were retained; recovery is not complete.";
      await plugin._refreshV3WorkspaceBoundaryViews();
    }
    return false;
  } finally {
    record.busy = false;
    record.preview = null;
    try { record.dispose?.(); }
    catch (error) { console.error("GlossTrail: workspace recovery cleanup failed", error); }
    if (ownsHost() && v3WorkspaceRecoveryIsCurrent(plugin) && plugin._v3WorkspaceRecoveryOperation === record) {
      notifyV3WorkspaceRecovery(plugin, record);
    }
  }
}
export const V3WorkspaceRecoveryModal = class extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this._ownsHost = captureV3ConfigurationHost(plugin);
    this._request = 0;
    this._closed = false;
    this._busy = false;
    this._markerBytes = null;
    this._targetRoot = "";
  }
  onOpen() {
    this.modalEl.addClass("obe-v3-workspace-recovery");
    this._localeUnsubscribe = subscribeUiLocale(this, () => this._render());
    this._render();
  }
  _current() {
    return !this._closed && this._ownsHost() && v3WorkspaceRecoveryIsCurrent(this.plugin) && this.plugin._v3WorkspaceRecoveryModal === this;
  }
  _pending() {
    return this.plugin._v3WorkspaceRecoveryState?.checkpoint || this.plugin._v3RecoveryVolatileCheckpoint || null;
  }
  _render() {
    if (!this._current()) return;
    const opening = {};
    this._opening = opening;
    const root = this.contentEl, plugin = this.plugin, record = plugin._v3WorkspaceRecoveryOperation;
    root.empty();
    setModalTitle(this, uiText("Recover workspace"));
    const status = root.createDiv("obe-v3-workspace-recovery-status");
    status.setAttribute("role", "status");
    status.setText(uiText(record?.busy ? record.status : this._status || record?.status || "Choose a recovery method. Inspection does not change existing files."));
    if (record?.result) {
      root.createDiv().setText(uiText("Workspace identity: {0}", record.result.workspaceId));
      if (record.result.retainedRoot) {
        root.createDiv("obe-v3-workspace-retained-root").setText(uiText("Recovery completed. The original files were retained at {0}.", record.result.retainedRoot));
        root.createDiv().setText(uiText("The retained original files are not included in backups of the active workspace."));
      }
      if (record.result.mode === "new-identity") root.createDiv().setText(
        uiText("After successful recovery, resume sync and let it finish, then reload every shared device before reading."));
    }
    const error = this._error || record?.error;
    if (error) {
      const alert = root.createDiv("obe-v3-workspace-recovery-error");
      alert.setAttribute("role", "alert");
      alert.setText(uiText("Recovery blocked: {0}", error.message || error.code || "unknown"));
      appendV3WorkspaceFailureFacts(alert, this._errorDiagnostics || record?.diagnostics);
    }
    const button = (label, action) => {
      const control = root.createEl("button", { cls: "obe-setup-btn", text: uiText(label) });
      control.type = "button";
      control.addEventListener("click", () => {
        if (this._current() && this._opening === opening && !this._busy && !record?.busy) invokeV3UiAction(action);
      });
      return control;
    };
    if (record?.busy || this._busy) {
      root.createDiv().setText(uiText("Recovery is running. Closing this window does not cancel dispatched file operations."));
    } else if (!record?.result && !plugin._v3RuntimeState?.enabled) {
      const pending = this._pending();
      if (pending || plugin._v3WorkspaceRecoveryState?.invalid) {
        button("Inspect pending recovery", () => this._inspect("resume"));
        if (pending) button("Inspect pending recovery and repair association (advanced)", () => this._inspect("resume", true));
      } else {
        if (plugin._v3WorkspaceBinding?.kind === "invalid") {
          const label = root.createEl("label", { text: uiText("Workspace folder to inspect (within this Vault)") });
          const location = label.createEl("input", { cls: "obe-v3-workspace-recovery-root", attr: { type: "text", autocomplete: "off" } });
          location.value = this._targetRoot;
          location.addEventListener("input", () => {
            if (!this._current() || this._opening !== opening || this._busy || record?.busy) return;
            this._targetRoot = location.value;
            ++this._request;
            record?.dispose?.(); plugin._v3WorkspaceRecoveryOperation = null;
            this._ackOrigin = this._ackIdentity = this._ackMaintenance = this._ackAssociation = false;
            const confirm = root.querySelector(".obe-v3-workspace-recovery-confirm");
            if (confirm) confirm.disabled = true;
            status.setText(uiText("Location changed; inspect it again."));
          });
        }
        const file = root.createEl("input", { cls: "obe-v3-workspace-marker-file", attr: { type: "file", accept: ".json,application/json" } });
        file.setAttribute("aria-label", uiText("Choose the original workspace.json"));
        file.addEventListener("change", () => {
          if (this._current() && this._opening === opening && !this._busy) invokeV3UiAction(() => this._readMarker(file.files?.[0]));
        });
        const inspect = button("Inspect original marker", () => this._inspect("original-marker"));
        inspect.disabled = !this._markerBytes;
        const repair = button("Inspect original marker and repair association (advanced)", () => this._inspect("original-marker", true));
        repair.disabled = !this._markerBytes;
        root.createDiv().setText(uiText("This creates a new workspace identity. Old external links may stop working."));
        root.createDiv().setText(uiText("After successful recovery, resume sync and let it finish, then reload every shared device before reading."));
        button("Inspect identity rebuild", () => this._inspect("new-identity"));
      }
      const preview = record?.preview;
      if (preview) {
        const mode = preview.mode === "resume" ? pending?.mode : preview.mode;
        root.createDiv().setText(uiText("Workspace identity: {0}", preview.workspaceId));
        if (preview.createdAt) root.createDiv().setText(uiText("Marker timestamp: {0}", preview.createdAt));
        if (mode === "new-identity" && preview.retainedRoot) {
          root.createDiv("obe-v3-workspace-retained-root").setText(uiText("Original files will be retained at {0}.", preview.retainedRoot));
          root.createDiv().setText(uiText("The retained original files are not included in backups of the active workspace."));
        }
        const observation = {
          "source-active": "Original workspace is unchanged; the recovery copy is not active.",
          "source-preserved": "Original workspace is retained; the verified recovery copy is awaiting activation.",
          "target-active": "The recovered workspace is active; validation and startup are still pending.",
          conflict: "Recovery roots changed; inspect the conflict before continuing.",
        }[preview.observation];
        if (observation) root.createDiv("obe-v3-workspace-recovery-observation").setText(uiText(observation));
        const counts = preview.counts;
        const books = counts?.books ?? "?", notes = counts?.notes ?? "?";
        const states = counts?.states ?? "?", bookmarks = counts?.bookmarks ?? "?";
        const inventory = getUiLocale() === "en"
          ? `Recovery inventory: ${englishCount(books, "book")}, ${englishCount(notes, "note")}, ${englishCount(states, "state")}, ${englishCount(bookmarks, "bookmark")}`
          : uiText("Recovery inventory: {0} books, {1} notes, {2} states, {3} bookmarks", books, notes, states, bookmarks);
        root.createDiv().setText(inventory);
        const facts = snapshotV3WorkspaceFailure({ code: "security-rejected",
          cause: { kind: "workspace-issues", issues: preview.blockers } }, "recovery");
        appendV3WorkspaceFailureFacts(root, facts);
        if (preview.canCommit !== true || !Array.isArray(preview.blockers) || preview.blockers.length) {
          root.createDiv().setText(uiText("Review the blockers before continuing. No existing files were changed."));
        } else {
          const check = (label, name) => {
            const row = root.createEl("label", { cls: "obe-v3-workspace-recovery-check" });
            const input = row.createEl("input", { attr: { type: "checkbox" } });
            input.setAttribute("aria-label", uiText(label));
            input.checked = this[name] === true;
            row.createSpan({ text: uiText(label) });
            input.addEventListener("change", () => {
              if (this._current() && this._opening === opening) { this[name] = input.checked; updateConfirm(); }
            });
          };
          if (mode === "original-marker") {
            root.createDiv().setText(uiText("The marker's origin cannot be verified automatically."));
            check("I confirm this is the original marker for this workspace", "_ackOrigin");
          } else check("I understand this creates a new workspace identity", "_ackIdentity");
          if (record.bindingRepairNeeded) {
            const previous = record.expectedBinding.kind === "bound" ? record.expectedBinding.workspaceId : uiText("Unknown or unsupported association");
            root.createDiv("obe-v3-workspace-binding-repair-preview").setText(uiText("After verified recovery, change the association from {0} to {1}. This does not recover the previously associated library.", previous, preview.workspaceId));
            check("I confirm replacing the previous workspace association after this recovery completes", "_ackAssociation");
          }
          check("Other devices are closed and sync is paused", "_ackMaintenance");
          const confirm = button("Confirm recovery", () => this._commit(record));
          confirm.classList.add("obe-v3-workspace-recovery-confirm");
          const updateConfirm = () => {
            confirm.disabled = !["original-marker", "new-identity"].includes(mode) || !this._ackMaintenance
              || record.bindingRepairNeeded && !this._ackAssociation
              || !(mode === "original-marker" ? this._ackOrigin : this._ackIdentity);
          };
          updateConfirm();
        }
      }
    }
    root.createDiv("obe-v3-workspace-diagnostic-hint").setText(uiText("Includes file names; no book or note contents."));
    const copy = root.createEl("button", { cls: "obe-setup-btn", text: uiText("Copy workspace diagnostics") });
    copy.type = "button";
    copy.addEventListener("click", () => { if (this._current() && this._opening === opening) invokeV3UiAction(() => copyV3WorkspaceDiagnostics(plugin, copy.ownerDocument)); });
    const close = root.createEl("button", { cls: "obe-setup-btn obe-setup-btn-quiet", text: uiText("Close") });
    close.type = "button";
    close.addEventListener("click", () => { if (this._current()) this.close(); });
  }
  async _readMarker(file) {
    if (!file || !this._current() || this._busy) return;
    const request = ++this._request;
    this.plugin._v3WorkspaceRecoveryOperation?.dispose?.();
    this.plugin._v3WorkspaceRecoveryOperation = null;
    this._ackOrigin = this._ackIdentity = this._ackMaintenance = this._ackAssociation = false;
    this._busy = true;
    this._markerBytes = null;
    this._error = null;
    this._errorDiagnostics = null;
    this._status = "Reading workspace marker…";
    this._render();
    try {
      if (file.size > 16384) throw new Error(uiText("Workspace marker file is too large"));
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!this._current() || this._request !== request) return;
      if (bytes.byteLength > 16384) throw new Error(uiText("Workspace marker file is too large"));
      this._markerBytes = bytes;
    } catch (error) {
      if (this._current() && this._request === request) this._error = { message: error.message };
    } finally {
      if (this._current() && this._request === request) { this._busy = false; this._status = ""; this._render(); }
    }
  }
  async _inspect(mode, repairBinding = false) {
    if (!this._current() || this._busy || this.plugin._v3WorkspaceRecoveryOperation?.busy) return;
    const plugin = this.plugin, request = ++this._request;
    const current = () => this._current() && this._request === request;
    plugin._v3WorkspaceRecoveryOperation?.dispose?.();
    let record = { busy: true, phase: "inspect", status: "Checking workspace…", ownsHost: this._ownsHost };
    plugin._v3WorkspaceRecoveryOperation = record;
    this._busy = true;
    this._error = null;
    this._errorDiagnostics = null;
    this._ackOrigin = this._ackIdentity = this._ackMaintenance = this._ackAssociation = false;
    this._status = "Checking workspace…";
    this._render();
    try {
      await plugin._v3Startup;
      await plugin._v3WorkspaceRetry;
      if (!this._current() || this._request !== request) return;
      if (plugin._v3RuntimeState?.enabled || v3WorkspaceRecoveryHasDrafts(plugin)) {
        throw new Error(uiText("Recovery is unavailable while this reader has active sessions or pending drafts."));
      }
      const state = await plugin._loadV3WorkspaceRecoveryState();
      if (!this._current() || this._request !== request) return;
      if (state.invalid) throw new Error(uiText("Workspace recovery checkpoint is invalid; files were left unchanged."));
      const pending = this._pending();
      if (pending && mode !== "resume") throw new Error(uiText("The checkpoint changed; inspect the pending recovery again."));
      if (!repairBinding && mode === "resume" && pending?.mode === "original-marker" && plugin._v3ExpectedWorkspaceId
        && pending.targetWorkspaceId !== plugin._v3ExpectedWorkspaceId) {
        throw new Error(uiText("Original marker does not match the verified workspace identity"));
      }
      if (plugin._v3RuntimeState?.enabled || v3WorkspaceRecoveryHasDrafts(plugin)) {
        throw new Error(uiText("Recovery is unavailable while this reader has active sessions or pending drafts."));
      }
      if (mode === "original-marker" && !this._markerBytes) throw new Error(uiText("Choose a marker file before inspection"));
      const setup = workspaceSetupSnapshot(await plugin._readV3OperationConfiguration(current));
      if (!this._current() || this._request !== request) return;
      if (setup.kind !== "absent" || plugin._v3KnownWorkspaceSetup) throw new Error(uiText("The previous workspace setup has not settled. Inspect the original operation."));
      record = createV3WorkspaceRecoveryOperation(plugin, this._targetRoot);
      record.busy = true;
      plugin._v3WorkspaceRecoveryOperation = record;
      await plugin._validateV3WorkspaceRecoveryRestoreHistory(mode, g2Context("workspace-recovery-restore-history"), record.vaultAdapter);
      if (!this._current() || this._request !== request) { record.dispose?.(); return; }
      record.pinnedWorkspaceId = plugin._v3ExpectedWorkspaceId || null;
      record.expectedBinding = workspaceBindingSnapshot(await plugin._readV3OperationConfiguration(current));
      if (!this._current() || this._request !== request) { record.dispose?.(); return; }
      if (!record.expectedBinding.readable) throw new Error(uiText("Inspect the plugin configuration and unfinished recovery before changing the workspace association."));
      record.bindingRepairRequested = repairBinding === true;
      record.expectedCheckpoint = state.checkpoint;
      plugin._v3WorkspaceRecoveryOperation = record;
      const input = mode === "resume" ? { mode, checkpoint: pending }
        : { mode, ...(mode === "original-marker" ? { markerBytes: this._markerBytes.slice() } : {}),
          ...(!repairBinding && mode === "original-marker" && plugin._v3ExpectedWorkspaceId ? { expectedWorkspaceId: plugin._v3ExpectedWorkspaceId } : {}) };
      const result = await record.service.prepareWorkspaceRecovery(input, g2Context("workspace-recovery-inspect", record.controller.signal));
      if (!this._current() || this._request !== request || plugin._v3WorkspaceRecoveryOperation !== record) return;
      if (!result.ok) throw result.error;
      record.preview = result.value;
      record.bindingRepairNeeded = record.expectedBinding.kind === "invalid"
        || record.expectedBinding.kind === "bound" && (record.expectedBinding.workspaceId !== record.preview.workspaceId || record.expectedBinding.root !== record.targetRoot)
        || record.pinnedWorkspaceId && record.pinnedWorkspaceId !== record.preview.workspaceId;
      const selectedMode = record.preview.mode === "resume" ? pending?.mode : record.preview.mode;
      if (selectedMode === "original-marker" && record.bindingRepairNeeded && !record.bindingRepairRequested) {
        throw new Error(uiText("Original marker does not match the verified workspace identity"));
      }
      record.error = null;
      record.status = "";
      this._status = "";
    } catch (error) {
      if (this._current() && this._request === request) {
        this._error = { message: typeof error.message === "string" ? error.message : error.code || "unknown" };
        this._errorDiagnostics = snapshotV3WorkspaceFailure(error, "recovery", record?.targetRoot || this._targetRoot || "");
        this._status = "";
        if (record) record.status = "";
        plugin._v3WorkspaceRecoveryInspectionFailure = this._errorDiagnostics;
      }
      try { record?.dispose?.(); } catch (cleanup) { console.error("GlossTrail: workspace inspection cleanup failed", cleanup); }
    } finally {
      if (record) record.busy = false;
      if (this._current() && this._request === request) { this._busy = false; this._render(); }
    }
  }
  _commit(record) {
    const preview = record?.preview;
    const mode = preview?.mode === "resume" ? this._pending()?.mode : preview?.mode;
    if (!this._current() || !record || record !== this.plugin._v3WorkspaceRecoveryOperation || record.busy
      || preview?.canCommit !== true || !Array.isArray(preview.blockers) || preview.blockers.length || !this._ackMaintenance
      || !["original-marker", "new-identity"].includes(mode)
      || record.bindingRepairNeeded && (!this._ackAssociation || mode === "original-marker" && !record.bindingRepairRequested)
      || !(mode === "original-marker" ? this._ackOrigin : this._ackIdentity) || v3WorkspaceRecoveryHasDrafts(this.plugin)) return;
    this._error = null;
    record.bindingRepairConfirmed = record.bindingRepairNeeded && this._ackAssociation === true;
    record.busy = true;
    record.phase = "stage";
    record.status = "Preparing a verified recovery copy…";
    record.promise = runV3WorkspaceRecovery(this.plugin, record);
    this._render();
    return record.promise;
  }
  onClose() {
    this._closed = true;
    this._request++;
    this._opening = null;
    this._markerBytes = null;
    this._localeUnsubscribe?.();
    this._localeUnsubscribe = null;
    const record = this.plugin._v3WorkspaceRecoveryOperation;
    // A dispatched commit belongs to the plugin, not this SDK window. A replacement can observe it.
    if (record && (!record.busy || record.phase === "inspect")) {
      try { record.dispose?.(); } catch (error) { console.error("GlossTrail: workspace recovery cleanup failed", error); }
      if (this.plugin._v3WorkspaceRecoveryOperation === record) this.plugin._v3WorkspaceRecoveryOperation = null;
    }
    if (this.plugin._v3WorkspaceRecoveryModal === this) this.plugin._v3WorkspaceRecoveryModal = null;
    this.contentEl.empty();
  }
};
export function previewV3SettingsQuote(preferences, stored) {
  // The preview is plain text, not a navigable link. Only the example destination is abbreviated.
  return formatV3ReaderQuote({ text: uiText("This is an example passage."), comment: stored ? uiText("Example note") : "" }, {
    title: uiText("Example book"), authors: [], chapter: "", uri: preferences.quoteBacklinks ? "..." : "",
    template: preferences.quoteTemplate, backlinkLabel: preferences.quoteBacklinkLabel,
    noteLabel: uiText("Note:"), bookLabel: uiText("“{0}”"),
  });
}
export function mountV3SettingsLibrary(tab, root, isCurrent) {
  const { plugin } = tab;
  const position = root.createDiv("obe-v3-settings-location");
  const blocked = configurationBlocksData(plugin);
  let backupEntry = null, backupRow = null;
  if (!blocked) {
    backupRow = new Setting(root).setName(uiText("Backup and restore"))
      .setDesc(uiText("Open the existing backup and restore panel."))
      .addButton(button => {
        button.setButtonText(uiText("Open panel"));
        button.buttonEl.classList.add("obe-v3-plugin-settings-button");
        button.buttonEl.setAttribute("aria-label", uiText("Open backup and restore"));
      });
    backupRow.settingEl.classList.add("obe-v3-plugin-settings-row");
    const entry = backupRow.settingEl.querySelector("button");
    backupEntry = mountBackupRestoreSettingsEntry(plugin, root, "Open panel", entry, backupRow.settingEl, true);
  }
  const stats = root.createDiv("obe-v3-settings-stats");
  const openBackupRestore = (returnFocus, onReturn, draft) => isCurrent() && root.isConnected
    ? backupEntry?.open(returnFocus, plugin._v3RuntimeState?.enabled !== true ? "restore" : undefined, onReturn, draft?.initialStep === "prior") : null;
  const closeOriginSettings = () => {
    if (!isCurrent()) return false;
    const settingsModal = root.closest(".modal.mod-settings");
    if (!settingsModal?.isConnected || !settingsModal.contains(tab.containerEl)
      || (tab.app.setting?.activeTab && tab.app.setting.activeTab !== tab)) return false;
    const close = settingsModal.querySelector(":scope > .modal-close-button");
    if (close) { close.click(); return true; }
    if (tab.app.setting?.activeTab === tab && typeof tab.app.setting.close === "function") { tab.app.setting.close(); return true; }
    return false;
  };
  let disposeFailure, disposeStats, renderedFacts, statsHost;
  const render = () => {
    if (!isCurrent()) return;
    const runtime = plugin._v3RuntimeState, binding = plugin._v3WorkspaceBinding;
    const ready = !blocked && runtime?.enabled === true;
    const setup = plugin._v3KnownWorkspaceSetup || plugin._v3WorkspaceSetup;
    // A blocked inspection can describe a candidate folder, not the active library.
    const hasUnfinishedOperation = setup && setup.kind !== "absent" || plugin._v3WorkspaceRecoveryState?.checkpoint
      || plugin._v3WorkspaceRecoveryState?.invalid || plugin._v3RecoveryVolatileCheckpoint
      || !ready && plugin._v3RestoreActivationInspection?.blocked || plugin._v3RestoreReloadRequired;
    const usable = ready && binding?.kind === "bound" && !hasUnfinishedOperation
      && runtime.application?.vaultAdapter.workspaceRoot === binding.root
      && binding.workspaceId === plugin._v3WorkspaceId && binding.workspaceId === plugin._v3ExpectedWorkspaceId;
    const firstRead = !blocked && runtime?.reason === "workspace-uninitialized" && binding?.kind === "unbound"
      && binding.readable && !plugin._v3ExpectedWorkspaceId && !plugin._v3WorkspaceFailure && !hasUnfinishedOperation;
    const presentation = usable || firstRead ? null : v3InitializationFailurePresentation(plugin);
    const facts = [runtime, usable, firstRead, binding?.serialized, plugin._v3WorkspaceFailure, plugin._v3WorkspaceRecoveryResult,
      presentation?.action, presentation?.message, presentation?.primaryLabel, presentation?.alternatives, setup?.serialized];
    if (!renderedFacts || facts.some((fact, index) => fact !== renderedFacts[index])) {
      renderedFacts = facts;
      disposeFailure?.(); disposeFailure = null;
      position.replaceChildren();
      if (usable || firstRead) {
        const location = new Setting(position).setName(uiText(usable ? "Current reading library" : "Reading library location"));
        location.settingEl.classList.add("obe-v3-plugin-settings-row");
        if (usable) {
          const path = createEl(position.ownerDocument, "span"); path.className = "obe-v3-settings-workspace-path";
          path.textContent = binding.root;
          const description = createFragment(position.ownerDocument); description.append(path);
          location.setDesc(description);
        } else location.setDesc(uiText("No reading library is associated yet."));
        location.addButton(button => {
          button.buttonEl.classList.add("obe-v3-plugin-settings-button");
          button.setButtonText(uiText(usable ? "Switch reading library" : "Set up a reading library")).onClick(() => {
            if (!isCurrent() || !position.contains(button.buttonEl) || plugin._v3RuntimeState !== runtime
              || !plugin._v3WorkspaceBinding || !sameWorkspaceBinding(binding, plugin._v3WorkspaceBinding)) return;
            const locationIntent = { kind: usable ? "switch" : "setup", binding, runtime };
            plugin._openV3InitializationDialog({ locationIntent, returnFocus: button.buttonEl, openBackupRestore, closeOriginSettings });
          });
        });
      }
      if (presentation || usable && plugin._v3WorkspaceRecoveryResult) {
        disposeFailure = mountV3WorkspaceSettingsFailure(plugin, position, openBackupRestore,
          { allowTechnicalVisibility: false, settingsLocation: true, closeOriginSettings, showFailure: !!presentation });
      }
      if (backupRow) backupRow.settingEl.hidden = !(ready || firstRead || presentation?.alternatives);
    }
    const host = ready ? plugin._getV3LocalReadingStats() : null;
    if (host !== statsHost) {
      disposeStats?.(); disposeStats = null;
      statsHost = host;
      stats.replaceChildren();
      if (host) disposeStats = mountLocalReadingStatsSettings({ root: stats, host, uiText, sharedStats: plugin._v3LocalStats?.shared?.ui, mobile: isMobileHost(tab.app),
        isCurrent: () => isCurrent() && plugin._v3LocalStats?.host === host && stats.isConnected,
        confirmClear: request => openV3StatsClearDialog({ app: tab.app, mobile: isMobileHost(tab.app), ...request }),
      });
      else new Setting(stats).setName(uiText("Record reading time"))
        .setDesc(uiText("Reading statistics are unavailable"));
    }
  };
  const location = { tab, refresh: () => {
    if (plugin._v3WorkspaceSettingsLocation !== location || !isCurrent() || !root.isConnected) return;
    // Readiness can change before a restore receipt settles. Refresh status
    // without unmounting the embedded backup task or stealing its focus.
    if (configurationBlocksData(plugin) !== blocked) tab._page.remount();
    else render();
  } };
  const unsubscribeLocale = subscribeUiLocale(tab, () => {
    if (!isCurrent() || !root.isConnected) return;
    // Keep pending preference drafts and a live backup task mounted. Only the
    // read-only location and action labels here need a fresh render.
    renderedFacts = null;
    render();
    backupRow?.setName(uiText("Backup and restore")).setDesc(uiText("Open the existing backup and restore panel."));
    if (backupEntry) {
      backupEntry.entry.textContent = uiText("Open panel");
      backupEntry.entry.setAttribute("aria-label", uiText("Open backup and restore"));
    }
  });
  plugin._v3WorkspaceSettingsLocation = location;
  render();
  return () => {
    unsubscribeLocale(); disposeStats?.(); disposeFailure?.(); backupEntry?.dispose();
    if (plugin._v3WorkspaceSettingsLocation === location) plugin._v3WorkspaceSettingsLocation = null;
  };
}
export const V3SettingsTab = class extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    plugin.register(() => this.hide());
  }
  getSettingDefinitions() {
    // Index the localized controls without mounting the page or touching the Vault.
    return [{
      name: getPluginDisplayName(this.plugin, uiText("Book reader")),
      aliases: uiSearchAliases(["Interface language", "Copied quote", "Custom quote format", "Reading layout",
        "Reading library", "Switch reading library", "Backup and restore", "Record reading time",
        "Translation", "Translation target", "Open the guide"]),
      render: setting => {
        const root = setting.settingEl;
        root.classList.remove("setting-item");
        const remount = () => this.mount(root, remount);
        remount();
        return () => { if (this._page?.remount === remount) this.hide(); };
      },
    }];
  }
  mount(root, remount) {
    this.hide();
    const { plugin } = this;
    root.replaceChildren();
    const page = { remount }; this._page = page;
    const current = () => this._page === page && !plugin._dataDisposed
      && (!this.app.plugins?.plugins?.["glosstrail"] || this.app.plugins.plugins["glosstrail"] === plugin);
    const disabled = plugin._v3RuntimeState?.reason === "flag-off";
    page.dispose = mountV3PluginSettingsUi({ root, app: this.app, mobile: isMobileHost(this.app), version: plugin.manifest.version,
      getDisplayName: () => getPluginDisplayName(plugin, uiText("Book reader")),
      isCurrent: current, blocked: configurationBlocksData(plugin) || disabled,
      ...(disabled ? { blockedMessage: "The reading library is disabled in this Vault. Books and notes are unchanged." } : {}),
      getPreferences: () => plugin._v3PluginPreferences || readV3PluginPreferences(undefined),
      savePreferences: patch => current() && root.isConnected ? plugin._saveV3PluginPreferences(patch) : Promise.reject(new Error("settings-view-closed")),
      previewQuote: previewV3SettingsQuote,
      openGuide: () => { if (current()) plugin.openReaderGuide?.(); },
      mountLibrary: container => mountV3SettingsLibrary(this, container, current),
    });
  }
  hide() {
    const page = this._page; this._page = null;
    page?.dispose?.();
  }
};
