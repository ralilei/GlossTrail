import {
  appendMarkdownHighlightV2,
  equivalentHighlightAnchor,
  parseAnnotations,
  parseHighlightStoreV2,
  parseMarkdownV2,
  patchAnnotationMetadata,
  patchAnnotationNote,
  patchMarkdownHighlightNoteV2,
  removeMarkdownHighlightEntryV2,
  removeMarkdownHighlightNoteV2,
  serializeHighlightStoreV2,
  upsertAnnotation,
  validateHighlightRecordV2,
  type AnnotationInput,
  type AnnotationMetadataV1,
  type AnnotationId,
  type HighlightRecordV2,
  type MarkdownHighlightEntryInputV2,
  type MarkdownHighlightEntryV2,
  type SaveResult,
} from "./annotation-format";

export interface NoteFileIO {
  read(path: string): Promise<string>;
  write(path: string, markdown: string): Promise<void>;
}

export interface NoteSnapshot {
  path: string;
  markdown: string;
  revision: string;
}

export type NoteSubscriber = (snapshot: NoteSnapshot) => void;

export interface TechnicalStoreIO {
  read(): Promise<unknown>;
  write(store: Record<string, unknown[]>, bookPath?: string): Promise<void>;
  /** Serialize the whole read-modify-write transaction with other writers. */
  withLock?<T>(task: () => Promise<T>): Promise<T>;
}

export interface BookNotesOptions {
  technical?: TechnicalStoreIO;
}

export interface HighlightAggregateV2 {
  id: AnnotationId;
  bookId: string;
  anchor: HighlightRecordV2["anchor"];
  color: HighlightRecordV2["color"];
  excerptMarkdown: string | null;
  noteMarkdown?: string;
  projectionState: HighlightRecordV2["projectionState"];
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
  entry?: MarkdownHighlightEntryV2;
}

export interface HighlightAggregateSnapshotV2 {
  bookId: string;
  bookPath: string;
  notePath: string;
  noteRevision: string;
  aggregates: HighlightAggregateV2[];
  markdownOnly: MarkdownHighlightEntryV2[];
}

export type Schema2FailureReason = "invalid" | "missing" | "changed" | "removed" | "detached";

export type Schema2Result<T = undefined> =
  | { status: "saved"; annotationId?: AnnotationId; value?: T; revision?: string }
  | { status: "partial"; annotationId: AnnotationId; phase: "markdown" | "finalize" | "remove-markdown"; retryable: boolean; message: string; value?: T }
  | { status: "conflict"; annotationId?: AnnotationId; reason: Schema2FailureReason; message: string; revision?: string }
  | { status: "failed"; annotationId?: AnnotationId; code: string; retryable: boolean; message: string };

export type Schema2LoadResult =
  | { status: "loaded"; snapshot: HighlightAggregateSnapshotV2 }
  | { status: "failed"; code: string; retryable: boolean; message: string };

export interface Schema2CreateInput {
  bookPath: string;
  notePath: string;
  record: HighlightRecordV2;
  entry: MarkdownHighlightEntryInputV2;
}

interface CachedNote extends NoteSnapshot {
  listeners: Set<NoteSubscriber>;
}

