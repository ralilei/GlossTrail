import { errorResult, okResult, securityRejected, type BookId, type OperationContext, type Result } from "./contracts";
import type { ReaderDataService } from "./reader-data-contracts";
import { validateBookDocumentV3 } from "./v3-models";

export interface G2DuplicateChoice {
  bookId: BookId;
  label: string;
  removed?: true;
}

/** Use validated persisted identities, not user-supplied file names, for duplicate choices. */
export async function loadG2DuplicateChoices(
  ids: readonly BookId[],
  data: ReaderDataService,
  context: OperationContext,
): Promise<Result<readonly G2DuplicateChoice[]>> {
  if (!Array.isArray(ids) || ids.length === 0) {
    return errorResult(context.operationId, securityRejected('missing duplicate G2 book identities'));
  }

  const seen = new Set<BookId>();
  const choices: G2DuplicateChoice[] = [];

  for (const id of ids as readonly BookId[]) {
    if (context.signal.aborted) {
      return errorResult(context.operationId, { code: 'cancelled', retryable: false });
    }

    if (seen.has(id)) {
      return errorResult(context.operationId, securityRejected('duplicate G2 book identity'));
    }
    seen.add(id);

    const loaded = await data.loadBook(id, context);
    if (!loaded.ok) return loaded;

    const validated = validateBookDocumentV3(loaded.value);
    if (!validated.ok || validated.value.bookId !== id) {
      return errorResult(context.operationId, securityRejected('invalid duplicate G2 BookDocument'));
    }

    const sourceName = validated.value.source.path.split('/').pop();
    choices.push({
      bookId: id,
      ...(validated.value.libraryMetadata?.removedFromLibraryAt ? { removed: true as const } : {}),
      label: `${validated.value.metadata.title} (${sourceName}, ${id.slice(0, 8)})`,
    });
  }

  return okResult(context.operationId, choices);
}
