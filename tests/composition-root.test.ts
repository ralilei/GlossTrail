import compositionSource from "../src/data/composition-root.ts?raw";
import contractsSource from "../src/data/contracts.ts?raw";
import { describe, expect, it, vi } from "vitest";
import type { PublicationService } from "../src/data/publication-contracts";
import type { PlatformAdapter, VaultAdapter } from "../src/data/adapter-contracts";
import type { BookNotes, ReaderDataService, WorkspaceStore } from "../src/data/reader-data-contracts";
import {
  createCompositionRoot,
  type CompositionRootFactories,
} from "../src/data/composition-root";

const vaultAdapter = {} as VaultAdapter;
const platformAdapter = { kind: "desktop", subscribeLifecycle: () => () => undefined } as PlatformAdapter;
const workspaceStore = {} as WorkspaceStore;
const bookNotes = {} as BookNotes;
const publicationService = {} as PublicationService;
const readerDataService = {} as ReaderDataService;

function factories(): CompositionRootFactories {
  return {
    createWorkspaceStore: vi.fn(() => workspaceStore),
    createBookNotes: vi.fn(() => bookNotes),
    createPublicationService: vi.fn(() => publicationService),
    createReaderDataService: vi.fn(() => readerDataService),
  };
}

describe("G1 composition root", () => {
  it("manually wires the service graph in dependency order", () => {
    const current = factories();
    const result = createCompositionRoot("composition-op", {
      factories: current,
      publicationAdapters: [],
      platformAdapter,
      vaultAdapter,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.workspaceStore).toBe(workspaceStore);
    expect(result.value.bookNotes).toBe(bookNotes);
    expect(result.value.publicationService).toBe(publicationService);
    expect(result.value.readerDataService).toBe(readerDataService);
    expect(current.createWorkspaceStore).toHaveBeenCalledWith({ vaultAdapter });
    expect(current.createBookNotes).toHaveBeenCalledWith({ vaultAdapter, workspaceStore, publicationService });
    expect(vi.mocked(current.createPublicationService).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(current.createBookNotes).mock.invocationCallOrder[0]);
    expect(current.createPublicationService).toHaveBeenCalledWith({
      adapters: [],
      platformAdapter,
      vaultAdapter,
    });
    expect(current.createReaderDataService).toHaveBeenCalledWith({
      workspaceStore,
      bookNotes,
      publicationService,
    });
  });

  it("rejects incomplete composition input without constructing services", () => {
    const current = factories();
    const result = createCompositionRoot("composition-op", {
      factories: { ...current, createBookNotes: undefined as never },
      publicationAdapters: [],
      platformAdapter,
      vaultAdapter,
    });

    expect(result).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(current.createWorkspaceStore).not.toHaveBeenCalled();
  });

  it("returns a failed Result when a factory throws", () => {
    const current = factories();
    current.createWorkspaceStore = vi.fn(() => {
      throw new Error("store construction failed");
    });

    const result = createCompositionRoot("composition-op", {
      factories: current,
      publicationAdapters: [],
      platformAdapter,
      vaultAdapter,
    });

    expect(result).toMatchObject({ ok: false, error: { code: "failed" } });
  });

  it("keeps composition code free of host and filesystem imports", () => {
    const source = `${contractsSource}\n${compositionSource}`
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(source).not.toMatch(/from ["'](?:obsidian|node:fs|node:path|epubjs|pdfjs-dist|jszip|localforage)["']/);
    expect(source).not.toMatch(/\b(?:TFile|DOMParser|HTMLElement|MutationObserver|Document|Range)\b/);
  });
});
