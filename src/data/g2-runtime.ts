import type { PlatformAdapter, VaultAdapter } from "./adapter-contracts";
import type { CompositionRootInput } from "./composition-root";
import { createDomainError, errorResult } from "./contracts";
import { createPublicationService } from "./publication-service";
import { createReaderDataService } from "./reader-data-service";
import type { BookNotes } from "./reader-data-contracts";
import { V3WorkspaceStore } from "./workspace-store";
import { EpubPublicationAdapter } from "../publication/epub-publication-adapter";

/** G2 has no note writes. Keep the composition port present but inert. */
export function createG2CompositionInput(vaultAdapter: VaultAdapter, platformAdapter: PlatformAdapter): CompositionRootInput {
  return {
    vaultAdapter,
    platformAdapter,
    publicationAdapters: [new EpubPublicationAdapter(vaultAdapter)],
    factories: {
      createWorkspaceStore: ({ vaultAdapter: vault }) => new V3WorkspaceStore(vault),
      createBookNotes: (): BookNotes => ({
        load: (_bookId, context) => Promise.resolve(errorResult(context.operationId,
          createDomainError("unsupported", { message: "book notes are not available in G2" }))),
        patch: (_command, context) => Promise.resolve(errorResult(context.operationId,
          createDomainError("unsupported", { message: "book notes are not available in G2" }))),
        subscribe: () => () => undefined,
      }),
      createPublicationService: ({ adapters }) => {
        const result = createPublicationService("g2-composition", { adapters });
        if (!result.ok) throw new Error(result.error.message ?? result.error.code);
        return result.value;
      },
      createReaderDataService: ({ workspaceStore, publicationService }) =>
        createReaderDataService({ workspaceStore, publicationService }),
    },
  };
}
