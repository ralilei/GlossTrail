import type { EventRef, TAbstractFile, TFile, TFolder, Vault } from "obsidian";
import { decodeBookNoteOwnershipClaim, isBookNoteOwnershipLeaf } from "./book-note-ownership";
import { createWorkspacePaths, portableSourcePathKey } from "./v3-paths";
import { createDomainError, errorResult, invalidInput, isResult, isSafeRelativePath, okResult, operationContextError, securityRejected, unsupported, type DomainError, type OperationContext, type Result } from "./contracts";
import { decodeBookRecordImportEvidence, recordImportTerminal, recordImportUuid } from "./book-record-import-evidence";
import { recordImportPaths } from "./workspace-artifacts-record-import";
import { authorityBytesEqual } from "./book-note-authority";
import { matchesBookSource, sha256Hex } from "./source-bytes";
import type { CreatedRecordWitness, AssetImportPublicationWitness, AssetImportWitnessRequest, AssetImportArtifactRemoval, AssetImportRetirementLease, BookRecordImportArtifactWitness, CompletedWorkspaceRecoveryRetirement, WorkspaceRecoveryRetirementLease, BootstrapPublicationWitness, BootstrapWitnessRequest, ExistingMarkdownActivationReceipt, LibraryRemovalActivation, RestoreArtifactRemoval, SettledWorkingCopyRemoval, WorkingCopyEvidence, VaultAdapter, VaultChange, VaultEntry } from "./adapter-contracts";
import { captureBootstrapObjectWitness } from "./bootstrap-witness";
import { captureAssetImportObjectWitness } from "./asset-import-witness";
import { bootstrapHash, decodeBootstrapCompletion, decodeBootstrapIntent } from "./bootstrap-publication";
import { assertLegacyStatsReady } from "./reading-stats-vault-files";
import { READING_STATS_ARTIFACT_PATH, READING_STATS_ARTIFACT_MAX_BYTES, isReadingStatsArtifactDirectory } from "./reading-stats-artifact";
import { validateBookDocumentV3, validateWorkspaceMarkerV3 } from "./v3-models";
import { prepareRemovedBookRecordDisposal } from "./removed-book-record-native-deletion";
import type { WriteReceipt } from "./reader-data-contracts";
import { isBackupRoot, isPreservationRoot, isImportStageRoot, isAssetImportRoot, isJsonStagingRoot, isRestoreStageRoot, isRestoreActivationRoot, V3_ROOT, artifactRootForPath, artifactBasename } from "./v3-paths";

import { captureWorkingCopyRequest, freezeWorkingCopyEvidence, inspectWorkingCopy, isBootstrapRecordRetirement, isEmptyWorkingCopyDirectory, matchesWorkingCopyEvidence } from "./working-copy-retirement";
import { DesktopEmptyDirectoryRemoval, isDesktopEmptyDirectoryError, observeRemovedDirectoryIndexes, type DesktopEmptyDirectoryHost } from "./desktop-empty-directory";
import { captureDesktopBookRecordRestoration, captureDesktopBookSourceRestoration, type DesktopBookSourceRestoreHost } from "./desktop-book-source-restore";
import { decodeRestoreCleanupTerminal, matchesRestoreCleanupSuffix, restoreCleanupPath } from "./restore-cleanup";
import { ASSET_IMPORT_CLEANUP_FILE, decodeAssetImportCleanupTerminal, isInternalAssetImportRoot, matchesAssetImportCleanupSuffix } from "./asset-import-cleanup";

function pathRoot(path: string): string {
  return artifactRootForPath(path) ?? path.split("/", 1)[0];
}

function statsSuffix(path: string): string | undefined {
  const marker = `/${READING_STATS_ARTIFACT_PATH}`;
  const index = path.lastIndexOf(marker);
  if (index < 0) return undefined;
  const suffixStart = index + marker.length;
  if (suffixStart === path.length) return "";
  return path[suffixStart] === "/" ? path.slice(suffixStart + 1) : undefined;
}

const sdkSpaceAliases = ["\u00a0", "\u202f"];

function sameFileStat(left: TFile["stat"], right: TFile["stat"]): boolean {
  return left.size === right.size && left.ctime === right.ctime && left.mtime === right.mtime;
}

function isFolder(file: TAbstractFile | null): file is TFolder {
  return file !== null && "children" in file && Array.isArray(file.children);
}

function isFile(file: TAbstractFile | null): file is TFile {
  if (file === null || !("stat" in file) || !("extension" in file)) return false;
  return !isFolder(file);
}

class VaultLookupError extends Error {
  constructor(readonly domainError: DomainError) {
    super(domainError.message);
  }
}

// A batch reads several files in sequence. Bytes read earlier are still required
// at the last synchronous check before each SDK call. A stable TFile alone does
// not rule out in-place edits. This observer lasts only for the retirement.
function observeRetirement(vault: Vault, root: string, paths: readonly string[]) {
  const adapter = vault.adapter;
  const refs: EventRef[] = [];
  const pins = new Map<string, { node: TAbstractFile | null; stat?: TFile["stat"] }>();
  const spent = new Set<string>();
  let changed = false, closed = false;
  let creating: string | undefined;
  let created: TAbstractFile | undefined;
  const pin = (path: string) => {
    const node = vault.getAbstractFileByPath(path);
    pins.set(path, { node, stat: isFile(node) ? { ...node.stat } : undefined });
  };
  for (const path of [root, ...paths]) {
    let name = "";
    for (const segment of path.split("/")) {
      name = name ? name + "/" + segment : segment;
      if (!pins.has(name)) pin(name);
    }
  }
  const affected = (path: string) => pins.has(path) || path.startsWith(root + "/");
  const close = () => {
    closed = true;
    const errors: unknown[] = [];
    for (const ref of refs.splice(0)) {
      try { vault.offref(ref); } catch (cause) { errors.push(cause); }
    }
    if (errors.length) throw new VaultLookupError(createDomainError("partial", {
      message: "Could not release retirement observers", cause: errors,
    }));
  };
  try {
    refs.push(vault.on("modify", node => { if (affected(node.path)) changed = true; }));
    refs.push(vault.on("rename", (node, from) => {
      if (affected(node.path) || (from && affected(from))) changed = true;
    }));
    refs.push(vault.on("delete", node => {
      if (spent.has(node.path) && pins.get(node.path)?.node === node) return;
      if (affected(node.path)) changed = true;
    }));
    refs.push(vault.on("create", node => {
      if (node.path === creating && (!created || node === created)) { created = node; return; }
      if (affected(node.path)) changed = true;
    }));
  } catch (cause) {
    close();
    throw cause;
  }
  const current = () => {
    if (changed || closed || vault.adapter !== adapter) return false;
    for (const [name, { node, stat }] of pins) {
      const live = vault.getAbstractFileByPath(name);
      // A just-removed directory can remain indexed until the host catches up.
      if (spent.has(name) && live === null) continue;
      if (live !== node || (live && live.path !== name)) return false;
      if (stat && (!isFile(live) || !sameFileStat(live.stat, stat))) return false;
    }
    return !changed;
  };
  const conflict = (): never => {
    throw new VaultLookupError(createDomainError("conflict", { message: "Retirement evidence changed before dispatch" }));
  };
  return {
    current, close,
    beforeCreate(path: string) {
      if (creating || pins.get(path)?.node !== null || !current()) conflict();
      creating = path;
    },
    confirmCreated(file: TFile) {
      if (creating !== file.path || (created && created !== file)) conflict();
      created = file;
      pin(file.path);
      if (pins.get(file.path)?.node !== file || !current()) conflict();
    },
    beforeRemoval(path: string, node: TAbstractFile) {
      if (spent.has(path) || pins.get(path)?.node !== node || !current()) conflict();
      spent.add(path);
    },
  };
}

type EpubCreateWitness = { file: TFile; parent: TFolder; context: OperationContext };

interface WorkingFileOwnership {
  root: TFolder;
  file: TFile;
  operationId: string;
  evidence: WorkingCopyEvidence;
  dispatched: boolean;
}

/** Host I/O stays here; byte operations never use Obsidian's text cache. */
export class ObsidianVaultAdapter implements VaultAdapter {
  activateExistingMarkdownIfUnchanged?: VaultAdapter["activateExistingMarkdownIfUnchanged"];
  activateExistingHighlightBookIfUnchanged?: VaultAdapter["activateExistingHighlightBookIfUnchanged"];
  captureLibraryRemovalActivation?: VaultAdapter["captureLibraryRemovalActivation"];
  readonly restoreBookSourceIfAbsent?: VaultAdapter["restoreBookSourceIfAbsent"];
  readonly restoreBookRecordIfAbsent?: VaultAdapter["restoreBookRecordIfAbsent"];
  readonly captureBookRecordImportArtifacts?: VaultAdapter["captureBookRecordImportArtifacts"];
  readonly prepareRemovedBookRecordDisposal?: VaultAdapter["prepareRemovedBookRecordDisposal"];
  activateExistingReadingStateIfUnchanged?: VaultAdapter["activateExistingReadingStateIfUnchanged"];
  activateBookNoteOwnershipIfUnchanged?: VaultAdapter["activateBookNoteOwnershipIfUnchanged"];
  activateWorkspaceMarkerIfUnchanged?: VaultAdapter["activateWorkspaceMarkerIfUnchanged"];
  private readonly workingDirectories = new WeakSet<TFolder>();
  // Full names permanently remember the first grant in this instance; they grant no authority.
  private readonly grantedWorkingRootNames = new Set<string>();
  private readonly workingRootScopes = new WeakMap<TFolder, { operationId: string; bookId?: string }>();
  private readonly workingFiles = new WeakMap<TFile, WorkingFileOwnership>();
  private readonly workingFileLeases = new WeakMap<TFolder, Map<string, WorkingFileOwnership>>();
  // A resumed create grants publication of that file only, not cleanup of its parent.
  private readonly resumedEpubCreates = new WeakMap<TFolder, Map<string, EpubCreateWitness>>();
  private readonly recordCreations = new WeakMap<WriteReceipt, CreatedRecordWitness>();
  private readonly createEvents = new WeakMap<VaultChange, TAbstractFile>();
  private readonly removalDispatched = new WeakSet<TFile>();
  private readonly removingRoots = new Set<string>();
  private readonly desktopEmptyDirectories?: DesktopEmptyDirectoryRemoval;
  private readonly paths: ReturnType<typeof createWorkspacePaths>;

  constructor(
    private readonly vault: Vault,
    desktopHost?: DesktopEmptyDirectoryHost,
    readonly workspaceRoot = V3_ROOT,
    desktopSourceRestoreHost?: DesktopBookSourceRestoreHost,
    promptForDeletion?: (file: TFile) => Promise<boolean>,
  ) {
    this.paths = createWorkspacePaths(workspaceRoot);
    if (desktopHost?.desktopApp === true) {
      this.desktopEmptyDirectories = new DesktopEmptyDirectoryRemoval(vault.adapter, desktopHost);
    }

    if (typeof promptForDeletion === "function") {
      this.prepareRemovedBookRecordDisposal = (book, marker, context) => {
        const desktop = this.desktopEmptyDirectories;
        return prepareRemovedBookRecordDisposal(
          vault,
          this.paths,
          book,
          marker,
          context,
          promptForDeletion,
          desktop?.canInspectBookSourceFiles()
            ? path => desktop.inspectBookSourcePath(path)
            : undefined,
        );
      };
    }

    this.restoreBookSourceIfAbsent = captureDesktopBookSourceRestoration(
      vault, desktopSourceRestoreHost, this.paths,
    );
    this.restoreBookRecordIfAbsent = captureDesktopBookRecordRestoration(
      vault, desktopSourceRestoreHost, this.paths,
    );

    if (typeof vault.on === "function" && typeof vault.offref === "function") {
      this.captureBookRecordImportArtifacts = (proof, ctx) =>
        this.captureRecordImportArtifacts(proof, ctx);
    }

    if (typeof vault.process === "function") {
      this.activateExistingMarkdownIfUnchanged = (path, expected, proposed, context, isCurrent) =>
        this.activateExistingText(path, expected, proposed, context, "markdown", isCurrent);
      this.activateExistingHighlightBookIfUnchanged = (path, expected, proposed, context, isCurrent) =>
        this.activateExistingText(path, expected, proposed, context, "highlight-book", isCurrent);
      this.activateExistingReadingStateIfUnchanged = (path, expected, proposed, context, isCurrent) =>
        this.activateExistingText(path, expected, proposed, context, "state", isCurrent);
      this.activateBookNoteOwnershipIfUnchanged = (path, expected, proposed, context, isCurrent) =>
        this.activateExistingText(path, expected, proposed, context, "ownership", isCurrent);
      this.activateWorkspaceMarkerIfUnchanged = (path, expected, proposed, context, isCurrent) =>
        this.activateExistingText(path, expected, proposed, context, "marker", isCurrent);

      if (typeof vault.on === "function" && typeof vault.offref === "function") {
        this.captureLibraryRemovalActivation = (ctx, returning) =>
          this.captureLibraryRemoval(ctx, returning);
      }
    }
  }

  private workingRoot(path: string): TFolder | undefined {
    const rootPath = artifactRootForPath(path);
    if (!rootPath || !(isJsonStagingRoot(rootPath) || isImportStageRoot(rootPath) ||
      isRestoreActivationRoot(rootPath) || isInternalAssetImportRoot(rootPath))) {
      return undefined;
    }
    const root = this.vault.getAbstractFileByPath(rootPath);
    return isFolder(root) && this.workingDirectories.has(root) ? root : undefined;
  }

  private rememberWorkingFile(
    file: TFile,
    root: TFolder,
    operationId: string,
    evidence: WorkingCopyEvidence,
  ): void {
    let leases = this.workingFileLeases.get(root);
    if (leases === undefined) {
      leases = new Map<string, WorkingFileOwnership>();
      this.workingFileLeases.set(root, leases);
    }

    let lease = leases.get(evidence.path);
    if (lease === undefined) {
      lease = { root, file, operationId, evidence, dispatched: false };
      leases.set(evidence.path, lease);
    }
    if (lease.file === file && lease.operationId === operationId && !lease.dispatched) {
      this.workingFiles.set(file, lease);
    }
  }

