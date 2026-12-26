import {
  captureAnchor,
  locateAnchor,
  type LocateResult,
  type SectionTextMap,
} from "./anchor";
import {
  BookNotes,
  type Schema2CreateInput,
  type Schema2LoadResult,
  type Schema2Result,
  type NoteSnapshot,
} from "./book-notes";
import type {
  AnnotationInput,
  AnnotationId,
  EpubAnchorV1,
  HighlightRecordV2,
  SaveResult,
} from "./annotation-format";

export interface SelectionSnapshot {
  generation: number;
  anchor: EpubAnchorV1;
  quote: string;
}

export interface ReaderSessionOptions {
  bookId: string;
  bookNotes: BookNotes;
  bookPath?: string;
  notePath?: string;
  onNoteChanged?: (snapshot: NoteSnapshot) => void;
}

export class ReaderSession {
  private generation = 0;
  private disposed = false;
  private bookPath?: string;
  private notePath?: string;
  private unsubscribeNote?: () => void;
  private pendingNoteLoad?: {
    path: string;
    generation: number;
    promise: Promise<NoteSnapshot | null>;
  };
  private pendingSubscription?: {
    path: string;
    token: number;
    promise: Promise<boolean>;
  };
  private subscriptionToken = 0;

  constructor(private readonly options: ReaderSessionOptions) {
    this.bookPath = options.bookPath;
    this.notePath = options.notePath;
  }

  get bookId(): string {
    return this.options.bookId;
  }

  get currentBookPath(): string | undefined {
    return this.bookPath;
  }

