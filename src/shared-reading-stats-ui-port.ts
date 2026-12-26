import type { LocalReadingGoalState } from "./data/local-reading-stats";
import type { SharedReadingGoalEdit } from "./data/shared-reading-stats";

export type SharedReadingStatsSyncNotice = "remote-pending" | "pending-send" | "conflict";

export interface SharedReadingStatsUiData {
  /** Aggregated whole-day seconds. The UI treats these as an additive total, not a deduplicated union. */
  days: Readonly<Record<string, number>>;
  goal: LocalReadingGoalState;
}

export type ReadingStatsScope = "local" | "shared" | "pending";

/** Keep the reader panel and Home summary on the same source while sync membership is unknown. */
export function resolveReadingStatsScope(
  enabled: boolean,
  shared: Pick<SharedReadingStatsUiView, 'membership'> | null | undefined,
): ReadingStatsScope {
  if (!enabled || shared === undefined) return 'local';
  if (!shared || shared.membership === 'unknown') return 'pending';
  return shared.membership === 'active' ? 'shared' : 'local';
}

export interface SharedReadingStatsUiView {
  status: "loading" | "ready" | "partial" | "issue" | "unavailable";
  /** Unknown is distinct from no membership so startup/read failures never fall back to local scope. */
  membership: "unknown" | "none" | "active" | "paused";
  today: string;
  data: SharedReadingStatsUiData | null;
  /** Internal scope fence for an open editor, never displayed or entered. */
  groupId?: string;
  participantCount?: number;
  /** True only on the endpoint that created this shared statistics group. */
  canEditGoal: boolean;
  /** Opaque owner/revision token captured when the goal editor opens; the host must forward it unchanged. */
  goalEdit?: SharedReadingGoalEdit | null;
  unsaved: boolean;
  syncNotice?: SharedReadingStatsSyncNotice;
}

export type SharedReadingStatsUiResult = {
  status: "saved" | "conflict" | "stale-owner" | "failed";
  view: SharedReadingStatsUiView;
};

/**
 * Optional presentation boundary for multi-device reading statistics.
 * The caller owns synchronization, membership, persistence and endpoint identity;
 * this port only carries explicit user choices and read-only presentation state.
 */
export interface SharedReadingStatsUiPort {
  snapshot(): SharedReadingStatsUiView;
  subscribe(listener: (view: SharedReadingStatsUiView) => void): () => void;
  refresh(): Promise<SharedReadingStatsUiResult>;
  /** The only synchronization control exposed by settings. Never clears reading history. */
  setSyncEnabled(enabled: boolean): Promise<SharedReadingStatsUiResult>;
  /** Compare-and-set with the captured goal revision and opaque session token; only the creator endpoint may succeed. */
  saveGoal(minutes: number, expectedRevision: number, edit?: SharedReadingGoalEdit): Promise<SharedReadingStatsUiResult>;
}
