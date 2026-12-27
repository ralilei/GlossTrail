import { createEl } from "./document-elements";
import { onUiLocaleChange, uiText } from "./i18n";
import { NEW_LIBRARY_ROOT, normalizeWorkspaceRoot } from "./data/workspace-location";
import { appendSampleDescription, mountSampleUi, type SampleUiHost } from "./initialization-sample-ui";
import type { DiscoveredWorkspace, WorkspaceDiscovery } from "./initialization-workspace-discovery";

export interface InitializationCandidate { kind: "empty" | "existing"; root: string; workspaceId?: string; books?: number; removed?: number; sourceIncomplete?: boolean }
const SOURCE_INCOMPLETE = "Some original EPUBs could not be verified. You can associate the reading records and recover the originals later.";
const TARGET_CHANGED = "The reading library at {0} has changed. The current association has not changed. Recheck the selected library.";
const TARGET_UNVERIFIED = "Could not verify the selected reading library at {0}. Recheck it before continuing.";
const UNCONFIRMED = "The operation did not return a confirmed result. Recheck the reading library before retrying; existing files will not be overwritten.";
export interface InitializationSubmission { associationCommitted: boolean; runtimeReady: boolean; cancelled?: boolean; targetRecheck?: "changed" | "unverified" }
export interface InitializationReturnDraft { initialStep: "prior"; initialPath?: string }
export interface InitializationLayer {
  content: HTMLElement;
  setTitle(title: string): void;
  close(): void;
}
export interface InitializationUiHost {
  isCurrent(): boolean;
  vaultName: string;
  inspect(root: string, signal: AbortSignal, existingOnly?: true): Promise<InitializationCandidate>;
  /** Only the unbound first-read entry looks for existing libraries across the Vault. */
  discoverExistingWorkspaces?(signal: AbortSignal): Promise<WorkspaceDiscovery>;
  /** Explicit retry can observe a binding that was absent at first entry. */
  recheckWorkspaceBinding?(isCurrent: () => boolean, previouslyVerified: readonly DiscoveredWorkspace[]): Promise<"none" | "ready" | "blocked">;
  /** Existing metadata-only count of eligible EPUB files used by maintenance flows. */
  discoverVaultBooks?(root: string, signal: AbortSignal): Promise<number>;
  /** First-read count of distinct importable books, matching the importer's grouping. */
  discoverImportableBooks?(root: string, signal: AbortSignal): Promise<number>;
  /** Keep the native host modal title in sync with the current mode and locale. */
  onTitleChange?(localizedTitle: string): void;
  create(root: string, isCurrent: () => boolean): Promise<InitializationSubmission>;
  associate(root: string, isCurrent: () => boolean, expectedWorkspaceId?: string): Promise<InitializationSubmission>;
  chooseFolder(signal: AbortSignal): Promise<string | null>;
  openBackup(returnFocus?: HTMLElement, onReturn?: () => void, draft?: InitializationReturnDraft): void;
  /** Opens an inline Home layer. A null result means the current owner retired. */
  openLayer?(title: string, onBack: (nativeClosed?: boolean, restoreFocus?: boolean) => void): InitializationLayer | null;
  inspectOriginal(root: string): void;
  /** Open the existing Vault EPUB import surface after workspace creation. */
  openVaultImport?(root: string): Promise<unknown>;
  ready(automatic?: boolean): Promise<unknown>;
  showRemaining(): Promise<unknown>;
  sampleHost?: (root: string, isCurrent: () => boolean) => SampleUiHost;
}

function randomStatusId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function locationInspectionFailure(error: unknown): { key: string; invalid: boolean } {
  const message = error instanceof Error ? error.message : "";

  if (message === "workspace-location-occupied") {
    return {
      key: "This folder is not empty and is not a verified reading library. Choose another location; its files are unchanged.",
      invalid: false,
    };
  }

  if (message === "workspace-setup-pending") {
    return {
      key: "Check the original unfinished operation before using this location.",
      invalid: false,
    };
  }

  return {
    key: "This location could not be verified. Keep its files, inspect the original location or unfinished task, or choose another location.",
    invalid: true,
  };
}

function commitWorkspace(
  host: InitializationUiHost,
  kind: InitializationCandidate["kind"],
  root: string,
  isCurrent: () => boolean,
  workspaceId?: string,
) {
  if (kind === "existing") {
    return host.associate(root, isCurrent, workspaceId);
  }

  return host.create(root, isCurrent);
}

async function openReadyLibrary(host: InitializationUiHost, automatic = false): Promise<boolean> {
  try {
    const result = automatic ? await host.ready(true) : await host.ready();
    return result !== false;
  } catch {
    return false;
  }
}

function mountSampleContinuation(
  parent: HTMLElement,
  host: InitializationUiHost,
  root: string,
  isCurrent: () => boolean,
  report: (key: string, ...args: unknown[]) => void,
  automatic: boolean,
  onOpened?: () => void,
) {
  const sampleHost = host.sampleHost?.(root, isCurrent);
  if (!sampleHost) {
    return null;
  }

  const wrappedHost: SampleUiHost = {
    ...sampleHost,
    open: async (bookId, auto) => {
      const opened = await sampleHost.open(bookId, auto);
      if (opened && isCurrent()) {
        onOpened?.();
      }
      return opened;
    },
  };

  return mountSampleUi(parent, wrappedHost, { automatic, report });
}

/** The first-read card owns volatile navigation and drafts only. Inspection is
 * read-only; only the established create/associate/import services commit. */
