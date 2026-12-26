import type { PlatformAdapter, VaultAdapter } from "./adapter-contracts";
import type { CompositionRootInput } from "./composition-root";
import { createV3BookNotes } from "./book-notes-adapter-v3";
import { createV3ReaderDataService } from "./v3-reader-data-service";
import { createPublicationService } from "./publication-service";
import { V3WorkspaceStore } from "./workspace-store";
import { EpubPublicationAdapter } from "../publication/epub-publication-adapter";

/** The runtime flag owns activation; constructing this input performs no Vault I/O. */
export function createV3CompositionInput(
  vaultAdapter: VaultAdapter,
  platformAdapter: PlatformAdapter,
  initialization: { operationId?: string } = {},
): CompositionRootInput {
  return {
    vaultAdapter,
    platformAdapter,
    publicationAdapters: [new EpubPublicationAdapter(vaultAdapter)],
    factories: {
      createWorkspaceStore: ({ vaultAdapter: workspaceVaultAdapter }) =>
        new V3WorkspaceStore(workspaceVaultAdapter, undefined, initialization),
      createBookNotes: ({ vaultAdapter: bookNotesVaultAdapter, workspaceStore, publicationService }) =>
        createV3BookNotes({
          vaultAdapter: bookNotesVaultAdapter,
          workspaceStore,
          publicationService,
        }),
      createPublicationService: ({ adapters }) => {
        const result = createPublicationService('g3-composition', { adapters });
        if (!result.ok) {
          throw new Error(result.error.message ?? result.error.code);
        }
        return result.value;
      },
      createReaderDataService: ({ workspaceStore, bookNotes, publicationService }) =>
        createV3ReaderDataService({
          workspaceStore,
          bookNotes,
          publicationService,
          vaultAdapter,
        }),
    },
  };
}
