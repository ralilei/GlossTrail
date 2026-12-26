import { createDomainError, errorResult, okResult, securityRejected, type BookId, type OperationContext, type Result } from "./contracts";
import type { PublicationHandle, PublicationService } from "./publication-contracts";
import type { ReaderDataService } from "./reader-data-contracts";
import { validateBookDocumentV3 } from "./v3-models";

/** A single G2 read-only open; cancellation never publishes a late handle. */
export class G2ReadonlySession {
  private generation = 0;
  private controller?: AbortController;
  private handle?: PublicationHandle;
  private disposed = false;

  constructor(private readonly data: ReaderDataService, private readonly publications: PublicationService) {}

  async open(bookId: BookId, context: OperationContext): Promise<Result<PublicationHandle>> {
    if (this.disposed) return errorResult(context.operationId, createDomainError("cancelled", { message: "reader closed" }));
    const generation = ++this.generation;
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const onAbort = () => controller.abort();
    context.signal.addEventListener("abort", onAbort, { once: true });
    if (context.signal.aborted) controller.abort();
    const operation = { ...context, bookId, generation, signal: controller.signal };
    try {
      if (controller.signal.aborted) return errorResult(context.operationId, createDomainError("cancelled"));
      const loaded = await this.data.loadBook(bookId, operation);
      if (controller.signal.aborted || generation !== this.generation) {
        return errorResult(context.operationId, createDomainError("stale"));
      }
      if (!loaded.ok) return loaded;
      const checked = validateBookDocumentV3(loaded.value);
      if (!checked.ok || checked.value.bookId !== bookId) {
        return errorResult(context.operationId, securityRejected("invalid G2 BookDocument"));
      }
      const opened = await this.publications.open({
        sourceId: bookId, format: "epub", relativePath: checked.value.source.path,
      }, operation, { expectedSha256: checked.value.source.sha256 });
      if (!opened.ok) return opened;
      if (controller.signal.aborted || generation !== this.generation || this.disposed) {
        const closed = await opened.value.close(operation);
        return closed.ok
          ? errorResult(context.operationId, createDomainError("stale"))
          : errorResult(context.operationId, createDomainError("partial", { message: "reader cleanup failed", cause: closed.error }));
      }
      const previous = this.handle;
      if (previous) {
        const closed = await previous.close(operation);
        if (!closed.ok) {
          const cleanup = await opened.value.close(operation);
          return errorResult(context.operationId, createDomainError("partial", { message: "reader cleanup failed", cause: { previous: closed.error, next: cleanup.ok ? undefined : cleanup.error } }));
        }
      }
      if (controller.signal.aborted || generation !== this.generation || this.disposed) {
        const closed = await opened.value.close(operation);
        return closed.ok
          ? errorResult(context.operationId, createDomainError("stale"))
          : errorResult(context.operationId, createDomainError("partial", { message: "reader cleanup failed", cause: closed.error }));
      }
      this.handle = opened.value;
      return okResult(context.operationId, opened.value);
    } catch (cause) {
      return errorResult(context.operationId, createDomainError("failed", { message: "G2 reader open failed", cause }));
    } finally {
      context.signal.removeEventListener("abort", onAbort);
    }
  }

  async close(context: OperationContext): Promise<Result<void>> {
    this.disposed = true;
    this.generation += 1;
    this.controller?.abort();
    const handle = this.handle;
    this.handle = undefined;
    if (!handle) return okResult(context.operationId, undefined);
    try { return await handle.close(context); }
    catch (cause) { return errorResult(context.operationId, createDomainError("failed", { message: "G2 reader close failed", cause })); }
  }
}
