import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "./data/contracts";
import type { ImportPreview, ReaderDataService } from "./data/reader-data-contracts";
import type { PublicationService } from "./data/publication-contracts";
import { validateBookDocumentV3 } from "./data/v3-models";
import { bundledSampleEdition } from "./initialization-sample-identity";
import { BUNDLED_SAMPLE, BUNDLED_SAMPLE_BASE64 } from "./initialization-sample-resource";

export { BUNDLED_SAMPLE, BUNDLED_SAMPLE_THUMBNAIL } from "./initialization-sample-resource";
export type SampleAddition =
  | { kind: "ready"; bookId: string; existing: boolean }
  | { kind: "source-unavailable"; bookId: string }
  | { kind: "choose-existing"; bookIds: readonly string[] }
  | { kind: "pending"; imports: readonly ImportPreview[]; bookId?: string };
export interface SampleTarget {
  readonly root: string;
  readonly workspaceId: string;
  readonly service: ReaderDataService;
  readonly publication: PublicationService;
  /** Data ownership, not whether the originating UI still wants to navigate. */
  readonly isCurrent: () => boolean;
  /** Verified write receipt; unlike a ready outcome, no-op adoption never emits it. */
  readonly onLibraryChanged?: (bookId: string) => void;
}
export interface SampleResume { attemptId: string; token: string }

/** No startup side effects: the compressed EPUB remains an inert literal until
 * an explicit create-with-sample or manual add action calls this function. */
