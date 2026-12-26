import { isStableId } from "./contracts";
import { isGoalMinutes, type GoalChange } from "./reading-goals";

interface LocalReadingStatsBase {
  workspaceKey: string;
  deviceScope: string;
  epoch: number;
  revision: number;
  days: Record<string, number>;
}
export interface LocalReadingGoalState {
  currentGoalMinutes: number;
  /** Unlike the aggregate revision, ordinary reading checkpoints do not change this. */
  revision: number;
  changes: GoalChange[];
}
/** Device-local aggregate only. Never put this wire into a BookDocument or V3 backup. */
export type LocalReadingStatsData = LocalReadingStatsBase & (
  | { schemaVersion: 1; goal?: never }
  | { schemaVersion: 2; goal: LocalReadingGoalState }
);
type GoalStats = Extract<LocalReadingStatsData, { schemaVersion: 2 }>;
declare const editBrand: unique symbol;
export type LocalReadingGoalEdit = { readonly [editBrand]: true };
export interface LocalReadingGoalSaveResult {
  status: "saved" | "conflict" | "stale-owner" | "failed";
  view: LocalReadingStatsView;
}
/** The port could not establish absence or decode the existing value, not merely a failed write. */
export class UnknownLocalReadingStatsValue extends Error {}
export interface LocalReadingStatsStore {
  /** null means confirmed absence; all other untrusted values are validated by the core. */
  load(): Promise<unknown>;
  save(value: LocalReadingStatsData): Promise<void>;
  loadEnabled(): Promise<unknown>;
  saveEnabled(value: boolean): Promise<void>;
}
export type LocalReadingStatsRelease = () => void | Promise<void>;
export interface LocalReadingStatsOwnership {
  /** A held exclusive lease; release completes only once the underlying lock is actually free. */
  acquire(): Promise<LocalReadingStatsRelease | null>;
}
export interface LocalReadingClock {
  monotonicNow(): number;
  wallNow(): Date;
}
export interface LocalReadingStatsReader {
  readerId: string;
  sessionId: string;
  ready: boolean;
  normal: boolean;
  active: boolean;
  visible: boolean;
  blocked: boolean;
}
export interface LocalReadingStatsView {
  status: "loading" | "ready" | "unavailable";
  enabled: boolean;
  recording: boolean;
  unsaved: boolean;
  ownershipReason?: string;
  error?: string;
  data: LocalReadingStatsData | null;
  today: string;
  goalEdit: LocalReadingGoalEdit | null;
}
export interface LocalReadingStatsOptions {
  workspaceKey: string;
  store: LocalReadingStatsStore;
  ownership: LocalReadingStatsOwnership;
  clock?: LocalReadingClock;
  newDeviceScope?: () => string;
}
const IDLE_MS = 300_000;
const MAX_INTERVAL_MS = 15_000;
const CHECKPOINT_MS = 30_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const message = (error: unknown) => error instanceof Error ? error.message : "Local reading statistics are unavailable";