  setBookPath(bookPath: string | undefined): void {
    this.bookPath = bookPath;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get currentNotePath(): string | undefined {
    return this.notePath;
  }

  setNotePath(notePath: string | undefined): void {
    if (this.notePath === notePath) return;
    const previousPath = this.notePath;
    this.notePath = notePath;
    this.subscriptionToken += 1;
    this.unsubscribeNote?.();
    this.unsubscribeNote = undefined;
    if (previousPath) this.options.bookNotes.release(previousPath);
  }

  beginLoad(): number {
    this.assertActive();
    this.generation += 1;
    return this.generation;
  }

  isCurrent(generation: number): boolean {
    return !this.disposed && generation === this.generation;
  }

  captureSelection(
    map: SectionTextMap,
    range: Range,
    contentFingerprint: string,
    fallbackProgress?: number,
  ): SelectionSnapshot | null {
    this.assertActive();
    const anchor = captureAnchor(map, range, contentFingerprint, fallbackProgress);
    if (!anchor) return null;
    return { generation: this.generation, anchor, quote: anchor.exact };
  }

  locate(map: SectionTextMap, anchor: EpubAnchorV1, generation = this.generation): LocateResult {
    if (!this.isCurrent(generation)) return { status: "missing", reason: "stale-session" };
    return locateAnchor(map, anchor);
  }

  loadNote(generation = this.generation): Promise<NoteSnapshot | null> {
    const path = this.notePath;
    if (!this.isCurrent(generation) || !path) return Promise.resolve(null);

    const pending = this.pendingNoteLoad;
    if (pending?.path === path && pending.generation === generation) return pending.promise;

    const promise = this.loadNoteFor(path, generation);
    const current = { path, generation, promise };
    this.pendingNoteLoad = current;
    void promise.then(
      () => {
        if (this.pendingNoteLoad === current) this.pendingNoteLoad = undefined;
      },
      () => {
        if (this.pendingNoteLoad === current) this.pendingNoteLoad = undefined;
      },
    );
    return promise;
  }

  private async loadNoteFor(path: string, generation: number): Promise<NoteSnapshot | null> {
    const snapshot = await this.options.bookNotes.load(path);
    if (!this.isCurrent(generation) || this.notePath !== path) {
      this.options.bookNotes.release(path);
      return null;
    }

    if (this.options.onNoteChanged) {
      const subscribed = await this.ensureNoteSubscription(path);
      if (!subscribed || !this.isCurrent(generation) || this.notePath !== path) return null;
    }
    return snapshot;
  }

  private ensureNoteSubscription(path: string): Promise<boolean> {
    if (!this.options.onNoteChanged) return Promise.resolve(true);
    if (this.disposed || this.notePath !== path) return Promise.resolve(false);
    if (this.unsubscribeNote) return Promise.resolve(true);

    const pending = this.pendingSubscription;
    if (pending?.path === path && pending.token === this.subscriptionToken) return pending.promise;

    const token = ++this.subscriptionToken;
    const listener = (next: NoteSnapshot): void => {
      if (this.disposed || this.notePath !== path || this.subscriptionToken !== token) return;
      this.options.onNoteChanged?.(next);
    };
    const promise = this.options.bookNotes.subscribe(path, listener).then((unsubscribe) => {
      const active = !this.disposed
        && this.notePath === path
        && this.subscriptionToken === token;
      if (active) {
        this.unsubscribeNote = unsubscribe;
        return true;
      }

      unsubscribe();
      this.options.bookNotes.release(path);
      return false;
    });
    const current = { path, token, promise };
    this.pendingSubscription = current;
    void promise.then(
      () => {
        if (this.pendingSubscription === current) this.pendingSubscription = undefined;
      },
      () => {
        if (this.pendingSubscription === current) this.pendingSubscription = undefined;
      },
    );
    return promise;
  }

  async createAnnotation(
    input: AnnotationInput,
    notePath = this.notePath,
    generation = this.generation,
  ): Promise<SaveResult> {
    if (!this.isCurrent(generation)) return this.failed(input.metadata.annotationId, "stale-session", false);
    if (!notePath) return this.failed(input.metadata.annotationId, "book-note-not-bound", false);
    this.setNotePath(notePath);
    return this.options.bookNotes.create(notePath, input);
  }

  async updateNote(
    annotationId: AnnotationId,
    baseNoteHash: string,
    noteMarkdown: string,
    notePath = this.notePath,
    generation = this.generation,
  ): Promise<SaveResult> {
    if (!this.isCurrent(generation)) return this.failed(annotationId, "stale-session", false);
    if (!notePath) return this.failed(annotationId, "book-note-not-bound", false);
    return this.options.bookNotes.updateNote({ path: notePath, annotationId, baseNoteHash, noteMarkdown });
  }

  async setHighlight(
    annotationId: AnnotationId,
    update: { color?: "yellow" | "green" | "blue" | "pink"; highlightEnabled?: boolean; updatedAt?: string },
    notePath = this.notePath,
    generation = this.generation,
    expectedRevision?: string,
  ): Promise<SaveResult> {
    if (!this.isCurrent(generation)) return this.failed(annotationId, "stale-session", false);
    if (!notePath) return this.failed(annotationId, "book-note-not-bound", false);
    if (expectedRevision === undefined) return this.options.bookNotes.setHighlight(notePath, annotationId, update);
    return this.options.bookNotes.setHighlight(notePath, annotationId, update, expectedRevision);
  }

  async archive(
    annotationId: AnnotationId,
    updatedAt: string,
    notePath = this.notePath,
    generation = this.generation,
    expectedRevision?: string,
  ): Promise<SaveResult> {
    if (!this.isCurrent(generation)) return this.failed(annotationId, "stale-session", false);
    if (!notePath) return this.failed(annotationId, "book-note-not-bound", false);
    if (expectedRevision === undefined) return this.options.bookNotes.archive(notePath, annotationId, updatedAt);
    return this.options.bookNotes.archive(notePath, annotationId, updatedAt, expectedRevision);
  }

  async loadAggregateV2(
    bookPath = this.bookPath,
    notePath = this.notePath,
    generation = this.generation,
  ): Promise<Schema2LoadResult> {
    if (!this.isCurrent(generation)) return { status: "failed", code: "stale-session", retryable: false, message: "session is no longer current" };
    if (!bookPath || !notePath) return { status: "failed", code: "invalid-binding", retryable: false, message: "schema 2 aggregate requires a bound book and note" };
    return this.options.bookNotes.loadAggregateV2(bookPath, this.bookId, notePath);
  }

  async createHighlightV2(
    input: Schema2CreateInput,
    generation = this.generation,
  ): Promise<Schema2Result> {
    if (!this.isCurrent(generation)) return { status: "failed", annotationId: input.record.annotationId, code: "stale-session", retryable: false, message: "session is no longer current" };
    if (input.record.bookId !== this.bookId || input.entry.bookId !== this.bookId) {
      return { status: "conflict", annotationId: input.record.annotationId, reason: "invalid", message: "highlight bookId does not match the session bookId" };
    }
    this.bookPath = input.bookPath;
    this.setNotePath(input.notePath);
    return this.options.bookNotes.createHighlightV2(input);
  }

  async setHighlightColorV2(
    annotationId: AnnotationId,
    color: HighlightRecordV2["color"],
    updatedAt: string,
    bookPath = this.bookPath,
    generation = this.generation,
  ): Promise<Schema2Result> {
    if (!this.isCurrent(generation)) return { status: "failed", annotationId, code: "stale-session", retryable: false, message: "session is no longer current" };
    if (!bookPath) return { status: "failed", annotationId, code: "invalid-binding", retryable: false, message: "schema 2 color change requires a book path" };
    return this.options.bookNotes.setHighlightColorV2(bookPath, this.bookId, annotationId, color, updatedAt);
  }

  async saveHighlightNoteV2(
    annotationId: AnnotationId,
    noteMarkdown: string,
    expectedRevision?: string,
    notePath = this.notePath,
    generation = this.generation,
  ): Promise<Schema2Result> {
    if (!this.isCurrent(generation)) return { status: "failed", annotationId, code: "stale-session", retryable: false, message: "session is no longer current" };
    if (!notePath) return { status: "failed", annotationId, code: "invalid-binding", retryable: false, message: "schema 2 note save requires a note path" };
    return this.options.bookNotes.saveHighlightNoteV2(notePath, this.bookId, annotationId, noteMarkdown, expectedRevision);
  }

  async removeNoteV2(
    annotationId: AnnotationId,
    expectedRevision?: string,
    notePath = this.notePath,
    generation = this.generation,
  ): Promise<Schema2Result> {
    if (!this.isCurrent(generation)) return { status: "failed", annotationId, code: "stale-session", retryable: false, message: "session is no longer current" };
    if (!notePath) return { status: "failed", annotationId, code: "invalid-binding", retryable: false, message: "schema 2 note removal requires a note path" };
    return this.options.bookNotes.removeNoteV2(notePath, this.bookId, annotationId, expectedRevision);
  }

  async removeHighlightV2(
    annotationId: AnnotationId,
    updatedAt: string,
    bookPath = this.bookPath,
    notePath = this.notePath,
    generation = this.generation,
  ): Promise<Schema2Result> {
    if (!this.isCurrent(generation)) return { status: "failed", annotationId, code: "stale-session", retryable: false, message: "session is no longer current" };
    if (!bookPath || !notePath) return { status: "failed", annotationId, code: "invalid-binding", retryable: false, message: "schema 2 highlight removal requires a book and note path" };
    return this.options.bookNotes.removeHighlightV2(bookPath, notePath, this.bookId, annotationId, updatedAt, false);
  }

  async removeHighlightAndNoteV2(
    annotationId: AnnotationId,
    updatedAt: string,
    bookPath = this.bookPath,
    notePath = this.notePath,
    generation = this.generation,
  ): Promise<Schema2Result> {
    if (!this.isCurrent(generation)) return { status: "failed", annotationId, code: "stale-session", retryable: false, message: "session is no longer current" };
    if (!bookPath || !notePath) return { status: "failed", annotationId, code: "invalid-binding", retryable: false, message: "schema 2 highlight removal requires a book and note path" };
    return this.options.bookNotes.removeHighlightV2(bookPath, notePath, this.bookId, annotationId, updatedAt, true);
  }

  dispose(): void {
    if (this.disposed) return;
    const path = this.notePath;
    this.disposed = true;
    this.generation += 1;
    this.subscriptionToken += 1;
    this.unsubscribeNote?.();
    this.unsubscribeNote = undefined;
    if (path) this.options.bookNotes.release(path);
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("ReaderSession has been disposed");
  }

  private failed(annotationId: string, message: string, retryable: boolean): SaveResult {
    return { status: "failed", annotationId, retryable, message };
  }
}
