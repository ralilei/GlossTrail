import {
  createDomainError,
  errorResult,
  invalidInput,
  isPublicationFormat,
  okResult,
  operationContextError,
  validatePublicationSourceRef,
  validateEpubTextLocator, validateLocatorResolution, isResult, securityRejected,
  type OperationId,
  type PublicationFormat,
  type Result,
} from "./contracts";
import type {
  PublicationAdapter,
  PublicationHandle,
  PublicationService,
} from "./publication-contracts";
import type { OperationContext, PublicationSourceRef } from "./contracts";

export interface PublicationServiceOptions {
  adapters: readonly PublicationAdapter[];
}

/**
 * Routes publication capabilities to injected format adapters. It owns no
 * parser state and has no Vault, DOM, or WorkspaceStore dependency.
 */
export function createPublicationService(
  operationId: OperationId,
  options: PublicationServiceOptions,
): Result<PublicationService> {
  const registry = buildAdapterRegistry(operationId, options);
  if (!registry.ok) return registry;

  const service: PublicationService = {
    inspectBytes: async (bytes, format, context) => {
      const contextError = operationContextError(context);
      if (contextError) return errorResult(context.operationId, contextError);
      if (format !== "epub" || !ArrayBuffer.isView(bytes)
        || Object.prototype.toString.call(bytes) !== "[object Uint8Array]" || bytes.byteLength === 0) {
        return errorResult(context.operationId, invalidInput("non-empty EPUB bytes are required"));
      }
      const adapter = registry.value.byFormat.get(format);
      if (!adapter?.inspectBytes) {
        return errorResult(context.operationId, createDomainError("unsupported", {
          message: "EPUB byte inspection is not available",
        }));
      }
      try {
        return await adapter.inspectBytes(bytes, context);
      } catch (cause) {
        return errorResult(context.operationId, createDomainError("failed", {
          retryable: true, message: "EPUB byte inspection failed in adapter", cause,
        }));
      }
    },
    inspect: (source, context) => invokeAdapter(
      "inspect",
      source,
      context,
      registry.value,
      (adapter) => adapter.inspect(source, context),
    ),
    readCover: async (source, context, expectedSource) => {
      const proof = expectedSource === undefined ? undefined : { ...expectedSource };
      // Capture provenance before the adapter can await or mutate the caller's objects.
      source = { ...source };
      context = { ...context };
      const contextError = operationContextError(context);
      if (contextError) return errorResult(context.operationId, contextError);
      if (context.signal.aborted) {
        return errorResult(context.operationId, createDomainError("cancelled", { message: "Cover read cancelled" }));
      }
      const result = await invokeAdapter(
        "readCover", source, context, registry.value,
        (adapter) => {
          if (!adapter.readCover) return Promise.resolve(okResult(context.operationId, null));
          return proof ? adapter.readCover(source, context, proof) : adapter.readCover(source, context);
        },
      );
      return context.signal.aborted
        ? errorResult(context.operationId, createDomainError("cancelled", { message: "Cover read cancelled" }))
        : result;
    },
    open: (source, context, openOptions) => invokeAdapter(
      "open",
      source,
      context,
      registry.value,
      (adapter) => adapter.open(source, context, openOptions),
    ),
  };

  // Preserve capability absence so callers can fall back only when it is genuinely unavailable.
  const sourceAdapter = registry.value.byFormat.get("epub");
  const resolveSource = sourceAdapter?.resolveSourceLocators?.bind(sourceAdapter);
  if (resolveSource) service.resolveSourceLocators = async (request, context) => {
    context = { ...context };
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context.operationId, contextError);
    if (context.signal.aborted) return errorResult(context.operationId, createDomainError("cancelled"));
    const sourceError = validatePublicationSourceRef(request?.source);
    if (sourceError) return errorResult(context.operationId, sourceError);
    if (request.source.format !== "epub" || !ArrayBuffer.isView(request.bytes)
      || Object.prototype.toString.call(request.bytes) !== "[object Uint8Array]" || !request.bytes.length
      || !Number.isSafeInteger(request.expectedByteSize) || request.expectedByteSize < 1
      || typeof request.expectedSha256 !== "string" || !/^[a-fA-F0-9]{64}$/.test(request.expectedSha256)
      || !Array.isArray(request.locators)) {
      return errorResult(context.operationId, invalidInput("invalid one-shot EPUB source proof request"));
    }
    // Array iteration predicates skip holes; every proof slot must be an own value.
    for (let index = 0; index < request.locators.length; index++) {
      if (!Object.prototype.hasOwnProperty.call(request.locators, index) || !validateEpubTextLocator(request.locators[index], true).ok) {
        return errorResult(context.operationId, invalidInput("invalid one-shot EPUB proof locator"));
      }
    }
    const captured = { source: { ...request.source }, bytes: Uint8Array.from(request.bytes),
      expectedSha256: request.expectedSha256, expectedByteSize: request.expectedByteSize,
      locators: structuredClone(request.locators) };
    const input = { ...captured, source: { ...captured.source }, bytes: Uint8Array.from(captured.bytes), locators: structuredClone(captured.locators) };
    const callContext = { ...context };
    try {
      const result = await resolveSource(input, callContext);
      if (!isResult(result) || result.operationId !== context.operationId || callContext.operationId !== context.operationId
        || callContext.bookId !== context.bookId || callContext.generation !== context.generation || callContext.signal !== context.signal
        || JSON.stringify({ ...input, bytes: null }) !== JSON.stringify({ ...captured, bytes: null })
        || input.bytes.length !== captured.bytes.length || input.bytes.some((byte, index) => byte !== captured.bytes[index])) {
        return errorResult(context.operationId, securityRejected("one-shot EPUB adapter changed proof inputs or returned an invalid Result"));
      }
      // Cleanup failures remain failures even if the original view has since cancelled.
      if (!result.ok) return result;
      if (context.signal.aborted) return errorResult(context.operationId, createDomainError("cancelled"));
      if (!Array.isArray(result.value) || result.value.length !== captured.locators.length) {
        return errorResult(context.operationId, securityRejected("invalid one-shot EPUB resolution count or values"));
      }
      for (let index = 0; index < result.value.length; index++) {
        if (!Object.prototype.hasOwnProperty.call(result.value, index) || !validateLocatorResolution(result.value[index]).ok) {
          return errorResult(context.operationId, securityRejected("invalid one-shot EPUB resolution count or values"));
        }
      }
      return okResult(context.operationId, structuredClone(result.value));
    } catch (cause) {
      return errorResult(context.operationId, createDomainError("failed", { message: "one-shot EPUB proof failed in adapter", cause }));
    }
  };

  return okResult(operationId, service);
}

