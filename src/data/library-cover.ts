import {
  createDomainError, errorResult, isResult, isStableId, okResult, operationContextError, securityRejected,
  type OperationContext, type Result,
} from "./contracts";
import { bundledSampleEdition } from "../initialization-sample-identity";
import type { PublicationService } from "./publication-contracts";
import type { BookSummary, ReaderDataService } from "./reader-data-contracts";
import { validateBookDocumentV3, type BookDocumentV3 } from "./v3-models";

/** A cover is disposable presentation data, never evidence for repairing a source or note. */
export async function readLibraryBookCover(
  bookId: string,
  readerData: Pick<ReaderDataService, "loadBook">,
  publications: PublicationService,
  context: OperationContext,
  observeSource?: (source: Readonly<BookDocumentV3["source"]>) => void,
  sampleOnly = false,
): Promise<Result<string | null>> {
  context = { ...context };
  const contextError = operationContextError(context);
  if (contextError) return errorResult(context.operationId, contextError);
  const stopped = (): Result<string | null> => errorResult(context.operationId, createDomainError("cancelled", { message: "cover request cancelled" }));
  if (context.signal.aborted) return stopped();
  if (!isStableId(bookId) || context.bookId !== undefined && context.bookId !== bookId) {
    return errorResult(context.operationId, securityRejected("invalid cover book identity"));
  }
  if (!publications.readCover) return okResult(context.operationId, null);
  const operation = { ...context, bookId };
  const loaded = await readerData.loadBook(bookId, operation);
  if (context.signal.aborted) return stopped();
  if (!isResult(loaded) || loaded.operationId !== context.operationId) return errorResult(context.operationId, securityRejected("invalid cover book Result"));
  if (!loaded.ok) return loaded;
  const valid = validateBookDocumentV3(loaded.value);
  if (!valid.ok || valid.value.bookId !== bookId || valid.value.metadata.format !== "epub") {
    return errorResult(context.operationId, securityRejected("invalid cover book document"));
  }
  const { path, byteSize, sha256 } = valid.value.source;
  if (sampleOnly && bundledSampleEdition(valid.value.source) === null) {
    return okResult(context.operationId, null);
  }
  observeSource?.({ ...valid.value.source });
  if (context.signal.aborted) return stopped();
  const ref = { sourceId: bookId, format: "epub" as const, relativePath: path };
  const result = sampleOnly
    ? await publications.readCover(ref, operation, { byteSize, sha256 })
    : await publications.readCover(ref, operation);
  if (context.signal.aborted) return stopped();
  if (!isResult(result) || result.operationId !== context.operationId) return errorResult(context.operationId, securityRejected("invalid cover Result"));
  if (!result.ok) return result;
  // The adapter owns image validation; the UI bridge still refuses arbitrary URLs from a capability.
  if (result.value !== null && (typeof result.value !== "string"
    || result.value.length > Math.ceil(8 * 1024 * 1024 / 3) * 4 + 64
    || !/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(result.value))) {
    return errorResult(context.operationId, securityRejected("invalid cover image URL"));
  }
  return okResult(context.operationId, result.value);
}

function commonIdPrefixLength(left: string, right?: string): number {
  if (right === undefined) return 0;
  const limit = Math.min(left.length, right.length);
  let length = 0;
  while (length < limit && left.charCodeAt(length) === right.charCodeAt(length)) length++;
  return length;
}

/** Group by displayed metadata, not by the filtered result order or a transient row number. */
export function libraryIdentityLabels(books: readonly BookSummary[]): ReadonlyMap<string, string> {
  const groups = new Map<string, Set<string>>();
  for (const book of books) {
    if (typeof book.bookId !== "string") continue;
    const metadata = book.metadata as { title?: unknown; authors?: unknown } | undefined;
    const title = typeof metadata?.title === "string" ? metadata.title : "";
    const authors = Array.isArray(metadata?.authors) ? metadata.authors.filter((author) => typeof author === "string").join(", ") : "";
    const key = JSON.stringify([title, authors].map((value) => value.normalize("NFKC").replace(/\s+/gu, " ").trim()));
    let group = groups.get(key);
    if (!group) { group = new Set(); groups.set(key, group); }
    group.add(book.bookId);
  }
  const labels = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.size < 2) continue;
    // Only immediate neighbors can share the longest prefix in code-unit order.
    const sorted = [...group].sort();
    const lengths = new Map<string, number>();
    let previous = 0;
    for (let at = 0; at < sorted.length; at++) {
      const id = sorted[at];
      const next = commonIdPrefixLength(id, sorted[at + 1]);
      lengths.set(id, Math.max(8, Math.max(previous, next) + 1));
      previous = next;
    }
    for (const id of group) labels.set(id, id.slice(0, lengths.get(id)));
  }
  return labels;
}
