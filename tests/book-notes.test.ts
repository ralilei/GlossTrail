import { describe, expect, it, vi } from "vitest";
import { BookNotes, type NoteFileIO, type TechnicalStoreIO } from "../src/book-notes";
import {
  createBookNoteV2,
  parseAnnotations,
  parseMarkdownV2,
  type AnnotationInput,
  type HighlightRecordV2,
  type MarkdownHighlightEntryInputV2,
} from "../src/annotation-format";

function metadata(id: string) {
  return {
    schemaVersion: 1 as const,
    annotationId: id,
    bookId: "book-1",
    anchor: {
      version: 1 as const,
      format: "epub" as const,
      spineHref: "Text/chapter.xhtml",
      start: 0,
      end: 4,
      exact: "摘录",
      prefix: "",
      suffix: "",
      normalization: "text-v1" as const,
      contentFingerprint: "sha256:test",
    },
    color: "yellow" as const,
    highlightEnabled: true,
    state: "active" as const,
    createdAt: "2026-09-08T00:00:00.000Z",
    updatedAt: "2026-09-08T00:00:00.000Z",
  };
}

function input(id: string, noteMarkdown: string): AnnotationInput {
  return { metadata: metadata(id), heading: "第一章", quote: "摘录", noteMarkdown };
}

