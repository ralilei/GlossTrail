import { describe, expect, it, vi } from "vitest";
import { buildSectionTextMap } from "../src/anchor";
import { BookNotes, type NoteFileIO } from "../src/book-notes";
import { ReaderSession } from "../src/reader-session";
import {
  parseAnnotations,
  type AnnotationInput,
  type HighlightRecordV2,
  type MarkdownHighlightEntryInputV2,
} from "../src/annotation-format";

function noteInput(annotationId: string, anchor: ReturnType<typeof makeAnchor>): AnnotationInput {
  return {
    metadata: {
      schemaVersion: 1,
      annotationId,
      bookId: "book-1",
      anchor,
      color: "yellow",
      highlightEnabled: true,
      state: "active",
      createdAt: "2026-09-08T00:00:00.000Z",
      updatedAt: "2026-09-08T00:00:00.000Z",
    },
    quote: anchor.exact,
    noteMarkdown: "想法",
  };
}

function makeAnchor() {
  document.body.innerHTML = "<section><p>稳定的摘录文本</p></section>";
  const section = document.querySelector("section");
  if (!section) throw new Error("section missing");
  const map = buildSectionTextMap(section, "Text/chapter.xhtml", "sha256:test");
  const text = section.querySelector("p")?.firstChild;
  if (!(text instanceof Text)) throw new Error("text missing");
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 5);
  const session = new ReaderSession({ bookId: "book-1", bookNotes: new BookNotes({ read: async () => "", write: async () => undefined }) });
  const anchor = session.captureSelection(map, range, "sha256:test");
  if (!anchor) throw new Error("anchor missing");
  return anchor.anchor;
}

