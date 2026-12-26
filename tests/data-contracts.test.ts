import contractsSource from "../src/data/contracts.ts?raw";
import { describe, expect, it } from "vitest";
import {
  errorResult,
  invalidInput,
  isAnnotationColor,
  isJsonValue,
  isLocatorResolutionStatus,
  isPublicationFormat,
  isPublicationRuntimeToken,
  isStableId,
  okResult,
  operationContextError,
  validateAnnotationColor,
  validateBookId,
  validateLocator,
  validateLocatorResolution,
  validatePublicationSourceRef,
  validateStableId,
  type LocatorV3,
  type OperationContext,
} from "../src/data/contracts";

function context(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    operationId: "op-1",
    generation: 0,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function epubLocator(payload: Record<string, unknown> = {}): LocatorV3 {
  return {
    kind: "epub-text",
    payload,
  } as LocatorV3;
}

describe("G1 domain contracts", () => {
  it("creates success and error results without platform dependencies", () => {
    expect(okResult("op-1", { ready: true })).toEqual({
      ok: true,
      value: { ready: true },
      operationId: "op-1",
    });

    expect(errorResult("op-2", invalidInput("bad input"))).toEqual({
      ok: false,
      error: { code: "invalid-input", retryable: false, message: "bad input" },
      operationId: "op-2",
    });
  });

  it("validates operation context without reading host objects", () => {
    expect(operationContextError(context())).toBeNull();
    expect(operationContextError(context({ operationId: "" }))?.code).toBe("invalid-input");
    expect(operationContextError(context({ generation: -1 }))?.code).toBe("invalid-input");
    expect(operationContextError(context({ bookId: " " }))?.code).toBe("invalid-input");
  });

  it("validates supported formats, colors and resolution statuses", () => {
    expect(isPublicationFormat("epub")).toBe(true);
    expect(isPublicationFormat("docx")).toBe(false);
    expect(isAnnotationColor("pink")).toBe(true);
    expect(isAnnotationColor("purple")).toBe(false);
    expect(isLocatorResolutionStatus("ambiguous")).toBe(true);
    expect(isLocatorResolutionStatus("resolved")).toBe(false);
  });

  it("rejects unsafe publication source paths", () => {
    expect(validatePublicationSourceRef({
      sourceId: "source-1",
      format: "epub",
      relativePath: "library/book.epub",
    })).toBeNull();

    expect(validatePublicationSourceRef({
      sourceId: "source-1",
      format: "epub",
      relativePath: "../book.epub",
    })?.code).toBe("security-rejected");
    expect(validatePublicationSourceRef({
      sourceId: "source-1",
      format: "epub",
      relativePath: "library/bo​ook.epub",
    })?.code).toBe("security-rejected");
    expect(validatePublicationSourceRef({
      sourceId: "source-1",
      format: "docx" as "epub",
      relativePath: "library/book.epub",
    })?.code).toBe("invalid-input");
  });

  it("keeps locator branches opaque until DATA-TBD-003 is frozen", () => {
    expect(validateLocator(epubLocator({ adapter: "epub" }))).toBeNull();
    expect(validateLocator(epubLocator({ adapter: "epub", range: () => 1 }))).toMatchObject({
      code: "invalid-input",
    });
    expect(validateLocator({ kind: "pdf", payload: { page: 1, rects: [{ x: 0 }] } })).toBeNull();
    expect(validateLocator({ kind: "epub-text" })).toMatchObject({ code: "invalid-input" });
    expect(validateLocator({ format: "epub" })).toMatchObject({ code: "invalid-input" });
  });

  it("validates locator resolution states without freezing range or quote fields", () => {
    expect(validateLocatorResolution({
      status: "exact",
      payload: { adapter: "epub", opaqueRange: { start: 0, end: 6 } },
      reason: 42,
    })).toMatchObject({ ok: false, issues: [{ code: "invalid-field" }] });
    expect(validateLocatorResolution({
      status: "ambiguous",
      candidates: [{ start: 0 }, { start: 12 }],
      reason: "multiple candidates",
    }).ok).toBe(true);
    expect(validateLocatorResolution({
      status: "approximate",
      payload: { anchor: "nearby" },
    }).ok).toBe(false);
    expect(validateLocatorResolution({
      status: "approximate",
      payload: { anchor: "nearby" },
      reason: "context not found",
    }).ok).toBe(true);
  });

  it("validates stable IDs and colors without accepting legacy path-shaped identities", () => {
    expect(isStableId("book-01")).toBe(true);
    expect(isStableId("book/01")).toBe(false);
    expect(validateStableId("book-01").ok).toBe(true);
    expect(validateBookId("book/01").ok).toBe(false);
    expect(validateAnnotationColor("blue").ok).toBe(true);
    expect(validateAnnotationColor("purple").ok).toBe(false);
  });

  it("accepts only JSON-safe locator payloads", () => {
    expect(isJsonValue({ nested: ["ok", 1, true, null] })).toBe(true);
    expect(isJsonValue({ fn: () => 1 })).toBe(false);
    expect(isJsonValue({ value: Number.POSITIVE_INFINITY })).toBe(false);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(isJsonValue(cyclic)).toBe(false);
  });

  it("accepts only bounded generated runtime tokens, with optional exact handle scope", () => {
    const scope = "a".repeat(32);
    const token = `er-${scope}-0`;
    expect(isPublicationRuntimeToken(token)).toBe(true);
    expect(isPublicationRuntimeToken(token, scope)).toBe(true);
    expect(isPublicationRuntimeToken(token, "b".repeat(32))).toBe(false);
    for (const value of [null, {}, "javascript:alert(1)", "https://host", `er-${scope}-01`, `er-${scope}--1`,
      `er-${scope}-99999999999`, `er-${scope}-0\n`, `er-${scope}-0\" onclick=\"evil`]) {
      expect(isPublicationRuntimeToken(value)).toBe(false);
    }
  });

  it("keeps the domain contract free of host, DOM, and filesystem imports", () => {
    const source = contractsSource.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(source).not.toMatch(/from ["'](?:obsidian|node:fs|node:path)["']/);
    expect(source).not.toMatch(/\b(?:TFile|DOMParser|HTMLElement|MutationObserver|Document|Range)\b/);
  });
});
