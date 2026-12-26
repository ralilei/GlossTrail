import { describe, expect, it } from "vitest";
import {
  groupHomeLibraryBooks, homeLibraryDuration, homeLibraryGridColumns, homeLibraryIdentityLabels, homeLibraryIsReading,
  homeLibraryMatchesSearch, homeLibraryTrustedProgress, selectHomeLibraryBooks, sortHomeLibraryBooks,
  uniqueHomeLibraryBooks, type HomeLibraryBook, type HomeLibraryQuery,
} from "../src/home-library-model";

const ready = <T>(value: T) => ({ status: "ready" as const, value });
function book(id: string, change: Partial<HomeLibraryBook> = {}): HomeLibraryBook {
  return { bookId: id, title: id, authors: [], libraryMembership: ready("active" as const), reading: ready({ hasResume: false, hasHistory: false }),
    intent: ready({ wanted: false, completed: false }), source: ready("available" as const), notes: ready({ highlights: 0, withNotes: 0 }), ...change };
}
const query: HomeLibraryQuery = { query: "", status: "all", membership: "active", withNotes: false, missingSource: false, sort: "recent" };
const text = (key: string, ...args: unknown[]) => args.reduce<string>((out, value, at) => out.replace(`{${at}}`, String(value)), key);

describe("home/library read-only projections", () => {
  it("deduplicates registered identities and never invents continuation for imported unread books", () => {
    const one = book("one"), two = book("two");
    expect(uniqueHomeLibraryBooks([one, one, two]).map(b => b.bookId)).toEqual(["one", "two"]);
    const groups = groupHomeLibraryBooks([one, two]);
    expect(groups.books).toHaveLength(2); expect(groups.continuation).toEqual([]); expect(groups.recent).toHaveLength(2);
    expect(homeLibraryTrustedProgress(one)).toBeNull();
  });
  it("filters by explicit library membership, hides removed books from home, and fails closed on unknown membership", () => {
    const active = book("active"), removed = book("removed", { libraryMembership: ready("removed"),
      reading: ready({ hasResume: true, hasHistory: true }), intent: ready({ wanted: true, completed: false }) });
    const unknown = book("unknown", { libraryMembership: { status: "loading" } });
    expect(selectHomeLibraryBooks([active, removed, unknown], query)).toMatchObject({ books: [active], unknownCount: 1 });
    expect(selectHomeLibraryBooks([active, removed, unknown], { ...query, membership: "removed" })).toMatchObject({ books: [removed], unknownCount: 1 });
    const groups = groupHomeLibraryBooks([active, removed, unknown]);
    expect(groups.books).toEqual([active]); expect(groups.continuation).toEqual([]); expect(groups.wanted).toEqual([]);
    expect(groups.incomplete).toBe(true);
  });
  it("reuses metadata-collision identity rules without labeling ordinary or repeated identities", () => {
    const one = book("12345678-1234-4234-8234-123456789abc", { title: "Ｓｈａｒｅｄ", authors: ["A, B"] });
    const two = book("87654321-1234-4234-8234-123456789abc", { title: "Shared", authors: ["A", "B"] });
    const differentAuthor = book("other-author", { title: "Shared", authors: ["C"] });
    const entries = [one, two, one, differentAuthor], before = structuredClone(entries);
    const labels = homeLibraryIdentityLabels(entries);
    expect([...labels]).toEqual([[one.bookId, "12345678"], [two.bookId, "87654321"]]);
    expect(homeLibraryIdentityLabels([...entries].reverse())).toEqual(labels);
    expect(homeLibraryIdentityLabels([one, one]).size).toBe(0);
    expect(entries).toEqual(before);
  });
  it("extends colliding book-ID prefixes until the visible identities differ", () => {
    const ids = ["12345678-1234-4234-8234-123456789abc", "12345678-1234-4234-8234-123456789abd"];
    const entries = ids.map(id => book(id, { title: "Same title", authors: ["Same author"] }));
    const labels = homeLibraryIdentityLabels(entries);
    expect(new Set(labels.values()).size).toBe(2);
    for (const id of ids) { expect(id.startsWith(labels.get(id)!)).toBe(true); expect(labels.get(id)!.length).toBeGreaterThan(8); }
    expect(homeLibraryIdentityLabels([...entries].reverse())).toEqual(labels);
  });
  it("uses explicit completion, independently retains wanted, and does not infer completion from 100%", () => {
    const both = book("both", { reading: ready({ hasResume: true, hasHistory: true, progress: 1 }), intent: ready({ wanted: true, completed: true }) });
    expect(homeLibraryIsReading(both)).toBe(false);
    expect(selectHomeLibraryBooks([both], { ...query, status: "wanted" }).books).toEqual([both]);
    expect(selectHomeLibraryBooks([both], { ...query, status: "completed" }).books).toEqual([both]);
    const notComplete = { ...both, intent: ready({ wanted: true, completed: false }) };
    expect(homeLibraryIsReading(notComplete)).toBe(true); expect(homeLibraryTrustedProgress(notComplete)).toBe(100);
  });
  it("keeps unknown facts distinct from false and reports partial intersections", () => {
    const unknown = book("unknown", { notes: { status: "unknown" }, intent: { status: "loading" }, source: { status: "error", message: "unreadable" } });
    const noResume = book("no-resume", { intent: { status: "unknown" } });
    expect(homeLibraryIsReading(unknown)).toBe(false); // the known absence of a formal position is sufficient
    expect(homeLibraryIsReading(book("position", { reading: ready({ hasResume: true, hasHistory: true }), intent: { status: "unknown" } }))).toBe("unknown");
    expect(homeLibraryIsReading(noResume)).toBe(false);
    expect(selectHomeLibraryBooks([unknown], query)).toMatchObject({ books: [unknown], unknownCount: 0 });
    expect(selectHomeLibraryBooks([unknown], { ...query, withNotes: true })).toMatchObject({ books: [], unknownCount: 1 });
    expect(selectHomeLibraryBooks([unknown], { ...query, missingSource: true })).toMatchObject({ books: [], unknownCount: 1 });
    expect(selectHomeLibraryBooks([unknown], { ...query, query: "not present", withNotes: true }).unknownCount).toBe(0);
  });
  it("uses multiword AND across title and authors, case folding and normalized whitespace", () => {
    const entry = book("stable", { title: "Thinking, Fast and Slow", authors: ["Daniel Kahneman"] });
    expect(homeLibraryMatchesSearch(entry, "  FAST  \t kahneman \n")).toBe(true);
    expect(homeLibraryMatchesSearch(entry, "FAST absent")).toBe(false);
    expect(homeLibraryMatchesSearch(book("wide", { title: "ＦＡＳＴ" }), "fast")).toBe(true);
  });
  it("intersects all filters without changing source snapshots or note counts", () => {
    const matching = book("match", { title: "Read me", intent: ready({ wanted: true, completed: false }), source: ready("missing" as const), notes: ready({ highlights: 12, withNotes: 3 }) });
    const other = book("other", { ...matching, bookId: "other", source: ready("available" as const) });
    const input = [other, matching], original = structuredClone(input);
    expect(selectHomeLibraryBooks(input, { ...query, query: "me", status: "wanted", missingSource: true, withNotes: true }).books).toEqual([matching]);
    expect(input).toEqual(original);
  });
  it("sorts formal readings first, unread registrations by added time, then title and stable ID", () => {
    const input = [book("unread-old", { addedAt: "2026-01-01T00:00:00Z" }), book("read", {
      reading: ready({ hasResume: true, hasHistory: true, lastReadAt: "2025-01-01T00:00:00Z" }) }),
    book("unread-new", { addedAt: "2026-11-01T00:00:00Z" })];
    expect(sortHomeLibraryBooks(input, "recent").map(b => b.bookId)).toEqual(["read", "unread-new", "unread-old"]);
    expect(sortHomeLibraryBooks(input, "added")[0].bookId).toBe("unread-new");
    expect(sortHomeLibraryBooks([book("b", { title: "same" }), book("a", { title: "same" })], "title").map(b => b.bookId)).toEqual(["a", "b"]);
  });
  it("has deterministic home ties independent of input order and never uses arbitrary update times", () => {
    const a = book("a", { reading: ready({ hasResume: true, hasHistory: true, lastReadAt: "2026-11-09T12:00:00Z" }) });
    const b = { ...a, bookId: "b", title: "earlier title" };
    expect(groupHomeLibraryBooks([b, a]).continuation.map(item => item.bookId)).toEqual(["a", "b"]);
    expect(groupHomeLibraryBooks([a, b]).continuation.map(item => item.bookId)).toEqual(["a", "b"]);
    const invalid = book("invalid", { reading: ready({ hasResume: true, hasHistory: true, lastReadAt: "not a date" }) });
    expect(sortHomeLibraryBooks([invalid, a], "recent")[0]).toBe(a);
  });
  it("keeps independent marked shelves even when books overlap and caps each shelf at 5/8/8", () => {
    const input = Array.from({ length: 22 }, (_, i) => book(String(i).padStart(2, "0"), {
      reading: ready({ hasResume: i < 7, hasHistory: true, lastReadAt: `2026-11-${String(28 - i).padStart(2, "0")}T00:00:00Z` }),
      intent: ready({ wanted: i < 15, completed: i >= 7 }),
    }));
    const groups = groupHomeLibraryBooks(input);
    expect(groups.reading).toHaveLength(7); expect(groups.wanted).toHaveLength(15); expect(groups.completed).toHaveLength(15);
    expect(groups.continuation).toEqual(input.slice(0, 5)); expect(groups.wantedShelf).toEqual(input.slice(0, 8));
    expect(groups.completedShelf).toEqual(input.slice(7, 15));
    expect(input[0].intent).toEqual(ready({ wanted: true, completed: false }));
  });
  it("orders the completed shelf by explicit completion time rather than requiring a reading position", () => {
    const latest = book('z', { intent: ready({ wanted: false, completed: true, completedAt: '2026-04-12T00:00:00Z' }) });
    const old = book('a', { intent: ready({ wanted: false, completed: true, completedAt: '2026-04-01T00:00:00Z' }),
      reading: ready({ hasResume: true, hasHistory: true, lastReadAt: '2026-05-01T00:00:00Z' }) });
    expect(groupHomeLibraryBooks([old, latest]).completedShelf).toEqual([latest, old]);
  });
  it("uses existing wanted order, then wanted timestamps and stable IDs", () => {
    const input = [book("b", { intent: ready({ wanted: true, completed: false }) }), book("a", { intent: ready({ wanted: true, completed: false }) }),
      book("ordered", { intent: ready({ wanted: true, completed: false, wantedOrder: 2 }) }),
      book("timed", { intent: ready({ wanted: true, completed: false, wantedAt: "2026-11-09T00:00:00Z" }) })];
    expect(groupHomeLibraryBooks(input).wanted.map(b => b.bookId)).toEqual(["ordered", "timed", "a", "b"]);
  });
  it.each([undefined, NaN, -0.1, 1.1, Infinity])("does not manufacture a percentage for invalid progress %s", progress => {
    expect(homeLibraryTrustedProgress(book("bad", { reading: ready({ hasResume: true, hasHistory: true, progress }) }))).toBeNull();
  });
  it.each([[0, 0], [0.425, 42], [1, 100]] as const)("uses only an explicit validated progress value (%s)", (progress, percent) => {
    const recorded = book("recorded", { reading: ready({ hasResume: true, hasHistory: true, progress }) });
    expect(homeLibraryTrustedProgress(recorded)).toBe(percent);
  });
  it("keeps trusted progress available for formal history without a resumable position", () => {
    expect(homeLibraryTrustedProgress(book("history", { reading: ready({ hasResume: false, hasHistory: true, progress: 0.6 }) }))).toBe(60);
    expect(homeLibraryTrustedProgress(book("not-read", { reading: ready({ hasResume: false, hasHistory: false, progress: 0.6 }) }))).toBeNull();
  });
  it("keeps missing-source books registered and distinguishes genuine history from an explicit finish", () => {
    const missing = book("missing", { source: ready("missing" as const), reading: ready({ hasResume: false, hasHistory: true, progress: 1 }) });
    const finished = book("finished", { intent: ready({ wanted: true, completed: true }) }); // No resume or history.
    const groups = groupHomeLibraryBooks([missing, finished]); expect(groups.books).toEqual([missing, finished]);
    expect(groups.completedShelf).toEqual([finished]); expect(groups.wantedShelf).toEqual([finished]);
  });
  it("withholds the fallback shelf while facts are pending, but keeps verified unread books when a sibling failed", () => {
    const pending = book("pending", { reading: { status: "loading" } });
    const pendingGroups = groupHomeLibraryBooks([pending]);
    expect(pendingGroups.incomplete).toBe(true); expect(pendingGroups.pending).toBe(true);
    expect(pendingGroups.continuation).toEqual([]); expect(pendingGroups.recent).toEqual([]);
    const resolved = book("pending", { reading: ready({ hasResume: true, hasHistory: true, progress: 0.03 }) });
    expect(groupHomeLibraryBooks([resolved]).continuation).toEqual([resolved]);
    expect(groupHomeLibraryBooks([resolved]).recent).toEqual([]);

    const failed = book("failed", { reading: { status: "error", message: "controlled state failure" } });
    const verifiedUnread = book("verified-unread");
    const failedGroups = groupHomeLibraryBooks([failed, verifiedUnread]);
    expect(failedGroups.incomplete).toBe(true); expect(failedGroups.pending).toBe(false);
    expect(failedGroups.recent).toEqual([verifiedUnread]);
  });
  it("does not repeat completed books in the recently-added fallback", () => {
    const done = book("done", { reading: ready({ hasResume: true, hasHistory: true }), intent: ready({ wanted: false, completed: true }) });
    const unread = book("unread"), groups = groupHomeLibraryBooks([done, unread]);
    expect(groups.continuation).toEqual([]); expect(groups.wantedShelf).toEqual([]);
    expect(groups.recent).toEqual([unread]); expect(groups.completedShelf).toEqual([done]);
  });
  it("calculates grid columns from inner width and font scale, with 393px root producing two", () => {
    expect(homeLibraryGridColumns(393 - 40)).toBe(2); expect(homeLibraryGridColumns(400 - 40)).toBe(3);
    expect(homeLibraryGridColumns(320 - 32)).toBe(2); expect(homeLibraryGridColumns(1120)).toBe(8);
    expect(homeLibraryGridColumns(353, 2)).toBe(1); expect(homeLibraryGridColumns(0)).toBe(1);
  });
  it("formats durations from seconds without pretending unknown or subminute time is zero", () => {
    expect(homeLibraryDuration(0, text)).toBe("0 min"); expect(homeLibraryDuration(59, text)).toBe("Less than 1 minute");
    expect(homeLibraryDuration(90, text)).toBe("1 min"); expect(homeLibraryDuration(4500, text)).toBe("1 h 15 min");
    expect(homeLibraryDuration(NaN, text)).toBe("Unavailable");
  });
});
