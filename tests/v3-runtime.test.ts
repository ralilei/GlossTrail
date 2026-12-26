import contractsSource from "../src/data/contracts.ts?raw";
import { combinedRuntimeSource as mainSource } from "./helpers/runtime-sources";
import runtimeSource from "../src/data/v3-runtime.ts?raw";
import { describe, expect, it, vi } from "vitest";
import { type PublicationService } from "../src/data/publication-contracts";
import type { PlatformAdapter, VaultAdapter } from "../src/data/adapter-contracts";
import type { BookNotes, ReaderDataService, WorkspaceStore } from "../src/data/reader-data-contracts";
import { type CompositionRootFactories } from "../src/data/composition-root";
import { createV3Runtime } from "../src/data/v3-runtime";

const platformAdapter = { kind: "desktop", subscribeLifecycle: () => () => undefined } as PlatformAdapter;
const vaultAdapter = {} as VaultAdapter;
const workspaceStore = {} as WorkspaceStore;
const bookNotes = {} as BookNotes;
const publicationService = {} as PublicationService;
const readerDataService = {} as ReaderDataService;

function input(factories: CompositionRootFactories) {
  return {
    factories,
    publicationAdapters: [],
    platformAdapter,
    vaultAdapter,
  };
}

function factories(): CompositionRootFactories {
  return {
    createWorkspaceStore: vi.fn(() => workspaceStore),
    createBookNotes: vi.fn(() => bookNotes),
    createPublicationService: vi.fn(() => publicationService),
    createReaderDataService: vi.fn(() => readerDataService),
  };
}

describe("G1 V3 runtime boundary", () => {
  it("returns flag-off without invoking any composition factory", () => {
    const current = factories();
    const result = createV3Runtime("runtime-op", { v3DataEnabled: false }, input(current));

    expect(result).toEqual({ ok: true, value: { enabled: false, reason: "flag-off" }, operationId: "runtime-op" });
    expect(current.createWorkspaceStore).not.toHaveBeenCalled();
    expect(current.createBookNotes).not.toHaveBeenCalled();
    expect(current.createPublicationService).not.toHaveBeenCalled();
    expect(current.createReaderDataService).not.toHaveBeenCalled();
  });

  it("wires the manual composition root only when explicitly enabled", () => {
    const current = factories();
    const result = createV3Runtime("runtime-op", { v3DataEnabled: true }, input(current));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.enabled).toBe(true);
    expect(current.createWorkspaceStore).toHaveBeenCalledOnce();
    expect(current.createBookNotes).toHaveBeenCalledOnce();
    expect(current.createPublicationService).toHaveBeenCalledOnce();
    expect(current.createReaderDataService).toHaveBeenCalledOnce();
  });

  it("registers the flag-off boundary from the plugin lifecycle without wiring persistence", () => {
    expect(mainSource).toContain('v3DataEnabled: false');
    expect(mainSource).toContain('this._initializeV3RuntimeBoundary();');
    expect(mainSource).toContain('createV3Runtime("plugin-startup"');
    expect(mainSource).toContain('reason: "not-wired"');
  });

  it("keeps the runtime boundary free of host, parser and filesystem imports", () => {
    const source = `${contractsSource}\n${runtimeSource}`
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(source).not.toMatch(/from ["'](?:obsidian|node:fs|node:path|epubjs|pdfjs-dist|jszip|localforage)["']/);
    expect(source).not.toMatch(/\b(?:TFile|DOMParser|HTMLElement|MutationObserver|Document|Range)\b/);
  });
});