export function decodeBundledSample(): Uint8Array {
  const binary = atob(BUNDLED_SAMPLE_BASE64);
  if (binary.length !== BUNDLED_SAMPLE.byteSize) throw new Error("Bundled EPUB byte size changed");
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

/** Existing IDs are accepted only after ordinary import's duplicate result or
 * an explicit UI choice. This verifies an active relationship; removed Books must
 * first pass the normal source-restoration and membership transition below. */
export async function verifySampleBook(target: SampleTarget, bookId: string, context: OperationContext, existing = true): Promise<Result<SampleAddition>> {
  const { service, publication, isCurrent } = target;
  if (!isCurrent() || context.signal.aborted) return errorResult(context.operationId, createDomainError("cancelled"));
  const book = await service.loadBook(bookId, { ...context, bookId });
  if (!book.ok) return book;
  const checked = validateBookDocumentV3(book.value);
  const edition = checked.ok ? bundledSampleEdition(checked.value.source) : null;
  if (!checked.ok || checked.value.bookId !== bookId || edition === null || !existing && edition !== BUNDLED_SAMPLE.contentVersion) {
    return errorResult(context.operationId, createDomainError("conflict", { message: "Sample source relationship changed; no book was adopted" }));
  }
  if (checked.value.libraryMetadata?.removedFromLibraryAt !== undefined) return errorResult(context.operationId,
    createDomainError("conflict", { message: "The sample Book is off-shelf; restore its registered source and membership before reporting it ready" }));
  if (!isCurrent() || context.signal.aborted) return errorResult(context.operationId, createDomainError("cancelled"));
  const opened = await publication.open({ sourceId: bookId, format: "epub", relativePath: checked.value.source.path },
    { ...context, bookId }, { expectedSha256: checked.value.source.sha256 });
  if (!opened.ok) return ["missing", "source-changed"].includes(opened.error.code)
    ? okResult(context.operationId, { kind: "source-unavailable", bookId }) : opened;
  // Cleanup must finish even after the UI leaves or the plugin cancels work.
  let closed;
  try { closed = await opened.value.close({ ...context, bookId, signal: new AbortController().signal }); }
  catch (cause) { return errorResult(context.operationId, createDomainError("failed", { message: "Sample source verification cleanup failed", cause })); }
  if (!closed.ok) return closed;
  if (!isCurrent() || context.signal.aborted) return errorResult(context.operationId, createDomainError("cancelled"));
  return okResult(context.operationId, { kind: "ready", bookId, existing });
}

async function adoptExistingSampleBook(target: SampleTarget, bookId: string, bytes: Uint8Array,
  context: OperationContext): Promise<Result<SampleAddition>> {
  const { service, workspaceId, isCurrent } = target;
  if (!isCurrent() || context.signal.aborted) return errorResult(context.operationId, createDomainError("cancelled"));
  const loaded = await service.loadBook(bookId, { ...context, bookId });
  if (!loaded.ok) return errorResult(context.operationId, loaded.error);
  const checked = validateBookDocumentV3(loaded.value);
  if (!checked.ok || checked.value.bookId !== bookId || bundledSampleEdition(checked.value.source) !== BUNDLED_SAMPLE.contentVersion) {
    return errorResult(context.operationId,
      createDomainError("conflict", { message: "Sample source relationship changed; no book was adopted" }));
  }
  if (checked.value.libraryMetadata?.removedFromLibraryAt === undefined) return verifySampleBook(target, bookId, context);
  if (!service.restoreBookSource || !service.setLibraryRemoval) return errorResult(context.operationId,
    createDomainError("unsupported", { message: "Putting the existing sample back requires the normal source and membership restore operations" }));

  const expectedSource = { path: checked.value.source.path, byteSize: checked.value.source.byteSize, sha256: checked.value.source.sha256 };
  let changed = false;
  try {
    const sourceContext = { ...context, operationId: `${context.operationId}-sample-source`, bookId };
    const restored = await service.restoreBookSource({ workspaceId, bookId, expectedSource, bytes }, sourceContext);
    if (!restored.ok) return errorResult(context.operationId, restored.error);
    if (restored.value.kind !== "book-source-restored" || restored.value.workspaceId !== workspaceId || restored.value.bookId !== bookId
      || !["restored", "already-present"].includes(restored.value.status)) return errorResult(context.operationId,
      createDomainError("conflict", { message: "The existing sample source restoration was not confirmed" }));
    changed = restored.operationId === sourceContext.operationId && restored.value.status === "restored";
    if (!isCurrent() || context.signal.aborted) return errorResult(context.operationId, createDomainError("cancelled"));

    const membershipContext = { ...context, operationId: `${context.operationId}-sample-membership`, bookId };
    const membership = await service.setLibraryRemoval({ workspaceId, bookId, expectedDocument: checked.value, removed: false }, membershipContext);
    if (!membership.ok) return errorResult(context.operationId, membership.error);
    const active = validateBookDocumentV3(membership.value.book);
    if (membership.value.kind !== "library-removal-updated" || !active.ok || active.value.bookId !== bookId
      || active.value.libraryMetadata?.removedFromLibraryAt !== undefined || active.value.source.path !== expectedSource.path
      || active.value.source.sha256 !== expectedSource.sha256 || active.value.source.byteSize !== expectedSource.byteSize) {
      return errorResult(context.operationId, createDomainError("conflict", { message: "The sample was not confirmed back in the library" }));
    }
    changed ||= membership.operationId === membershipContext.operationId;
    return verifySampleBook(target, bookId, context);
  } finally {
    if (changed) target.onLibraryChanged?.(bookId);
  }
}

/** An explicit choice among duplicate sample identities may put a removed one back
 * using the same registered-source restore and membership transition as normal import. */
export async function adoptExistingBundledSample(target: SampleTarget, bookId: string, context: OperationContext): Promise<Result<SampleAddition>> {
  let bytes: Uint8Array;
  try { bytes = decodeBundledSample(); }
  catch (cause) { return errorResult(context.operationId, createDomainError("failed", { message: "Bundled sample could not be decoded", cause })); }
  return adoptExistingSampleBook(target, bookId, bytes, context);
}

/** No sample registry, fixed bookId or overwrite decision. The normal importer
 * alone identifies duplicates and mints IDs; even matching bytes do not resume
 * a checkpoint unless the user explicitly selects its current attempt/token. */
export async function addBundledSample(target: SampleTarget, context: OperationContext, resume?: SampleResume): Promise<Result<SampleAddition>> {
  const { root, workspaceId, service, isCurrent } = target;
  if (!isCurrent() || context.signal.aborted || service.workspaceRoot !== root) return errorResult(context.operationId, createDomainError("stale"));
  if (!service.validateExistingWorkspace) return errorResult(context.operationId, createDomainError("unsupported"));
  const checked = await service.validateExistingWorkspace(context, workspaceId);
  if (!checked.ok) return checked;
  if (checked.value.workspaceId !== workspaceId || !isCurrent() || context.signal.aborted) return errorResult(context.operationId, createDomainError("stale"));
  let bytes: Uint8Array;
  try { bytes = decodeBundledSample(); }
  catch (cause) { return errorResult(context.operationId, createDomainError("failed", { message: "Bundled sample could not be decoded", cause })); }
  const result = await service.importBook({ fileName: BUNDLED_SAMPLE.fileName, bytes, ...(resume ? { resumeImport: { ...resume } } : {}) }, context);
  if (!result.ok) return result;
  if (result.value.kind === "interrupted-import") return okResult(context.operationId, { kind: "pending", imports: result.value.imports.map(item => ({ ...item })) });
  if (result.value.kind === "duplicate-source") {
    const ids = [...result.value.existingBookIds];
    if (ids.length !== 1) return okResult(context.operationId, { kind: "choose-existing", bookIds: ids });
    return adoptExistingSampleBook(target, ids[0], bytes, context);
  }
  const bookId = result.value.bookId;
  if (result.operationId === context.operationId) target.onLibraryChanged?.(bookId);
  if (result.value.settlementPending) {
    const inventory = await service.queryImports?.(context);
    const imports = inventory?.ok ? inventory.value.imports.filter(item => item.bookId === bookId
      && item.sha256 === BUNDLED_SAMPLE.sha256 && item.byteSize === BUNDLED_SAMPLE.byteSize).map(item => ({ ...item })) : [];
    return okResult(context.operationId, { kind: "pending", imports, bookId });
  }
  return verifySampleBook(target, bookId, context, false);
}
