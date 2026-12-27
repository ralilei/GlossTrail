import { createEl } from "./document-elements";
import { createReaderSheetUi } from "./reader-ui";
import { isolateReaderSettingsBackground } from "./reader-settings-overlay";
import { summarizeLocalReadingStats, type LocalReadingStatsView, type LocalReadingGoalEdit, type LocalReadingGoalSaveResult } from "./data/local-reading-stats";
import { goalProgress, goalStatus, parseGoalMinutes, readingDuration, readingGoalWeek } from "./data/reading-goals";
import { resolveReadingStatsScope, type SharedReadingStatsUiPort, type SharedReadingStatsUiView } from "./shared-reading-stats-ui-port";

export interface LocalReadingStatsUiOptions {
  root: HTMLElement;
  getSnapshot(): LocalReadingStatsView;
  subscribe(listener: (view: LocalReadingStatsView) => void): () => void;
  isCurrent(): boolean;
  uiText(key: string, ...args: unknown[]): string;
  icon(element: HTMLElement, name: string): void;
  locale?: string;
  saveGoal?(minutes: number, token: LocalReadingGoalEdit): Promise<LocalReadingGoalSaveResult>;
  retry?(): Promise<unknown>;
  openSettings?(): void;
  onClosed?: (restoreFocus: boolean) => void;
  getReturnFocus?: () => HTMLElement | null;
  nativeContent?: { requestClose(): void; setTitle?(label: string): void };
  sharedStats?: SharedReadingStatsUiPort;
}
export interface LocalReadingStatsUi {
  readonly element: HTMLElement;
  show(trigger?: HTMLElement | null): boolean;
  refresh(): void;
  interceptDismiss(): boolean;
  requestClose(): boolean;
  dispose(): void;
}
let nextStatsId = 0;
const focusOwners = new WeakMap<HTMLElement, symbol>();

function dayDate(key: string): Date {
  return new Date(key + 'T12:00:00');
}

function ring(parent: HTMLElement, mini = false): (fraction: number) => void {
  const doc = parent.ownerDocument;
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'obe-goal-ring');
  svg.setAttribute('focusable', 'false');

  const track = doc.createElementNS('http://www.w3.org/2000/svg', 'circle');
  track.setAttribute('cx', '50');
  track.setAttribute('cy', '50');
  track.setAttribute('r', mini ? '46.5' : '47');
  track.setAttribute('pathLength', '1');
  const arc = track.cloneNode(false) as SVGCircleElement;
  arc.setAttribute('class', 'obe-goal-arc');
  arc.setAttribute('transform', 'rotate(-90 50 50)');
  svg.append(track, arc);
  parent.append(svg);

  return (fraction: number): void => {
    arc.style.visibility = fraction > 0 ? 'visible' : 'hidden';
    arc.setAttribute('stroke-dasharray', `${fraction} 1`);
  };
}

