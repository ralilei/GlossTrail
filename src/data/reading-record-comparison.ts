import { sameJsonValue } from "./contracts";
import { isUtcTimestamp, type BookDocumentV3, type ReadingStateV3 } from "./v3-models";

export interface BookRecordChangeEvidence {
  at: string;
  source: "annotation" | "annotation-deletion" | "bookmark" | "reading-position";
}

export type BookRecordDifference = "note-body" | "note-document" | "reading-position" | "reading-state" | "annotations" | "bookmarks";

export function latestRecordedBookChange(
  book: BookDocumentV3,
  resumeUpdatedAt: string | undefined,
): BookRecordChangeEvidence | undefined {
  let latest: BookRecordChangeEvidence | undefined;
  let latestMilliseconds = -Infinity;

  const consider = (
    at: string | undefined,
    source: 'annotation-deletion' | 'annotation' | 'bookmark' | 'reading-position',
  ): void => {
    if (!isUtcTimestamp(at)) return;
    const milliseconds = Date.parse(at);
    if (milliseconds > latestMilliseconds) {
      latestMilliseconds = milliseconds;
      latest = { at: new Date(milliseconds).toISOString(), source };
    }
  };

  for (const tombstone of book.tombstones ?? []) {
    if (tombstone.status === 'finalized') consider(tombstone.finalizedAt, 'annotation-deletion');
  }
  for (const annotation of book.annotations) {
    consider(annotation.createdAt, 'annotation');
    consider(annotation.updatedAt, 'annotation');
  }
  for (const bookmark of book.bookmarks ?? []) {
    consider(bookmark.createdAt, 'bookmark');
  }
  consider(resumeUpdatedAt, 'reading-position');

  return latest;
}

export function sameBookReadingRecords(a: BookDocumentV3, b: BookDocumentV3): boolean {
  return (
    sameJsonValue(a.annotations, b.annotations) &&
    sameJsonValue(a.bookmarks ?? [], b.bookmarks ?? []) &&
    sameJsonValue(a.tombstones ?? [], b.tombstones ?? [])
  );
}

export function sameSavedReadingPosition(a: ReadingStateV3, b: ReadingStateV3): boolean {
  return sameJsonValue(a.resume ?? null, b.resume ?? null);
}

export function compareReplaceableState(
  a: ReadingStateV3,
  b: ReadingStateV3,
): BookRecordDifference[] {
  const position = (state: ReadingStateV3) =>
    state.resume && { locator: state.resume.locator, progress: state.resume.progress ?? null };
  const resumeMetadata = (state: ReadingStateV3) =>
    state.resume
      ? { updatedAt: state.resume.updatedAt, deviceId: state.resume.deviceId ?? null }
      : null;

  const differences: BookRecordDifference[] = [];
  if (!sameJsonValue(position(a) ?? null, position(b) ?? null)) differences.push('reading-position');

  const replaceableState = (state: ReadingStateV3) => ({
    lastOpenedAt: state.lastOpenedAt ?? null,
    portableView: state.portableView ?? null,
    resumeMetadata: resumeMetadata(state),
  });
  if (!sameJsonValue(replaceableState(a), replaceableState(b))) {
    differences.push('reading-state');
  }

  return differences;
}

export function sameReplaceableReadingState(a: ReadingStateV3, b: ReadingStateV3): boolean {
  return sameJsonValue(a, { ...b, bookId: a.bookId, revision: a.revision });
}