  private async captureLibraryRemoval(
    context: OperationContext,
    returning?: import('./adapter-contracts').LibraryReturnWitness,
  ): Promise<Result<LibraryRemovalActivation>> {
    const invalidContext = operationContextError(context);
    if (invalidContext) return errorResult(context?.operationId, invalidContext);

    const operation = { ...context };
    const { operationId, signal, bookId } = operation;
    const path = bookId && this.paths.v3BookPath(bookId, 'books');
    const markerPath = this.paths.V3_MARKER;
    if (typeof path !== 'string') {
      return errorResult(operationId, securityRejected('Library activation requires canonical Book scope'));
    }
    const cancelled = () => createDomainError('cancelled');
    if (signal.aborted) return errorResult(operationId, cancelled());

    try {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Pin identity; call with its SDK receiver.
      const process = this.vault.process, adapter = this.vault.adapter;
      if (typeof process !== 'function') {
        return errorResult(operationId, unsupported('Conditional Book activation is unavailable'));
      }

      const lookup = (candidate: string) => this.vault.getAbstractFileByPath(candidate);
      const file = lookup(path);
      const marker = lookup(markerPath);
      const ancestors: { path: string; folder: TFolder }[] = [];
      let ancestorPath = '';
      for (const segment of path.split('/').slice(0, -1)) {
        ancestorPath = ancestorPath ? `${ancestorPath}/${segment}` : segment;
        const folder = lookup(ancestorPath);
        if (!isFolder(folder) || folder.path !== ancestorPath) {
          throw new Error('Library activation folder is no longer canonical');
        }
        ancestors.push({ path: ancestorPath, folder });
      }
      if (!isFile(file) || !isFile(marker)) {
        return errorResult(operationId, createDomainError('conflict', {
          message: 'Canonical Book or marker is unavailable',
        }));
      }

      const sdkCurrent = () =>
        this.vault.adapter === adapter && this.vault.process === process &&
        file.path === path && lookup(path) === file &&
        marker.path === markerPath && lookup(markerPath) === marker &&
        ancestors.every(({ path: folderPath, folder }) =>
          folder.path === folderPath && lookup(folderPath) === folder);
      const read = async (node: TFile) =>
        Uint8Array.from(new Uint8Array(await this.vault.readBinary(node)));
      const stamp = (node: TFile) => [node.stat.ctime, node.stat.mtime, node.stat.size];
      const unchanged = (node: TFile, before: ReturnType<typeof stamp>) =>
        stamp(node).every((value, index) => value === before[index]);
      const equalBytes = (left: Uint8Array, right: Uint8Array) =>
        left.length === right.length && left.every((byte, index) => byte === right[index]);
      const markerStat = stamp(marker);
      const bookStat = stamp(file);

      const witness = returning && { markerSha256: returning.markerSha256, source: { ...returning.source } };
      const sourcePath = witness ? this.paths.v3VaultPath(witness.source.path) : undefined;
      if (witness && (typeof sourcePath !== 'string' ||
        !this.paths.pattern(/^library\/[^/]+\.epub$/).test(sourcePath))) {
        return errorResult(operationId, securityRejected('Library return requires the registered EPUB role'));
      }
      const sourceFile = typeof sourcePath === 'string' ? lookup(sourcePath) : null;
      if (witness && !isFile(sourceFile)) return errorResult(operationId, createDomainError('source-changed'));
      const sourceParent = isFile(sourceFile) ? sourceFile.parent : undefined;
      const sourceStat = isFile(sourceFile) ? stamp(sourceFile) : undefined;
      const sourceCurrent = () => !witness || (isFile(sourceFile) && sourceStat !== undefined &&
        typeof sourcePath === 'string' && sourceFile.path === sourcePath && lookup(sourcePath) === sourceFile &&
        unchanged(sourceFile, sourceStat) && !!sourceParent && sourceFile.parent === sourceParent &&
        lookup(sourceParent.path) === sourceParent &&
        sourceParent.children.filter(child => portableSourcePathKey(child.path) === portableSourcePathKey(sourcePath)).length === 1);
      const verifySource = async (sourceOperation = operation) => !witness || (typeof sourcePath === 'string' &&
        isFile(sourceFile) && sourceCurrent() && (await this.inspectBookSourceAliases(sourcePath, sourceOperation)).ok &&
        await matchesBookSource(await read(sourceFile), witness.source) && sourceCurrent());

      const [markerBytes, bookBytes] = await Promise.all([read(marker), read(file)]);
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      const expectedText = decoder.decode(bookBytes);
      if (witness) {
        const before = validateBookDocumentV3(JSON.parse(expectedText));
        if (!before.ok || before.value.bookId !== bookId || before.value.source.path !== witness.source.path ||
          before.value.source.byteSize !== witness.source.byteSize || before.value.source.sha256 !== witness.source.sha256) {
          return errorResult(operationId, securityRejected('Library return source does not belong to the captured Book'));
        }
        if (await sha256Hex(markerBytes) !== witness.markerSha256 || !await verifySource()) {
          return errorResult(operationId, createDomainError('conflict', {
            message: 'The confirmed workspace marker or original EPUB changed',
          }));
        }
      }
      if (!sdkCurrent() || !unchanged(marker, markerStat) || !unchanged(file, bookStat) ||
          !sourceCurrent()) {
        return errorResult(operationId, createDomainError('conflict', {
          message: 'Library activation scope changed while capturing',
        }));
      }

      const encoder = new TextEncoder();
      let spent = false;
      return okResult<LibraryRemovalActivation>(operationId, {
        markerBytes: Uint8Array.from(markerBytes),
        bookBytes: Uint8Array.from(bookBytes),
        ...(witness ? { returning: { ...witness, source: { ...witness.source } } } : {}),
        activate: async (raw, isCurrent) => {
          if (spent) {
            return errorResult(operationId, createDomainError('stale', {
              message: 'Library activation witness has been consumed',
            }));
          }
          spent = true;
          if (signal.aborted || !isCurrent()) return errorResult(operationId, cancelled());

          const proposedBytes = Uint8Array.from(raw);
          const proposedText = decoder.decode(proposedBytes);
          let accepted = false;
          let dispatched = false;
          let markerChanged = false;
          let bookChanged = false;
          let sourceChanged = false;
          let refusal: VaultLookupError | undefined;
          const refuse = (error: DomainError): never => {
            refusal = new VaultLookupError(error);
            throw refusal;
          };
          const scope = () =>
            isCurrent() && sdkCurrent() && !markerChanged && !sourceChanged &&
            unchanged(marker, markerStat) && sourceCurrent();
          const conflict = () => createDomainError('conflict', {
            message: 'Canonical Book, workspace marker or original EPUB changed before Library activation',
          });
          const partial = (cause: unknown) => createDomainError('partial', {
            message: 'Library activation outcome could not be verified; reload the book',
            cause,
          });
          const readbackOperation = { ...operation, signal: new AbortController().signal };
          const readback = async () => {
            try {
              if (!scope()) return false;
              const [observedMarker, observedBook] = await Promise.all([read(marker), read(file)]);
              return equalBytes(observedMarker, markerBytes) &&
                equalBytes(observedBook, proposedBytes) &&
                await verifySource(readbackOperation) && scope();
            } catch {
              return false;
            }
          };

          const observe = (node: TAbstractFile, oldPath?: string) => {
            if (node === marker || node.path === markerPath || oldPath === markerPath) {
              markerChanged = true;
            }
            if (witness && (node === sourceFile || node.path === sourcePath || oldPath === sourcePath)) {
              sourceChanged = true;
            }
            if (!accepted && (node === file || node.path === path || oldPath === path)) {
              bookChanged = true;
            }
          };
          const refs: EventRef[] = [];
          try {
            refs.push(this.vault.on('modify', observe));
            refs.push(this.vault.on('rename', observe));
            refs.push(this.vault.on('delete', observe));
            refs.push(this.vault.on('create', observe));

            if (!scope() || !(await verifySource()) ||
                !equalBytes(await read(marker), markerBytes) || !scope() ||
                bookChanged || !unchanged(file, bookStat)) {
              return errorResult(operationId, conflict());
            }
            if (signal.aborted) return errorResult(operationId, cancelled());

            // Vault.process conditions only the Book write, not the other files.
            dispatched = true;
            const returned = await process.call(this.vault, file, current => {
              if (signal.aborted || !isCurrent()) return refuse(cancelled());
              if (accepted || !scope() || bookChanged || !unchanged(file, bookStat) ||
                  current !== expectedText || !equalBytes(encoder.encode(current), bookBytes)) {
                return refuse(conflict());
              }
              accepted = true;
              return proposedText;
            });
            const observedExpectedBytes = await readback();
            if (!accepted || returned !== proposedText || !observedExpectedBytes) {
              return errorResult(operationId, partial({ observedExpectedBytes }));
            }
            return okResult(operationId, { path, activation: 'applied' as const });
          } catch (cause) {
            if (refusal && cause === refusal && !accepted) return errorResult(operationId, refusal.domainError);
            if (dispatched) {
              return errorResult(operationId, partial({ cause, observedExpectedBytes: await readback() }));
            }
            return errorResult(operationId, conflict());
          } finally {
            for (const ref of refs) this.vault.offref(ref);
          }
        },
      });
    } catch (cause) {
      return errorResult(operationId, createDomainError('conflict', {
        message: 'Could not capture canonical Book and workspace for Library activation',
        cause,
      }));
    }
  }