function memoryIO(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  const writes: Array<{ path: string; markdown: string }> = [];
  const io: NoteFileIO = {
    async read(path) {
      if (!files.has(path)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(path)!;
    },
    async write(path, markdown) {
      writes.push({ path, markdown });
      files.set(path, markdown);
    },
  };
  return { io, files, writes };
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

function v2Record(annotationId = "ann-v2", color: HighlightRecordV2["color"] = "yellow"): HighlightRecordV2 {
  return {
    schemaVersion: 2,
    annotationId,
    bookId: "book-v2",
    anchor: {
      kind: "text",
      version: 1,
      format: "epub",
      spineHref: "Text/chapter.xhtml",
      start: 0,
      end: 4,
      exact: "稳定摘录",
      prefix: "前",
      suffix: "后",
      normalization: "text-v1",
      contentFingerprint: "sha256:test",
    },
    color,
    projectionState: "consistent",
    createdAt: "2026-09-08T00:00:00.000Z",
    updatedAt: "2026-09-08T00:00:00.000Z",
  };
}

function v2Entry(annotationId = "ann-v2", noteMarkdown?: string): MarkdownHighlightEntryInputV2 {
  return {
    annotationId,
    bookId: "book-v2",
    chapterLabel: "第一章",
    excerptMarkdown: "> 稳定摘录",
    ...(noteMarkdown === undefined ? {} : { noteMarkdown }),
    sourceLink: `obsidian://ob-ebook-open?vault=Vault&book=book-v2&annotation=${annotationId}`,
  };
}

function v2Note(entries: readonly MarkdownHighlightEntryInputV2[] = [v2Entry()]): string {
  const result = createBookNoteV2({ bookId: "book-v2", title: "示例书", entries });
  if (!result.ok) throw new Error(result.message);
  return result.markdown;
}

function technicalMemory(initial: Record<string, unknown[]> = {}): {
  io: TechnicalStoreIO;
  store: Record<string, unknown[]>;
  writes: Record<string, unknown[]>[];
} {
  let store = JSON.parse(JSON.stringify(initial)) as Record<string, unknown[]>;
  const writes: Record<string, unknown[]>[] = [];
  return {
    get store() { return store; },
    writes,
    io: {
      async read() { return JSON.parse(JSON.stringify(store)); },
      async write(next) {
        writes.push(JSON.parse(JSON.stringify(next)) as Record<string, unknown[]>);
        store = JSON.parse(JSON.stringify(next)) as Record<string, unknown[]>;
      },
    },
  } as { io: TechnicalStoreIO; store: Record<string, unknown[]>; writes: Record<string, unknown[]>[] };
}

describe("BookNotes", () => {
  it("creates a note and returns a revision after writing", async () => {
    const store = memoryIO();
    const notes = new BookNotes(store.io);
    const result = await notes.create("Reading/Notes/book.md", input("ann-1", "我的想法"));

    expect(result.status).toBe("saved");
    expect(store.files.get("Reading/Notes/book.md")).toContain("我的想法");
    expect(store.writes).toHaveLength(1);
  });

  it("serializes concurrent mutations and preserves each result", async () => {
    const store = memoryIO();
    const firstWriteStarted = deferred<void>();
    const releaseFirstWrite = deferred<void>();
    let writeCount = 0;
    store.io.write = async (path, markdown) => {
      writeCount += 1;
      if (writeCount === 1) {
        firstWriteStarted.resolve();
        await releaseFirstWrite.promise;
      }
      store.files.set(path, markdown);
    };
    const notes = new BookNotes(store.io);

    const first = notes.create("book.md", input("ann-1", "one"));
    await firstWriteStarted.promise;
    const second = notes.create("book.md", input("ann-2", "two"));
    let secondSettled = false;
    void second.then(() => { secondSettled = true; });

    expect(secondSettled).toBe(false);
    releaseFirstWrite.resolve();
    expect(await first).toMatchObject({ status: "saved", annotationId: "ann-1" });
    expect(await second).toMatchObject({ status: "saved", annotationId: "ann-2" });
    expect(writeCount).toBe(2);
    expect(store.files.get("book.md")).toContain("one");
    expect(store.files.get("book.md")).toContain("two");
  });

  it("keeps successful mutations saved when a subscriber throws", async () => {
    const store = memoryIO();
    const notes = new BookNotes(store.io);
    await notes.create("book.md", input("ann-1", "one"));
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unsubscribe = await notes.subscribe("book.md", () => {
      throw new Error("subscriber failed");
    });

    try {
      const first = await notes.setHighlight("book.md", "ann-1", { color: "green" });
      const second = await notes.archive("book.md", "ann-1", "2026-09-08T02:00:00.000Z");

      expect(first).toMatchObject({ status: "saved", annotationId: "ann-1" });
      expect(second).toMatchObject({ status: "saved", annotationId: "ann-1" });
      expect(report).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      report.mockRestore();
    }
  });

  it("rejects a metadata mutation based on a stale note revision", async () => {
    const store = memoryIO();
    const notes = new BookNotes(store.io);
    await notes.create("book.md", input("ann-1", "one"));
    const base = await notes.load("book.md");
    store.files.set("book.md", "# external edit");

    const result = await notes.setHighlight("book.md", "ann-1", { color: "green" }, base.revision);

    expect(result).toMatchObject({
      status: "conflict",
      annotationId: "ann-1",
      base: base.revision,
      draft: "",
    });
    expect(store.files.get("book.md")).toBe("# external edit");
  });

  it("treats retrying the same annotation and content as idempotent", async () => {
    const store = memoryIO();
    const notes = new BookNotes(store.io);
    const first = await notes.create("book.md", input("ann-1", "same"));
    const second = await notes.create("book.md", input("ann-1", "same"));

    expect(first.status).toBe("saved");
    expect(second.status).toBe("saved");
    expect(store.writes).toHaveLength(1);
  });

  it("preserves an external change to another annotation", async () => {
    const store = memoryIO();
    const notes = new BookNotes(store.io);
    await notes.create("book.md", input("ann-1", "one"));
    await notes.create("book.md", input("ann-2", "two"));
    const snapshot = await notes.load("book.md");

    const external = store.files.get("book.md")!.replace("two", "externally changed");
    store.files.set("book.md", external);
    const result = await notes.updateNote({
      path: "book.md",
      annotationId: "ann-1",
      baseNoteHash: snapshot.revision,
      noteMarkdown: "updated locally",
    });

    expect(result.status).toBe("saved");
    const final = store.files.get("book.md")!;
    expect(final).toContain("externally changed");
    expect(final).toContain("updated locally");
  });

  it("archives an annotation and keeps its readable content", async () => {
    const store = memoryIO();
    const notes = new BookNotes(store.io);
    await notes.create("book.md", input("ann-1", "one"));

    const result = await notes.archive("book.md", "ann-1", "2026-09-08T02:00:00.000Z");

    expect(result.status).toBe("saved");
    const parsed = parseAnnotations(store.files.get("book.md")!);
    expect(parsed.issues).toEqual([]);
    expect(parsed.annotations[0].quote).toBe("摘录");
    expect(parsed.annotations[0].noteMarkdown).toBe("one");
    expect(parsed.annotations[0].metadata.state).toBe("archived");
    expect(parsed.annotations[0].metadata.highlightEnabled).toBe(false);
  });

  it("keeps an active annotation when archiving cannot write", async () => {
    const store = memoryIO();
    const notes = new BookNotes(store.io);
    await notes.create("book.md", input("ann-1", "one"));
    const before = store.files.get("book.md")!;
    store.io.write = async () => { throw new Error("permission denied"); };

    const result = await notes.archive("book.md", "ann-1", "2026-09-08T02:00:00.000Z");

    expect(result).toMatchObject({ status: "failed", retryable: true });
    expect(store.files.get("book.md")).toBe(before);
    const parsed = parseAnnotations(store.files.get("book.md")!);
    expect(parsed.annotations[0].metadata.state).toBe("active");
    expect(parsed.annotations[0].metadata.highlightEnabled).toBe(true);
  });

  it("returns conflict when the target annotation changed externally", async () => {
    const store = memoryIO();
    const notes = new BookNotes(store.io);
    await notes.create("book.md", input("ann-1", "one"));
    const snapshot = await notes.load("book.md");
    store.files.set("book.md", store.files.get("book.md")!.replace("one", "external target"));

    const result = await notes.updateNote({
      path: "book.md",
      annotationId: "ann-1",
      baseNoteHash: snapshot.revision,
      noteMarkdown: "local draft",
    });

    expect(result.status).toBe("conflict");
    expect(store.files.get("book.md")).toContain("external target");
  });

  it("notifies an open session after an external file refresh", async () => {
    const store = memoryIO();
    const notes = new BookNotes(store.io);
    await notes.create("book.md", input("ann-1", "one"));
    const snapshots: string[] = [];
    const unsubscribe = await notes.subscribe("book.md", (snapshot) => snapshots.push(snapshot.markdown));
    store.files.set("book.md", "# externally edited");
    await notes.refresh("book.md");
    unsubscribe();

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toBe("# externally edited");
  });

  it("keeps the in-memory file unchanged when a write fails", async () => {
    const store = memoryIO();
    store.io.write = async () => { throw new Error("permission denied"); };
    const notes = new BookNotes(store.io);
    const result = await notes.create("book.md", input("ann-1", "draft"));

    expect(result).toMatchObject({ status: "failed", retryable: true });
    expect(notes.getCached("book.md")).toBeUndefined();
  });

  it("creates a v2 aggregate in JSON-pending, Markdown, then JSON-consistent order", async () => {
    const noteStore = memoryIO({ "book.md": v2Note([]) });
    const technical = technicalMemory();
    const notes = new BookNotes(noteStore.io, { technical: technical.io });
    const result = await notes.createHighlightV2({
      bookPath: "Books/book.epub",
      notePath: "book.md",
      record: v2Record(),
      entry: v2Entry(),
    });

    expect(result).toMatchObject({ status: "saved", annotationId: "ann-v2" });
    expect(technical.writes).toHaveLength(2);
    expect((technical.store["Books/book.epub"]?.[0] as HighlightRecordV2).projectionState).toBe("consistent");
    expect(parseMarkdownV2(noteStore.files.get("book.md")!).entries).toHaveLength(1);
    expect(noteStore.writes).toHaveLength(1);
    await expect(notes.loadAggregateV2("Books/book.epub", "book-v2", "book.md")).resolves.toMatchObject({
      status: "loaded",
      snapshot: { aggregates: [{ id: "ann-v2", projectionState: "consistent", excerptMarkdown: "> 稳定摘录" }] },
    });
    expect(await notes.createHighlightV2({
      bookPath: "Books/book.epub",
      notePath: "book.md",
      record: v2Record(),
      entry: v2Entry(),
    })).toMatchObject({ status: "saved", annotationId: "ann-v2" });
    expect(technical.writes).toHaveLength(2);
    expect(noteStore.writes).toHaveLength(1);
    const deduped = await notes.createHighlightV2({
      bookPath: "Books/book.epub",
      notePath: "book.md",
      record: v2Record("ann-other"),
      entry: v2Entry("ann-other"),
    });
    expect(deduped).toMatchObject({ status: "saved", annotationId: "ann-v2" });
    expect(technical.writes).toHaveLength(2);
    expect(noteStore.writes).toHaveLength(1);
  });

  it("rejects deduplication against a detached same-anchor record", async () => {
    const noteStore = memoryIO({ "book.md": v2Note([]) });
    const technical = technicalMemory({ "Books/book.epub": [v2Record("ann-old")] });
    const notes = new BookNotes(noteStore.io, { technical: technical.io });

    await expect(notes.createHighlightV2({
      bookPath: "Books/book.epub",
      notePath: "book.md",
      record: v2Record("ann-new"),
      entry: v2Entry("ann-new"),
    })).resolves.toMatchObject({ status: "conflict", reason: "detached", annotationId: "ann-new" });
    expect(noteStore.writes).toHaveLength(0);
  });

  it("serializes schema2 mutations across book buckets in one technical file", async () => {
    const technical = technicalMemory({
      "Books/one.epub": [v2Record("ann-one")],
      "Books/two.epub": [v2Record("ann-two")],
    });
    const notes = new BookNotes(memoryIO().io, { technical: technical.io });

    await Promise.all([
      notes.setHighlightColorV2("Books/one.epub", "book-v2", "ann-one", "green", "2026-09-08T01:00:00.000Z"),
      notes.setHighlightColorV2("Books/two.epub", "book-v2", "ann-two", "blue", "2026-09-08T01:00:00.000Z"),
    ]);

    expect((technical.store["Books/one.epub"]?.[0] as HighlightRecordV2).color).toBe("green");
    expect((technical.store["Books/two.epub"]?.[0] as HighlightRecordV2).color).toBe("blue");
  });

  it("keeps v2 color changes in JSON and note changes in Markdown", async () => {
    const record = v2Record();
    const noteStore = memoryIO({ "book.md": v2Note([v2Entry()]) });
    const technical = technicalMemory({ "Books/book.epub": [record] });
    const notes = new BookNotes(noteStore.io, { technical: technical.io });
    const beforeNote = noteStore.files.get("book.md");

    expect(await notes.setHighlightColorV2("Books/book.epub", "book-v2", "ann-v2", "blue", "2026-09-08T01:00:00.000Z")).toMatchObject({ status: "saved" });
    expect((technical.store["Books/book.epub"]?.[0] as HighlightRecordV2).color).toBe("blue");
    expect(noteStore.files.get("book.md")).toBe(beforeNote);
    expect(noteStore.writes).toHaveLength(0);

    const parsed = parseMarkdownV2(beforeNote!, "book-v2");
    const saved = await notes.saveHighlightNoteV2("book.md", "book-v2", "ann-v2", "想法", parsed.entries[0].revision);
    expect(saved).toMatchObject({ status: "saved", annotationId: "ann-v2" });
    expect(parseMarkdownV2(noteStore.files.get("book.md")!, "book-v2").entries[0].noteMarkdown).toBe("想法");
    expect(await notes.removeNoteV2("book.md", "book-v2", "ann-v2")).toMatchObject({ status: "saved" });
    expect(parseMarkdownV2(noteStore.files.get("book.md")!, "book-v2").entries[0].noteMarkdown).toBeUndefined();
  });

  it("writes a v2 tombstone before removing an entry and supports combined removal", async () => {
    const record = v2Record();
    const noteStore = memoryIO({ "book.md": v2Note([v2Entry()]) });
    const technical = technicalMemory({ "Books/book.epub": [record] });
    const notes = new BookNotes(noteStore.io, { technical: technical.io });

    const removed = await notes.removeHighlightV2("Books/book.epub", "book.md", "book-v2", "ann-v2", "2026-09-08T02:00:00.000Z");
    expect(removed).toMatchObject({ status: "saved", annotationId: "ann-v2" });
    expect((technical.store["Books/book.epub"]?.[0] as HighlightRecordV2).deletedAt).toBe("2026-09-08T02:00:00.000Z");
    expect(parseMarkdownV2(noteStore.files.get("book.md")!, "book-v2").entries).toHaveLength(0);

    const withNote = v2Record("ann-note");
    const noteWithNoteStore = memoryIO({ "book.md": v2Note([v2Entry("ann-note", "保留的想法")]) });
    const secondTechnical = technicalMemory({ "Books/book.epub": [withNote] });
    const second = new BookNotes(noteWithNoteStore.io, { technical: secondTechnical.io });
    expect(await second.removeHighlightV2("Books/book.epub", "book.md", "book-v2", "ann-note", "2026-09-08T03:00:00.000Z")).toMatchObject({ status: "conflict", reason: "invalid" });
    expect(await second.removeHighlightV2("Books/book.epub", "book.md", "book-v2", "ann-note", "2026-09-08T03:00:00.000Z", true)).toMatchObject({ status: "saved" });
    expect(parseMarkdownV2(noteWithNoteStore.files.get("book.md")!, "book-v2").entries).toHaveLength(0);
  });

  it("fails closed for a missing bound note and preserves the technical store", async () => {
    const noteStore = memoryIO();
    const technical = technicalMemory();
    const notes = new BookNotes(noteStore.io, { technical: technical.io });

    expect(await notes.loadAggregateV2("Books/book.epub", "book-v2", "missing.md")).toMatchObject({ status: "failed", code: "bound-note-missing" });
    expect(await notes.createHighlightV2({ bookPath: "Books/book.epub", notePath: "missing.md", record: v2Record(), entry: v2Entry() })).toMatchObject({ status: "failed", code: "bound-note-missing" });
    expect(technical.writes).toHaveLength(0);
  });

  it("returns partial results for Markdown and finalize failures", async () => {
    const noteStore = memoryIO({ "book.md": v2Note([]) });
    const technical = technicalMemory();
    let technicalWrites = 0;
    technical.io.write = async (next) => {
      technicalWrites += 1;
      if (technicalWrites === 2) throw new Error("finalize unavailable");
      technical.writes.push(JSON.parse(JSON.stringify(next)) as Record<string, unknown[]>);
    };
    const notes = new BookNotes(noteStore.io, { technical: technical.io });
    const result = await notes.createHighlightV2({ bookPath: "Books/book.epub", notePath: "book.md", record: v2Record(), entry: v2Entry() });
    expect(result).toMatchObject({ status: "partial", phase: "finalize", retryable: true });
    expect(parseMarkdownV2(noteStore.files.get("book.md")!, "book-v2").entries).toHaveLength(1);
  });

  it("finalizes a pending tombstone when retrying after Markdown removal", async () => {
    const noteStore = memoryIO({ "book.md": v2Note([v2Entry()]) });
    const technical = technicalMemory({ "Books/book.epub": [v2Record()] });
    const originalWrite = technical.io.write;
    let writes = 0;
    technical.io.write = async (next) => {
      writes += 1;
      if (writes === 2) throw new Error("finalize unavailable");
      return originalWrite(next);
    };
    const notes = new BookNotes(noteStore.io, { technical: technical.io });

    const first = await notes.removeHighlightV2("Books/book.epub", "book.md", "book-v2", "ann-v2", "2026-09-08T02:00:00.000Z");
    expect(first).toMatchObject({ status: "partial", phase: "finalize" });
    expect(parseMarkdownV2(noteStore.files.get("book.md")!, "book-v2").entries).toHaveLength(0);
    expect((technical.store["Books/book.epub"]?.[0] as HighlightRecordV2).projectionState).toBe("pending");

    technical.io.write = originalWrite;
    await expect(notes.removeHighlightV2("Books/book.epub", "book.md", "book-v2", "ann-v2", "2026-09-08T02:00:00.000Z"))
      .resolves.toMatchObject({ status: "saved", annotationId: "ann-v2" });
    expect((technical.store["Books/book.epub"]?.[0] as HighlightRecordV2).projectionState).toBe("consistent");
  });
});
