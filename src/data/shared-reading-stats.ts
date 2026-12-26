import { isStableId } from "./contracts";
import { localReadingDayKey, validateLocalReadingStats, type LocalReadingGoalState, type LocalReadingStatsData,
  type LocalReadingStatsOwnership, type LocalReadingStatsRelease } from "./local-reading-stats";
import { isGoalMinutes, type GoalChange } from "./reading-goals";

export interface SharedReadingStatsControl {
  schemaVersion: 1;
  groupId: string;
  /** Installation writer identity, not the recorder's source identity. */
  ownerDeviceId: string;
  revision: number;
  createdOn: string;
  goal: LocalReadingGoalState;
}
/** One canonical file per publishing lane, with an independent epoch and absolute cumulative seconds. */
export interface SharedReadingStatsContribution {
  schemaVersion: 1;
  groupId: string;
  /** Canonical file ID, not a credential or necessarily a local source ID. */
  deviceId: string;
  sourceId: string;
  writerId: string;
  epoch: number;
  revision: number;
  days: Record<string, number>;
  withdrawn: boolean;
}
export interface SharedReadingStatsEpochFence { deviceId: string; sourceId: string; epoch: number }
/** The store is already scoped to one verified workspace. This name is reserved for automatic binding. */
export const AUTOMATIC_READING_STATS_GROUP_ID = "auto-v1";
export interface SharedReadingStatsStore {
  automatic?: {
    /** Candidate group directories, including ones whose files are not fully present yet. */
    listGroupIds(): Promise<readonly string[]>;
    listProposals(): Promise<readonly { writerId: string; value: unknown }[]>;
    /** Create only, never replace an existing proposal. It uses the revision-zero control schema. */
    writeProposal(value: SharedReadingStatsControl): Promise<void>;
  };
  /** Verified immutable high-water records; these carry identity but no reading durations. */
  listEpochFences?(groupId: string): Promise<readonly SharedReadingStatsEpochFence[]>;
  /** null means confirmed local absence, not an I/O failure or invalid value.
   *  Automatic controls are per owner and fall back to that owner's immutable proposal. */
  readControl(groupId: string, ownerDeviceId?: string): Promise<unknown>;
  /** Compare against the locally observed predecessor. This is not a cross-device CAS. */
  writeControl(value: SharedReadingStatsControl, before: SharedReadingStatsControl | null): Promise<void>;
  readContribution(groupId: string, deviceId: string): Promise<unknown>;
  writeContribution(value: SharedReadingStatsContribution, before: SharedReadingStatsContribution | null): Promise<void>;
  /** File names supply canonical source IDs independently of untrusted payloads. */
  listContributions(groupId: string): Promise<readonly { deviceId: string; value: unknown }[]>;
}
type Lane = SharedReadingStatsContribution;
type Control = SharedReadingStatsControl;
type Change<T> = { before: T | null; next: T };
type LaneChange = Change<Lane> & { kind: "join" | "checkpoint" | "clear" | "withdraw"; superseded?: Lane[] };
type Source = Pick<LocalReadingStatsData, "epoch" | "revision" | "days">;
interface Binding {
  deviceId: string;
  sourceId: string;
  writerId: string;
  membership: "active" | "paused" | "withdrawn";
  /** Earliest date allowed for new (rather than explicitly imported) time. */
  from: string;
  source: Source | null;
  pending: LaneChange | null;
}
/** One atomic device-local value; never sync, export, or restore the writer identity. */
export interface SharedReadingStatsLocalState {
  schemaVersion: 1;
  workspaceKey: string;
  binding: Binding;
  control: Control | null;
  pendingControl: Change<Control> | null;
  inbox: Lane[];
  fences: SharedReadingStatsEpochFence[];
}
export interface SharedReadingStatsLocalStore {
  load(): Promise<unknown>;
  save(value: SharedReadingStatsLocalState): Promise<void>;
}
export interface SharedReadingStatsOptions {
  workspaceKey: string;
  store: SharedReadingStatsStore;
  localStore: SharedReadingStatsLocalStore;
  /** A real exclusive lease on this workspace's device-local state, not a storage flag. */
  ownership: LocalReadingStatsOwnership;
  /** A durable snapshot under the local recorder's writer lease, not a UI or shared aggregate. */
  readLocal(): LocalReadingStatsData | null | Promise<LocalReadingStatsData | null>;
  now?: () => Date;
  newId?: () => string;
}
declare const editBrand: unique symbol;
export type SharedReadingGoalEdit = { readonly [editBrand]: true };
export interface SharedReadingStatsView {
  status: "loading" | "local" | "active" | "paused" | "unavailable";
  today: string;
  control: Control | null;
  data: { days: Record<string, number>; goal: LocalReadingGoalState } | null;
  participantCount: number;
  writable: boolean;
  isOwner: boolean;
  cached: boolean;
  unsaved: boolean;
  goalEdit: SharedReadingGoalEdit | null;
  error?: string;
}
export interface SharedReadingGoalSaveResult {
  status: "saved" | "conflict" | "stale-owner" | "failed";
  view: SharedReadingStatsView;
}
export interface SharedReadingStatsCreateOptions { includeHistory?: boolean }
export interface SharedReadingStatsJoinOptions extends SharedReadingStatsCreateOptions { groupId: string }

const clone = <T>(value: T): T => structuredClone(value);

const equal = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

const uint = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const compareId = (a: { deviceId: string }, b: { deviceId: string }): number =>
  a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0;

const object = (value: unknown): Record<string, unknown> | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  return value as Record<string, unknown>;
};

const fields = (
  value: unknown,
  ...keys: string[]
): Record<string, unknown> | null => {
  const record = object(value);
  if (!record) return null;
  const actualKeys = Object.keys(record);
  if (
    actualKeys.length !== keys.length ||
    !keys.every((key) => Object.hasOwn(record, key))
  ) {
    return null;
  }
  return record;
};

const day = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const bump = (value: number): number => {
  const next = value + 1;
  if (!Number.isSafeInteger(next)) {
    throw new Error('Shared statistics revision is exhausted');
  }
  return next;
};

const parseDays = (value: unknown): Record<string, number> | null => {
  const source = object(value);
  if (!source) return null;
  const result: Record<string, number> = {};
  for (const key of Object.keys(source).sort()) {
    const seconds = source[key];
    if (
      !day(key) ||
      typeof seconds !== 'number' ||
      !Number.isFinite(seconds) ||
      seconds < 0 ||
      seconds > Number.MAX_SAFE_INTEGER
    ) {
      return null;
    }
    result[key] = seconds;
  }
  return result;
};