export function localReadingDayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
function validDay(value: string): boolean {
  return DAY.test(value) && Number.isFinite(Date.parse(`${value}T12:00:00Z`))
    && new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) === value;
}
function validateGoal(value: unknown): LocalReadingGoalState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const goal = value as Record<string, unknown>;
  if (Object.keys(goal).some(key => !["currentGoalMinutes", "revision", "changes"].includes(key))
    || !isGoalMinutes(goal.currentGoalMinutes) || !integer(goal.revision) || !Array.isArray(goal.changes)
    || goal.changes.length < 1) return null;
  const changes: GoalChange[] = [];
  for (const change of goal.changes as unknown[]) {
    if (!change || typeof change !== "object" || Array.isArray(change)) return null;
    const { date, minutes } = change as Record<string, unknown>;
    if (Object.keys(change).length !== 2 || typeof date !== "string" || !validDay(date) || !isGoalMinutes(minutes)
      || (changes.at(-1)?.date ?? "") >= date) return null;
    changes.push({ date, minutes });
  }
  if (changes.at(-1)?.minutes !== goal.currentGoalMinutes) return null;
  return { currentGoalMinutes: goal.currentGoalMinutes, revision: goal.revision, changes };
}
export function validateLocalReadingStats(value: unknown, workspaceKey: string): LocalReadingStatsData | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  if ((data.schemaVersion !== 1 && data.schemaVersion !== 2) || data.workspaceKey !== workspaceKey || !isStableId(data.deviceScope)
    || !integer(data.epoch) || !integer(data.revision) || !data.days || typeof data.days !== "object" || Array.isArray(data.days)
    || Object.keys(data).some(key => !["schemaVersion", "workspaceKey", "deviceScope", "epoch", "revision", "days"].includes(key)
      && !(data.schemaVersion === 2 && key === "goal"))) return null;
  const entries = Object.entries(data.days);
  const days: Record<string, number> = {};
  for (const [key, seconds] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (!validDay(key) || typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0 || seconds > Number.MAX_SAFE_INTEGER) return null;
    days[key] = seconds;
  }
  const base = { workspaceKey, deviceScope: data.deviceScope, epoch: data.epoch, revision: data.revision, days };
  if (data.schemaVersion === 1) return { schemaVersion: 1, ...base };
  const goal = validateGoal(data.goal);
  return goal ? { schemaVersion: 2, ...base, goal } : null;
}
function equal(left: LocalReadingStatsData | null, right: LocalReadingStatsData | null): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
function preservesDays(previous: Record<string, number>, next: Record<string, number>): boolean {
  return Object.entries(previous).every(([date, seconds]) => Object.hasOwn(next, date) && next[date] >= seconds);
}
function preservesGoalHistory(previous: LocalReadingGoalState, next: LocalReadingGoalState, today: string): boolean {
  if (next.revision < previous.revision) return false;
  const latest = previous.changes.at(-1)!.date;
  const mayAmendToday = latest === today && next.changes.at(-1)!.date === today && next.revision > previous.revision;
  const previousDates = new Set(previous.changes.map(change => change.date));
  if (next.changes.some(change => !previousDates.has(change.date) && change.date <= latest)) return false;
  const byDate = new Map(next.changes.map(change => [change.date, change.minutes]));
  return previous.changes.every(change => byDate.has(change.date)
    && (byDate.get(change.date) === change.minutes || change.date === today && mayAmendToday));
}
function initialGoal(date: string, minutes = 30): LocalReadingGoalState {
  return { currentGoalMinutes: minutes, revision: 0, changes: [{ date, minutes }] };
}
function nextRevision(value: number): number {
  if (value >= Number.MAX_SAFE_INTEGER) throw new Error("Local statistics revision is exhausted");
  return value + 1;
}
/** Only carry activity observed after base; never re-add an acknowledged cumulative bucket. */
function carryIntervals(base: LocalReadingStatsData, memory: LocalReadingStatsData, onto: LocalReadingStatsData): LocalReadingStatsData {
  // Ticks (even those that run while the clear I/O is pending) still belong to the old epoch.
  if (base.epoch !== onto.epoch || memory.epoch !== onto.epoch) return onto;
  let changed = false;
  const days = { ...onto.days };
  for (const [date, seconds] of Object.entries(memory.days)) {
    const delta = seconds - (base.days[date] ?? 0);
    if (delta > 0) {
      const stored = days[date] ?? 0;
      const total = stored === (base.days[date] ?? 0) ? seconds : stored + delta;
      if (total > Number.MAX_SAFE_INTEGER) throw new Error("Local statistics duration is exhausted");
      days[date] = total; changed = true;
    }
  }
  if (!changed) return onto;
  return { ...onto, revision: Math.min(Number.MAX_SAFE_INTEGER, onto.revision + Math.max(1, memory.revision - base.revision)), days };
}
type GoalRevision = { epoch: number; revision: number; minutes: number };
type GoalExpectation = GoalRevision & { lease: object };
function goalRevision(data: GoalStats): GoalRevision {
  return { epoch: data.epoch, revision: data.goal.revision, minutes: data.goal.currentGoalMinutes };
}
function matchesGoal(data: GoalStats, expected?: GoalRevision): boolean {
  return data.epoch === expected?.epoch && data.goal.revision === expected.revision && data.goal.currentGoalMinutes === expected.minutes;
}
type WriteAttempt = { before: LocalReadingStatsData | null; value: LocalReadingStatsData; kind: "checkpoint" | "initialize" | "goal" | "clear";
  edit?: LocalReadingGoalEdit };