function mountFirstReadInitializationUi(parent: HTMLElement, host: InitializationUiHost,
  options: { initialPath?: string; initialStep?: "prior"; settingsSetup?: boolean } = {}) {
  const doc = parent.ownerDocument;
  const root = createEl(doc, "section");
  root.className = "obe-initialization obe-initialization-first-read" + (host.openLayer ? " obe-initialization-home-inline" : "");
  parent.append(root);

  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, target: HTMLElement = root) => {
    const element = createEl(doc, tag);
    if (text !== undefined) element.textContent = text;
    target.append(element);
    return element;
  };
  const text = (key: string, ...args: unknown[]) => uiText(key, ...args);

  const title = make("h2");
  title.tabIndex = -1;
  const intro = make("p");
  intro.className = "obe-initialization-intro";
  const sampleSection = make("div");
  sampleSection.className = "obe-initialization-sample";
  const sampleDescription = make("div", undefined, sampleSection);
  sampleDescription.className = "obe-initialization-sample-description";
  const status = make("p");
  status.className = "obe-initialization-status";
  status.id = `obe-initialization-status-${randomStatusId()}`;
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  status.setAttribute("aria-atomic", "true");
  root.insertBefore(status, intro);

  const primary = make("button");
  primary.type = "button";
  primary.className = "obe-initialization-primary";
  const emptyCreate = make("button");
  emptyCreate.type = "button";
  emptyCreate.className = "obe-initialization-secondary obe-initialization-empty-create";
  const settingsExisting = options.settingsSetup ? make("button") : null;
  if (settingsExisting) {
    settingsExisting.type = "button";
    settingsExisting.className = "obe-initialization-secondary";
  }
  const enterLibrary = make("button");
  enterLibrary.type = "button";
  enterLibrary.className = "obe-initialization-enter-library";
  enterLibrary.hidden = true;
  const workspaceChoices = make("div");
  workspaceChoices.className = "obe-initialization-workspace-choices";
  workspaceChoices.hidden = true;
  const workspaceRetry = make("button");
  workspaceRetry.type = "button";
  workspaceRetry.className = "obe-initialization-secondary obe-initialization-workspace-retry";
  workspaceRetry.hidden = true;

  const footer = make("div");
  footer.className = "obe-initialization-first-read-footer";
  const locationLink = make("button", undefined, footer);
  locationLink.type = "button";
  locationLink.className = "obe-initialization-location-link";
  const priorLink = make("button", undefined, footer);
  priorLink.type = "button";
  priorLink.className = "obe-initialization-prior-link";

  const location = make("details");
  location.className = "obe-initialization-location";
  location.hidden = true;
  location.open = true;
  const locationSummary = make("summary", undefined, location);
  locationSummary.className = "obe-initialization-location-summary";
  const locationEditor = make("div", undefined, location);
  locationEditor.className = "obe-initialization-location-editor";
  const pathLabel = createEl(doc, "label");
  locationEditor.append(pathLabel);
  const labelText = createEl(doc, "span");
  pathLabel.append(labelText);
  const input = make("input", undefined, pathLabel);
  input.type = "text";
  input.autocomplete = "off";
  input.className = "obe-initialization-path";
  input.setAttribute("aria-describedby", status.id);
  const picker = make("button", undefined, locationEditor);
  picker.type = "button";
  const preview = make("p", undefined, locationEditor);
  preview.className = "obe-initialization-preview";
  const original = make("button");
  original.type = "button";
  original.className = "obe-initialization-original-location";
  original.hidden = true;
  const locationBack = make("button");
  locationBack.type = "button";
  locationBack.className = "obe-initialization-back obe-initialization-location-back";

  const priorPanel = make("div");
  priorPanel.className = "obe-initialization-prior-panel";
  priorPanel.hidden = true;
  const priorExisting = make("button", undefined, priorPanel);
  priorExisting.type = "button";
  priorExisting.className = "obe-initialization-prior-existing";
  const restore = make("button", undefined, priorPanel);
  restore.type = "button";
  restore.className = "obe-initialization-prior-restore";
  const priorBack = make("button", undefined, priorPanel);
  priorBack.type = "button";
  priorBack.className = "obe-initialization-back";
  const associationBack = make("button");
  associationBack.type = "button";
  associationBack.className = "obe-initialization-back";
  root.insertBefore(location, primary);
  root.insertBefore(original, primary);
  root.insertBefore(locationBack, primary);

  type ReadScreen = "home" | "location" | "prior" | "association";
  type StatusSnapshot = {key: string;args: unknown[];invalid: boolean};
  type DiscoveryState = "idle" | "checking" | "found" | "none" | "unknown" | "skipped";

  let disposed = false;
  let revision = 0;
  let busy = false;
  let composing = false;
  let committedPending = false;
  let showParentEnterLibrary = false;
  let businessActionPending = false;
  let screen: ReadScreen = options.initialStep === "prior" ? "prior" : "home";
  let locationOrigin: "home" | "prior" | "settings" = "home";
  let isExistingMode = false;
  let createPathDraft = options.initialPath ?? NEW_LIBRARY_ROOT;
  let existingPathDraft = "";
  let locationDraft = createPathDraft;
  input.value = createPathDraft;
  let candidate: InitializationCandidate | null = null;
  let locationCandidate: InitializationCandidate | null = null;
  let associationCandidate: InitializationCandidate | null = null;
  let associationNeedsRecheck = false;
  let homeInspectionKnown = false;
  let discovery: DiscoveryState = "idle";
  let workspaceDiscovery: WorkspaceDiscovery | null = null;
  let discoveredInvoker: HTMLButtonElement | null = null;
  let lateBindingState: "ready" | "blocked" | null = null;
  const prioritizeExisting = () => !!host.discoverExistingWorkspaces
    && (!workspaceDiscovery || workspaceDiscovery.uncertain || workspaceDiscovery.workspaces.length > 0);
  let controller = new AbortController();
  let sampleProcess: ReturnType<typeof mountSampleUi> | null = null;
  let statusKey = "";
  let statusArgs: unknown[] = [];
  let statusInvalid = false;
  let lastNotifiedTitle = "";
  const emptyStatus: StatusSnapshot = { key: "", args: [], invalid: false };
  let homeStatus: StatusSnapshot = { ...emptyStatus };
  let priorStatus: StatusSnapshot = { ...emptyStatus };
  let locationReturnStatus: StatusSnapshot = { ...emptyStatus };
  let externalLayer: InitializationLayer | null = null;
  let layerReturnFocus: HTMLElement | null = null;
  let homeCandidateBeforeLocation: InitializationCandidate | null = null;
  let discoveryBeforeLocation: DiscoveryState = "idle";
  const current = (version = revision): boolean => !disposed && root.isConnected && host.isCurrent() && revision === version;

  function rememberStatus(): void {
    const snapshot: StatusSnapshot = { key: statusKey, args: [...statusArgs], invalid: statusInvalid };
    if (screen === "home") homeStatus = snapshot;
    else if (screen === "prior") priorStatus = snapshot;
  }
  function restoreStatus(snapshot: StatusSnapshot): void {
    statusKey = snapshot.key;
    statusArgs = [...snapshot.args];
    statusInvalid = snapshot.invalid;
    status.textContent = statusKey ? text(statusKey, ...statusArgs) : "";
    input.setAttribute("aria-invalid", String(statusInvalid));
  }
  const report = (key: string, invalid = false, ...args: unknown[]): void => {
    statusKey = key;
    statusArgs = args;
    statusInvalid = invalid;
    status.textContent = key ? text(key, ...args) : "";
    input.setAttribute("aria-invalid", String(invalid));
    rememberStatus();
  };
  const shownPath = (): string => {
    try { return normalizeWorkspaceRoot(input.value); }
    catch { return input.value.trim(); }
  };
  const setPreview = (): void => {
    try { preview.textContent = `${host.vaultName} / ${normalizeWorkspaceRoot(input.value)}`; }
    catch { preview.textContent = host.vaultName; }
  };
  const homeTitle = (): string => {
    if (discovery === "checking") return text("Finding a book to read");
    if (discovery === "found") return text("Start reading from your Vault");
    if (discovery === "unknown" || (!candidate && !busy && homeInspectionKnown)) return text("Could not check your Vault yet");
    if (!candidate) return text("Checking your reading library");
    return text("Start reading");
  };
  function screenTitle(): string {
    if (screen === "home") {
      if (lateBindingState) return text(lateBindingState === "ready" ? "My library" : "Could not verify the reading library association. Check the configuration first.");
      if (!prioritizeExisting()) return homeTitle();
      const count = workspaceDiscovery?.workspaces.length;
      if (count === 1) return text("Existing reading library found");
      if (count && count > 1) return text("Choose an existing reading library");
      return text(workspaceDiscovery?.uncertain ? "Cannot verify existing reading libraries yet" : "Checking your reading library");
    }
    if (screen === "prior") return text("Existing reading library or backup");
    if (screen === "association") return text("Confirm existing reading library");
    return text(isExistingMode ? "Associate an existing reading library" : "Choose a reading library location");
  }

  function releaseExternalLayer(focus = true): void {
    const layer = externalLayer;
    if (!layer) return;
    externalLayer = null;
    parent.append(root);
    layer.close();
    if (focus && layerReturnFocus?.isConnected) layerReturnFocus.focus({ preventScroll: true });
    layerReturnFocus = null;
  }
  function moveScreen(next: typeof screen, focus?: HTMLElement, focusDefault = true): void {
    const previous = screen;
    screen = next;
    if (next === "home" && externalLayer) releaseExternalLayer(focusDefault);
    else if (next !== "home" && host.openLayer && !externalLayer) {
      const active = doc.activeElement;
      layerReturnFocus = active?.nodeType === 1 ? active as HTMLElement : null;
      const layer = host.openLayer(screenTitle(), (nativeClosed, restoreFocus) => {
        if (nativeClosed) {
          // Obsidian already retired this handle before invoking the callback.
          externalLayer = null;
          layerReturnFocus = null;
          parent.append(root);
          if (businessActionPending) {
            screen = "home";
            locationCandidate = null;
            associationCandidate = null;
            discoveredInvoker = null;
            render();
            return;
          }
          if (restoreFocus === false) {
            ++revision;
            controller.abort();
            controller = new AbortController();
            busy = false;
            screen = "home";
            locationCandidate = null;
            associationCandidate = null;
            discoveredInvoker = null;
            restoreStatus(homeStatus);
            render();
            return;
          }
          if (composing) { moveScreen(screen); return; }
        }
        back();
      });
      if (!layer) {
        screen = previous;
        layerReturnFocus = null;
        return;
      }
      externalLayer = layer;
      layer.content.append(root);
    }
    render();
    if (!focusDefault) return;
    if (focus?.isConnected) focus.focus({ preventScroll: true });
    else if (next === "location") input.focus({ preventScroll: true });
    else if (next === "prior") priorExisting.focus({ preventScroll: true });
    else if (next === "association") primary.focus({ preventScroll: true });
    else if (next === "home") title.focus({ preventScroll: true });
  }
  function render() {
    const localizedTitle = screenTitle();
    title.textContent = localizedTitle;
    if (localizedTitle !== lastNotifiedTitle) {
      lastNotifiedTitle = localizedTitle;
      if (host.isCurrent()) host.onTitleChange?.(localizedTitle);
    }
    externalLayer?.setTitle(localizedTitle);

    if (screen === "home") {
      if (discovery === "found") intro.textContent = text("Choosing books first creates an empty library here; books are imported only after you confirm.");
      else intro.textContent = discovery === "none" ? "" : text("Set up your library to start reading.");
    } else if (screen === "prior") {
      intro.textContent = text("Choose whether to associate an existing library or restore a backup.");
    } else if (screen === "association") {
      intro.textContent = text("This only associates the existing library; it does not create or move files.");
      if (discoveredInvoker && associationCandidate) {
        intro.textContent = text("Existing library location: {0}", associationCandidate.root);
        if (!associationNeedsRecheck && associationCandidate.sourceIncomplete) intro.textContent += ` ${text(SOURCE_INCOMPLETE)}`;
      }
    } else {
      intro.textContent = text(isExistingMode
        ? "Choose an existing reading library folder. This only associates the library; it does not create or move files."
        : "Choose a location for your reading library. Checking and selecting it will not create files.");
    }

    labelText.textContent = text("Reading library location");
    picker.textContent = text("Choose folder");
    locationSummary.textContent = text("Library location: {0} · Change", shownPath() || text("Choose folder"));
    locationLink.textContent = text("Library location: {0} · Change", createPathDraft || NEW_LIBRARY_ROOT);
    priorLink.textContent = text("Existing reading library or backup?");
    priorExisting.textContent = text("Associate an existing reading library");
    restore.textContent = text("Restore from backup");
    locationBack.textContent = text("Cancel");
    priorBack.textContent = text("Back");
    associationBack.textContent = text("Back");
    emptyCreate.textContent = text("Create an empty library");
    enterLibrary.textContent = text(lateBindingState === "blocked" ? "View remaining steps" : "Return to the library");

    const canRetryDiscovery = typeof host.discoverImportableBooks === "function";
    let primaryKey: string;
    if (screen === "home") {
      if (busy && !candidate) primaryKey = "Checking your reading library";
      else if (discovery === "checking") primaryKey = "Scanning this Vault…";
      else if (candidate?.kind === "existing") primaryKey = "Associate an existing reading library";
      else if (discovery === "found") primaryKey = "Choose books";
      else if (discovery === "none") primaryKey = "Start reading the sample";
      else if (discovery === "unknown") primaryKey = "Retry Vault EPUB scan";
      else if (discovery === "skipped") primaryKey = "Create an empty library";
      else primaryKey = "Check location";
    } else if (screen === "location") {
      if (busy) primaryKey = "Working…";
      else if (locationCandidate?.kind === (isExistingMode ? "existing" : "empty")) primaryKey = "Use this location";
      else primaryKey = "Check location";
    } else {
      primaryKey = busy ? "Working…" : associationNeedsRecheck ? "Recheck the reading library" : "Associate an existing reading library";
    }
    primary.textContent = text(primaryKey);

    const homeScreen = screen === "home";
    const priority = homeScreen && prioritizeExisting();
    const workspaceCount = workspaceDiscovery?.workspaces.length ?? 0;
    if (priority) {
      intro.textContent = workspaceDiscovery?.uncertain
        ? text("Some library files may still be syncing or incomplete. Recheck after they arrive, or inspect an existing location or backup.") : "";
      if (workspaceCount === 1 && workspaceDiscovery?.workspaces[0].sourceIncomplete) {
        intro.textContent = [intro.textContent, text(SOURCE_INCOMPLETE)].filter(Boolean).join(" ");
      }
      primary.textContent = text(workspaceCount === 1 ? "Use this reading library"
        : workspaceDiscovery ? "Recheck existing reading libraries" : "Checking your reading library");
    }
    workspaceChoices.hidden = !(priority && workspaceCount >= 2 && !committedPending);
    workspaceChoices.querySelectorAll("button").forEach(button => { button.disabled = busy || committedPending; });
    workspaceRetry.textContent = text("Recheck existing reading libraries");
    workspaceRetry.hidden = !(priority && workspaceCount > 0 && !committedPending);
    workspaceRetry.disabled = busy || committedPending;
    sampleSection.hidden = !(homeScreen && !priority && discovery === "none");
    primary.hidden = screen === "prior" || committedPending || priority && workspaceCount > 1;
    emptyCreate.hidden = !(homeScreen && !priority && candidate?.kind === "empty" && !committedPending);
    if (settingsExisting) {
      settingsExisting.textContent = text("Associate an existing reading library");
      settingsExisting.hidden = !homeScreen || committedPending;
      settingsExisting.disabled = busy;
    }
    enterLibrary.hidden = !showParentEnterLibrary;
    footer.hidden = !homeScreen || committedPending;
    locationLink.hidden = priority;
    location.hidden = screen !== "location";
    location.open = screen === "location";
    original.hidden = screen !== "location" || !original.dataset.available;
    locationBack.hidden = screen !== "location";
    priorPanel.hidden = screen !== "prior";
    associationBack.hidden = screen !== "association";
    priorBack.hidden = screen !== "prior";
    root.setAttribute("aria-busy", String(busy));
    for (const control of [locationLink, priorLink, priorExisting, restore, locationBack, priorBack, associationBack, input, picker, original]) {
      control.disabled = busy || committedPending;
    }
    primary.disabled = busy || committedPending
      || screen === "home" && candidate?.kind === "empty" && (
        discovery === "checking" || discovery === "unknown" && !canRetryDiscovery || discovery === "found" && !host.openVaultImport
      )
      || screen === "location" && (
        input.getAttribute("aria-invalid") === "true" || !!locationCandidate && locationCandidate.kind !== (isExistingMode ? "existing" : "empty")
      )
      || screen === "association" && associationCandidate?.kind !== "existing";
    emptyCreate.disabled = committedPending || busy && !(candidate?.kind === "empty" && discovery === "checking");
    enterLibrary.disabled = busy;
    setPreview();
    if (statusKey) {
      status.textContent = text(statusKey, ...statusArgs);
      input.setAttribute("aria-invalid", String(statusInvalid));
    }
  }

  function paintSampleDescription() {
    sampleDescription.replaceChildren();
    appendSampleDescription(sampleDescription);
  }
  async function discover(path: string, version: number, signal: AbortSignal) {
    discovery = "checking";
    report("Scanning this Vault for eligible EPUB files…");
    render();
    if (!host.discoverImportableBooks) {
      if (current(version)) {
        discovery = "unknown";
        report("Vault EPUB discovery is unavailable. Skip the scan to create an empty library without importing.");
        render();
      }
      return;
    }
    try {
      const count = await host.discoverImportableBooks(path, signal);
      if (!current(version)) return;
      if (!Number.isSafeInteger(count) || count < 0) throw new Error("invalid-vault-discovery-result");
      discovery = count > 0 ? "found" : "none";
      if (count > 0) report("Found {0} books you can import. You can choose just one.", false, count);
      else report("");
    } catch {
      if (current(version)) {
        discovery = "unknown";
        report("Could not verify Vault EPUB files. The result is unknown; no sample-book suggestion is shown.");
      }
    } finally {
      if (current(version)) render();
    }
  }

  function chooseDiscoveredWorkspace(selected: DiscoveredWorkspace, invoker: HTMLButtonElement) {
    if (current() && !busy && !committedPending && screen === "home" && workspaceDiscovery?.workspaces.includes(selected)) {
      associationCandidate = selected;
      associationNeedsRecheck = false;
      discoveredInvoker = invoker;
      moveScreen("association");
      if ((screen as ReadScreen) === "association") {
        if (selected.removed === undefined) report("This only associates the existing library; it does not create or move files.");
        else report("On shelf: {0}. Removed from shelf: {1}. Files will not move.", false, selected.books - selected.removed, selected.removed);
        render();
      } else {
        associationCandidate = null;
        discoveredInvoker = null;
      }
    }
  }

  async function inspectHome(recheckBinding = false) {
    if (!current() || busy || committedPending || screen !== "home") return;
    const version = revision;
    const previouslyVerified = workspaceDiscovery?.workspaces ?? [];
    busy = true;
    candidate = null;
    homeInspectionKnown = false;
    discovery = "idle";
    workspaceDiscovery = null;
    workspaceChoices.replaceChildren();
    original.dataset.available = "";
    render();
    try {
      if (host.discoverExistingWorkspaces) {
        report("Checking for existing reading libraries without changing files…");
        if (recheckBinding && host.recheckWorkspaceBinding) {
          const state = await host.recheckWorkspaceBinding(() => current(version), previouslyVerified);
          if (!current(version)) return;
          if (state !== "none") {
            // Inline Home may already have refreshed; Settings leaves the next step to the user.
            lateBindingState = state;
            committedPending = true;
            showParentEnterLibrary = true;
            report("");
            return;
          }
        }
        let result: WorkspaceDiscovery;
        try {
          result = await host.discoverExistingWorkspaces(controller.signal);
        } catch {
          result = { workspaces: [], uncertain: true };
        }
        if (!current(version)) return;
        workspaceDiscovery = result;
        if (prioritizeExisting()) {
          homeInspectionKnown = true;
          if (result.workspaces.length === 1) report("Existing library location: {0}", false, result.workspaces[0].root);
          else {
            report("");
            for (const selected of result.workspaces) {
              const button = make("button", selected.root, workspaceChoices);
              button.type = "button";
              button.className = "obe-initialization-secondary obe-initialization-workspace-choice";
              button.addEventListener("click", () => chooseDiscoveredWorkspace(selected, button));
            }
          }
          return;
        }
      }
      let path: string;
      try { path = normalizeWorkspaceRoot(createPathDraft); }
      catch {
        report("Enter a relative folder path inside the Vault. Do not use the Vault root, an absolute path, or a parent-folder path.", true);
        return;
      }
      report("Checking this location without changing files…");
      const value = await host.inspect(path, controller.signal);
      if (!current(version)) return;
      if (value.root !== path) throw new Error("candidate-scope-changed");
      candidate = value;
      homeInspectionKnown = true;
      if (value.kind === "empty") await discover(path, version, controller.signal);
      else {
        discovery = "idle";
        report("This location contains an existing reading library. Choose it through the existing-library option; no files will move.");
      }
    } catch (error) {
      if (current(version)) {
        candidate = null;
        homeInspectionKnown = true;
        discovery = "unknown";
        original.dataset.available = "true";
        const failure = locationInspectionFailure(error);
        report(failure.key, failure.invalid);
      }
    } finally {
      if (current(version)) {
        busy = false;
        render();
      }
    }
  }

  async function inspectLocation() {
    if (!current() || busy || screen !== "location" || composing) return;
    let path: string;
    try { path = normalizeWorkspaceRoot(input.value); }
    catch {
      report("Enter a relative folder path inside the Vault. Do not use the Vault root, an absolute path, or a parent-folder path.", true);
      input.focus();
      render();
      return;
    }
    const version = revision;
    busy = true;
    locationCandidate = null;
    original.dataset.available = "";
    render();
    report("Checking this location without changing files…");
    try {
      const value = await host.inspect(path, controller.signal);
      if (!current(version) || screen !== "location") return;
      if (value.root !== path) throw new Error("candidate-scope-changed");
      locationCandidate = value;
      if (isExistingMode) {
        if (value.kind === "existing" && value.books !== undefined && value.removed !== undefined) {
          report("On shelf: {0}. Removed from shelf: {1}. Files will not move.", false, value.books - value.removed, value.removed);
        } else if (value.kind === "existing" && typeof value.books === "number") {
          report("This reading library contains {0} books. Confirm to use it; files will not move.", false, value.books);
        } else if (value.kind === "existing") {
          report("This reading library is ready to use. Confirm to associate it; files will not move.");
        } else {
          report("This location does not contain a reading library. Choose the existing library folder.", true);
        }
      } else if (value.kind === "empty") {
        report("This location can be used to create a library; it will be checked again when submitted.");
      } else {
        report("This location already contains a reading library. Use the existing-library option to associate it.", true);
      }
    } catch (error) {
      if (current(version)) {
        locationCandidate = null;
        original.dataset.available = "true";
        const failure = locationInspectionFailure(error);
        report(failure.key, failure.invalid);
      }
    } finally {
      if (current(version)) {
        busy = false;
        render();
      }
    }
  }

  async function retryDiscovery() {
    if (!current() || busy || candidate?.kind !== "empty" || !host.discoverImportableBooks) return;
    const version = revision;
    controller.abort();
    controller = new AbortController();
    busy = true;
    render();
    try {
      await discover(candidate.root, version, controller.signal);
    } finally {
      if (current(version)) {
        busy = false;
        render();
        if (!primary.disabled) primary.focus({ preventScroll: true });
      }
    }
  }
  async function enterAfterCommit(version: number, message: string) {
    if (!current(version)) return;
    committedPending = true;
    showParentEnterLibrary = true;
    candidate = null;
    report(message);
    render();
    try {
      const opened = await openReadyLibrary(host, true);
      if (!current(version)) return;
      if (opened) {
        showParentEnterLibrary = false;
        releaseExternalLayer(false);
      } else report("The reading library is ready, but the library view did not open. You can retry entering it.");
    } catch {
      if (current(version)) report("The reading library is ready, but the library view did not open. You can retry entering it.");
    }
  }

  async function enterLibraryAgain() {
    if (!current() || busy) return;
    const version = revision;
    const repair = lateBindingState === "blocked";
    const failed = () => report(repair ? "Could not verify the reading library association. Check the configuration first."
      : "The reading library is ready, but the library view did not open. Retry when ready.");
    busy = true;
    render();
    if (!repair) report("Opening the reading library…");
    try {
      const opened = repair ? (await host.showRemaining()) !== false : await openReadyLibrary(host);
      if (!current(version)) return;
      if (opened) {
        showParentEnterLibrary = false;
        releaseExternalLayer(false);
      } else failed();
    } catch {
      if (current(version)) failed();
    } finally {
      if (current(version)) {
        busy = false;
        render();
      }
    }
  }
  enterLibrary.addEventListener("click", () => { void enterLibraryAgain(); });

  async function submit(createAndImportVaultBooks: boolean, includeSample = false) {
    if (!current() || busy || composing || committedPending || screen !== "home" || prioritizeExisting()) return;
    if (!candidate || candidate.kind !== "empty") {
      await inspectHome();
      return;
    }
    if (discovery !== "found" && discovery !== "none" && discovery !== "skipped") {
      report("The Vault EPUB check is not complete. Retry it or explicitly skip the scan before creating an empty library.");
      render();
      return;
    }
    if (createAndImportVaultBooks && (discovery !== "found" || !host.openVaultImport)) return;
    if (includeSample && discovery !== "none") return;

    const selected = candidate;
    const version = revision;
    busy = true;
    businessActionPending = true;
    render();
    report("Creating the reading library…");
    let confirmed = false;
    try {
      const result = await commitWorkspace(host, "empty", selected.root, () => current(version));
      if (!current(version)) return;
      confirmed = result.associationCommitted;
      if (!result.runtimeReady) {
        candidate = null;
        if (!confirmed) {
          report("The library is not ready or the operation was cancelled. Check the current association and original operation; do not overwrite existing files.");
          return;
        }
        report("The reading library association was saved, but the library is not ready. Check the remaining steps; do not create or import it again.");
        committedPending = true;
        const remaining = make("button", text("View remaining steps"));
        remaining.type = "button";
        remaining.addEventListener("click", () => {
          if (!current(version)) return;
          void host.showRemaining().catch(() => {
            if (current(version)) report("The association is saved, but the remaining steps could not be opened. Check the original operation from Home or Settings.");
          });
        });
        return;
      }

      committedPending = true;
      candidate = null;
      if (createAndImportVaultBooks) {
        report("The library was created. Choose EPUBs in the Vault import panel; importing remains optional.");
        await host.openVaultImport!(selected.root);
        return;
      }
      if (includeSample) {
        sampleProcess = mountSampleContinuation(root, host, selected.root, () => current(version),
          (key, ...args) => report(key, false, ...args), true, () => releaseExternalLayer(false));
        if (!sampleProcess) {
          showParentEnterLibrary = true;
          report("The library was created. The sample-book entry is unavailable; enter the library to import your own books.");
          render();
          return;
        }
        await sampleProcess.start();
        return;
      }
      await enterAfterCommit(version, "The reading library was created. Opening it…");
    } catch {
      if (current(version)) {
        if (confirmed && createAndImportVaultBooks) {
          showParentEnterLibrary = true;
          report("The library was created, but the Vault import panel did not open. You can enter the library and import later.");
        } else if (confirmed) {
          report("The reading library was created, but a follow-up step did not finish. Check its state before retrying; it will not be created again.");
        } else {
          candidate = null;
          discovery = "idle";
          report(UNCONFIRMED);
        }
      }
    } finally {
      businessActionPending = false;
      if (current(version)) {
        busy = false;
        render();
      }
    }
  }

  async function recheckAssociation() {
    if (!current() || busy || screen !== "association" || !associationCandidate || !associationNeedsRecheck) return;
    const selectedRoot = associationCandidate.root;
    const version = revision;
    controller.abort();
    controller = new AbortController();
    busy = true;
    render();
    report("Checking this location without changing files…");
    try {
      const checked = await host.inspect(selectedRoot, controller.signal, true);
      if (!current(version) || screen !== "association") return;
      if (checked.root !== selectedRoot || checked.kind !== "existing" || !checked.workspaceId) throw new Error("target-unverified");
      associationCandidate = checked;
      associationNeedsRecheck = false;
      if (checked.books !== undefined && checked.removed !== undefined) {
        report("On shelf: {0}. Removed from shelf: {1}. Files will not move.", false, checked.books - checked.removed, checked.removed);
      } else report("This reading library is ready to use. Confirm to associate it; files will not move.");
    } catch {
      if (current(version)) report(TARGET_UNVERIFIED, false, selectedRoot);
    } finally {
      if (current(version)) {
        busy = false;
        render();
      }
    }
  }

  async function associate() {
    if (!current() || busy || composing || committedPending || screen !== "association" || associationCandidate?.kind !== "existing" || associationNeedsRecheck) return;
    const selected = associationCandidate;
    const version = revision;
    busy = true;
    businessActionPending = true;
    render();
    report("Checking and associating the reading library…");
    try {
      const accepted = await host.associate(selected.root, () => current(version), selected.workspaceId);
      if (!current(version)) return;
      if (accepted.cancelled) {
        report("Association cancelled. The checked reading library remains selected; no files were changed.");
        return;
      }
      if (accepted.targetRecheck) {
        associationCandidate = { kind: "existing", root: selected.root };
        associationNeedsRecheck = true;
        report(accepted.targetRecheck === "changed" ? TARGET_CHANGED : TARGET_UNVERIFIED, false, selected.root);
        return;
      }
      if (!accepted.runtimeReady) {
        if (!accepted.associationCommitted) report(UNCONFIRMED);
        else {
          committedPending = true;
          report("The reading library association was saved, but the library is not ready. Check the remaining steps; do not create or import it again.");
          const remaining = make("button", text("View remaining steps"));
          remaining.type = "button";
          remaining.addEventListener("click", () => {
            if (!current(version)) return;
            void host.showRemaining().catch(() => {
              if (current(version)) report("The association is saved, but the remaining steps could not be opened. Check the original operation from Home or Settings.");
            });
          });
        }
        return;
      }
      committedPending = true;
      showParentEnterLibrary = true;
      report("The reading library is ready. Opening it…");
      render();
      const opened = await openReadyLibrary(host, true);
      if (!current(version)) return;
      if (opened) {
        showParentEnterLibrary = false;
        releaseExternalLayer(false);
      } else report("The reading library is ready, but the library view did not open. You can retry entering it.");
    } catch {
      if (current(version)) report(UNCONFIRMED);
    } finally {
      businessActionPending = false;
      if (current(version)) {
        busy = false;
        render();
      }
    }
  }
  function adoptLocation() {
    if (!current() || busy || composing || !locationCandidate) return;
    const accepted = locationCandidate;
    if (isExistingMode) {
      if (accepted.kind !== "existing") return;
      existingPathDraft = accepted.root;
      associationCandidate = accepted;
      associationNeedsRecheck = false;
      moveScreen("association");
      return;
    }
    if (accepted.kind !== "empty") return;
    createPathDraft = accepted.root;
    candidate = accepted;
    locationCandidate = null;
    discovery = "idle";
    location.open = false;
    report("");
    moveScreen("home", locationLink);
    void discover(accepted.root, revision, controller.signal);
  }

  primary.addEventListener("click", () => {
    if (!current() || busy || composing) return;
    if (screen === "location") {
      if (locationCandidate) adoptLocation();
      else void inspectLocation();
      return;
    }
    if (screen === "association") {
      if (associationNeedsRecheck) void recheckAssociation();
      else void associate();
      return;
    }
    if (screen !== "home") return;
    if (prioritizeExisting()) {
      if (workspaceDiscovery?.workspaces.length === 1) chooseDiscoveredWorkspace(workspaceDiscovery.workspaces[0], primary);
      else if (!workspaceDiscovery?.workspaces.length) void inspectHome(true);
      return;
    }
    if (candidate?.kind === "existing") {
      existingPathDraft = candidate.root;
      priorStatus = { ...emptyStatus };
      moveScreen("prior", priorLink);
      if (!host.openLayer || externalLayer) {
        report("");
        render();
      }
      return;
    }
    if (!candidate) {
      void inspectHome();
      return;
    }
    if (discovery === "checking") return;
    if (discovery === "unknown" || discovery === "idle") void retryDiscovery();
    else if (discovery === "found") void submit(true);
    else if (discovery === "none") void submit(false, true);
    else if (discovery === "skipped") void submit(false);
  });
  workspaceRetry.addEventListener("click", () => { void inspectHome(true); });
  emptyCreate.addEventListener("click", () => {
    if (!current() || prioritizeExisting() || !candidate || candidate.kind !== "empty" || committedPending) return;
    if (["checking", "unknown", "idle"].includes(discovery)) {
      ++revision;
      controller.abort();
      controller = new AbortController();
      discovery = "skipped";
      busy = false;
      report("Vault EPUB discovery was skipped. The library will be created empty; you can import books later.");
      render();
    }
    void submit(false);
  });

  locationLink.addEventListener("click", () => {
    if (!current() || busy || committedPending || prioritizeExisting()) return;
    homeCandidateBeforeLocation = candidate;
    discoveryBeforeLocation = discovery;
    locationReturnStatus = homeStatus;
    locationOrigin = "home";
    isExistingMode = false;
    locationCandidate = null;
    locationDraft = createPathDraft;
    input.value = locationDraft;
    ++revision;
    controller.abort();
    controller = new AbortController();
    busy = false;
    original.dataset.available = "";
    moveScreen("location", input);
    if (screen === "location") {
      report("");
      render();
    }
  });
  priorLink.addEventListener("click", () => {
    if (!current() || busy || committedPending) return;
    priorStatus = { ...emptyStatus };
    moveScreen("prior", priorLink);
    if (screen === "prior") {
      report("");
      render();
    }
  });

  function openExistingLocation(origin: "prior" | "settings") {
    if (!current() || busy || committedPending) return;
    locationReturnStatus = origin === "prior" ? priorStatus : homeStatus;
    locationOrigin = origin;
    isExistingMode = true;
    locationCandidate = null;
    associationCandidate = null;
    locationDraft = existingPathDraft;
    input.value = locationDraft;
    ++revision;
    controller.abort();
    controller = new AbortController();
    busy = false;
    original.dataset.available = "";
    moveScreen("location", input);
    if (screen === "location") {
      report("");
      render();
    }
  }
  priorExisting.addEventListener("click", () => openExistingLocation("prior"));
  settingsExisting?.addEventListener("click", () => openExistingLocation("settings"));
  restore.addEventListener("click", () => {
    if (!current() || busy || committedPending) return;
    const hasNativeExternal = externalLayer !== null;
    if (externalLayer) releaseExternalLayer(false);
    const returnToPrior = () => { if (current()) moveScreen("prior", restore); };
    const draft = hasNativeExternal ? undefined : { initialStep: "prior" as const, initialPath: createPathDraft };
    host.openBackup(restore, returnToPrior, draft);
  });

  function back(): boolean {
    if (composing || businessActionPending || (committedPending && screen !== "home")) return true;
    if (screen === "home") return false;
    ++revision;
    controller.abort();
    controller = new AbortController();
    busy = false;
    if (screen === "location") {
      locationCandidate = null;
      original.dataset.available = "";
      if (locationOrigin === "prior") {
        moveScreen("prior", priorExisting);
        restoreStatus(locationReturnStatus);
        render();
        return true;
      }
      if (locationOrigin === "settings") {
        moveScreen("home", settingsExisting ?? undefined);
        restoreStatus(homeStatus);
        render();
        return true;
      }
      candidate = homeCandidateBeforeLocation;
      discovery = discoveryBeforeLocation === "checking" ? "idle" : discoveryBeforeLocation;
      moveScreen("home", locationLink);
      restoreStatus(locationReturnStatus);
      render();
      if (!homeInspectionKnown) void inspectHome();
      else if (candidate?.kind === "empty" && discovery === "idle") void discover(candidate.root, revision, controller.signal);
      return true;
    }
    if (screen === "prior") {
      moveScreen("home", priorLink);
      restoreStatus(homeStatus);
      render();
      if (!homeInspectionKnown) void inspectHome();
      else if (candidate?.kind === "empty" && discovery === "idle") void discover(candidate.root, revision, controller.signal);
      return true;
    }
    associationCandidate = null;
    locationCandidate = null;
    if (discoveredInvoker) {
      const invoker = discoveredInvoker;
      discoveredInvoker = null;
      moveScreen("home", invoker);
      restoreStatus(homeStatus);
      render();
      return true;
    }
    if (locationOrigin === "settings") {
      moveScreen("home", settingsExisting ?? undefined);
      restoreStatus(homeStatus);
      render();
      return true;
    }
    moveScreen("prior", priorExisting);
    restoreStatus(priorStatus);
    render();
    return true;
  }
  for (const button of [locationBack, priorBack, associationBack]) {
    button.addEventListener("click", () => { back(); });
  }

  input.addEventListener("input", () => {
    if (!current() || busy || screen !== "location") return;
    ++revision;
    controller.abort();
    controller = new AbortController();
    locationCandidate = null;
    locationDraft = input.value;
    original.dataset.available = "";
    report("");
    try { normalizeWorkspaceRoot(input.value); }
    catch { report("Enter a relative folder path inside the Vault. Do not use the Vault root, an absolute path, or a parent-folder path.", true); }
    render();
  });
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => { composing = false; });
  input.addEventListener("keydown", event => {
    if (event.key !== "Enter" || composing || event.isComposing) return;
    event.preventDefault();
    primary.click();
  });

  picker.addEventListener("click", () => { void (async () => {
    if (!current() || busy || screen !== "location") return;
    const version = revision;
    busy = true;
    render();
    try {
      const selected = await host.chooseFolder(controller.signal);
      if (current(version) && selected !== null && screen === "location") {
        input.value = selected;
        locationDraft = selected;
        locationCandidate = null;
        report("");
        ++revision;
        controller.abort();
        controller = new AbortController();
      }
    } catch {
      if (current(version)) report("Folders could not be listed. You can still enter a path directly.", true);
    } finally {
      if (current()) {
        busy = false;
        render();
        if (screen === "location") input.focus();
      }
    }
  })(); });
  original.addEventListener("click", () => {
    if (!current() || busy || screen !== "location") return;
    try { host.inspectOriginal(normalizeWorkspaceRoot(input.value)); }
    catch { report("Enter the original location you want to check first.", true); input.focus(); }
  });

  const stopLocale = onUiLocaleChange(() => {
    render();
    paintSampleDescription();
  });
  paintSampleDescription();
  render();
  if (screen === "home") void inspectHome();
  return {
    element: root,
    focus: () => {
      if (!current()) return;
      if (screen === "location") input.focus({ preventScroll: true });
      else if (screen === "prior") priorExisting.focus({ preventScroll: true });
      else title.focus({ preventScroll: true });
    },
    isComposing: () => composing,
    back,
    dispose() {
      if (disposed) return;
      disposed = true;
      ++revision;
      controller.abort();
      stopLocale();
      sampleProcess?.dispose();
      externalLayer?.close();
      externalLayer = null;
      root.remove();
    },
  };
}

