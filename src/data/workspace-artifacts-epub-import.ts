import type { VaultAdapter } from "./adapter-contracts";
import { errorResult, isJsonObject, okResult, securityRejected, type OperationContext, type Result } from "./contracts";
import { createEmptyBookNoteV3 } from "./book-notes-v3-semantic";
import { canonical, decoder, decodeImportDescriptor, detail, encoder, ImportFailure, importTerminalMatches,
  same, stop, take, uuid, type Intent, type Loaded } from "./epub-import-journal";
import { describeArtifacts } from "./internal-artifact-tools";
import type { WriteReceipt } from "./reader-data-contracts";
import { sha256Hex } from "./source-bytes";
import { artifactBasename, artifactWorkspaceRoot, isImportStageRoot, portableSourcePathKey, workspacePaths } from "./v3-paths";
import { retireSettledWorkingCopy } from "./working-copy-retirement";

const legacyRootFor = (id: string): string => `ob-ebook-staging-import-${id}`;

const stage = (root: string) => {
  const workspace = `${root}/workspace`;
  const library = `${root}/library`;
  return {
    root,
    workspace,
    library,
    journal: `${workspace}/import.json`,
    terminal: `${workspace}/import-settled.json`,
    sourceReceipt: `${workspace}/import-source.json`,
    noteReceipt: `${workspace}/import-note.json`,
    stagedNote: `${workspace}/import-note.md`,
  };
};

const expectedChildren = (paths: ReturnType<typeof stage>): string[] => [paths.workspace, paths.library];
const noteMembers = (paths: ReturnType<typeof stage>, schemaVersion: number): string[] =>
  schemaVersion === 2 ? [paths.noteReceipt, paths.stagedNote] : [];
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const noJournal = (): never => {
  throw new ImportFailure(securityRejected("Import descriptor is missing or settlement evidence is invalid"));
};

async function optional(vault: VaultAdapter, path: string, ctx: OperationContext): Promise<Uint8Array | undefined> {
  if (!take(await vault.exists(path, ctx))) return undefined;
  // Only absence, not an unreadable existing file, permits a fallback.
  return Uint8Array.from(take(await vault.read(path, ctx)));
}

function embeddedJournal(terminal: Uint8Array): Uint8Array | undefined {
  const value: unknown = JSON.parse(decoder.decode(terminal));
  if (!isJsonObject(value) || value.schemaVersion !== 2 || typeof value.descriptorRaw !== "string") return undefined;
  return encoder.encode(value.descriptorRaw);
}

export function epubImportIdentity(root: string): string | undefined {
  if (!isImportStageRoot(root)) return undefined;
  const basename = artifactBasename(root);
  return basename.slice(legacyRootFor("").length).toLowerCase();
}

export function epubImportReceiptMatches(bytes: Uint8Array, loaded: Loaded, role: "source" | "note"): boolean {
  try {
    return same(JSON.parse(decoder.decode(bytes)), activationEvidence(loaded, role));
  } catch {
    return false;
  }
}

function activationEvidence(loaded: Loaded, role: "source" | "note") {
  return {
    kind: `ob-ebook-import-${role}`,
    schemaVersion: 1,
    attemptId: loaded.intent.attemptId,
    bookId: loaded.intent.book.bookId,
    descriptorHash: loaded.digest,
  };
}

export interface EpubImportPublication {
  source: Uint8Array;
  state: Uint8Array;
  book: Uint8Array;
  note?: Uint8Array;
}

interface ImportSettlement {
  settlementPending: boolean;
  cleanup: { status: string; reason?: string };
}

type CandidateRole = "source" | "note";
type CandidateWitness = { publish(context: OperationContext): Promise<Result<WriteReceipt>> };

export interface EpubImportScope {
  verify(): Promise<void>;
  publishSource(bytes: Uint8Array, candidateObserved: boolean, onDispatch: () => void): Promise<void>;
  publishNote(candidateObserved: boolean, onDispatch: () => void): Promise<void>;
  settle(verifyPublication: (context: OperationContext) => Promise<EpubImportPublication | undefined>): Promise<ImportSettlement>;
  close(): void;
}

/** Keeps discovery separate from the per-store publication lease. */
export class EpubImportArtifacts {
  private readonly paths: ReturnType<typeof workspacePaths>;
  private readonly active = new Set<string>();

