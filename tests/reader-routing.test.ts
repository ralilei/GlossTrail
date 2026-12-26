import { describe, expect, it } from "vitest";
import { combinedRuntimeSource as mainSource } from "./helpers/runtime-sources";
import {
  isSupportedReaderExtension,
  ReaderNavigationCoordinator,
  resolveReaderTarget,
  type ReaderNavigationRequest,
} from "../src/reader-routing";

function reader(path: string) {
  return { file: { path } };
}

function bind(
  coordinator: ReaderNavigationCoordinator,
  request: ReaderNavigationRequest,
  target: ReturnType<typeof reader>,
  generation: number,
): void {
  expect(coordinator.bindTarget(request, target, target.file.path)).toBe(true);
  expect(coordinator.bindGeneration(request, target, target.file.path, generation)).toBe(true);
}

describe("reader routing", () => {
  it("resolves an already-open desktop reader by file path", () => {
    const first = reader("Books/first.epub");
    const second = reader("Books/second.epub");

    expect(resolveReaderTarget({
      isMobile: false,
      filePath: "Books/second.epub",
      desktopReaders: [first, second],
      mobileReader: null,
    })).toBe(second);
  });

  it("resolves the current mobile modal while it is still loading", () => {
    const modal = reader("Books/phone.epub");
    const coordinator = new ReaderNavigationCoordinator();
    const request = coordinator.request({ kind: "annotation", filePath: "Books/phone.epub", bookId: "book-1", annotationId: "ann-1" });

    expect(resolveReaderTarget({
      isMobile: true,
      filePath: "Books/phone.epub",
      desktopReaders: [],
      mobileReader: modal,
    })).toBe(modal);
    bind(coordinator, request, modal, 7);
    expect(coordinator.matches(request, modal, "Books/phone.epub", 7)).toBe(true);
  });

  it("makes each new request latest-wins without letting an old request finish", () => {
    const target = reader("Books/loading.epub");
    const coordinator = new ReaderNavigationCoordinator();
    const first = coordinator.request({ kind: "block", filePath: target.file.path, block: 0 });
    bind(coordinator, first, target, 1);
    const latest = coordinator.request({ kind: "page", filePath: target.file.path, page: 3 });
    bind(coordinator, latest, target, 1);

    expect(coordinator.finish(first, target, target.file.path, { status: "exact" }, 1)).toBe(false);
    expect(coordinator.pending).toBe(latest);
    expect(coordinator.finish(latest, target, target.file.path, { status: "exact" }, 1)).toBe(true);
    expect(latest.result).toEqual({ status: "exact" });
    expect(coordinator.pending).toBeNull();
  });

  it("rejects a stale reader generation from jumping or consuming the request", () => {
    const target = reader("Books/stale.epub");
    const coordinator = new ReaderNavigationCoordinator();
    const request = coordinator.request({ kind: "block", filePath: target.file.path, block: 0 });
    bind(coordinator, request, target, 4);

    expect(coordinator.matches(request, target, target.file.path, 5)).toBe(false);
    expect(coordinator.finish(request, target, target.file.path, { status: "exact" }, 5)).toBe(false);
    expect(coordinator.pending).toBe(request);
    expect(coordinator.matches(request, target, target.file.path, 4)).toBe(true);
  });

  it("keeps block zero and page targets distinct", () => {
    const coordinator = new ReaderNavigationCoordinator();
    const block = coordinator.request({ kind: "block", filePath: "Books/book.epub", block: 0 });
    expect(block.block).toBe(0);
    const page = coordinator.request({ kind: "page", filePath: "Books/book.pdf", page: 2 });
    expect(page.page).toBe(2);
    expect(page.kind).toBe("page");
  });

  it("accepts reader extensions and rejects non-book files", () => {
    expect(isSupportedReaderExtension("EPUB")).toBe(true);
    expect(isSupportedReaderExtension("fb2")).toBe(true);
    expect(isSupportedReaderExtension("pdf")).toBe(true);
    expect(isSupportedReaderExtension("md")).toBe(false);
    expect(isSupportedReaderExtension("")).toBe(false);
  });
});
