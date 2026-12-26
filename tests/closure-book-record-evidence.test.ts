import { expect, it } from "vitest";
import {
  bookRecordReplacementPrefix, decodeBookRecordImportEvidence, recordImportRaw,
  type BookRecordImportEvidence, type BookRecordReplacementEvidence,
} from "../src/data/book-record-import-evidence";

const bookId = "123e4567-e89b-12d3-a456-426614174001";
const original: BookRecordImportEvidence = {
  kind: "book-record-import", version: 1, workspaceId: "record-test", bookId, archiveBookId: "archive-test",
  manifestSha256: "a".repeat(64), markerSha256: "b".repeat(64), timestamp: "2026-12-09T00:00:00.000Z",
  before: { note: "legacy-note", state: "legacy-state", book: "legacy-book" },
  after: { note: "c".repeat(64), state: "d".repeat(64), book: "e".repeat(64) },
};

it("separates legacy journal strings from replacement proof and position fields", () => {
  expect(decodeBookRecordImportEvidence(recordImportRaw(original), bookId)).toEqual(original);
  expect(decodeBookRecordImportEvidence(recordImportRaw(original), bookId, 1)).toBeUndefined();
  const replacement: BookRecordReplacementEvidence = {
    ...original, version: 2, sequence: 1,
    before: { note: null, state: null, book: "1".repeat(64) },
    summary: { annotations: 0, bookmarks: 0, note: "missing", position: { updatedAt: "2026-12-09" } },
  };
  expect(decodeBookRecordImportEvidence(recordImportRaw(replacement), bookId, 1)).toEqual(replacement);
  expect(decodeBookRecordImportEvidence(recordImportRaw({ ...replacement,
    summary: { ...replacement.summary, position: { updatedAt: "2026-12-09", unknown: true } },
  }), bookId, 1)).toBeUndefined();
  expect(decodeBookRecordImportEvidence(recordImportRaw({ ...replacement,
    before: { ...replacement.before, book: null },
  }), bookId, 1)).toBeUndefined();
});

it("counts only changed writes and stops on a hole in journal publication order", () => {
  const replacement: BookRecordReplacementEvidence = {
    ...original, version: 2, sequence: 1,
    before: { note: original.after.note, state: null, book: "1".repeat(64) },
    summary: { annotations: 0, bookmarks: 0, note: "present" },
  };
  expect(bookRecordReplacementPrefix(replacement, replacement.after)).toEqual(new Set(["state", "book"]));
  expect(bookRecordReplacementPrefix(replacement, { ...replacement.before, book: replacement.after.book })).toBeUndefined();
  expect(bookRecordReplacementPrefix(replacement, { ...replacement.before, state: replacement.after.state })).toEqual(new Set(["state"]));
});