export interface LocalReadingWeekSummary {
  todaySeconds: number;
  weekSeconds: number;
  readingDays: number;
  hasRecords: boolean;
  days: readonly { date: string; seconds: number | null }[];
}
/** Sum seconds before rounding. A reading day requires at least sixty seconds. */
export function summarizeLocalReadingStats(days: Readonly<Record<string, number>>, now = new Date()): LocalReadingWeekSummary {
  const today = localReadingDayKey(now), monday = new Date(now);
  monday.setHours(12, 0, 0, 0);
  monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7);
  const week = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(monday); date.setDate(date.getDate() + index);
    const key = localReadingDayKey(date);
    return { date: key, seconds: key > today ? null : days[key] ?? 0 };
  });
  return { todaySeconds: days[today] ?? 0, weekSeconds: week.reduce((sum, day) => sum + (day.seconds ?? 0), 0),
    readingDays: week.filter(day => (day.seconds ?? 0) >= 60).length,
    hasRecords: Object.values(days).some(seconds => seconds > 0), days: week };
}

/** One instance per plugin/workspace; leaf/modal owners report facts, never elapsed seconds. */
export class LocalReadingStats {
  private readonly clock: LocalReadingClock;
  private status: LocalReadingStatsView["status"] = "loading";
  private enabled = true;
  private data: LocalReadingStatsData | null = null;
  private acknowledged: LocalReadingStatsData | null = null;
  private attempted: WriteAttempt | null = null;
  private unconfirmedOperation = false;
  private aggregateRead: "verified" | "io-error" | "unknown" = "verified";
  private unknownPreference = false;
  private release: LocalReadingStatsRelease | null = null;
  private lease = {};
  private readonly goalEdits = new WeakMap<LocalReadingGoalEdit, GoalExpectation>();
  private readonly goalReceipts = new WeakMap<LocalReadingGoalEdit, GoalRevision>();
  private disposing: Promise<boolean> | null = null;
  private ownershipReason?: string;
  private error?: string;
  private minuteDue = false;
  private get preferenceUnsaved(): boolean { return this.pendingPreference !== null; }
  // A pause takes effect immediately. A resume requires acknowledgement of this exact intent.
  private pendingPreference: { enabled: boolean } | null = null;
  private persistenceConflict = false;
  private readers = new Map<string, LocalReadingStatsReader>();
  private selected: LocalReadingStatsReader | null = null;
  private anchor: { monotonic: number; wall: number; offset: number } | null = null;
  private lastActivity = 0;
  private lastCheckpoint = 0;
  private tail: Promise<void> = Promise.resolve();
  private initializing: Promise<LocalReadingStatsView> | null = null;
  private disposed = false;
  private listeners = new Set<(view: LocalReadingStatsView) => void>();

