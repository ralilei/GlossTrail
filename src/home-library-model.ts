import { libraryIdentityLabels } from "./data/library-cover";

/** Read-only page projections. Persistence and authority stay with the injected host. */
export type HomeLibraryValue<T> =
  | { status: "ready"; value: T }
  | { status: "unknown" | "loading" | "error"; message?: string };

export interface HomeLibraryReading {
  /** True only after the host has validated a recoverable formal position. */
  hasResume: boolean;
  hasHistory: boolean;
  /** A formal reading timestamp, never file mtime, note viewing or temporary-source activity. */
  lastReadAt?: string;
  /** Optional host-validated display hint; never inferred from an opaque resume locator. */
  chapter?: string;
  /** Trusted publication progress in [0, 1], not a percentage inferred from chapter number. */
  progress?: number;
}

export interface HomeLibraryIntent {
  wanted: boolean;
  completed: boolean;
  wantedAt?: string;
  completedAt?: string;
  /** Existing explicit order, lower values first; omitted when no such order exists. */
  wantedOrder?: number;
}

export interface HomeLibraryNotes {
  highlights: number;
  /** A subset of highlights, derived from nonempty parsed Markdown, not a persisted hasNote flag. */
  withNotes: number;
}

export type HomeLibraryMembership = "active" | "removed";

export interface HomeLibraryBook {
  bookId: string;
  title: string;
  authors: readonly string[];
  addedAt?: string;
  /** Explicit host projection. Missing/unknown membership is never shown on either shelf. */
  libraryMembership?: HomeLibraryValue<HomeLibraryMembership>;
  reading: HomeLibraryValue<HomeLibraryReading>;
  intent: HomeLibraryValue<HomeLibraryIntent>;
  source: HomeLibraryValue<"available" | "missing" | "changed">;
  notes: HomeLibraryValue<HomeLibraryNotes>;
}

export interface HomeLibraryStatsSummary {
  enabled: boolean;
  scope: "local" | "shared";
  hasRecords: boolean;
  todaySeconds: number;
  weekSeconds: number;
  weekDays: number;
  unsaved?: boolean;
}

export interface HomeLibrarySnapshot {
  /** A stable workspace identity. A change invalidates all old navigation and callbacks. */
  workspaceKey: string;
  status: "loading" | "ready" | "error";
  /** Last known registered books may be retained while loading or on failure. */
  books: readonly HomeLibraryBook[];
  message?: string;
  partial?: boolean;
  stats?: HomeLibraryValue<HomeLibraryStatsSummary>;
}

export type HomeLibraryStatus = "all" | "reading" | "wanted" | "completed";
export type HomeLibrarySort = "recent" | "added" | "title";
export type HomeLibraryMode = "list" | "grid";
export interface HomeLibraryPreferences { sort: HomeLibrarySort; mode: HomeLibraryMode }
export interface HomeLibraryQuery {
  query: string;
  status: HomeLibraryStatus;
  membership: HomeLibraryMembership;
  withNotes: boolean;
  missingSource: boolean;
  sort: HomeLibrarySort;
}

export const HOME_LIBRARY_DEFAULT_PREFERENCES: HomeLibraryPreferences = {
  sort: 'recent',
  mode: 'list',
};

export function uniqueHomeLibraryBooks(books: readonly HomeLibraryBook[]): HomeLibraryBook[] {
  const seen = new Set<string>();
  const unique: HomeLibraryBook[] = [];
  for (const book of books) {
    if (!book.bookId || seen.has(book.bookId)) continue;
    seen.add(book.bookId);
    unique.push(book);
  }
  return unique;
}

export function homeLibraryIdentityLabels(
  books: readonly HomeLibraryBook[],
): ReadonlyMap<string, string> {
  return libraryIdentityLabels(
    uniqueHomeLibraryBooks(books).map((book) => ({
      bookId: book.bookId,
      metadata: {
        title: book.title,
        authors: [...book.authors],
      },
    })),
  );
}

export function homeLibraryMembership(
  book: HomeLibraryBook,
): HomeLibraryMembership | 'unknown' {
  return book.libraryMembership?.status === 'ready'
    ? book.libraryMembership.value
    : 'unknown';
}

export function homeLibraryIsReading(book: HomeLibraryBook): boolean | 'unknown' {
  const reading = book.reading;
  if (reading.status === 'ready' && !reading.value.hasResume) return false;

  const intent = book.intent;
  if (intent.status === 'ready' && intent.value.completed) return false;

  if (reading.status !== 'ready' || intent.status !== 'ready') return 'unknown';
  return reading.value.hasResume && !intent.value.completed;
}

function compareHomeLibraryIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareHomeLibraryTitles(
  a: HomeLibraryBook,
  b: HomeLibraryBook,
  locale?: string,
): number {
  return a.title.localeCompare(b.title, locale) || compareHomeLibraryIds(a.bookId, b.bookId);
}

function compareHomeLibraryTimestampsDescending(a?: string, b?: string): number {
  const aTime = a ? Date.parse(a) : Number.NaN;
  const bTime = b ? Date.parse(b) : Number.NaN;
  const aValid = Number.isFinite(aTime);
  const bValid = Number.isFinite(bTime);
  if (aValid && bValid) return bTime - aTime;
  if (aValid) return -1;
  if (bValid) return 1;
  return 0;
}

function isFormalHomeLibraryRead(book: HomeLibraryBook): boolean {
  const reading = book.reading;
  return reading.status === 'ready' && (reading.value.hasHistory || reading.value.hasResume);
}

export function sortHomeLibraryBooks(
  books: readonly HomeLibraryBook[],
  sort: HomeLibrarySort,
  locale?: string,
): HomeLibraryBook[] {
  const sorted = [...books];
  sorted.sort((a, b) => {
    if (sort === 'title') return compareHomeLibraryTitles(a, b, locale);

    if (sort === 'added') {
      return (
        compareHomeLibraryTimestampsDescending(a.addedAt, b.addedAt) ||
        compareHomeLibraryTitles(a, b, locale)
      );
    }

    const aFormal = isFormalHomeLibraryRead(a);
    const bFormal = isFormalHomeLibraryRead(b);
    if (aFormal !== bFormal) return aFormal ? -1 : 1;

    const timestampOrder = aFormal
      ? compareHomeLibraryTimestampsDescending(
          a.reading.status === 'ready' ? a.reading.value.lastReadAt : undefined,
          b.reading.status === 'ready' ? b.reading.value.lastReadAt : undefined,
        )
      : compareHomeLibraryTimestampsDescending(a.addedAt, b.addedAt);
    return timestampOrder || compareHomeLibraryTitles(a, b, locale);
  });
  return sorted;
}

export function homeLibraryMatchesSearch(
  book: HomeLibraryBook,
  query: string,
  locale?: string,
): boolean {
  const haystack = `${book.title} ${book.authors.join(' ')}`
    .normalize('NFKC')
    .toLocaleLowerCase(locale);
  const words = query
    .normalize('NFKC')
    .trim()
    .toLocaleLowerCase(locale)
    .split(/\s+/u)
    .filter(Boolean);
  return words.every((word) => haystack.includes(word));
}

export function selectHomeLibraryBooks(
  books: readonly HomeLibraryBook[],
  query: HomeLibraryQuery,
  locale?: string,
): { books: HomeLibraryBook[]; unknownCount: number } {
  const selected: HomeLibraryBook[] = [];
  let unknownCount = 0;

  for (const book of uniqueHomeLibraryBooks(books)) {
    if (!homeLibraryMatchesSearch(book, query.query, locale)) continue;

    const checks: (boolean | 'unknown')[] = [];
    const membership = homeLibraryMembership(book);
    checks.push(membership === 'unknown' ? 'unknown' : membership === query.membership);

    if (query.status !== 'all') {
      if (query.status === 'reading') {
        checks.push(homeLibraryIsReading(book));
      } else if (query.status === 'wanted' || query.status === 'completed') {
        const intent = book.intent;
        checks.push(
          intent.status !== 'ready'
            ? 'unknown'
            : query.status === 'wanted'
              ? intent.value.wanted
              : intent.value.completed,
        );
      }
    }

    if (query.withNotes) {
      const notes = book.notes;
      checks.push(notes.status === 'ready' ? notes.value.withNotes > 0 : 'unknown');
    }

    if (query.missingSource) {
      const source = book.source;
      checks.push(source.status === 'ready' ? source.value === 'missing' : 'unknown');
    }

    if (checks.includes(false)) continue;
    if (checks.includes('unknown')) {
      unknownCount += 1;
      continue;
    }
    selected.push(book);
  }

  return { books: sortHomeLibraryBooks(selected, query.sort, locale), unknownCount };
}

