import { Notice, Plugin, type App, type Command, type PluginManifest, type WorkspaceLeaf } from "obsidian";
import { uiText } from "./i18n";
import { resolveUiLocale, setUiLocale } from "./i18n";
import { LIBRARY_VIEW_TYPE } from "./library-view";
import { V3LibraryView } from "./library-view/v3-library-view";
import { getPluginDisplayName } from "./plugin-display-name";
import { ReaderGuideModal } from "./reader-guide";
import { startG2AfterLayoutReady } from "./data/g2-startup";
import {
  applyDeviceProfile,
  autoFocus,
  detectDeviceKey,
  isMobileHost,
  deviceKeys,
  V3_DEFAULT_SETTINGS,
} from "./reader-layout";
import { V3MobileReaderModal } from "./reader-host/v3-hosts";
import {
  configurationBlocksData,
  configuredV3DataEnabled,
  copyV3DiagnosticsForPlugin,
  copyV3WorkspaceDiagnostics,
  mergeV3Settings,
  obsidianUiLanguage,
  openV3WorkspaceRecovery,
  readablePluginConfiguration,
  v3PluginMethods,
  v3SettingsSnapshot,
  V3SettingsTab,
  v3WorkspaceRecoveryIsCurrent,
} from "./v3-plugin-orchestration.js";
import {
  closeOwnedV3ReaderHost,
  invokeV3UiAction,
  isV3ReaderMode,
  openV3BookNoteBacklink,
  readerContentReady,
  subscribeUiLocale,
  V3_VIEW_TYPE,
} from "./v3-reader-orchestration.js";
import { V3ReaderView } from "./v3-reader-view.js";
import { sameWorkspaceBinding, workspaceBindingSnapshot, workspaceSetupSnapshot } from "./workspace-binding";

interface LocalizedCommandEntry {
  readonly command: Command;
  readonly nameKey: string;
  readonly nameArgs: readonly unknown[];
}

interface WorkspaceLeafWithRoute extends WorkspaceLeaf {
  view: WorkspaceLeaf["view"] & {
    plugin?: unknown;
    _g2Closed?: boolean;
    _g2HomeUi?: { resetHomeScroll?: () => void; element?: { isConnected?: boolean } };
    _readerUiSource?: unknown;
  };
  _v3OrdinaryRouteIntent?: {
    plugin?: unknown;
    target?: unknown;
    cancelled?: boolean;
    routeToken?: unknown;
    request?: { reader: unknown; switchRequest: unknown; routeToken: unknown };
  };
  _v3RouteOwner?: {
    plugin?: unknown;
    retired?: boolean;
  };
}

interface AppWithInternals extends App {
  isMobile?: boolean;
  plugins?: { plugins?: Record<string, unknown>; enabledPlugins?: ReadonlySet<string> };
  workspace: App["workspace"] & {
    openPopoutLeaf?: () => WorkspaceLeaf;
    activeLeaf?: WorkspaceLeafWithRoute | null;
  };
}

/** Root Obsidian Plugin class bridging the clean-room hosts and V3 domain orchestration. */
export class GlossTrailPlugin extends Plugin {
  settings: Record<string, unknown>;
  _openReaderModal: V3MobileReaderModal | null = null;
  _localizedCommands: LocalizedCommandEntry[] = [];
  _libraryRibbonEl: HTMLElement | null = null;
  _localeUnsubscribe: (() => void) | null = null;
  _v3RuntimeState: { enabled?: boolean; reason?: string } | null = null;
  _v3RuntimeDispose: (() => void) | null = null;
  _v3Startup: Promise<void> = Promise.resolve();
  _v3StartupFailureReported: Promise<void> | null = null;
  _v3OrdinaryOpening: unknown = null;
  _v3ConfigurationLoadFailure: unknown = null;
  _v3WorkspaceBinding: ReturnType<typeof workspaceBindingSnapshot> | null = null;
  _v3WorkspaceSetup: ReturnType<typeof workspaceSetupSnapshot> | null = null;
  _v3KnownWorkspaceSetup: ReturnType<typeof workspaceSetupSnapshot> | null = null;
  _v3ExpectedWorkspaceId: string | null = null;
  _v3Exclusive = false;
  _v3PluginPreferences: unknown = null;
  _v3ReaderLoading: { ui?: { active?: boolean; element?: HTMLElement } } | null = null;
  _v3SettingsTab: V3SettingsTab | null = null;
  _dataDisposed = false;
  _libraryOpening: Promise<void> | null = null;
  _settingsSaveTail: Promise<void> = Promise.resolve();
  _settingsSaveBaseline: Record<string, unknown> | null = null;
  _g2Readers = new Set<unknown>();
  private readerGuide: ReaderGuideModal | null = null;