  constructor(private readonly vault: VaultAdapter) {
    this.paths = workspacePaths(vault);
  }

  isRoot(root: string): boolean {
    if (!isImportStageRoot(root)) return false;
    return artifactBasename(root) === root || artifactWorkspaceRoot(root) === this.paths.V3_ROOT;
  }

  private requireRoot(root: string): ReturnType<typeof stage> {
    if (this.isRoot(root)) return stage(root);
    throw new ImportFailure(securityRejected("Invalid import attempt root"));
  }

  async roots(ctx: OperationContext) {
    if (this.vault.listImportStageRoots) return take(await this.vault.listImportStageRoots(ctx));
    return stop("unsupported", "Import discovery is unavailable");
  }

  async uniqueRoot(id: string, ctx: OperationContext): Promise<string> {
    if (!uuid(id)) throw new ImportFailure(securityRejected("Invalid import attempt identity"));
    const matches = (await this.roots(ctx)).filter((entry) =>
      this.isRoot(entry.path) && epubImportIdentity(entry.path) === id.toLowerCase());
    if (matches.length > 1) stop("conflict", "Import operation identity exists in multiple artifact layouts");
    if (matches.length === 0) return noJournal();
    const match = matches[0];
    if (match.kind !== "folder") throw new ImportFailure(securityRejected("Import root is not a folder"));
    return match.path;
  }

  attemptId(root: string): string {
    this.requireRoot(root);
    const basename = artifactBasename(root);
    return basename.slice(legacyRootFor("").length);
  }

  checkpointPath(root: string): string {
    return this.requireRoot(root).journal;
  }

  readTerminal(root: string, ctx: OperationContext): Promise<Uint8Array | undefined> {
    return optional(this.vault, this.requireRoot(root).terminal, ctx);
  }

  async readJournal(root: string, id: string, ctx: OperationContext, allowTerminal = false): Promise<Loaded | undefined> {
    const paths = this.requireRoot(root);
    if (!uuid(id) || epubImportIdentity(root) !== id.toLowerCase()) {
      throw new ImportFailure(securityRejected("Invalid import attempt root"));
    }
    const journal = await optional(this.vault, paths.journal, ctx);
    if (journal !== undefined) return decodeImportDescriptor(root, id, journal);
    if (!allowTerminal) return undefined;

    // A terminal record can still hold the descriptor while the journal is being retired.
    const terminal = await this.readTerminal(root, ctx);
    if (!terminal) return noJournal();
    let embedded: Uint8Array | undefined;
    try {
      embedded = embeddedJournal(terminal);
    } catch {
      // Invalid terminal bytes are not settlement evidence.
    }
    if (embedded !== undefined) {
      const loaded = await decodeImportDescriptor(root, id, embedded);
      if (importTerminalMatches(terminal, loaded)) return loaded;
    }
    return noJournal();
  }

  async prepare(intent: Intent, ctx: OperationContext, beforeDispatch: () => Promise<void>, onDispatch: (root: string) => void) {
    const id = intent.attemptId;
    const described = describeArtifacts({ kind: "epub-import", id, ...(intent.schemaVersion === 2 ? { withNote: true } : {}) }, this.paths.V3_ROOT);
    if ("code" in described) throw new ImportFailure(described);
    const { root, directories } = described[0];
    const journal = this.requireRoot(root).journal;
    const raw = encoder.encode(JSON.stringify(intent));
    const loaded = await decodeImportDescriptor(root, id, raw);
    this.slots(loaded);
    if (ctx.bookId !== undefined && ctx.bookId !== loaded.intent.book.bookId) stop("conflict", "Import context scope mismatch");

    const occupied = (await this.roots(ctx)).some(entry =>
      this.isRoot(entry.path) && epubImportIdentity(entry.path) === id.toLowerCase());
    if (occupied) stop("conflict", "Import operation identity already exists in an artifact layout");
    await beforeDispatch();
    if (take(await this.vault.exists(root, ctx)) || take(await this.vault.exists(legacyRootFor(id), ctx))) {
      stop("conflict", "Import operation identity is occupied in an artifact layout");
    }
    if (ctx.signal.aborted) stop("cancelled", "Import cancelled before preparation");

    // A late mkdir or create failure cannot retract this dispatch notification.
    onDispatch(root);
    for (const directory of directories) {
      take(await this.vault.mkdir(directory, ctx));
    }
    take(await this.vault.create(journal, raw, ctx));
    const readback = await this.readJournal(root, id, ctx);
    if (!readback || !sameBytes(readback.bytes, raw)) return stop("conflict", "Import checkpoint readback mismatch");
    return readback;
  }

