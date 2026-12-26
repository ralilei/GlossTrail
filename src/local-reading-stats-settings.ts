import { localReadingDayKey, type LocalReadingStatsView } from "./data/local-reading-stats";
import { mountMobileSettingSwitch } from "./mobile-setting-switch";
import { onUiLocaleChange } from "./i18n";
import type { LocalReadingStatsHost } from "./local-reading-stats-host";
import type { SharedReadingStatsUiPort, SharedReadingStatsUiResult, SharedReadingStatsUiView } from "./shared-reading-stats-ui-port";

export interface LocalReadingStatsSettingsOptions {
  root: HTMLElement;
  host: LocalReadingStatsHost;
  isCurrent(): boolean;
  uiText(key: string, ...args: unknown[]): string;
  mobile?: boolean;
  confirmClear?: (request: { trigger: HTMLElement; clear: () => Promise<boolean>; returnFocus: () => HTMLElement | null; message: () => string }) => () => void;
  sharedStats?: SharedReadingStatsUiPort;
}

/** Controls live only in plugin settings, never in the read-only statistics sheet. */
export function mountLocalReadingStatsSettings(options: LocalReadingStatsSettingsOptions): () => void {
  const { root, host } = options, doc = root.ownerDocument;
  const text = (key: string, ...args: unknown[]) => options.uiText(key, ...args);
  const section = doc.createElement("section"); section.className = "obe-local-stats-settings"; root.append(section);
  const heading = doc.createElement("h3"); heading.textContent = text("Local reading statistics"); section.append(heading);
  const hintKey = "Record your reading time in this library. Turn on multi-device sync to view totals for this library across devices. Turning recording off keeps history.";
  const confirmationKey = "Clear reading time and goal history on this device for the current library? Goals and recording settings stay; books and reading data are unchanged.";
  const sharedConfirmationKey = "Clear this device's reading time and goal history for the current library? Its time will be deducted from multi-device totals.";
  const unknownSyncConfirmationKey = "Clear reading time and goal history on this device for the current library? If multi-device sync is active, its time will be removed from the total.";
  const hint = doc.createElement("p"); hint.textContent = text(hintKey); section.append(hint);
  const label = doc.createElement("label"), enabled = doc.createElement("input"), caption = doc.createElement("span");
  label.className = "obe-local-stats-toggle"; enabled.type = "checkbox"; caption.textContent = text("Record reading time");
  label.append(enabled, caption); section.append(label);
  const syncLabel = doc.createElement("label"), syncEnabled = doc.createElement("input"), syncCaption = doc.createElement("span");
  syncLabel.className = "obe-local-stats-sync-toggle"; syncEnabled.type = "checkbox";
  syncCaption.textContent = text("Multi-device sync"); syncLabel.append(syncEnabled, syncCaption); syncLabel.hidden = true; section.append(syncLabel);
  const clear = button("Clear local reading statistics"); clear.className = "obe-local-stats-clear"; section.append(clear);
  const status = doc.createElement("p"); status.className = "obe-local-stats-settings-status"; status.setAttribute("role", "status"); section.append(status);
  const retry = button("Retry"); section.append(retry);
  if (options.confirmClear) {
    // The V3 page has one native-style settings row, not a second statistics surface.
    section.classList.add("setting-item", "obe-v3-plugin-settings-row", "obe-v3-settings-stat-item", "obe-v3-stats-card", "obe-v3-mobile-stats-card");
    clear.classList.add("obe-v3-plugin-settings-button");
    retry.classList.add("obe-v3-plugin-settings-button");
    caption.className = "setting-item-name";
    syncCaption.className = "setting-item-name";
    hint.className = "setting-item-description";
    enabled.setAttribute("aria-label", text("Record reading time"));
    syncEnabled.setAttribute("aria-label", text("Multi-device sync"));
    mountMobileSettingSwitch(label, caption, enabled);
    mountMobileSettingSwitch(syncLabel, syncCaption, syncEnabled);
    section.replaceChildren(label, syncLabel, hint, clear, status, retry);
  }
  let confirmation: HTMLDivElement | null = null, confirmationWarning: HTMLParagraphElement | null = null;
  let cancel: HTMLButtonElement | null = null, confirm: HTMLButtonElement | null = null;
  if (!options.confirmClear) {
    confirmation = doc.createElement("div"); confirmation.className = "obe-local-stats-settings-confirm"; confirmation.hidden = true;
    confirmationWarning = doc.createElement("p");
    confirmationWarning.textContent = text(confirmationKey);
    cancel = button("Cancel"); confirm = button("Clear local reading statistics");
    confirmation.append(confirmationWarning, cancel, confirm); section.append(confirmation);
  }
  let live = true, busy = false, errorKey = "", errorDetail = "", knownHistory = false;
  let clearAttemptPending = false, clearAttemptFailed = false, clearCompleted = false;
  let confirmationOwner: { token: symbol; dispose?: () => void } | null = null;
  function button(key: string): HTMLButtonElement {
    const result = doc.createElement("button"); result.type = "button"; result.textContent = text(key); return result;
  }
  const sharedStats = options.sharedStats;
  let sharedView: SharedReadingStatsUiView | null = sharedStats?.snapshot() ?? null;
  let sharedBusy = false, sharedErrorKey = "";
  function clearConfirmationText(): string {
    const state = host.snapshot();
    if (!state.enabled || !sharedStats) return text(confirmationKey);
    if (sharedView?.membership === "active") return text(sharedConfirmationKey);
    if (!sharedView || sharedView.membership === "unknown") return text(unknownSyncConfirmationKey);
    return text(confirmationKey);
  }
  async function runShared(action: () => Promise<SharedReadingStatsUiResult>): Promise<boolean> {
    if (!current() || sharedBusy || !sharedStats) return false;
    sharedBusy = true; sharedErrorKey = ""; paint();
    try {
      const result = await action();
      if (!current()) return false;
      sharedView = result.view;
      if (result.status === "saved") { sharedErrorKey = ""; return true; }
      sharedErrorKey = result.status === "conflict" ? "Shared statistics changed. Refresh and try again."
        : result.status === "stale-owner" ? "Multi-device reading statistics are unavailable" : "Could not update shared reading statistics. Try again.";
      return false;
    } catch { if (current()) sharedErrorKey = "Could not update shared reading statistics. Try again."; return false; }
    finally { sharedBusy = false; paint(); }
  }
  function releaseConfirmationOwner(): void {
    const owner = confirmationOwner; confirmationOwner = null;
    owner?.dispose?.();
  }
  function current(): boolean {
    const valid = live && options.isCurrent() && section.isConnected;
    if (!valid) releaseConfirmationOwner();
    return valid;
  }
  function writable(state: LocalReadingStatsView): boolean {
    return state.status === "ready" && !state.ownershipReason;
  }
  function localIssue(state: LocalReadingStatsView): boolean {
    return !!(errorKey || state.status === "unavailable" || state.error || state.ownershipReason || state.unsaved);
  }
  function sharedIssue(state: LocalReadingStatsView): boolean {
    return state.status === "ready" && state.enabled && !!sharedStats
      && (!!sharedErrorKey || sharedView?.status === "issue" || sharedView?.status === "unavailable");
  }
  function hasRecentHistory(state: LocalReadingStatsView): boolean {
    if (state.status !== "ready" || !state.data) return false;
    const today = state.today, cutoff = new Date(`${today}T12:00:00`);
    cutoff.setHours(12, 0, 0, 0); cutoff.setDate(cutoff.getDate() - 89);
    const oldest = localReadingDayKey(cutoff);
    const hasHistory = Object.entries(state.data.days).some(([day, seconds]) => seconds > 0 && day >= oldest && day <= today);
    if (hasHistory) {
      knownHistory = true; clearAttemptFailed = false; clearCompleted = false;
      return true;
    }
    if (clearAttemptPending || clearAttemptFailed && state.unsaved) return knownHistory;
    knownHistory = false; clearAttemptFailed = false;
    return false;
  }
  function returnFocus(): HTMLElement | null {
    if (!current()) return null;
    if (clearCompleted) return enabled.isConnected ? enabled : null;
    return !clear.hidden && clear.isConnected ? clear : enabled.isConnected ? enabled : null;
  }
  function paint(): void {
    if (!current()) return;
    const state = host.snapshot(), canWrite = writable(state), hasHistory = hasRecentHistory(state);
    if (state.status === "ready") { enabled.indeterminate = false; enabled.checked = state.enabled; }
    else { enabled.checked = false; enabled.indeterminate = true; }
    if (options.confirmClear) {
      // A switch cannot announce a mixed value. Unreadable state stays an indeterminate checkbox.
      if (enabled.indeterminate) enabled.removeAttribute("role");
      else enabled.setAttribute("role", "switch");
    }
    enabled.disabled = busy || !canWrite;
    syncLabel.hidden = !sharedStats || state.status !== "ready" || !state.enabled;
    syncEnabled.indeterminate = !sharedView || sharedView.membership === "unknown"
      || sharedView.status === "loading" || sharedView.status === "unavailable";
    syncEnabled.checked = sharedView?.membership === "active";
    syncEnabled.disabled = busy || sharedBusy || !canWrite || syncEnabled.indeterminate;
    if (options.confirmClear) {
      if (syncEnabled.indeterminate) syncEnabled.removeAttribute("role");
      else syncEnabled.setAttribute("role", "switch");
    }
    clear.hidden = !hasHistory; clear.disabled = busy || !canWrite || !hasHistory;
    if (confirmation) {
      if (!hasHistory || !canWrite) confirmation.hidden = true;
      if (confirm) confirm.disabled = busy || !canWrite || !hasHistory;
      if (cancel) cancel.disabled = busy;
    }
    if (confirmationOwner && (!canWrite || !hasHistory)) releaseConfirmationOwner();
    const localMessage = errorKey ? text(errorKey) + errorDetail
      : state.status === "loading" ? text("Loading local reading statistics…")
        : state.status === "unavailable" ? text(state.error ?? "Reading statistics are unavailable")
          : state.error ? text(state.error) : state.ownershipReason ? text(state.ownershipReason)
            : state.unsaved ? text("Local statistics have not been saved yet") : "";
    const sharedFault = sharedIssue(state);
    const sharedMessage = !sharedFault ? "" : sharedErrorKey ? text(sharedErrorKey)
      : text(sharedView?.syncNotice === "conflict" ? "Shared statistics have a conflict that needs attention." : "Multi-device reading statistics are unavailable");
    retry.hidden = state.status === "loading" || !(localIssue(state) || sharedFault);
    retry.disabled = busy || sharedBusy; section.setAttribute("aria-busy", String(busy || sharedBusy));
    status.textContent = [localMessage, sharedMessage].filter(Boolean).join(" · ");
    status.dataset.error = String(localIssue(state) || sharedFault);
  }
  async function run(action: () => Promise<boolean>): Promise<boolean> {
    if (!current() || busy) return false;
    busy = true; errorKey = ""; errorDetail = ""; paint();
    try {
      const saved = await action();
      if (!saved && current()) errorKey = "Local statistics could not be saved. Your reading assets were not changed.";
      return saved;
    } catch (cause) {
      if (current()) {
        errorKey = "Could not update local reading statistics";
        errorDetail = cause instanceof Error ? `: ${cause.message}` : "";
      }
      return false;
    } finally { busy = false; paint(); }
  }
  async function clearHistory(): Promise<boolean> {
    const state = host.snapshot();
    if (!current() || busy || !writable(state) || !hasRecentHistory(state)) return false;
    clearAttemptPending = true; clearAttemptFailed = false;
    const saved = await run(() => host.stats.clear());
    clearAttemptPending = false;
    if (saved && current()) {
      knownHistory = false; clearAttemptFailed = false; clearCompleted = true;
      if (confirmation) confirmation.hidden = true;
      // The native confirmation closes itself on success and restores focus to
      // the switch. Do not turn that close into an owner teardown.
      confirmationOwner = null;
    } else if (!saved && knownHistory) clearAttemptFailed = true;
    if (current()) paint();
    return saved;
  }
  function openClearConfirmation(): void {
    const state = host.snapshot();
    if (!current() || busy || !writable(state) || clear.disabled || !hasRecentHistory(state)) return;
    if (!options.confirmClear) {
      if (confirmation && cancel) {
        if (confirmationWarning) confirmationWarning.textContent = clearConfirmationText();
        confirmation.hidden = false; cancel.focus({ preventScroll: true });
      }
      return;
    }
    releaseConfirmationOwner();
    const token = Symbol("local-reading-stats-clear-confirmation");
    confirmationOwner = { token };
    try {
      const dispose = options.confirmClear({ trigger: clear, clear: clearHistory, returnFocus, message: clearConfirmationText });
      if (confirmationOwner?.token === token && current()) confirmationOwner.dispose = dispose;
      else dispose();
    } catch (cause) {
      if (confirmationOwner?.token === token) confirmationOwner = null;
      if (current()) {
        errorKey = "Could not update local reading statistics";
        errorDetail = cause instanceof Error ? `: ${cause.message}` : "";
        paint();
      }
    }
  }
  syncEnabled.addEventListener("change", () => {
    if (!current()) return;
    if (syncEnabled.disabled || !sharedStats) { paint(); return; }
    const value = syncEnabled.checked;
    void runShared(() => sharedStats.setSyncEnabled(value));
  });
  enabled.addEventListener("change", () => {
    if (!current()) return;
    if (enabled.disabled) { paint(); return; }
    const value = enabled.checked;
    void run(() => host.stats.setEnabled(value));
  });
  clear.addEventListener("click", openClearConfirmation);
  cancel?.addEventListener("click", () => {
    if (!current() || busy || !confirmation) return;
    confirmation.hidden = true;
    const target = returnFocus(); target?.focus({ preventScroll: true });
  });
  confirm?.addEventListener("click", () => {
    if (!current() || busy || confirm.disabled || confirmation?.hidden) return;
    void clearHistory().then(saved => { if (saved && current()) enabled.focus({ preventScroll: true }); });
  });
  retry.addEventListener("click", () => {
    const state = host.snapshot();
    // Repair the recorder first: a sync refresh cannot confirm a failed local preference.
    if (sharedStats && !localIssue(state) && sharedIssue(state)) {
      void runShared(() => sharedStats.refresh());
      return;
    }
    void run(async () => {
      await host.ready;
      if (!current()) return false;
      return await host.stats.retry() && current();
    });
  });
  function refreshText(): void {
    if (!current()) return;
    heading.textContent = text("Local reading statistics");
    hint.textContent = text(hintKey);
    caption.textContent = text("Record reading time");
    enabled.setAttribute("aria-label", text("Record reading time"));
    syncCaption.textContent = text("Multi-device sync");
    syncEnabled.setAttribute("aria-label", text("Multi-device sync"));
    clear.textContent = text("Clear local reading statistics");
    retry.textContent = text("Retry");
    if (confirmationWarning) confirmationWarning.textContent = clearConfirmationText();
    if (cancel) cancel.textContent = text("Cancel");
    if (confirm) confirm.textContent = text("Clear local reading statistics");
    paint();
  }
  const unsubscribe = host.subscribe(paint);
  const unsubscribeShared = sharedStats?.subscribe(view => { sharedView = view; paint(); }) ?? (() => {});
  const unsubscribeLocale = onUiLocaleChange(refreshText);
  void host.ready.then(paint); paint();
  return () => {
    if (!live) return;
    live = false;
    try { releaseConfirmationOwner(); }
    finally { unsubscribeLocale(); unsubscribeShared(); unsubscribe(); section.remove(); }
  };
}
