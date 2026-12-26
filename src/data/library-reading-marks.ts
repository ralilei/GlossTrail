import { invalidInput, isJsonObject, isStableId, type BookId, type DomainError } from "./contracts";
import { validateBookDocumentV3, type BookDocumentV3 } from "./v3-models";

export type LibraryReadingMark = "want-to-read" | "completed";

/** An explicit desired value, not a toggle: retrying must never reverse an intention. */
export interface SetLibraryMarkRequest {
  bookId: BookId;
  mark: LibraryReadingMark;
  value: boolean;
  expectedRevision: number;
  expectedDocument?: BookDocumentV3;
}

export interface LibraryMarkUpdatedOutcome {
  kind: "library-mark-updated";
  book: BookDocumentV3;
  reused: boolean;
  /** Only a real change creates a working copy; cleanup never changes the verified mark outcome. */
  cleanup?: import("./workspace-artifacts").BookArtifactCleanup;
}

export function libraryMarkField(mark: LibraryReadingMark): 'wantToReadAt' | 'completedAt' {
  return mark === 'want-to-read' ? 'wantToReadAt' : 'completedAt';
}

export function validateSetLibraryMarkRequest(value: unknown): DomainError | null {
  if (
    !isJsonObject(value) ||
    !isStableId(value.bookId) ||
    !['want-to-read', 'completed'].includes(value.mark as string) ||
    typeof value.value !== 'boolean' ||
    !Number.isSafeInteger(value.expectedRevision) ||
    (value.expectedRevision as number) < 0 ||
    Object.keys(value).some(
      (key) => !['bookId', 'mark', 'value', 'expectedRevision', 'expectedDocument'].includes(key),
    )
  ) {
    return invalidInput('invalid explicit library-mark request');
  }

  if (value.expectedDocument !== undefined) {
    const expected = validateBookDocumentV3(value.expectedDocument);
    if (
      !expected.ok ||
      expected.value.bookId !== value.bookId ||
      expected.value.revision !== value.expectedRevision
    ) {
      return invalidInput('invalid library-mark construction snapshot');
    }
  }

  return null;
}