  async checkJournal(loaded: Loaded, ctx: OperationContext): Promise<void> {
    const checkpoint = this.checkpointPath(loaded.root);
    const observed = take(await this.vault.read(checkpoint, ctx));
    if (!sameBytes(observed, loaded.bytes)) stop("stale", "Import checkpoint changed");
  }

  private slots(loaded: Loaded) {
    const { book } = loaded.intent;
    const base = this.requireRoot(loaded.root);
    const source = `${this.paths.V3_ROOT}/${book.source.path}`;
    const note = `${this.paths.V3_ROOT}/${book.note.path}`;
    const stagedSource = `${base.root}/${book.source.path}`;
    const state = this.paths.v3BookPath(book.bookId, "states");
    const publishedBook = this.paths.v3BookPath(book.bookId, "books");
    if (!/^library\/[^/]+\.epub$/.test(book.source.path) || !/^notes\/[^/]+\.md$/.test(book.note.path)
      || [source, note, stagedSource].some(path => this.paths.validateV3PhysicalPath(path))
      || typeof state !== "string" || typeof publishedBook !== "string") {
      throw new ImportFailure(securityRejected("Invalid import artifact roles"));
    }
    return { ...base, marker: this.paths.V3_MARKER, source, stagedSource, state, book: publishedBook, note };
  }

  async readPublicationSlots(loaded: Loaded, ctx: OperationContext) {
    const slots = this.slots(loaded);
    // The caller fingerprints these paths and corresponding values in this order.
    const paths = [slots.journal, slots.marker, slots.source, slots.stagedSource, slots.state,
      slots.book, slots.note, slots.terminal, slots.sourceReceipt];
    if (loaded.intent.schemaVersion === 2) paths.push(slots.stagedNote, slots.noteReceipt);
    const values: Array<Uint8Array | undefined> = [];
    for (const path of paths) values.push(await optional(this.vault, path, ctx));
    return { paths, values };
  }

  async members(loaded: Loaded, ctx: OperationContext): Promise<{ entries: unknown[]; issue?: string }> {
    const slots = this.slots(loaded);
    const entries: Array<[string, string]> = [];
    let invalid = false;
    for (const directory of [slots.root, slots.workspace, slots.library]) {
      if (directory === slots.library && !take(await this.vault.exists(directory, ctx))) continue;
      const rows = take(await this.vault.list(directory, ctx));
      const seen = new Set<string>();
      for (const row of rows) {
        entries.push([row.path, row.kind]);
        let allowed: boolean;
        if (directory === slots.root) {
          allowed = row.kind === "folder" && expectedChildren(slots).includes(row.path);
        } else {
          allowed = row.kind === "file" && (directory === slots.workspace
            ? [slots.journal, slots.terminal, slots.sourceReceipt, ...noteMembers(slots, loaded.intent.schemaVersion)].includes(row.path)
            : row.path === slots.stagedSource);
        }
        if (!allowed || seen.has(row.path)) invalid = true;
        seen.add(row.path);
      }
    }
    entries.sort((a, b) => canonical(a).localeCompare(canonical(b)));
    return invalid ? { entries, issue: "Unknown or ambiguous import stage member; retained for review" } : { entries };
  }

  async emptySkeleton(root: string, ctx: OperationContext): Promise<boolean> {
    const paths = this.requireRoot(root);
    const rows = take(await this.vault.list(root, ctx));
    if (new Set(rows.map(row => row.path)).size !== rows.length) return false;
    for (const row of rows) {
      if (row.kind !== "folder" || !expectedChildren(paths).includes(row.path)) return false;
      const members = take(await this.vault.list(row.path, ctx));
      if (members.length !== 0) return false;
    }
    return true; // Observation alone grants no cleanup authority.
  }

