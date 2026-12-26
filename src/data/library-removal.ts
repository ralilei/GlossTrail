import { invalidInput, isJsonObject, isStableId, type BookId, type DomainError } from "./contracts";
import { validateBookDocumentV3, type BookDocumentV3 } from "./v3-models";

export interface SetLibraryRemovalRequest {
  workspaceId: string;
  bookId: BookId;
  removed: boolean;
  /** Exact observed Book prestate, including its revision. Undo uses the committed removal, not a new observation. */
  expectedDocument: BookDocumentV3;
}

export interface LibraryRemovalUpdatedOutcome {
  kind: "library-removal-updated";
  book: BookDocumentV3;
}

export function validateSetLibraryRemovalRequest(value: unknown): DomainError | null {
  if (
    !isJsonObject(value) ||
    !isStableId(value.workspaceId) ||
    !isStableId(value.bookId) ||
    typeof value.removed !== 'boolean' ||
    Object.keys(value).some(
      (key) => !['workspaceId', 'bookId', 'removed', 'expectedDocument'].includes(key),
    )
  ) {
    return invalidInput('invalid explicit library removal request');
  }

  const expected = validateBookDocumentV3(value.expectedDocument);
  if (
    !expected.ok ||
    expected.value.bookId !== value.bookId ||
    (expected.value.libraryMetadata?.removedFromLibraryAt !== undefined) === value.removed
  ) {
    return invalidInput('invalid library removal prestate');
  }

  return null;
}
