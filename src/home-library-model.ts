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

function timestampOrder() {
  const parsed = new Map<string, number>();
  function time(value?: string): number {
    if (!value) return Number.NaN;
    const cached = parsed.get(value);
    if (cached !== undefined) return cached;
    const result = Date.parse(value);
    parsed.set(value, result);
    return result;
  }
  return (a?: string, b?: string): number => {
    if (a === b) return 0;
    const aTime = time(a), bTime = time(b);
    if (Number.isFinite(aTime)) return Number.isFinite(bTime) ? bTime - aTime : -1;
    return Number.isFinite(bTime) ? 1 : 0;
  };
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
  const sorted = [...books], compareTimestamps = timestampOrder();
  let collator: Intl.Collator | undefined;
  const compareTitles = (a: HomeLibraryBook, b: HomeLibraryBook) =>
    (collator ??= new Intl.Collator(locale)).compare(a.title, b.title) || compareHomeLibraryIds(a.bookId, b.bookId);
  sorted.sort((a, b) => {
    if (sort === 'title') return compareTitles(a, b);

    if (sort === 'added') {
      return (
        compareTimestamps(a.addedAt, b.addedAt) ||
        compareTitles(a, b)
      );
    }

    const aFormal = isFormalHomeLibraryRead(a);
    const bFormal = isFormalHomeLibraryRead(b);
    if (aFormal !== bFormal) return aFormal ? -1 : 1;

    const timestampOrder = aFormal
      ? compareTimestamps(
          a.reading.status === 'ready' ? a.reading.value.lastReadAt : undefined,
          b.reading.status === 'ready' ? b.reading.value.lastReadAt : undefined,
        )
      : compareTimestamps(a.addedAt, b.addedAt);
    return timestampOrder || compareTitles(a, b);
  });
  return sorted;
}

function searchWords(query: string, locale?: string): string[] {
  return query.normalize('NFKC').trim().toLocaleLowerCase(locale).split(/\s+/u).filter(Boolean);
}

function matchesWords(book: HomeLibraryBook, words: readonly string[], locale?: string): boolean {
  if (!words.length) return true;
  const haystack = `${book.title} ${book.authors.join(' ')}`.normalize('NFKC').toLocaleLowerCase(locale);
  return words.every((word) => haystack.includes(word));
}

export function homeLibraryMatchesSearch(
  book: HomeLibraryBook,
  query: string,
  locale?: string,
): boolean {
  return matchesWords(book, searchWords(query, locale), locale);
}

export function selectHomeLibraryBooks(
  books: readonly HomeLibraryBook[],
  query: HomeLibraryQuery,
  locale?: string,
): { books: HomeLibraryBook[]; unknownCount: number } {
  const selected: HomeLibraryBook[] = [];
  let unknownCount = 0;

  const words = searchWords(query.query, locale);
  for (const book of uniqueHomeLibraryBooks(books)) {
    const membership = homeLibraryMembership(book);
    if (membership !== 'unknown' && membership !== query.membership) continue;
    let unknown = membership === 'unknown';

    if (query.status !== 'all') {
      const intent = book.intent;
      const status = query.status === 'reading' ? homeLibraryIsReading(book)
        : intent.status !== 'ready' ? 'unknown' : query.status === 'wanted' ? intent.value.wanted : intent.value.completed;
      if (status === false) continue;
      unknown ||= status === 'unknown';
    }

    if (query.withNotes) {
      const notes = book.notes;
      if (notes.status === 'ready' && !(notes.value.withNotes > 0)) continue;
      unknown ||= notes.status !== 'ready';
    }

    if (query.missingSource) {
      const source = book.source;
      if (source.status === 'ready' && source.value !== 'missing') continue;
      unknown ||= source.status !== 'ready';
    }

    if (!matchesWords(book, words, locale)) continue;
    if (unknown) {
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
  const registered = uniqueHomeLibraryBooks(input), compareTimestamps = timestampOrder();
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
      const order = compareTimestamps(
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

      const wantedAtOrder = compareTimestamps(
        a.intent.status === 'ready' ? a.intent.value.wantedAt : undefined,
        b.intent.status === 'ready' ? b.intent.value.wantedAt : undefined,
      );
      return wantedAtOrder || compareHomeLibraryIds(a.bookId, b.bookId);
    });

  const completed = active
    .filter((book) => book.intent.status === 'ready' && book.intent.value.completed)
    .sort((a, b) => {
      const completedAtOrder = compareTimestamps(
        a.intent.status === 'ready' ? a.intent.value.completedAt : undefined,
        b.intent.status === 'ready' ? b.intent.value.completedAt : undefined,
      );
      if (completedAtOrder) return completedAtOrder;

      const aFormalRead = isFormalHomeLibraryRead(a);
      const bFormalRead = isFormalHomeLibraryRead(b);
      const lastReadOrder = compareTimestamps(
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
