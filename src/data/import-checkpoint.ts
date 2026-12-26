import { sha256Hex } from "./source-bytes";
import { workspacePaths } from "./v3-paths";
import type { VaultAdapter } from "./adapter-contracts";
import { createEmptyBookNoteV3 } from "./book-notes-v3-semantic";
import { isBookNoteOwnershipLeaf } from "./book-note-ownership";
import { NOTE_UUID } from "./book-notes-v3-markdown";
import { readLibraryImportDirectory } from "./library-import-directory";
import {
  createDomainError, errorResult, okResult, operationContextError, securityRejected,
  type OperationContext, type Result,
} from "./contracts";
import type {
  EpubImportOutcome, ImportInventory, ImportPreview, PrepareImportRequest, ResumeImportRequest,
  WorkspaceStore,
} from "./reader-data-contracts";
import { validateBookDocumentV3, type BookDocumentV3, type WorkspaceMarkerV3 } from "./v3-models";
import { canonical, decoder, detail, encoder, ImportFailure, importTerminalMatches, initialState,
  same, stop, take, uuid, type Intent, type Loaded } from "./epub-import-journal";
import { EpubImportArtifacts, epubImportIdentity, epubImportReceiptMatches, type EpubImportScope } from "./workspace-artifacts-epub-import";
export { inspectImportCheckpointResponsibility } from "./workspace-artifacts-epub-import";

