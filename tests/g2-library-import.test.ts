import { describe, expect, it, vi } from "vitest";
import { getUiLocale, setUiLocale } from "../src/i18n";
import { createDomainError, okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { EpubImportOutcome, EpubImportInput, ReaderDataService } from "../src/data/reader-data-contracts";
import {
  formatG2LibraryImportFailure, importG2LibraryFile, retryG2LibrarySeparateCopy, resumeG2LibraryImport,
  type G2LibraryImportFile,
} from "../src/data/g2-library-import";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function context(signal: AbortSignal): OperationContext {
  return { operationId: "g2-library-import", generation: 0, signal };
}

function duplicateResult(): Result<EpubImportOutcome> {
  return okResult("g2-library-import", { kind: "duplicate-source", existingBookIds: [] });
}

function bytesBuffer(): ArrayBuffer {
  const buffer = new ArrayBuffer(2);
  new Uint8Array(buffer).set([1, 2]);
  return buffer;
}

function service(importBook: ReaderDataService["importBook"]) {
  return { importBook } as unknown as ReaderDataService;
}

describe("G2 Library import lifecycle", () => {
  it("normalizes parser failures without exposing parser diagnostics", () => {
    const error = createDomainError("failed", {
      message: "EPUB parsing or cleanup failed",
      cause: new Error("invalid central directory"),
    });

    const message = formatG2LibraryImportFailure("broken.epub", error);

    expect(message).toBe("Could not import EPUB: the file may be invalid, incomplete, or missing required metadata.");
    expect(message).not.toContain("invalid central directory");
    const previous = getUiLocale();
    try {
      setUiLocale("zh-CN");
      expect(formatG2LibraryImportFailure("broken.epub", error)).toBe("无法解析 EPUB，请尝试另一份文件。");
    } finally { setUiLocale(previous); }
  });

  it("explains an interrupted attempt in the UI language without exposing raw diagnostics", () => {
    const previous = getUiLocale();
    try {
      setUiLocale("zh-CN");
      const error = createDomainError("partial", { cause: { kind: "interrupted-import",
        cause: createDomainError("conflict", { message: "Import destination appeared", cause: new Error("private diagnostic") }) } });
      const message = formatG2LibraryImportFailure("样书.epub", error);
      expect(message).toContain("样书.epub"); expect(message).toContain("Import destination appeared");
      expect(message).toContain("重新选择同一份 EPUB"); expect(message).not.toContain("private diagnostic");
    } finally { setUiLocale(previous); }
  });

  it("keeps unsupported extensions separate from EPUB parser failures", () => {
    expect(formatG2LibraryImportFailure("book.epub.zip"))
      .toBe("Only EPUB files can be imported: book.epub.zip");
  });

  it("does not label unrelated failed operations as corrupt EPUBs", () => {
    const error = createDomainError("failed", { message: "Vault write failed" });

    expect(formatG2LibraryImportFailure("book.epub", error))
      .toBe("Could not import book.epub: Vault write failed");
  });

  it("does not call ReaderDataService when file bytes resolve after close", async () => {
    const controller = new AbortController();
    const pendingBytes = deferred<ArrayBuffer>();
    const file: G2LibraryImportFile = { name: "book.epub", arrayBuffer: () => pendingBytes.promise };
    const importBook = vi.fn(async (_input: EpubImportInput, _operation: OperationContext) => duplicateResult());

    const importing = importG2LibraryFile(file, service(importBook), context(controller.signal));
    controller.abort();
    pendingBytes.resolve(bytesBuffer());

    await expect(importing).resolves.toBeNull();
    expect(importBook).not.toHaveBeenCalled();
  });

  it("does not import a picked file into a workspace replaced while reading it", async () => {
    const pendingBytes = deferred<ArrayBuffer>(), controller = new AbortController(); let ownsWorkspace = true;
    const importBook = vi.fn(async (_input: EpubImportInput, _context: OperationContext) => duplicateResult());
    const importing = importG2LibraryFile({ name: "moved.epub", arrayBuffer: () => pendingBytes.promise },
      service(importBook), context(controller.signal), () => ownsWorkspace);
    ownsWorkspace = false; pendingBytes.resolve(bytesBuffer());
    await expect(importing).resolves.toBeNull(); expect(importBook).not.toHaveBeenCalled();
  });

  it("passes the lifetime signal to an in-flight service call", async () => {
    const controller = new AbortController();
    const started = deferred<void>();
    const finished = deferred<Result<EpubImportOutcome>>();
    const abortObserved = deferred<void>();
    let receivedContext: OperationContext | undefined;
    const importBook = vi.fn((_input: EpubImportInput, operation: OperationContext) => {
      receivedContext = operation;
      operation.signal.addEventListener("abort", () => abortObserved.resolve(), { once: true });
      started.resolve();
      return finished.promise;
    });
    const file: G2LibraryImportFile = { name: "book.epub", arrayBuffer: async () => bytesBuffer() };

    const importing = importG2LibraryFile(file, service(importBook), context(controller.signal));
    await started.promise;
    controller.abort();
    await abortObserved.promise;

    expect(receivedContext?.signal).toBe(controller.signal);
    expect(receivedContext?.signal.aborted).toBe(true);
    finished.resolve(duplicateResult());
    await importing;
  });

  it("resumes only a fresh explicit attempt choice, never treats copy or close as continuation", async () => {
    const controller = new AbortController();
    const importBook = vi.fn(async (_input: EpubImportInput, _operation: OperationContext) => duplicateResult());
    const data = service(importBook);
    const choice = { kind: "resume" as const, attemptId: "12345678-1234-4234-8234-123456789abc", token: "a".repeat(64) };
    await resumeG2LibraryImport(choice, "book.epub", new Uint8Array([1]), data, context(controller.signal));
    expect(importBook).toHaveBeenCalledWith({ fileName: "book.epub", bytes: new Uint8Array([1]),
      resumeImport: { attemptId: choice.attemptId, token: choice.token } }, expect.anything());
    expect(importBook.mock.calls[0][0]).not.toHaveProperty("duplicateDecision");
    await expect(resumeG2LibraryImport({ kind: "copy" }, "book.epub", new Uint8Array([1]), data, context(controller.signal))).resolves.toBeNull();
    controller.abort();
    await expect(resumeG2LibraryImport(choice, "book.epub", new Uint8Array([1]), data, context(controller.signal))).resolves.toBeNull();
    expect(importBook).toHaveBeenCalledTimes(1);
  });

  it("carries the candidate origin through first import and explicit resume, but not an ordinary file pick", async () => {
    const op = context(new AbortController().signal), file = { name: "book.epub", arrayBuffer: async () => bytesBuffer() };
    const importBook = vi.fn(async (_input: EpubImportInput, _operation: OperationContext) => duplicateResult());
    const data = service(importBook);
    await importG2LibraryFile(file, data, op);
    await importG2LibraryFile(file, data, op, () => true, true);
    const choice = { kind: "resume" as const, attemptId: "12345678-1234-4234-8234-123456789abc", token: "a".repeat(64) };
    await resumeG2LibraryImport(choice, file.name, new Uint8Array(bytesBuffer()), data, op, true);
    expect(importBook.mock.calls[0][0]).not.toHaveProperty("allowLooseSourceMatch");
    expect(importBook.mock.calls[1][0]).toMatchObject({ allowLooseSourceMatch: true });
    expect(importBook.mock.calls[2][0]).toMatchObject({ allowLooseSourceMatch: true,
      resumeImport: { attemptId: choice.attemptId, token: choice.token } });
    for (const [input] of importBook.mock.calls) expect(input).not.toHaveProperty("duplicateDecision");
  });

  it("does not retry when the duplicate prompt is cancelled or closes first", async () => {
    const controller = new AbortController();
    const importBook = vi.fn(async (_input: EpubImportInput, _operation: OperationContext) => duplicateResult());
    const data = service(importBook);

    await expect(retryG2LibrarySeparateCopy(
      { kind: "cancel" }, "book.epub", new Uint8Array([1]), data, context(controller.signal),
    )).resolves.toBeNull();
    controller.abort();
    await expect(retryG2LibrarySeparateCopy(
      { kind: "copy" }, "book.epub", new Uint8Array([1]), data, context(controller.signal),
    )).resolves.toBeNull();
    expect(importBook).not.toHaveBeenCalled();
  });
});