export const validateSharedReadingStatsControl = (raw: unknown): Control | null => {
  const record = fields(
    raw,
    'schemaVersion',
    'groupId',
    'ownerDeviceId',
    'revision',
    'createdOn',
    'goal',
  );
  if (!record) return null;

  const groupId = record.groupId;
  const ownerDeviceId = record.ownerDeviceId;
  const revision = record.revision;
  const createdOn = record.createdOn;
  if (
    record.schemaVersion !== 1 ||
    !isStableId(groupId) ||
    !isStableId(ownerDeviceId) ||
    !uint(revision) ||
    !day(createdOn)
  ) {
    return null;
  }

  const goal = fields(record.goal, 'currentGoalMinutes', 'revision', 'changes');
  if (!goal) return null;
  const currentGoalMinutes = goal.currentGoalMinutes;
  const rawChanges = goal.changes;
  if (
    goal.revision !== revision ||
    !isGoalMinutes(currentGoalMinutes) ||
    !Array.isArray(rawChanges) ||
    rawChanges.length === 0
  ) {
    return null;
  }

  const changes: GoalChange[] = [];
  let previousDate: string | null = null;
  for (const rawChange of rawChanges) {
    const change = fields(rawChange, 'date', 'minutes');
    if (!change || !day(change.date) || !isGoalMinutes(change.minutes)) return null;
    if (
      change.date < createdOn ||
      (previousDate !== null && change.date <= previousDate)
    ) {
      return null;
    }
    changes.push({ date: change.date, minutes: change.minutes });
    previousDate = change.date;
  }

  if (
    changes[changes.length - 1].minutes !== currentGoalMinutes ||
    (revision === 0 &&
      (changes.length !== 1 || changes[0].date !== createdOn))
  ) {
    return null;
  }

  return {
    schemaVersion: 1,
    groupId,
    ownerDeviceId,
    revision,
    createdOn,
    goal: { currentGoalMinutes, revision, changes },
  };
};

export const validateSharedReadingStatsContribution = (raw: unknown): Lane | null => {
  const record = fields(
    raw,
    'schemaVersion',
    'groupId',
    'deviceId',
    'sourceId',
    'writerId',
    'epoch',
    'revision',
    'days',
    'withdrawn',
  );
  if (!record) return null;

  const groupId = record.groupId;
  const deviceId = record.deviceId;
  const sourceId = record.sourceId;
  const writerId = record.writerId;
  const epoch = record.epoch;
  const revision = record.revision;
  const withdrawn = record.withdrawn;
  if (
    record.schemaVersion !== 1 ||
    !isStableId(groupId) ||
    !isStableId(deviceId) ||
    !isStableId(sourceId) ||
    !isStableId(writerId) ||
    !uint(epoch) ||
    !uint(revision) ||
    typeof withdrawn !== 'boolean'
  ) {
    return null;
  }
  const days = parseDays(record.days);
  if (!days || (withdrawn && Object.keys(days).length !== 0)) return null;

  return {
    schemaVersion: 1,
    groupId,
    deviceId,
    sourceId,
    writerId,
    epoch,
    revision,
    days,
    withdrawn,
  };
};

const parseSource = (raw: unknown): Source | null => {
  const record = fields(raw, 'epoch', 'revision', 'days');
  if (!record) return null;
  const epoch = record.epoch;
  const revision = record.revision;
  if (!uint(epoch) || !uint(revision)) return null;
  const days = parseDays(record.days);
  return days ? { epoch, revision, days } : null;
};

const parseChange = <T>(
  raw: unknown,
  parser: (value: unknown) => T | null,
): Change<T> | null => {
  const record = fields(raw, 'before', 'next');
  if (!record) return null;

  const next = parser(record.next);
  const before = parser(record.before);
  return next && (before || record.before === null) ? { before, next } : null;
};

const parseLaneChange = (raw: unknown): LaneChange | null => {
  const record = fields(raw, 'before', 'next', 'kind') ?? fields(raw, 'before', 'next', 'kind', 'superseded');
  if (!record) return null;

  const kind = record.kind;
  if (
    kind !== 'join' &&
    kind !== 'checkpoint' &&
    kind !== 'clear' &&
    kind !== 'withdraw'
  ) {
    return null;
  }
  const change = parseChange<Lane>(
    { before: record.before, next: record.next },
    validateSharedReadingStatsContribution,
  );
  if (!change) return null;
  if (
    change.next.withdrawn !== (kind === 'withdraw') ||
    (kind === 'clear' && Object.keys(change.next.days).length !== 0)
  ) {
    return null;
  }

  if (!Object.hasOwn(record, 'superseded')) {
    return { before: change.before, next: change.next, kind };
  }
  if (!Array.isArray(record.superseded)) return null;
  const superseded: Lane[] = [];
  for (const rawLane of record.superseded) {
    const lane = validateSharedReadingStatsContribution(rawLane);
    if (
      !lane ||
      lane.epoch >= change.next.epoch ||
      !validLaterLane(lane, change.next) ||
      superseded.some((previous) => compareLane(previous, lane) === 0)
    ) {
      return null;
    }
    superseded.push(lane);
  }
  return {
    before: change.before,
    next: change.next,
    kind,
    superseded,
  };
};

const sameControl = (a: Control, b: Control): boolean =>
  a.groupId === b.groupId &&
  a.ownerDeviceId === b.ownerDeviceId &&
  a.createdOn === b.createdOn;

const compareFounder = (a: Control, b: Control): number =>
  a.createdOn < b.createdOn
    ? -1
    : a.createdOn > b.createdOn
      ? 1
      : a.ownerDeviceId < b.ownerDeviceId ? -1 : a.ownerDeviceId > b.ownerDeviceId ? 1 : 0;

const compareLane = (a: Lane, b: Lane): number =>
  a.epoch - b.epoch || a.revision - b.revision;

const validLaterLane = (previous: Lane, next: Lane): boolean => {
  if (
    previous.groupId !== next.groupId ||
    previous.deviceId !== next.deviceId ||
    previous.sourceId !== next.sourceId ||
    previous.writerId !== next.writerId
  ) {
    return false;
  }
  if (next.epoch > previous.epoch) return true;
  if (
    next.epoch !== previous.epoch ||
    next.revision <= previous.revision ||
    previous.withdrawn ||
    next.withdrawn
  ) {
    return false;
  }
  return Object.entries(previous.days).every(
    ([date, seconds]) => Object.hasOwn(next.days, date) && next.days[date] >= seconds,
  );
};

const parseFence = (raw: unknown): SharedReadingStatsEpochFence | null => {
  const record = fields(raw, 'deviceId', 'sourceId', 'epoch');
  if (!record) return null;
  const deviceId = record.deviceId;
  const sourceId = record.sourceId;
  const epoch = record.epoch;
  if (!isStableId(deviceId) || !isStableId(sourceId) || !uint(epoch) || epoch === 0) {
    return null;
  }
  return { deviceId, sourceId, epoch };
};