  // Methods dynamically merged onto GlossTrailPlugin.prototype from v3PluginMethods.
  declare _installV3WorkspaceExplorerVisibility: () => void;
  declare _initializeV3RuntimeBoundary: () => Promise<void>;
  declare _observeV3WorkspaceRecoveryState: (data: unknown) => void;
  declare _configurationUnavailable: (cause: unknown) => void;
  declare _publishV3PluginPreferences: (persisted: unknown) => void;
  declare _saveVerifiedPluginConfiguration: (
    data: Record<string, unknown>,
    scope?: {
      keys: string[];
      profile: { key: string; values: Record<string, unknown> } | null;
      current: () => boolean;
    },
  ) => Promise<{ settings?: Record<string, unknown> }>;
  declare _openV3BackupRestoreDialog: (context: Record<string, unknown>) => unknown;
  declare _retryV3WorkspaceInitialization: () => Promise<void>;
  declare refreshLocale: () => void;

  constructor(app: App, manifest: PluginManifest) {
    super(app, manifest);
    // Keep V3 disabled in memory until loadAll validates readable plugin configuration.
    this.settings = { ...V3_DEFAULT_SETTINGS, v3DataEnabled: false };
  }

  override async onload(): Promise<void> {
    const app = this.app as AppWithInternals;
    // The previous package shares our protocol, views and library. Never start a second writer.
    const legacyEnabled = () => app.plugins?.enabledPlugins?.has?.("ob-ebook") || app.plugins?.plugins?.["ob-ebook"];
    const checkLegacy = () => {
      if (!legacyEnabled()) return;
      setUiLocale(resolveUiLocale({ systemLocale: obsidianUiLanguage() }));
      const message = uiText("Disable the previous plugin (ob-ebook) before enabling GlossTrail.");
      new Notice(message);
      throw new Error(message);
    };
    checkLegacy();
    await this.loadAll();
    if (this._dataDisposed) return;
    checkLegacy();

    this._installV3WorkspaceExplorerVisibility();

    if (this.settings.v3DataEnabled === true) {
      const startup = this._v3Startup = startG2AfterLayoutReady(app.workspace, async () => {
        const owner = app.plugins?.plugins?.["glosstrail"];
        if (this._dataDisposed || this.settings.v3DataEnabled !== true || (owner && owner !== this)) return;
        await this._initializeV3RuntimeBoundary();
      });
      void startup.catch((error: unknown) => {
        const owner = app.plugins?.plugins?.["glosstrail"];
        if (this._dataDisposed || this._v3Startup !== startup || this.settings.v3DataEnabled !== true || (owner && owner !== this)) return;
        this._v3StartupFailureReported = startup;
        this._v3RuntimeState = { enabled: false, reason: "not-wired" };
        console.error("GlossTrail: G2 layout-ready startup failed", error);
        new Notice(uiText("The library runtime could not be started"));
      });
    } else {
      await this._initializeV3RuntimeBoundary();
    }

    this.register(() => {
      this.closeReaderGuide();
      for (const reader of this._g2Readers) closeOwnedV3ReaderHost(reader);
    });
    this._localeUnsubscribe = subscribeUiLocale(this, () => this.refreshLocale());

    this.registerView(V3_VIEW_TYPE, (leaf) => {
      const typedLeaf = leaf as WorkspaceLeafWithRoute;
      const reader = new V3ReaderView(typedLeaf, this);
      this._g2Readers.add(reader);
      const opening = typedLeaf._v3OrdinaryRouteIntent;
      if (opening?.plugin === this && opening.target === typedLeaf) {
        (reader as unknown as Record<string, unknown>)._v3OrdinaryRouteIntent = opening;
        (reader as unknown as Record<string, unknown>)._v3LoadingRouted = true;
        if (!opening.cancelled && this._v3OrdinaryOpening === opening && !opening.request) {
          opening.request = { reader, switchRequest: null, routeToken: opening.routeToken };
        }
      }
      const routeOwner = typedLeaf._v3RouteOwner;
      if (routeOwner?.plugin === this && !routeOwner.retired) {
        (reader as unknown as Record<string, unknown>)._v3RouteOwner = routeOwner;
      }
      return reader;
    });

    this.registerView(LIBRARY_VIEW_TYPE, (leaf) => new V3LibraryView(leaf, this as never));

    if (this.settings.v3DataEnabled === true) {
      void this._v3Startup.then(async () => {
        if (this._dataDisposed || !this._v3RuntimeState?.enabled) return;
        try {
          const retained = app.workspace.getLeavesOfType(LIBRARY_VIEW_TYPE) as WorkspaceLeafWithRoute[];
          if (retained.some((leaf) => leaf.view.plugin && leaf.view.plugin !== this)) {
            await this.openLibrary();
          }
        } catch (error) {
          if (this._dataDisposed) return;
          console.error("GlossTrail: G3 Library view restoration failed", error);
          new Notice(uiText("Reader unavailable"));
        }
      }, () => {
        // Startup boundary errors are already reported by the startup catcher.
      });
    }

    this.registerObsidianProtocolHandler("ob-ebook-open", (params) => {
      if (Object.prototype.hasOwnProperty.call(params, "workspace")) {
        void openV3BookNoteBacklink(this, params);
      }
    });

    if (this.settings.v3DataEnabled === true) {
      try {
        this.registerExtensions(["epub"], V3_VIEW_TYPE);
      } catch (error) {
        console.warn("GlossTrail: V3 EPUB extension registration unavailable", error);
        new Notice(uiText("EPUB file opening is handled by another plugin. Open imported books from Library."));
      }
    }

    const addLocalizedCommand = (spec: {
      id: string;
      nameKey: string;
      nameArgs?: readonly unknown[];
      callback?: () => unknown;
      checkCallback?: (checking: boolean) => boolean;
    }): Command => {
      const { nameKey, nameArgs = [], ...commandSpec } = spec;
      const command = this.addCommand({
        ...commandSpec,
        name: uiText(nameKey, ...nameArgs),
      });
      this._localizedCommands.push({ command, nameKey, nameArgs });
      return command;
    };

    this._libraryRibbonEl = this.addRibbonIcon("book-open", uiText("{0} — Library", getPluginDisplayName(this, uiText("Book reader"))), () => {
      void this.openLibrary(false, { homeAtTop: true });
    });
    this._libraryRibbonEl?.setAttribute("aria-label", uiText("{0} — Library", getPluginDisplayName(this, uiText("Book reader"))));

    addLocalizedCommand({
      id: "open-library",
      nameKey: "Open library",
      callback: () => this.openLibrary(false, { homeAtTop: true }),
    });
    addLocalizedCommand({
      id: "open-library-window",
      nameKey: "Open library in a new window",
      callback: () => this.openLibrary(true),
    });
    addLocalizedCommand({
      id: "show-onboarding",
      nameKey: "Open the guide",
      checkCallback: (checking) => {
        if (!this.ownsReaderGuide()) return false;
        if (!checking) this.openReaderGuide();
        return true;
      },
    });
    addLocalizedCommand({
      id: "search-in-book",
      nameKey: "Search in book",
      checkCallback: (checking) => {
        if (this._dataDisposed) return false;
        if (this.settings.v3DataEnabled !== true || this._v3RuntimeState?.enabled !== true) return false;
        const activeView = this.app.workspace.getActiveViewOfType(V3ReaderView);
        const target = (readerContentReady(activeView) ? activeView : this._openReaderModal) as {
          _v3Loading?: { ui?: { active?: boolean } };
          contentEl?: HTMLElement;
          togglePanel?: (panel: string) => void;
          _togglePanel?: (panel: string) => void;
          _findInput?: HTMLElement | null;
        } | null;
        if (!readerContentReady(target) || !isV3ReaderMode(target) || target?._v3Loading?.ui?.active) return false;
        const routeLoading = this._v3ReaderLoading?.ui;
        if (routeLoading?.active && target?.contentEl && routeLoading.element?.parentElement?.contains(target.contentEl)) {
          return false;
        }
        if (!checking && target) {
          (target.togglePanel || target._togglePanel)?.call(target, "find");
          if (target._findInput) autoFocus(target._findInput, 80);
        }
        return true;
      },
    });
    addLocalizedCommand({
      id: "backup-and-restore",
      nameKey: "Backup and restore",
      checkCallback: (checking) => {
        if (this._dataDisposed || configurationBlocksData(this)) return false;
        if (!checking) {
          const activeView = (this.app as AppWithInternals).workspace.activeLeaf?.view;
          const context = activeView?.plugin === this && activeView._g2HomeUi?.element?.isConnected
            ? { kind: "plugin-page", owner: activeView, ownerKind: "library" }
            : { kind: "command" };
          this._openV3BackupRestoreDialog(context);
        }
        return true;
      },
    });
    addLocalizedCommand({
      id: "retry-v3-workspace",
      nameKey: "Retry workspace validation",
      checkCallback: (checking) => {
        if (this.settings.v3DataEnabled !== true || this._dataDisposed || this._v3RuntimeState?.enabled) return false;
        if (!checking) void invokeV3UiAction(() => this._retryV3WorkspaceInitialization());
        return true;
      },
    });
    addLocalizedCommand({
      id: "recover-v3-workspace",
      nameKey: "Recover workspace",
      checkCallback: (checking) => {
        if (!v3WorkspaceRecoveryIsCurrent(this) || this._v3RuntimeState?.enabled) return false;
        if (!checking) openV3WorkspaceRecovery(this);
        return true;
      },
    });
    addLocalizedCommand({
      id: "copy-v3-workspace-diagnostics",
      nameKey: "Copy workspace diagnostics",
      checkCallback: (checking) => {
        if (!v3WorkspaceRecoveryIsCurrent(this) || this._v3RuntimeState?.enabled) return false;
        if (!checking) void invokeV3UiAction(() => copyV3WorkspaceDiagnostics(this));
        return true;
      },
    });
    addLocalizedCommand({
      id: "copy-v3-diagnostics",
      nameKey: "Copy diagnostics",
      checkCallback: (checking) => {
        if (this.settings.v3DataEnabled !== true || this._dataDisposed === true) return false;
        if (!checking) void invokeV3UiAction(() => copyV3DiagnosticsForPlugin(this));
        return true;
      },
    });

    const settingsTab = new V3SettingsTab(app, this);
    this._v3SettingsTab = settingsTab;
    this.addSettingTab(settingsTab);
  }

