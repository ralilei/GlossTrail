import contractsSource from "../src/data/contracts.ts?raw";
import publicationServiceSource from "../src/data/publication-service.ts?raw";
import { describe, expect, it, vi } from "vitest";
import {
  createDomainError,
  errorResult,
  okResult,
  type OperationContext,
  type PublicationFormat,
  type PublicationMetadata,
  type PublicationSourceRef,
  type Result,
} from "../src/data/contracts";
import type { PublicationAdapter, PublicationHandle } from "../src/data/publication-contracts";
import { createPublicationService } from "../src/data/publication-service";

const context: OperationContext = {
  operationId: "publication-service-op",
  generation: 0,
  signal: new AbortController().signal,
};

const handle: PublicationHandle = {
  metadata: () => ({ title: "Book", authors: ["Author"], format: "epub" }),
  navigation: () => ({ entries: [] }),
  search: async () => okResult("publication-service-op", []),
  captureLocator: async () => okResult("publication-service-op", {
    kind: "epub-text",
    payload: { adapter: "fake" },
  }),
  resolveLocator: async () => okResult("publication-service-op", {
    status: "missing",
    reason: "fake",
  }),
  close: async () => okResult("publication-service-op", undefined),
};

function source(format: PublicationFormat): PublicationSourceRef {
  return {
    sourceId: `source-${format}`,
    format,
    relativePath: `library/book.${format}`,
  };
}

function metadata(format: PublicationFormat): PublicationMetadata {
  return { title: `${format} book`, authors: ["Author"], format };
}

function failureCode<T>(result: Result<T>): string {
  if (result.ok) throw new Error("expected a failed Result");
  return result.error.code;
}

function adapter(
  format: PublicationFormat,
  calls: string[],
  result: Result<PublicationHandle> = okResult("publication-service-op", handle),
): PublicationAdapter {
  return {
    format,
    inspect: async () => {
      calls.push(`${format}:inspect`);
      return okResult("publication-service-op", metadata(format));
    },
    open: async () => {
      calls.push(`${format}:open`);
      return result;
    },
  };
}

