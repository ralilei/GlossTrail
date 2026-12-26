type PreparedSelection = { ok: boolean };

type MobileSelectionOptions = {
  target: { pending?: unknown; editId?: unknown; moreSelection?: unknown } | null | undefined;
  busy: boolean;
  selection: Selection | null | undefined;
  validateMore: (snapshot: unknown) => boolean;
  inspect: (range: Range) => PreparedSelection | null;
  matches: (pending: unknown, prepared: PreparedSelection) => boolean;
};

export function mobileSelectionCurrent({
  target,
  busy,
  selection,
  validateMore,
  inspect,
  matches,
}: MobileSelectionOptions): boolean {
  if (!target) return false;
  if (busy) return true;

  const { pending, editId, moreSelection } = target;
  const hasPending = Boolean(pending);
  if (!hasPending && !editId) return true;

  const hasMore = hasPending && Boolean(moreSelection);
  if (hasMore && !validateMore(moreSelection)) return false;
  if (!selection || selection.isCollapsed || selection.rangeCount < 1) {
    return !hasPending || hasMore;
  }

  let prepared: PreparedSelection | null;
  try {
    prepared = inspect(selection.getRangeAt(0));
  } catch {
    return !hasPending;
  }

  if (prepared?.ok !== true) return !hasPending;
  return hasPending && matches(pending, prepared);
}

type ReflowIdentity = {
  hostToken: unknown;
  session: unknown;
  generation: unknown;
  intentToken: number;
};

export function reflowDestination(
  baseline: ReflowIdentity & { navigation: unknown },
  latest: (ReflowIdentity & { kind: unknown }) | null | undefined,
  intent: number,
): 'skip' | 'anchor' | 'locator' | 'runtime-target' {
  if (intent !== baseline.intentToken) return 'skip';
  if (latest === baseline.navigation) return 'anchor';
  if (
    latest &&
    latest.hostToken === baseline.hostToken &&
    latest.session === baseline.session &&
    latest.generation === baseline.generation &&
    latest.intentToken === baseline.intentToken &&
    (latest.kind === 'locator' || latest.kind === 'runtime-target')
  ) {
    return latest.kind;
  }
  return 'skip';
}

export function committedHighlightStatus(
  entry: { state: string; entryHash?: unknown; locator?: unknown } | null | undefined,
  confirmed: boolean,
  note: { expectedEntryHash: unknown; selectorKey: string } | null | undefined,
): 'incomplete' | 'changed' | 'ready' {
  if (!confirmed || entry?.state !== 'consistent') return 'incomplete';
  if (
    note &&
    (note.expectedEntryHash !== entry.entryHash || note.selectorKey !== JSON.stringify(entry.locator))
  ) {
    return 'changed';
  }
  return 'ready';
}