function parseState(
  raw: unknown,
  workspaceKey: string,
): SharedReadingStatsLocalState | null {
  const root = fields(
    raw,
    "schemaVersion",
    "workspaceKey",
    "control",
    "pendingControl",
    "binding",
    "inbox",
    "fences",
  );
  if (
    root === null ||
    root.schemaVersion !== 1 ||
    root.workspaceKey !== workspaceKey ||
    !Array.isArray(root.inbox) ||
    !Array.isArray(root.fences)
  ) {
    return null;
  }

  const control = validateSharedReadingStatsControl(root.control);
  const pendingControl = parseChange(root.pendingControl, validateSharedReadingStatsControl);
  const group = control ?? pendingControl?.next;
  if (!group || (root.control !== null && !control) || (root.pendingControl !== null && !pendingControl)) return null;
  if (pendingControl) {
    if (!equal(control, pendingControl.before)) return null;
    if (control) {
      if (!sameControl(control, pendingControl.next) || pendingControl.next.revision !== control.revision + 1) return null;
    } else if (pendingControl.next.revision !== 0) return null;
  }

  const bindingFields = fields(root.binding, 'deviceId', 'sourceId', 'writerId', 'membership', 'from', 'source', 'pending');
  if (!bindingFields || !isStableId(bindingFields.deviceId) || !isStableId(bindingFields.sourceId)
    || !isStableId(bindingFields.writerId) || !day(bindingFields.from)
    || bindingFields.membership !== 'active' && bindingFields.membership !== 'paused' && bindingFields.membership !== 'withdrawn') return null;
  const source = parseSource(bindingFields.source);
  const pending = parseLaneChange(bindingFields.pending);
  if ((!source && bindingFields.source !== null) || (!pending && bindingFields.pending !== null)) return null;

  const binding: Binding = {
    deviceId: bindingFields.deviceId,
    sourceId: bindingFields.sourceId,
    writerId: bindingFields.writerId,
    membership: bindingFields.membership,
    from: bindingFields.from,
    source,
    pending,
  };
  if (pending) {
    const next = pending.next;
    if (next.groupId !== group.groupId || next.deviceId !== binding.deviceId || next.sourceId !== binding.sourceId
      || next.writerId !== binding.writerId || binding.membership === 'withdrawn'
      || pending.before && !validLaterLane(pending.before, next)) return null;
  }
  if (pendingControl && group.ownerDeviceId !== binding.writerId) return null;

  const inbox = [];
  const inboxDeviceIds = new Set<string>();
  for (const rawContribution of root.inbox) {
    const contribution =
      validateSharedReadingStatsContribution(rawContribution);
    if (
      contribution === null ||
      contribution.groupId !== group.groupId ||
      inboxDeviceIds.has(contribution.deviceId)
    ) {
      return null;
    }
    inboxDeviceIds.add(contribution.deviceId);
    inbox.push(contribution);
  }

  const fences = [];
  const fenceDeviceIds = new Set<string>();
  for (const rawFence of root.fences) {
    const fence = parseFence(rawFence);
    if (fence === null || fenceDeviceIds.has(fence.deviceId)) return null;
    fenceDeviceIds.add(fence.deviceId);

    if (binding.deviceId === fence.deviceId && binding.sourceId !== fence.sourceId) {
      return null;
    }
    for (const contribution of inbox) {
      if (
        contribution.deviceId === fence.deviceId &&
        contribution.sourceId !== fence.sourceId
      ) {
        return null;
      }
    }
    fences.push(fence);
  }

  return {
    schemaVersion: 1,
    workspaceKey,
    control,
    pendingControl,
    binding,
    inbox: inbox.sort(compareId),
    fences: fences.sort(compareId),
  };
}

function preservesGoalHistory(
  previous: LocalReadingGoalState,
  next: LocalReadingGoalState,
  editableDate?: string,
): boolean {
  if (next.revision < previous.revision) return false;

  const previousLatestDate = previous.changes.at(-1)!.date;
  const previousDates = new Set(previous.changes.map((change) => change.date));
  const mayEditLatest =
    next.revision > previous.revision &&
    next.changes.at(-1)!.date === previousLatestDate &&
    (editableDate === undefined || editableDate === previousLatestDate);

  for (const change of next.changes) {
    if (!previousDates.has(change.date) && change.date <= previousLatestDate) return false;
  }
  const minutesByDay = new Map(next.changes.map(change => [change.date, change.minutes]));
  for (const change of previous.changes) {
    if (!minutesByDay.has(change.date) || (minutesByDay.get(change.date) !== change.minutes
      && !(mayEditLatest && change.date === previousLatestDate))) return false;
  }
  return true;
}