export async function noteRevision(markdown: string): Promise<string> {
  const subtle = typeof crypto === "undefined" ? undefined : crypto.subtle;
  if (subtle) {
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(markdown));
    return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
  }

  let hash = 2166136261;
  for (let index = 0; index < markdown.length; index += 1) {
    hash ^= markdown.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function schema2MarkdownFailure(annotationId: AnnotationId, result: { ok: false; code: string; message: string; readOnly: boolean }): Schema2Result<never> {
  if (result.code === "revision-mismatch") {
    return { status: "conflict", annotationId, reason: "changed", message: result.message };
  }
  return { status: "failed", annotationId, code: result.code, retryable: !result.readOnly, message: result.message };
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sameMarkdownEntry(left: MarkdownHighlightEntryV2, right: MarkdownHighlightEntryInputV2): boolean {
  return left.bookId === right.bookId
    && left.annotationId === right.annotationId
    && left.sourceLink === right.sourceLink
    && left.excerptMarkdown === right.excerptMarkdown;
}

export class BookNotes {
  private readonly cache = new Map<string, CachedNote>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly technicalQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly io: NoteFileIO,
    private readonly options: BookNotesOptions = {},
  ) {}

  async load(path: string): Promise<NoteSnapshot> {
    const markdown = await this.readOrEmpty(path);
    const snapshot = await this.snapshot(path, markdown);
    const current = this.cache.get(path);
    const entry: CachedNote = {
      ...snapshot,
      listeners: current?.listeners ?? new Set<NoteSubscriber>(),
    };
    this.cache.set(path, entry);
    return this.publicSnapshot(entry);
  }

  async refresh(path: string): Promise<NoteSnapshot> {
    const snapshot = await this.load(path);
    this.notify(this.cache.get(path)!);
    return snapshot;
  }

  async subscribe(path: string, listener: NoteSubscriber): Promise<() => void> {
    let entry = this.cache.get(path);
    if (!entry) {
      await this.load(path);
      entry = this.cache.get(path)!;
    }
    entry.listeners.add(listener);
    return () => entry?.listeners.delete(listener);
  }

  getCached(path: string): NoteSnapshot | undefined {
    const entry = this.cache.get(path);
    return entry ? this.publicSnapshot(entry) : undefined;
  }

  release(path: string): void {
    const entry = this.cache.get(path);
    if (!entry || entry.listeners.size > 0) return;
    this.cache.delete(path);
  }

  async create(path: string, input: AnnotationInput): Promise<SaveResult> {
    return this.enqueue(path, async () => {
      try {
        const current = await this.readOrEmpty(path);
        const parsed = parseAnnotations(current);
        const issue = parsed.issues.find((item) => item.annotationId === input.metadata.annotationId);
        if (issue) {
          return this.failed(input.metadata.annotationId, issue.message, false);
        }

        const existing = parsed.annotations.find((item) => item.annotationId === input.metadata.annotationId);
        if (existing) {
          const same = existing.quote === input.quote.trim()
            && existing.noteMarkdown === (input.noteMarkdown?.trim() ?? "")
            && existing.metadata.bookId === input.metadata.bookId;
          if (same) return this.saved(path, current, input.metadata.annotationId);
          const revision = await noteRevision(current);
          return {
            status: "conflict",
            annotationId: input.metadata.annotationId,
            base: revision,
            current: revision,
            draft: input.noteMarkdown ?? "",
          };
        }

        const patch = upsertAnnotation(current, input);
        if (!patch.ok) return this.failed(input.metadata.annotationId, patch.message, false);
        return this.commit(path, current, patch.markdown, input.metadata.annotationId);
      } catch (error) {
        return this.failed(input.metadata.annotationId, errorMessage(error), true);
      }
    });
  }

  async updateNote(input: {
    path: string;
    annotationId: AnnotationId;
    baseNoteHash: string;
    noteMarkdown: string;
  }): Promise<SaveResult> {
    return this.enqueue(input.path, async () => {
      try {
        const current = await this.readOrEmpty(input.path);
        const currentRevision = await noteRevision(current);
        if (currentRevision !== input.baseNoteHash) {
          const cached = this.cache.get(input.path);
          const baseMarkdown = cached?.revision === input.baseNoteHash ? cached.markdown : undefined;
          const baseBlock = baseMarkdown && parseAnnotations(baseMarkdown).annotations.find((item) => item.annotationId === input.annotationId);
          const currentBlock = parseAnnotations(current).annotations.find((item) => item.annotationId === input.annotationId);
          if (!baseBlock || !currentBlock || baseBlock.raw !== currentBlock.raw) {
            return {
              status: "conflict",
              annotationId: input.annotationId,
              base: input.baseNoteHash,
              current: currentRevision,
              draft: input.noteMarkdown,
            };
          }
          // An external edit only changed another annotation or the surrounding note.
          // Patch the latest file instead of overwriting it with the cached snapshot.
        }
        const patch = patchAnnotationNote(current, input.annotationId, input.noteMarkdown);
        if (!patch.ok) return this.failed(input.annotationId, patch.message, false);
        return this.commit(input.path, current, patch.markdown, input.annotationId);
      } catch (error) {
        return this.failed(input.annotationId, errorMessage(error), true);
      }
    });
  }

  async setHighlight(
    path: string,
    annotationId: AnnotationId,
    update: Partial<Pick<AnnotationMetadataV1, "color" | "highlightEnabled" | "updatedAt">>,
    expectedRevision?: string,
  ): Promise<SaveResult> {
    return this.mutateMetadata(path, annotationId, update, expectedRevision);
  }

  async archive(
    path: string,
    annotationId: AnnotationId,
    updatedAt: string,
    expectedRevision?: string,
  ): Promise<SaveResult> {
    return this.mutateMetadata(
      path,
      annotationId,
      { state: "archived", highlightEnabled: false, updatedAt },
      expectedRevision,
    );
  }

  private async mutateMetadata(
    path: string,
    annotationId: AnnotationId,
    update: Partial<Pick<AnnotationMetadataV1, "color" | "highlightEnabled" | "state" | "updatedAt">>,
    expectedRevision?: string,
  ): Promise<SaveResult> {
    return this.enqueue(path, async () => {
      try {
        const current = await this.readOrEmpty(path);
        if (expectedRevision !== undefined) {
          const currentRevision = await noteRevision(current);
          if (currentRevision !== expectedRevision) {
            return {
              status: "conflict",
              annotationId,
              base: expectedRevision,
              current: currentRevision,
              draft: "",
            };
          }
        }
        const patch = patchAnnotationMetadata(current, annotationId, update);
        if (!patch.ok) return this.failed(annotationId, patch.message, false);
        return this.commit(path, current, patch.markdown, annotationId);
      } catch (error) {
        return this.failed(annotationId, errorMessage(error), true);
      }
    });
  }

  async loadAggregateV2(
    bookPath: string,
    bookId: string,
    notePath: string,
  ): Promise<Schema2LoadResult> {
    if (!this.options.technical) return { status: "failed", code: "technical-store-unavailable", retryable: false, message: "schema 2 technical store is not configured" };
    if (!bookPath || !bookId || !notePath) return { status: "failed", code: "invalid-binding", retryable: false, message: "schema 2 aggregate requires bookPath, bookId, and notePath" };

    let markdown: string | null;
    try {
      markdown = await this.readBoundNote(notePath);
    } catch (error) {
      return { status: "failed", code: "note-read-failed", retryable: true, message: errorMessage(error) };
    }
    if (markdown === null) return { status: "failed", code: "bound-note-missing", retryable: false, message: "bound schema 2 book note is missing" };
    const parsedNote = parseMarkdownV2(markdown, { bookId });
    if (!parsedNote.ok) {
      const issue = parsedNote.issues[0];
      return { status: "failed", code: issue?.code ?? "invalid-note", retryable: false, message: issue?.message ?? "schema 2 book note is not writable" };
    }

    const technical = await this.readTechnicalStore();
    if (!technical.ok) return technical.result;
    const records = (technical.parsed.v2[bookPath] || []).filter((record) => record.bookId === bookId);
    const entries = new Map(parsedNote.entries.map((entry) => [entry.annotationId, entry]));
    const aggregates: HighlightAggregateV2[] = records.map((record) => {
      const entry = entries.get(record.annotationId);
      const projectionState = record.deletedAt
        ? record.projectionState
        : record.projectionState === "consistent" && !entry
        ? "detached"
        : record.projectionState;
      return {
        id: record.annotationId,
        bookId: record.bookId,
        anchor: record.anchor,
        color: record.color,
        excerptMarkdown: entry?.excerptMarkdown ?? null,
        ...(entry?.noteMarkdown !== undefined ? { noteMarkdown: entry.noteMarkdown } : {}),
        projectionState,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        ...(record.deletedAt ? { deletedAt: record.deletedAt } : {}),
        ...(entry ? { entry } : {}),
      };
    });
    const knownIds = new Set(records.map((record) => record.annotationId));
    const markdownOnly = parsedNote.entries.filter((entry) => !knownIds.has(entry.annotationId));
    return {
      status: "loaded",
      snapshot: {
        bookId,
        bookPath,
        notePath,
        noteRevision: await noteRevision(markdown),
        aggregates,
        markdownOnly,
      },
    };
  }

  async createHighlightV2(input: Schema2CreateInput): Promise<Schema2Result> {
    const { bookPath, notePath, record, entry } = input;
    if (!this.options.technical) return { status: "failed", annotationId: record.annotationId, code: "technical-store-unavailable", retryable: false, message: "schema 2 technical store is not configured" };
    if (record.bookId !== entry.bookId || record.annotationId !== entry.annotationId) {
      return { status: "conflict", annotationId: record.annotationId, reason: "invalid", message: "JSON and Markdown identities do not match" };
    }
    const valid = validateHighlightRecordV2(record);
    if (!valid.ok) return { status: "failed", annotationId: record.annotationId, code: "invalid-record", retryable: false, message: valid.issues[0]?.message ?? "invalid schema 2 record" };

    return this.enqueue(notePath, async () => {
      let initialNote: string | null;
      try {
        initialNote = await this.readBoundNote(notePath);
      } catch (error) {
        return { status: "failed", annotationId: record.annotationId, code: "note-read-failed", retryable: true, message: errorMessage(error) };
      }
      if (initialNote === null) return { status: "failed", annotationId: record.annotationId, code: "bound-note-missing", retryable: false, message: "bound schema 2 book note is missing" };
      const initialParsed = parseMarkdownV2(initialNote, { bookId: record.bookId });
      if (!initialParsed.ok) {
        const issue = initialParsed.issues[0];
        return { status: "failed", annotationId: record.annotationId, code: issue?.code ?? "invalid-note", retryable: false, message: issue?.message ?? "schema 2 book note is not writable" };
      }

      return this.enqueueTechnical(bookPath, async () => {
        const technical = await this.readTechnicalStore();
        if (!technical.ok) return technical.result;
        const store = cloneJson(technical.parsed.store);
        const bucket = store[bookPath] || (store[bookPath] = []);
        const existing = this.findV2Record(store, bookPath, record.annotationId);
        const sameBookAnchors = (technical.parsed.v2[bookPath] || []).filter((item) => item.bookId === record.bookId && !item.deletedAt && equivalentHighlightAnchor(item.anchor, record.anchor));
        const sameAnchor = sameBookAnchors.find((item) => item.projectionState === "consistent"
          && initialParsed.entries.some((entryItem) => entryItem.annotationId === item.annotationId));
        if (sameAnchor && sameAnchor.annotationId !== record.annotationId) {
          return { status: "saved", annotationId: sameAnchor.annotationId, revision: sameAnchor.updatedAt };
        }
        const detachedAnchor = sameBookAnchors.find((item) => !initialParsed.entries.some((entryItem) => entryItem.annotationId === item.annotationId));
        if (detachedAnchor && detachedAnchor.annotationId !== record.annotationId) {
          return { status: "conflict", annotationId: record.annotationId, reason: "detached", message: "an existing schema 2 highlight has no matching Markdown entry" };
        }
        const pendingAnchor = sameBookAnchors.find((item) => item.annotationId !== record.annotationId && item.projectionState !== "consistent");
        if (pendingAnchor) {
          return { status: "conflict", annotationId: record.annotationId, reason: "changed", message: "an equivalent schema 2 highlight is still pending" };
        }
        if (existing?.record.deletedAt) return { status: "conflict", annotationId: record.annotationId, reason: "removed", message: "the schema 2 highlight was already deleted" };
        if (existing && (!equivalentHighlightAnchor(existing.record.anchor, record.anchor) || existing.record.bookId !== record.bookId || existing.record.color !== record.color)) {
          return { status: "conflict", annotationId: record.annotationId, reason: "changed", message: "the schema 2 highlight identity or color differs" };
        }
        const initialEntry = initialParsed.entries.find((item) => item.annotationId === record.annotationId);
        if (existing && initialEntry && !sameMarkdownEntry(initialEntry, entry)) {
          return { status: "conflict", annotationId: record.annotationId, reason: "changed", message: "the Markdown entry differs from the requested highlight" };
        }
        if (existing && existing.record.projectionState === "consistent" && initialEntry && sameMarkdownEntry(initialEntry, entry)) {
          return { status: "saved", annotationId: record.annotationId, revision: initialEntry.revision };
        }
        const pendingRecord = { ...record, projectionState: "pending" as const };
        if (!existing) bucket.push(cloneJson(pendingRecord));
        else bucket[existing.index] = cloneJson(pendingRecord);
        const pendingWrite = await this.writeTechnicalStore(store, bookPath);
        if (pendingWrite) return pendingWrite;

        let latestNote: string | null;
        try {
          latestNote = await this.readBoundNote(notePath);
        } catch (error) {
          return { status: "partial", annotationId: record.annotationId, phase: "markdown", retryable: true, message: errorMessage(error) };
        }
        if (latestNote === null) return { status: "partial", annotationId: record.annotationId, phase: "markdown", retryable: true, message: "bound schema 2 book note disappeared before append" };
        const latestParsed = parseMarkdownV2(latestNote, { bookId: record.bookId });
        if (!latestParsed.ok) {
          const issue = latestParsed.issues[0];
          return { status: "partial", annotationId: record.annotationId, phase: "markdown", retryable: false, message: issue?.message ?? "schema 2 book note is not writable" };
        }
        const existingEntry = latestParsed.entries.find((item) => item.annotationId === record.annotationId);
        let nextNote = latestNote;
        let entryRevision: string | undefined = existingEntry?.revision;
        if (existingEntry) {
          if (!sameMarkdownEntry(existingEntry, entry)) {
            return { status: "partial", annotationId: record.annotationId, phase: "markdown", retryable: false, message: "the Markdown entry changed while the pending record was being prepared" };
          }
        } else {
          const appended = appendMarkdownHighlightV2(latestNote, entry);
          if (!appended.ok) return { status: "partial", annotationId: record.annotationId, phase: "markdown", retryable: !appended.readOnly, message: appended.message };
          nextNote = appended.markdown;
          const reparsed = parseMarkdownV2(nextNote, { bookId: record.bookId });
          entryRevision = reparsed.entries.find((item) => item.annotationId === record.annotationId)?.revision;
          let beforeWrite: string | null;
          try {
            beforeWrite = await this.readBoundNote(notePath);
          } catch (error) {
            return { status: "partial", annotationId: record.annotationId, phase: "markdown", retryable: true, message: errorMessage(error) };
          }
          if (beforeWrite === null) return { status: "partial", annotationId: record.annotationId, phase: "markdown", retryable: true, message: "bound schema 2 book note disappeared before append" };
          if (beforeWrite !== latestNote) return { status: "partial", annotationId: record.annotationId, phase: "markdown", retryable: true, message: "schema 2 book note changed before append" };
          try {
            await this.io.write(notePath, nextNote);
            await this.saved(notePath, nextNote, record.annotationId);
          } catch (error) {
            return { status: "partial", annotationId: record.annotationId, phase: "markdown", retryable: true, message: errorMessage(error) };
          }
        }
        const finalized = this.findV2Record(store, bookPath, record.annotationId);
        if (!finalized) return { status: "failed", annotationId: record.annotationId, code: "record-missing-after-pending", retryable: false, message: "schema 2 pending record disappeared" };
        finalized.record.projectionState = "consistent";
        const finalizeWrite = await this.writeTechnicalStore(store, bookPath);
        if (finalizeWrite) return { status: "partial", annotationId: record.annotationId, phase: "finalize", retryable: true, message: finalizeWrite.message };
        return { status: "saved", annotationId: record.annotationId, revision: entryRevision };
      });
    });
  }

  async setHighlightColorV2(
    bookPath: string,
    bookId: string,
    annotationId: AnnotationId,
    color: HighlightRecordV2["color"],
    updatedAt: string,
  ): Promise<Schema2Result> {
    if (!this.options.technical) return { status: "failed", annotationId, code: "technical-store-unavailable", retryable: false, message: "schema 2 technical store is not configured" };
    return this.enqueueTechnical(bookPath, async () => {
      const technical = await this.readTechnicalStore();
      if (!technical.ok) return technical.result;
      const target = this.findV2Record(technical.parsed.store, bookPath, annotationId);
      if (!target || target.record.bookId !== bookId) return { status: "failed", annotationId, code: "highlight-not-found", retryable: false, message: "schema 2 highlight does not exist" };
      if (target.record.deletedAt) return { status: "conflict", annotationId, reason: "removed", message: "schema 2 highlight was deleted" };
      if (target.record.color === color) return { status: "saved", annotationId };
      target.record.color = color;
      target.record.updatedAt = updatedAt;
      const failure = await this.writeTechnicalStore(technical.parsed.store, bookPath);
      return failure ?? { status: "saved", annotationId };
    });
  }

  async saveHighlightNoteV2(
    notePath: string,
    bookId: string,
    annotationId: AnnotationId,
    noteMarkdown: string,
    expectedRevision?: string,
  ): Promise<Schema2Result> {
    return this.enqueue(notePath, async () => {
      let current: string | null;
      try {
        current = await this.readBoundNote(notePath);
      } catch (error) {
        return { status: "failed", annotationId, code: "note-read-failed", retryable: true, message: errorMessage(error) };
      }
      if (current === null) return { status: "failed", annotationId, code: "bound-note-missing", retryable: false, message: "bound schema 2 book note is missing" };
      const parsed = parseMarkdownV2(current, { bookId });
      if (!parsed.ok) {
        const issue = parsed.issues[0];
        return { status: "failed", annotationId, code: issue?.code ?? "invalid-note", retryable: false, message: issue?.message ?? "schema 2 book note is not writable" };
      }
      const entry = parsed.entries.find((item) => item.annotationId === annotationId);
      if (!entry) return { status: "conflict", annotationId, reason: "detached", message: "schema 2 Markdown entry does not exist" };
      const patched = patchMarkdownHighlightNoteV2(current, annotationId, noteMarkdown, expectedRevision, bookId);
      if (!patched.ok) return schema2MarkdownFailure(annotationId, patched);
      if (patched.action === "unchanged" || patched.markdown === current) return { status: "saved", annotationId, revision: entry.revision };
      let beforeWrite: string | null;
      try {
        beforeWrite = await this.readBoundNote(notePath);
      } catch (error) {
        return { status: "failed", annotationId, code: "note-read-failed", retryable: true, message: errorMessage(error) };
      }
      if (beforeWrite === null) return { status: "failed", annotationId, code: "bound-note-missing", retryable: false, message: "bound schema 2 book note is missing" };
      if (beforeWrite !== current) return { status: "conflict", annotationId, reason: "changed", message: "schema 2 book note changed before note write" };
      try {
        await this.io.write(notePath, patched.markdown);
        await this.saved(notePath, patched.markdown, annotationId);
      } catch (error) {
        return { status: "failed", annotationId, code: "note-write-failed", retryable: true, message: errorMessage(error) };
      }
      return { status: "saved", annotationId, revision: patched.revision };
    });
  }

  async removeNoteV2(
    notePath: string,
    bookId: string,
    annotationId: AnnotationId,
    expectedRevision?: string,
  ): Promise<Schema2Result> {
    return this.enqueue(notePath, async () => {
      let current: string | null;
      try {
        current = await this.readBoundNote(notePath);
      } catch (error) {
        return { status: "failed", annotationId, code: "note-read-failed", retryable: true, message: errorMessage(error) };
      }
      if (current === null) return { status: "failed", annotationId, code: "bound-note-missing", retryable: false, message: "bound schema 2 book note is missing" };
      const parsed = parseMarkdownV2(current, { bookId });
      if (!parsed.ok) {
        const issue = parsed.issues[0];
        return { status: "failed", annotationId, code: issue?.code ?? "invalid-note", retryable: false, message: issue?.message ?? "schema 2 book note is not writable" };
      }
      const entry = parsed.entries.find((item) => item.annotationId === annotationId);
      if (!entry) return { status: "conflict", annotationId, reason: "detached", message: "schema 2 Markdown entry does not exist" };
      const removed = removeMarkdownHighlightNoteV2(current, annotationId, expectedRevision, bookId);
      if (!removed.ok) return schema2MarkdownFailure(annotationId, removed);
      if (removed.action === "unchanged") return { status: "saved", annotationId, revision: entry.revision };
      let beforeWrite: string | null;
      try {
        beforeWrite = await this.readBoundNote(notePath);
      } catch (error) {
        return { status: "failed", annotationId, code: "note-read-failed", retryable: true, message: errorMessage(error) };
      }
      if (beforeWrite === null) return { status: "failed", annotationId, code: "bound-note-missing", retryable: false, message: "bound schema 2 book note is missing" };
      if (beforeWrite !== current) return { status: "conflict", annotationId, reason: "changed", message: "schema 2 book note changed before note removal" };
      try {
        await this.io.write(notePath, removed.markdown);
        await this.saved(notePath, removed.markdown, annotationId);
      } catch (error) {
        return { status: "failed", annotationId, code: "note-write-failed", retryable: true, message: errorMessage(error) };
      }
      return { status: "saved", annotationId, revision: removed.revision };
    });
  }

  async removeHighlightV2(
    bookPath: string,
    notePath: string,
    bookId: string,
    annotationId: AnnotationId,
    updatedAt: string,
    combined = false,
  ): Promise<Schema2Result> {
    if (!this.options.technical) return { status: "failed", annotationId, code: "technical-store-unavailable", retryable: false, message: "schema 2 technical store is not configured" };
    return this.enqueue(notePath, async () => {
      let current: string | null;
      try {
        current = await this.readBoundNote(notePath);
      } catch (error) {
        return { status: "failed", annotationId, code: "note-read-failed", retryable: true, message: errorMessage(error) };
      }
      if (current === null) return { status: "failed", annotationId, code: "bound-note-missing", retryable: false, message: "bound schema 2 book note is missing" };
      const parsedNote = parseMarkdownV2(current, { bookId });
      if (!parsedNote.ok) {
        const issue = parsedNote.issues[0];
        return { status: "failed", annotationId, code: issue?.code ?? "invalid-note", retryable: false, message: issue?.message ?? "schema 2 book note is not writable" };
      }
      const entry = parsedNote.entries.find((item) => item.annotationId === annotationId);
      if (!entry) {
        // A finalize failure leaves the technical tombstone pending after the
        // Markdown entry has already been removed. Retry that state by closing
        // the projection instead of treating our own completed removal as a
        // detached external edit.
        return this.enqueueTechnical(bookPath, async () => {
          const technical = await this.readTechnicalStore();
          if (!technical.ok) return technical.result;
          const target = this.findV2Record(technical.parsed.store, bookPath, annotationId);
          if (!target || target.record.bookId !== bookId) return { status: "conflict", annotationId, reason: "detached", message: "schema 2 Markdown entry does not exist" };
          if (!target.record.deletedAt) return { status: "conflict", annotationId, reason: "detached", message: "schema 2 Markdown entry does not exist" };
          if (target.record.projectionState === "consistent") return { status: "saved", annotationId };
          if (target.record.projectionState !== "pending") return { status: "conflict", annotationId, reason: "changed", message: "schema 2 deletion projection is not retryable" };
          target.record.projectionState = "consistent";
          const failure = await this.writeTechnicalStore(technical.parsed.store, bookPath);
          return failure
            ? { status: "partial", annotationId, phase: "finalize", retryable: true, message: failure.message }
            : { status: "saved", annotationId };
        });
      }
      if (!combined && entry.noteMarkdown !== undefined) return { status: "conflict", annotationId, reason: "invalid", message: "remove-note must be used before removing a highlighted entry with a note" };

      return this.enqueueTechnical(bookPath, async () => {
        const technical = await this.readTechnicalStore();
        if (!technical.ok) return technical.result;
        const target = this.findV2Record(technical.parsed.store, bookPath, annotationId);
        if (!target || target.record.bookId !== bookId) return { status: "failed", annotationId, code: "highlight-not-found", retryable: false, message: "schema 2 highlight does not exist" };
        const tombstone = { ...target.record, deletedAt: target.record.deletedAt || updatedAt, updatedAt, projectionState: "pending" as const };
        technical.parsed.store[bookPath][target.index] = tombstone;
        const pendingWrite = await this.writeTechnicalStore(technical.parsed.store, bookPath);
        if (pendingWrite) return pendingWrite;

        let latestNote: string | null;
        try {
          latestNote = await this.readBoundNote(notePath);
        } catch (error) {
          return { status: "partial", annotationId, phase: "remove-markdown", retryable: true, message: errorMessage(error) };
        }
        if (latestNote === null) return { status: "partial", annotationId, phase: "remove-markdown", retryable: true, message: "bound schema 2 book note disappeared before removal" };
        const latestParsed = parseMarkdownV2(latestNote, { bookId });
        if (!latestParsed.ok) {
          const issue = latestParsed.issues[0];
          return { status: "partial", annotationId, phase: "remove-markdown", retryable: false, message: issue?.message ?? "schema 2 book note is not writable" };
        }
        if (!latestParsed.entries.some((item) => item.annotationId === annotationId)) {
          return { status: "partial", annotationId, phase: "remove-markdown", retryable: false, message: "schema 2 Markdown entry was removed externally" };
        }
        const removed = removeMarkdownHighlightEntryV2(latestNote, annotationId, { expectedBookId: bookId });
        if (!removed.ok) return { status: "partial", annotationId, phase: "remove-markdown", retryable: !removed.readOnly, message: removed.message };
        if (removed.action === "removed" && removed.markdown !== latestNote) {
          let beforeWrite: string | null;
          try {
            beforeWrite = await this.readBoundNote(notePath);
          } catch (error) {
            return { status: "partial", annotationId, phase: "remove-markdown", retryable: true, message: errorMessage(error) };
          }
          if (beforeWrite === null) return { status: "partial", annotationId, phase: "remove-markdown", retryable: true, message: "bound schema 2 book note disappeared before removal" };
          if (beforeWrite !== latestNote) return { status: "partial", annotationId, phase: "remove-markdown", retryable: true, message: "schema 2 book note changed before removal" };
          try {
            await this.io.write(notePath, removed.markdown);
            await this.saved(notePath, removed.markdown, annotationId);
          } catch (error) {
            return { status: "partial", annotationId, phase: "remove-markdown", retryable: true, message: errorMessage(error) };
          }
        }
        (technical.parsed.store[bookPath][target.index] as HighlightRecordV2).projectionState = "consistent";
        const finalizeWrite = await this.writeTechnicalStore(technical.parsed.store, bookPath);
        if (finalizeWrite) return { status: "partial", annotationId, phase: "finalize", retryable: true, message: finalizeWrite.message };
        return { status: "saved", annotationId };
      });
    });
  }

  private async readTechnicalStore(): Promise<
    | { ok: true; parsed: ReturnType<typeof parseHighlightStoreV2> }
    | { ok: false; result: Extract<Schema2Result, { status: "failed" }> }
  > {
    const technical = this.options.technical;
    if (!technical) return { ok: false, result: { status: "failed", code: "technical-store-unavailable", retryable: false, message: "schema 2 technical store is not configured" } };
    try {
      const source = await technical.read();
      const parsed = parseHighlightStoreV2(source == null || source === "" ? {} : source);
      if (!parsed.ok) {
        const issue = parsed.issues[0];
        return { ok: false, result: { status: "failed", code: issue?.code ?? "technical-store-invalid", retryable: false, message: issue?.message ?? "schema 2 technical store is not writable" } };
      }
      return { ok: true, parsed };
    } catch (error) {
      if (isNotFound(error)) return { ok: true, parsed: parseHighlightStoreV2({}) };
      return { ok: false, result: { status: "failed", code: "technical-store-read-failed", retryable: true, message: errorMessage(error) } };
    }
  }

  private async writeTechnicalStore(
    store: Record<string, unknown[]>,
    bookPath?: string,
  ): Promise<Extract<Schema2Result, { status: "failed" }> | null> {
    const technical = this.options.technical;
    if (!technical) return { status: "failed", code: "technical-store-unavailable", retryable: false, message: "schema 2 technical store is not configured" };
    try {
      serializeHighlightStoreV2(store);
      await technical.write(store, bookPath);
      return null;
    } catch (error) {
      return { status: "failed", code: "technical-store-write-failed", retryable: true, message: errorMessage(error) };
    }
  }

  private async readBoundNote(path: string): Promise<string | null> {
    try {
      return await this.io.read(path);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  private enqueueTechnical<T>(_path: string, task: () => Promise<T>): Promise<T> {
    // All book buckets live in one physical JSON file. A per-book queue would
    // allow two read-modify-write transactions to overwrite one another.
    const queueKey = "__technical-highlights-store__";
    const previous = this.technicalQueues.get(queueKey) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => {
      const technical = this.options.technical;
      return technical?.withLock ? technical.withLock(task) : task();
    });
    const tail = next.then(() => undefined, () => undefined);
    this.technicalQueues.set(queueKey, tail);
    void tail.then(() => {
      if (this.technicalQueues.get(queueKey) === tail) this.technicalQueues.delete(queueKey);
    });
    return next;
  }

  private findV2Record(
    store: Record<string, unknown[]>,
    bookPath: string,
    annotationId: AnnotationId,
  ): { record: HighlightRecordV2; index: number } | null {
    const bucket = store[bookPath];
    if (!Array.isArray(bucket)) return null;
    for (let index = 0; index < bucket.length; index += 1) {
      const item = bucket[index];
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      if ((item as { schemaVersion?: unknown }).schemaVersion !== 2 || (item as { annotationId?: unknown }).annotationId !== annotationId) continue;
      const valid = validateHighlightRecordV2(item);
      if (valid.ok) return { record: valid.value, index };
    }
    return null;
  }

  private enqueue<T>(path: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(path) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const tail = next.then(() => undefined, () => undefined);
    this.queues.set(path, tail);
    void tail.then(() => {
      if (this.queues.get(path) === tail) this.queues.delete(path);
    });
    return next;
  }

  private async commit(path: string, previous: string, next: string, annotationId: string): Promise<SaveResult> {
    if (previous === next) return this.saved(path, next, annotationId);
    try {
      await this.io.write(path, next);
      return this.saved(path, next, annotationId);
    } catch (error) {
      return this.failed(annotationId, errorMessage(error), true);
    }
  }

  private async saved(path: string, markdown: string, annotationId: string): Promise<SaveResult> {
    const snapshot = await this.snapshot(path, markdown);
    const current = this.cache.get(path);
    const entry: CachedNote = {
      ...snapshot,
      listeners: current?.listeners ?? new Set<NoteSubscriber>(),
    };
    this.cache.set(path, entry);
    this.notify(entry);
    return { status: "saved", annotationId, revision: snapshot.revision };
  }

  private failed(annotationId: string, message: string, retryable: boolean): SaveResult {
    return { status: "failed", annotationId, retryable, message };
  }

  private async readOrEmpty(path: string): Promise<string> {
    try {
      return await this.io.read(path);
    } catch (error) {
      if (isNotFound(error)) return "";
      throw error;
    }
  }

  private async snapshot(path: string, markdown: string): Promise<NoteSnapshot> {
    return { path, markdown, revision: await noteRevision(markdown) };
  }

  private publicSnapshot(entry: CachedNote): NoteSnapshot {
    return { path: entry.path, markdown: entry.markdown, revision: entry.revision };
  }

  private notify(entry: CachedNote): void {
    const snapshot = this.publicSnapshot(entry);
    // Snapshot the listeners so a subscriber can safely unsubscribe or add another
    // subscriber without changing which listeners receive this notification.
    for (const listener of Array.from(entry.listeners)) {
      try {
        listener(snapshot);
      } catch (error) {
        // A notification is downstream of a successful read/write. Keep that
        // Result successful while still surfacing a broken consumer.
        console.error("BookNotes subscriber failed", error);
      }
    }
  }
}

function isNotFound(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