  private ownsReaderGuide(): boolean {
    const owner = (this.app as AppWithInternals).plugins?.plugins?.["glosstrail"];
    return !this._dataDisposed && (!owner || owner === this);
  }

  openReaderGuide(): void {
    if (!this.ownsReaderGuide()) return;
    if (this.readerGuide) { this.readerGuide.focusGuide(); return; }
    const guide: ReaderGuideModal = new ReaderGuideModal(this.app, {
      isCurrent: () => this.ownsReaderGuide() && this.readerGuide === guide,
      onClose: () => { if (this.readerGuide === guide) this.readerGuide = null; },
    });
    this.readerGuide = guide;
    try { guide.open(); }
    catch (error) { this.closeReaderGuide(); throw error; }
  }

  closeReaderGuide(): void {
    const guide = this.readerGuide;
    this.readerGuide = null;
    guide?.close();
  }

  async openLibrary(inNewWindow = false, { homeAtTop = false }: { homeAtTop?: boolean } = {}): Promise<void> {
    if (this._dataDisposed) return;
    if (!inNewWindow && this._libraryOpening) return this._libraryOpening;

    const app = this.app as AppWithInternals;
    const existing = app.workspace.getLeavesOfType(LIBRARY_VIEW_TYPE) as WorkspaceLeafWithRoute[];
    for (const leaf of existing) {
      if (leaf.view.plugin && leaf.view.plugin !== this) leaf.detach();
    }

    const revealWorkspaceLeaf = async (target: WorkspaceLeaf): Promise<void> => {
      const workspace = app.workspace;
      // revealLeaf is absent on some supported hosts. Test the capability
      // before invoking it, and leave errors from a supported reveal visible.
      const reveal: unknown = Reflect.get(workspace, "revealLeaf");
      if (typeof reveal === "function") {
        await (reveal as (leaf: WorkspaceLeaf) => unknown).call(workspace, target);
      } else if (Reflect.get(workspace, "activeLeaf") !== target) {
        workspace.setActiveLeaf(target, { focus: true });
      }
    };

    const owned = existing.find((leaf) => leaf.view.plugin === this && !leaf.view._g2Closed);
    if (owned && !inNewWindow) {
      const view = owned.view;
      await revealWorkspaceLeaf(owned);
      if (homeAtTop) {
        if (!this._dataDisposed && owned.view === view) view._g2HomeUi?.resetHomeScroll?.();
      }
      return;
    }

    const leaf = (inNewWindow && !isMobileHost(app) && typeof app.workspace.openPopoutLeaf === "function"
      ? app.workspace.openPopoutLeaf()
      : app.workspace.getLeaf("tab")) as WorkspaceLeafWithRoute;

    const opening = leaf.setViewState({ type: LIBRARY_VIEW_TYPE, active: true }).then(async () => {
      if (this._dataDisposed) {
        if (leaf.view.plugin === this) leaf.detach();
        return;
      }
      if (leaf.view.plugin && leaf.view.plugin !== this) return;
      await revealWorkspaceLeaf(leaf);
      if (this._dataDisposed && leaf.view.plugin === this) leaf.detach();
    });

    if (!inNewWindow) this._libraryOpening = opening;
    try {
      await opening;
    } finally {
      if (this._libraryOpening === opening) this._libraryOpening = null;
    }
  }