export function groupHomeLibraryBooks(
  input: readonly HomeLibraryBook[],
  locale?: string,
) {
  const registered = uniqueHomeLibraryBooks(input);
  const active: HomeLibraryBook[] = [];
  let incomplete = false;
  let pending = false;

  for (const book of registered) {
    const membership = book.libraryMembership;
    if (homeLibraryMembership(book) === 'unknown') incomplete = true;
    if (membership?.status === 'loading') pending = true;
    if (membership?.status !== 'ready' || membership.value !== 'active') continue;

    active.push(book);
    if (book.reading.status !== 'ready' || book.intent.status !== 'ready') incomplete = true;
    if (book.reading.status === 'loading' || book.intent.status === 'loading') pending = true;
  }

  const reading = active
    .filter((book) => homeLibraryIsReading(book) === true)
    .sort((a, b) => {
      const order = compareHomeLibraryTimestampsDescending(
        a.reading.status === 'ready' ? a.reading.value.lastReadAt : undefined,
        b.reading.status === 'ready' ? b.reading.value.lastReadAt : undefined,
      );
      return order || compareHomeLibraryIds(a.bookId, b.bookId);
    });

  const wanted = active
    .filter((book) => book.intent.status === 'ready' && book.intent.value.wanted)
    .sort((a, b) => {
      const aOrder = a.intent.status === 'ready' ? a.intent.value.wantedOrder : undefined;
      const bOrder = b.intent.status === 'ready' ? b.intent.value.wantedOrder : undefined;
      const aHasOrder = typeof aOrder === 'number' && Number.isFinite(aOrder);
      const bHasOrder = typeof bOrder === 'number' && Number.isFinite(bOrder);
      if (aHasOrder !== bHasOrder) return aHasOrder ? -1 : 1;
      if (aHasOrder && bHasOrder && aOrder !== bOrder) return aOrder - bOrder;

      const wantedAtOrder = compareHomeLibraryTimestampsDescending(
        a.intent.status === 'ready' ? a.intent.value.wantedAt : undefined,
        b.intent.status === 'ready' ? b.intent.value.wantedAt : undefined,
      );
      return wantedAtOrder || compareHomeLibraryIds(a.bookId, b.bookId);
    });

  const completed = active
    .filter((book) => book.intent.status === 'ready' && book.intent.value.completed)
    .sort((a, b) => {
      const completedAtOrder = compareHomeLibraryTimestampsDescending(
        a.intent.status === 'ready' ? a.intent.value.completedAt : undefined,
        b.intent.status === 'ready' ? b.intent.value.completedAt : undefined,
      );
      if (completedAtOrder) return completedAtOrder;

      const aFormalRead = isFormalHomeLibraryRead(a);
      const bFormalRead = isFormalHomeLibraryRead(b);
      const lastReadOrder = compareHomeLibraryTimestampsDescending(
        aFormalRead && a.reading.status === 'ready' ? a.reading.value.lastReadAt : undefined,
        bFormalRead && b.reading.status === 'ready' ? b.reading.value.lastReadAt : undefined,
      );
      return lastReadOrder || compareHomeLibraryIds(a.bookId, b.bookId);
    });

  const continuation = reading.slice(0, 5);
  const wantedShelf = wanted.slice(0, 8);
  const completedShelf = completed.slice(0, 8);
  const visibleShelfIds = new Set(
    [...continuation, ...wantedShelf, ...completedShelf].map((book) => book.bookId),
  );
  // An unresolved registration may still belong on a reading shelf.
  const recent = pending
    ? []
    : sortHomeLibraryBooks(
        active.filter(
          (book) =>
            book.reading.status === 'ready' &&
            book.intent.status === 'ready' &&
            !visibleShelfIds.has(book.bookId),
        ),
        'added',
        locale,
      ).slice(0, 8);

  return {
    books: active,
    reading,
    wanted,
    completed,
    continuation,
    wantedShelf,
    completedShelf,
    recent,
    incomplete,
    pending,
  };
}

export function homeLibraryGridColumns(width: number, fontScale = 1): number {
  const scale = Number.isFinite(fontScale) ? Math.max(1, fontScale) : 1;
  const safeWidth = Math.max(0, width);
  return Math.min(8, Math.max(1, Math.floor((safeWidth + 12) / (112 * scale + 12))));
}

export function homeLibraryTrustedProgress(book: HomeLibraryBook): number | null {
  const reading = book.reading;
  if (
    reading.status !== 'ready' ||
    (!reading.value.hasHistory && !reading.value.hasResume) ||
    typeof reading.value.progress !== 'number' ||
    !Number.isFinite(reading.value.progress) ||
    reading.value.progress < 0 ||
    reading.value.progress > 1
  ) {
    return null;
  }
  return Math.floor(reading.value.progress * 100);
}

export function homeLibraryDuration(
  seconds: number,
  uiText: (key: string, ...args: unknown[]) => string,
): string {
  if (!Number.isFinite(seconds) || seconds < 0) return uiText('Unavailable');
  if (seconds > 0 && seconds < 60) return uiText('Less than 1 minute');

  const totalMinutes = Math.floor(seconds / 60);
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return uiText('{0} h {1} min', hours, minutes);
  }
  return uiText('{0} min', totalMinutes);
}