/** One renderer for inline Home and settings Modal. Drafts are local; inspections
 * never grant authority. The host repeats its original guards at each commit. */
export function mountInitializationUi(parent: HTMLElement, host: InitializationUiHost,
  options: { initialPath?: string; useExisting?: boolean; elsewhere?: boolean; initialStep?: "prior"; switchLibrary?: boolean; findOriginal?: boolean; settingsSetup?: boolean } = {}) {
  if (options.switchLibrary) {
    return mountLegacyInitializationUi(parent, host, options);
  }
  if (options.initialStep === "prior" || (!options.useExisting && !options.elsewhere)) {
    return mountFirstReadInitializationUi(parent, host, options);
  }
  return mountLegacyInitializationUi(parent, host, options);
}

function mountLegacyInitializationUi(parent: HTMLElement, host: InitializationUiHost,
  options: { initialPath?: string; useExisting?: boolean; elsewhere?: boolean; switchLibrary?: boolean; findOriginal?: boolean } = {}) {
  const doc = parent.ownerDocument;
  const root = createEl(doc, "section");
  root.className = "obe-initialization";
  parent.append(root);
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, target: HTMLElement = root) => {
    const node = createEl(doc, tag);
    if (text !== undefined) node.textContent = text;
    target.append(node);
    return node;
  };
  const text = (key: string, ...args: unknown[]) => uiText(key, ...args);

  const title = make("h2");
  title.tabIndex = -1;
  const intro = make("p");
  const choice = options.switchLibrary ? make("div") : null;
  if (choice) choice.className = "obe-initialization-switch-choices";
  const switchExisting = choice ? make("button", undefined, choice) : null;
  const switchCreate = choice ? make("button", undefined, choice) : null;
  for (const button of [switchExisting, switchCreate]) {
    if (button) { button.type = "button"; button.className = "obe-initialization-secondary"; }
  }
  const location = make("details");
  location.className = "obe-initialization-location";
  location.open = options.elsewhere === true || options.findOriginal === true;
  const locationSummary = make("summary", undefined, location);
  locationSummary.className = "obe-initialization-location-summary";
  const locationEditor = make("div", undefined, location);
  locationEditor.className = "obe-initialization-location-editor";
  const label = make("label", undefined, locationEditor);
  const labelText = createEl(doc, "span");
  label.append(labelText);
  const existingMode = options.useExisting === true;
  const initialCreatePath = options.useExisting ? NEW_LIBRARY_ROOT : options.initialPath ?? (options.elsewhere || options.switchLibrary ? "" : NEW_LIBRARY_ROOT);
  let createPathDraft = initialCreatePath;
  let existingPathDraft = options.useExisting ? options.initialPath ?? "" : "";
  const input = make("input", undefined, label);
  input.type = "text";
  input.autocomplete = "off";
  input.value = existingMode ? existingPathDraft : createPathDraft;
  input.className = "obe-initialization-path";
  const picker = make("button", undefined, locationEditor);
  picker.type = "button";
  const preview = make("p", undefined, locationEditor);
  preview.className = "obe-initialization-preview";
  const status = make("p");
  status.className = "obe-initialization-status";
  status.id = `obe-initialization-status-${randomStatusId()}`;
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  status.setAttribute("aria-atomic", "true");
  input.setAttribute("aria-describedby", status.id);
  const original = make("button");
  original.type = "button";
  original.className = "obe-initialization-original-location";
  original.hidden = true;
  const sampleSection = make("div");
  sampleSection.className = "obe-initialization-sample";
  const sampleDescription = make("div", undefined, sampleSection);
  sampleDescription.className = "obe-initialization-sample-description";
  const primary = make("button");
  primary.type = "button";
  primary.className = "obe-initialization-primary";
  const emptyCreate = make("button");
  emptyCreate.type = "button";
  emptyCreate.className = "obe-initialization-secondary obe-initialization-empty-create";
  const enterLibrary = make("button");
  enterLibrary.type = "button";
  enterLibrary.className = "obe-initialization-enter-library";
  enterLibrary.hidden = true;
  const alternatives = make("details");
  alternatives.className = "obe-initialization-alternatives";
  const summary = make("summary", undefined, alternatives);
  const existing = make("button", undefined, alternatives);
  existing.type = "button";
  existing.className = "obe-initialization-use-existing";
  const backup = make("button", undefined, alternatives);
  backup.type = "button";
  const backToCreate = make("button", undefined, alternatives);
  backToCreate.type = "button";
  backToCreate.className = "obe-initialization-back-create";
  const switchBack = choice ? make("button") : null;
  if (switchBack) {
    switchBack.type = "button";
    switchBack.className = "obe-initialization-back";
  }

  let choosingSwitch = !!choice;
  let disposed = false, revision = 0, busy = false, composing = false, committedPending = false;
  let pendingFocus: Element | null = null, lastNotifiedTitle = "";
  let sampleProcess: ReturnType<typeof mountSampleUi> | null = null;
  let candidate: InitializationCandidate | null = null, isExistingMode = existingMode, recheckTarget = false;
  let discovery: "idle" | "checking" | "found" | "none" | "unknown" | "skipped" = "idle";
  let controller = new AbortController();
  let statusKey = "", statusArgs: unknown[] = [], statusInvalid = false;
  const current = (version = revision) => !disposed && root.isConnected && host.isCurrent() && revision === version;

  function report(key: string, invalid = false, ...args: unknown[]) {
    statusKey = key;
    statusInvalid = invalid;
    statusArgs = args;
    status.textContent = key ? text(key, ...args) : "";
    input.setAttribute("aria-invalid", String(invalid));
  }

  function setPreview() {
    try {
      preview.textContent = `${host.vaultName} / ${normalizeWorkspaceRoot(input.value)}`;
    } catch {
      preview.textContent = host.vaultName;
    }
  }

  function shownPath() {
    try {
      return normalizeWorkspaceRoot(input.value);
    } catch {
      return input.value.trim();
    }
  }

  function render() {
    let titleKey: string;
    if (choosingSwitch) titleKey = "Switch reading library";
    else if (options.findOriginal) titleKey = "Look for the original library in another folder";
    else if (options.switchLibrary) titleKey = isExistingMode ? "Switch to another existing library" : "Create an empty library and switch";
    else titleKey = isExistingMode ? "Use an existing reading library" : "Create your reading library";
    const localizedTitle = text(titleKey);
    title.textContent = localizedTitle;
    if (localizedTitle !== lastNotifiedTitle) {
      lastNotifiedTitle = localizedTitle;
      if (host.isCurrent()) host.onTitleChange?.(localizedTitle);
    }

    if (choosingSwitch) intro.textContent = text("Choose whether to switch to an existing library or create an empty one.");
    else if (options.findOriginal) intro.textContent = text("Choose the folder you moved the original library to. Only a library with the saved identity can be relinked here.");
    else if (isExistingMode) intro.textContent = text("Choose an existing reading library folder. This only associates the library; it does not create or move files.");
    else if (options.elsewhere || options.switchLibrary) intro.textContent = text("Your current reading library stays where it is. After creation, the new library becomes active; existing files are not moved or deleted.");
    else intro.textContent = text("Set up your library to start reading.");

    if (choice && switchExisting && switchCreate && switchBack) {
      choice.hidden = !choosingSwitch;
      switchExisting.textContent = text("Switch to another existing library");
      switchCreate.textContent = text("Create an empty library and switch");
      switchBack.textContent = text("Back");
      switchBack.hidden = choosingSwitch || committedPending;
      switchBack.disabled = busy;
    }
    location.hidden = choosingSwitch;
    alternatives.hidden = !!(options.switchLibrary || options.findOriginal);
    labelText.textContent = text("Reading library location");
    picker.textContent = text("Choose folder");
    locationSummary.textContent = text("Library location: {0} · Change", shownPath() || text("Choose folder"));
    summary.textContent = text("Existing reading library or backup");
    existing.textContent = text("Use an existing reading library");
    backup.textContent = text("Restore from backup");
    original.textContent = text("Check original location or unfinished task");
    backToCreate.textContent = text("Return to creating a new reading library");
    enterLibrary.textContent = text("Return to the library");
    emptyCreate.textContent = text("Create an empty library");

    const canRetryDiscovery = typeof host.discoverVaultBooks === "function";
    const emptyCreateMode = candidate?.kind === "empty" && !isExistingMode;
    let primaryKey: string;
    if (discovery === "checking" && emptyCreateMode) primaryKey = "Scanning this Vault…";
    else if (busy) primaryKey = "Working…";
    else if (candidate?.kind === "existing") primaryKey = "Use this reading library";
    else if (emptyCreateMode && options.switchLibrary) primaryKey = "Create an empty library and switch";
    else if (recheckTarget) primaryKey = "Recheck the reading library";
    else if (!emptyCreateMode) primaryKey = "Check location";
    else if (discovery === "found") primaryKey = "Choose books";
    else if (discovery === "none") primaryKey = "Start reading the sample";
    else if (discovery === "skipped" || !canRetryDiscovery) primaryKey = "Create an empty library";
    else primaryKey = "Retry Vault EPUB scan";
    primary.textContent = text(primaryKey);

    primary.hidden = choosingSwitch || committedPending;
    emptyCreate.hidden = !!options.switchLibrary || candidate?.kind !== "empty" || isExistingMode || committedPending;
    sampleSection.hidden = isExistingMode || candidate?.kind !== "empty" || discovery !== "none";
    backToCreate.hidden = !isExistingMode || !!(options.switchLibrary || options.findOriginal);
    root.setAttribute("aria-busy", String(busy));
    for (const control of [input, picker, existing, backup, original, backToCreate]) {
      control.disabled = busy || committedPending;
    }
    primary.disabled = busy || committedPending || (
      candidate?.kind === "empty" && !isExistingMode && (
        discovery === "checking" || discovery === "unknown" && !canRetryDiscovery || discovery === "found" && !host.openVaultImport
      )
    );
    emptyCreate.disabled = committedPending || busy && !(candidate?.kind === "empty" && !isExistingMode && discovery === "checking");
    enterLibrary.disabled = busy;
    setPreview();
    if (statusKey) {
      status.textContent = text(statusKey, ...statusArgs);
      input.setAttribute("aria-invalid", String(statusInvalid));
    }
    if (!busy && pendingFocus) {
      // Do not take focus back from a control the user has chosen meanwhile.
      if (current() && doc.activeElement === pendingFocus) locationSummary.focus({ preventScroll: true });
      pendingFocus = null;
    }
  }

  function paintSampleDescription() {
    sampleDescription.replaceChildren();
    appendSampleDescription(sampleDescription);
  }
  function draftChanged() {
    if (!current() || busy) return;
    ++revision;
    controller.abort();
    controller = new AbortController();
    candidate = null;
    discovery = "idle";
    original.hidden = true;
    recheckTarget = false;
    if (isExistingMode) existingPathDraft = input.value;
    else createPathDraft = input.value;
    report("");
    try { normalizeWorkspaceRoot(input.value); }
    catch { report("Enter a relative folder path inside the Vault. Do not use the Vault root, an absolute path, or a parent-folder path.", true); }
    render();
  }

  async function discover(path: string, version: number, signal: AbortSignal) {
    discovery = "checking";
    report("Scanning this Vault for eligible EPUB files…");
    render();
    if (!host.discoverVaultBooks) {
      if (current(version)) {
        discovery = "unknown";
        report("Vault EPUB discovery is unavailable. Skip the scan to create an empty library without importing.");
        render();
      }
      return;
    }
    try {
      const count = await host.discoverVaultBooks(path, signal);
      if (!current(version)) return;
      if (!Number.isSafeInteger(count) || count < 0) throw new Error("invalid-vault-discovery-result");
      if (count > 0) {
        discovery = "found";
        report("Found {0} EPUB files in this Vault. Choosing books first creates an empty library here. No books are imported until you confirm your selection.", false, count);
      } else {
        discovery = "none";
        report("No eligible EPUB files were found in this Vault. You can create an empty library or add the sample book.");
      }
    } catch {
      if (current(version)) {
        discovery = "unknown";
        report("Could not verify Vault EPUB files. The result is unknown; no sample-book suggestion is shown.");
      }
    } finally { if (current(version)) render(); }
  }

  async function inspect() {
    if (!current() || busy) return;
    const version = revision;
    let path: string;
    try { path = normalizeWorkspaceRoot(input.value); }
    catch {
      location.open = true;
      report("Enter a valid reading library location first.", true);
      input.focus();
      render();
      return;
    }
    if (recheckTarget) {
      controller.abort();
      controller = new AbortController();
    }
    busy = true;
    original.hidden = true;
    render();
    report("Checking this location without changing files…");
    try {
      const value = recheckTarget ? await host.inspect(path, controller.signal, true) : await host.inspect(path, controller.signal);
      if (!current(version)) return;
      if (value.root !== path || recheckTarget && (value.kind !== "existing" || !value.workspaceId)) throw new Error("candidate-scope-changed");
      if (options.switchLibrary && !isExistingMode && value.kind !== "empty") {
        report("This location already contains a reading library. Use the existing-library option to associate it.");
        return;
      }
      candidate = value;
      recheckTarget = false;
      if (value.kind === "empty" && !isExistingMode) {
        if (options.switchLibrary) {
          discovery = "skipped";
          report("This location can be used to create a library; it will be checked again when submitted.");
        } else await discover(path, version, controller.signal);
      } else {
        discovery = "idle";
        if (value.kind === "existing" && value.books !== undefined && value.removed !== undefined) {
          report("On shelf: {0}. Removed from shelf: {1}. Files will not move.", false, value.books - value.removed, value.removed);
        } else if (value.kind === "existing" && typeof value.books === "number") {
          report("This reading library contains {0} books. Confirm to use it; files will not move.", false, value.books);
        } else if (value.kind === "existing") {
          report("This reading library is ready to use. Confirm to associate it; files will not move.");
        } else report(isExistingMode ? "This location does not contain a reading library. Choose the existing library folder."
          : "This location can be used to create a library; it will be checked again when submitted.");
      }
    } catch (error) {
      if (current(version)) {
        candidate = null;
        const reason = error instanceof Error ? error.message : "";
        if (reason === "workspace-original-identity-mismatch") report("This folder contains a different reading library, not the original. The association is unchanged.");
        else if (reason === "workspace-switch-same") report("Choose a different reading library to switch.");
        else if (recheckTarget || options.findOriginal) report(TARGET_UNVERIFIED, false, path);
        else {
          original.hidden = !!options.switchLibrary;
          const { key, invalid } = locationInspectionFailure(error);
          report(key, invalid);
        }
      }
    } finally {
      if (current(version)) { busy = false; render(); }
    }
  }

  async function runDiscoveryRetry() {
    if (!current() || busy || !candidate || candidate.kind !== "empty" || isExistingMode || !host.discoverVaultBooks) return;
    const version = revision;
    const returnFocus = doc.activeElement === primary;
    controller.abort();
    controller = new AbortController();
    busy = true;
    render();
    try { await discover(candidate.root, version, controller.signal); }
    finally {
      if (current(version)) {
        busy = false;
        render();
        if (returnFocus && !primary.disabled) primary.focus({ preventScroll: true });
      }
    }
  }
  async function enterAfterCommit(version: number, message: string) {
    if (!current(version)) return;
    committedPending = true;
    candidate = null;
    primary.hidden = true;
    emptyCreate.hidden = true;
    report(message);
    enterLibrary.hidden = false;
    render();
    try {
      const opened = await openReadyLibrary(host);
      if (!opened && current(version)) report("The reading library is ready, but the library view did not open. You can retry entering it.");
    } catch {
      if (current(version)) report("The reading library is ready, but the library view did not open. You can retry entering it.");
    }
  }

  const enterExistingLibrary = async (version = revision) => {
    if (!current(version) || busy) return;
    busy = true;
    render();
    report("Opening the reading library…");
    try {
      const opened = await openReadyLibrary(host);
      if (!opened && current(version)) report("The reading library is ready, but the library view did not open. Retry when ready.");
    } catch {
      if (current(version)) report("The reading library is ready, but the library view did not open. Retry when ready.");
    } finally {
      if (current(version)) { busy = false; render(); }
    }
  };
  enterLibrary.addEventListener("click", () => { void enterExistingLibrary(); });

  async function submit(createAndImportVaultBooks: boolean, includeSample = false) {
    if (!current() || busy || composing || committedPending || choosingSwitch) return;
    if (!candidate || isExistingMode && candidate.kind !== "existing") {
      await inspect();
      return;
    }
    if (candidate.kind === "empty" && !isExistingMode && !["found", "none", "skipped"].includes(discovery)) {
      report("The Vault EPUB check is not complete. Retry it or explicitly skip the scan before creating an empty library.");
      render();
      return;
    }
    const selected = candidate, version = revision;
    const empty = selected.kind === "empty";
    if (createAndImportVaultBooks && (!empty || discovery !== "found" || !host.openVaultImport)) return;
    if (includeSample && (!empty || discovery !== "none")) return;

    busy = true;
    render();
    report(selected.kind === "existing" ? "Checking and associating the reading library…" : "Creating the reading library…");
    let creationConfirmed = false;
    try {
      const accepted = await commitWorkspace(host, selected.kind, selected.root, () => current(version), selected.workspaceId);
      if (!current(version)) return;
      creationConfirmed = empty && accepted.associationCommitted;
      if (accepted.cancelled) {
        report(options.switchLibrary ? "Switch cancelled. The current association is unchanged."
          : "Association cancelled. The checked reading library remains selected; no files were changed.");
        return;
      }
      if (accepted.targetRecheck) {
        candidate = null;
        recheckTarget = true;
        report(accepted.targetRecheck === "changed" ? TARGET_CHANGED : TARGET_UNVERIFIED, false, selected.root);
        return;
      }
      if (!accepted.runtimeReady) {
        candidate = null;
        if (!accepted.associationCommitted) {
          report(selected.kind === "existing" ? UNCONFIRMED
            : "The library is not ready or the operation was cancelled. Check the current association and original operation; do not overwrite existing files.");
          return;
        }
        report("The reading library association was saved, but the library is not ready. Check the remaining steps; do not create or import it again.");
        committedPending = true;
        primary.hidden = true;
        const remaining = make("button", text("View remaining steps"));
        remaining.type = "button";
        remaining.addEventListener("click", () => {
          if (!current(version)) return;
          void host.showRemaining().catch(() => {
            if (current(version)) report("The association is saved, but the remaining steps could not be opened. Check the original operation from Home or Settings.");
          });
        });
        return;
      }

      committedPending = true;
      candidate = null;
      primary.hidden = true;
      emptyCreate.hidden = true;
      if (createAndImportVaultBooks) {
        report("The library was created. Choose EPUBs in the Vault import panel; importing remains optional.");
        // Selection and consent stay with the existing Vault import panel.
        await host.openVaultImport!(selected.root);
        return;
      }
      if (includeSample) {
        if (!host.sampleHost) {
          report("The library was created. The sample-book entry is unavailable; enter the library to import your own books.");
          enterLibrary.hidden = false;
          return;
        }
        sampleProcess = mountSampleContinuation(root, host, selected.root, () => current(version), (key, ...args) => report(key, false, ...args), true);
        if (!sampleProcess) {
          report("The library was created. The sample-book entry is unavailable; enter the library to import your own books.");
          enterLibrary.hidden = false;
          return;
        }
        await sampleProcess.start();
        return;
      }
      await enterAfterCommit(version, selected.kind === "existing" ? "The reading library is ready. Opening it…" : "The reading library was created. Opening it…");
    } catch {
      if (current(version) && createAndImportVaultBooks && creationConfirmed) {
        report("The library was created, but the Vault import panel did not open. You can enter the library and import later.");
        enterLibrary.hidden = false;
      } else if (current(version) && creationConfirmed) {
        report("The reading library was created, but a follow-up step did not finish. Check its state before retrying; it will not be created again.");
      } else if (current(version)) {
        candidate = null;
        discovery = "idle";
        report("The operation did not return a confirmed result. Recheck the reading library before retrying; existing files will not be overwritten.");
      }
    } finally {
      if (current(version)) { busy = false; render(); }
    }
  }
  primary.addEventListener("click", () => {
    if (!current() || busy || composing || choosingSwitch) return;
    if (!candidate || isExistingMode && candidate.kind !== "existing") {
      void inspect();
      return;
    }
    if (candidate.kind === "empty" && !isExistingMode) {
      switch (discovery) {
        case "unknown":
        case "idle": void runDiscoveryRetry(); return;
        case "found": void submit(true); return;
        case "none": void submit(false, true); return;
        case "skipped": void submit(false); return;
        default: return;
      }
    }
    void submit(false);
  });

  emptyCreate.addEventListener("click", () => {
    if (!current() || options.switchLibrary || !candidate || candidate.kind !== "empty" || isExistingMode || committedPending) return;
    if (["checking", "unknown", "idle"].includes(discovery)) {
      // A late scan must not expose a new sample or import action over explicit empty creation.
      ++revision;
      controller.abort();
      controller = new AbortController();
      discovery = "skipped";
      busy = false;
      report("Vault EPUB discovery was skipped. The library will be created empty; you can import books later.");
      render();
    }
    void submit(false);
  });

  alternatives.addEventListener("toggle", () => {
    if (alternatives.open && current() && typeof existing.scrollIntoView === "function") existing.scrollIntoView({ block: "nearest" });
  });
  picker.addEventListener("click", () => {
    void (async () => {
      if (!current() || busy) return;
      location.open = true;
      const version = revision;
      busy = true;
      render();
      try {
        const path = await host.chooseFolder(controller.signal);
        if (current(version) && path !== null) {
          input.value = path;
          busy = false;
          draftChanged();
        }
      } catch {
        if (current(version)) report("Folders could not be listed. You can still enter a path directly.", true);
      } finally {
        // Adopting the picked draft advances the version but does not retire this view.
        if (current()) {
          busy = false;
          render();
          if (location.open) input.focus();
        }
      }
    })();
  });

  input.addEventListener("input", draftChanged);
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => { composing = false; });
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing && !composing) {
      event.preventDefault();
      primary.click();
    }
  });

  function openSwitchLocation(useExisting: boolean): void {
    if (!current() || !choosingSwitch || busy) return;
    choosingSwitch = false;
    isExistingMode = useExisting;
    input.value = useExisting ? existingPathDraft : createPathDraft;
    location.open = true;
    draftChanged();
    input.focus();
  }
  function back(): boolean {
    if (!options.switchLibrary || choosingSwitch || committedPending) return false;
    if (busy || composing) return true;
    choosingSwitch = true;
    draftChanged();
    report("");
    if (isExistingMode) switchExisting?.focus({ preventScroll: true });
    else switchCreate?.focus({ preventScroll: true });
    return true;
  }
  switchExisting?.addEventListener("click", () => openSwitchLocation(true));
  switchCreate?.addEventListener("click", () => openSwitchLocation(false));
  switchBack?.addEventListener("click", back);

  existing.addEventListener("click", () => {
    if (!current() || options.switchLibrary || options.findOriginal || busy) return;
    if (!isExistingMode) createPathDraft = input.value;
    isExistingMode = true;
    input.value = existingPathDraft;
    location.open = true;
    alternatives.open = false;
    draftChanged();
    input.focus();
    if (input.value) void inspect();
  });
  backToCreate.addEventListener("click", () => {
    if (!current() || options.switchLibrary || options.findOriginal || busy) return;
    existingPathDraft = input.value;
    isExistingMode = false;
    input.value = createPathDraft;
    location.open = false;
    draftChanged();
    locationSummary.focus();
    if (input.value) void inspect();
  });
  backup.addEventListener("click", () => {
    if (!current() || busy) return;
    host.openBackup(backup, () => { if (current()) backup.focus({ preventScroll: true }); });
  });
  original.addEventListener("click", () => {
    if (!current() || busy) return;
    try { host.inspectOriginal(normalizeWorkspaceRoot(input.value)); }
    catch {
      location.open = true;
      report("Enter the original location you want to check first.", true);
      input.focus();
    }
  });

  const stopLocale = onUiLocaleChange(() => { render(); paintSampleDescription(); });
  paintSampleDescription();
  render();
  // Initial discovery checks the draft without retaining a write capability.
  if (input.value) void inspect();
  return {
    element: root,
    focus: () => {
      if (!current()) return;
      if (choosingSwitch) switchExisting?.focus({ preventScroll: true });
      else if (input.disabled) {
        title.focus({ preventScroll: true });
        pendingFocus = title;
      } else if (location.open) input.focus({ preventScroll: true });
      else locationSummary.focus({ preventScroll: true });
    },
    isComposing: () => composing,
    back,
    summary,
    dispose() {
      if (disposed) return;
      disposed = true;
      ++revision;
      controller.abort();
      stopLocale();
      sampleProcess?.dispose();
      root.remove();
    },
  };
}