  private async activateExistingText(
    path: string,
    expectedRaw: Uint8Array,
    proposedRaw: Uint8Array,
    context: OperationContext,
    kind: 'markdown' | 'highlight-book' | 'state' | 'marker' | 'ownership',
    isCurrent?: () => boolean,
  ): Promise<Result<ExistingMarkdownActivationReceipt>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context.operationId, contextError);
    const ctx = { ...context };
    const pathError = this.paths.validateV3PhysicalPath(path);
    if (pathError) return errorResult(ctx.operationId, pathError);

    const statePath = this.paths.pattern(/^workspace\/states\/([A-Za-z0-9_-]{1,128})\.json$/).exec(path);
    const { bookId, signal } = ctx;
    let validRole = false;
    switch (kind) {
      case 'markdown':
        validRole = path.startsWith(`${this.paths.V3_ROOT}/notes/`) && path.endsWith('.md');
        break;
      case 'highlight-book':
        validRole = !!bookId && path === this.paths.v3BookPath(bookId, 'books');
        break;
      case 'ownership':
        validRole = !!bookId && path.startsWith(`${this.paths.V3_ROOT}/workspace/books/`) &&
          isBookNoteOwnershipLeaf(path.slice(`${this.paths.V3_ROOT}/workspace/books/`.length));
        break;
      case 'marker':
        validRole = path === this.paths.V3_MARKER;
        break;
      default:
        validRole = statePath !== null &&
          (bookId === undefined || statePath[1] === bookId);
        break;
    }
    if (!validRole) {
      return errorResult(ctx.operationId, securityRejected('conditional activation requires its canonical text role and book scope'));
    }
    if (signal.aborted) return errorResult(ctx.operationId, createDomainError('cancelled'));

    const isByteView = (raw: unknown): boolean =>
      ArrayBuffer.isView(raw) && Object.prototype.toString.call(raw) === '[object Uint8Array]';
    if (!isByteView(expectedRaw) || !isByteView(proposedRaw)) {
      return errorResult(ctx.operationId, invalidInput('conditional Markdown activation requires byte arrays'));
    }
    const expected = Uint8Array.from(expectedRaw);
    const proposed = Uint8Array.from(proposedRaw);

    if (kind === 'ownership') {
      const relative = path.slice(this.paths.V3_ROOT.length + 1);
      const [oldClaim, nextClaim] = await Promise.all([
        decodeBookNoteOwnershipClaim(relative, expected),
        decodeBookNoteOwnershipClaim(relative, proposed),
      ]);
      if (!oldClaim || !nextClaim || oldClaim.bookId !== bookId ||
        nextClaim.bookId !== oldClaim.bookId || nextClaim.workspaceId !== oldClaim.workspaceId) {
        return errorResult(ctx.operationId, securityRejected('ownership activation cannot transfer a canonical slot'));
      }
    }

    const equal = (left: Uint8Array, right: Uint8Array): boolean =>
      left.length === right.length && left.every((byte, index) => byte === right[index]);
    const utf8Error = 'Markdown bytes cannot roundtrip exactly as UTF-8';
    const encoder = new TextEncoder();
    // Include BOM as content: both sides must round-trip their original bytes.
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let proposedText: string;
    try {
      const expectedText = decoder.decode(expected);
      proposedText = decoder.decode(proposed);
      if (!equal(encoder.encode(expectedText), expected) || !equal(encoder.encode(proposedText), proposed)) {
        return errorResult(ctx.operationId, securityRejected(utf8Error));
      }
    } catch (cause) {
      return errorResult(ctx.operationId, securityRejected(utf8Error, cause));
    }

    let process: Vault['process'];
    let file: TFile;
    try {
      if (typeof this.vault.process !== 'function') {
        return errorResult(ctx.operationId, unsupported('conditional Markdown activation is unavailable'));
      }
      process = this.vault.process.bind(this.vault);
      const existing = this.vault.getAbstractFileByPath(path);
      if (!isFile(existing) || existing.path !== path) {
        return errorResult(ctx.operationId, createDomainError('conflict', {
          message: 'existing Markdown identity is unavailable',
        }));
      }
      file = existing;
    } catch (cause) {
      return errorResult(ctx.operationId, createDomainError('failed', {
        message: 'Markdown activation preflight failed', cause,
      }));
    }

    const canonical = (): boolean =>
      file.path === path && this.vault.getAbstractFileByPath(path) === file;
    const inspect = async (): Promise<{ verifiedCommitted: boolean; inspectionError?: unknown }> => {
      try {
        if (!canonical()) return { verifiedCommitted: false };
        const raw = await this.vault.readBinary(file);
        Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!.call(raw);
        const actual = Uint8Array.from(new Uint8Array(raw));
        return { verifiedCommitted: canonical() && equal(actual, proposed) };
      } catch (inspectionError) {
        return { verifiedCommitted: false, inspectionError };
      }
    };
    const partial = async (cause: unknown): Promise<Result<ExistingMarkdownActivationReceipt>> =>
      errorResult(ctx.operationId, createDomainError('partial', {
        message: 'Markdown activation outcome requires inspection',
        cause: { cause, ...(await inspect()) },
        retryable: true,
      }));

    let accepted = false;
    let refusal: VaultLookupError | undefined;
    const reject = (error: DomainError): never => {
      refusal = new VaultLookupError(error);
      throw refusal;
    };
    if (signal.aborted) return errorResult(ctx.operationId, createDomainError('cancelled'));

    let written: unknown;
    try {
      written = await process(file, (current) => {
        if ((kind !== 'markdown' || isCurrent) && signal.aborted) {
          return reject(createDomainError('cancelled'));
        }
        if (isCurrent && isCurrent() !== true) return reject(createDomainError('stale'));
        if (!canonical()) {
          return reject(createDomainError('conflict', { message: 'canonical text identity changed' }));
        }
        if (typeof current !== 'string') return reject(securityRejected('invalid process Markdown text'));
        const currentBytes = encoder.encode(current);
        if (decoder.decode(currentBytes) !== current) {
          return reject(securityRejected('process Markdown text cannot roundtrip exactly as UTF-8'));
        }
        if (!equal(currentBytes, expected)) {
          return reject(createDomainError('conflict', {
            message: 'Markdown bytes changed before conditional activation',
          }));
        }
        accepted = true;
        return proposedText;
      });
    } catch (cause) {
      // A different throw is not proof that the callback declined the write.
      if (refusal && cause === refusal && !accepted) return errorResult(ctx.operationId, refusal.domainError);
      return partial(cause);
    }

    if (!accepted || typeof written !== 'string' || written !== proposedText) {
      return partial(createDomainError('failed', { message: 'invalid conditional Markdown activation outcome' }));
    }
    const inspection = await inspect();
    if (!inspection.verifiedCommitted) {
      return errorResult(ctx.operationId, createDomainError('partial', {
        message: 'Markdown activation readback or identity verification failed',
        cause: inspection,
        retryable: true,
      }));
    }
    return okResult(ctx.operationId, { path, activation: 'applied' });
  }

  private async run<T>(
    context: OperationContext,
    paths: readonly unknown[],
    action: () => Promise<T>,
  ): Promise<Result<T>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context.operationId, contextError);

    for (const path of paths) {
      const pathError = this.paths.validateV3PhysicalPath(path);
      if (pathError) return errorResult(context.operationId, pathError);
    }
    if (context.signal.aborted) {
      return errorResult(context.operationId, createDomainError("cancelled"));
    }

    try {
      return okResult(context.operationId, await action());
    } catch (cause) {
      // Only a lookup guard can convey a domain error; a host throw stays an I/O failure.
      return errorResult(context.operationId, cause instanceof VaultLookupError
        ? cause.domainError
        : createDomainError("failed", { cause, message: "Vault operation failed", retryable: true }));
    }
  }

  verifyReadingStatsMigration(workspaceId: string, context: OperationContext): Promise<Result<void>> {
    return this.run(context, [this.paths.V3_MARKER], async () => {
      assertLegacyStatsReady(this.vault, workspaceId, this.workspaceRoot);
    });
  }

  exists(path: string, context: OperationContext): Promise<Result<boolean>> {
    return this.run(context, [path], async () => this.vault.getAbstractFileByPath(path) !== null);
  }

  list(path: string, context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return this.run<readonly VaultEntry[]>(context, [path], async () => {
      const isStats = statsSuffix(path) !== undefined;
      if (isStats) await this.internalParents(path, context);

      const folder = this.vault.getAbstractFileByPath(path);
      if (!isFolder(folder)) {
        throw new Error(`V3 folder missing: ${path}`);
      }

      if (isStats && this.desktopEmptyDirectories) {
        await this.desktopEmptyDirectories.register(folder, path);
        await this.desktopEmptyDirectories.verifyRestoreCleanup(folder, path);
        if (folder.path !== path || this.vault.getAbstractFileByPath(path) !== folder) {
          throw new VaultLookupError(
            createDomainError("conflict"),
          );
        }
      }

      return folder.children.map<VaultEntry>((child) => {
        if (!isFolder(child) && !isFile(child)) throw new Error(`Unknown V3 entry: ${child.path}`);
        return { path: child.path, kind: isFolder(child) ? "folder" : "file" };
      });
    });
  }

  private artifactEntries(): TAbstractFile[] {
    const path = this.paths.V3_ARTIFACTS;
    const support = this.vault.getAbstractFileByPath(path);
    if (support && (!isFolder(support) || support.path !== path)) {
      throw new VaultLookupError(securityRejected("artifact namespace is not its exact folder"));
    }

    return [
      ...Array.from(this.vault.getRoot().children),
      ...(isFolder(support) ? Array.from(support.children) : []),
    ];
  }

  /** The selected root may be nested; only its exact ancestor chain is eligible here. */
  private async rootParents(
    path: string,
    context: OperationContext,
    createMissing: boolean,
    isCurrent?: () => boolean,
  ): Promise<void> {
    const root = this.workspaceRoot;
    if (path !== root && !path.startsWith(`${root}/`)) return;

    const pinned: Array<readonly [string, TFolder]> = [];
    const recheck = (): void => {
      if (context.signal.aborted) {
        throw new VaultLookupError(createDomainError("cancelled"));
      }
      for (const [parentPath, folder] of pinned) {
        if (folder.path !== parentPath || this.vault.getAbstractFileByPath(parentPath) !== folder) {
          throw new VaultLookupError(createDomainError("conflict", { message: "workspace root ancestor changed" }));
        }
      }
    };

    let parentPath = "";
    for (const segment of root.split("/").slice(0, -1)) {
      parentPath = parentPath ? `${parentPath}/${segment}` : segment;
      let parent = this.vault.getAbstractFileByPath(parentPath);
      recheck();

      if (!parent && createMissing) {
        if (isCurrent && !isCurrent()) throw new VaultLookupError(createDomainError("stale"));
        parent = await this.vault.createFolder(parentPath);
        recheck();
        if (this.vault.getAbstractFileByPath(parentPath) !== parent) {
          throw new VaultLookupError(
            createDomainError("conflict", { message: "new workspace ancestor was replaced" }),
          );
        }
      }
      if (!parent) continue; // Read-only inspection does not manufacture absent ancestors.
      if (!isFolder(parent) || parent.path !== parentPath) {
        throw new VaultLookupError(securityRejected("workspace ancestor is not its exact folder"));
      }

      pinned.push([parentPath, parent]);
      await this.desktopEmptyDirectories?.register(parent, parentPath);
      await this.desktopEmptyDirectories?.verifyRestoreCleanup(parent, parentPath);
      recheck();
    }
  }

  /** Stable parents never become owned temporary roots. */
  private async internalParents(
    path: string,
    context: OperationContext,
    createMissing = false,
    isCurrent?: () => boolean,
  ): Promise<void> {
    await this.rootParents(path, context, createMissing, isCurrent);

    const { V3_ROOT, V3_ARTIFACTS } = this.paths;
    if (path !== V3_ARTIFACTS && !path.startsWith(`${V3_ARTIFACTS}/`)) return;

    const fixedParents = [V3_ROOT, `${V3_ROOT}/workspace`, V3_ARTIFACTS];
    const parentPaths = fixedParents.filter((parentPath) => parentPath !== path);
    const operationRoot = artifactRootForPath(path);
    let original: TFolder | null = null;
    if (operationRoot && this.grantedWorkingRootNames.has(operationRoot)) {
      const node = this.vault.getAbstractFileByPath(operationRoot);
      if (!isFolder(node) || !this.workingDirectories.has(node)) {
        throw new VaultLookupError(
          createDomainError("conflict", { message: "original internal operation root was replaced" }),
        );
      }
      original = node;
    }

    let nestedBase: string | null = null;
    if (operationRoot && operationRoot !== path) {
      parentPaths.push(operationRoot);
      nestedBase = operationRoot;
    } else if (statsSuffix(path) !== undefined) {
      nestedBase = V3_ARTIFACTS;
    }
    if (nestedBase !== null) {
      let parentPath = nestedBase;
      for (const segment of path.slice(nestedBase.length + 1).split("/").slice(0, -1)) {
        parentPath = `${parentPath}/${segment}`;
        parentPaths.push(parentPath);
      }
    }

    const pinned: Array<readonly [string, TFolder]> = [];
    for (const parentPath of parentPaths) {
      let parent = this.vault.getAbstractFileByPath(parentPath);
      if (!parent && createMissing && fixedParents.includes(parentPath)) {
        if (context.signal.aborted) {
          throw new VaultLookupError(createDomainError("cancelled"));
        }
        if (isCurrent && !isCurrent()) throw new VaultLookupError(createDomainError("stale"));
        parent = await this.vault.createFolder(parentPath);
      }
      if (
        !isFolder(parent) ||
        parent.path !== parentPath ||
        this.vault.getAbstractFileByPath(parentPath) !== parent
      ) {
        throw new VaultLookupError(securityRejected("internal artifact parent is missing or replaced"));
      }

      await this.desktopEmptyDirectories?.register(parent, parentPath);
      await this.desktopEmptyDirectories?.verifyRestoreCleanup(parent, parentPath);
      pinned.push([parentPath, parent]);
    }

    if (context.signal.aborted) {
      throw new VaultLookupError(createDomainError("cancelled"));
    }
    if (
      (original &&
        (original.path !== operationRoot || this.vault.getAbstractFileByPath(original.path) !== original)) ||
      pinned.some(([parentPath, node]) =>
        node.path !== parentPath || this.vault.getAbstractFileByPath(parentPath) !== node)
    ) {
      throw new VaultLookupError(
        createDomainError("conflict", { message: "internal artifact parent changed during validation" }),
      );
    }
  }

  listImportStageRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return this.run<readonly VaultEntry[]>(context, [], async () => this.artifactEntries()
      .filter((entry) => isImportStageRoot(entry.path))
      .map<VaultEntry>((entry) => {
        if (!isFolder(entry) && !isFile(entry)) throw new Error("Unknown import stage entry");
        return { path: entry.path, kind: isFolder(entry) ? "folder" : "file" };
      }));
  }

  listAssetImportRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return this.run<readonly VaultEntry[]>(context, [], async () => this.artifactEntries()
      .filter((entry) => isAssetImportRoot(entry.path))
      .map<VaultEntry>((entry) => {
        if (!isFolder(entry) && !isFile(entry)) throw new Error("Unknown asset import entry");
        return { path: entry.path, kind: isFolder(entry) ? "folder" : "file" };
      }));
  }

  listJsonStagingRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return this.run<readonly VaultEntry[]>(context, [], async () => this.artifactEntries()
      .filter((entry) => isJsonStagingRoot(entry.path))
      .map<VaultEntry>((entry) => {
        if (!isFolder(entry) && !isFile(entry)) throw new Error("Unknown JSON staging entry");
        return { path: entry.path, kind: isFolder(entry) ? "folder" : "file" };
      }));
  }

  listBackupRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return this.run<readonly VaultEntry[]>(context, [], async () => this.artifactEntries()
      .filter((entry) => isBackupRoot(entry.path) || isRestoreStageRoot(entry.path))
      .map<VaultEntry>((entry) => {
        if (!isFolder(entry) && !isFile(entry)) throw new Error("Unknown backup root entry");
        return { path: entry.path, kind: isFolder(entry) ? "folder" : "file" };
      }));
  }

  listRestoreActivationRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return this.run<readonly VaultEntry[]>(context, [], async () => this.artifactEntries()
      .filter((entry) => isRestoreActivationRoot(entry.path))
      .map<VaultEntry>((entry) => {
        if (!isFolder(entry) && !isFile(entry)) throw new Error("Unknown restore activation evidence entry");
        return { path: entry.path, kind: isFolder(entry) ? "folder" : "file" };
      }));
  }

  captureWorkspaceMarker(bookId?: string): () => boolean {
    const vault = this.vault, adapter = vault.adapter;
    const files: string[] = [this.paths.V3_MARKER];
    if (bookId !== undefined) {
      const book = this.paths.v3BookPath(bookId, "books");
      if (typeof book !== "string") return () => false;
      files.push(book);
    }
    const parents = new Map<string, TFolder>();
    const snapshots: Array<{ path: string; file: TFile; ctime: number; mtime: number; size: number }> = [];
    for (const path of files) {
      const file = vault.getAbstractFileByPath(path);
      if (!isFile(file) || file.path !== path) return () => false;
      const { ctime, mtime, size } = file.stat;
      snapshots.push({ path, file, ctime, mtime, size });
      let name = "";
      for (const segment of path.split("/").slice(0, -1)) {
        name = name ? name + "/" + segment : segment;
        if (parents.has(name)) continue;
        const parent = vault.getAbstractFileByPath(name);
        if (!isFolder(parent) || parent.path !== name) return () => false;
        parents.set(name, parent);
      }
    }
    return () => {
      if (this.vault !== vault || vault.adapter !== adapter) return false;
      for (const [name, parent] of parents) {
        if (parent.path !== name || vault.getAbstractFileByPath(name) !== parent) return false;
      }
      return snapshots.every(({ path, file, ctime, mtime, size }) =>
        file.path === path && vault.getAbstractFileByPath(path) === file &&
        file.stat.ctime === ctime && file.stat.mtime === mtime && file.stat.size === size);
    };
  }

  mkdir(path: string, context: OperationContext, isCurrent?: () => boolean): Promise<Result<WriteReceipt>> {
    if (typeof path === 'string') {
      const rootPath = pathRoot(path);
      if (
        isAssetImportRoot(rootPath) &&
        path !== rootPath &&
        !path.endsWith('/candidate')
      ) {
        return Promise.resolve(errorResult(
          context?.operationId,
          securityRejected('asset import directories are fixed'),
        ));
      }
    }

    return this.run(context, [path], async () => {
      await this.internalParents(path, context, true, isCurrent);
      if (isCurrent && (context.signal.aborted || !isCurrent())) throw new VaultLookupError(createDomainError("stale"));
      const created = await this.vault.createFolder(path);
      const rootPath = pathRoot(path);
      const stats = statsSuffix(path);
      const restoreStatsFolder = rootPath.startsWith(`${this.paths.V3_ARTIFACTS}/`) &&
        isJsonStagingRoot(rootPath) && stats !== undefined && isReadingStatsArtifactDirectory(stats);

      // SDK identity evidence for stats candidates does not authorize their retirement.
      if (
        (isEmptyWorkingCopyDirectory(path) || isRestoreActivationRoot(path) || restoreStatsFolder) &&
        isFolder(created) &&
        created.path === path &&
        this.vault.getAbstractFileByPath(path) === created
      ) {
        if (path === rootPath) {
          if (!this.grantedWorkingRootNames.has(path)) {
            this.grantedWorkingRootNames.add(path);
            this.workingDirectories.add(created);
            this.workingRootScopes.set(created, {
              operationId: context.operationId,
              ...(context.bookId ? { bookId: context.bookId } : {}),
            });
          }
        } else {
          const root = this.vault.getAbstractFileByPath(rootPath);
          if (isFolder(root) && this.workingDirectories.has(root)) {
            this.workingDirectories.add(created);
          }
        }
        if (this.workingDirectories.has(created)) {
          await this.desktopEmptyDirectories?.register(created, path);
        }
      }
      return { path };
    });
  }

  verifyBookSourceVacancy(path: string, context: OperationContext): Promise<Result<void>> {
    return this.run(context, [path], async () => {
      if (
        !this.paths.pattern(/^library\/[^/]+\.epub$/).test(path) ||
        path !== path.normalize('NFC') ||
        sdkSpaceAliases.some((space) => path.includes(space))
      ) {
        throw new VaultLookupError(securityRejected('Source vacancy requires the exact canonical Library EPUB path'));
      }

      const vault = this.vault;
      const parentPath = path.slice(0, path.lastIndexOf('/'));
      const parent = vault.getAbstractFileByPath(parentPath);
      const key = portableSourcePathKey(path);
      const prefix = `${parentPath}/`;
      const rejectVacancy = (): never => {
        throw new VaultLookupError(createDomainError('conflict', { message: 'The EPUB slot is not provably vacant' }));
      };
      const isVacant = () => isFolder(parent) && parent.path === parentPath &&
        vault.getAbstractFileByPath(parentPath) === parent && vault.getAbstractFileByPath(path) === null &&
        !parent.children.some(child => portableSourcePathKey(child.path) === key);

      if (!isVacant()) rejectVacancy();

      const listing = await vault.adapter.list(parentPath);
      if (!Array.isArray(listing?.files) || !Array.isArray(listing?.folders)) {
        rejectVacancy();
      }
      for (const entry of [...listing.files, ...listing.folders]) {
        if (
          !isSafeRelativePath(entry) ||
          !entry.startsWith(prefix) ||
          entry.slice(prefix.length).includes('/') ||
          portableSourcePathKey(entry) === key
        ) {
          rejectVacancy();
        }
      }
      if ((await vault.adapter.exists(path)) !== false || !isVacant()) {
        rejectVacancy();
      }
    });
  }

  inspectBookSourceAliases(path: string, context: OperationContext): Promise<Result<void>> {
    return this.run(context, [path], async () => {
      if (
        !this.paths.pattern(/^library\/[^/]+\.epub$/).test(path) ||
        path !== path.normalize('NFC') ||
        sdkSpaceAliases.some((space) => path.includes(space))
      ) {
        throw new VaultLookupError(securityRejected('Source isolation requires the exact canonical Library EPUB path'));
      }

      const vault = this.vault;
      const file = vault.getAbstractFileByPath(path);
      const parentPath = path.slice(0, path.lastIndexOf('/'));
      const parent = vault.getAbstractFileByPath(parentPath);
      const indexedParent = isFile(file) ? (file as TFile & { parent?: TFolder }).parent : undefined;
      if (
        !isFile(file) ||
        file.path !== path ||
        !isFolder(parent) ||
        parent.path !== parentPath ||
        (indexedParent !== undefined && indexedParent !== parent)
      ) {
        throw new VaultLookupError(securityRejected('The registered Library EPUB is not its exact physical file'));
      }

      const key = portableSourcePathKey(path);
      const indexedMatches = parent.children.filter((child) => portableSourcePathKey(child.path) === key);
      if (indexedMatches.length !== 1 || indexedMatches[0] !== file) {
        throw new VaultLookupError(securityRejected('The Library EPUB has a portable path alias'));
      }

      if (this.desktopEmptyDirectories?.canInspectBookSourceFiles()) {
        const sourceId = await this.desktopEmptyDirectories.inspectBookSourcePath(path);
        const listing = await vault.adapter.list(parentPath);
        if (!Array.isArray(listing?.files) || !Array.isArray(listing?.folders)) {
          throw new Error('Invalid physical Library listing');
        }

        const prefix = `${parentPath}/`;
        const physical = [
          ...listing.files.map(value => ({ value, kind: 'file' as const })),
          ...listing.folders.map(value => ({ value, kind: 'folder' as const })),
        ];
        for (const entry of physical) {
          if (!isSafeRelativePath(entry.value) || !entry.value.startsWith(prefix) ||
            entry.value.slice(prefix.length).includes('/')) {
            throw new VaultLookupError(securityRejected('Unexpected physical Library entry'));
          }
        }
        const equivalents = physical.filter(entry => portableSourcePathKey(entry.value) === key);
        if (equivalents.length !== 1 || equivalents[0].value !== path || equivalents[0].kind !== 'file') {
          throw new VaultLookupError(securityRejected('The physical Library slot has a portable alias'));
        }
        for (const sibling of listing.files) {
          if (sibling !== path && /\.epub$/i.test(sibling)) {
            await this.desktopEmptyDirectories.rejectBookSourceAlias(sibling, sourceId);
          }
        }
        return;
      }

      // Without physical link identity, equal-sized SDK siblings need a raw byte comparison.
      const snapshot = { ...file.stat };
      let sourceBytes: Uint8Array | undefined;
      for (const sibling of parent.children) {
        if (sibling === file) continue;
        if (portableSourcePathKey(sibling.path) === key) {
          throw new VaultLookupError(securityRejected('The Library EPUB has a portable path alias'));
        }
        if (!isFile(sibling) || !/\.epub$/i.test(sibling.path) || sibling.stat.size !== snapshot.size) {
          continue;
        }

        sourceBytes ??= new Uint8Array(await vault.readBinary(file));
        const siblingBytes = new Uint8Array(await vault.readBinary(sibling));
        if (
          vault.getAbstractFileByPath(path) !== file ||
          !sameFileStat(file.stat, snapshot) ||
          vault.getAbstractFileByPath(sibling.path) !== sibling
        ) {
          throw new VaultLookupError(createDomainError('conflict', {
            message: 'A Library EPUB changed during source isolation checks',
          }));
        }
        if (
          sourceBytes.length === siblingBytes.length &&
          sourceBytes.every((byte, index) => byte === siblingBytes[index])
        ) {
          throw new VaultLookupError(securityRejected('Another Library EPUB may share this original source'));
        }
      }
    });
  }

  read(path: string, context: OperationContext): Promise<Result<Uint8Array>> {
    return this.run(context, [path], async () => {
      const isStats = statsSuffix(path) !== undefined;
      if (isStats) await this.internalParents(path, context);

      const file = this.vault.getAbstractFileByPath(path);
      if (file === null) {
        throw new VaultLookupError(createDomainError("missing", {
          message: `V3 file missing: ${path}`,
          retryable: true,
          userAction: "retry",
        }));
      }
      if (!isFile(file)) {
        throw new VaultLookupError(securityRejected(`V3 path is not a file: ${path}`));
      }
      if (isStats && file.stat?.size > READING_STATS_ARTIFACT_MAX_BYTES) {
        throw new VaultLookupError(securityRejected("reading statistics member is too large"));
      }

      const bytes = new Uint8Array(await this.vault.readBinary(file));
      if (isStats && bytes.length > READING_STATS_ARTIFACT_MAX_BYTES) {
        throw new VaultLookupError(securityRejected("reading statistics member is too large"));
      }
      return bytes;
    });
  }

  private async captureRecordImportArtifacts(
    proof: Parameters<NonNullable<VaultAdapter['captureBookRecordImportArtifacts']>>[0],
    preview: OperationContext,
  ): Promise<Result<BookRecordImportArtifactWitness>> {
    const contextError = operationContextError(preview);
    if (contextError) return errorResult(preview?.operationId, contextError);

    const { bookId, operationId, signal } = preview;
    const sourceAbsent = proof.sourceAbsent === true;
    const reject = (message: string) =>
      errorResult<never>(operationId, securityRejected(message));
    if (!bookId || !recordImportUuid.test(bookId)) {
      return reject('Reading-record artifacts require a canonical Book');
    }

    const { root } = recordImportPaths(this, bookId);
    const lookup = (path: string) => this.vault.getAbstractFileByPath(path);
    const staleError = () => createDomainError('stale', {
      message: 'Reading-record objects changed; select and confirm again',
    });
    const stale = (): never => { throw new VaultLookupError(staleError()); };

    try {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const markerRaw = Uint8Array.from(proof.marker);
      const bookRaw = Uint8Array.from(proof.book);
      const marker = validateWorkspaceMarkerV3(JSON.parse(decoder.decode(markerRaw)));
      const book = validateBookDocumentV3(JSON.parse(decoder.decode(bookRaw)));
      if (!marker.ok || marker.value.schemaVersion !== 3 || !book.ok || book.value.bookId !== bookId) {
        return reject('Invalid reading-record workspace or Book proof');
      }
      const { V3_ROOT, V3_MARKER, V3_ARTIFACTS } = this.paths;
      const { workspaceId } = marker.value;

      const workspace = `${V3_ROOT}/workspace`;
      const books = `${workspace}/books`;
      const states = `${workspace}/states`;
      const notes = `${V3_ROOT}/notes`;
      const library = `${V3_ROOT}/library`;
      const canonical = {
        book: `${books}/${bookId}.json`,
        state: `${states}/${bookId}.json`,
        note: `${V3_ROOT}/${book.value.note.path}`,
        source: `${V3_ROOT}/${book.value.source.path}`,
      };
      const markerSha256 = await sha256Hex(markerRaw);
      if (!this.paths.pattern(/^notes\/[^/]+\.md$/).test(canonical.note) ||
          !this.paths.pattern(/^library\/[^/]+\.epub$/).test(canonical.source) ||
          Object.values(canonical).some(path => this.paths.validateV3PhysicalPath(path))) {
        return reject('Invalid canonical reading-record asset paths');
      }

      let sharedRoot = lookup(root);
      let artifactParent = lookup(V3_ARTIFACTS);
      if ((sharedRoot && (!isFolder(sharedRoot) || sharedRoot.path !== root)) ||
          (artifactParent && (!isFolder(artifactParent) || artifactParent.path !== V3_ARTIFACTS))) return stale();
      const members = new Map<string, { node: TAbstractFile; stat?: TFile['stat'] }>();
      if (sharedRoot !== null && isFolder(sharedRoot)) {
        for (const node of sharedRoot.children) {
          if (members.has(portableSourcePathKey(node.path))) return stale();
          members.set(portableSourcePathKey(node.path), { node, stat: isFile(node) ? { ...node.stat } : undefined });
        }
      }

      const nodes = new Map<string, TAbstractFile | null>();
      for (const path of [V3_ROOT, workspace, books, states, notes, library]) {
        const node = lookup(path);
        if (node === null || !isFolder(node) || node.path !== path) return stale();
        nodes.set(path, node);
      }
      for (const path of [...Object.values(canonical), V3_MARKER]) {
        const node = lookup(path);
        const invalidSlot = path === canonical.source && sourceAbsent ? node !== null
          : node ? !isFile(node) || node.path !== path : path !== canonical.note && path !== canonical.state;
        if (invalidSlot) return stale();
        nodes.set(path, node);
      }
      const stableFiles = (sourceAbsent ? [V3_MARKER] : [V3_MARKER, canonical.source]).map(path => {
        const node = nodes.get(path) ?? null;
        if (!isFile(node)) return stale();
        return { node, stat: { ...node.stat } };
      });
      const sourceParent = nodes.get(library);
      if (!sourceParent || !isFolder(sourceParent)) return stale();
      const sourceKey = portableSourcePathKey(canonical.source);

      const current = (): boolean => {
        if (signal.aborted || !stableFiles.every(({ node, stat }) => sameFileStat(node.stat, stat))) return false;
        if (lookup(V3_ARTIFACTS) !== artifactParent || lookup(root) !== sharedRoot ||
            (artifactParent && artifactParent.path !== V3_ARTIFACTS) || (sharedRoot && sharedRoot.path !== root)) return false;
        if (isFolder(sharedRoot) && (sharedRoot.children.length !== members.size || !sharedRoot.children.every(node => {
          const saved = members.get(portableSourcePathKey(node.path));
          return saved?.node === node && lookup(node.path) === node &&
            (!saved.stat || isFile(node) && sameFileStat(node.stat, saved.stat));
        }))) return false;
        if (![...nodes].every(([path, node]) => lookup(path) === node && (!node || node.path === path))) return false;
        return !sourceAbsent || !sourceParent.children.some(node => portableSourcePathKey(node.path) === sourceKey);
      };
      const readExact = async (path: string, expected: Uint8Array): Promise<boolean> => {
        const node = nodes.get(path) ?? null;
        return isFile(node) &&
          authorityBytesEqual(new Uint8Array(await this.vault.readBinary(node)), expected);
      };

      if (sourceAbsent) {
        const vacancy = await this.verifyBookSourceVacancy(canonical.source, preview);
        if (!vacancy.ok) return vacancy;
      }
      if (!current() || !(await readExact(V3_MARKER, markerRaw)) ||
          !(await readExact(canonical.book, bookRaw)) || !current()) {
        return stale();
      }

      let opened = false;
      return okResult<BookRecordImportArtifactWitness>(operationId, {
        belongsTo: vault => vault === this,
        current,
        open: (sequence, confirmation, isCurrent) => {
          const context = { ...confirmation };
          const refuse = () => errorResult<never>(context.operationId, new VaultLookupError(staleError()).domainError);
          if (opened || operationContextError(context) || context.bookId !== bookId ||
              context.signal.aborted || !isCurrent() || !current()) {
            return refuse();
          }
          if (!Number.isInteger(sequence) || sequence < 0 || sequence > 999999999) {
            return errorResult(context.operationId, invalidInput('Invalid reading-record sequence'));
          }
          const location = recordImportPaths(this, bookId, sequence);
          opened = true;

          let busy = false;
          let blocked = false;
          let journalStarted = false;
          let terminalStarted = false;
          const live = () => !context.signal.aborted && isCurrent() && current();
          const ensureLive = (): void => { if (!live()) stale(); };
          const dispatch = (path: string, work: () => Promise<void>) => {
            if (busy || blocked || !live()) return Promise.resolve(refuse());
            busy = true;
            return this.run(context, [path], async () => {
              try {
                await work();
                return { path };
              } catch (cause) {
                blocked = true;
                throw cause;
              } finally {
                busy = false;
              }
            });
          };
          const verify = async (check: () => Promise<Result<void>>): Promise<void> => {
            const result = await check();
            if (!isResult(result) || result.operationId !== context.operationId) {
              throw new VaultLookupError(securityRejected('Invalid reading-record verification'));
            }
            if (!result.ok) throw new VaultLookupError(result.error);
            ensureLive();
          };
          const create = async (
            path: string,
            bytes: Uint8Array,
            role: 'evidence' | 'canonical',
            beforeDispatch = ensureLive,
          ): Promise<void> => {
            if (lookup(path) !== null) return stale();
            beforeDispatch();
            try {
              const node = await this.vault.createBinary(path, Uint8Array.from(bytes).buffer);
              if (!isFile(node) || node.path !== path || lookup(path) !== node) return stale();
              if (role === 'evidence') {
                members.set(portableSourcePathKey(path), { node, stat: { ...node.stat } });
              } else {
                nodes.set(path, node);
              }
              ensureLive();
              if (!authorityBytesEqual(new Uint8Array(await this.vault.readBinary(node)), bytes)) return stale();
              ensureLive();
            } catch (cause) {
              throw new VaultLookupError(createDomainError('partial', {
                message: 'Reading-record create outcome requires explicit recovery',
                cause,
              }));
            }
          };
          const decodeJournal = (raw: Uint8Array) => {
            const record = decodeBookRecordImportEvidence(raw, bookId, sequence);
            if (!record || record.workspaceId !== workspaceId || record.markerSha256 !== markerSha256 ||
                (sourceAbsent && (record.version !== 2 || record.archiveBookId !== bookId ||
                  record.before.note === null || record.before.state === null))) {
              return stale();
            }
            return record;
          };
          const pending = async () => {
            const node = lookup(location.journal);
            if (!isFile(node) || lookup(location.terminal) !== null) return stale();
            const raw = new Uint8Array(await this.vault.readBinary(node));
            ensureLive();
            return { raw, record: decodeJournal(raw) };
          };

          return okResult(context.operationId, {
            createJournal: (bytes: Uint8Array, check: () => Promise<Result<void>>) => dispatch(location.journal, async () => {
              if (journalStarted || terminalStarted || lookup(location.journal) || lookup(location.terminal)) return stale();
              journalStarted = true;
              const raw = Uint8Array.from(bytes);
              decodeJournal(raw);
              // This shared Book root is not an operation-owned working copy.
              if (!sharedRoot) {
                await this.internalParents(root, context, true);
                const parent = lookup(V3_ARTIFACTS);
                if (!isFolder(parent) || parent.path !== V3_ARTIFACTS ||
                    (artifactParent && artifactParent !== parent)) return stale();
                artifactParent = parent;
                ensureLive();
                const folder = await this.vault.createFolder(root);
                if (!isFolder(folder) || folder.path !== root || lookup(root) !== folder ||
                    folder.children.length !== 0) return stale();
                sharedRoot = folder;
              }
              await verify(check);
              await create(location.journal, raw, 'evidence');
            }),
            createMissing: (role, bytes) => {
              if (role !== 'note' && role !== 'state') return Promise.resolve(refuse());
              const path = canonical[role];
              return dispatch(path, async () => {
                if (terminalStarted || nodes.get(path) !== null) return stale();
                const raw = Uint8Array.from(bytes);
                const { record } = await pending();
                if (record.version !== 2 || record.before[role] !== null ||
                    record.after[role] !== await sha256Hex(raw)) return stale();
                await create(path, raw, 'canonical');
              });
            },
            createTerminal: (check: () => Promise<Result<void>>) => dispatch(location.terminal, async () => {
              if (terminalStarted) return stale();
              terminalStarted = true;
              const { raw } = await pending();
              const terminal = await recordImportTerminal(raw);
              if (Object.values(canonical).some(path => !(sourceAbsent && path === canonical.source) &&
                !isFile(nodes.get(path) ?? null))) return stale();
              const files = [...nodes.values()].filter(isFile).map(node => ({ node, stat: { ...node.stat } }));
              const rootKey = portableSourcePathKey(root);
              const keys = [...nodes.keys(), root, V3_ARTIFACTS].map(portableSourcePathKey);
              const related = (path?: string): boolean => {
                if (path === undefined) return false;
                const key = portableSourcePathKey(path);
                return key.startsWith(`${rootKey}/`) || keys.some(watched => watched === key || watched.startsWith(`${key}/`));
              };
              let changed = false;
              const observe = (node: TAbstractFile, oldPath?: string): void => {
                if (files.some(file => file.node === node) || related(node.path) || related(oldPath)) changed = true;
              };
              const refs: EventRef[] = [];
              try {
                refs.push(this.vault.on('modify', observe));
                refs.push(this.vault.on('rename', observe));
                refs.push(this.vault.on('delete', observe));
                refs.push(this.vault.on('create', observe));
                await verify(check);
                await create(location.terminal, terminal, 'evidence', () => {
                  ensureLive();
                  if (changed || files.some(({ node, stat }) => !sameFileStat(node.stat, stat))) return stale();
                });
              } finally {
                for (const ref of refs) this.vault.offref(ref);
              }
            }),
          });
        },
      });
    } catch (cause) {
      return errorResult(operationId, cause instanceof VaultLookupError ? cause.domainError :
        createDomainError('failed', { message: 'Could not capture reading-record objects', cause }));
    }
  }

  takeCreatedRecordWitness(receipt: WriteReceipt): CreatedRecordWitness | undefined {
    const witness = this.recordCreations.get(receipt);
    this.recordCreations.delete(receipt);
    return witness;
  }

  create(
    path: string,
    bytes: Uint8Array,
    context: OperationContext,
    isCurrent?: () => boolean,
    verifyBeforeDispatch?: () => Promise<Result<void>>,
  ): Promise<Result<WriteReceipt>> {
    if (typeof path === 'string') {
      const rootPath = pathRoot(path);
      if (isAssetImportRoot(rootPath) && (path === rootPath || path.endsWith('/candidate'))) {
        return Promise.resolve(errorResult(
          context?.operationId,
          securityRejected('asset import files require a fixed member path'),
        ));
      }
    }

    return this.run(context, [path], async () => {
      const frozen = Uint8Array.from(bytes);
      const root = this.workingRoot(path);
      const evidence = root ? await freezeWorkingCopyEvidence(path, frozen) : undefined;
      await this.internalParents(path, context);

      if (verifyBeforeDispatch) {
        const verification = await verifyBeforeDispatch();
        if (!isResult(verification) || verification.operationId !== context.operationId) {
          throw new VaultLookupError(securityRejected('Invalid reading-record settlement verification'));
        }
        if (!verification.ok) {
          throw new VaultLookupError(verification.error);
        }
      }
      if (isCurrent && (context.signal.aborted || isCurrent() !== true)) {
        throw new VaultLookupError(createDomainError('stale'));
      }

      const resumedRoot = !root && this.epubCandidateRole(path) ? this.vault.getAbstractFileByPath(pathRoot(path)) : null;
      const parentPath = path.slice(0, path.lastIndexOf('/'));
      const resumedParent = resumedRoot ? this.vault.getAbstractFileByPath(parentPath) : null;
      const created = await this.vault.createBinary(path, frozen.buffer);

      if (
        isFolder(resumedRoot) && isFolder(resumedParent) && isFile(created) &&
        this.vault.getAbstractFileByPath(pathRoot(path)) === resumedRoot &&
        this.vault.getAbstractFileByPath(parentPath) === resumedParent &&
        this.vault.getAbstractFileByPath(path) === created
      ) {
        // A resumed candidate may only get a publication witness, not cleanup ownership.
        const witnesses = this.resumedEpubCreates.get(resumedRoot) ?? new Map<string, EpubCreateWitness>();
        if (!witnesses.has(path)) {
          witnesses.set(path, { file: created, parent: resumedParent, context: { ...context } });
        }
        this.resumedEpubCreates.set(resumedRoot, witnesses);
      }

      // Never adopt an object that replaced our candidate after the binary create.
      if (
        root &&
        evidence &&
        isFile(created) &&
        created.path === path &&
        this.vault.getAbstractFileByPath(path) === created &&
        this.workingRoot(path) === root
      ) {
        this.rememberWorkingFile(created, root, context.operationId, evidence);
      }
      const receipt = { path };
      // An SDK create event may arrive after createBinary resolves. Keep the host
      // object out of the JSON receipt and require identity, not just a matching path.
      if (isCurrent && (this.paths.pattern(/^notes\/[^/]+\.md$/).test(path)
        || (context.bookId && path === this.paths.v3BookPath(context.bookId, "states"))) && isFile(created)) {
        const stat = { ...created.stat };
        this.recordCreations.set(receipt, {
          current: () => created.path === path && this.vault.getAbstractFileByPath(path) === created
            && sameFileStat(created.stat, stat),
          owns: event => this.createEvents.get(event) === created,
        });
      }
      return receipt;
    });
  }

  write(path: string, bytes: Uint8Array, context: OperationContext): Promise<Result<WriteReceipt>> {
    if (typeof path === 'string') {
      const rootPath = pathRoot(path);
      if (
        isAssetImportRoot(rootPath) || isBackupRoot(rootPath) || isPreservationRoot(rootPath) ||
        isRestoreStageRoot(rootPath) || isRestoreActivationRoot(rootPath)
      ) {
        return Promise.resolve(errorResult(
          context.operationId,
          securityRejected('backup, preservation, restore and asset import members are create-only'),
        ));
      }
    }

    return this.run(context, [path], async () => {
      const file = this.vault.getAbstractFileByPath(path);
      if (!isFile(file)) {
        throw new Error(`V3 file missing: ${path}`);
      }
      await this.vault.modifyBinary(file, bytes.slice().buffer);
      return { path };
    });
  }

  captureAssetImportPublicationWitness(
    request: AssetImportWitnessRequest,
    context: OperationContext,
  ): Promise<Result<AssetImportPublicationWitness>> {
    if (
      typeof this.vault.getAbstractFileByPath !== 'function' ||
      typeof this.vault.readBinary !== 'function' ||
      typeof this.vault.createBinary !== 'function' ||
      typeof this.vault.createFolder !== 'function' ||
      typeof this.vault.rename !== 'function'
    ) {
      return Promise.resolve(errorResult(
        context?.operationId,
        unsupported('single-book publication requires SDK object lookup, binary I/O and controlled role moves'),
      ));
    }
    if (context?.bookId !== request.bookId) {
      return Promise.resolve(errorResult(
        context?.operationId,
        securityRejected('single-book witness requires its exact book scope'),
      ));
    }

    return this.run(context, [request.operationRoot], async () => {
      const lookup = (path: string) => this.vault.getAbstractFileByPath(path);
      const root = request.operationRoot;
      const originalRoot = lookup(root);
      if (this.grantedWorkingRootNames.has(root)) {
        if (!isFolder(originalRoot) || !this.workingDirectories.has(originalRoot)) {
          throw new VaultLookupError(createDomainError('conflict', {
            message: 'original asset-import root was replaced',
          }));
        }
        const candidate = lookup(`${root}/candidate`);
        if (candidate && (!isFolder(candidate) || !this.workingDirectories.has(candidate))) {
          throw new VaultLookupError(createDomainError('conflict', {
            message: 'original asset-import candidate folder was replaced',
          }));
        }
        for (const lease of this.workingFileLeases.get(originalRoot)?.values() ?? []) {
          if (
            lookup(lease.file.path) !== lease.file ||
            (lease.file.path !== lease.evidence.path && lookup(lease.evidence.path))
          ) {
            throw new VaultLookupError(createDomainError('conflict', {
              message: 'original asset-import file object was replaced',
            }));
          }
        }
      }

      const witness = captureAssetImportObjectWitness(request, {
        lookup,
        describe: (value) => {
          const node = value as TAbstractFile;
          if (!isFolder(node) && !isFile(node)) throw new Error('unknown single-book SDK object kind');
          return { path: node.path, kind: isFolder(node) ? 'folder' : 'file',
            ...(isFolder(node) ? { children: node.children } : {}) };
        },
        physical: (paths, operation) => this.run(operation, [...paths], async () => {
          for (const path of paths) {
            const node = lookup(path);
            if (isFolder(node)) {
              await this.desktopEmptyDirectories?.register(node, path);
              await this.desktopEmptyDirectories?.verifyRestoreCleanup(node, path);
            }
          }
        }),
        mkdir: (path, operation, fence) => this.run(operation, [path], async () => {
          await this.internalParents(path, operation);
          fence();
          const created = await this.vault.createFolder(path);
          if (!isFolder(created)) throw new Error('single-book directory creation returned no SDK folder');
          if (isFolder(originalRoot) && this.workingDirectories.has(originalRoot)) this.workingDirectories.add(created);
          await this.desktopEmptyDirectories?.register(created, path);
          return created;
        }),
        create: (path, bytes, operation, fence) => this.run(operation, [path], async () => {
          await this.internalParents(path, operation);
          fence();
          const created = await this.vault.createBinary(path, Uint8Array.from(bytes).buffer);
          if (!isFile(created)) throw new Error('single-book file creation returned no SDK file');
          const owned = this.workingRoot(path);
          if (owned && lookup(path) === created) {
            this.rememberWorkingFile(
              created,
              owned,
              operation.operationId,
              await freezeWorkingCopyEvidence(path, bytes),
            );
          }
          return created;
        }),
        rename: (from, to, operation, fence) => this.renameBound(from, to, operation, fence),
      }, this.paths.V3_ROOT);

      const verified = await witness.verify(context);
      if (!verified.ok) {
        witness.release();
        throw new VaultLookupError(verified.error);
      }
      return witness;
    });
  }

  captureBootstrapPublicationWitness(
    request: BootstrapWitnessRequest,
    context: OperationContext,
  ): Promise<Result<BootstrapPublicationWitness>> {
    if (context?.bookId !== undefined) {
      return Promise.resolve(errorResult(
        context.operationId,
        securityRejected('bootstrap object witness requires a whole-workspace context'),
      ));
    }
    return this.run(context, [request.candidateRoot, ...(request.retainedRoot ? [request.retainedRoot] : [])], async () => {
      const lookup = (path: string) => this.vault.getAbstractFileByPath(path);
      const evidenceRoot = `${this.paths.V3_ARTIFACTS}/ob-ebook-restore-activation-${artifactBasename(request.candidateRoot).slice('ob-ebook-staging-'.length)}`;
      const roles = ['library', 'notes', 'workspace/books', 'workspace/states'];

      for (const root of [request.candidateRoot, evidenceRoot]) {
        if (!this.grantedWorkingRootNames.has(root)) continue;
        const original = lookup(root);
        if (!isFolder(original) || !this.workingDirectories.has(original)) {
          throw new VaultLookupError(createDomainError('conflict', {
            message: 'original bootstrap operation root was replaced',
          }));
        }
        for (const [path, lease] of this.workingFileLeases.get(original) ?? []) {
          const current = lookup(path);
          if (current && current !== lease.file) {
            throw new VaultLookupError(createDomainError('conflict', {
              message: 'original bootstrap process/member object was replaced',
            }));
          }
        }
        if (root !== request.candidateRoot) continue;

        const rolePaths = ['workspace', ...roles].map((role) => `${root}/${role}`);
        const statsRoot = `${root}/${READING_STATS_ARTIFACT_PATH}`;
        const statsPrefix = `${statsRoot}/`;
        if (request.readingStats) rolePaths.push(`${root}/workspace/artifacts`, statsRoot);
        for (const path of rolePaths) {
          const current = lookup(path);
          if (!current) continue;
          if (!isFolder(current) || !this.workingDirectories.has(current)) {
            throw new VaultLookupError(createDomainError('conflict', {
              message: 'original bootstrap role folder was replaced',
            }));
          }
          if (path === statsRoot || path.startsWith(statsPrefix)) {
            for (const child of current.children.filter(isFolder)) {
              if (
                !child.path.startsWith(`${current.path}/`) ||
                !isReadingStatsArtifactDirectory(child.path.slice(statsPrefix.length)) ||
                rolePaths.includes(`${root}/${child.path.slice(root.length + 1)}`)
              ) {
                throw new VaultLookupError(securityRejected('unrecognized statistics restore folder'));
              }
              rolePaths.push(`${root}/${child.path.slice(root.length + 1)}`);
            }
          }
        }
      }

      const witness = captureBootstrapObjectWitness({ ...request }, {
        lookup,
        describe: (value) => {
          const node = value as TAbstractFile;
          if (!isFolder(node) && !isFile(node)) throw new Error('unknown bootstrap SDK object kind');
          return { path: node.path, kind: isFolder(node) ? 'folder' : 'file',
            ...(isFolder(node) ? { children: node.children } : {}) };
        },
        rename: (from, to, operation, fence) => this.renameBound(from, to, operation, fence),
      }, this.paths.V3_ROOT);

      try {
        if (lookup(request.candidateRoot)) await this.internalParents(`${request.candidateRoot}/workspace`, context);
        const { candidateRoot, retainedRoot } = request;

        const v3Root = this.paths.V3_ROOT;
        const reservedEmpty = `${candidateRoot}/reserved-empty`;
        const physicalPaths = new Set([
          v3Root,
          `${v3Root}/workspace`,
          this.paths.V3_ARTIFACTS,
          candidateRoot,
          `${candidateRoot}/workspace`,
          reservedEmpty,
          `${reservedEmpty}/workspace`,
          ...(retainedRoot ? [retainedRoot, `${retainedRoot}/workspace`] : []),
        ]);
        for (const role of roles) {
          physicalPaths.add(`${v3Root}/${role}`);
          physicalPaths.add(`${candidateRoot}/${role}`);
          if (retainedRoot) physicalPaths.add(`${retainedRoot}/${role}`);
          physicalPaths.add(`${reservedEmpty}/${role}`);
        }
        for (const path of physicalPaths) {
          const node = lookup(path);
          if (isFolder(node)) {
            await this.desktopEmptyDirectories?.register(node, path);
            await this.desktopEmptyDirectories?.verifyRestoreCleanup(node, path);
          }
        }

        const verified = await witness.verify(context);
        if (!verified.ok) throw new VaultLookupError(verified.error);
        return witness;
      } catch (error) {
        witness.release();
        throw error;
      }
    });
  }

  captureNoteClaimHandoff(
    path: string,
    nextPath: string,
    raw: Uint8Array,
    operation: OperationContext,
  ): ReturnType<NonNullable<VaultAdapter['captureNoteClaimHandoff']>> {
    const stamp = { ...operation };
    return this.run(stamp, [path, nextPath], async () => {
      const prefix = `${this.workspaceRoot}/`;
      const relative = path.slice(prefix.length);
      const root = artifactRootForPath(nextPath);
      if (
        !stamp.bookId ||
        !path.startsWith(prefix) ||
        !/^workspace\/books\/[0-9a-f]{64}\.note-owner$/.test(relative) ||
        !root ||
        !root.startsWith(`${this.paths.V3_ARTIFACTS}/`) ||
        !isJsonStagingRoot(root) ||
        nextPath !== `${root}/${relative}`
      ) {
        throw new VaultLookupError(securityRejected('Invalid Note claim handoff slots'));
      }

      const expected = Uint8Array.from(raw);
      const lookup = (at: string) => this.vault.getAbstractFileByPath(at);
      const file = lookup(path);
      const marker = lookup(this.paths.V3_MARKER);
      const parentPath = `${this.workspaceRoot}/workspace/books`;
      const parent = lookup(parentPath);
      const current = () =>
        isFile(file) && file.path === path && lookup(path) === file &&
        isFile(marker) && lookup(this.paths.V3_MARKER) === marker &&
        isFolder(parent) && lookup(parentPath) === parent;

      if (
        !current() ||
        (await decodeBookNoteOwnershipClaim(relative, expected))?.bookId !== stamp.bookId ||
        !current()
      ) {
        throw new VaultLookupError(createDomainError('conflict', { message: 'Old Note claim could not be pinned' }));
      }

      let spent = false;
      return {
        current,
        move: async (ctx: OperationContext, isCurrent?: () => boolean) => {
          if (
            spent || !current() ||
            ctx.bookId !== stamp.bookId || ctx.generation !== stamp.generation ||
            ctx.operationId !== stamp.operationId
          ) {
            return errorResult<WriteReceipt & { path: string }>(
              ctx.operationId,
              createDomainError('conflict', { message: 'Old Note claim handoff is stale' }),
            );
          }
          spent = true;
          return this.moveCapturedNoteClaim(path, nextPath, expected, ctx, () => current() && (!isCurrent || isCurrent()));
        },
      };
    });
  }

  private moveCapturedNoteClaim(
    path: string,
    nextPath: string,
    expectedRaw: Uint8Array,
    context: OperationContext,
    original: () => boolean,
  ): Promise<Result<WriteReceipt & { path: string }>> {
    return this.run(context, [path, nextPath], async () => {
      const prefix = `${this.workspaceRoot}/`;
      const relative = path.slice(prefix.length);
      const rootPath = artifactRootForPath(nextPath);
      if (
        !path.startsWith(prefix) ||
        !/^workspace\/books\/[0-9a-f]{64}\.note-owner$/.test(relative) ||
        !rootPath ||
        !rootPath.startsWith(`${this.paths.V3_ARTIFACTS}/`) ||
        !isJsonStagingRoot(rootPath) ||
        nextPath !== `${rootPath}/${relative}` ||
        !ArrayBuffer.isView(expectedRaw) ||
        Object.prototype.toString.call(expectedRaw) !== '[object Uint8Array]'
      ) {
        throw new VaultLookupError(securityRejected('invalid G4 ownership evidence move'));
      }

      const expected = Uint8Array.from(expectedRaw);
      const lookup = (at: string) => this.vault.getAbstractFileByPath(at);
      const file = lookup(path);
      const root = this.workingRoot(nextPath);
      const middlePath = `${rootPath}/workspace`;
      const parentPath = `${middlePath}/books`;
      const parent = lookup(parentPath);
      const scope = root ? this.workingRootScopes.get(root) : undefined;
      if (
        !isFile(file) || file.path !== path ||
        !context.bookId || !root ||
        scope?.bookId !== context.bookId || scope.operationId !== context.operationId ||
        !isFolder(parent) || !this.workingDirectories.has(parent)
      ) {
        throw new VaultLookupError(securityRejected('missing original G4 source or staging identity'));
      }
      const claim = await decodeBookNoteOwnershipClaim(relative, expected);
      if (!claim || claim.bookId !== context.bookId) {
        throw new VaultLookupError(securityRejected('G4 ownership scope mismatch'));
      }
      await this.internalParents(nextPath, context);

      const sameBytes = (raw: ArrayBuffer) => {
        const actual = new Uint8Array(raw);
        return actual.length === expected.length && actual.every((byte, index) => byte === expected[index]);
      };
      const foldersCurrent = () =>
        root.path === rootPath && this.workingRoot(nextPath) === root &&
        parent.path === parentPath && lookup(parentPath) === parent;
      const exactClaimTree = (published: boolean) => {
        const middle = lookup(middlePath);
        return isFolder(middle) && this.workingDirectories.has(middle) &&
          root.children.length === 1 && root.children[0] === middle &&
          middle.children.length === 1 && middle.children[0] === parent &&
          (published
            ? parent.children.length === 1 && parent.children[0] === file
            : parent.children.length === 0);
      };

      const sourceExact = sameBytes(await this.vault.readBinary(file));
      if (context.signal.aborted) {
        throw new VaultLookupError(createDomainError('cancelled'));
      }
      if (
        !sourceExact || !original() || !foldersCurrent() || !exactClaimTree(false) ||
        file.path !== path || lookup(path) !== file || lookup(nextPath)
      ) {
        throw new VaultLookupError(createDomainError('conflict', { message: 'G4 ownership evidence changed before move' }));
      }

      const partial = (cause?: unknown) => new VaultLookupError(createDomainError('partial', {
        message: 'G4 ownership evidence move is unverified; preserve both locations',
        cause: { path, nextPath, cause },
      }));
      const isMoved = () =>
        foldersCurrent() && exactClaimTree(true) &&
        file.path === nextPath && lookup(nextPath) === file && lookup(path) === null;
      // Never attempt the reverse move on an unverified dispatch.
      try {
        await this.vault.rename(file, nextPath);
        if (!isMoved() || !sameBytes(await this.vault.readBinary(file)) || !isMoved()) {
          throw partial();
        }
      } catch (cause) {
        if (cause instanceof VaultLookupError) throw cause;
        throw partial(cause);
      }
      return { path: nextPath };
    });
  }

  private epubCandidateRole(path: string): string | undefined {
    const root = artifactRootForPath(path);
    if (!root) return undefined;
    if (!isImportStageRoot(root) || (root !== artifactBasename(root) && !root.startsWith(`${this.paths.V3_ARTIFACTS}/`))) {
      return undefined;
    }
    const role = path.slice(root.length + 1);
    return /^library\/[^/]+\.epub$/.test(role) || role === 'workspace/import-note.md'
      ? role
      : undefined;
  }

  private isPublicationPair(path: string, next: string, bookId?: string): boolean {
    const root = artifactRootForPath(path);
    if (!root) return false;
    const role = path.slice(root.length + 1);
    const epubRole = this.epubCandidateRole(path);
    const noteTarget = this.paths.pattern(/^notes\/[^/]+\.md$/).test(next);
    if (epubRole !== undefined) {
      return epubRole === 'workspace/import-note.md' ? noteTarget : next === `${this.paths.V3_ROOT}/${epubRole}`;
    }
    if (!root.startsWith(`${this.paths.V3_ARTIFACTS}/`)) return false;
    if (isAssetImportRoot(root)) return this.paths.isAssetImportCandidateMove(path, next, bookId);
    if (!isJsonStagingRoot(root)) return false;
    if (role === 'notes/proposed.md') return noteTarget;
    return (
      /^workspace\/states\/[a-zA-Z0-9_-]{1,128}\.json$/.test(role) ||
      /^library\/[^/]+\.epub$/.test(role)
    ) && next === `${this.paths.V3_ROOT}/${role}`;
  }

  captureEpubImportCandidate(
    from: string,
    to: string,
    context: OperationContext,
  ): ReturnType<NonNullable<VaultAdapter['captureEpubImportCandidate']>> {
    const stamp = { ...context };
    return this.run(context, [from, to], async () => {
      if (!this.epubCandidateRole(from) || !this.isPublicationPair(from, to, context.bookId)) {
        throw new VaultLookupError(securityRejected('invalid EPUB candidate slots'));
      }
      const rootPath = pathRoot(from);
      const lookup = (at: string) => this.vault.getAbstractFileByPath(at);
      const file = lookup(from);
      if (!isFile(file)) throw new VaultLookupError(createDomainError('missing'));
      const stat = { ...file.stat };
      const fromParent = from.slice(0, from.lastIndexOf('/'));
      const toParent = to.slice(0, to.lastIndexOf('/'));
      const parents = [
        [rootPath, lookup(rootPath)],
        [fromParent, lookup(fromParent)],
        [toParent, lookup(toParent)],
      ] as const;
      const importRecord = `${rootPath}/workspace/import.json`;
      const markerPath = this.paths.V3_MARKER;
      const records = [
        [markerPath, lookup(markerPath)],
        [importRecord, lookup(importRecord)],
      ] as const;

      const originalRoot = this.workingRoot(from);
      const originalLease = originalRoot && this.workingFileLeases.get(originalRoot)?.get(from);
      const selectedRoot = parents[0][1];
      const resumedLease = isFolder(selectedRoot)
        ? this.resumedEpubCreates.get(selectedRoot)?.get(from)
        : undefined;
      const fence = () => {
        if (
          stamp.signal.aborted || lookup(from) !== file ||
          !sameFileStat(file.stat, stat) || lookup(to) ||
          parents.some(([at, parent]) => !isFolder(parent) || lookup(at) !== parent) ||
          records.some(([at, record]) => !isFile(record) || lookup(at) !== record) ||
          (this.grantedWorkingRootNames.has(rootPath) && !originalRoot) ||
          (originalLease !== undefined && originalLease.file !== file) ||
          (resumedLease !== undefined && resumedLease.file !== file)
        ) {
          throw new VaultLookupError(createDomainError('conflict', { message: 'Selected EPUB publication inputs changed' }));
        }
      };
      fence();

      let spent = false;
      return {
        publish: async (ctx: OperationContext) => {
          if (
            spent || ctx.signal !== stamp.signal || ctx.generation !== stamp.generation ||
            ctx.operationId !== stamp.operationId || ctx.bookId !== stamp.bookId
          ) {
            return errorResult<WriteReceipt>(ctx.operationId, securityRejected('EPUB candidate selection is no longer current'));
          }
          spent = true;
          return this.renameBound(from, to, ctx, undefined, fence);
        },
      };
    });
  }

  rename(
    path: string,
    nextPath: string,
    context: OperationContext,
    onlyCreatedCandidate?: true,
    isCurrent?: () => boolean,
  ): Promise<Result<WriteReceipt>> {
    const checkScope = () => {
      if (isCurrent && (context.signal.aborted || !isCurrent())) throw new VaultLookupError(createDomainError("stale"));
    };
    if (onlyCreatedCandidate) {
      if (!this.isPublicationPair(path, nextPath, context.bookId)) {
        return Promise.resolve(errorResult(context.operationId, securityRejected('invalid publication slots')));
      }

      const fence = (): void => {
        const root = this.workingRoot(path);
        const file = this.vault.getAbstractFileByPath(path);
        const lease = root ? this.workingFileLeases.get(root)?.get(path) : undefined;
        const owner = root ? this.workingRootScopes.get(root) : undefined;
        const epubRole = this.epubCandidateRole(path);
        const owns = !!owner
          && (!!epubRole || (owner.bookId === context.bookId && owner.operationId === context.operationId))
          && isFile(file)
          && !!lease && !lease.dispatched
          && lease.operationId === context.operationId
          && lease.file === file
          && this.workingFiles.get(file) === lease;

        const selectedRootPath = epubRole ? pathRoot(path) : undefined;
        const selectedRoot = typeof selectedRootPath === 'string' ? this.vault.getAbstractFileByPath(selectedRootPath) : undefined;
        const ticket = selectedRoot && isFolder(selectedRoot)
          ? this.resumedEpubCreates.get(selectedRoot)?.get(path)
          : undefined;
        const ownsResumed = !!ticket
          && typeof selectedRootPath === 'string'
          && !this.grantedWorkingRootNames.has(selectedRootPath)
          && file === ticket.file
          && ticket.context.operationId === context.operationId
          && ticket.context.generation === context.generation
          && ticket.context.bookId === context.bookId
          && ticket.parent === this.vault.getAbstractFileByPath(path.slice(0, path.lastIndexOf('/')));

        if (context.signal.aborted || (!owns && !ownsResumed)) {
          throw new VaultLookupError(createDomainError('conflict', { message: 'Publication candidate is no longer owned' }));
        }
        checkScope();
      };

      return this.renameBound(path, nextPath, context, undefined, fence);
    }

    if ([path, nextPath].some((slot) => typeof slot === 'string' && statsSuffix(slot) !== undefined)) {
      return Promise.resolve(errorResult(
        context?.operationId,
        securityRejected('statistics role movement requires its frozen restore witness'),
      ));
    }

    const roles = ['library', 'notes', 'workspace/books', 'workspace/states', 'workspace/workspace.json'];
    const sourceRoot = artifactRootForPath(path);
    const targetRoot = artifactRootForPath(nextPath);
    const formalPublication = sourceRoot?.startsWith(`${this.paths.V3_ARTIFACTS}/`) && isJsonStagingRoot(sourceRoot) &&
      roles.some(role => path === `${sourceRoot}/${role}` && nextPath === `${this.paths.V3_ROOT}/${role}`);
    const heldRole = targetRoot?.startsWith(`${this.paths.V3_ARTIFACTS}/`) &&
      roles.some(role => path === `${this.paths.V3_ROOT}/${role}` &&
        (nextPath === `${targetRoot}/${role}` || nextPath === `${targetRoot}/reserved-empty/${role}`));
    if (formalPublication || heldRole) {
      return Promise.resolve(errorResult(
        context?.operationId,
        securityRejected('bootstrap role publication requires its frozen SDK object witness'),
      ));
    }

    return this.renameBound(path, nextPath, context, undefined, isCurrent ? checkScope : undefined);
  }

  private renameBound(
    path: string,
    nextPath: string,
    context: OperationContext,
    bootstrapFence?: () => void,
    candidateFence?: () => void,
  ): Promise<Result<WriteReceipt>> {
    const slots = [path, nextPath];
    if (slots.some((slot) => slot === this.paths.V3_ROOT || slot === `${this.paths.V3_ROOT}/workspace` || slot === this.paths.V3_ARTIFACTS)) {
      return Promise.resolve(errorResult(context?.operationId, securityRejected('stable workspace containers cannot be moved')));
    }

    const assetCandidate = slots.some(slot => typeof slot === 'string' && isAssetImportRoot(pathRoot(slot)));
    if (assetCandidate && !this.paths.isAssetImportCandidateMove(path, nextPath, context?.bookId)) {
      return Promise.resolve(errorResult(
        context?.operationId,
        securityRejected('only a book-scoped asset candidate may move to its canonical role'),
      ));
    }

    const protectedRoot = (slot: string): boolean => isBackupRoot(slot)
      || isPreservationRoot(slot) || isRestoreStageRoot(slot) || isRestoreActivationRoot(slot);
    if (slots.some((slot) => {
      if (typeof slot !== 'string') return false;
      return protectedRoot(pathRoot(slot));
    })) {
      return Promise.resolve(errorResult(
        context.operationId,
        securityRejected('backup, preservation and restore roots and members cannot be moved by the data adapter'),
      ));
    }

    return this.run(context, slots, async () => {
      await this.internalParents(path, context);
      await this.internalParents(nextPath, context);
      const file = this.vault.getAbstractFileByPath(path);
      if (!file || this.vault.getAbstractFileByPath(nextPath)) {
        throw new Error('V3 rename source missing or destination occupied');
      }
      if (isAssetImportRoot(pathRoot(path)) && (!isFile(file) || file.path !== path)) {
        throw new VaultLookupError(securityRejected('asset candidate is not the expected file'));
      }

      const root = this.workingRoot(nextPath);
      const evidence = root && isFile(file)
        ? await freezeWorkingCopyEvidence(nextPath, new Uint8Array(await this.vault.readBinary(file)))
        : undefined;
      if (file.path !== path || this.vault.getAbstractFileByPath(path) !== file || this.vault.getAbstractFileByPath(nextPath)) {
        throw new VaultLookupError(createDomainError('conflict', { message: 'rename identity changed before dispatch' }));
      }

      const targetRoot = artifactRootForPath(nextPath);
      const reserveEmpty = !!targetRoot && isJsonStagingRoot(targetRoot)
        && ['library', 'notes', 'workspace/books', 'workspace/states'].some((role) =>
          path === `${this.paths.V3_ROOT}/${role}` && nextPath === `${targetRoot}/reserved-empty/${role}`)
        && isFolder(file) && file.children.length === 0
        && !this.grantedWorkingRootNames.has(nextPath);
      if (reserveEmpty) {
        await this.desktopEmptyDirectories?.register(file, path);
        await this.desktopEmptyDirectories?.verifyRestoreCleanup(file, path);
        if (context.signal.aborted) {
          throw new VaultLookupError(createDomainError('cancelled'));
        }
        if (file.path !== path || this.vault.getAbstractFileByPath(path) !== file || this.vault.getAbstractFileByPath(nextPath) || !isFolder(file) || file.children.length !== 0) {
          throw new VaultLookupError(createDomainError('conflict', {
            message: 'rename identity or reserved empty target changed during registration',
          }));
        }
      }

      const folders: { node: TFolder; original: string }[] = [];
      if (bootstrapFence && isFolder(file)) {
        const statsMove = statsSuffix(path) === '' && statsSuffix(nextPath) === '';
        folders.push({ node: file, original: path });
        for (const { node, original } of folders) {
          if (statsMove) {
            const prefix = `${original}/`;
            for (const child of node.children.filter(isFolder)) {
              if (!child.path.startsWith(prefix) || child.path.slice(prefix.length).includes('/') ||
                  !isReadingStatsArtifactDirectory(child.path.slice(path.length + 1))) {
                throw new VaultLookupError(securityRejected('unrecognized statistics restore folder'));
              }
              folders.push({ node: child, original: child.path });
            }
          }
          await this.desktopEmptyDirectories?.register(node, original);
          await this.desktopEmptyDirectories?.verifyRestoreCleanup(node, original);
        }
      }

      // The SDK dispatch must follow both fences, after any yielding preflight.
      bootstrapFence?.();
      candidateFence?.();
      try {
        await this.vault.rename(file, nextPath);
      } finally {
        // Re-observe only: relocation records evidence after even a late error, never a second move.
        if (bootstrapFence && isFolder(file) && file.path === nextPath && this.vault.getAbstractFileByPath(nextPath) === file) {
          for (const { node, original } of folders) {
            const dest = `${nextPath}${original.slice(path.length)}`;
            if (node.path === dest && this.vault.getAbstractFileByPath(dest) === node) {
              await this.desktopEmptyDirectories?.relocate(node, original, dest, path);
            }
          }
        }
      }

      if (reserveEmpty && isFolder(file) && file.path === nextPath && this.vault.getAbstractFileByPath(nextPath) === file) {
        this.grantedWorkingRootNames.add(nextPath);
        this.workingDirectories.add(file);
        this.workingRootScopes.set(file, { operationId: context.operationId });
        if (!bootstrapFence) {
          await this.desktopEmptyDirectories?.relocate(file, path, nextPath);
        }
      }
      if (isFile(file)) {
        this.workingFiles.delete(file);
        if (root && evidence && file.path === nextPath && this.vault.getAbstractFileByPath(nextPath) === file
          && this.workingRoot(nextPath) === root) {
          this.rememberWorkingFile(file, root, context.operationId, evidence);
        }
      }
      return { path: nextPath };
    });
  }

  async delete(path: string, context: OperationContext): Promise<Result<WriteReceipt>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context.operationId, contextError);

    const pathError = this.paths.validateV3PhysicalPath(path);
    if (pathError) return errorResult(context.operationId, pathError);
    if (context.signal.aborted) return errorResult(context.operationId, createDomainError('cancelled'));

    return errorResult(context.operationId, unsupported('V3 deletion is not available in G2'));
  }

  removeEmptyTemporaryDirectory(
    path: string,
    context: OperationContext,
    isCurrent?: () => boolean,
  ): Promise<Result<WriteReceipt>> {
    return this.removeEmptyWorkingDirectory(path, context, undefined, undefined, isCurrent);
  }

  private removeEmptyWorkingDirectory(
    path: string,
    context: OperationContext,
    settledDirectory?: TFolder,
    nativeRemoved?: () => void,
    isCurrent?: () => boolean,
  ): Promise<Result<WriteReceipt>> {
    const validPath =
      typeof path === "string" &&
      (isEmptyWorkingCopyDirectory(path) ||
        (settledDirectory && isRestoreActivationRoot(path)));

    if (!validPath) {
      return Promise.resolve(
        errorResult(
          context?.operationId,
          securityRejected("Path is not an authorized empty working-copy directory"),
        ),
      );
    }

    return this.run(context, [path], async () => {
      if (typeof this.vault.adapter?.rmdir !== "function") {
        throw new VaultLookupError(unsupported("empty-only directory removal unavailable"));
      }

      const checkIdentity = (): void => {
        if (isCurrent && !isCurrent()) throw new VaultLookupError(createDomainError("stale"));
        // Cancellation wins over an identity conflict after the async registration check.
        if (context.signal.aborted) {
          throw new VaultLookupError(createDomainError("cancelled"));
        }
        if (
          !settledDirectory ||
          !this.workingDirectories.has(settledDirectory) ||
          settledDirectory.path !== path ||
          this.vault.getAbstractFileByPath(path) !== settledDirectory
        ) {
          throw new VaultLookupError(createDomainError("conflict", {
            message: "settled directory identity changed before desktop removal",
          }));
        }
      };

      if (settledDirectory) {
        await this.desktopEmptyDirectories?.verifyIfRegistered(settledDirectory, path);
        checkIdentity();
      }

      try {
        if (isCurrent && !isCurrent()) throw new VaultLookupError(createDomainError("stale"));
        await this.vault.adapter.rmdir(path, false);
      } catch (cause) {
        if (
          !isDesktopEmptyDirectoryError(cause) ||
          !this.desktopEmptyDirectories ||
          !settledDirectory
        ) {
          throw cause;
        }

        checkIdentity();
        await this.desktopEmptyDirectories.remove(settledDirectory, path, checkIdentity);
        // Do not mutate the host index: the caller separately observes reconciliation.
        nativeRemoved?.();
      }

      return { path };
    });
  }

  async removeSettledWorkingCopy(
    input: SettledWorkingCopyRemoval,
    context: OperationContext,
    isCurrent?: () => boolean,
  ): Promise<Result<WriteReceipt>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context.operationId, contextError);

    context = { ...context };
    const opId = context.operationId;

    let request: ReturnType<typeof captureWorkingCopyRequest>;
    try {
      request = captureWorkingCopyRequest(input);
    } catch {
      return errorResult(
        opId,
        securityRejected("invalid settled working-copy request"),
      );
    }

    const conflict = (message: string): Result<WriteReceipt> =>
      errorResult(opId, createDomainError("conflict", { message }));
    const partial = (message: string, cause: unknown): Result<WriteReceipt> =>
      errorResult(opId, createDomainError("partial", { message, cause }));
    const rejected = (message: string): Result<WriteReceipt> =>
      errorResult(opId, securityRejected(message));

    if (this.removingRoots.has(request.root)) {
      return conflict("A removal for this working-copy root is already in progress");
    }
    this.removingRoots.add(request.root);

    try {
      const initialInspection = await inspectWorkingCopy(this, request, context);
      if (!initialInspection.ok) return initialInspection;

      const root = this.workingRoot(request.root);
      if (!root) {
        return rejected("Working-copy root is not the original folder");
      }

      const rootScope = this.workingRootScopes.get(root);
      if (!rootScope ||
        (rootScope.bookId !== undefined && rootScope.bookId !== context.bookId) ||
        (request.kind !== "epub-import" && rootScope.operationId !== opId)) {
        return rejected("Working-copy root belongs to another operation or scope");
      }

      if (context.bookId) {
        const bookGuardPattern = this.paths.pattern(
          /^workspace\/(?:books|states)\/([^/]+)\.json$/,
        );
        for (const guard of request.guards ?? []) {
          const match = bookGuardPattern.exec(guard.path);
          if (match && match[1] !== context.bookId) {
            return rejected("A guard belongs to another book");
          }
        }
      }

      const bootstrapRetirement = isBootstrapRecordRetirement(request);
      if (request.kind === "json-replacement" && !bootstrapRetirement) {
        for (const file of request.files) {
          const relative = file.path.slice(request.root.length + 1, -".old".length);
          const canonical = `${this.paths.V3_ROOT}/${relative}`;
          if (!(request.guards ?? []).some(guard => guard.path === canonical)) {
            return rejected("Replacement backup has no target guard");
          }
        }
      }

      if (request.kind === "epub-import") {
        const names = [
          ...(request.files.length === 4 ? ["import-note.json"] : []),
          "import-source.json", "import.json", "import-settled.json",
        ];
        const ordered = names.map(name => `${request.root}/workspace/${name}`);
        const terminal = this.vault.getAbstractFileByPath(ordered.at(-1)!);
        if (request.files.length !== ordered.length ||
          request.files.some((file, index) => file.path !== ordered[index]) ||
          !isFile(terminal) || this.workingFiles.get(terminal)?.operationId !== opId) {
          return rejected("Import removal requires this settlement's terminal-last sequence");
        }
      }

      // Snapshot directories, files, and guards in the request's original order.
      const pinnedDirectories = request.directories.map(path => ({
        path,
        node: this.vault.getAbstractFileByPath(path),
      }));
      const pinnedFiles = request.files.map((evidence) => ({
        evidence,
        path: evidence.path,
        node: this.vault.getAbstractFileByPath(evidence.path),
      }));
      const pinnedGuards = (request.guards ?? []).map(guard => ({
        path: guard.path,
        node: this.vault.getAbstractFileByPath(guard.path),
      }));
      const markerPath = `${this.paths.V3_ROOT}/workspace/workspace.json`;
      if (!pinnedGuards.some(guard => guard.path === markerPath) ||
        (!bootstrapRetirement && pinnedGuards.length < 2)) {
        return rejected("Settled removal requires marker and canonical commit guards");
      }

      const guardsAreSame = () => pinnedGuards.every(({ path, node }) =>
        isFile(node) && node.path === path && this.vault.getAbstractFileByPath(path) === node);
      const directoriesAreSame = () => pinnedDirectories.every(({ path, node }) =>
        isFolder(node) && node.path === path && this.workingDirectories.has(node) &&
        this.vault.getAbstractFileByPath(path) === node) && this.workingRoot(request.root) === root;
      if (!directoriesAreSame()) return conflict("Working directory identity changed");

      const ownershipFor = (pinned: (typeof pinnedFiles)[number]) => {
        const node = pinned.node;
        if (!isFile(node)) return null;

        const owned = this.workingFiles.get(node);
        const lease = this.workingFileLeases.get(root)?.get(pinned.path);
        if (
          !owned ||
          owned.root !== root ||
          owned.file !== node ||
          owned.evidence.path !== pinned.evidence.path ||
          !lease ||
          lease !== owned ||
          lease.dispatched ||
          this.removalDispatched.has(node) ||
          (request.kind !== "epub-import" &&
            owned.operationId !== opId)
        ) {
          return null;
        }
        return { owned, lease };
      };

      let usedNativeRemoval = false;
      const observer = observeRetirement(this.vault, request.root, [
        ...pinnedDirectories.map(d => d.path), ...pinnedFiles.map(f => f.path), ...pinnedGuards.map(g => g.path),
      ]);
      try {
        for (const pinned of pinnedFiles) {
          if (!isFile(pinned.node)) return conflict("Working file missing");
          const ownership = ownershipFor(pinned);
          if (!ownership) {
            return rejected("A file is not an undispatched owned working-copy file");
          }

          const read = await this.read(pinned.evidence.path, context);
          if (!read.ok) return read;
          if (!(await matchesWorkingCopyEvidence(read.value, ownership.owned.evidence))) {
            return conflict("Working-copy file evidence no longer matches");
          }
        }

        for (let index = 0; index < pinnedFiles.length; index += 1) {
          const pinned = pinnedFiles[index];
          const inspection = await inspectWorkingCopy(
            this,
            { ...request, files: request.files.slice(index) },
            context,
          );
          if (!inspection.ok) return inspection;

          if (!guardsAreSame()) {
            return conflict("A guarded record changed before file removal");
          }
          if (!directoriesAreSame()) {
            return conflict("A pinned directory changed before file removal");
          }
          if (
            !isFile(pinned.node) ||
            pinned.node.path !== pinned.path ||
            this.vault.getAbstractFileByPath(pinned.path) !== pinned.node
          ) {
            return conflict("A target file changed before removal");
          }

          if (context.signal.aborted) {
            return errorResult(opId, createDomainError("cancelled"));
          }

          const lease = this.workingFileLeases.get(root)?.get(pinned.path);
          if (!lease || lease.file !== pinned.node || lease.dispatched || this.workingFiles.get(pinned.node) !== lease) {
            return conflict("File ownership or lease changed before removal");
          }

          if (isCurrent && !isCurrent()) return conflict("Workspace changed before file removal");
          observer.beforeRemoval(pinned.path, pinned.node);
          // Spend ownership before dispatch; a rejected SDK deletion is never retried.
          lease.dispatched = true;
          this.removalDispatched.add(pinned.node);
          this.workingFiles.delete(pinned.node);

          try {
            await this.vault.delete(pinned.node, false);
          } catch (cause) {
            let observation:
              | "absent"
              | "same-identity-present"
              | "replacement-present"
              | "unknown" = "unknown";
            try {
              const current = this.vault.getAbstractFileByPath(pinned.path);
              observation =
                current === null
                  ? "absent"
                  : current === pinned.node
                    ? "same-identity-present"
                    : "replacement-present";
            } catch {
              observation = "unknown";
            }
            return partial("File removal dispatch failed; no retry was attempted", {
              cause,
              observation,
            });
          }

          const remaining = this.vault.getAbstractFileByPath(pinned.path);
          if (remaining !== null) {
            return errorResult(opId, createDomainError("partial", {
              message: "settled removal left a same-name file; never adopted",
            }));
          }
        }

        const orderedDirectories = pinnedDirectories
          .map((directory, index) => ({ directory, index }))
          .sort(
            (left, right) =>
              right.directory.path.split("/").length -
                left.directory.path.split("/").length ||
              left.index - right.index,
          );

        for (const { directory } of orderedDirectories) {
          if (
            !isFolder(directory.node) ||
            this.vault.getAbstractFileByPath(directory.path) !== directory.node
          ) {
            return conflict("A pinned directory changed before removal");
          }

          observer.beforeRemoval(directory.path, directory.node);
          let nativeRemoved = false;
          const removal = await this.removeEmptyWorkingDirectory(
            directory.path,
            context,
            directory.node,
            () => {
              nativeRemoved = true;
            },
            () => observer.current() && (!isCurrent || isCurrent()),
          );
          if (!removal.ok) return removal;
          usedNativeRemoval ||= nativeRemoved;
        }

      } finally { observer.close(); }
      if (usedNativeRemoval) {
        const observation = await observeRemovedDirectoryIndexes(
          this.vault,
          pinnedDirectories,
        );
        if (observation.status !== "settled") {
          return partial("Native directory removal indexes did not settle", observation);
        }
      }

      return okResult(opId, { path: request.root });
    } catch (cause) {
      if (cause instanceof VaultLookupError) {
        return errorResult(opId, cause.domainError);
      }
      return errorResult(
        opId,
        createDomainError("failed", {
          message: "Settled working-copy removal failed",
          cause,
        }),
      );
    } finally {
      this.removingRoots.delete(request.root);
    }
  }

  async prepareCompletedWorkspaceRecoveryRetirement(
    input: CompletedWorkspaceRecoveryRetirement,
    context: OperationContext,
  ): Promise<Result<WorkspaceRecoveryRetirementLease>> {
    if (context?.bookId !== undefined) {
      return errorResult(
        context.operationId,
        securityRejected('Completed workspace recovery retirement is not book-scoped.'),
      );
    }

    const rootPath = input.root;
    const intentRaw = Uint8Array.from(input.intentRaw);
    const terminalRaw = Uint8Array.from(input.terminalRaw);
    const markerRaw = Uint8Array.from(input.markerRaw);
    const workspacePath = `${rootPath}/workspace`;
    const markerPath = `${this.paths.V3_ROOT}/workspace/workspace.json`;

    const fail = (
      code: 'conflict' | 'cancelled' | 'partial',
      message: string,
      cause?: unknown,
    ): never => {
      const error = createDomainError(code, {
        message,
        ...(cause === undefined ? {} : { cause }),
      });
      throw new VaultLookupError(error);
    };
    const conflict = (message: string, cause?: unknown): never =>
      fail('conflict', message, cause);
    const cancelled = (): never => {
      throw new VaultLookupError(createDomainError('cancelled'));
    };
    const partial = (message: string, cause?: unknown): never =>
      fail('partial', message, cause);
    const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => {
      if (left.length !== right.length) return false;
      for (let i = 0; i < left.length; i += 1) {
        if (left[i] !== right[i]) return false;
      }
      return true;
    };

    return this.run(
      context,
      [rootPath, workspacePath, markerPath],
      async () => {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        const intent = decodeBootstrapIntent(JSON.parse(decoder.decode(intentRaw)));
        const completion = decodeBootstrapCompletion(JSON.parse(decoder.decode(terminalRaw)), rootPath);
        const marker = validateWorkspaceMarkerV3(JSON.parse(decoder.decode(markerRaw)));

        if (!intent || intent.mode === 'empty' || intent.candidateRoot !== rootPath || !completion) {
          return conflict('Recovery intent or completion record is invalid.');
        }
        if (completion.operationId !== intent.operationId || completion.workspaceId !== intent.workspaceId ||
          completion.intentSha256 !== (await bootstrapHash(intentRaw))) {
          return conflict('The terminal record does not match the recovery intent.');
        }
        if (!marker.ok || marker.value.workspaceId !== intent.workspaceId ||
          (await bootstrapHash(markerRaw)) !== intent.target['workspace/workspace.json']?.digest) {
          return conflict('The workspace marker does not match the recovery intent.');
        }

        const pinFolder = (path: string) => {
          const node = this.vault.getAbstractFileByPath(path);
          if (!isFolder(node) || node.path !== path) {
            return conflict(`Expected the pinned folder at ${path}.`);
          }
          return { path, node };
        };

        const v3RootFolder = pinFolder(this.paths.V3_ROOT);
        const v3WorkspaceFolder = pinFolder(`${this.paths.V3_ROOT}/workspace`);
        const artifactsFolder = pinFolder(this.paths.V3_ARTIFACTS);
        const rootFolder = pinFolder(rootPath);
        const workspaceFolder = pinFolder(workspacePath);
        const folders = [
          v3RootFolder,
          v3WorkspaceFolder,
          artifactsFolder,
          rootFolder,
          workspaceFolder,
        ];

        if (
          this.grantedWorkingRootNames.has(rootPath) &&
          !this.workingDirectories.has(rootFolder.node)
        ) {
          conflict('A same-name folder is not the previously granted working root.');
        }

        const fileInputs = [
          { path: `${rootPath}/bootstrap.json`, raw: intentRaw },
          { path: `${rootPath}/settled.json`, raw: terminalRaw },
        ];
        const files = fileInputs.map(({ path, raw }) => {
          const node = this.vault.getAbstractFileByPath(path);
          if (!isFile(node) || node.path !== path || this.removalDispatched.has(node)) {
            return conflict(`Recovery file is unavailable or already spent at ${path}.`);
          }
          const existingLease = this.workingFileLeases.get(rootFolder.node)?.get(path);
          if (existingLease && existingLease.file !== node) {
            conflict(`A working-file lease at ${path} points to a replacement file.`);
          }
          return { path, raw, node };
        });

        const markerNode = this.vault.getAbstractFileByPath(markerPath);
        if (!isFile(markerNode)) {
          return conflict('The formal workspace marker is not a file at its pinned path.');
        }

        let released = false;
        let consumed = false;

        const stable = (start: number, operation: OperationContext): void => {
          if (released || operation.signal.aborted) {
            cancelled();
          }

          for (const folder of folders) {
            if (
              folder.node.path !== folder.path ||
              this.vault.getAbstractFileByPath(folder.path) !== folder.node
            ) {
              conflict(`A pinned folder changed at ${folder.path}.`);
            }
          }
          if (
            markerNode.path !== markerPath ||
            this.vault.getAbstractFileByPath(markerPath) !== markerNode
          ) {
            conflict('The pinned workspace marker changed.');
          }

          const remainingFiles = files.slice(start);
          const children = rootFolder.node.children;
          if (children.length !== remainingFiles.length + 1 ||
            new Set(children).size !== children.length || !children.includes(workspaceFolder.node)) {
            conflict('The working root contains changed, duplicate, or unexpected members.');
          }
          if (workspaceFolder.node.children.length !== 0) {
            conflict('The selected workspace folder is not empty.');
          }
          for (const file of remainingFiles) {
            if (
              file.node.path !== file.path ||
              this.vault.getAbstractFileByPath(file.path) !== file.node ||
              !rootFolder.node.children.includes(file.node)
            ) {
              conflict(`A remaining pinned recovery file changed at ${file.path}.`);
            }
          }
        };

        const inspect = async (
          start: number,
          operation: OperationContext,
        ): Promise<void> => {
          stable(start, operation);
          for (const folder of folders) {
            await this.desktopEmptyDirectories?.register(folder.node, folder.path);
            await this.desktopEmptyDirectories?.verifyRestoreCleanup(
              folder.node,
              folder.path,
            );
          }
          for (const file of files.slice(start)) {
            const current = new Uint8Array(await this.vault.readBinary(file.node));
            if (!sameBytes(current, file.raw)) {
              conflict(`Recovery file contents changed at ${file.path}.`);
            }
          }
          const currentMarker = new Uint8Array(await this.vault.readBinary(markerNode));
          if (!sameBytes(currentMarker, markerRaw)) {
            conflict('The formal workspace marker contents changed.');
          }
          stable(start, operation);
        };

        await inspect(0, context);

        return {
          release: () => {
            released = true;
          },
          retire: async (operation: OperationContext) => {
            const contextError = operationContextError(operation);
            if (contextError) {
              return errorResult(operation.operationId, contextError);
            }
            if (
              operation.bookId !== undefined ||
              consumed ||
              released
            ) {
              return errorResult(
                operation.operationId,
                securityRejected('Retirement requires an unused whole-workspace lease.'),
              );
            }

            // Consume synchronously, before the first await, so concurrent calls cannot reuse this lease.
            consumed = true;
            return this.run(operation, [rootPath], async () => {
              if (this.removingRoots.has(rootPath)) {
                conflict('Another retirement is already active for this working root.');
              }
              this.removingRoots.add(rootPath);

              const removedByNode: Array<{ path: string; node: typeof rootFolder.node }> = [];
              try {
                // Grant only the two pinned folders selected by this completed-workspace lease.
                this.workingDirectories.add(rootFolder.node);
                this.workingDirectories.add(workspaceFolder.node);

                const observer = observeRetirement(this.vault, rootPath, [workspacePath, markerPath, ...files.map(f => f.path)]);
                try {
                  for (let index = 0; index < files.length; index += 1) {
                    const file = files[index];
                    await inspect(index, operation);
                    if (this.removalDispatched.has(file.node)) {
                      conflict(`Removal was already dispatched for ${file.path}.`);
                    }
                    stable(index, operation);
                    observer.beforeRemoval(file.path, file.node);
                    this.removalDispatched.add(file.node);
                    try {
                      await this.vault.delete(file.node, false);
                    } catch (cause) {
                      partial(`Deleting ${file.path} failed after dispatch.`, cause);
                    }
                    if (this.vault.getAbstractFileByPath(file.path) !== null) {
                      conflict(`The recovery file remains indexed at ${file.path}.`);
                    }
                  }

                  for (const directory of [workspaceFolder, rootFolder]) {
                    observer.beforeRemoval(directory.path, directory.node);
                    const removed = await this.removeEmptyWorkingDirectory(
                      directory.path, operation, directory.node, () => removedByNode.push(directory), observer.current,
                    );
                    if (!removed.ok) throw new VaultLookupError(removed.error);
                  }

                } finally { observer.close(); }
                if (removedByNode.length > 0 &&
                  (await observeRemovedDirectoryIndexes(this.vault, [rootFolder, workspaceFolder])).status !== 'settled') {
                  partial('Removed directory indexes did not settle.');
                }
                return { path: rootPath };
              } finally {
                this.removingRoots.delete(rootPath);
              }
            });
          },
        };
      },
    );
  }

  async prepareCompletedAssetImportArtifacts(input: AssetImportArtifactRemoval, context: OperationContext): Promise<Result<AssetImportRetirementLease>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context?.operationId, contextError);
    const ctx = { ...context };
    let root: string, authorization: AssetImportArtifactRemoval['authorization'];
    let files: AssetImportArtifactRemoval['files'], raw: Uint8Array | undefined;
    try {
      root = input.root;
      authorization = input.authorization;
      files = input.files.map(({ path, byteSize, sha256 }) => ({ path, byteSize, sha256 }));
      if (input.terminalRaw) raw = Uint8Array.from(input.terminalRaw);
    } catch {
      return errorResult(ctx.operationId, securityRejected('Could not safely sample artifact input.'));
    }
    const proof = raw && decodeAssetImportCleanupTerminal(raw, root);
    if (!isInternalAssetImportRoot(root) || (authorization !== 'owned' && authorization !== 'selected') ||
      (raw ? !proof || !matchesAssetImportCleanupSuffix(proof, files) ||
        (ctx.bookId !== undefined && proof.bookId !== ctx.bookId) : files.length !== 0)) {
      return errorResult(ctx.operationId, securityRejected('Invalid completed asset-import selection.'));
    }
    const lookup = (p: string) => this.vault.getAbstractFileByPath(p);
    const fail = (message: string): never => { throw new VaultLookupError(createDomainError('conflict', { message })); };
    const assertRows = <T extends { path: string }>(actual: readonly T[], expected: readonly { path: string; kind: string }[],
      kind: (row: T) => string, label: string) => {
      if (actual.length !== expected.length || new Set(actual.map(row => row.path)).size !== expected.length ||
        actual.some(row => !expected.some(member => member.path === row.path && member.kind === kind(row)))) {
        fail(`${label} does not match expected paths and kinds.`);
      }
    };

    return this.run(ctx, [root], async () => {
      const rootFolder = lookup(root);
      if (!isFolder(rootFolder)) return fail('Root is not the indexed folder.');
      const parentPaths = [this.paths.V3_ROOT, `${this.paths.V3_ROOT}/workspace`, this.paths.V3_ARTIFACTS];
      const parents = parentPaths.map((path) => ({ path, node: lookup(path) }));
      const members = files.map(evidence => ({ path: evidence.path, evidence, node: lookup(evidence.path) }));
      const terminalPath = `${root}/${ASSET_IMPORT_CLEANUP_FILE}`, candidatePath = `${root}/candidate`;
      let terminalNode = lookup(terminalPath), candidate = lookup(candidatePath);
      const terminalEvidence = raw ? await freezeWorkingCopyEvidence(terminalPath, raw) : undefined;
      const initialOpId = ctx.operationId;
      let available = true;

      const stable = (op: OperationContext) => {
        if (op.signal.aborted) throw new VaultLookupError(createDomainError('cancelled'));
        if (rootFolder.path !== root || lookup(root) !== rootFolder) fail('Root identity changed.');
        for (const p of parents) if (!isFolder(p.node) || p.node.path !== p.path || lookup(p.path) !== p.node) fail('Pinned V3 parent changed.');
        if (authorization === 'owned') {
          const scope = this.workingRootScopes.get(rootFolder);
          if (!this.workingDirectories.has(rootFolder) || !scope || scope.operationId !== initialOpId || scope.operationId !== op.operationId || scope.bookId !== op.bookId) fail('Owned root scope changed.');
        }
        if (proof && op.bookId !== undefined && proof.bookId !== op.bookId) fail('Cleanup terminal book identity changed.');
      };
      const inspect = async (remaining: typeof members, op: OperationContext): Promise<void> => {
        stable(op);
        await this.desktopEmptyDirectories?.verifyRestoreCleanup(rootFolder, root);
        const listed = await this.list(root, op);
        if (!listed.ok) throw new VaultLookupError(listed.error);
        const expected = remaining.map((m) => ({ path: m.path, kind: 'file' }));
        if (terminalNode) expected.push({ path: terminalPath, kind: 'file' });
        if (candidate) expected.push({ path: candidatePath, kind: 'folder' });
        assertRows(listed.value, expected, row => row.kind, 'Root listing');
        if (candidate) {
          if (!isFolder(candidate) || candidate.path !== candidatePath || lookup(candidate.path) !== candidate || terminalNode || files.length !== 2) {
            return fail('Candidate identity or request shape is invalid.');
          }
          const contents = await this.list(candidate.path, op);
          if (!contents.ok) throw new VaultLookupError(contents.error);
          if (contents.value.length) fail('Candidate directory is not empty.');
          await this.desktopEmptyDirectories?.verifyRestoreCleanup(candidate, candidate.path);
          if (authorization === 'owned' && (!isFolder(candidate) || !this.workingDirectories.has(candidate))) fail('Owned candidate is not claimed.');
        }
        const checked = [...remaining, ...(terminalNode && terminalEvidence ? [{ path: terminalPath, node: terminalNode, evidence: terminalEvidence }] : [])];
        for (const x of checked) {
          if (!isFile(x.node) || x.node.path !== x.path || lookup(x.path) !== x.node || this.removalDispatched.has(x.node)) return fail('Pinned file changed or was already dispatched.');
          if (authorization === 'owned') {
            const lease = this.workingFiles.get(x.node);
            if (!lease || lease.root !== rootFolder || lease.operationId !== initialOpId || lease.dispatched || this.workingFileLeases.get(rootFolder)?.get(x.path) !== lease) fail('Owned file lease changed.');
            const r = await this.read(x.path, op);
            if (!r.ok) throw new VaultLookupError(r.error);
            if (!(await matchesWorkingCopyEvidence(r.value, lease!.evidence))) fail('Owned file evidence changed.');
          }
          const r = await this.read(x.path, op);
          if (!r.ok) throw new VaultLookupError(r.error);
          if (!(await matchesWorkingCopyEvidence(r.value, x.evidence))) fail('Requested file evidence changed.');
        }
        await this.desktopEmptyDirectories?.verifyRestoreCleanup(rootFolder, root);
        stable(op);
        if ((candidate && lookup(candidatePath) !== candidate) || lookup(terminalPath) !== terminalNode ||
          checked.some(m => !m.node || lookup(m.path) !== m.node || m.node.path !== m.path)) {
          fail('Pinned artifact object changed during inspection.');
        }
        // The DTO and bytes were observed before awaits. Check the live index again before dispatch.
        const children = rootFolder.children;
        assertRows(children, expected, n => isFolder(n) ? 'folder' : isFile(n) ? 'file' : 'unknown', 'Root children');
        if (candidate && (!isFolder(candidate) || candidate.children.length !== 0)) fail('Candidate is not the original empty folder.');
      };

      if (terminalNode && (!raw || !isFile(terminalNode))) fail('Unproven cleanup terminal exists.');
      if (authorization === 'selected') {
        await this.desktopEmptyDirectories?.register(rootFolder, root);
        if (candidate) await this.desktopEmptyDirectories?.register(candidate, candidatePath);
      }
      await inspect(members, ctx);

      return {
        release: () => { available = false; },
        retire: async (op: OperationContext) => {
          if (!available) return errorResult(op?.operationId, createDomainError('conflict', { message: 'Retirement lease is unavailable.' }));
          available = false;
          if (this.removingRoots.has(root)) return errorResult(op?.operationId, createDomainError('conflict', { message: 'Root is already being retired.' }));
          this.removingRoots.add(root);
          try {
            return await this.run(op, [root], async () => {
              const observer = observeRetirement(this.vault, root, [
                this.paths.V3_MARKER, terminalPath, candidatePath, ...members.map(f => f.path),
              ]);
              try {
                await inspect(members, op);
                if (authorization === 'selected') {
                  this.workingDirectories.add(rootFolder);
                  if (candidate && isFolder(candidate)) this.workingDirectories.add(candidate);
                }
                if (candidate) {
                  if (!isFolder(candidate)) return fail('Candidate directory unavailable.');
                  const exact = candidate;
                  observer.beforeRemoval(exact.path, exact);
                  const r = await this.removeEmptyWorkingDirectory(exact.path, op, exact, undefined, observer.current);
                  if (!r.ok) throw new VaultLookupError(r.error);
                  const observed = await observeRemovedDirectoryIndexes(this.vault, [{ path: candidatePath, node: exact }]);
                  if (observed.status !== 'settled') fail('Candidate removal did not settle exactly.');
                  candidate = null;
                  await inspect(members, op);
                }
                if (raw && !terminalNode) {
                  stable(op);
                  observer.beforeCreate(terminalPath);
                  const created = await this.vault.createBinary(terminalPath, raw.slice().buffer);
                  if (!isFile(created) || created.path !== terminalPath || lookup(terminalPath) !== created) return fail('Created terminal is not the indexed file.');
                  observer.confirmCreated(created);
                  terminalNode = created;
                  this.rememberWorkingFile(created, rootFolder, op.operationId, terminalEvidence!);
                }
                await inspect(members, op);
                const removals = [...members, ...(terminalNode && terminalEvidence ? [{ path: terminalPath, node: terminalNode, evidence: terminalEvidence }] : [])];
                for (let i = 0; i < removals.length; i++) {
                  await inspect(members.slice(Math.min(i, members.length)), op);
                  const x = removals[i];
                  if (!isFile(x.node) || lookup(x.path) !== x.node || this.removalDispatched.has(x.node)) return fail('File identity changed before delete.');
                  stable(op);
                  observer.beforeRemoval(x.path, x.node);
                  const lease = this.workingFiles.get(x.node);
                  if (lease) lease.dispatched = true;
                  this.removalDispatched.add(x.node);
                  this.workingFiles.delete(x.node);
                  try { await this.vault.delete(x.node, false); }
                  catch (cause) {
                    const found = lookup(x.path), observation = found === null ? 'absent' : found === x.node ? 'same-identity-present' : 'replacement-present';
                    throw new VaultLookupError(createDomainError('partial', { message: 'Artifact deletion failed.', cause: { cause, observation } }));
                  }
                  if (lookup(x.path) !== null) fail('Deleted path was replaced or remained indexed.');
                }
                terminalNode = null;
                await inspect([], op);
                observer.beforeRemoval(root, rootFolder);
                const removed = await this.removeEmptyWorkingDirectory(root, op, rootFolder, undefined, observer.current);
                if (!removed.ok) throw new VaultLookupError(removed.error);
              } finally { observer.close(); }
              const observed = await observeRemovedDirectoryIndexes(this.vault, [{ path: root, node: rootFolder }]);
              if (observed.status !== 'settled') fail('Root removal did not settle exactly.');
              return { path: root };
            });
          } finally { this.removingRoots.delete(root); }
        },
      };
    });
  }

  captureRestoreCleanupSelection(rootPath: string, context: OperationContext): ReturnType<NonNullable<VaultAdapter['captureRestoreCleanupSelection']>> {
    return this.run(context, [rootPath], async () => {
      if (context.bookId !== undefined || !isRestoreActivationRoot(rootPath)) {
        throw new VaultLookupError(securityRejected('invalid restore process selection'));
      }
      const root = this.vault.getAbstractFileByPath(rootPath);
      if (!isFolder(root) || root.path !== rootPath || root.children.length > 5) {
        throw new VaultLookupError(securityRejected('invalid restore process inventory'));
      }
      const paths = [this.workspaceRoot, `${this.workspaceRoot}/workspace`, this.paths.V3_ARTIFACTS, this.paths.V3_MARKER];
      const pins = paths.map((path) => ({ path, node: this.vault.getAbstractFileByPath(path) }));
      const slots = ['backup-manifest.json', 'marker.json', 'activation.json', 'settled.json', 'cleanup-complete.json'];
      const members = root.children.map(file => {
        if (!isFile(file) || !slots.some(name => file.path === `${rootPath}/${name}`)) {
          throw new VaultLookupError(securityRejected('unexpected restore process member'));
        }
        return { file, path: file.path, stat: { ...file.stat } };
      });
      const current = () => this.vault.getAbstractFileByPath(rootPath) === root &&
        pins.every(pin => this.vault.getAbstractFileByPath(pin.path) === pin.node) &&
        root.children.length === members.length && members.every(member =>
          member.file.path === member.path && root.children.includes(member.file) &&
          this.vault.getAbstractFileByPath(member.path) === member.file && sameFileStat(member.file.stat, member.stat));
      await this.desktopEmptyDirectories?.register(root, rootPath);
      await this.desktopEmptyDirectories?.verifyRestoreCleanup(root, rootPath);
      if (context.signal.aborted || !current()) throw new VaultLookupError(createDomainError('conflict', { message: 'restore selection changed during capture' }));
      return { current };
    });
  }

  async removeCompletedRestoreArtifacts(input: RestoreArtifactRemoval, context: OperationContext, isCurrent?: () => boolean): Promise<Result<WriteReceipt>> {
    const ce = operationContextError(context);
    if (ce) return errorResult(context?.operationId, ce);
    const ctx = { ...context };
    let root: string, authorization: RestoreArtifactRemoval['authorization'], files: RestoreArtifactRemoval['files'], raw: Uint8Array | undefined;
    try {
      root = input.root; authorization = input.authorization;
      files = input.files.map(({ path, byteSize, sha256 }) => ({ path, byteSize, sha256 }));
      raw = input.terminalRaw ? Uint8Array.from(input.terminalRaw) : undefined;
    } catch { return errorResult(ctx.operationId, securityRejected('invalid restore cleanup request')); }
    const reserved = typeof root === 'string' && /^ob-ebook-empty-[0-9a-f-]{36}$/i.test(artifactBasename(root));
    const proof = raw ? decodeRestoreCleanupTerminal(raw, root) : undefined;
    if ((!isRestoreActivationRoot(root) && !reserved) || (authorization !== 'owned' && authorization !== 'selected') ||
      ctx.bookId !== undefined || new Set(files.map(f => f.path)).size !== files.length ||
      files.some(f => !Number.isSafeInteger(f.byteSize) || f.byteSize < 0 || !/^[a-f0-9]{64}$/.test(f.sha256)) ||
      (reserved && (files.length || raw)) || (!reserved && (raw ? !proof || !matchesRestoreCleanupSuffix(proof, files) : files.length || authorization !== 'selected'))) {
      return errorResult(ctx.operationId, securityRejected('not a fixed completed restore cleanup'));
    }
    const conflict = (message: string): never => { throw new VaultLookupError(createDomainError('conflict', { message })); };
    if (this.removingRoots.has(root)) return errorResult(ctx.operationId, createDomainError('conflict', { message: 'restore cleanup already in flight' }));
    this.removingRoots.add(root);
    try {
      return await this.run(ctx, [root], async () => {
        const lookup = (p: string) => this.vault.getAbstractFileByPath(p);
        const rootFolder = lookup(root);
        if (!isFolder(rootFolder)) return conflict('restore cleanup root unavailable');
        if (authorization === 'owned') {
          const scope = this.workingRootScopes.get(rootFolder);
          if (!this.workingDirectories.has(rootFolder) || scope?.operationId !== ctx.operationId) conflict('restore root is not owned by this operation');
        } else {
          this.workingDirectories.add(rootFolder);
          await this.desktopEmptyDirectories?.register(rootFolder, root);
        }
        const members = files.map(evidence => ({ path: evidence.path, evidence, node: lookup(evidence.path) }));
        const terminalPath = reserved ? undefined : restoreCleanupPath(root);
        let terminalNode = terminalPath ? lookup(terminalPath) : null;
        const terminalEvidence = raw && terminalPath ? await freezeWorkingCopyEvidence(terminalPath, raw) : undefined;
        let dispatched = false;
        const stable = () => {
          if (!dispatched && isCurrent && !isCurrent()) conflict('restore process selection changed before dispatch');
          if (ctx.signal.aborted) throw new VaultLookupError(createDomainError('cancelled'));
          if (rootFolder.path !== root || lookup(root) !== rootFolder) conflict('restore root identity changed');
        };
        const fence = (remaining: typeof members) => {
          stable();
          const expected = [...remaining, ...(terminalNode && terminalPath ? [{ path: terminalPath, node: terminalNode }] : [])];
          if (rootFolder.children.length !== expected.length || new Set(rootFolder.children).size !== expected.length ||
            expected.some(x => !isFile(x.node) || x.node.path !== x.path || !rootFolder.children.includes(x.node) || lookup(x.path) !== x.node)) {
            conflict('restore process membership changed before dispatch');
          }
          if (ctx.signal.aborted) throw new VaultLookupError(createDomainError('cancelled'));
        };
        const inspect = async (remaining: typeof members) => {
          stable();
          await this.desktopEmptyDirectories?.verifyRestoreCleanup(rootFolder, root);
          const r = await this.list(root, ctx);
          if (!r.ok) throw new VaultLookupError(r.error);
          const expected = [...remaining.map(m => m.path), ...(terminalNode && terminalPath ? [terminalPath] : [])];
          if (r.value.length !== expected.length || new Set(r.value.map(entry => entry.path)).size !== expected.length ||
            r.value.some(entry => entry.kind !== 'file' || !expected.includes(entry.path))) {
            conflict('restore cleanup has unknown or changed members');
          }
          const checked = [...remaining, ...(terminalNode && terminalEvidence ? [{ path: terminalEvidence.path, node: terminalNode, evidence: terminalEvidence }] : [])];
          for (const x of checked) {
            if (!isFile(x.node) || x.node.path !== x.path || lookup(x.path) !== x.node || this.removalDispatched.has(x.node)) return conflict('restore file identity changed or deletion already dispatched');
            if (authorization === 'owned') {
              const l = this.workingFiles.get(x.node);
              if (!l || l.root !== rootFolder || l.operationId !== ctx.operationId || l.dispatched || this.workingFileLeases.get(rootFolder)?.get(x.path) !== l) conflict('no original restore file lease');
              const a = await this.read(x.path, ctx); if (!a.ok) throw new VaultLookupError(a.error);
              if (!(await matchesWorkingCopyEvidence(a.value, l!.evidence))) conflict('original restore bytes changed');
            }
            const b = await this.read(x.path, ctx); if (!b.ok) throw new VaultLookupError(b.error);
            if (!(await matchesWorkingCopyEvidence(b.value, x.evidence))) conflict('restore cleanup bytes changed');
          }
          await this.desktopEmptyDirectories?.verifyRestoreCleanup(rootFolder, root);
          stable();
          for (const x of checked) if (!x.node || lookup(x.path) !== x.node || x.node.path !== x.path) conflict('restore file replaced during inspection');
        };
        const observer = observeRetirement(this.vault, root, [
          this.paths.V3_MARKER, ...(terminalPath ? [terminalPath] : []), ...members.map(f => f.path),
        ]);
        try {
          await inspect(members);
          if (terminalPath && raw && !terminalNode) {
            fence(members); dispatched = true;
            observer.beforeCreate(terminalPath);
            const created = await this.vault.createBinary(terminalPath, raw.slice().buffer);
            if (!isFile(created) || created.path !== terminalPath || lookup(terminalPath) !== created) return conflict('cleanup terminal creation identity not confirmed');
            observer.confirmCreated(created);
            terminalNode = created;
            this.rememberWorkingFile(created, rootFolder, ctx.operationId, terminalEvidence!);
          }
          await inspect(members);
          const removals = [...members, ...(terminalNode && terminalEvidence ? [{ path: terminalEvidence.path, node: terminalNode, evidence: terminalEvidence }] : [])];
          for (let i = 0; i < removals.length; i++) {
            await inspect(members.slice(Math.min(i, members.length)));
            const x = removals[i];
            if (!isFile(x.node) || lookup(x.path) !== x.node || this.removalDispatched.has(x.node)) return conflict('restore deletion identity unavailable');
            fence(members.slice(Math.min(i, members.length))); dispatched = true;
            observer.beforeRemoval(x.path, x.node);
            const l = this.workingFiles.get(x.node); if (l) l.dispatched = true;
            this.removalDispatched.add(x.node); this.workingFiles.delete(x.node);
            try { await this.vault.delete(x.node, false); }
            catch (cause) {
              let observation: string = 'unknown';
              try { const seen = lookup(x.path); observation = seen === null ? 'absent' : seen === x.node ? 'same-identity-present' : 'replacement-present'; } catch { /* Preserve unknown when lookup fails. */ }
              throw new VaultLookupError(createDomainError('partial', { message: 'restore process deletion requires inspection', cause: { cause, observation } }));
            }
            if (lookup(x.path) !== null) conflict('restore deletion left a same-name object; never adopted');
          }
          terminalNode = null;
          await inspect([]); fence([]);
          observer.beforeRemoval(root, rootFolder);
          const removed = await this.removeEmptyWorkingDirectory(root, ctx, rootFolder, undefined, observer.current);
          if (!removed.ok) throw new VaultLookupError(removed.error);
        } finally { observer.close(); }
        const observed = await observeRemovedDirectoryIndexes(this.vault, [{ path: root, node: rootFolder }]);
        if (observed.status !== 'settled') throw new VaultLookupError(createDomainError('partial', { message: 'restore root index reconciliation remains unsettled', cause: observed }));
        return { path: root };
      });
    } finally { this.removingRoots.delete(root); }
  }

  // retireWorkingCopy is intentionally absent. SDK remove/process cannot compare-and-delete against
  // external sync writers; exposing it based solely on feature detection would destroy unproved bytes.
  cleanupTemporaryRoot(path: string, context: OperationContext): Promise<Result<WriteReceipt>> {
    // This compatibility port never accepts a general recursive-delete path.
    const generated = /^ob-ebook-(?:staging|empty)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!generated.test(path)) {
      return Promise.resolve(errorResult(context.operationId, securityRejected("not a generated temporary root")));
    }

    return this.run(context, [path], async () => {
      const root = this.vault.getAbstractFileByPath(path);
      if (!isFolder(root)) throw new Error(`temporary root unavailable for trash: ${path}`);
      await this.vault.trash(root, false);
      return { path };
    });
  }

  subscribe(listener: (change: VaultChange) => void, options?: { includeWorkspaceAncestors: boolean }): () => void {
    const refs: EventRef[] = [];
    const root = this.paths.V3_ROOT;
    const includeAncestors = options?.includeWorkspaceAncestors === true;
    const withinRoot = (path: string): boolean => path === root || path.startsWith(root + "/")
      || (includeAncestors && !!path && root.startsWith(path + "/"));

    const detach = () => {
      const errors: unknown[] = [];
      for (const ref of refs.splice(0)) {
        try { this.vault.offref(ref); } catch (cause) { errors.push(cause); }
      }
      if (errors.length) throw errors[0];
    };
    try {
      refs.push(this.vault.on("create", file => {
        if (!withinRoot(file.path)) return;
        const event: VaultChange = { kind: "create", path: file.path };
        this.createEvents.set(event, file);
        listener(event);
      }));
      refs.push(this.vault.on("modify", file => {
        if (withinRoot(file.path)) listener({ kind: "modify", path: file.path });
      }));
      refs.push(this.vault.on("rename", (file, oldPath) => {
        if (withinRoot(file.path) || withinRoot(oldPath)) {
          listener({ kind: "rename", path: file.path, previousPath: oldPath });
        }
      }));
      refs.push(this.vault.on("delete", file => {
        if (withinRoot(file.path)) listener({ kind: "delete", path: file.path });
      }));
    } catch (cause) {
      detach();
      throw cause;
    }
    return detach;
  }
}