  async resume<T>(confirmed: Loaded, context: OperationContext, admit: () => Promise<T>): Promise<{ scope: EpubImportScope; admitted: T }> {
    const original = Object.freeze({ ...context });
    const root = confirmed.root;
    const attemptId = confirmed.intent.attemptId;
    const checkpointBytes = Uint8Array.from(confirmed.bytes);
    const attemptKey = attemptId.toLowerCase();
    if (this.active.has(attemptKey)) stop("conflict", "Import operation is already in flight");
    this.active.add(attemptKey);

    let open = true;
    let settling = false;
    let transferring = false;
    const close = (): void => {
      if (!open) return;
      open = false;
      this.active.delete(attemptKey);
    };

    try {
      if (await this.uniqueRoot(attemptId, original) !== root) stop("stale", "Import checkpoint root changed");
      const readback = await this.readJournal(root, attemptId, original);
      if (!readback || !sameBytes(readback.bytes, checkpointBytes)) return stop("stale", "Import checkpoint changed");
      const loaded = readback;
      const slots = this.slots(loaded);
      const { intent } = loaded;
      if (original.bookId !== undefined && original.bookId !== intent.book.bookId) {
        stop("conflict", "Import context scope mismatch");
      }

      const current = async (ctx: OperationContext): Promise<Uint8Array> => {
        if (!open || ctx.signal.aborted) stop("cancelled", "Import artifact scope is closed or cancelled");
        const observedRoot = await this.uniqueRoot(attemptId, ctx);
        if (observedRoot !== root) stop("stale", "Import checkpoint root changed");
        await this.checkJournal(loaded, ctx);
        const marker = Uint8Array.from(take(await this.vault.read(slots.marker, ctx)));
        if (await sha256Hex(marker) !== intent.markerHash) stop("conflict", "Import workspace marker changed");
        return marker;
      };

      await current(original);
      // Capture the host objects before admission observes bytes, never from a later name lookup.
      const captureCandidate = this.vault.captureEpubImportCandidate?.bind(this.vault);
      let sourceWitness: CandidateWitness | undefined;
      let noteWitness: CandidateWitness | undefined;
      if (captureCandidate) {
        if (take(await this.vault.exists(slots.stagedSource, original))) {
          sourceWitness = take(await captureCandidate(slots.stagedSource, slots.source, original));
        }
        if (intent.schemaVersion === 2 && take(await this.vault.exists(slots.stagedNote, original))) {
          noteWitness = take(await captureCandidate(slots.stagedNote, slots.note, original));
        }
      }

      const admitted = await admit();
      await current(original);
      const assertPending = async (ctx: OperationContext): Promise<void> => {
        if (take(await this.vault.exists(slots.terminal, ctx))) stop("conflict", "A settled import cannot be replayed");
        const { issue } = await this.members(loaded, ctx);
        if (issue) stop("conflict", issue);
      };
      const started = new Set<CandidateRole>();

      const publishStep = async (role: CandidateRole, expected: Uint8Array, candidateObserved: boolean, onDispatch: () => void): Promise<void> => {
        const witness = role === "source" ? sourceWitness : noteWitness;
        if (captureCandidate && candidateObserved !== Boolean(witness)) {
          stop("conflict", `Import ${role} candidate changed since confirmation began`);
        }
        const source = role === "source";
        const candidate = source ? slots.stagedSource : slots.stagedNote;
        const receiptPath = source ? slots.sourceReceipt : slots.noteReceipt;
        const destination = source ? slots.source : slots.note;
        const matches = async (raw: Uint8Array): Promise<boolean> => {
          if (!source) return sameBytes(raw, expected);
          return raw.length === intent.book.source.byteSize && await sha256Hex(raw) === intent.book.source.sha256;
        };
        const verifyCandidate = async (): Promise<void> => {
          const raw = take(await this.vault.read(candidate, original));
          if (!await matches(raw)) stop("conflict", `Import staged ${role} changed`);
        };
        const verifyReceipt = async (): Promise<void> => {
          const raw = take(await this.vault.read(receiptPath, original));
          if (!epubImportReceiptMatches(raw, loaded, role)) {
            stop("conflict", source ? "Source activation evidence changed" : "Note activation evidence changed");
          }
        };

        await current(original);
        await assertPending(original);
        if (!await matches(expected)) stop("conflict", `Import ${role} candidate does not match its checkpoint`);
        if (source && !take(await this.vault.exists(slots.library, original))) {
          take(await this.vault.mkdir(slots.library, original));
        }
        if (!candidateObserved) take(await this.vault.create(candidate, expected, original));
        await verifyCandidate();
        await current(original);

        const priorReceipt = await optional(this.vault, receiptPath, original);
        if (!priorReceipt) {
          const receiptBytes = encoder.encode(JSON.stringify(activationEvidence(loaded, role)));
          take(await this.vault.create(receiptPath, receiptBytes, original));
        }
        await verifyReceipt();

        const parent = `${this.paths.V3_ROOT}/${source ? "library" : "notes"}`;
        if (intent.schemaVersion === 2) {
          const entries = take(await this.vault.list(parent, original));
          if (entries.some(entry => !entry.path.startsWith(`${parent}/`) || !entry.path.slice(parent.length + 1)
            || entry.path.slice(parent.length + 1).includes("/"))) {
            throw new ImportFailure(securityRejected("Invalid import destination listing"));
          }
          if (entries.some(entry => portableSourcePathKey(entry.path) === portableSourcePathKey(destination))) {
            stop("conflict", "Import destination appeared");
          }
        }
        if (take(await this.vault.exists(destination, original))) stop("conflict", "Import destination appeared");

        await current(original);
        await assertPending(original);
        await verifyReceipt();
        await verifyCandidate();
        if (!open || original.signal.aborted) stop("cancelled", `Import cancelled before ${role} activation`);

        onDispatch();
        if (witness) take(await witness.publish(original));
        else if (!candidateObserved) take(await this.vault.rename(candidate, destination, original, true));
        else take(await this.vault.rename(candidate, destination, original)); // Hosts without the selection port.
      };

      const publish = async (role: CandidateRole, expected: Uint8Array, candidateObserved: boolean, onDispatch: () => void): Promise<void> => {
        if (!open || settling || transferring || started.has(role) || (role === "note" && intent.schemaVersion !== 2)) {
          return stop("conflict", "Invalid import transfer step");
        }
        started.add(role);
        transferring = true;
        try {
          await publishStep(role, expected, candidateObserved, onDispatch);
        } finally {
          transferring = false;
        }
      };

      const settle = async (verifyPublication: (ctx: OperationContext) => Promise<EpubImportPublication | undefined>): Promise<ImportSettlement> => {
        if (!open || settling || transferring) return stop("conflict", "Import settlement scope is unavailable");
        settling = true;
        const retained = (reason: string, settlementPending = false) => ({ settlementPending, cleanup: { status: "retained", reason } });
        // Publication may already have finished at Stop, but cleanup still requires the original signal.
        const verification = { ...original, signal: new AbortController().signal };
        const expectedTerminalRecord = {
          kind: "ob-ebook-import-settled",
          schemaVersion: 2,
          attemptId,
          bookId: intent.book.bookId,
          descriptorHash: loaded.digest,
          descriptorRaw: decoder.decode(loaded.bytes),
        };
        const expectedTerminal = encoder.encode(JSON.stringify(expectedTerminalRecord));
        let publication: EpubImportPublication | undefined;
        let terminalBytes: Uint8Array;
        let newlySettled = false;

        try {
          publication = await verifyPublication(verification);
          if (!publication || (intent.schemaVersion === 2 && !publication.note)) return retained("settlement-pending", true);
          await current(verification);
          if (!await this.readTerminal(root, verification)) {
            take(await this.vault.create(slots.terminal, expectedTerminal, verification));
            newlySettled = true;
          }
          terminalBytes = Uint8Array.from(take(await this.vault.read(slots.terminal, verification)));
          if (!importTerminalMatches(terminalBytes, loaded)) return retained("settlement-pending", true);
        } catch {
          return retained("settlement-pending", true);
        }

        if (!newlySettled || !sameBytes(terminalBytes, expectedTerminal) || artifactBasename(root) === root) {
          return retained("historical-settlement");
        }
        if (original.signal.aborted) return retained("cancelled");
        if (!this.vault.removeSettledWorkingCopy) return retained("safe-cleanup-unavailable");

        try {
          const sourceReceipt = Uint8Array.from(take(await this.vault.read(slots.sourceReceipt, verification)));
          let noteReceipt: Uint8Array | undefined;
          if (intent.schemaVersion === 2) {
            noteReceipt = Uint8Array.from(take(await this.vault.read(slots.noteReceipt, verification)));
          }
          if (!epubImportReceiptMatches(sourceReceipt, loaded, "source")
            || noteReceipt && !epubImportReceiptMatches(noteReceipt, loaded, "note")) return retained("settlement-pending");

          const marker = await current(original);
          const directories = [root, slots.workspace];
          if (take(await this.vault.exists(slots.library, original))) directories.push(slots.library);
          const files: Array<{ path: string; expectedRaw: Uint8Array }> = [];
          if (noteReceipt) files.push({ path: slots.noteReceipt, expectedRaw: noteReceipt });
          files.push({ path: slots.sourceReceipt, expectedRaw: sourceReceipt });
          files.push({ path: slots.journal, expectedRaw: loaded.bytes });
          // The self-contained descriptor must survive every preceding removal.
          files.push({ path: slots.terminal, expectedRaw: terminalBytes });
          const guards = [
            { path: slots.marker, expectedRaw: marker },
            { path: slots.source, expectedRaw: publication.source },
            { path: slots.state, expectedRaw: publication.state },
            { path: slots.book, expectedRaw: publication.book },
          ];
          if (publication.note) guards.push({ path: slots.note, expectedRaw: publication.note });
          const retired = await retireSettledWorkingCopy(this.vault, { kind: "epub-import", root, directories, files, guards }, original);
          return { settlementPending: false, cleanup: retired.cleanup as ImportSettlement["cleanup"] };
        } catch {
          return retained(original.signal.aborted ? "cancelled" : "cleanup-failed");
        }
      };

      return {
        admitted,
        scope: Object.freeze({
          verify: async (): Promise<void> => {
            await current(original);
            await assertPending(original);
          },
          publishSource: (bytes: Uint8Array, candidateObserved: boolean, onDispatch: () => void) =>
            publish("source", Uint8Array.from(bytes), candidateObserved, onDispatch),
          publishNote: (candidateObserved: boolean, onDispatch: () => void) => {
            const bytes = createEmptyBookNoteV3(intent.book.bookId, intent.book.metadata.title);
            return publish("note", bytes, candidateObserved, onDispatch);
          },
          settle,
          close,
        }),
      };
    } catch (error) {
      close();
      throw error;
    }
  }
}