interface AdapterRegistry {
  byFormat: ReadonlyMap<PublicationFormat, PublicationAdapter>;
}

function buildAdapterRegistry(
  operationId: OperationId,
  options: PublicationServiceOptions,
): Result<AdapterRegistry> {
  const adapters = options?.adapters;
  if (!Array.isArray(adapters) || adapters.length === 0) {
    return errorResult(operationId, invalidInput("at least one publication adapter is required"));
  }

  const typedAdapters = adapters as readonly PublicationAdapter[];
  const byFormat = new Map<PublicationFormat, PublicationAdapter>();
  for (const adapter of typedAdapters) {
    if (!adapter || typeof adapter !== "object") {
      return errorResult(operationId, invalidInput("publication adapter must be an object"));
    }
    if (!isPublicationFormat(adapter.format)) {
      return errorResult(operationId, invalidInput("publication adapter format is unsupported"));
    }
    if (byFormat.has(adapter.format)) {
      return errorResult(operationId, invalidInput(`duplicate publication adapter for ${adapter.format}`));
    }
    if (adapter.resolveSourceLocators !== undefined && typeof adapter.resolveSourceLocators !== "function") {
      return errorResult(operationId, invalidInput(`publication adapter for ${adapter.format} has an invalid source proof capability`));
    }
    if (typeof adapter.inspect !== "function" || typeof adapter.open !== "function") {
      return errorResult(operationId, invalidInput(`publication adapter for ${adapter.format} is incomplete`));
    }
    byFormat.set(adapter.format, adapter);
  }
  return okResult(operationId, { byFormat });
}

async function invokeAdapter<T>(
  operation: "inspect" | "open" | "readCover",
  source: PublicationSourceRef,
  context: OperationContext,
  registry: AdapterRegistry,
  call: (adapter: PublicationAdapter) => Promise<Result<T>>,
): Promise<Result<T>> {
  const contextError = operationContextError(context);
  if (contextError) return errorResult(context.operationId, contextError);

  const sourceError = validatePublicationSourceRef(source);
  if (sourceError) return errorResult(context.operationId, sourceError);

  const adapter = registry.byFormat.get(source.format);
  if (!adapter) {
    return errorResult(context.operationId, createDomainError("unsupported", {
      message: `no publication adapter is registered for ${source.format}`,
    }));
  }

  try {
    return await call(adapter);
  } catch (cause) {
    return errorResult(context.operationId, createDomainError("failed", {
      retryable: true,
      message: `${operation} publication failed in adapter`,
      cause,
    }));
  }
}

export type { PublicationHandle };