  async loadAll(): Promise<void> {
    const app = this.app as AppWithInternals;
    const current = (): boolean => !this._dataDisposed
      && (!app.plugins?.plugins?.["glosstrail"] || app.plugins.plugins["glosstrail"] === this);

    let data: Record<string, unknown> | null = null;
    let v3Enabled: boolean | undefined;
    try {
      data = await this.loadData() as Record<string, unknown> | null;
      v3Enabled = configuredV3DataEnabled(data);
      if (v3Enabled === undefined) throw new Error("invalid-plugin-configuration");
    } catch (cause) {
      if (current()) {
        this._configurationUnavailable(cause);
        if (!this._v3PluginPreferences) setUiLocale(resolveUiLocale({ systemLocale: obsidianUiLanguage() }));
      }
      return;
    }

    if (!current()) return;
    this._v3ConfigurationLoadFailure = null;
    const persisted = (data?.settings && typeof data.settings === "object" ? data.settings : {}) as Record<string, unknown>;
    this._v3WorkspaceBinding = workspaceBindingSnapshot(data);
    this._v3WorkspaceSetup = workspaceSetupSnapshot(data);
    if (this._v3WorkspaceSetup.kind === "pending" && !this._v3KnownWorkspaceSetup) {
      this._v3KnownWorkspaceSetup = this._v3WorkspaceSetup;
    }
    if (this._v3WorkspaceBinding.kind === "bound" && !this._v3ExpectedWorkspaceId) {
      this._v3ExpectedWorkspaceId = this._v3WorkspaceBinding.workspaceId ?? null;
    }
    if (v3Enabled) this._observeV3WorkspaceRecoveryState(data);
    if (v3Enabled) this._v3Exclusive = true;

    this.settings = {
      ...v3SettingsSnapshot(V3_DEFAULT_SETTINGS),
      ...v3SettingsSnapshot(persisted),
      v3DataEnabled: v3Enabled,
      deviceProfiles: JSON.parse(JSON.stringify(persisted.deviceProfiles ?? {})) as Record<string, unknown>,
    };
    applyDeviceProfile(this.settings);
    this.settings.pageTurnAnimation ??= V3_DEFAULT_SETTINGS.pageTurnAnimation;
    this._settingsSaveBaseline = v3SettingsSnapshot(this.settings);
    this._publishV3PluginPreferences(persisted);
  }