describe("G1 PublicationService wrapper", () => {
  it("routes inspect/open to the matching injected format adapter", async () => {
    const calls: string[] = [];
    const serviceResult = createPublicationService("publication-service-op", {
      adapters: [adapter("epub", calls), adapter("fb2", calls), adapter("pdf", calls)],
    });
    expect(serviceResult.ok).toBe(true);
    if (!serviceResult.ok) return;

    expect((await serviceResult.value.inspect(source("fb2"), context)).ok).toBe(true);
    expect((await serviceResult.value.open(source("pdf"), context)).ok).toBe(true);
    expect(calls).toEqual(["fb2:inspect", "pdf:open"]);
  });

  it("rejects missing, duplicate and unsupported adapter registrations", () => {
    expect(createPublicationService("op", { adapters: [] })).toMatchObject({
      ok: false,
      error: { code: "invalid-input" },
    });
    expect(createPublicationService("op", {
      adapters: [adapter("epub", []), adapter("epub", [])],
    })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(createPublicationService("op", {
      adapters: [{ ...adapter("epub", []), format: "docx" as "epub" }],
    })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });

  it("validates context/source before calling adapters", async () => {
    const calls: string[] = [];
    const serviceResult = createPublicationService("publication-service-op", {
      adapters: [adapter("epub", calls)],
    });
    expect(serviceResult.ok).toBe(true);
    if (!serviceResult.ok) return;

    expect(failureCode(await serviceResult.value.open({ ...source("epub"), relativePath: "../book.epub" }, context)))
      .toBe("security-rejected");
    expect(failureCode(await serviceResult.value.open(source("fb2"), context))).toBe("unsupported");
    expect(failureCode(await serviceResult.value.open(source("epub"), { ...context, generation: -1 })))
      .toBe("invalid-input");
    expect(calls).toEqual([]);
  });

  it("preserves adapter Results and turns thrown adapter failures into failed Results", async () => {
    const failed = errorResult<PublicationHandle>("publication-service-op", createDomainError("failed", {
      message: "parser failed",
    }));
    const result = createPublicationService("publication-service-op", {
      adapters: [adapter("epub", [], failed)],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const preserved = await result.value.open(source("epub"), context);
    expect(preserved.ok).toBe(false);
    if (preserved.ok) return;
    expect(preserved.error.message).toBe("parser failed");

    const throwing: PublicationAdapter = {
      format: "fb2",
      inspect: async () => { throw new Error("boom"); },
      open: async () => { throw new Error("boom"); },
    };
    const throwingService = createPublicationService("publication-service-op", { adapters: [throwing] });
    expect(throwingService.ok).toBe(true);
    if (!throwingService.ok) return;
    const thrown = await throwingService.value.inspect(source("fb2"), context);
    expect(failureCode(thrown)).toBe("failed");
  });

  it("inspects EPUB bytes only through the optional adapter port", async () => {
    const calls: Uint8Array[] = [];
    const epub = adapter("epub", []);
    epub.inspectBytes = async (bytes) => { calls.push(bytes); return okResult(context.operationId, metadata("epub")); };
    const created = createPublicationService(context.operationId, { adapters: [epub] });
    if (!created.ok) throw new Error("expected service");
    const bytes = new Uint8Array([1, 2, 3]);
    expect(await created.value.inspectBytes?.(bytes, "epub", context)).toMatchObject({ ok: true, value: { format: "epub" } });
    expect(calls).toEqual([bytes]);
    expect(await created.value.inspectBytes?.(new Uint8Array(), "epub", context))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    const legacy = createPublicationService(context.operationId, { adapters: [adapter("epub", [])] });
    if (!legacy.ok) throw new Error("expected service");
    expect(await legacy.value.inspectBytes?.(bytes, "epub", context))
      .toMatchObject({ ok: false, error: { code: "unsupported" } });
  });

  it("routes readCover without inspect/open and treats absent capability as a normal no-cover result", async () => {
    const calls: string[] = [];
    const epub = adapter("epub", calls);
    epub.readCover = vi.fn(async (_source, ctx) => okResult(ctx.operationId, "data:image/png;base64,cG5n"));
    const created = createPublicationService(context.operationId, { adapters: [epub, adapter("pdf", calls)] });
    if (!created.ok) throw new Error("expected service");
    expect(typeof created.value.readCover).toBe("function");
    expect(await created.value.readCover!(source("epub"), context))
      .toEqual(okResult(context.operationId, "data:image/png;base64,cG5n"));
    expect(epub.readCover).toHaveBeenCalledWith(source("epub"), context);
    expect(await created.value.readCover!(source("pdf"), context)).toEqual(okResult(context.operationId, null));
    expect(await created.value.readCover!(source("fb2"), context)).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(calls).toEqual([]);
  });

  it("captures readCover source, context and expected fingerprint before adapter awaits", async () => {
    const sourceInput = source("epub");
    const contextInput = { ...context };
    const expectedSource = { sha256: "a".repeat(64), byteSize: 123 };
    const epub = adapter("epub", []);
    let receivedSource: PublicationSourceRef | undefined;
    let receivedContext: OperationContext | undefined;
    epub.readCover = async (ref, ctx, expected) => {
      receivedSource = ref; receivedContext = ctx;
      await Promise.resolve();
      expect(ref).toEqual(source("epub"));
      expect(ctx).toEqual(context);
      expect(expected).toEqual({ sha256: "a".repeat(64), byteSize: 123 });
      expect(expected).not.toBe(expectedSource);
      return okResult(ctx.operationId, null);
    };
    const created = createPublicationService(context.operationId, { adapters: [epub] });
    if (!created.ok) throw new Error("expected service");
    const pending = created.value.readCover!(sourceInput, contextInput, expectedSource);
    sourceInput.relativePath = "library/foreign.epub";
    contextInput.operationId = "mutated";
    contextInput.signal = new AbortController().signal;
    expectedSource.sha256 = "b".repeat(64);
    expectedSource.byteSize = 2;
    expect(await pending).toEqual(okResult(context.operationId, null));
    expect(receivedSource).not.toBe(sourceInput);
    expect(receivedContext).not.toBe(contextInput);
  });

  it("validates readCover inputs and honors cancellation with or without capability", async () => {
    const epub = adapter("epub", []);
    const controller = new AbortController();
    epub.readCover = vi.fn(async (_ref, ctx) => { controller.abort(); return okResult(ctx.operationId, null); });
    const created = createPublicationService(context.operationId, { adapters: [epub, adapter("pdf", [])] });
    if (!created.ok) throw new Error("expected service");
    expect(await created.value.readCover!({ ...source("epub"), relativePath: "../book.epub" }, context))
      .toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await created.value.readCover!(source("epub"), { ...context, generation: -1 }))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    const cancelled = new AbortController(); cancelled.abort();
    for (const format of ["epub", "pdf"] as const) {
      expect(await created.value.readCover!(source(format), { ...context, signal: cancelled.signal }))
        .toMatchObject({ ok: false, error: { code: "cancelled" } });
    }
    expect(epub.readCover).not.toHaveBeenCalled();
    expect(await created.value.readCover!(source("epub"), { ...context, signal: controller.signal }))
      .toMatchObject({ ok: false, error: { code: "cancelled" } });
  });

  it("preserves typed readCover failures and wraps thrown failures with captured provenance", async () => {
    const epub = adapter("epub", []);
    const injected = errorResult<string | null>(context.operationId, createDomainError("security-rejected", { message: "unsafe cover" }));
    epub.readCover = async () => injected;
    const created = createPublicationService(context.operationId, { adapters: [epub] });
    if (!created.ok) throw new Error("expected service");
    expect(await created.value.readCover!(source("epub"), context)).toBe(injected);
    const contextInput = { ...context };
    epub.readCover = async () => { contextInput.operationId = "mutated"; throw new Error("cover parser failed"); };
    expect(await created.value.readCover!(source("epub"), contextInput)).toMatchObject({
      ok: false, operationId: context.operationId, error: { code: "failed", retryable: true },
    });
  });

  it("keeps the wrapper free of host, parser and storage imports", () => {
    const sourceText = `${contractsSource}\n${publicationServiceSource}`
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(sourceText).not.toMatch(/from ["'](?:obsidian|node:fs|node:path|epubjs|pdfjs-dist|jszip|localforage)["']/);
    expect(sourceText).not.toMatch(/\b(?:TFile|DOMParser|HTMLElement|MutationObserver|Document|Range)\b/);
  });
});


describe("G4 one-shot PublicationService boundary", () => {
  const request = () => ({ source: source("epub"), bytes: new Uint8Array([1, 2, 3]), expectedByteSize: 3,
    expectedSha256: "a".repeat(64), locators: [{ kind: "epub-text" as const, payload: { href: "chapter.xhtml",
      range: { unit: "utf16", start: 0, end: 2 }, quote: { normalization: "safe-content-utf16-v1", exact: "ok", prefix: "", suffix: "" } } }] });
  it("rejects a declared non-function capability rather than treating it as absent", () => {
    expect(createPublicationService("op", { adapters: [{ ...adapter("epub", []), resolveSourceLocators: true as never }] }))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });
  it("preserves absence for the caller's old-open fallback, but routes an available port without open", async () => {
    const old = createPublicationService("op", { adapters: [adapter("epub", [])] });
    expect(old.ok && old.value.resolveSourceLocators).toBeUndefined();
    const epub = adapter("epub", []), resolve = vi.fn<NonNullable<PublicationAdapter["resolveSourceLocators"]>>(async (_request, ctx) => okResult(ctx.operationId, [{ status: "missing", reason: "not-found" }]));
    epub.resolveSourceLocators = resolve;
    const opened = vi.spyOn(epub, "open"), result = createPublicationService("op", { adapters: [epub] });
    if (!result.ok) throw Error("create failed");
    expect(await result.value.resolveSourceLocators!(request(), context)).toMatchObject({ ok: true, value: [{ status: "missing" }] });
    expect(resolve).toHaveBeenCalledTimes(1); expect(opened).not.toHaveBeenCalled();
  });
  it.each(["count", "bad-value", "operation", "source", "bytes", "locators", "context", "throw", "unsupported", "cancelled"])("rejects or propagates %s without hiding it behind open", async mode => {
    const epub = adapter("epub", []), controller = new AbortController();
    epub.resolveSourceLocators = async (input, ctx) => {
      if (mode === "throw") throw Error("parser teardown failed");
      if (mode === "unsupported" || mode === "cancelled") return errorResult(ctx.operationId, createDomainError(mode));
      if (mode === "source") input.source.sourceId = "foreign";
      if (mode === "bytes") input.bytes.fill(0);
      if (mode === "locators") input.locators[0].payload = { ...input.locators[0].payload, href: "foreign.xhtml" };
      if (mode === "context") ctx.operationId = "foreign-operation";
      return okResult(mode === "operation" ? "foreign-operation" : ctx.operationId,
        mode === "count" ? [] : mode === "bad-value" ? [{ status: "not-a-status" }] as never : [{ status: "missing", reason: "not-found" }]);
    };
    const open = vi.spyOn(epub, "open"), result = createPublicationService("op", { adapters: [epub] });
    if (!result.ok) throw Error("create failed");
    expect(await result.value.resolveSourceLocators!(request(), { ...context, signal: controller.signal })).toMatchObject({ ok: false, error: {
      code: mode === "throw" ? "failed" : mode === "unsupported" || mode === "cancelled" ? mode : "security-rejected" } });
    expect(open).not.toHaveBeenCalled();
  });
  it.each(["input-hole", "input-inherited", "result-hole", "result-inherited"])("G4 dense source proof rejects %s rather than accepting absent items", async mode => {
    const input = request(), value = { status: "missing" as const, reason: "not-found" };
    const values = mode.startsWith("result") ? new Array<typeof value>(1) : [value];
    if (mode.startsWith("input")) input.locators = new Array(1);
    if (mode === "input-inherited") Object.setPrototypeOf(input.locators, Object.assign(Object.create(Array.prototype), { 0: request().locators[0] }));
    if (mode === "result-inherited") Object.setPrototypeOf(values, Object.assign(Object.create(Array.prototype), { 0: value }));
    const epub = adapter("epub", []), resolve = vi.fn<NonNullable<PublicationAdapter["resolveSourceLocators"]>>(async (_input, ctx) => okResult(ctx.operationId, values));
    epub.resolveSourceLocators = resolve;
    const open = vi.spyOn(epub, "open"), created = createPublicationService("op", { adapters: [epub] }); if (!created.ok) throw Error("create failed");
    expect(await created.value.resolveSourceLocators!(input, context)).toMatchObject({ ok: false, error: { code: mode.startsWith("input") ? "invalid-input" : "security-rejected" } });
    expect(resolve).toHaveBeenCalledTimes(mode.startsWith("input") ? 0 : 1);
    expect(open).not.toHaveBeenCalled();
  });
  it.each(["cleanup-failed", "proof-complete"] as const)("separates late %s from a cancelled publication request", async outcome => {
    const endpoint = adapter("epub", []), controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const cleanupError = errorResult<never>(context.operationId, createDomainError("failed", { message: "Fixture cleanup did not settle" }));
    const resolve = vi.fn<NonNullable<PublicationAdapter["resolveSourceLocators"]>>(async function (this: PublicationAdapter, _input, callContext) {
      expect(this).toBe(endpoint);
      await gate;
      expect(callContext.signal).toBe(controller.signal);
      expect(callContext.signal.aborted).toBe(true);
      return outcome === "cleanup-failed" ? cleanupError : okResult(callContext.operationId, [{ status: "missing", reason: "not-found" }]);
    });
    endpoint.resolveSourceLocators = resolve;
    const open = vi.spyOn(endpoint, "open"), created = createPublicationService("op", { adapters: [endpoint] });
    if (!created.ok) throw new Error("create failed");
    const pending = created.value.resolveSourceLocators!(request(), { ...context, signal: controller.signal });
    expect(resolve).toHaveBeenCalledOnce();
    controller.abort(); release();
    const result = await pending;
    if (outcome === "cleanup-failed") expect(result).toBe(cleanupError);
    else expect(result).toMatchObject({ ok: false, operationId: context.operationId, error: { code: "cancelled" } });
    expect(open).not.toHaveBeenCalled();
  });
  it.each(["same", "tail", "wide"])("checks the complete EPUB view after source resolution (%s)", async mode => {
    const input = request();
    const archive = new Uint8Array(1024 * 1024 + 5);
    input.bytes = archive.subarray(3, -1);
    input.bytes[input.bytes.length - 1] = 9;
    input.expectedByteSize = input.bytes.length;
    const epub = adapter("epub", []);
    epub.resolveSourceLocators = async (proof, ctx) => {
      expect(proof.bytes.buffer).not.toBe(archive.buffer);
      expect(proof.bytes.at(-1)).toBe(9);
      if (mode === "tail") proof.bytes[proof.bytes.length - 1] = 0;
      if (mode === "wide") proof.bytes = new Uint16Array(proof.bytes) as unknown as Uint8Array;
      return okResult(ctx.operationId, [{ status: "missing", reason: "not-found" }]);
    };
    const service = createPublicationService("op", { adapters: [epub] });
    if (!service.ok) throw Error("create failed");
    const result = await service.value.resolveSourceLocators!(input, context);
    expect(result).toMatchObject(mode === "same" ? { ok: true } : { ok: false, error: { code: "security-rejected" } });
    expect(input.bytes.at(-1)).toBe(9);
  });
  it("captures caller bytes, source, locators and context before an adapter await", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), input = request(), ctx = { ...context };
    const epub = adapter("epub", []);
    epub.resolveSourceLocators = async (captured, callContext) => {
      await gate;
      expect(captured.source).toEqual(source("epub")); expect(Array.from(captured.bytes)).toEqual([1, 2, 3]);
      expect(captured.locators[0].payload.href).toBe("chapter.xhtml"); expect(callContext.operationId).toBe(context.operationId);
      return okResult(callContext.operationId, [{ status: "missing", reason: "not-found" }]);
    };
    const service = createPublicationService("op", { adapters: [epub] }); if (!service.ok) throw Error("create failed");
    const pending = service.value.resolveSourceLocators!(input, ctx);
    input.bytes.fill(0); input.source.sourceId = "foreign"; input.locators[0].payload.href = "foreign.xhtml"; ctx.operationId = "foreign";
    release(); expect(await pending).toMatchObject({ ok: true, operationId: context.operationId });
  });
});