export function createLocalReadingStatsUi(options: LocalReadingStatsUiOptions): LocalReadingStatsUi {
  const { root, nativeContent } = options;
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const t = (...args: Parameters<LocalReadingStatsUiOptions['uiText']>) => options.uiText(...args);
  const id = 'obe-local-stats-' + ++nextStatsId;
  const focusOwner = Symbol(id);

  const make = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className: string,
    parent?: HTMLElement,
    value?: string
  ): HTMLElementTagNameMap[K] => {
    const element = createEl(doc, tag);
    element.className = className;
    if (value !== undefined) element.textContent = value;
    parent?.append(element);
    return element;
  };

  const button = (suffix: string, parent?: HTMLElement, label?: string): HTMLButtonElement => {
    const element = make('button', `obe-reading-stats-${suffix}`, parent, label);
    element.type = 'button';
    return element;
  };

  const icon = (parent: HTMLElement, name: string): HTMLSpanElement => {
    const span = make('span', 'obe-goal-icon', parent);
    span.setAttribute('aria-hidden', 'true');
    options.icon(span, name);
    return span;
  };

  const setText = (element: Element, message: string): void => {
    if (element.textContent !== message) element.textContent = message;
  };

  const native = Boolean(nativeContent);
  const veil = make(
    'div',
    native ? 'obe-reading-stats-native-content' : 'obe-reading-stats-overlay',
    native ? undefined : root
  );
  veil.hidden = true;
  veil.inert = true;

  const panel = make('section', 'obe-reading-stats', veil);
  if (!native) {
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', id + '-title');
  }

  const header = make('header', 'obe-reading-stats-header', panel);
  const heading = make('div', 'obe-reading-stats-heading', header);
  const title = make('h2', 'obe-reader-sheet-title', heading, t('Reading statistics'));
  title.id = id + '-title';
  const scopeLabel = make('span', 'obe-reading-stats-device', heading, t('This device · Current reading library'));
  const close = button('close', header);
  close.setAttribute('aria-label', t('Close reading statistics'));
  icon(close, 'check');
  const cancel = button('cancel', undefined, t('Cancel'));
  const save = button('save', undefined, t('Save'));

  const body = make('div', 'obe-reading-stats-body', panel);
  const status = make('p', 'obe-reading-stats-status', body);
  status.setAttribute('role', 'status');
  const retry = button('retry', body, t('Retry'));
  const settings = button('settings', body, t('Go to settings'));
  const main = make('div', 'obe-reading-stats-main', body);

  const todayBlock = make('section', 'obe-reading-stats-today', main);
  const dial = make('div', 'obe-reading-stats-dial', todayBlock);
  const draw = ring(dial);
  make('span', 'obe-reading-stats-label', dial, t('Reading today'));
  const todayValue = make('strong', 'obe-reading-stats-value', dial);
  const amount = make('span', 'obe-goal-amount', todayValue);
  const unit = make('span', 'obe-goal-unit', todayValue);
  const remaining = make('p', 'obe-reading-stats-remaining', todayBlock);
  const goal = button('goal', todayBlock);
  const goalLabel = make('span', '', goal);
  icon(goal, 'pencil');

  const weekBlock = make('section', 'obe-reading-stats-figure', main);
  const caption = make('div', 'obe-reading-stats-caption', weekBlock);
  make('strong', '', caption, t('This week'));
  const range = make('span', '', caption);
  const chart = make('div', 'obe-reading-stats-chart', weekBlock);
  chart.setAttribute('role', 'group');
  chart.setAttribute('aria-label', t('This week'));
  const detail = make('p', 'obe-reading-stats-detail', weekBlock);
  detail.id = id + '-detail';
  detail.setAttribute('role', 'status');

  let selected: string | null = null;
  let lastSharedMode: boolean | null = null;
  const cells: Array<{
    cell: HTMLButtonElement;
    drawDay: (fraction: number) => void;
    label: HTMLTimeElement;
  }> = [];
  for (let index = 0; index < 7; index += 1) {
    const cell = button('day', chart);
    const mark = make('span', 'obe-reading-stats-mark', cell);
    const drawDay = ring(mark, true);
    const label = make('time', 'obe-reading-stats-day-label', mark);
    cell.setAttribute('aria-controls', detail.id);
    cells.push({ cell, drawDay, label });
    cell.addEventListener('click', () => {
      if (!current() || cell.disabled) return;
      selected = selected === cell.dataset.date ? null : cell.dataset.date!;
      paint();
    });
  }

  const figures = make('div', 'obe-reading-stats-figures', weekBlock);
  const days = make('div', 'obe-reading-stats-days', figures);
  make('span', 'obe-reading-stats-label', days, t('Goal days this week'));
  const daysValue = make('strong', 'obe-reading-stats-value', days);
  const week = make('div', 'obe-reading-stats-week', figures);
  make('span', 'obe-reading-stats-label', week, t('Reading this week'));
  const weekValue = make('strong', 'obe-reading-stats-value', week);

  const info = button('info', main);
  icon(info, 'info');
  const infoLabel = make('span', '', info, t('Only local reading time is counted'));
  const localExplanationKey = 'Reading time is approximate. It counts your reading in this library on this device. It pauses when you view statistics, leave the book, or go five minutes without a reading action.';
  const sharedExplanationKey = 'Totals combine reading time for this library across devices. Reading on two devices at once counts both. Time is approximate and pauses while viewing statistics, after leaving the book, or after five minutes without a reading action.';
  const explanation = make('p', 'obe-reading-stats-explanation', main, t(localExplanationKey));
  explanation.hidden = true;
  explanation.id = id + '-info';
  info.setAttribute('aria-expanded', 'false');
  info.setAttribute('aria-controls', explanation.id);
  info.addEventListener('click', () => {
    if (!current()) return;
    explanation.hidden = !explanation.hidden;
    info.setAttribute('aria-expanded', String(!explanation.hidden));
  });
  const empty = make(
    'p',
    'obe-reading-stats-empty',
    todayBlock,
    t('Reading time will appear here when you start reading.')
  );

  const editor = make('div', 'obe-reading-stats-editor');
  const prompt = make('label', 'obe-reading-stats-prompt', editor, t('How long would you like to read each day?'));
  const stepper = make('div', 'obe-reading-stats-stepper', editor);
  const minus = button('minus', stepper, '−');
  minus.setAttribute('aria-label', t('Decrease by 5 minutes'));
  const input = make('input', 'obe-reading-stats-input', stepper);
  input.id = id + '-minutes';
  prompt.htmlFor = input.id;
  input.type = 'text';
  input.inputMode = 'numeric';
  input.autocomplete = 'off';
  input.setAttribute('aria-label', t('Daily goal, minutes'));
  const plus = button('plus', stepper, '+');
  plus.setAttribute('aria-label', t('Increase by 5 minutes'));
  make('span', 'obe-reading-stats-label', editor, t('Minutes'));
  const validation = make('p', 'obe-reading-stats-validation', editor);
  validation.id = id + '-validation';
  validation.setAttribute('role', 'status');
  input.setAttribute('aria-describedby', validation.id);
  const preview = make('p', 'obe-reading-stats-preview', editor);
  make(
    'p',
    'obe-reading-stats-explanation',
    editor,
    t('Applies from today. Previous goal days will not change.')
  );

  let disposed = false;
  let shown = false;
  let retrying = false;
  let retryFailed = false;
  let trigger: HTMLElement | null = null;
  let releaseBackground: (() => void) | null = null;
  let sharedSnapshot: SharedReadingStatsUiView | null = options.sharedStats?.snapshot() ?? null;
  let edit: {
    token: LocalReadingGoalEdit | null;
    shared: boolean;
    sharedToken?: NonNullable<SharedReadingStatsUiView['goalEdit']>;
    groupId?: string;
    sharedRevision?: number;
    original: number;
    message: string;
    saving: boolean;
    date: string;
    seconds: number;
  } | null = null;

  const mounted = (): boolean => native ? root.isConnected && veil.isConnected : root.contains(veil);
  const current = (): boolean => !disposed && shown && mounted() && options.isCurrent();
  const narrow = (): boolean => root.getBoundingClientRect().width < 600;
  const full = new Intl.DateTimeFormat(options.locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    weekday: 'short'
  });
  const short = new Intl.DateTimeFormat(options.locale, { month: 'short', day: 'numeric' });
  const dayCount = new Intl.NumberFormat(options.locale, {
    style: 'unit',
    unit: 'day',
    unitDisplay: 'long'
  });
  const weekday = new Intl.DateTimeFormat(options.locale, {
    weekday: options.locale?.startsWith('zh') ? 'narrow' : 'short'
  });
  function paint() {
    if (!current()) return;

    const local = options.getSnapshot();
    const shared = sharedSnapshot;
    const scope = resolveReadingStatsScope(
      local.enabled,
      options.sharedStats ? shared : undefined
    );
    const useShared = scope === "shared";
    const pendingScope = scope === "pending";
    if (lastSharedMode !== null && lastSharedMode !== useShared || pendingScope) selected = null;
    lastSharedMode = useShared;

    const today = useShared && shared ? shared.today : local.today;
    const data = useShared ? shared?.data : scope === "local" ? local.data : null;
    const days = data?.days, goalState = data?.goal;
    if (!nativeContent) panel.dataset.surface = narrow() ? "sheet" : "dialog";

    if (
      edit &&
      (scope === "pending" ||
        edit.shared !== (scope === "shared") ||
        (edit.shared &&
          (!shared ||
            shared.groupId !== edit.groupId ||
            shared.membership !== "active")))
    ) {
      const hadFocus = editor.contains(doc.activeElement);
      edit = null;
      editor.remove();
      scopeLabel.hidden = false;
      setPanelTitle("Reading statistics");
      header.replaceChildren(heading, close);
      panel.dataset.editing = "false";
      if (hadFocus) close.focus({ preventScroll: true });
    }

    setText(
      scopeLabel,
      t(
        scope === "shared"
          ? "Synced statistics · Current reading library"
          : scope === "pending"
            ? "Checking reading statistics"
            : "This device · Current reading library"
      )
    );

    const loading =
      scope === "local"
        ? local.status === "loading"
        : shared?.status === "loading";
    const unavailable =
      scope === "pending"
        ? !loading
        : scope === "shared"
          ? !loading &&
            (shared?.status === "unavailable" || shared?.status === "issue")
          : !loading &&
            (local.status !== "ready" || !days || !goalState);
    const available =
      scope === "shared"
        ? !loading && !unavailable && Boolean(days && goalState)
        : scope === "local"
          ? local.status === "ready" && Boolean(days && goalState)
          : false;
    const sharedFailure =
      scope !== "local" &&
      !loading &&
      (scope === "pending" ||
        shared?.status === "issue" ||
        shared?.status === "unavailable");
    const localProblem =
      scope === "local" &&
      Boolean(
        unavailable ||
          local.error ||
          local.ownershipReason ||
          local.unsaved ||
          retryFailed
      );
    const problem =
      scope === "shared"
        ? unavailable || shared?.status === "issue" || retryFailed
        : scope === "pending"
          ? unavailable || retryFailed
          : localProblem;

    const messages =
      scope === "local"
        ? [
            loading
              ? t("Loading reading statistics…")
              : unavailable
                ? t("Reading statistics are unavailable")
                : "",
            local.ownershipReason ? t(local.ownershipReason) : "",
            local.unsaved ? t("Statistics not yet saved") : "",
            !unavailable &&
            !local.unsaved &&
            (local.error || retryFailed)
              ? t("Reading statistics are unavailable")
              : "",
            available && !local.enabled
              ? t("Reading statistics are turned off")
              : "",
          ]
        : [
            loading ? t("Loading reading statistics…") : "",
            shared?.status === "issue"
              ? shared.syncNotice === "conflict"
                ? t("Shared statistics have a conflict that needs attention.")
                : t("Multi-device reading statistics are unavailable")
              : "",
            shared?.status !== "issue" && unavailable
              ? t("Multi-device reading statistics are unavailable")
              : "",
            retryFailed
              ? t("Multi-device reading statistics are unavailable")
              : "",
          ];
    const statusMessage = messages.filter(Boolean).join(" · ");
    setText(status, statusMessage);
    status.dataset.error = String(problem);

    settings.hidden =
      Boolean(edit) || !available || local.enabled || !options.openSettings;
    retry.hidden =
      Boolean(edit) ||
      (scope === "local"
        ? !localProblem || !options.retry
        : !sharedFailure && !retryFailed);
    retry.disabled = retrying;
    main.hidden = Boolean(edit) || !available;
    setText(
      infoLabel,
      t(
        scope === "shared"
          ? "Reading time details"
          : "Only local reading time is counted"
      )
    );
    setText(
      explanation,
      t(scope === "shared" ? sharedExplanationKey : localExplanationKey)
    );

    if (edit) {
      const minutes = parseGoalMinutes(input.value);
      const invalid = minutes === null;
      const ownershipLost = edit.shared
        ? !shared?.canEditGoal || !shared?.goalEdit
        : Boolean(local.ownershipReason);

      save.disabled = invalid || edit.saving || ownershipLost;
      minus.disabled = invalid || edit.saving || minutes === 1;
      plus.disabled = invalid || edit.saving || minutes === 1440;
      cancel.disabled = input.disabled = edit.saving;
      setText(save, t(edit.saving ? "Saving…" : "Save"));
      input.setAttribute("aria-invalid", String(invalid));
      setText(
        validation,
        invalid
          ? t("Enter a whole number of minutes from 1 to 1440")
          : edit.message
      );

      if (available && days) {
        edit.date = today;
        edit.seconds = days[today] ?? 0;
      }
      const seconds = edit.seconds;
      const rest = !invalid ? goalProgress(seconds, minutes).remaining : 0;
      setText(preview, edit.date !== today || invalid ? "" : rest
        ? t("Read today: {0}. {1}.", readingDuration(seconds, t), goalStatus(rest, t))
        : t("Read today: {0}. You would meet this goal today.", readingDuration(seconds, t)));
      return;
    }

    if (!available || !days || !goalState) {
      setText(amount, "");
      setText(unit, "");
      setText(remaining, "");
      setText(goalLabel, "");
      setText(weekValue, "");
      setText(daysValue, "");
      setText(range, "");
      setText(detail, "");
      detail.hidden = true;
      draw(0);
      empty.hidden = true;
      for (const { cell, label, drawDay } of cells) {
        cell.disabled = true;
        cell.removeAttribute("aria-current");
        cell.setAttribute("aria-expanded", "false");
        cell.removeAttribute("data-date");
        cell.removeAttribute("aria-label");
        cell.title = "";
        setText(label, "");
        drawDay(0);
      }
      goal.disabled = true;
      return;
    }

    const summary = summarizeLocalReadingStats(days, dayDate(today));
    const week = readingGoalWeek(summary, goalState.changes);
    const todayEntry = week.days.find((day) => day.date === today)!;
    const seconds = todayEntry.seconds!;
    const duration = readingDuration(seconds, t);
    const compact = (seconds > 0 && seconds < 60) || seconds >= 3600;
    const match = compact ? null : /^(\d+)(\s*\D.*)$/.exec(duration);
    const simple = match !== null;

    setText(amount, match?.[1] ?? duration);
    setText(unit, match?.[2] ?? "");
    dial.dataset.compact = String(!simple);
    draw(todayEntry.progress?.fraction ?? 0);
    setText(remaining, todayEntry.progress ? goalStatus(todayEntry.progress.remaining, t) : t("No goal recorded"));
    remaining.hidden = Boolean(problem);
    setText(
      goalLabel,
      t("Daily goal: {0} min", goalState.currentGoalMinutes)
    );
    goal.disabled =
      scope === "shared"
        ? !shared?.canEditGoal || !shared?.goalEdit || !shared?.groupId
        : !local.goalEdit || !options.saveGoal;
    empty.hidden = problem || (!useShared && !local.enabled) || Object.values(days).some(value => value > 0);
    setText(weekValue, readingDuration(week.weekSeconds, t));
    setText(daysValue, dayCount.format(week.reachedDays));
    const firstDay = week.days[0];
    const lastDay = week.days[6];
    setText(
      range,
      `${short.format(dayDate(firstDay.date))} – ${short.format(dayDate(lastDay.date))}`
    );

    if (!week.days.some((day) => day.date === selected && day.seconds !== null)) {
      selected = null;
    }

    let selectedLabel = "";
    for (let index = 0; index < cells.length; index += 1) {
      const { cell, label, drawDay } = cells[index];
      const day = week.days[index];
      const date = dayDate(day.date);
      const future = day.seconds === null;
      const state = future
        ? "future"
        : !day.minutes && day.seconds
          ? "unknown"
          : !day.seconds
            ? "empty"
            : day.progress?.reached
              ? "reached"
              : "partial";

      cell.disabled = future;
      cell.dataset.date = label.dateTime = day.date;
      cell.dataset.state = state;
      drawDay(day.progress?.fraction ?? 0);
      setText(label, weekday.format(date));
      cell.setAttribute("aria-expanded", String(selected === day.date));
      if (day.date === today) cell.setAttribute("aria-current", "date");
      else cell.removeAttribute("aria-current");

      const nameParts = [full.format(date)];
      if (future) {
        nameParts.push(t("Future date"));
      } else {
        nameParts.push(day.seconds ? t("Time read: {0}", readingDuration(day.seconds, t)) : t("Not recorded"));
        nameParts.push(day.minutes ? t("Goal that day: {0} min", day.minutes) : t("No goal recorded"));
        if (day.seconds && day.minutes) {
          nameParts.push(t(day.progress?.reached ? "Goal reached" : "Goal not yet reached"));
        }
      }
      const labelText = nameParts.join(" · ");
      cell.setAttribute("aria-label", labelText);
      cell.title = labelText;
      if (selected === day.date) selectedLabel = labelText;
    }

    detail.hidden = !selectedLabel;
    setText(detail, selectedLabel);
  }
  function setPanelTitle(key: string): void {
    const label = t(key);
    setText(title, label);
    nativeContent?.setTitle?.(label);
  }

  function leaveEditor(): void {
    edit = null;
    editor.remove();
    scopeLabel.hidden = false;
    setPanelTitle("Reading statistics");
    header.replaceChildren(heading, close);
    panel.dataset.editing = "false";
    paint();
    const focusTarget = goal.disabled || main.hidden ? close : goal;
    focusTarget.focus({ preventScroll: true });
  }

  function interceptDismiss(): boolean {
    if (!current() || !edit) return false;
    if (edit.saving) return true;
    leaveEditor();
    return true;
  }

  async function submitGoal(): Promise<void> {
    const submittedEdit = edit;
    const minutes = parseGoalMinutes(input.value);
    if (!current() || !submittedEdit || submittedEdit.saving || minutes === null || save.disabled) return;
    if (submittedEdit.shared ? !options.sharedStats || !submittedEdit.sharedToken : !options.saveGoal || !submittedEdit.token) return;

    // A change of scope retires the edit instead of transferring its token to a new owner.
    const local = options.getSnapshot();
    const latestShared = options.sharedStats?.snapshot() ?? sharedSnapshot;
    const latestScope = resolveReadingStatsScope(local.enabled, options.sharedStats ? latestShared : undefined);
    const sharedOwnerChanged = latestScope === "pending" || (latestScope === "shared") !== submittedEdit.shared;
    if (sharedOwnerChanged || submittedEdit.shared && latestShared &&
      (latestShared.groupId !== submittedEdit.groupId || latestShared.membership !== "active")) {
      sharedSnapshot = latestShared;
      leaveEditor();
      return;
    }
    if (minutes === submittedEdit.original && !submittedEdit.message) {
      leaveEditor();
      return;
    }

    submittedEdit.saving = true;
    submittedEdit.message = "";
    paint();
    try {
      if (submittedEdit.shared) {
        const result = await options.sharedStats!.saveGoal(minutes, submittedEdit.sharedRevision!, submittedEdit.sharedToken);
        if (!current() || edit !== submittedEdit) return;
        sharedSnapshot = result.view;
        if (result.view.groupId !== submittedEdit.groupId || result.view.membership !== "active" ||
          result.status === "saved" || result.status === "stale-owner") {
          leaveEditor();
          return;
        }
        if (result.status === "conflict" && result.view.goalEdit && result.view.data?.goal) {
          submittedEdit.sharedRevision = result.view.data.goal.revision;
          submittedEdit.sharedToken = result.view.goalEdit;
          submittedEdit.original = result.view.data.goal.currentGoalMinutes;
          submittedEdit.message = t("Statistics changed. Review today's preview and save again.");
        } else {
          submittedEdit.message = t("Goal not saved. Please try again.");
        }
      } else {
        const result = await options.saveGoal!(minutes, submittedEdit.token!);
        if (!current() || edit !== submittedEdit) return;
        if (result.status === "saved") {
          leaveEditor();
          return;
        }
        if (result.status === "stale-owner") {
          edit = null;
          requestClose();
          return;
        }
        if (result.status === "conflict" && result.view.goalEdit && result.view.data?.goal) {
          submittedEdit.token = result.view.goalEdit;
          submittedEdit.original = result.view.data.goal.currentGoalMinutes;
          submittedEdit.message = t("Statistics changed. Review today's preview and save again.");
        } else {
          submittedEdit.message = t("Goal not saved. Please try again.");
        }
      }
    } catch {
      submittedEdit.message = t("Goal not saved. Please try again.");
    } finally {
      if (current() && edit === submittedEdit) {
        submittedEdit.saving = false;
        paint();
      }
    }
  }

  goal.addEventListener("click", () => {
    if (!current() || edit) return;
    const local = options.getSnapshot(), shared = sharedSnapshot;
    const scope = resolveReadingStatsScope(local.enabled, options.sharedStats ? shared : undefined);
    if (scope === "pending") return;
    if (scope === "shared") {
      if (!shared?.data?.goal || !shared.goalEdit || !shared.canEditGoal || !shared.groupId) return;
      edit = {
        token: null, shared: true, sharedToken: shared.goalEdit, groupId: shared.groupId,
        sharedRevision: shared.data.goal.revision, original: shared.data.goal.currentGoalMinutes,
        message: "", saving: false, date: shared.today, seconds: shared.data.days[shared.today] ?? 0,
      };
    } else {
      if (!local.data?.goal || !local.goalEdit || !options.saveGoal) return;
      edit = {
        token: local.goalEdit, shared: false, original: local.data.goal.currentGoalMinutes,
        message: "", saving: false, date: local.today, seconds: local.data.days[local.today] ?? 0,
      };
    }
    input.value = String(edit.original);
    scopeLabel.hidden = true;
    setPanelTitle("Daily goal");
    header.replaceChildren(cancel, heading, save);
    body.append(editor);
    panel.dataset.editing = "true";
    body.scrollTop = 0;
    paint();
    cancel.focus({ preventScroll: true });
  });

  cancel.addEventListener("click", interceptDismiss);
  input.addEventListener("input", () => {
    if (!edit || edit.saving) return;
    edit.message = "";
    paint();
  });
  input.addEventListener("blur", () => {
    const minutes = parseGoalMinutes(input.value);
    if (minutes !== null) input.value = String(minutes);
  });
  function adjustGoal(delta: number): void {
    const minutes = parseGoalMinutes(input.value);
    if (!current() || !edit || edit.saving || minutes === null) return;
    input.value = String(Math.min(1440, Math.max(1, minutes + delta)));
    edit.message = "";
    paint();
  }
  minus.addEventListener("click", () => adjustGoal(-5));
  plus.addEventListener("click", () => adjustGoal(5));
  save.addEventListener("click", () => { void submitGoal(); });
  input.addEventListener("keydown", event => {
    if (event.isComposing || event.key !== "Enter") return;
    event.preventDefault();
    void submitGoal();
  });
  settings.addEventListener("click", () => { if (current()) options.openSettings?.(); });
  async function retrySnapshot() {
    const local = options.getSnapshot(), shared = sharedSnapshot;
    const scope = resolveReadingStatsScope(local.enabled, options.sharedStats ? shared : undefined);
    const useShared = scope !== "local" && !!options.sharedStats;
    if (!current() || retrying || (!useShared && !options.retry)) return;

    retrying = true;
    retryFailed = false;
    paint();
    try {
      if (useShared) {
        const result = await options.sharedStats!.refresh();
        sharedSnapshot = result.view;
        retryFailed = result.status !== "saved";
      } else {
        retryFailed = (await options.retry!()) === false;
      }
    } catch {
      retryFailed = true;
    } finally {
      retrying = false;
      paint();
    }
  }
  retry.addEventListener("click", () => { void retrySnapshot(); });

  function requestClose(): boolean {
    if (!current()) return false;
    if (interceptDismiss()) return true;
    if (nativeContent) {
      nativeContent.requestClose();
      return true;
    }

    const closingFocus = doc.activeElement;
    const restoreFocus = focusOwners.get(root) === focusOwner && veil.contains(closingFocus);
    shown = false;
    sheet?.cancelDrag();
    veil.hidden = true;
    veil.inert = true;
    releaseBackground?.();
    releaseBackground = null;
    options.onClosed?.(restoreFocus);

    // A dismissal may open or focus another surface before we get a chance to return focus.
    if (restoreFocus && !shown && root.isConnected && focusOwners.get(root) === focusOwner &&
      (doc.activeElement === closingFocus || doc.activeElement === doc.body)) {
      const candidate = options.getReturnFocus ? options.getReturnFocus() : options.isCurrent() ? trigger : null;
      if (candidate?.isConnected && !candidate.closest("[hidden],[inert]") && !(candidate as HTMLButtonElement).disabled) {
        candidate.focus({ preventScroll: true });
      }
    }
    return true;
  }

  close.addEventListener("click", requestClose);
  if (!nativeContent) {
    veil.addEventListener("click", event => {
      if (event.target === veil) requestClose();
    });
    veil.addEventListener("keydown", event => {
      if (!current() || event.isComposing || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        requestClose();
        return;
      }
      if (event.key !== "Tab") return;
      const items = Array.from(panel.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled)'))
        .filter(item => !item.closest("[hidden],[inert]"));
      const activeIndex = items.indexOf(doc.activeElement as HTMLElement);
      if (!items.length) return;
      if (event.shiftKey && activeIndex <= 0) {
        event.preventDefault();
        items[items.length - 1].focus({ preventScroll: true });
      } else if (!event.shiftKey && (activeIndex < 0 || activeIndex === items.length - 1)) {
        event.preventDefault();
        items[0].focus({ preventScroll: true });
      }
    });
  }

  const sheet = nativeContent ? null : createReaderSheetUi({
    root, element: panel, header, body, isCurrent: current,
    canDrag: () => narrow() && !edit?.saving, requestDismiss: requestClose,
  });
  const resizeObserver = sheet && typeof win?.ResizeObserver === "function" ? new win.ResizeObserver(() => {
    sheet.cancelDrag();
    paint();
  }) : null;
  resizeObserver?.observe(root);
  const unsubscribeLocal = options.subscribe(paint);
  const unsubscribeShared = options.sharedStats?.subscribe(view => {
    sharedSnapshot = view;
    paint();
  }) ?? (() => {});

  function show(focusTrigger = doc.activeElement as HTMLElement | null): boolean {
    if (disposed || !options.isCurrent() || !mounted()) return false;
    if (shown) return true;
    shown = true;
    veil.hidden = false;
    veil.inert = false;
    if (!nativeContent) {
      focusOwners.set(root, focusOwner);
      trigger = focusTrigger;
      releaseBackground = isolateReaderSettingsBackground(root, veil);
    }
    paint();
    close.focus({ preventScroll: true });
    return true;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    shown = false;
    edit = null;
    unsubscribeShared();
    unsubscribeLocal();
    resizeObserver?.disconnect();
    sheet?.dispose();
    releaseBackground?.();
    veil.remove();
  }

  return { element: veil, refresh: paint, requestClose, interceptDismiss, show, dispose };
}