/** Checks remaining responsibility without reopening or adopting the published source. */
export async function inspectImportCheckpointResponsibility(
  vault: VaultAdapter,
  root: string,
  context: OperationContext,
): Promise<Result<{ pending: boolean }>> {
  try {
    const artifacts = new EpubImportArtifacts(vault);
    const id = epubImportIdentity(root);
    if (!id || !artifacts.isRoot(root)) {
      throw new ImportFailure(securityRejected("Invalid import responsibility root"));
    }

    const paths = stage(root);
    let raw = await optional(vault, paths.journal, context);
    const terminal = await artifacts.readTerminal(root, context);
    if (!raw && terminal) raw = embeddedJournal(terminal);
    if (!raw && !terminal) return okResult(context.operationId, { pending: !await artifacts.emptySkeleton(root, context) });
    if (!raw) return okResult(context.operationId, { pending: true });

    const loaded = await decodeImportDescriptor(root, id, raw);
    for (const directory of [paths.root, paths.workspace, paths.library]) {
      if (!take(await vault.exists(directory, context))) continue;
      const rows = take(await vault.list(directory, context));
      if (new Set(rows.map(row => row.path)).size !== rows.length) return okResult(context.operationId, { pending: true });
      const unexpected = rows.some(row => {
        if (directory === paths.root) return row.kind !== "folder" || !expectedChildren(paths).includes(row.path);
        if (directory !== paths.workspace) return true;
        if (row.kind !== "file") return true;
        return ![paths.journal, paths.terminal, paths.sourceReceipt, ...noteMembers(paths, loaded.intent.schemaVersion)].includes(row.path)
          || (row.path === paths.stagedNote && !!terminal);
      });
      if (unexpected) return okResult(context.operationId, { pending: true });
    }

    return okResult(context.operationId, { pending: !terminal || !importTerminalMatches(terminal, loaded) });
  } catch (cause) {
    return errorResult(context.operationId, detail(cause));
  }
}
