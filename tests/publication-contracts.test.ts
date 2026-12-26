import contractsSource from "../src/data/contracts.ts?raw";
import publicationContractsSource from "../src/data/publication-contracts.ts?raw";
import { describe, expect, it } from "vitest";
import { okResult, type LocatorV3, type OperationContext, type PublicationMetadata } from "../src/data/contracts";
import type {
  PublicationAdapter,
  PublicationContentSection,
  PublicationHandle,
  PublicationService,
} from "../src/data/publication-contracts";

const context: OperationContext = {
  operationId: "publication-op",
  generation: 0,
  signal: new AbortController().signal,
};

const metadata: PublicationMetadata = {
  title: "Test publication",
  authors: ["Author"],
  format: "epub",
};

const locator: LocatorV3 = {
  kind: "epub-text",
  payload: { adapter: "test" },
};

const handle: PublicationHandle = {
  metadata: () => metadata,
  navigation: () => ({ entries: [] }),
  search: async () => okResult("publication-op", []),
  captureLocator: async () => okResult("publication-op", locator),
  resolveLocator: async () => okResult("publication-op", {
    status: "exact",
    payload: { adapter: "test" },
  }),
  close: async () => okResult("publication-op", undefined),
};

const service: PublicationService = {
  inspect: async () => okResult("publication-op", metadata),
  open: async () => okResult("publication-op", handle),
};

const adapter: PublicationAdapter = {
  format: "epub",
  inspect: service.inspect,
  open: service.open,
};

describe("G1 publication contracts", () => {
  it("keeps PublicationService and adapter seams platform-neutral", async () => {
    const result = await service.inspect({
      sourceId: "source-1",
      format: "epub",
      relativePath: "library/book.epub",
    }, context);

    expect(result).toEqual({ ok: true, value: metadata, operationId: "publication-op" });
    expect(adapter.format).toBe("epub");
  });

  it("keeps parser-private values behind PublicationHandle", async () => {
    const opened = await service.open({
      sourceId: "source-1",
      format: "epub",
      relativePath: "library/book.epub",
    }, context);
    if (!opened.ok) throw new Error("test handle did not open");

    expect(opened.value.metadata()).toEqual(metadata);
    expect((await opened.value.captureLocator({
      format: "epub",
      payload: { selection: "opaque" },
    }, context)).ok).toBe(true);
    expect((await opened.value.resolveLocator(locator, context)).ok).toBe(true);
    expect((await opened.value.close(context)).ok).toBe(true);
  });

  it("keeps runtime content/navigation metadata optional for existing synthetic handles and JSON round trips", () => {
    expect(handle.resolveNavigationTarget).toBeUndefined();
    const plain: PublicationContentSection = { sourceHref: "chapter.xhtml", text: "text", nodes: [{ kind: "text", text: "text" }] };
    expect(JSON.parse(JSON.stringify(plain))).toEqual(plain);
    const runtimeScope = "a".repeat(32);
    const token = `er-${runtimeScope}-0`;
    const content: PublicationContentSection = { ...plain, runtimeScope, targetToken: token,
      nodes: [{ kind: "element", tag: "sup", targetToken: `er-${runtimeScope}-1`, refToken: token, children: plain.nodes }] };
    expect(JSON.parse(JSON.stringify(content))).toEqual(content);
  });

  it("does not import host, DOM, filesystem, or parser libraries", () => {
    const source = `${contractsSource}\n${publicationContractsSource}`
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(source).not.toMatch(/from ["'](?:obsidian|node:fs|node:path|epubjs|pdfjs-dist)["']/);
    expect(source).not.toMatch(/\b(?:TFile|DOMParser|HTMLElement|MutationObserver|Document|Range)\b/);
  });
});