function daysInRange(
  days: Record<string, number>,
  from: string,
  through?: string,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(days)
      .filter(
        ([date]) =>
          date >= from && (!through || date <= through),
      )
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

function describe(cause: unknown): string {
  return cause instanceof Error
    ? cause.message
    : "Shared reading statistics are unavailable";
}

function sourceOf(value: LocalReadingStatsData): Source {
  return {
    epoch: value.epoch,
    revision: value.revision,
    days: value.days,
  };
}

function laneFence(
  state: SharedReadingStatsLocalState,
  deviceId: string,
): SharedReadingStatsEpochFence | undefined {
  return state.fences.find((fence) => fence.deviceId === deviceId);
}

function ownLane(state: SharedReadingStatsLocalState): Lane | null {
  return state.inbox.find((lane) => lane.deviceId === state.binding.deviceId) ?? null;
}

function withLane(
  state: SharedReadingStatsLocalState,
  lane: Lane,
): SharedReadingStatsLocalState {
  return {
    ...state,
    inbox: [
      ...state.inbox.filter((existing) => existing.deviceId !== lane.deviceId),
      lane,
    ].sort(compareId),
  };
}

/** One local lease and FIFO. Staged device receipts survive restart; transport files are never deleted. */
export class SharedReadingStats {
  private state: SharedReadingStatsLocalState | null = null;
  private localAttempt: SharedReadingStatsLocalState | null = null;
  private release: LocalReadingStatsRelease | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private closing: Promise<boolean> | null = null;
  private closed = false;
  private initialized = false;
  private loadedUnderLease = false;
  private remoteVerified = false;
  private observedFences: { groupId: string; records: SharedReadingStatsEpochFence[] } | null = null;
  private foreignLocalState = false;
  private error?: string;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly listeners = new Set<(view: SharedReadingStatsView) => void>();
  private editScope: object = {};
  private readonly edits = new WeakMap<SharedReadingGoalEdit, { scope: object; control: Control }>();
  private readonly receipts = new WeakMap<SharedReadingGoalEdit, Control>();

  constructor(private readonly options: SharedReadingStatsOptions) {
    if (!isStableId(options.workspaceKey)) {
      throw new Error('A verified stable workspace identity is required');
    }
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => crypto.randomUUID());
  }

  private today(): string {
    const date = localReadingDayKey(this.now());
    if (!day(date)) throw new Error('Invalid local date for shared reading statistics');
    return date;
  }

  private id(): string {
    const id = this.newId();
    if (!isStableId(id)) throw new Error('Invalid shared statistics identity');
    return id;
  }

  private requireWriter(): void {
    if (!this.release || this.closed) {
      throw new Error('There is no live device-local shared statistics writer');
    }
  }

  snapshot(): SharedReadingStatsView {
    const state = this.foreignLocalState ? null : this.state;
    const binding = state?.binding ?? null;
    const membership = binding?.membership;
    const control = state?.control ?? null;
    const pendingControl = state?.pendingControl ?? null;
    const today = localReadingDayKey(this.now());
    const isOwner = !!control && membership !== 'withdrawn' && control.ownerDeviceId === binding?.writerId;
    const writable = !!this.release && !this.closed && !this.foreignLocalState;

    let status: SharedReadingStatsView['status'];
    if (!this.initialized) status = 'loading';
    else if (this.foreignLocalState || (pendingControl && !control)) status = 'unavailable';
    else if (membership === 'paused') status = 'paused';
    else if (membership === 'active') status = 'active';
    else status = 'local';

    let goalEdit: SharedReadingGoalEdit | null = null;
    if (writable && this.remoteVerified && isOwner && status === 'active' && control && !pendingControl) {
      goalEdit = Object.freeze({}) as SharedReadingGoalEdit;
      this.edits.set(goalEdit, { scope: this.editScope, control });
    }

    let data: SharedReadingStatsView['data'] = null;
    let participantCount = 0;
    if (control && state && status !== 'local') {
      const floors = new Map(state.fences.map(fence => [fence.deviceId, fence.epoch]));
      const observed = this.observedFences?.groupId === control.groupId ? this.observedFences.records : [];
      for (const fence of observed) {
        floors.set(fence.deviceId, Math.max(floors.get(fence.deviceId) ?? 0, fence.epoch));
      }

      const days: Record<string, number> = {};
      for (const record of state.inbox) {
        if (record.withdrawn || record.epoch < (floors.get(record.deviceId) ?? 0)) continue;
        participantCount++;
        for (const [date, seconds] of Object.entries(record.days)) {
          if (date > today || !(seconds > 0)) continue;
          days[date] = Math.min(Number.MAX_SAFE_INTEGER, (days[date] ?? 0) + seconds);
        }
      }
      data = { days: daysInRange(days, '', today), goal: clone(control.goal) };
    }

    return {
      status,
      today,
      control: clone(control),
      data,
      participantCount,
      isOwner,
      writable,
      goalEdit,
      cached: data !== null && (membership === 'paused' || !this.remoteVerified || !!this.error),
      unsaved: !!(pendingControl || binding?.pending || this.localAttempt),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  subscribe(listener: (view: SharedReadingStatsView) => void): () => void {
    if (this.closed) return () => undefined;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    if (this.closed) return;
    for (const listener of this.listeners) {
      try {
        listener(this.snapshot());
      } catch (error) {
        console.warn('Shared statistics subscriber failed', error);
      }
    }
  }

  private run(task: () => Promise<void>): Promise<boolean> {
    const settled = this.tail.then(async () => {
      if (this.closed) return false;
      this.error = undefined;
      try {
        await this.open();
        await task();
        return !this.closed;
      } catch (error) {
        this.error = describe(error);
        return false;
      } finally {
        this.initialized = true;
        this.notify();
      }
    });
    this.tail = settled;
    return settled;
  }

  private async loadState(): Promise<SharedReadingStatsLocalState | null> {
    const raw = await this.options.localStore.load();
    if (raw === null) return null;
    const state = parseState(raw, this.options.workspaceKey);
    if (!state) throw new Error('Shared statistics device credentials or receipts are invalid');
    return state;
  }

  private async open(): Promise<void> {
    if (!this.release) this.release = await this.options.ownership.acquire();
    if (this.closed) throw new Error('This shared statistics instance is retired');

    let loaded: SharedReadingStatsLocalState | null;
    try {
      loaded = await this.loadState();
    } catch (error) {
      this.foreignLocalState = true;
      throw error;
    }

    if (
      this.loadedUnderLease &&
      !equal(loaded, this.state) &&
      (!this.localAttempt || !equal(loaded, this.localAttempt))
    ) {
      this.foreignLocalState = true;
      throw new Error('Shared statistics device credentials or receipts changed outside this owner');
    }

    this.loadedUnderLease = !!this.release;
    if (
      this.state?.binding.membership !== loaded?.binding.membership ||
      this.state?.binding.writerId !== loaded?.binding.writerId
    ) {
      this.editScope = {};
    }
    this.state = loaded;
    this.foreignLocalState = false;
    this.localAttempt = null;
  }

  private async save(candidate: SharedReadingStatsLocalState): Promise<void> {
    this.requireWriter();
    const next = parseState(candidate, this.options.workspaceKey);
    if (!next) throw new Error('Invalid device-local shared statistics candidate');

    this.localAttempt = next;
    let failure: unknown;
    try {
      await this.options.localStore.save(clone(next));
    } catch (error) {
      failure = error;
    }
    const readback = await this.loadState();
    if (!equal(readback, next)) {
      throw new Error('Shared statistics device-state readback did not match', { cause: failure });
    }

    if (
      this.state?.binding.membership !== next.binding.membership ||
      this.state?.binding.writerId !== next.binding.writerId
    ) {
      this.editScope = {};
    }
    this.state = next;
    this.localAttempt = null;
  }

  private async local(): Promise<LocalReadingStatsData> {
    const data = validateLocalReadingStats(await this.options.readLocal(), this.options.workspaceKey);
    if (!data) throw new Error('The durable local reading statistics source is unavailable');
    return data;
  }

  private async controlAt(groupId: string, ownerDeviceId?: string): Promise<Control | null> {
    const value = ownerDeviceId === undefined
      ? await this.options.store.readControl(groupId)
      : await this.options.store.readControl(groupId, ownerDeviceId);
    if (value === null) return null;

    const control = validateSharedReadingStatsControl(value);
    if (!control || control.groupId !== groupId ||
      ownerDeviceId !== undefined && control.ownerDeviceId !== ownerDeviceId) {
      throw new Error('Shared statistics control failed identity or schema verification');
    }
    return control;
  }

  private automaticStore(): NonNullable<SharedReadingStatsStore['automatic']> {
    const automatic = this.options.store.automatic;
    if (!automatic) throw new Error('Automatic shared statistics binding is unavailable');
    return automatic;
  }

  private async autoProposals(): Promise<Control[]> {
    const entries = await this.automaticStore().listProposals();
    const proposals: Control[] = [];
    const writers = new Set<string>();

    for (const { writerId, value } of entries) {
      const control = validateSharedReadingStatsControl(value);
      if (
        !control ||
        control.groupId !== AUTOMATIC_READING_STATS_GROUP_ID ||
        control.ownerDeviceId !== writerId ||
        control.revision !== 0 ||
        writers.has(writerId)
      ) {
        throw new Error('An automatic statistics proposal could not be verified');
      }
      writers.add(writerId);
      proposals.push(control);
    }

    return proposals.sort(compareFounder);
  }

  private autoFounder(proposals: readonly Control[], known: Control | null): Control {
    const founder = proposals[0];
    const prior = known === null
      ? undefined
      : proposals.find(proposal => proposal.ownerDeviceId === known.ownerDeviceId);

    if (
      !founder ||
      (known !== null && compareFounder(founder, known) > 0) ||
      (known !== null && prior !== undefined && (
        !sameControl(known, prior) ||
        (known.revision === 0 && !equal(known, prior))
      ))
    ) {
      throw new Error('The verified automatic statistics founder is absent or in conflict');
    }
    return founder;
  }

  private async autoControl(founder: Control): Promise<Control> {
    const control = await this.controlAt(founder.groupId, founder.ownerDeviceId);
    if (!control || !sameControl(founder, control) || control.revision === 0 && !equal(founder, control)) {
      throw new Error('The automatic statistics control does not match its founder proposal');
    }
    return control;
  }

  private async laneAt(groupId: string, deviceId: string): Promise<Lane | null> {
    const value = await this.options.store.readContribution(groupId, deviceId);
    if (value === null) return null;

    const contribution = validateSharedReadingStatsContribution(value);
    if (!contribution || contribution.groupId !== groupId || contribution.deviceId !== deviceId) {
      throw new Error('Shared statistics contribution failed identity or schema verification');
    }
    return contribution;
  }

  initialize(): Promise<SharedReadingStatsView> {
    return this.refresh();
  }

  refresh(): Promise<SharedReadingStatsView> {
    return this.run(async () => {
      const state = this.state;
      if (state?.binding.membership !== 'active') return;
      await this.verifyControl(false);
      await this.receive();
    }).then(() => this.snapshot());
  }

  retryPending(): Promise<boolean> {
    return this.run(async () => {
      const state = this.state;
      if (state?.binding.membership !== 'active') return;
      this.requireWriter();
      await this.checkpointOwned(true);
    });
  }

  private async verifyControl(retry: boolean): Promise<void> {
    this.remoteVerified = false;
    const state = this.state!;
    const pending = state.pendingControl;
    const known = state.control ?? pending?.next;
    if (!known) throw new Error('Shared statistics group is not confirmed');

    let remote: Control | null;
    if (known.groupId === AUTOMATIC_READING_STATS_GROUP_ID) {
      let proposals = await this.autoProposals();

      if (!state.control) {
        let ownProposal = proposals.find(
          proposal => proposal.ownerDeviceId === known.ownerDeviceId,
        );
        if (!ownProposal && retry) {
          this.requireWriter();
          let failure: unknown;
          try {
            await this.automaticStore().writeProposal(clone(known));
          } catch (error) {
            failure = error;
          }
          proposals = await this.autoProposals();
          ownProposal = proposals.find(
            proposal => proposal.ownerDeviceId === known.ownerDeviceId,
          );
          if (!ownProposal || !equal(known, ownProposal)) {
            throw new Error(
              'The automatic statistics proposal readback did not match',
              { cause: failure },
            );
          }
        }
        if (!ownProposal || !equal(known, ownProposal)) {
          throw new Error('The automatic statistics proposal is awaiting confirmation');
        }
      }

      const founder = this.autoFounder(proposals, state.control);
      remote = await this.autoControl(founder);
      if (
        !state.control ||
        founder.ownerDeviceId !== state.control.ownerDeviceId
      ) {
        if (!this.release || this.closed) {
          throw new Error('A local writer must confirm the automatic statistics founder');
        }
        // An elected founder does not inherit the losing founder's pending goal edit.
        await this.save({ ...state, control: remote, pendingControl: null });
        this.editScope = {};
        this.remoteVerified = true;
        return;
      }
    } else {
      remote = await this.controlAt(known.groupId);
    }

    if (pending) {
      if (!remote || !equal(remote, pending.next)) {
        if (retry && equal(remote, pending.before)) {
          this.requireWriter();
          let failure: unknown;
          try {
            await this.options.store.writeControl(
              clone(pending.next),
              clone(pending.before),
            );
          } catch (error) {
            failure = error;
          }
          remote = await this.controlAt(
            known.groupId,
            known.groupId === AUTOMATIC_READING_STATS_GROUP_ID
              ? known.ownerDeviceId
              : undefined,
          );
          if (!remote || !equal(remote, pending.next)) {
            throw new Error(
              'Shared statistics control readback did not match',
              { cause: failure },
            );
          }
        }
      }
      if (!remote || !equal(remote, pending.next)) {
        throw new Error('Shared statistics control change is awaiting confirmation');
      }
      if (!this.release || this.closed) {
        throw new Error('A local writer must confirm the pending control change');
      }
      await this.save({ ...state, control: pending.next, pendingControl: null });
      this.remoteVerified = true;
      return;
    }

    if (
      !remote ||
      !sameControl(known, remote) ||
      remote.revision < known.revision ||
      (remote.revision === known.revision && !equal(remote, known)) ||
      !preservesGoalHistory(known.goal, remote.goal)
    ) {
      throw new Error('Shared statistics control is absent, stale, or in conflict');
    }

    if (!equal(remote, known)) {
      // A read-only window keeps the durable cache rather than treating an unpersisted successor as verified.
      if (!this.release || this.closed) return;
      await this.save({ ...state, control: remote });
    }
    this.remoteVerified = true;
  }

  private async gatherFences(
    groupId: string,
    known: readonly SharedReadingStatsEpochFence[],
    inbox: readonly Lane[],
    binding?: Binding,
  ): Promise<SharedReadingStatsEpochFence[]> {
    const byDevice = new Map(known.map(fence => [fence.deviceId, fence]));
    const conflict = () =>
      new Error('A shared statistics epoch fence conflicts with its source identity');

    const merge = (fence: SharedReadingStatsEpochFence): void => {
      if (binding?.deviceId === fence.deviceId && binding.sourceId !== fence.sourceId) {
        throw conflict();
      }
      if (inbox.some((lane) => lane.deviceId === fence.deviceId && lane.sourceId !== fence.sourceId)) {
        throw conflict();
      }

      const previous = byDevice.get(fence.deviceId);
      if (previous && previous.sourceId !== fence.sourceId) throw conflict();
      if (!previous || fence.epoch > previous.epoch) byDevice.set(fence.deviceId, fence);
    };

    const seen =
      this.observedFences?.groupId === groupId ? this.observedFences.records : [];
    const incoming = (await this.options.store.listEpochFences?.(groupId)) ?? [];
    for (const candidate of [...seen, ...incoming]) {
      const fence = parseFence(candidate);
      if (!fence) throw conflict();
      merge(fence);
    }

    const records = [...byDevice.values()].sort(compareId);
    this.observedFences = { groupId, records };
    return records;
  }

  private async verifyFences(): Promise<void> {
    const state = this.state!;
    const control = state.control!;
    const fences = await this.gatherFences(
      control.groupId,
      state.fences,
      state.inbox,
      state.binding,
    );
    if (!equal(state.fences, fences) && this.release && !this.closed) {
      await this.save({ ...state, fences });
    }
  }

  private async receive(): Promise<void> {
    await this.verifyFences();
    const state = this.state!;
    const control = state.control!;
    let contributions: readonly { deviceId: string; value: unknown }[];
    try {
      contributions = await this.options.store.listContributions(control.groupId);
    } catch (error) {
      this.error = describe(error);
      return;
    }

    const occurrences = new Map<string, number>();
    for (const { deviceId } of contributions) {
      occurrences.set(deviceId, (occurrences.get(deviceId) ?? 0) + 1);
    }

    let next = state;
    for (const { deviceId, value } of contributions) {
      const record = validateSharedReadingStatsContribution(value);
      if (
        !record ||
        record.groupId !== control.groupId ||
        record.deviceId !== deviceId ||
        occurrences.get(deviceId) !== 1
      ) {
        this.error = 'One or more shared statistics files could not be verified';
        continue;
      }

      const fence = laneFence(next, record.deviceId);
      if (fence && record.sourceId !== fence.sourceId) {
        this.error = 'A shared statistics contribution conflicts with its epoch fence';
        continue;
      }
      if (fence && record.epoch < fence.epoch) continue;

      const binding = next.binding;
      const pending = binding.deviceId === record.deviceId ? binding.pending : null;
      {
        // A fork at a reserved revision must not replace its proved predecessor.
        const superseded = pending?.superseded?.find((item) => compareLane(record, item) === 0);
        if (superseded) {
          if (!equal(record, superseded)) {
            this.error = 'A shared statistics contribution conflicts with a superseded revision';
          }
          continue;
        }
        if (
          pending &&
          compareLane(record, pending.next) === 0 &&
          !equal(record, pending.next)
        ) {
          this.error = 'A shared statistics contribution conflicts with its pending revision';
          continue;
        }
      }

      const prior = next.inbox.find((item) => item.deviceId === record.deviceId);
      if (
        prior &&
        prior.writerId === record.writerId &&
        prior.sourceId === record.sourceId &&
        compareLane(record, prior) < 0
      ) {
        continue;
      }
      if (prior && !validLaterLane(prior, record) && !equal(prior, record)) {
        this.error = 'A shared statistics contribution conflicts with a received revision';
        continue;
      }

      if (pending && equal(record, pending.next)) {
        const source = binding.source;
        if (source && pending.kind !== 'withdraw') {
          const local = await this.local().catch(() => null);
          if (
            !local ||
            local.deviceScope !== binding.sourceId ||
            local.epoch !== source.epoch
          ) {
            continue;
          }
        }
        next = this.ack(next, pending.next);
      } else if (!prior || !equal(prior, record)) {
        next = withLane(next, record);
      }
    }

    if (!equal(state, next) && this.release && !this.closed) await this.save(next);
  }

  private ack(
    state: SharedReadingStatsLocalState,
    next: Lane,
  ): SharedReadingStatsLocalState {
    return {
      ...withLane(state, next),
      binding: {
        ...state.binding,
        pending: null,
        membership: next.withdrawn ? 'withdrawn' : state.binding.membership,
      },
    };
  }

  private async writeLane(next: Lane, before: Lane | null): Promise<void> {
    this.requireWriter();
    let failure: unknown;
    try {
      await this.options.store.writeContribution(clone(next), clone(before));
    } catch (error) {
      failure = error;
    }

    const readback = await this.laneAt(next.groupId, next.deviceId);
    if (!equal(readback, next)) {
      throw new Error('Shared statistics contribution readback did not match', { cause: failure });
    }
  }

  private async repairOwnLane(): Promise<void> {
    const state = this.state!;
    const binding = state.binding;
    const cached = ownLane(state);
    if (
      !cached ||
      cached.writerId !== binding.writerId ||
      cached.sourceId !== binding.sourceId
    ) {
      return;
    }

    const fence = laneFence(state, cached.deviceId);
    if (fence && cached.epoch < fence.epoch) return;

    const remote = await this.laneAt(cached.groupId, cached.deviceId);
    // No missing, newer or forked lane authorizes replay of this installation's cached contribution.
    if (remote && validLaterLane(remote, cached)) {
      await this.writeLane(cached, remote);
    }
  }

  private async sendLane(allowRepair = false): Promise<void> {
    const state = this.state!;
    const pending = state.binding.pending;
    if (!pending) return;

    const next = pending.next;
    const cached = ownLane(state);
    const fence = laneFence(state, next.deviceId);
    if (fence && next.epoch < fence.epoch) {
      throw new Error('The pending contribution is below its verified epoch fence');
    }
    if (cached && !equal(cached, next) && !validLaterLane(cached, next)) {
      throw new Error('Shared statistics source conflicts with its received revision');
    }

    const remote = await this.laneAt(next.groupId, next.deviceId);
    if (!equal(remote, next)) {
      const rolledBack =
        allowRepair &&
        !!cached &&
        !!remote &&
        equal(cached, pending.before) &&
        validLaterLane(remote, cached);
      const retiredWrite =
        !!remote &&
        !!pending.superseded?.some((item) => equal(remote, item));
      if (
        !rolledBack &&
        !retiredWrite &&
        (!equal(remote, pending.before) ||
          (!!cached && !!remote && compareLane(cached, remote) > 0))
      ) {
        throw new Error('Shared statistics source changed before its write');
      }
      await this.writeLane(next, remote);
    }

    await this.save(this.ack(state, next));
  }

  enableSync(): Promise<boolean> {
    return this.run(async () => {
      this.requireWriter();

      const state = this.state;
      if (state && state.binding.membership !== 'withdrawn') {
        if (state.binding.pending?.next.withdrawn) {
          throw new Error('The pending withdrawal must be verified first');
        }
        if (state.binding.membership === 'paused') {
          await this.save({
            ...state,
            binding: { ...state.binding, membership: 'active' },
          });
        }
        await this.checkpointOwned(true);
        return;
      }
      if (state?.control) {
        await this.joinOwned({ groupId: state.control.groupId });
        return;
      }

      const groupIds = await this.automaticStore().listGroupIds();
      const seen = new Set<string>();
      for (const groupId of groupIds) {
        if (!isStableId(groupId) || seen.has(groupId)) {
          throw new Error('Shared statistics group discovery could not be verified');
        }
        seen.add(groupId);
      }

      const proposals = await this.autoProposals();
      const legacyGroups = groupIds.filter(
        (groupId) => groupId !== AUTOMATIC_READING_STATS_GROUP_ID,
      );
      const hasAuto =
        proposals.length > 0 || groupIds.includes(AUTOMATIC_READING_STATS_GROUP_ID);
      if (legacyGroups.length + Number(hasAuto) > 1) {
        throw new Error('Multiple shared statistics groups were found; no group was selected');
      }
      if (legacyGroups.length > 0) await this.joinOwned({ groupId: legacyGroups[0] });
      else if (hasAuto) await this.joinOwned({ groupId: AUTOMATIC_READING_STATS_GROUP_ID }, proposals);
      else await this.found(AUTOMATIC_READING_STATS_GROUP_ID, this.id(), false);
    });
  }

  create(options: SharedReadingStatsCreateOptions = {}): Promise<boolean> {
    return this.run(async () => {
      this.requireWriter();

      const state = this.state;
      if (state?.pendingControl && !state.control) {
        return this.checkpointOwned(true);
      }
      if (state && state.binding.membership !== 'withdrawn') {
        throw new Error('This device is already connected to shared statistics');
      }

      const groupId = this.id();
      const writerId = this.id();
      if (
        groupId === AUTOMATIC_READING_STATS_GROUP_ID ||
        (await this.controlAt(groupId))
      ) {
        throw new Error('The generated shared statistics group already exists or is reserved');
      }
      await this.found(groupId, writerId, !!options.includeHistory);
    });
  }

  private async found(
    groupId: string,
    writerId: string,
    includeHistory: boolean,
  ): Promise<void> {
    const today = this.today();
    const local = await this.local();
    const minutes = local.goal?.currentGoalMinutes ?? 30;
    const next: Control = {
      schemaVersion: 1,
      groupId,
      ownerDeviceId: writerId,
      revision: 0,
      createdOn: today,
      goal: {
        currentGoalMinutes: minutes,
        revision: 0,
        changes: [{ date: today, minutes }],
      },
    };
    const binding = this.joinBinding(
      local,
      next,
      local.deviceScope,
      writerId,
      today,
      includeHistory ? 'all' : 'today',
      null,
    );
    const pending: SharedReadingStatsLocalState = {
      schemaVersion: 1,
      workspaceKey: this.options.workspaceKey,
      control: null,
      pendingControl: { before: null, next },
      inbox: [],
      fences: [],
      binding,
    };
    await this.save(pending);
    await this.checkpointOwned(true);
  }

  join(options: SharedReadingStatsJoinOptions): Promise<boolean> {
    return this.run(async () => {
      this.requireWriter();
      await this.joinOwned(options);
    });
  }

  private async joinOwned(
    options: SharedReadingStatsJoinOptions,
    proposals?: readonly Control[],
  ): Promise<void> {
    const groupId = options.groupId;
    if (!isStableId(groupId)) {
      throw new Error('Invalid shared statistics group ID');
    }

    const previous = this.state;
    if (previous && previous.binding.membership !== 'withdrawn') {
      throw new Error('This device is already connected to shared statistics');
    }
    const known =
      previous?.control?.groupId === groupId ? previous.control : null;

    let control: Control | null;
    if (groupId === AUTOMATIC_READING_STATS_GROUP_ID) {
      const proposalList = proposals ?? (await this.autoProposals());
      control = await this.autoControl(this.autoFounder(proposalList, known));
    } else {
      control = await this.controlAt(groupId);
    }
    if (!control) {
      throw new Error('The selected shared statistics group is not available yet');
    }

    const today = this.today();
    const local = await this.local();
    const automaticEarlierFounder =
      groupId === AUTOMATIC_READING_STATS_GROUP_ID &&
      !!known &&
      compareFounder(control, known) < 0;
    if (
      known &&
      !automaticEarlierFounder &&
      (!sameControl(known, control) ||
        control.revision < known.revision ||
        (control.revision === known.revision &&
          !equal(control, known)))
    ) {
      throw new Error("The selected group's latest control has not arrived");
    }

    const sameGroup = !!known && !!previous;
    const inbox = sameGroup ? previous.inbox : [];
    const priorBinding = sameGroup ? previous.binding : undefined;
    const fences = await this.gatherFences(control.groupId, sameGroup ? previous.fences : [], inbox, priorBinding);
    const rejoining = sameGroup && previous.binding.sourceId === local.deviceScope;
    const writerId = sameGroup ? previous.binding.writerId : this.id();
    if (!sameGroup && writerId === control.ownerDeviceId) {
      throw new Error('The generated writer identity is already in use');
    }

    let deviceId = rejoining ? previous.binding.deviceId : local.deviceScope;
    let history: 'today' | 'all' | 'none' = options.includeHistory ? 'all' : 'today';
    let prior: Lane | null = await this.laneAt(groupId, deviceId);

    if (rejoining) {
      const cached = inbox.find(item => item.deviceId === deviceId);
      const fence = fences.find(item => item.deviceId === deviceId);
      if (
        !prior ||
        prior.writerId !== writerId ||
        prior.sourceId !== local.deviceScope ||
        prior.epoch < (fence?.epoch ?? 0) ||
        (cached && !equal(cached, prior) && !validLaterLane(cached, prior))
      ) {
        throw new Error("This device's verified withdrawal has not arrived");
      }
    } else {
      const listed = await this.options.store.listContributions(control.groupId);
      const sourceSeen = !!prior || fences.some(item => item.sourceId === local.deviceScope)
        || inbox.some(item => item.sourceId === local.deviceScope) || listed.some(({ deviceId: reportedId, value }) => {
        const lane = validateSharedReadingStatsContribution(value);
        return lane?.deviceId === reportedId && lane.groupId === control.groupId && lane.sourceId === local.deviceScope;
      });

      if (sourceSeen) {
        // A restored recorder without its writer credential may observe the old lane but never republish its time.
        if (writerId === deviceId || listed.some(item => item.deviceId === writerId) || inbox.some(item => item.deviceId === writerId)
          || fences.some(item => item.deviceId === writerId) || await this.laneAt(control.groupId, writerId)) {
          throw new Error('The generated publication lane is already in use');
        }
        deviceId = writerId;
        history = 'none';
        prior = null;
      }
    }

    const binding = this.joinBinding(
      local,
      control,
      deviceId,
      writerId,
      today,
      history,
      prior,
    );
    const nextState: SharedReadingStatsLocalState = {
      schemaVersion: 1,
      workspaceKey: this.options.workspaceKey,
      control,
      pendingControl: null,
      inbox,
      fences,
      binding,
    };
    await this.save(
      prior ? withLane(nextState, prior) : nextState,
    );
    await this.checkpointOwned();
  }

  private joinBinding(
    local: LocalReadingStatsData,
    control: Control,
    deviceId: string,
    writerId: string,
    today: string,
    history: 'today' | 'all' | 'none',
    prior: Lane | null,
  ): Binding {
    const days =
      prior || history === 'none'
        ? {}
        : daysInRange(local.days, history === 'all' ? '' : today, today);
    const next: Lane = {
      schemaVersion: 1,
      groupId: control.groupId,
      deviceId,
      sourceId: local.deviceScope,
      writerId,
      epoch: prior ? bump(prior.epoch) : 0,
      revision: 0,
      days,
      withdrawn: false,
    };
    return {
      deviceId,
      sourceId: local.deviceScope,
      writerId,
      membership: 'active',
      from: today,
      source: sourceOf(local),
      pending: { before: prior, next, kind: 'join' },
    };
  }

  pause(): Promise<boolean> {
    return this.setPaused(true);
  }

  resume(): Promise<boolean> {
    return this.setPaused(false);
  }

  private checkMembership(expected?: {
    groupId: string;
    membership: 'paused' | 'active';
  }): void {
    if (
      expected &&
      (this.state?.control?.groupId !== expected.groupId ||
        this.state.binding.membership !== expected.membership)
    ) {
      throw new Error('The selected statistics group changed');
    }
  }

  setPaused(
    paused: boolean,
    expected?: { groupId: string; membership: 'paused' | 'active' },
  ): Promise<boolean> {
    return this.run(async () => {
      this.checkMembership(expected);
      this.requireWriter();

      const state = this.state;
      const binding = state?.binding;
      if (
        !state?.control ||
        !binding ||
        binding.membership === 'withdrawn' ||
        binding.pending?.next.withdrawn
      ) {
        throw new Error('There is no active shared statistics membership');
      }

      const membership = paused ? 'paused' : 'active';
      if (binding.membership !== membership) await this.save({ ...state, binding: { ...binding, membership } });
      if (paused) this.remoteVerified = false;
      else await this.checkpointOwned();
    });
  }

  checkpoint(): Promise<boolean> {
    return this.run(async () => {
      if (this.state?.binding.membership !== 'active') return;
      this.requireWriter();
      await this.checkpointOwned();
    });
  }

  private async replaceOldPending(local: Source, today: string, allowRepair: boolean): Promise<void> {
    const state = this.state!;
    const binding = state.binding;
    const pending = binding.pending!;
    const actual = await this.laneAt(pending.next.groupId, binding.deviceId);
    const cached = ownLane(state);
    const knownRollback = allowRepair && !!cached && !!actual &&
      equal(cached, pending.before) && validLaterLane(actual, cached);
    const retiredWrite = !!actual &&
      (pending.superseded ?? []).some(item => equal(item, actual));

    if (!knownRollback && !retiredWrite &&
        !equal(actual, pending.before) && !equal(actual, pending.next)) {
      throw new Error('The contribution changed before the local clear could replace its outbox');
    }

    if ((laneFence(state, binding.deviceId)?.epoch ?? 0) > pending.next.epoch) {
      throw new Error('A newer contribution epoch was observed outside this writer');
    }

    // A clear can replace a staged write using its confirmed predecessor, never its old elapsed time.
    const next: Lane = {
      ...pending.next,
      epoch: bump(pending.next.epoch),
      revision: 0,
      days: daysInRange(local.days, binding.from, today),
      withdrawn: false,
    };
    await this.save({
      ...state,
      binding: {
        ...binding,
        source: local,
        pending: {
          before: actual,
          next,
          kind: 'checkpoint',
          superseded: [...(pending.superseded ?? []), pending.next],
        },
      },
    });
  }

  private async checkpointOwned(retry = false): Promise<void> {
    await this.verifyControl(retry);
    await this.verifyFences();

    const before = this.state!;
    const source = before.binding;
    if (source.pending?.kind === 'withdraw') {
      await this.sendLane(retry);
      await this.receive();
      return;
    }

    const local = await this.local();
    const today = this.today();
    if (local.deviceScope !== source.sourceId) {
      throw new Error('The local reading statistics source changed; withdraw before joining again');
    }

    const result = this.advanceSource(source.source, sourceOf(local));
    if (source.pending && result.reset) {
      await this.replaceOldPending(result.source, today, retry);
      await this.sendLane(retry);
      await this.receive();
      return;
    }

    await this.sendLane(retry);
    const state = this.state!;
    const binding = state.binding;
    if (binding.membership !== 'active') return;

    const own = ownLane(state);
    if (!own || own.withdrawn || own.writerId !== binding.writerId ||
        own.sourceId !== binding.sourceId) {
      throw new Error('This installation no longer owns its contribution lane');
    }

    const days: Record<string, number> = result.reset ? {} : { ...own.days };
    for (const [date, seconds] of Object.entries(result.delta)) {
      if (date >= binding.from && date <= today) {
        days[date] = Math.min(Number.MAX_SAFE_INTEGER, (days[date] ?? 0) + seconds);
      }
    }
    const filtered = daysInRange(days, '');

    let next: Lane | null;
    if (result.reset) {
      next = {
        ...own,
        epoch: bump(own.epoch),
        revision: 0,
        days: filtered,
      };
    } else if (equal(own.days, filtered)) {
      next = null;
    } else {
      next = {
        ...own,
        revision: bump(own.revision),
        days: filtered,
      };
    }

    if (next || !equal(result.source, binding.source)) {
      await this.save({
        ...state,
        binding: {
          ...binding,
          source: result.source,
          pending: next ? { before: own, next, kind: 'checkpoint' } : null,
        },
      });
    }

    if (next) {
      await this.sendLane(retry);
    } else if (retry && !source.pending) {
      await this.repairOwnLane();
    }
    await this.receive();
  }

  private advanceSource(
    prior: Source | null,
    local: Source,
  ): { source: Source; reset: boolean; delta: Record<string, number> } {
    if (!prior) return { source: local, reset: false, delta: {} };
    if (local.epoch > prior.epoch) {
      return { source: local, reset: true, delta: local.days };
    }
    if (local.epoch < prior.epoch || local.revision < prior.revision ||
        !Object.keys(prior.days).every(date => Object.hasOwn(local.days, date))) {
      throw new Error('The local reading statistics source went backwards');
    }

    const days: Record<string, number> = { ...prior.days };
    const delta: Record<string, number> = {};
    for (const [date, seconds] of Object.entries(local.days)) {
      const previous = prior.days[date] ?? 0;
      if (seconds < previous || (seconds > previous && local.revision === prior.revision)) {
        throw new Error('The local statistics conflict with their confirmed source');
      }
      if (seconds > previous) delta[date] = seconds - previous;
      days[date] = seconds;
    }

    return { source: { ...local, days }, reset: false, delta };
  }

  clear(): Promise<boolean> {
    return this.retire(false);
  }

  withdraw(expected?: { groupId: string; membership: 'paused' | 'active' }): Promise<boolean> {
    return this.retire(true, expected);
  }

  private retire(
    withdrawn: boolean,
    expected?: { groupId: string; membership: 'paused' | 'active' },
  ): Promise<boolean> {
    return this.run(async () => {
      this.checkMembership(expected);
      this.requireWriter();

      const initial = this.state;
      if (!initial?.control || initial.binding.membership === 'withdrawn') {
        throw new Error('There is no local contribution to change');
      }

      await this.verifyControl(false);
      await this.verifyFences();

      const state = this.state!;
      const control = state.control!;
      const binding = state.binding;
      const kind = withdrawn ? 'withdraw' : 'clear';
      const pending = binding.pending;

      if (pending?.kind === kind) { await this.sendLane(); return; }
      if (pending?.kind === 'withdraw') {
        throw new Error('The pending withdrawal must be verified first');
      }

      // An unresolved regular upload provides a predecessor, not permission to publish old time before a tombstone.
      const prior = await this.laneAt(control.groupId, binding.deviceId);
      const cached = ownLane(state);
      const superseded = !!prior && !!pending?.superseded?.some((lane) => equal(lane, prior));
      if (
        (pending &&
          !superseded &&
          !equal(prior, pending.before) &&
          !equal(prior, pending.next)) ||
        (!pending && !equal(prior, cached)) ||
        (prior &&
          (prior.writerId !== binding.writerId || prior.sourceId !== binding.sourceId))
      ) {
        throw new Error('The local contribution changed outside its writer');
      }

      const today = this.today();
      const local = withdrawn ? null : await this.local();
      if (local && local.deviceScope !== binding.sourceId) {
        throw new Error('The local recorder source changed');
      }

      const epoch = Math.max(prior?.epoch ?? -1, pending?.next.epoch ?? -1);
      const fence = laneFence(state, binding.deviceId)?.epoch ?? 0;
      if (fence > Math.max(0, epoch)) {
        throw new Error('A newer contribution epoch was observed outside this writer');
      }

      const next: Lane = {
        schemaVersion: 1,
        groupId: control.groupId,
        deviceId: binding.deviceId,
        sourceId: binding.sourceId,
        writerId: binding.writerId,
        epoch: bump(epoch),
        revision: 0,
        days: {},
        withdrawn,
      };
      await this.save({
        ...state,
        binding: {
          ...binding,
          from: today > binding.from ? today : binding.from,
          source: local ? sourceOf(local) : binding.source,
          pending: {
            before: prior,
            next,
            kind,
            ...(pending ? { superseded: [...(pending.superseded ?? []), pending.next] } : {}),
          },
        },
      });
      await this.sendLane();
    });
  }

  async saveGoal(
    minutes: number,
    edit: SharedReadingGoalEdit,
  ): Promise<SharedReadingGoalSaveResult> {
    const expected = this.edits.get(edit);
    const result = (
      status: SharedReadingGoalSaveResult['status'],
    ): SharedReadingGoalSaveResult => ({ status, view: this.snapshot() });
    if (!expected || expected.scope !== this.editScope || !this.release || this.closed) {
      return result('stale-owner');
    }
    if (!isGoalMinutes(minutes)) return result('failed');

    let status: SharedReadingGoalSaveResult['status'] = 'saved';
    const completed = await this.run(async () => {
      this.requireWriter();
      const state = this.state;
      if (
        expected.scope !== this.editScope ||
        !state?.control ||
        state.binding.membership !== 'active' ||
        state.binding.writerId !== state.control.ownerDeviceId
      ) {
        status = 'stale-owner';
        return;
      }

      const pending = state.pendingControl;
      if (
        pending &&
        equal(expected.control, pending.before) &&
        pending.next.goal.currentGoalMinutes === minutes
      ) {
        await this.verifyControl(true);
        if (!equal(this.state!.control, pending.next)) {
          status = 'stale-owner';
          return;
        }
        this.receipts.set(edit, pending.next);
        return;
      }

      await this.verifyControl(false);
      const control = this.state!.control!;
      if (state.binding.writerId !== control.ownerDeviceId) {
        status = 'stale-owner';
        return;
      }

      const receipt = this.receipts.get(edit);
      if (receipt && equal(receipt, control) && control.goal.currentGoalMinutes === minutes) {
        return;
      }
      if (!equal(expected.control, control)) {
        status = 'conflict';
        return;
      }
      if (control.goal.currentGoalMinutes === minutes) return;

      const today = this.today();
      if (today < control.goal.changes.at(-1)!.date) {
        throw new Error('The local date precedes the current shared goal');
      }
      const revision = bump(control.revision);
      const changes = [
        ...control.goal.changes.filter((change) => change.date !== today),
        { date: today, minutes },
      ];
      const next: Control = {
        ...control,
        revision,
        goal: { currentGoalMinutes: minutes, revision, changes },
      };
      await this.save({ ...this.state!, pendingControl: { before: control, next } });
      await this.verifyControl(true);
      if (!equal(this.state!.control, next)) {
        status = 'stale-owner';
        return;
      }
      this.receipts.set(edit, next);
      return;
    });

    return result(completed ? status : this.closed ? 'stale-owner' : 'failed');
  }

  dispose(): Promise<boolean> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.listeners.clear();
    this.editScope = {};
    this.closing = this.tail.then(async () => {
      const release = this.release;
      this.release = null;
      try {
        await release?.();
        return true;
      } catch (error) {
        this.error = describe(error);
        return false;
      }
    });
    return this.closing;
  }
}
export function createSharedReadingStats(
  options: SharedReadingStatsOptions,
): SharedReadingStats {
  return new SharedReadingStats(options);
}