  constructor(private readonly options: LocalReadingStatsOptions) {
    if (!isStableId(options.workspaceKey)) throw new Error("A verified stable workspace identity is required");
    this.clock = options.clock ?? { monotonicNow: () => performance.now(), wallNow: () => new Date() };
  }
  /** A pending or failed recording-preference write is not permission to exchange files. */
  get recordingEnabledForSync(): boolean {
    return this.status === "ready" && !this.disposed && !this.unknownPreference && !this.preferenceUnsaved && this.enabled;
  }
  /** Publishing may use only a verified snapshot under this instance's device-local writer lease. */
  confirmedForSharing(): LocalReadingStatsData | null {
    if (!this.release || this.disposed || this.persistenceConflict || this.unconfirmedOperation || this.aggregateRead !== "verified"
      || this.unknownPreference || this.status !== "ready" || !this.acknowledged?.goal) return null;
    return structuredClone(this.acknowledged);
  }
  snapshot(confirmedOnly = false): LocalReadingStatsView {
    const status = this.unconfirmedOperation || this.aggregateRead === "unknown" || this.unknownPreference ? "unavailable" : this.status;
    const visible = confirmedOnly ? this.acknowledged : this.data;
    const data = status === "ready" && visible?.goal ? visible : null;
    let goalEdit: LocalReadingGoalEdit | null = null;
    if (data?.goal && this.release && !this.disposed && !this.persistenceConflict) {
      goalEdit = Object.freeze({}) as LocalReadingGoalEdit;
      this.goalEdits.set(goalEdit, { lease: this.lease, ...goalRevision(data) });
    }
    return { status, enabled: this.enabled, recording: status === "ready" && this.canRecord() && this.anchor !== null
      && this.clock.monotonicNow() < this.lastActivity + IDLE_MS,
    unsaved: status === "ready" && (this.preferenceUnsaved || this.data !== null && !equal(this.data, this.acknowledged)),
    ...(this.ownershipReason ? { ownershipReason: this.ownershipReason } : {}), ...(this.error ? { error: this.error } : {}),
    data: data ? structuredClone(data) : null, today: localReadingDayKey(this.clock.wallNow()), goalEdit };
  }
  subscribe(listener: (view: LocalReadingStatsView) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private publish(): void {
    for (const listener of this.listeners) {
      // A broken presentation subscriber must not break reading or the aggregate writer.
      try { listener(this.snapshot()); } catch (error) { console.warn("Local reading statistics subscriber failed", error); }
    }
  }
  initialize(): Promise<LocalReadingStatsView> {
    if (this.initializing) return this.initializing;
    if (this.disposed || this.status === "ready" && this.release && !this.unconfirmedOperation && !this.persistenceConflict
      && this.aggregateRead === "verified" && !this.unknownPreference) {
      return Promise.resolve(this.snapshot());
    }
    this.initializing = this.enqueue(() => this.load()).finally(() => { this.initializing = null; });
    return this.initializing;
  }
  private async load(): Promise<LocalReadingStatsView> {
    if (this.disposed) return this.snapshot();
    if (this.status === "ready" && this.release) {
      // Recovery must reconcile the pending outcome without discarding in-memory intervals or replaying a clear.
      try {
        await this.reconcile(true);
        if (this.unknownPreference) await this.recoverPreference();
        this.error = undefined; this.select();
      } catch (error) { this.error = message(error); }
      this.publish(); return this.snapshot();
    }
    this.status = "loading"; this.error = undefined; this.publish();
    try {
      if (!this.release) {
        try {
          this.release = await this.options.ownership.acquire();
          this.ownershipReason = this.release ? undefined : "Reading statistics are recording in another instance";
        } catch (error) { this.ownershipReason = message(error); }
      }
      if (this.attempted) await this.reconcile(false);
      else {
        this.acknowledged = await this.readStored();
        this.data = structuredClone(this.acknowledged);
        this.aggregateRead = "verified";
      }
      await this.recoverPreference();
      if (this.disposed) return this.snapshot();
      if (!this.data?.goal && !this.release) throw new Error("A statistics writer must initialize the local reading goal");
      if (this.release) {
        await this.reconcile(false);
        if (this.disposed) return this.snapshot();
        const now = this.clock.wallNow(), today = localReadingDayKey(now);
        const deviceScope = this.data?.deviceScope ?? (this.options.newDeviceScope ?? (() => crypto.randomUUID()))();
        if (!isStableId(deviceScope) || !validDay(today)) throw new Error("Invalid local statistics identity or date");
        const base = this.data ?? { schemaVersion: 1, workspaceKey: this.options.workspaceKey, deviceScope, epoch: 0, revision: 0, days: {} };
        const candidate: GoalStats = { ...base, schemaVersion: 2, goal: base.goal ?? initialGoal(today) };
        if (!equal(this.data, candidate)) {
          candidate.revision = this.data ? nextRevision(this.data.revision) : 0;
          if (!await this.persist({ before: this.data, value: candidate, kind: "initialize" })) throw new Error(this.error);
        }
      }
      this.status = "ready"; this.lastCheckpoint = this.clock.monotonicNow(); this.select();
    } catch (error) {
      this.status = "unavailable"; this.error = message(error); this.anchor = null;
      // Hold the same lease while a dispatched initialization still lacks a conclusive readback.
      if (!this.attempted) await this.releaseOwnership();
    }
    this.publish(); return this.snapshot();
  }
  private async releaseOwnership(): Promise<boolean> {
    const release = this.release; this.release = null; this.lease = {};
    try { await release?.(); return true; }
    catch (error) { this.error = message(error); return false; }
  }
  private canRecord(): boolean {
    return !this.disposed && !this.persistenceConflict && this.aggregateRead !== "unknown" && !this.unknownPreference
      && this.status === "ready" && this.enabled && !!this.release && !!this.selected;
  }
  private eligible(reader: LocalReadingStatsReader): boolean {
    return reader.ready && reader.normal && reader.active && reader.visible && !reader.blocked;
  }
  private select(): void {
    const previous = this.selected;
    this.selected = [...this.readers.values()].reverse().find(reader => this.eligible(reader)) ?? null;
    if (previous?.readerId !== this.selected?.readerId || previous?.sessionId !== this.selected?.sessionId || !this.canRecord()) {
      this.anchor = null;
      if (this.canRecord()) this.restartWindow();
    } else if (this.canRecord() && !this.anchor) this.restartWindow();
  }
  private restartWindow(): void {
    const wall = this.clock.wallNow();
    this.lastActivity = this.clock.monotonicNow();
    this.anchor = { monotonic: this.lastActivity, wall: wall.getTime(), offset: wall.getTimezoneOffset() };
  }
  setReader(reader: LocalReadingStatsReader): void {
    if (this.disposed) return;
    const wasRecording = this.canRecord(); this.settle(false);
    // A newly observed active reader supersedes earlier activity facts; closing it must not
    // revive a stale "active" leaf unless the host explicitly reports that leaf active again.
    if (reader.active) for (const [id, previous] of this.readers) {
      if (id !== reader.readerId && previous.active) this.readers.set(id, { ...previous, active: false });
    }
    this.readers.delete(reader.readerId); this.readers.set(reader.readerId, { ...reader }); this.select();
    if (wasRecording && !this.canRecord()) void this.flush();
    this.publish();
  }
  removeReader(readerId: string, sessionId: string): void {
    if (this.readers.get(readerId)?.sessionId !== sessionId) return;
    this.settle(false); this.readers.delete(readerId); this.select(); void this.flush(); this.publish();
  }
  activity(readerId: string, sessionId: string): void {
    if (this.selected?.readerId !== readerId || this.selected.sessionId !== sessionId || !this.canRecord()) return;
    this.settle(false); this.restartWindow(); this.publish();
  }
  /** Host calls every ~5 seconds. Large/uncertain intervals are discarded, never caught up. */
  tick(): void { this.settle(true); this.publish(); }
  private settle(autoFlush: boolean): void {
    if (!this.canRecord() || !this.data) { this.anchor = null; return; }
    const monotonic = this.clock.monotonicNow(), wall = this.clock.wallNow();
    if (!this.anchor) { this.restartWindow(); return; }
    const previous = this.anchor, elapsed = monotonic - previous.monotonic;
    this.anchor = { monotonic, wall: wall.getTime(), offset: wall.getTimezoneOffset() };
    const uncertain = elapsed < 0 || elapsed > MAX_INTERVAL_MS || !Number.isFinite(elapsed)
      || !Number.isFinite(wall.getTime()) || Math.abs(wall.getTime() - previous.wall - elapsed) > 1_000
      || wall.getTimezoneOffset() !== previous.offset;
    // Wall-clock/timezone discontinuities cannot be apportioned safely; existing buckets stay unchanged.
    const accepted = Math.min(elapsed, this.lastActivity + IDLE_MS - previous.monotonic);
    const day = localReadingDayKey(wall);
    const minute = Math.floor((this.data.days[day] ?? 0) / 60);
    if (!uncertain && accepted > 0) this.addInterval(previous.wall, accepted);
    const crossedMinute = Math.floor((this.data.days[day] ?? 0) / 60) > minute;
    // Host activity can settle the crossing just before the scheduled sample.
    this.minuteDue ||= crossedMinute;
    if (autoFlush && (this.minuteDue || monotonic - this.lastCheckpoint >= CHECKPOINT_MS)) {
      this.minuteDue = false;
      this.lastCheckpoint = monotonic; void this.flush();
    }
  }
  private addInterval(start: number, milliseconds: number): void {
    const data = this.data!;
    if (data.revision >= Number.MAX_SAFE_INTEGER) { this.error = "Local statistics revision is exhausted"; this.anchor = null; return; }
    const end = start + milliseconds;
    while (start < end) {
      const date = new Date(start), boundary = new Date(start);
      boundary.setHours(24, 0, 0, 0);
      const stop = Math.min(end, boundary.getTime());
      if (!(stop > start)) break;
      const key = localReadingDayKey(date);
      data.days[key] = (data.days[key] ?? 0) + (stop - start) / 1_000;
      start = stop;
    }
    data.revision++;
  }
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const task = this.tail.then(work);
    this.tail = task.then(() => undefined, () => undefined);
    return task;
  }
  private async readStored(): Promise<LocalReadingStatsData | null> {
    try {
      const raw = await this.options.store.load();
      const parsed = raw === null ? null : validateLocalReadingStats(raw, this.options.workspaceKey);
      if (raw !== null && !parsed) throw new UnknownLocalReadingStatsValue("Stored local statistics changed to an invalid value");
      return parsed;
    } catch (error) {
      if (error instanceof UnknownLocalReadingStatsValue) {
        // Keep trusted in-memory intervals for recovery, but show no values and accept no further time.
        this.aggregateRead = "unknown"; this.anchor = null;
      } else if (this.aggregateRead !== "unknown") this.aggregateRead = "io-error";
      throw error;
    }
  }
  private async readPreference(): Promise<boolean | null> {
    try {
      const value = await this.options.store.loadEnabled();
      if (value !== null && typeof value !== "boolean") throw new Error("Stored local statistics preference is invalid");
      return value;
    } catch (error) {
      this.unknownPreference = true; this.anchor = null;
      throw error;
    }
  }
  private async recoverPreference(): Promise<void> {
    const enabled = (await this.readPreference()) ?? true;
    this.unknownPreference = false;
    // An unreadable store does not revoke a local pause or grant an unconfirmed resume.
    this.enabled = enabled && (this.pendingPreference ? this.enabled && this.pendingPreference.enabled : true);
  }
  private resetEpochAnchor(): void {
    if (!this.anchor) return;
    const wall = this.clock.wallNow();
    // Start after the confirmation boundary without treating a clear as reading activity.
    this.anchor = { monotonic: this.clock.monotonicNow(), wall: wall.getTime(), offset: wall.getTimezoneOffset() };
  }
  private confirm(attempt: WriteAttempt): void {
    const { before, value } = attempt;
    if (before && before.epoch !== value.epoch) this.resetEpochAnchor();
    this.data = before && this.data ? carryIntervals(before, this.data, value) : structuredClone(value);
    // The timer mutates its in-memory data; the acknowledged copy must remain immutable.
    this.acknowledged = structuredClone(value); this.attempted = null; this.unconfirmedOperation = false; this.aggregateRead = "verified";
    if (attempt.edit && value.goal) this.goalReceipts.set(attempt.edit, goalRevision(value));
    this.persistenceConflict = false; this.error = undefined;
  }
  /** Called only inside the writer queue. Resolve uncertainty before considering any further mutation. */
  private async reconcile(allowExternal: boolean): Promise<void> {
    const stored = await this.readStored();
    if (this.attempted && equal(stored, this.attempted.value)) {
      this.confirm(this.attempted); return;
    }
    if (equal(stored, this.acknowledged)) {
      this.attempted = null; this.unconfirmedOperation = false; this.persistenceConflict = false; this.aggregateRead = "verified";
      return;
    }
    const previous = this.acknowledged, now = this.clock.wallNow();
    if (allowExternal && !this.attempted && stored?.goal && previous?.goal && stored.deviceScope === previous.deviceScope
      && (stored.epoch > previous.epoch || stored.epoch === previous.epoch && stored.revision > previous.revision
        && stored.goal.revision >= previous.goal.revision && preservesGoalHistory(previous.goal, stored.goal, localReadingDayKey(now))
        && preservesDays(previous.days, stored.days))) {
      // Same-epoch changes can combine acknowledged external seconds with only locally unacknowledged intervals.
      // A new epoch fences those local intervals: none may cross a clear.
      this.data = stored.epoch === previous.epoch && this.data ? carryIntervals(previous, this.data, stored) : stored;
      this.acknowledged = structuredClone(stored); this.persistenceConflict = false; this.aggregateRead = "verified"; this.error = undefined;
      if (stored.epoch !== previous.epoch) this.resetEpochAnchor();
      return;
    }
    this.persistenceConflict = true; this.anchor = null;
    throw new Error("Local statistics changed outside their owner; recording was paused to avoid overwriting them");
  }
  private async persist(attempt: WriteAttempt): Promise<boolean> {
    this.attempted = attempt = { ...attempt, before: structuredClone(attempt.before), value: structuredClone(attempt.value) };
    try {
      await this.options.store.save(structuredClone(attempt.value));
      if (!equal(await this.readStored(), attempt.value)) throw new Error("Local statistics readback did not match the saved snapshot");
      this.confirm(attempt); return true;
    } catch (error) {
      // A port can throw after commit. Only exact readback proves success. A proved old value
      // leaves live data in place; a later operation resolves uncertainty, never replays the write.
      try {
        const stored = await this.readStored();
        if (equal(stored, attempt.value)) { this.confirm(attempt); return true; }
        if (equal(stored, this.acknowledged)) { this.attempted = null; this.aggregateRead = "verified"; }
      } catch { /* Keep the candidate for future read-only reconciliation. */ }
      this.unconfirmedOperation = this.attempted !== null && attempt.kind !== "checkpoint";
      this.error = message(error); return false;
    }
  }
  /** The writer queue serializes storage checks, including clean exit and pagehide. */
  private async checkpoint(epoch: number, allowExternal: boolean): Promise<boolean> {
    if (!this.release || this.data?.epoch !== epoch || !this.data.goal || this.unknownPreference) return false;
    try {
      await this.reconcile(allowExternal);
      const data = this.data;
      if (!data?.goal || data.epoch !== epoch) return false;
      if (!equal(data, this.acknowledged)) return await this.persist({ before: data, value: data, kind: "checkpoint" });
      if (!this.preferenceUnsaved) this.error = undefined;
      return true;
    } catch (error) { this.error = message(error); return false; }
  }
  flush(): Promise<boolean> {
    this.settle(false);
    if (!this.data?.goal || !this.release || this.status !== "ready") return Promise.resolve(false);
    const epoch = this.data.epoch;
    return this.enqueue(async () => {
      try { return await this.checkpoint(epoch, false) && !this.preferenceUnsaved; }
      finally { this.publish(); }
    });
  }
  saveGoal(minutes: number, edit: LocalReadingGoalEdit): Promise<LocalReadingGoalSaveResult> {
    const expected = this.goalEdits.get(edit);
    const ownsEdit = () => !!this.release && !this.disposed && expected?.lease === this.lease;
    const result = (status: LocalReadingGoalSaveResult["status"]): LocalReadingGoalSaveResult => ({ status, view: this.snapshot() });
    if (!ownsEdit()) return Promise.resolve(result("stale-owner"));
    if (!isGoalMinutes(minutes)) return Promise.resolve(result("failed"));
    return this.enqueue(async () => {
      let status: LocalReadingGoalSaveResult["status"] = "failed";
      try {
        if (!ownsEdit()) return result("stale-owner");
        if (this.unknownPreference) await this.recoverPreference();
        await this.reconcile(true);
        if (!ownsEdit()) return result("stale-owner");
        const data = this.data;
        if (!data?.goal) return result("failed");
        const receipt = this.goalReceipts.get(edit);
        if (receipt?.minutes === minutes && matchesGoal(data, receipt)) status = "saved";
        else if (!matchesGoal(data, expected)) status = "conflict";
        else if (minutes === data.goal.currentGoalMinutes) status = "saved";
        else {
          this.settle(false);
          const now = this.clock.wallNow(), today = localReadingDayKey(now);
          if (!validDay(today) || today < data.goal.changes.at(-1)!.date) throw new Error("Local date precedes the current reading goal");
          const goal = { currentGoalMinutes: minutes, revision: nextRevision(data.goal.revision),
            changes: [...data.goal.changes.filter(change => change.date !== today), { date: today, minutes }] };
          const value: GoalStats = { ...data, schemaVersion: 2, goal, revision: nextRevision(data.revision) };
          if (await this.persist({ before: data, value, kind: "goal", edit })) status = "saved";
        }
        if (status !== "failed") this.error = undefined;
      } catch (error) { this.error = message(error); }
      finally { this.publish(); }
      return result(status);
    });
  }
  private canChangeSettings(): boolean {
    return !!this.release && !this.disposed && this.status === "ready" && !this.unconfirmedOperation
      && this.aggregateRead !== "unknown" && !this.unknownPreference;
  }
  private async savePreference(intent: { enabled: boolean }, retry: boolean): Promise<boolean> {
    const stillRequested = () => this.pendingPreference === intent;
    if (!this.release || this.persistenceConflict || this.unconfirmedOperation || this.aggregateRead !== "verified") return false;
    try {
      const stored = await this.readPreference();
      // An explicit retry may confirm a prior write but cannot outrun a newer pause.
      if (retry && !stillRequested()) return false;
      if (!retry || stored !== intent.enabled) {
        await this.options.store.saveEnabled(intent.enabled);
        if (await this.readPreference() !== intent.enabled) throw new Error("Local statistics preference was not saved");
      }
      if (stillRequested()) {
        this.enabled = intent.enabled;
        this.pendingPreference = null;
        if (equal(this.data, this.acknowledged)) this.error = undefined;
        this.select();
      }
      return !retry || !this.pendingPreference;
    } catch (error) { this.error = message(error); return false; }
  }
  setEnabled(enabled: boolean): Promise<boolean> {
    if (!this.canChangeSettings() || typeof enabled !== "boolean" || !this.data?.goal) return Promise.resolve(false);
    this.settle(false);
    const epoch = this.data.epoch, intent = { enabled };
    this.pendingPreference = intent;
    if (!enabled) { this.enabled = false; this.anchor = null; }
    // Reserve our queue slot before notifying subscribers, which may submit another change.
    const queued = this.enqueue(async () => {
      try {
        const saved = await this.checkpoint(epoch, true);
        const confirmed = await this.savePreference(intent, false);
        return saved && confirmed;
      } finally { this.publish(); }
    });
    this.publish();
    return queued;
  }
  async retry(): Promise<boolean> {
    if (this.disposed) return false;
    const intent = this.pendingPreference;
    if (this.status !== "ready" || !this.release || this.unconfirmedOperation || this.unknownPreference || this.aggregateRead === "unknown") {
      const loaded = await this.initialize();
      if (loaded.status !== "ready" || loaded.error || loaded.ownershipReason || this.disposed) return false;
    }
    this.settle(false);
    if (!this.data?.goal) return false;
    const epoch = this.data.epoch;
    return this.enqueue(async () => {
      try {
        const saved = await this.checkpoint(epoch, true);
        if (intent && this.pendingPreference === intent) return await this.savePreference(intent, true) && saved;
        if (saved) this.select();
        return saved && !this.preferenceUnsaved;
      } finally { this.publish(); }
    });
  }
  clear(): Promise<boolean> {
    if (!this.canChangeSettings() || !this.data?.goal) return Promise.resolve(false);
    const epoch = this.data.epoch;
    return this.enqueue(async () => {
      if (!this.canChangeSettings() || this.data?.epoch !== epoch) return false;
      try {
        await this.reconcile(true);
        const data = this.data;
        if (this.disposed || !data?.goal || data.epoch !== epoch) return false;
        this.settle(false);
        const today = localReadingDayKey(this.clock.wallNow());
        if (!validDay(today)) throw new Error("Invalid local statistics date");
        // Do not publish an empty epoch until readback proves the clear committed. A later queued
        // checkpoint or edit rechecks its epoch rather than restoring the cleared history.
        const value: GoalStats = { ...data, schemaVersion: 2, epoch: nextRevision(data.epoch), revision: 0, days: {},
          goal: initialGoal(today, data.goal.currentGoalMinutes) };
        return await this.persist({ before: data, value, kind: "clear" });
      } catch (error) { this.error = message(error); return false; }
      finally { this.publish(); }
    });
  }
  dispose(): Promise<boolean> {
    if (!this.disposing) this.disposing = this.shutdown();
    return this.disposing;
  }
  private async shutdown(): Promise<boolean> {
    this.settle(false); this.disposed = true; this.anchor = null; this.readers.clear(); this.selected = null;
    // Drain already dispatched operations before taking the final epoch, including an initialization
    // that was still waiting for a lease. The next workspace cannot start before this lease retires.
    await this.initializing; await this.tail;
    const saved = await this.flush();
    const released = await this.releaseOwnership(); this.listeners.clear();
    return saved && released;
  }
}

export function createLocalReadingStats(options: LocalReadingStatsOptions): LocalReadingStats {
  return new LocalReadingStats(options);
}