function memoryIO(): { io: NoteFileIO; files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    io: {
      async read(path) {
        if (!files.has(path)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return files.get(path)!;
      },
      async write(path, markdown) {
        files.set(path, markdown);
      },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function v2Record(): HighlightRecordV2 {
  return {
    schemaVersion: 2,
    annotationId: "ann-v2",
    bookId: "book-v2",
    anchor: {
      kind: "text",
      version: 1,
      format: "epub",
      spineHref: "Text/chapter.xhtml",
      start: 0,
      end: 2,
      exact: "摘录",
      prefix: "",
      suffix: "",
      normalization: "text-v1",
      contentFingerprint: "sha256:test",
    },
    color: "yellow",
    projectionState: "pending",
    createdAt: "2026-09-08T00:00:00.000Z",
    updatedAt: "2026-09-08T00:00:00.000Z",
  };
}

function v2Entry(): MarkdownHighlightEntryInputV2 {
  return {
    annotationId: "ann-v2",
    bookId: "book-v2",
    chapterLabel: "第一章",
    excerptMarkdown: "> 摘录",
    sourceLink: "obsidian://ob-ebook-open?vault=Vault&book=book-v2&annotation=ann-v2",
  };
}

describe("ReaderSession", () => {
  it("rejects results from a previous generation", () => {
    const store = memoryIO();
    const session = new ReaderSession({ bookId: "book-1", bookNotes: new BookNotes(store.io) });
    const first = session.beginLoad();
    const second = session.beginLoad();

    expect(first).toBe(1);
    expect(second).toBe(2);
    expect(session.isCurrent(first)).toBe(false);
    expect(session.isCurrent(second)).toBe(true);
    expect(session.locate({} as never, {} as never, first)).toMatchObject({ status: "missing", reason: "stale-session" });
  });

  it("does not return a stale note load after the awaited read", async () => {
    const readGate = deferred<string>();
    const notes = new BookNotes({
      read: async () => readGate.promise,
      write: async () => undefined,
    });
    const subscribe = vi.spyOn(notes, "subscribe");
    const session = new ReaderSession({ bookId: "book-1", bookNotes: notes, notePath: "book.md", onNoteChanged: () => undefined });
    const pending = session.loadNote();
    session.beginLoad();
    readGate.resolve("# note");

    expect(await pending).toBeNull();
    expect(subscribe).not.toHaveBeenCalled();
    expect(notes.getCached("book.md")).toBeUndefined();
  });

  it("deduplicates concurrent note loads and subscriptions", async () => {
    const store = memoryIO();
    store.files.set("book.md", "# note");
    const notes = new BookNotes(store.io);
    const subscribe = vi.spyOn(notes, "subscribe");
    const session = new ReaderSession({
      bookId: "book-1",
      bookNotes: notes,
      notePath: "book.md",
      onNoteChanged: () => undefined,
    });

    const first = session.loadNote();
    const second = session.loadNote();

    expect(first).toBe(second);
    expect(await first).toMatchObject({ path: "book.md", markdown: "# note" });
    expect(subscribe).toHaveBeenCalledTimes(1);
    session.dispose();
  });

  it("does not install a subscription after the note path changes", async () => {
    const store = memoryIO();
    store.files.set("book.md", "# note");
    const notes = new BookNotes(store.io);
    const subscription = deferred<() => void>();
    const subscribe = vi.spyOn(notes, "subscribe").mockReturnValue(subscription.promise);
    const unsubscribe = vi.fn();
    const session = new ReaderSession({ bookId: "book-1", bookNotes: notes, notePath: "book.md", onNoteChanged: () => undefined });
    const pending = session.loadNote();
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(1));

    session.setNotePath("other.md");
    subscription.resolve(unsubscribe);

    expect(await pending).toBeNull();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(session.currentNotePath).toBe("other.md");
  });

  it("cleans up a subscription that resolves after dispose", async () => {
    const store = memoryIO();
    store.files.set("book.md", "# note");
    const notes = new BookNotes(store.io);
    const subscription = deferred<() => void>();
    const subscribe = vi.spyOn(notes, "subscribe").mockReturnValue(subscription.promise);
    const unsubscribe = vi.fn();
    const session = new ReaderSession({ bookId: "book-1", bookNotes: notes, notePath: "book.md", onNoteChanged: () => undefined });
    const pending = session.loadNote();
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(1));

    session.dispose();
    subscription.resolve(unsubscribe);

    expect(await pending).toBeNull();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("captures the selection before an input panel can remove the DOM range", () => {
    const store = memoryIO();
    const session = new ReaderSession({ bookId: "book-1", bookNotes: new BookNotes(store.io) });
    const anchor = makeAnchor();

    expect(anchor.exact).toBe("稳定的摘录");
    expect(session.currentGeneration).toBe(0);
  });

  it("coordinates a new annotation through BookNotes", async () => {
    const store = memoryIO();
    const notes = new BookNotes(store.io);
    const session = new ReaderSession({ bookId: "book-1", bookNotes: notes, notePath: "book.md" });
    const anchor = makeAnchor();
    const result = await session.createAnnotation(noteInput("ann-1", anchor));

    expect(result.status).toBe("saved");
    expect(store.files.get("book.md")).toContain("想法");
  });

  it("passes create, update, highlight, and archive Results through unchanged", async () => {
    const store = memoryIO();
    const notes = new BookNotes(store.io);
    const session = new ReaderSession({ bookId: "book-1", bookNotes: notes, notePath: "book.md" });
    const anchor = makeAnchor();
    const createResult = {
      status: "conflict",
      annotationId: "ann-1",
      base: "base",
      current: "current",
      draft: "draft",
    } as const;
    const updateResult = {
      status: "failed",
      annotationId: "ann-1",
      retryable: true,
      message: "write failed",
    } as const;
    const highlightResult = { status: "saved", annotationId: "ann-1", revision: "highlight" } as const;
    const archiveResult = { status: "saved", annotationId: "ann-1", revision: "archive" } as const;
    vi.spyOn(notes, "create").mockResolvedValue(createResult);
    vi.spyOn(notes, "updateNote").mockResolvedValue(updateResult);
    vi.spyOn(notes, "setHighlight").mockResolvedValue(highlightResult);
    vi.spyOn(notes, "archive").mockResolvedValue(archiveResult);

    expect(await session.createAnnotation(noteInput("ann-1", anchor))).toBe(createResult);
    expect(await session.updateNote("ann-1", "base", "draft")).toBe(updateResult);
    expect(await session.setHighlight("ann-1", { color: "green" })).toBe(highlightResult);
    expect(await session.archive("ann-1", "2026-09-08T02:00:00.000Z")).toBe(archiveResult);
  });

  it("delegates archive to BookNotes for the current generation", async () => {
    const store = memoryIO();
    const notes = new BookNotes(store.io);
    const session = new ReaderSession({ bookId: "book-1", bookNotes: notes, notePath: "book.md" });
    const anchor = makeAnchor();
    await session.createAnnotation(noteInput("ann-1", anchor));

    const result = await session.archive("ann-1", "2026-09-08T02:00:00.000Z");

    expect(result.status).toBe("saved");
    const parsed = parseAnnotations(store.files.get("book.md")!);
    expect(parsed.annotations[0].metadata.state).toBe("archived");
    expect(parsed.annotations[0].metadata.highlightEnabled).toBe(false);
  });

  it("rejects archive from a stale generation before delegating", async () => {
    const store = memoryIO();
    const notes = new BookNotes(store.io);
    const session = new ReaderSession({ bookId: "book-1", bookNotes: notes, notePath: "book.md" });
    const staleGeneration = session.beginLoad();
    session.beginLoad();

    const result = await session.archive("ann-1", "2026-09-08T02:00:00.000Z", "book.md", staleGeneration);

    expect(result).toMatchObject({ status: "failed", annotationId: "ann-1", message: "stale-session" });
    expect(store.files.size).toBe(0);
  });

  it("rejects archive after dispose", async () => {
    const store = memoryIO();
    const session = new ReaderSession({ bookId: "book-1", bookNotes: new BookNotes(store.io), notePath: "book.md" });
    session.dispose();

    const result = await session.archive("ann-1", "2026-09-08T02:00:00.000Z");

    expect(result).toMatchObject({ status: "failed", annotationId: "ann-1", message: "stale-session" });
  });

  it("invalidates the session on dispose", async () => {
    const store = memoryIO();
    const session = new ReaderSession({ bookId: "book-1", bookNotes: new BookNotes(store.io), notePath: "book.md" });
    session.dispose();
    const result = await session.updateNote("ann-1", "base", "draft");

    expect(result).toMatchObject({ status: "failed", annotationId: "ann-1", message: "stale-session" });
  });

  it("passes schema2 commands through with a stable book path and session bookId", async () => {
    const notes = new BookNotes(memoryIO().io);
    const session = new ReaderSession({ bookId: "book-v2", bookPath: "Books/book.epub", bookNotes: notes, notePath: "Reading/Books/book.md" });
    const created = { status: "saved", annotationId: "ann-v2", revision: "entry" } as const;
    const color = { status: "saved", annotationId: "ann-v2" } as const;
    const note = { status: "saved", annotationId: "ann-v2", revision: "note" } as const;
    const removed = { status: "saved", annotationId: "ann-v2" } as const;
    const create = vi.spyOn(notes, "createHighlightV2").mockResolvedValue(created);
    const setColor = vi.spyOn(notes, "setHighlightColorV2").mockResolvedValue(color);
    const saveNote = vi.spyOn(notes, "saveHighlightNoteV2").mockResolvedValue(note);
    const remove = vi.spyOn(notes, "removeHighlightV2").mockResolvedValue(removed);

    expect(await session.createHighlightV2({ bookPath: "Books/book.epub", notePath: "Reading/Books/book.md", record: v2Record(), entry: v2Entry() })).toBe(created);
    expect(await session.setHighlightColorV2("ann-v2", "blue", "2026-09-08T01:00:00.000Z")).toBe(color);
    expect(await session.saveHighlightNoteV2("ann-v2", "想法", "entry")).toBe(note);
    expect(await session.removeHighlightV2("ann-v2", "2026-09-08T02:00:00.000Z")).toBe(removed);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ bookPath: "Books/book.epub", notePath: "Reading/Books/book.md" }));
    expect(setColor).toHaveBeenCalledWith("Books/book.epub", "book-v2", "ann-v2", "blue", "2026-09-08T01:00:00.000Z");
    expect(saveNote).toHaveBeenCalledWith("Reading/Books/book.md", "book-v2", "ann-v2", "想法", "entry");
    expect(remove).toHaveBeenCalledWith("Books/book.epub", "Reading/Books/book.md", "book-v2", "ann-v2", "2026-09-08T02:00:00.000Z", false);
  });

  it("rejects schema2 commands from a stale generation or mismatched bookId", async () => {
    const notes = new BookNotes(memoryIO().io);
    const session = new ReaderSession({ bookId: "book-v2", bookPath: "Books/book.epub", bookNotes: notes, notePath: "book.md" });
    const create = vi.spyOn(notes, "createHighlightV2");
    const generation = session.beginLoad();
    session.beginLoad();

    expect(await session.createHighlightV2({ bookPath: "Books/book.epub", notePath: "book.md", record: v2Record(), entry: v2Entry() }, generation)).toMatchObject({ status: "failed", code: "stale-session" });
    expect(await session.createHighlightV2({ bookPath: "Books/book.epub", notePath: "book.md", record: { ...v2Record(), bookId: "other-book" }, entry: { ...v2Entry(), bookId: "other-book" } })).toMatchObject({ status: "conflict", reason: "invalid" });
    expect(create).not.toHaveBeenCalled();
  });
});
