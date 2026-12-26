import adapterContractsSource from "../src/data/adapter-contracts.ts?raw";
import contractsSource from "../src/data/contracts.ts?raw";
import readerDataContractsSource from "../src/data/reader-data-contracts.ts?raw";
import { describe, expect, it } from "vitest";
import { okResult, type OperationContext } from "../src/data/contracts";
import type {
  PlatformAdapter,
  VaultAdapter,
  VaultChange,
} from "../src/data/adapter-contracts";

const context: OperationContext = {
  operationId: "adapter-op",
  generation: 0,
  signal: new AbortController().signal,
};

const change: VaultChange = {
  kind: "modify",
  path: "library/book.epub",
};

const vaultAdapter: VaultAdapter = {
  exists: async () => okResult("adapter-op", true),
  list: async () => okResult("adapter-op", []),
  mkdir: async () => okResult("adapter-op", {}),
  read: async () => okResult("adapter-op", new Uint8Array()),
  create: async () => okResult("adapter-op", {}),
  write: async () => okResult("adapter-op", {}),
  rename: async () => okResult("adapter-op", {}),
  delete: async () => okResult("adapter-op", {}),
  cleanupTemporaryRoot: async () => okResult("adapter-op", {}),
  subscribe: (listener) => {
    listener(change);
    return () => undefined;
  },
};

const platformAdapter: PlatformAdapter = {
  kind: "desktop",
  subscribeLifecycle: (listener) => {
    listener({ kind: "visibility", payload: { visible: true } });
    return () => undefined;
  },
};

describe("G1 adapter contracts", () => {
  it("keeps Vault I/O behind platform-neutral byte and Result ports", async () => {
    const exists = await vaultAdapter.exists("library/book.epub", context);
    const bytes = await vaultAdapter.read("library/book.epub", context);
    expect(exists.ok && exists.value).toBe(true);
    expect(bytes.ok && bytes.value).toBeInstanceOf(Uint8Array);
    expect(vaultAdapter.subscribe(() => undefined)).toEqual(expect.any(Function));
  });

  it("keeps platform lifecycle events free of host containers", () => {
    expect(platformAdapter.kind).toBe("desktop");
    expect(platformAdapter.subscribeLifecycle(() => undefined)).toEqual(expect.any(Function));
  });

  it("does not import host, parser or filesystem modules", () => {
    const source = `${contractsSource}\n${readerDataContractsSource}\n${adapterContractsSource}`
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(source).not.toMatch(/from ["'](?:obsidian|node:fs|node:path|epubjs|pdfjs-dist|jszip|localforage)["']/);
    expect(source).not.toMatch(/\b(?:TFile|Vault|DOMParser|HTMLElement|MutationObserver|Document|Range)\b/);
  });
});