  /** After updating the preview, pass the keys owned by the current settings action. */
  async saveAll(changes?: Readonly<Record<string, unknown>>): Promise<void> {
    await this._saveLocalData(changes);
  }

  _saveLocalData(changes?: Readonly<Record<string, unknown>>): Promise<void> {
    const app = this.app as AppWithInternals;
    const baseline = this._settingsSaveBaseline;
    const adapter = app.vault?.adapter;
    const binding = this._v3WorkspaceBinding;
    const current = (): boolean => !this._dataDisposed
      && !configurationBlocksData(this)
      && this._settingsSaveBaseline === baseline
      && app.vault?.adapter === adapter
      && (!app.plugins?.plugins?.["glosstrail"] || app.plugins.plugins["glosstrail"] === this);

    if (configurationBlocksData(this)) return Promise.reject(new Error("plugin-configuration-unavailable"));
    if (!current()) return Promise.reject(new Error("plugin-disposed"));
    if (!baseline) return Promise.reject(new Error("plugin-configuration-unavailable"));

    const snapshot = v3SettingsSnapshot(changes ?? this.settings);
    if (changes && Object.keys(snapshot).length !== Object.keys(changes).length) {
      return Promise.reject(new Error("invalid-settings-patch"));
    }
    const key = detectDeviceKey();
    const perDevice = this.settings.perDevice === true;

    const next = (this._settingsSaveTail ?? Promise.resolve()).then(async () => {
      if (!current()) throw new Error("plugin-disposed");
      const fresh: unknown = await this.loadData();
      if (!current()) throw new Error("plugin-disposed");
      if (!readablePluginConfiguration(fresh)) throw new Error("invalid-plugin-configuration");
      // An already-open settings panel can outlive an external opt-out.
      if (configuredV3DataEnabled(fresh) !== true) throw new Error("plugin-configuration-unavailable");
      if (binding && !sameWorkspaceBinding(binding, workspaceBindingSnapshot(fresh))) {
        throw new Error("workspace-binding-changed");
      }
      // Resolve implicit edits in queue order, after preceding writes settle.
      // Explicit patches can be retried even if their preview is already shown.
      const patch = changes ? snapshot : Object.fromEntries(
        Object.entries(snapshot).filter(([name, value]) => !Object.is(baseline[name], value)),
      );
      if (!Object.keys(patch).length) return;
      const values = perDevice
        ? Object.fromEntries(deviceKeys.filter(name => Object.hasOwn(patch, name)).map(name => [name, patch[name]]))
        : {};
      const profile = Object.keys(values).length ? { key, values } : null;
      const persisted = await this._saveVerifiedPluginConfiguration(mergeV3Settings(fresh, patch, profile), {
        keys: Object.keys(patch), profile, current,
      });
      if (!current()) throw new Error("plugin-disposed");
      Object.assign(baseline, patch);
      if (profile) this.settings.deviceProfiles = persisted.settings?.deviceProfiles;
    });
    this._settingsSaveTail = next.then(() => undefined, () => undefined);
    return next;
  }
}

Object.defineProperties(GlossTrailPlugin.prototype, Object.getOwnPropertyDescriptors(v3PluginMethods));

export default GlossTrailPlugin;
