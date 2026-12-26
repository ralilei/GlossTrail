import {
  createDomainError,
  errorResult,
  invalidInput,
  okResult,
  type OperationId,
  type Result,
} from "./contracts";
import type { PublicationAdapter, PublicationService } from "./publication-contracts";
import type {
  BookNotes,
  ReaderDataService,
  WorkspaceStore,
} from "./reader-data-contracts";
import type { PlatformAdapter, VaultAdapter } from "./adapter-contracts";

export interface CompositionRootFactories {
  createWorkspaceStore(input: {
    vaultAdapter: VaultAdapter;
  }): WorkspaceStore;
  createBookNotes(input: {
    vaultAdapter: VaultAdapter;
    workspaceStore: WorkspaceStore;
    publicationService: PublicationService;
  }): BookNotes;
  createPublicationService(input: {
    adapters: readonly PublicationAdapter[];
    platformAdapter: PlatformAdapter;
    vaultAdapter: VaultAdapter;
  }): PublicationService;
  createReaderDataService(input: {
    workspaceStore: WorkspaceStore;
    bookNotes: BookNotes;
    publicationService: PublicationService;
  }): ReaderDataService;
}

export interface CompositionRootInput {
  factories: CompositionRootFactories;
  publicationAdapters: readonly PublicationAdapter[];
  platformAdapter: PlatformAdapter;
  vaultAdapter: VaultAdapter;
}

export interface ComposedReaderApplication {
  readonly bookNotes: BookNotes;
  readonly platformAdapter: PlatformAdapter;
  readonly publicationService: PublicationService;
  readonly readerDataService: ReaderDataService;
  readonly vaultAdapter: VaultAdapter;
  readonly workspaceStore: WorkspaceStore;
}

function isTruthyObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function validateCompositionRootInput(
  input: CompositionRootInput,
): ReturnType<typeof invalidInput> | null {
  if (!isTruthyObject(input)) {
    return invalidInput('composition root input must be an object');
  }

  if (!input.factories || typeof input.factories !== 'object') {
    return invalidInput('composition factories are required');
  }
  if (!Array.isArray(input.publicationAdapters)) {
    return invalidInput('publication adapters must be an array');
  }
  if (!input.platformAdapter || typeof input.platformAdapter !== 'object') {
    return invalidInput('platform adapter is required');
  }
  if (!input.vaultAdapter || typeof input.vaultAdapter !== 'object') {
    return invalidInput('vault adapter is required');
  }

  for (const name of [
    'createWorkspaceStore',
    'createBookNotes',
    'createPublicationService',
    'createReaderDataService',
  ] as const) {
    if (typeof input.factories[name] !== 'function') {
      return invalidInput(`composition factory ${name} is required`);
    }
  }

  return null;
}

export function createCompositionRoot(
  operationId: OperationId,
  input: CompositionRootInput,
): Result<ComposedReaderApplication> {
  const validationError = validateCompositionRootInput(input);
  if (validationError) return errorResult(operationId, validationError);

  try {
    // Call the current factory receiver in order; only freeze the returned port graph.
    const workspaceStore = input.factories.createWorkspaceStore({ vaultAdapter: input.vaultAdapter });
    const publicationService = input.factories.createPublicationService({
      adapters: input.publicationAdapters,
      platformAdapter: input.platformAdapter,
      vaultAdapter: input.vaultAdapter,
    });
    const bookNotes = input.factories.createBookNotes({ vaultAdapter: input.vaultAdapter, workspaceStore, publicationService });
    const readerDataService = input.factories.createReaderDataService({ workspaceStore, bookNotes, publicationService });

    if (!workspaceStore || !bookNotes || !publicationService || !readerDataService) {
      return errorResult(operationId, invalidInput('composition factories returned an incomplete service graph'));
    }

    return okResult(
      operationId,
      Object.freeze({
        bookNotes,
        platformAdapter: input.platformAdapter,
        publicationService,
        readerDataService,
        vaultAdapter: input.vaultAdapter,
        workspaceStore,
      }),
    );
  } catch (cause) {
    return errorResult(operationId, createDomainError('failed', { message: 'composition root wiring failed', cause }));
  }
}