function portable(path: string): string {
  return path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

function truncateUtf8(value: string, maxBytes: number): string {
  let output = "";
  let used = 0;
  for (const point of value) {
    used += encoder.encode(point).length;
    if (used > maxBytes) break;
    output += point;
  }
  return output;
}

function readableBase(title: string): string {
  const normalized = title.normalize("NFKC")
    .replace(/[<>:"/\\|?*\p{Cc}\p{Cf}\p{Cs}]+/gu, "-")
    .replace(/\s+/gu, " ")
    .replace(/^[ .]+|[ .]+$/g, "");
  const base = truncateUtf8(normalized, 120).replace(/[ .]+$/g, "");
  if (!base || !/[^. -]/u.test(base)) return "Book";
  const device = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9]|CONIN\$|CONOUT\$)$/i;
  return device.test(base.split(".", 1)[0].trimEnd()) ? `Book ${base}` : base;
}

interface Observation {
  preview: ImportPreview;
  source?: Uint8Array;
  staged?: Uint8Array;
  state?: Uint8Array;
  book?: Uint8Array;
  note?: Uint8Array;
  stagedNote?: Uint8Array;
  terminal?: Uint8Array;
}
export interface ImportCheckpointDependencies {
  vault: VaultAdapter;
  ready(context: OperationContext): Promise<Result<WorkspaceMarkerV3>>;
  store: Pick<WorkspaceStore, "readState" | "writeState" | "writeBook" | "scanBookDocuments" | "readBook" | "promoteLegacyOwnershipForWrite">;
}

/** Coordinates confirmed EPUB publication without rollback or implicit repair. */
export class ImportCheckpoints {
  private readonly paths: ReturnType<typeof workspacePaths>;
  private readonly artifacts: EpubImportArtifacts;

  constructor(private readonly dependencies: ImportCheckpointDependencies) {
    this.paths = workspacePaths(dependencies.vault);
    this.artifacts = new EpubImportArtifacts(dependencies.vault);
  }

  private get vault() { return this.dependencies.vault; }

  private choosePaths(title: string, occupied: ReadonlySet<string>) {
    const base = readableBase(title);
    for (let suffix = 1; suffix <= 10_000; suffix += 1) {
      const stem = suffix === 1 ? base : `${base} (${suffix})`;
      const sourcePath = `library/${stem}.epub`;
      const notePath = `notes/${stem}.md`;
      if (!occupied.has(portable(sourcePath)) && !occupied.has(portable(notePath))) return { sourcePath, notePath };
    }
    return stop("conflict", "All readable import names are occupied");
  }

  private async contentPaths(directory: "library" | "notes", ctx: OperationContext): Promise<string[]> {
    const prefix = `${this.paths.V3_ROOT}/${directory}/`;
    const entries = take(await this.vault.list(prefix.slice(0, -1), ctx));
    const invalid = entries.some(({ path }) => !path.startsWith(prefix)
      || !path.slice(prefix.length) || path.slice(prefix.length).includes("/"));
    if (invalid) throw new ImportFailure(securityRejected("Invalid import destination listing"));
    return entries.map(entry => entry.path.slice(this.paths.V3_ROOT.length + 1));
  }

  private async pathClaims(ctx: OperationContext, own?: Loaded) {
    const library = take(await readLibraryImportDirectory(this.vault, ctx));
    const paths = library.map(entry => entry.relative).concat(await this.contentPaths("notes", ctx));
    const ownBook = own?.intent.book;
    const claimed = new Set(paths.filter(path => path !== ownBook?.source.path && path !== ownBook?.note.path).map(portable));
    const registered: BookDocumentV3["source"][] = [];
    const protectedSources = new Set<string>();
    const books = take(await this.vault.list(`${this.paths.V3_ROOT}/workspace/books`, ctx));
    const directBookPath = this.paths.pattern(/^workspace\/books\/([^/]+)$/);
    const seen = new Set<string>();
    const invalidOwner = () => stop("conflict", "Cannot prove the import destination's Book ownership");
    for (const entry of books) {
      const leaf = directBookPath.exec(entry.path)?.[1] ?? "";
      const portablePath = portable(entry.path);
      if (entry.kind !== "file" || seen.has(portablePath)) invalidOwner();
      seen.add(portablePath);
      if (own?.intent.schemaVersion === 1 && isBookNoteOwnershipLeaf(leaf)) continue;
      const id = /^([A-Za-z0-9_-]{1,128})\.json$/.exec(leaf)?.[1];
      if (!id) invalidOwner();
      if (id === ownBook?.bookId) continue;
      const raw = take(await this.vault.read(entry.path, ctx));
      const checked = validateBookDocumentV3(JSON.parse(decoder.decode(raw)));
      if (!checked.ok || checked.value.bookId !== id) {
        invalidOwner();
      } else {
        const source = portable(checked.value.source.path);
        registered.push(checked.value.source);
        protectedSources.add(source);
        claimed.add(source);
        claimed.add(portable(checked.value.note.path));
      }
    }

    // Other unfinished checkpoints also reserve canonical names before any asset appears there.
    for (const entry of await this.artifacts.roots(ctx)) {
      const attemptId = this.artifacts.isRoot(entry.path) && epubImportIdentity(entry.path);
      if (!attemptId || entry.kind !== "folder" || own?.root === entry.path) continue;
      const checkpoint = await this.artifacts.readJournal(entry.path, attemptId, ctx);
      if (!checkpoint) continue;
      const terminal = await this.artifacts.readTerminal(entry.path, ctx);
      if (terminal && importTerminalMatches(terminal, checkpoint)) continue;
      const source = portable(checkpoint.intent.book.source.path);
      protectedSources.add(source);
      claimed.add(source);
      claimed.add(portable(checkpoint.intent.book.note.path));
    }
    return { claimed, registered, protectedSources };
  }

  private async load(root: string, id: string, ctx: OperationContext): Promise<Loaded> {
    const loaded = (await this.artifacts.readJournal(root, id, ctx, true))!;
    await this.scope(loaded.intent, ctx);
    return loaded;
  }

  private validInitialBook(book: BookDocumentV3): boolean {
    return uuid(book.bookId) && book.revision === 0 && book.annotations.length === 0
      && !book.bookmarks?.length && !book.tombstones?.length && book.metadata.format === "epub"
      && /^library\/[^/]+\.epub$/.test(book.source.path) && /^notes\/[^/]+\.md$/.test(book.note.path)
      && /^[0-9a-f]{64}$/.test(book.source.sha256) && book.source.byteSize > 0;
  }

  private async scope(intent: Intent, ctx: OperationContext): Promise<void> {
    const marker = take(await this.dependencies.ready(ctx));
    if (marker.schemaVersion === 1 || marker.workspaceId !== intent.workspaceId
      || (intent.schemaVersion === 2) !== (marker.schemaVersion === 3)
      || await sha256Hex(take(await this.vault.read(this.paths.V3_MARKER, ctx))) !== intent.markerHash) {
      stop("conflict", "Import workspace marker changed");
    }
  }

  private async unchanged(loaded: Loaded, ctx: OperationContext): Promise<void> {
    await this.scope(loaded.intent, ctx);
    await this.artifacts.checkJournal(loaded, ctx);
  }

  private async observe(loaded: Loaded, ctx: OperationContext): Promise<Observation> {
    await this.unchanged(loaded, ctx);
    const { intent } = loaded;
    const { book } = intent;
    const { paths, values } = await this.artifacts.readPublicationSlots(loaded, ctx);
    const [, , source, staged, state, record, note, terminal, sourceReceipt, stagedNote, noteReceipt] = values;
    const fingerprints: unknown[] = [];
    for (let index = 0; index < paths.length; index += 1) {
      const bytes = values[index];
      fingerprints.push([paths[index], bytes ? [bytes.length, await sha256Hex(bytes)] : null]);
    }
    const stateRows = take(await this.vault.list(`${this.paths.V3_ROOT}/workspace/states`, ctx));
    const copies = stateRows.filter(entry => this.paths.classifyReadingStateCopy(entry.path, entry.kind)?.bookId === book.bookId)
      .map(entry => [entry.path, entry.kind]).sort((left, right) => left[0].localeCompare(right[0]));
    const members = await this.artifacts.members(loaded, ctx);

    // Diagnostics deliberately apply in order; later evidence can supersede an earlier explanation.
    let issue = members.issue;
    const sourceMatches = !!source && source.length === book.source.byteSize && await sha256Hex(source) === book.source.sha256;
    if (source && !sourceMatches) issue = "Canonical source differs from this import";
    if (source && staged) issue = "Both active and staged sources exist; activation ownership is ambiguous";
    if (sourceReceipt && !epubImportReceiptMatches(sourceReceipt, loaded, "source")) issue = "Invalid source activation evidence";
    if (source && (!sourceReceipt || !epubImportReceiptMatches(sourceReceipt, loaded, "source"))) {
      issue = "Canonical source appeared without verified source activation evidence";
    }
    if (staged && (staged.length !== book.source.byteSize || await sha256Hex(staged) !== book.source.sha256)) {
      issue = "Import stage source changed";
    }
    const authority = await this.dependencies.store.readState(book.bookId, ctx);
    if (!authority.ok && authority.error.code !== "missing") issue = "Reading state authority is unavailable or protected";
    if (state && !authority.ok) issue = "Reading state differs from the initial import";
    if (!state && authority.ok) issue = "Reading state changed during observation";
    let bookExact = false;
    if (record) {
      try { bookExact = same(JSON.parse(decoder.decode(record)), book); }
      catch { /* An unreadable published Book is not an exact match. */ }
      if (!bookExact) issue = "Book document differs from the initial import";
    }
    if (record && (!sourceMatches || !state || !authority.ok)) issue = "Published book assets require review; import will not recreate them";
    if (!bookExact && state && authority.ok && !same(authority.value, intent.state)) issue = "Reading state differs from the initial import";

    let noteReady = !note;
    if (intent.schemaVersion === 2) {
      const expectedNote = createEmptyBookNoteV3(book.bookId, book.metadata.title);
      const matches = (candidate: Uint8Array) => candidate.length === expectedNote.length
        && candidate.every((byte, i) => byte === expectedNote[i]);
      const noteEvidence = !!noteReceipt && epubImportReceiptMatches(noteReceipt, loaded, "note");
      noteReady = !!note && matches(note) && noteEvidence && !stagedNote;
      if (stagedNote && !matches(stagedNote)) issue = "Import stage note changed";
      if (noteReceipt && !noteEvidence) issue = "Invalid note activation evidence";
      if ((note || stagedNote || noteEvidence || state) && !sourceMatches) issue = "Import assets are not a reachable publication prefix";
      if (note && !noteReady) issue = "An existing note lacks verified activation; import will not adopt it";
      if (!note && (record || state || noteEvidence && !stagedNote)) issue = "Import note is missing after activation; import will not recreate it";

      const listed = (await this.contentPaths("library", ctx)).concat(await this.contentPaths("notes", ctx));
      const aliases = listed.filter(path => (path !== book.source.path && portable(path) === portable(book.source.path))
        || (path !== book.note.path && portable(path) === portable(book.note.path))).sort();
      if (aliases.length > 0) {
        issue = "Import destination has a portable name collision";
        for (const alias of aliases) fingerprints.push([alias, "portable-alias"]);
      }
    } else if (note) {
      issue = "An existing note requires review; import will not adopt it";
    }
    if (terminal && !importTerminalMatches(terminal, loaded)) issue = "Invalid import settlement evidence";

    const published = !issue && sourceMatches && !!state && authority.ok && bookExact && noteReady;
    const token = await sha256Hex(encoder.encode(canonical({
      fingerprints, copies, members: members.entries, authority: authority.ok ? authority.value : authority.error.code,
    })));
    const preview: ImportPreview = {
      attemptId: intent.attemptId,
      bookId: book.bookId,
      title: book.metadata.title,
      sha256: book.source.sha256,
      byteSize: book.source.byteSize,
      token,
      status: issue ? "blocked" : published ? "published" : "pending",
      needsSource: !sourceMatches,
    };
    if (issue) preview.issue = issue;
    return { preview, source, staged, state, book: record, note, stagedNote, terminal };
  }

  private partial(ctx: OperationContext, attemptId: string, bookId: string, root: string, cause: unknown): Result<never> {
    return errorResult(ctx.operationId, createDomainError("partial", {
      message: "Import is unfinished; inspect and explicitly resume this attempt",
      userAction: "resolve",
      retryable: false,
      cause: {
        kind: "interrupted-import",
        attemptId,
        bookId,
        stage: root,
        descriptor: this.artifacts.checkpointPath(root),
        cause: detail(cause),
      },
    }));
  }

  async prepare(request: PrepareImportRequest, context: OperationContext): Promise<Result<ImportPreview>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context?.operationId, contextError);
    const ctx = { ...context };
    let dispatchedAttemptId: string | undefined;
    let dispatchedRoot: string | undefined;
    let bookId = "";

    try {
      if (!this.vault.listImportStageRoots) stop("unsupported", "Import discovery is unavailable");
      const captured = structuredClone(request);
      const validated = validateBookDocumentV3(captured.book);
      if (!validated.ok || !this.validInitialBook(validated.value)
        || (captured.duplicateDecision !== undefined && captured.duplicateDecision !== "separate-copy")
        || (captured.allocateReadablePaths !== undefined && captured.allocateReadablePaths !== true)) {
        throw new ImportFailure(securityRejected("Invalid initial import request"));
      }

      // This is the validated private capture, not the caller's Book.
      const book = validated.value;
      bookId = book.bookId;
      if (ctx.bookId !== undefined && ctx.bookId !== bookId) stop("conflict", "Import context scope mismatch");
      let marker = take(await this.dependencies.ready(ctx));
      take(await readLibraryImportDirectory(this.vault, ctx));
      let markerHash = await sha256Hex(take(await this.vault.read(this.paths.V3_MARKER, ctx)));
      const withNote = marker.schemaVersion === 3;
      if (withNote) {
        if (!NOTE_UUID.test(bookId)) throw new ImportFailure(securityRejected("Invalid Markdown book identity"));
        const { claimed } = await this.pathClaims(ctx);
        if (captured.allocateReadablePaths) {
          const paths = this.choosePaths(book.metadata.title, claimed);
          book.source.path = paths.sourcePath;
          book.note.path = paths.notePath;
        } else if (claimed.has(portable(book.source.path)) || claimed.has(portable(book.note.path))) {
          stop("conflict", "Initial import destinations are occupied or reserved");
        }
      }

      const state = await this.dependencies.store.readState(bookId, ctx);
      if (state.ok || state.error.code !== "missing") stop("conflict", "Initial import state is occupied or protected");
      const destinations = [
        `${this.paths.V3_ROOT}/${book.source.path}`,
        `${this.paths.V3_ROOT}/${book.note.path}`,
        `${this.paths.V3_ROOT}/workspace/books/${bookId}.json`,
      ];
      for (const path of destinations) {
        if (take(await this.vault.exists(path, ctx))) stop("conflict", "Initial import destination is occupied");
      }

      if (marker.schemaVersion === 1) {
        const promote = this.dependencies.store.promoteLegacyOwnershipForWrite?.bind(this.dependencies.store);
        if (!promote) throw new ImportFailure(createDomainError("unsupported", { message: "Import requires formal BookNotes ownership" }));
        take(await readLibraryImportDirectory(this.vault, ctx));
        take(await promote(ctx, markerHash));
        marker = take(await this.dependencies.ready(ctx));
        if (marker.schemaVersion !== 2) stop("conflict", "Workspace ownership upgrade could not be verified");
        // The descriptor binds the promoted bytes, not the superseded marker.
        markerHash = await sha256Hex(take(await this.vault.read(this.paths.V3_MARKER, ctx)));
      }

      const attemptId = crypto.randomUUID();
      const intent: Intent = {
        kind: "ob-ebook-import",
        schemaVersion: withNote ? 2 : 1,
        attemptId,
        workspaceId: marker.workspaceId,
        markerHash,
        book,
        state: initialState(bookId),
        ...(captured.duplicateDecision ? { duplicateDecision: captured.duplicateDecision } : {}),
      };
      const beforeDispatch = async (): Promise<void> => {
        await this.scope(intent, ctx);
        take(await readLibraryImportDirectory(this.vault, ctx));
      };
      const loaded = await this.artifacts.prepare(intent, ctx, beforeDispatch, root => {
        dispatchedAttemptId = attemptId;
        dispatchedRoot = root;
      });
      const observed = await this.observe(loaded, ctx);
      if (observed.staged || observed.stagedNote) stop("conflict", "An unexpected candidate appeared during import preparation");
      return okResult(ctx.operationId, observed.preview);
    } catch (cause) {
      if (dispatchedAttemptId) return this.partial(ctx, dispatchedAttemptId, bookId, dispatchedRoot!, cause);
      return errorResult(ctx.operationId, detail(cause));
    }
  }

  async query(context: OperationContext): Promise<Result<ImportInventory>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context?.operationId, contextError);
    const ctx = { ...context };
    try {
      take(await this.dependencies.ready(ctx));
      const roots = await this.artifacts.roots(ctx);
      const imports: ImportPreview[] = [];
      const issues: Array<{ path: string; reason: string }> = [];
      const seen = new Set<string>();
      const duplicates = new Set(roots.filter((entry, index) => roots.findIndex(other => other.path === entry.path) !== index)
        .map(entry => entry.path));
      const identityCounts = new Map<string, number>();
      for (const entry of roots) {
        if (!this.artifacts.isRoot(entry.path)) continue;
        const identity = epubImportIdentity(entry.path);
        if (identity) identityCounts.set(identity, (identityCounts.get(identity) ?? 0) + 1);
      }
      const duplicateIdentities = new Set([...identityCounts].filter(([, count]) => count > 1).map(([id]) => id));

      for (const entry of roots) {
        if (!this.artifacts.isRoot(entry.path)) {
          issues.push({ path: ".", reason: "Invalid import discovery entry" });
          continue;
        }
        if (seen.has(entry.path)) continue;
        seen.add(entry.path);
        const identity = epubImportIdentity(entry.path);
        if (identity && duplicateIdentities.has(identity)) {
          issues.push({ path: entry.path, reason: "Import operation identity exists in multiple artifact layouts" });
          continue;
        }
        if (entry.kind !== "folder" || duplicates.has(entry.path)) {
          issues.push({ path: entry.path, reason: "Invalid or ambiguous import root" });
          continue;
        }

        try {
          if (await this.artifacts.emptySkeleton(entry.path, ctx)) continue;
          const attemptId = this.artifacts.attemptId(entry.path);
          const loaded = await this.load(entry.path, attemptId, ctx);
          const { issue } = await this.artifacts.members(loaded, ctx);
          if (issue) issues.push({ path: entry.path, reason: issue });
          const terminal = await this.artifacts.readTerminal(loaded.root, ctx);
          if (terminal && importTerminalMatches(terminal, loaded)) continue;
          const observed = await this.observe(loaded, ctx);
          imports.push(observed.preview);
        } catch (cause) {
          if (ctx.signal.aborted) stop("cancelled", "Import query cancelled");
          issues.push({ path: entry.path, reason: detail(cause).message ?? detail(cause).code });
        }
      }
      return okResult(ctx.operationId, { imports, issues });
    } catch (cause) {
      return errorResult(ctx.operationId, detail(cause));
    }
  }

  private async otherBooks(ctx: OperationContext, own?: string): Promise<BookDocumentV3[]> {
    const summaries = take(await this.dependencies.store.scanBookDocuments(ctx));
    const books: BookDocumentV3[] = [];
    for (const summary of summaries) {
      if (typeof summary.bookId !== "string") throw new ImportFailure(securityRejected("Invalid book owner identity"));
      if (summary.bookId === own) continue;
      const read = take(await this.dependencies.store.readBook(summary.bookId, ctx));
      const book = validateBookDocumentV3(read);
      if (!book.ok || book.value.bookId !== summary.bookId) throw new ImportFailure(securityRejected("Invalid source owner"));
      books.push(book.value);
    }
    return books;
  }

  private async duplicates(loaded: Loaded, ctx: OperationContext, allowLooseSourceMatch: boolean): Promise<void> {
    const { intent } = loaded;
    const { book } = intent;
    const claims = intent.schemaVersion === 2 || allowLooseSourceMatch ? await this.pathClaims(ctx, loaded) : undefined;
    if (claims?.claimed.has(portable(book.source.path)) || claims?.claimed.has(portable(book.note.path))) {
      stop("conflict", "Import paths are reserved by another asset or import");
    }
    const separateCopy = intent.duplicateDecision === "separate-copy";
    if (!separateCopy && allowLooseSourceMatch && claims?.registered.some(source => source.sha256.toLowerCase() === book.source.sha256)) {
      stop("conflict", "Duplicate source requires an explicit separate-copy decision");
    }

    const library = take(await readLibraryImportDirectory(this.vault, ctx));
    for (const { path, relative } of library) {
      // A loose source can be copied from approved bytes, but its path cannot be adopted.
      if (relative === book.source.path || allowLooseSourceMatch && !claims?.protectedSources.has(portable(relative))) continue;
      const digest = await sha256Hex(take(await this.vault.read(path, ctx)));
      if (digest === book.source.sha256 && !separateCopy) stop("conflict", "Duplicate source requires an explicit separate-copy decision");
    }
    if (!claims) {
      for (const existing of await this.otherBooks(ctx, book.bookId)) {
        if (existing.source.path === book.source.path || existing.note.path === book.note.path) {
          stop("conflict", "Import paths are referenced by another book");
        }
      }
    }
  }

  private async finish(loaded: Loaded, scope: EpubImportScope, ctx: OperationContext): Promise<Result<EpubImportOutcome>> {
    const { settlementPending, cleanup } = await scope.settle(async verification => {
      const observed = await this.observe(loaded, verification);
      if (observed.preview.status !== "published" || !observed.source || !observed.state || !observed.book) return undefined;
      return { source: observed.source, state: observed.state, book: observed.book, note: observed.note };
    });
    const book = loaded.intent.book;
    return okResult(ctx.operationId, {
      kind: "imported", bookId: book.bookId, book, cleanup, ...(settlementPending ? { settlementPending: true as const } : {}),
    });
  }

  async resume(request: ResumeImportRequest, context: OperationContext): Promise<Result<EpubImportOutcome>> {
    const contextProblem = operationContextError(context);
    if (contextProblem) return errorResult(context?.operationId, contextProblem);
    const ctx = { ...context };
    let loaded: Loaded | undefined;
    let scope: EpubImportScope | undefined;
    let admissionAccepted = false;
    let mutationDispatched = false;
    const verification = { ...ctx, signal: new AbortController().signal };

    try {
      const attemptId = request?.attemptId;
      const token = request?.token;
      const allowLooseSourceMatch = request?.allowLooseSourceMatch;
      if (!uuid(attemptId) || typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)
        || (allowLooseSourceMatch !== undefined && allowLooseSourceMatch !== true)
        || !ArrayBuffer.isView(request.bytes) || Object.prototype.toString.call(request.bytes) !== "[object Uint8Array]") {
        throw new ImportFailure(securityRejected("Invalid import resume request"));
      }
      const bytes = Uint8Array.from(request.bytes);
      const root = await this.artifacts.uniqueRoot(attemptId, ctx);
      loaded = await this.load(root, attemptId, ctx);
      const { intent } = loaded;
      const { book } = intent;
      if (ctx.bookId !== undefined && ctx.bookId !== book.bookId) stop("conflict", "Import context scope mismatch");

      const terminal = await this.artifacts.readTerminal(loaded.root, ctx);
      if (terminal && importTerminalMatches(terminal, loaded)) {
        if (bytes.length !== book.source.byteSize || await sha256Hex(bytes) !== book.source.sha256) {
          stop("conflict", "Reselected EPUB does not match this import");
        }
        // The terminal acknowledges the original import, not permission to repair today's book.
        return okResult(ctx.operationId, { kind: "imported", bookId: book.bookId, book });
      }

      const checkpoint = loaded;
      const resumed = await this.artifacts.resume(checkpoint, ctx, async () => {
        const observed = await this.observe(checkpoint, ctx);
        if (observed.preview.token !== token) stop("stale", "Import confirmation is stale; inspect again");
        if (observed.preview.status === "blocked") stop("conflict", observed.preview.issue ?? "Import requires review");
        if (bytes.length !== book.source.byteSize || await sha256Hex(bytes) !== book.source.sha256) {
          stop("conflict", "Reselected EPUB does not match this import");
        }
        return observed;
      });
      let observed = resumed.admitted;
      scope = resumed.scope;
      admissionAccepted = true;
      if (observed.preview.status === "published") return await this.finish(loaded, scope, verification);
      if (observed.terminal) stop("conflict", "A settled import cannot be replayed");

      await this.duplicates(loaded, ctx, allowLooseSourceMatch === true);
      await this.unchanged(loaded, ctx);
      const markDispatched = () => { mutationDispatched = true; };
      if (!observed.source) await scope.publishSource(bytes, !!observed.staged, markDispatched);
      observed = await this.observe(loaded, verification);
      if (!observed.source || observed.preview.status === "blocked") {
        stop("conflict", observed.preview.issue ?? "Source activation is unconfirmed");
      }
      if (intent.schemaVersion === 2 && !observed.note) {
        await scope.publishNote(!!observed.stagedNote, markDispatched);
        observed = await this.observe(loaded, verification);
        if (!observed.note || observed.preview.status === "blocked") {
          stop("conflict", observed.preview.issue ?? "Note activation is unconfirmed");
        }
      }

      if (!observed.state) {
        await this.unchanged(loaded, ctx);
        await scope.verify();
        mutationDispatched = true;
        take(await this.dependencies.store.writeState({ bookId: book.bookId, precondition: { kind: "create" }, payload: intent.state }, ctx));
      }
      observed = await this.observe(loaded, verification);
      if (observed.preview.status === "blocked") stop("conflict", observed.preview.issue ?? "Import state requires review");
      if (!observed.book) {
        await this.unchanged(loaded, ctx);
        await scope.verify();
        mutationDispatched = true;
        take(await this.dependencies.store.writeBook({ bookId: book.bookId, precondition: { kind: "create" }, payload: book }, ctx));
      }
      observed = await this.observe(loaded, verification);
      if (observed.preview.status !== "published") stop("conflict", "Import publication is unconfirmed");
      return await this.finish(loaded, scope, verification);
    } catch (cause) {
      if (!loaded || !admissionAccepted) return errorResult(ctx.operationId, detail(cause));
      if (mutationDispatched && scope) {
        try {
          const recovered = await this.observe(loaded, verification);
          if (recovered.preview.status === "published") return await this.finish(loaded, scope, verification);
        } catch {
          // An inconclusive observation must neither discard evidence nor replace the first failure.
        }
      }
      return this.partial(ctx, loaded.intent.attemptId, loaded.intent.book.bookId, loaded.root, cause);
    } finally {
      scope?.close();
    }
  }
}
