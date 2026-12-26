import { workspacePaths } from "./v3-paths";
import type { VaultAdapter } from "./adapter-contracts";
import { beginRestoreCleanupPreview, captureRestoreContinuationArtifacts, openRestoreActivationArtifacts, openRestoreStageArtifacts, RestoreArtifactFailure,
  retireSelectedRestoreProcess, settleSelectedRestoreArtifacts, type RestoreCleanupSnapshot } from "./workspace-artifacts-restore";
import { createDomainError, epubImagePointFromLocator, errorResult, isResult, isStableId, okResult, operationContextError, sameJsonValue, securityRejected, validateLocatorResolution, type DomainError, type OperationContext, type Result, type TypedEpubTextLocator } from "./contracts";
import { inspectRestoreActivationContents, inspectRestoreStageContents, validateBackupManifest, verifyBackupPackage, verifyRestoreStagePackage } from "./backup-package";
import type { PublicationService } from "./publication-contracts";
import type {
  ActivatedRestoreNew, BackupInventoryFile, BackupPackageReport, RestoreActivationInspection, RestoreActivationRecord,
  RestoreActivationRequest, RestoreContinuationPreview, RestoreLocatorCheck, RestoreNewPreview, RestoreNewRequest, StagedRestoreNew,
  CompletedRestoreCleanupRequest, CompletedRestoreCleanupResult,
} from "./reader-data-contracts";
import { freezeWorkingCopyEvidence } from "./working-copy-retirement";
import { decodeRestoreCleanupTerminal, matchesRestoreCleanupSuffix, RESTORE_PROCESS_FILES, RESTORE_CLEANUP_FILE, restoreCleanupPath, type RestoreFileFingerprint } from "./restore-cleanup";
import { decodeEpubLocatorV3, validateBookDocumentV3, validateReadingStateV3, validateWorkspaceMarkerV3 } from "./v3-models";
import { artifactBasename, isBackupRoot, isRestoreStageRoot, isRestoreActivationRoot, V3_ROOT } from "./v3-paths";
import { BOOTSTRAP_ROLES, captureBootstrapRoles, checkReadingStatsRoleVacancy, restoreReadingStatsRole, decodeBootstrapIntent, logicalEmptyBootstrapTarget, observeBootstrapPublication, type BootstrapIntent } from "./bootstrap-publication";
import { READING_STATS_ARTIFACT_PATH } from "./reading-stats-artifact";
import { inspectBootstrapResponsibilities } from "./bootstrap-responsibilities";
import { emitBackupProgress, type BackupProgressObserver } from "./backup-progress";
import { captureBackupSourceLocation, isBackupSourceId, isVerifiedBackupSource, type BackupSourceLocation, type VerifiedBackupSource } from "./backup-source";

interface RestoreNewDependencies {
  vault: VaultAdapter;
  publicationService?: PublicationService;
  newRestoreId?: () => string;
  newActivationId?: () => string;
  onProgress?: BackupProgressObserver;
}
const manifestPath = "backup-manifest.json";
const decoder = new TextDecoder("utf-8", { fatal: true });
class RestoreFailure extends Error {
  constructor(readonly error: DomainError) {
    super(error.message ?? error.code);
  }
}

function fail(error: DomainError): never {
  throw new RestoreFailure(error);
}

function stop(context: OperationContext): void {
  if (context.signal.aborted) fail(createDomainError('cancelled'));
}

function failure(cause: unknown): DomainError {
  if (cause instanceof RestoreFailure || cause instanceof RestoreArtifactFailure) {
    return cause.error;
  }
  return createDomainError('failed', {
    message: 'restore staging verification failed',
    cause,
  });
}

function admission(context: OperationContext): DomainError | null {
  const invalid = operationContextError(context);
  if (invalid) return invalid;
  return context.bookId !== undefined
    ? securityRejected('restore requires a whole-package context')
    : null;
}

/** A host pin only narrows a verified restore; it never supplies identity or write authority. */
function checkExpectedWorkspaceId(expectedWorkspaceId: unknown, actualWorkspaceId: string): void {
  if (expectedWorkspaceId === undefined) return;
  if (!isStableId(expectedWorkspaceId)) {
    fail(securityRejected('invalid expected restore workspace identity'));
  }
  if (expectedWorkspaceId !== actualWorkspaceId) {
    fail(createDomainError('conflict', {
      message: 'restore workspace identity does not match the expected workspace',
    }));
  }
}

async function checked<T>(pending: Promise<Result<T>>, context: OperationContext): Promise<T> {
  const result = await pending;
  stop(context);
  if (!isResult(result) || result.operationId !== context.operationId) {
    fail(securityRejected('invalid restore provider result or operation'));
  }
  if (!result.ok) fail(result.error);
  return result.value;
}

async function hash(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function read(
  vault: Pick<VaultAdapter, 'read'>,
  path: string,
  context: OperationContext,
): Promise<Uint8Array> {
  stop(context);
  const bytes = await checked(vault.read(path, context), context);
  if (!(bytes instanceof Uint8Array)) fail(securityRejected('invalid restore byte provider'));
  return Uint8Array.from(bytes);
}

function equal(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

async function member(
  vault: Pick<VaultAdapter, 'read'>,
  root: string,
  file: BackupInventoryFile,
  context: OperationContext,
): Promise<Uint8Array> {
  const bytes = await read(vault, `${root}/${file.path}`, context);
  if (bytes.length !== file.bytes || (await hash(bytes)) !== file.sha256) {
    fail(createDomainError('conflict', {
      message: 'restore member changed',
      cause: { path: file.path },
    }));
  }
  stop(context);
  return bytes;
}

function retained(root: string, phase: string, cause: unknown): DomainError {
  return createDomainError('partial', {
    message: 'Restore staging was not confirmed; the new folder is retained for inspection',
    userAction: 'repair',
    cause: { kind: 'restore-new-interrupted', root, phase, error: failure(cause) },
  });
}

/** Capture all descriptors before validation, without reading request properties. */
function captureRequest(
  value: unknown,
  validRoot: (v: unknown) => boolean,
): RestoreNewRequest | undefined {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;

    let root: unknown;
    let manifestSha256: unknown;
    let expectedWorkspaceId: unknown;
    const fields = Object.getOwnPropertyDescriptors(value);
    for (const key of Reflect.ownKeys(fields)) {
      if (key !== 'root' && key !== 'manifestSha256' && key !== 'expectedWorkspaceId') return undefined;
      const descriptor = fields[key];
      if (!descriptor || !descriptor.enumerable ||
          !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return undefined;
      if (key === 'root') root = descriptor.value;
      else if (key === 'manifestSha256') manifestSha256 = descriptor.value;
      else expectedWorkspaceId = descriptor.value;
    }

    if (typeof root !== 'string' || !validRoot(root)) return undefined;
    if (typeof manifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(manifestSha256)) return undefined;
    if (expectedWorkspaceId === undefined) return { root, manifestSha256 };
    if (!isStableId(expectedWorkspaceId)) return undefined;
    return { root, manifestSha256, expectedWorkspaceId };
  } catch {
    return undefined;
  }
}

export function captureRestoreNewRequest(value: unknown): RestoreNewRequest | undefined {
  return captureRequest(value, isBackupRoot);
}

export function captureRestoreActivationRequest(value: unknown): RestoreActivationRequest | undefined {
  return captureRequest(value, isRestoreStageRoot);
}

export function captureRestoreActivationSettlementRequest(value: unknown): RestoreActivationRequest | undefined {
  return captureRequest(value, isRestoreActivationRoot);
}

/** Eligibility is structural only: neither preview nor staging authorizes activation. */
export async function previewRestoreNew(
  vault: VaultAdapter,
  root: string,
  context: OperationContext,
  onProgress?: BackupProgressObserver,
): Promise<Result<RestoreNewPreview>> {
  const workspace = workspacePaths(vault);
  const invalid = admission(context);
  if (invalid) return errorResult(context?.operationId, invalid);
  context = { ...context };
  try {
    stop(context);
    const report = await checked(verifyBackupPackage(vault, root, context, onProgress), context);
    const blockers: RestoreNewPreview['blockers'] = report.manifest.profile === 'knowledge'
      ? ['knowledge-profile-is-not-a-restorable-workspace']
      : [];
    return okResult(context.operationId, {
      ...report,
      kind: 'restore-preview',
      canStage: !blockers.length,
      blockers,
      targetRoot: workspace.V3_ROOT,
    });
  } catch (cause) {
    return errorResult(context.operationId, failure(cause));
  }
}

type Location = Omit<RestoreLocatorCheck, 'status'> & { locator: TypedEpubTextLocator };

function location(bookId: string, kind: Location['kind'], persisted: unknown, id?: string): Location {
  const decoded = decodeEpubLocatorV3(persisted, kind === 'resume');
  if (!decoded.ok) fail(securityRejected('invalid persisted restore locator'));
  return { bookId, kind, ...(id === undefined ? {} : { id }), locator: decoded.value };
}

function check(item: Location, status: RestoreLocatorCheck['status']): RestoreLocatorCheck {
  const { bookId, kind, id } = item;
  return { bookId, kind, ...(id === undefined ? {} : { id }), status };
}

/** Read only manifest-selected staged members; no Store, reconcile, active-path open, or source fallback. */
async function locatorChecks(
  dependencies: RestoreNewDependencies,
  report: BackupPackageReport,
  context: OperationContext,
  vault: Pick<VaultAdapter, 'read'> = dependencies.vault,
): Promise<RestoreLocatorCheck[]> {
  const { publicationService: publication, onProgress } = dependencies;
  const books = report.manifest.files.filter(file => file.kind === 'workspace');
  const filesByPath = new Map(report.manifest.files.map(file => [file.path, file] as const));
  const checks: RestoreLocatorCheck[] = [];
  let completed = 0;

  const progress = () => emitBackupProgress(onProgress, {
    phase: 'locators',
    completed,
    total: books.length,
  });
  const settleBook = () => {
    completed += 1;
    progress();
  };
  const sameContext = (copy: OperationContext) =>
    copy.operationId === context.operationId &&
    copy.generation === context.generation &&
    copy.signal === context.signal &&
    copy.bookId === context.bookId;

  progress();
  for (const file of books) {
    const book = validateBookDocumentV3(JSON.parse(
      decoder.decode(await member(vault, report.root, file, context)),
    ));
    if (!book.ok) {
      fail(securityRejected('invalid staged book document'));
    }

    const document = book.value;
    const { bookId, source } = document;
    const locations: Location[] = [];
    for (const annotation of document.annotations) {
      locations.push(location(bookId, 'annotation', annotation.locator, annotation.annotationId));
    }
    for (const bookmark of document.bookmarks ?? []) {
      locations.push(location(bookId, 'bookmark', bookmark.locator, bookmark.bookmarkId));
    }

    const stateFile = filesByPath.get(`workspace/states/${bookId}.json`);
    if (stateFile === undefined) {
      fail(securityRejected('staged reading state missing'));
    }
    const state = validateReadingStateV3(JSON.parse(
      decoder.decode(await member(vault, report.root, stateFile, context)),
    ));
    if (!state.ok) {
      fail(securityRejected('invalid staged reading state'));
    }
    if (state.value.resume) {
      locations.push(location(bookId, 'resume', state.value.resume.locator));
    }

    const sourceFile = filesByPath.get(source.path);
    if (sourceFile === undefined) {
      checks.push({ bookId, kind: 'source', status: 'source-missing' });
      for (const item of locations) checks.push(check(item, 'source-missing'));
      settleBook();
      continue;
    }

    const bytes = await member(vault, report.root, sourceFile, context);
    if (bytes.length !== source.byteSize || (await hash(bytes)) !== source.sha256.toLowerCase()) {
      checks.push({ bookId, kind: 'source', status: 'source-changed' });
      for (const item of locations) checks.push(check(item, 'source-changed'));
      settleBook();
      continue;
    }

    if (publication?.resolveSourceLocators !== undefined && typeof publication.resolveSourceLocators !== 'function') {
      fail(securityRejected('invalid staged source locator capability'));
    }
    if (publication?.resolveSourceLocators) {
      const locators = locations.map(item => structuredClone(item.locator));
      const request = {
        source: { sourceId: bookId, format: 'epub' as const, relativePath: source.path },
        bytes: bytes.slice(),
        expectedSha256: source.sha256,
        expectedByteSize: source.byteSize,
        locators: structuredClone(locators),
      };
      const callContext = { ...context };
      const resolutions = await checked(publication.resolveSourceLocators(request, callContext), context);

      if (
        !sameContext(callContext) ||
        request.source.sourceId !== bookId ||
        request.source.format !== 'epub' ||
        request.source.relativePath !== source.path ||
        request.expectedSha256 !== source.sha256 ||
        request.expectedByteSize !== source.byteSize ||
        !equal(request.bytes, bytes) ||
        JSON.stringify(request.locators) !== JSON.stringify(locators)
      ) {
        fail(securityRejected('staged source locator provider changed its inputs'));
      }
      if (!Array.isArray(resolutions) || resolutions.length !== locators.length) {
        fail(securityRejected('invalid staged source locator result count'));
      }

      let sourceStatus: 'exact' | 'source-changed' | 'source-missing' = 'exact';
      for (const [index, item] of locations.entries()) {
        if (!Object.prototype.hasOwnProperty.call(resolutions, index)) {
          fail(securityRejected('invalid staged locator resolution'));
        }
        const validated = validateLocatorResolution(resolutions[index]);
        if (!validated.ok) {
          fail(securityRejected('invalid staged locator resolution'));
        }

        const resolution = validated.value;
        if (resolution.status === 'exact') {
          const locator = locators[index].payload;
          const proof = resolution.payload;
          const image = epubImagePointFromLocator(locator);
          const matchesPoint = () => image == null
            ? proof.image === undefined &&
              proof.start === locator.range.start &&
              proof.end === locator.range.end
            : proof.start === undefined &&
              proof.end === undefined &&
              sameJsonValue(proof.image, image);

          if (
            proof.href !== locator.href ||
            typeof proof.sectionIndex !== 'number' ||
            !Number.isSafeInteger(proof.sectionIndex) ||
            proof.sectionIndex < 0 ||
            !matchesPoint()
          ) {
            fail(securityRejected('staged locator exact proof does not match input order'));
          }
        }

        checks.push(check(item, resolution.status));
        if (resolution.status === 'source-changed') {
          sourceStatus = 'source-changed';
        } else if (resolution.status === 'source-missing' && sourceStatus !== 'source-changed') {
          sourceStatus = 'source-missing';
        }
      }
      checks.push({ bookId, kind: 'source', status: sourceStatus });
    } else {
      let sourceStatus: 'exact' | 'unavailable' = 'unavailable';
      if (publication?.inspectBytes !== undefined && typeof publication.inspectBytes !== 'function') {
        fail(securityRejected('invalid staged source inspection capability'));
      }
      if (publication?.inspectBytes) {

        const callBytes = bytes.slice();
        const callContext = { ...context };
        const metadata = await checked(publication.inspectBytes(callBytes, 'epub', callContext), context);
        if (
          metadata == null ||
          metadata.format !== 'epub' ||
          typeof metadata.title !== 'string' ||
          !Array.isArray(metadata.authors) ||
          metadata.authors.some(author => typeof author !== 'string') ||
          !equal(callBytes, bytes) ||
          !sameContext(callContext)
        ) {
          fail(securityRejected('invalid staged source inspection result'));
        }
        sourceStatus = 'exact';
      }

      checks.push({ bookId, kind: 'source', status: sourceStatus });
      for (const item of locations) checks.push(check(item, 'unavailable'));
    }

    stop(context);
    settleBook();
  }

  return checks;
}

export async function verifyStagedRestoreNew(
  dependencies: RestoreNewDependencies,
  root: string,
  context: OperationContext,
): Promise<Result<StagedRestoreNew>> {
  const rejected = admission(context);
  if (rejected) return errorResult(context?.operationId, rejected);

  const ctx = { ...context };
  const deps = { ...dependencies };

  try {
    stop(ctx);
    if (!isRestoreStageRoot(root)) {
      fail(securityRejected("invalid restore staging root"));
    }

    const original = await checked(
      verifyRestoreStagePackage(deps.vault, root, ctx, deps.onProgress),
      ctx,
    );
    if (original.manifest.profile === "knowledge") {
      fail(securityRejected("knowledge profile cannot be a staged workspace"));
    }

    const checks = await locatorChecks(deps, original, ctx);
    const fresh = await checked(
      verifyRestoreStagePackage(deps.vault, root, ctx, deps.onProgress),
      ctx,
    );
    if (
      fresh.manifestSha256 !== original.manifestSha256 ||
      fresh.inventory.observationDigest !== original.inventory.observationDigest
    ) {
      fail(createDomainError("conflict", {
        message: "restore stage changed during locator verification",
      }));
    }

    const blockers: StagedRestoreNew["activationBlockers"][number][] = [
      "awaiting-explicit-activation",
    ];
    for (const { kind, bookId, id, status } of checks) {
      if (status !== "exact") {
        blockers.push(`${kind}:${bookId}${id === undefined ? "" : `:${id}`}:${status}`);
      }
    }
    if (original.inventory.counts.books !== 0 && !deps.publicationService?.resolveSourceLocators) {
      blockers.push("locator-verification-unavailable");
    }

    return okResult<StagedRestoreNew>(ctx.operationId, {
      ...fresh,
      kind: "restore-staged",
      activated: false,
      identityPolicy: "pending",
      activationBlockers: blockers,
      locatorChecks: checks,
    });
  } catch (cause) {
    return errorResult(ctx.operationId, failure(cause));
  }
}

export async function stageRestoreNew(
  dependencies: RestoreNewDependencies,
  request: RestoreNewRequest,
  context: OperationContext,
): Promise<Result<StagedRestoreNew>> {
  const rejected = admission(context);
  if (rejected) return errorResult(context?.operationId, rejected);

  const captured = captureRestoreNewRequest(request);
  const ctx = { ...context };
  const deps = { ...dependencies };
  if (!captured) {
    return errorResult(ctx.operationId, securityRejected("invalid restore request"));
  }

  const { vault, onProgress } = deps;
  let artifacts: Exclude<ReturnType<typeof openRestoreStageArtifacts>, DomainError> | undefined;
  let phase: "verification" | "mkdir" | "members" | "manifest" = "verification";

  try {
    stop(ctx);
    const original = await checked(
      verifyBackupPackage(vault, captured.root, ctx, onProgress),
      ctx,
    );
    if (original.manifestSha256 !== captured.manifestSha256) {
      fail(createDomainError("conflict", {
        message: "restore confirmation manifest is stale",
      }));
    }

    const { manifest } = original;
    if (manifest.profile === "knowledge") {
      fail(securityRejected("knowledge profile cannot stage a workspace"));
    }
    checkExpectedWorkspaceId(captured.expectedWorkspaceId, manifest.workspaceId);

    const sourceManifestPath = `${captured.root}/${manifestPath}`;
    const originalManifestBytes = await read(vault, sourceManifestPath, ctx);
    if ((await hash(originalManifestBytes)) !== captured.manifestSha256) {
      fail(createDomainError("conflict", {
        message: "backup manifest changed before restore capture",
      }));
    }

    const id = (deps.newRestoreId ?? (() => crypto.randomUUID()))();
    const files = manifest.files;
    const stage = openRestoreStageArtifacts(vault, id, files.map(file => file.path), ctx);
    if ("code" in stage) {
      fail(securityRejected("invalid restore staging identity", stage));
    }

    artifacts = stage;
    const destination = stage.root;
    phase = "mkdir";
    await stage.prepare();

    phase = "members";
    const total = files.length;
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    let completed = 0;
    let copiedBytes = 0;
    emitBackupProgress(onProgress, {
      phase: "copying", completed, total, bytes: copiedBytes, totalBytes,
    });

    for (const file of files) {
      const bytes = await member(vault, captured.root, file, ctx);
      await stage.copyMember(file.path, bytes);
      await member(vault, destination, file, ctx);
      completed += 1;
      copiedBytes += file.bytes;
      emitBackupProgress(onProgress, {
        phase: "copying", completed, total, bytes: copiedBytes, totalBytes,
      });
    }

    phase = "verification";
    emitBackupProgress(onProgress, { phase: "checking-source" });
    const fresh = await checked(
      verifyBackupPackage(vault, captured.root, ctx, onProgress),
      ctx,
    );
    const sourceUnchanged =
      fresh.manifestSha256 === captured.manifestSha256 &&
      fresh.inventory.observationDigest === original.inventory.observationDigest &&
      equal(await read(vault, sourceManifestPath, ctx), originalManifestBytes);
    if (!sourceUnchanged) {
      fail(createDomainError("conflict", {
        message: "backup changed during restore capture",
      }));
    }

    await checked(
      inspectRestoreStageContents(vault, destination, manifest, ctx, onProgress),
      ctx,
    );
    stop(ctx);

    phase = "manifest";
    emitBackupProgress(onProgress, { phase: "settling" });
    const verified = await stage.handoff(
      originalManifestBytes,
      settlementContext => verifyStagedRestoreNew(deps, destination, settlementContext),
    );
    if (verified.manifestSha256 !== captured.manifestSha256) {
      fail(createDomainError("conflict", {
        message: "staged provenance differs from the confirmed backup",
      }));
    }

    return okResult(ctx.operationId, verified);
  } catch (cause) {
    return errorResult(
      ctx.operationId,
      artifacts?.dispatched ? retained(artifacts.root, phase, cause) : failure(cause),
    );
  }
}

interface ActivationIntent {
  kind: "restore-activation";
  version: 1 | 2 | 3;
  /** v3 is marker-last role publication; v1/v2 retain their explicit legacy settlement rules. */
  roles?: BootstrapIntent;
  /** v1: retained full stage; v2: ephemeral selected-source identity, never a Vault path. */
  stageRoot: string;
  source?: BackupSourceLocation;
  manifestSha256: string;
  workspaceId: string;
  candidateRoot: string;
  retainedEmptyRoot: string;
  inventoryDigest: string;
}
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
function exactKeys(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

function activationIntent(value: unknown, root: string): ActivationIntent | undefined {
  const basename = artifactBasename(root);
  const suffix = basename.slice('ob-ebook-restore-activation-'.length);
  if (value === null || typeof value !== 'object') return undefined;

  const version = (value as { version?: unknown }).version;
  if (version !== 1 && version !== 2 && version !== 3) return undefined;

  const baseKeys = [
    'kind', 'version', 'stageRoot', 'manifestSha256', 'workspaceId',
    'candidateRoot', 'retainedEmptyRoot', 'inventoryDigest',
  ];
  if (!isRestoreActivationRoot(root)) return undefined;
  const direct = version === 2 || (version === 3 && Object.hasOwn(value, 'source'));
  const keys = version === 3 ? [...baseKeys, 'roles'] : baseKeys;
  if (
    !exactKeys(value, direct ? [...keys, 'source'] : keys) ||
    value.kind !== 'restore-activation' ||
    !digest(value.manifestSha256) ||
    !digest(value.inventoryDigest) ||
    typeof value.workspaceId !== 'string' ||
    !isStableId(value.workspaceId) ||
    typeof value.stageRoot !== 'string'
  ) return undefined;

  if (direct) {
    if (!isBackupSourceId(value.stageRoot) || !captureBackupSourceLocation(value.source)) {
      return undefined;
    }
  } else if (!isRestoreStageRoot(value.stageRoot)) {
    return undefined;
  }

  if (version === 3) {
    const roles = decodeBootstrapIntent(value.roles, true);
    const prefix = root.slice(0, root.length - basename.length);
    if (
      !roles ||
      roles.mode !== 'empty' ||
      roles.candidateRoot !== `${prefix}ob-ebook-staging-${suffix}` ||
      roles.operationId !== suffix ||
      roles.workspaceId !== value.workspaceId ||
      value.candidateRoot !== roles.candidateRoot ||
      value.retainedEmptyRoot !== `${roles.candidateRoot}/reserved-empty`
    ) return undefined;

    return { ...value, roles } as unknown as ActivationIntent;
  }

  if (
    value.candidateRoot !== `ob-ebook-staging-${suffix}` ||
    value.retainedEmptyRoot !== `ob-ebook-empty-${suffix}`
  ) return undefined;

  return value as unknown as ActivationIntent;
}

function validSettlement(value: unknown, intentSha256: string): boolean {
  return (
    exactKeys(value, ['kind', 'version', 'intentSha256']) &&
    value.kind === 'restore-activation-settled' &&
    value.version === 1 &&
    value.intentSha256 === intentSha256
  );
}

/** Completion and retirement eligibility are deliberately separate: old provenance is not live authority. */
async function inspectRestoreRecord(
  vault: VaultAdapter,
  root: string,
  context: OperationContext,
  forCleanup = true,
): Promise<RestoreCleanupSnapshot> {
  const inventory = await checked(vault.list(root, context), context);
  if (!Array.isArray(inventory)) {
    return fail(securityRejected("invalid restore process inventory"));
  }

  type Raw = Awaited<ReturnType<typeof read>>;
  const record: RestoreActivationRecord = { root, status: "invalid" };
  const files: RestoreFileFingerprint[] = [];
  let terminalRaw: Raw | undefined;
  const digest = () =>
    hash(encode({ root, files, terminal: terminalRaw ? [...terminalRaw] : null }));

  if (inventory.length === 0) {
    return forCleanup ? { files, evidenceDigest: await digest() } : { files };
  }

  const pathFor = (name: string) => `${root}/${name}`;
  const knownPaths = new Set(
    [...RESTORE_PROCESS_FILES, RESTORE_CLEANUP_FILE].map(pathFor),
  );
  const paths = new Set<string>();
  let reason: RestoreActivationRecord["cleanupReason"];

  const ownDataValue = (
    descriptors: Record<string, PropertyDescriptor>,
    name: string,
  ): unknown => {
    if (!Object.prototype.hasOwnProperty.call(descriptors, name)) return undefined;
    const descriptor = descriptors[name];
    return descriptor && Object.prototype.hasOwnProperty.call(descriptor, "value")
      ? descriptor.value
      : undefined;
  };

  for (const entry of inventory) {
    if (entry === null || typeof entry !== "object") {
      reason ??= "unknown-or-duplicate-members";
      continue;
    }

    const descriptors = Object.getOwnPropertyDescriptors(entry);
    const path = ownDataValue(descriptors, "path");
    const kind = ownDataValue(descriptors, "kind");
    if (typeof path !== "string") {
      reason ??= "unknown-or-duplicate-members";
      continue;
    }
    if (!knownPaths.has(path) || kind !== "file" || paths.has(path)) {
      reason ??= "unknown-or-duplicate-members";
    }
    paths.add(path);
  }

  const cached = new Map<string, Raw>();
  const maybe = async (name: string): Promise<Raw | undefined> => {
    const path = pathFor(name);
    if (!paths.has(path)) return undefined;
    try {
      const raw = await read(vault, path, context);
      cached.set(name, raw);
      return raw;
    } catch {
      stop(context);
      return undefined;
    }
  };

  const activationRaw = await maybe("activation.json");
  const settledRaw = await maybe("settled.json");
  let intent: ReturnType<typeof activationIntent> | undefined;
  let completed = false;

  if (activationRaw !== undefined) {
    try {
      intent = activationIntent(JSON.parse(decoder.decode(activationRaw)), root);
      if (intent) {
        record.status = "pending";
        record.stageRoot = intent.stageRoot;
        record.workspaceId = intent.workspaceId;
        if (settledRaw !== undefined) {
          completed = validSettlement(
            JSON.parse(decoder.decode(settledRaw)),
            await hash(activationRaw),
          );
        }
      }
    } catch {
      stop(context);
    }
  }

  terminalRaw = await maybe(RESTORE_CLEANUP_FILE);
  const terminal =
    terminalRaw === undefined
      ? undefined
      : decodeRestoreCleanupTerminal(terminalRaw, root);

  if (!completed && !terminal) {
    if (intent?.version === 3 && intent.roles) {
      const observed = await observeBootstrapPublication(vault, intent.roles, context);
      record.continuable = false;
      if (observed.ok && !observed.value.complete) {
        try {
          await roleTargetReport({ vault }, root, intent, context);
          record.continuable = true;
        } catch {
          stop(context);
        }
      }
    }
    return { record, files };
  }

  record.status = "settled";
  if (paths.has(restoreCleanupPath(root)) && !terminal) {
    reason ??= "cleanup-terminal-unconfirmed";
  }

  if (terminal) {
    for (const [name, raw] of [
      ["activation.json", activationRaw],
      ["settled.json", settledRaw],
    ] as const) {
      if (raw === undefined) continue;
      const path = pathFor(name);
      const fingerprint = terminal.files.find((file) => file.path === path);
      if (
        !fingerprint ||
        fingerprint.byteSize !== raw.length ||
        fingerprint.sha256 !== (await hash(raw))
      ) {
        reason ??= "conflicting-completion-proofs";
      }
    }
  }

  if (!forCleanup) {
    if (reason !== undefined) record.cleanupReason = reason;
    return { record, files };
  }

  const expectedPaths = terminal
    ? terminal.files.map((file) => file.path)
    : (intent && intent.version >= 2
        ? RESTORE_PROCESS_FILES
        : RESTORE_PROCESS_FILES.slice(2)
      ).map(pathFor);

  for (const name of RESTORE_PROCESS_FILES) {
    const path = pathFor(name);
    if (!paths.has(path)) continue;
    if (!expectedPaths.includes(path)) {
      reason ??= "unexpected-process-member";
      continue;
    }

    const raw = cached.get(name) ?? (await maybe(name));
    if (raw === undefined) {
      reason ??= "process-member-unreadable";
      continue;
    }

    const { byteSize, sha256 } = await freezeWorkingCopyEvidence(path, raw);
    files.push({ path, byteSize, sha256 });
  }

  if (
    terminal
      ? !matchesRestoreCleanupSuffix(terminal, files)
      : files.length !== expectedPaths.length
  ) {
    reason ??= "changed-or-incomplete-process-members";
  }

  if (!terminal && intent && intent.version >= 2 && files.length === 4) {
    const manifestRaw = cached.get(manifestPath)!;
    const markerRaw = cached.get("marker.json")!;

    try {
      const manifest = validateBackupManifest(JSON.parse(decoder.decode(manifestRaw)));
      const marker = manifest?.files.find((file) => file.path === "workspace/workspace.json");
      if (
        !manifest ||
        (await hash(manifestRaw)) !== intent.manifestSha256 ||
        manifest.workspaceId !== intent.workspaceId ||
        !marker ||
        markerRaw.length !== marker.bytes ||
        (await hash(markerRaw)) !== marker.sha256
      ) {
        reason ??= "changed-process-provenance";
      }
    } catch {
      stop(context);
      reason ??= "invalid-process-provenance";
    }
  }

  const snapshot: RestoreCleanupSnapshot = {
    record,
    files,
    ...(terminalRaw === undefined ? {} : { terminalRaw }),
  };

  if (reason !== undefined) {
    record.cleanupReason = reason;
    return snapshot;
  }

  return { ...snapshot, evidenceDigest: await digest() };
}

export function captureCompletedRestoreCleanupRequest(
  value: unknown,
): CompletedRestoreCleanupRequest | undefined {
  try {
    if (!exactKeys(value, ['root', 'evidenceDigest'])) return undefined;
    const fields = Object.getOwnPropertyDescriptors(value);
    const rootDescriptor = fields.root;
    const digestDescriptor = fields.evidenceDigest;
    if (
      !rootDescriptor?.enumerable || !Object.hasOwn(rootDescriptor, 'value') ||
      !digestDescriptor?.enumerable || !Object.hasOwn(digestDescriptor, 'value')
    ) return undefined;

    const root: unknown = rootDescriptor.value;
    const evidenceDigest: unknown = digestDescriptor.value;
    if (
      typeof root !== 'string' || !isRestoreActivationRoot(root) ||
      typeof evidenceDigest !== 'string' || !digest(evidenceDigest)
    ) return undefined;

    return { root, evidenceDigest };
  } catch {
    return undefined;
  }
}

/** Only the caller's explicit selection may establish a new cleanup scope for an old completed root. */
export async function finishCompletedRestore(
  dependencies: RestoreNewDependencies,
  request: CompletedRestoreCleanupRequest,
  context: OperationContext,
): Promise<Result<CompletedRestoreCleanupResult>> {
  const invalid = admission(context);
  const captured = captureCompletedRestoreCleanupRequest(request);
  if (invalid || !captured) {
    return errorResult(
      context?.operationId,
      invalid ?? securityRejected('invalid selected restore cleanup'),
    );
  }

  context = { ...context };
  try {
    const vault = dependencies.vault;
    const cleanup = await retireSelectedRestoreProcess(
      vault,
      captured,
      context,
      (root, operation) => inspectRestoreRecord(vault, root, operation),
    );
    return okResult(context.operationId, {
      kind: 'restore-cleanup',
      root: captured.root,
      cleanup,
    });
  } catch (cause) {
    return errorResult(context.operationId, failure(cause));
  }
}

/** Startup inspection is read-only. Completed process records are not permanent identity/history authority. */
export async function inspectRestoreActivations(
  vault: VaultAdapter,
  context: OperationContext,
  forCleanup = false,
): Promise<Result<RestoreActivationInspection>> {
  const denied = admission(context);
  if (denied) return errorResult(context?.operationId, denied);
  context = { ...context };

  try {
    stop(context);
    if (!vault.listRestoreActivationRoots) {
      fail(createDomainError('unsupported', {
        message: 'restore activation evidence discovery unavailable',
      }));
    }

    const captureCleanup = forCleanup ? beginRestoreCleanupPreview(vault) : undefined;
    const list = await checked(vault.listRestoreActivationRoots(context), context);
    if (!Array.isArray(list) || Object.getPrototypeOf(list) !== Array.prototype || list.length > 200) {
      fail(securityRejected('invalid or excessive restore activation evidence discovery'));
    }

    const slots = Object.getOwnPropertyDescriptors(list);
    const captured: { path: string; kind: 'file' | 'folder' }[] = [];
    const basenames = new Set<string>();
    for (let index = 0; index < list.length; index++) {
      const slot = Object.hasOwn(slots, index) ? slots[index] : undefined;
      if (!slot?.enumerable || !Object.hasOwn(slot, 'value')) {
        fail(securityRejected('invalid restore evidence discovery array'));
      }

      const entry: unknown = slot.value;
      const descriptors = entry !== null && typeof entry === 'object'
        ? Object.getOwnPropertyDescriptors(entry)
        : undefined;
      const pathDescriptor = descriptors && Object.hasOwn(descriptors, 'path')
        ? descriptors.path
        : undefined;
      const kindDescriptor = descriptors && Object.hasOwn(descriptors, 'kind')
        ? descriptors.kind
        : undefined;
      if (
        !pathDescriptor?.enumerable || !Object.hasOwn(pathDescriptor, 'value') ||
        !kindDescriptor?.enumerable || !Object.hasOwn(kindDescriptor, 'value')
      ) {
        fail(securityRejected('ambiguous restore activation evidence discovery'));
      }

      const path: unknown = pathDescriptor.value;
      const kind: unknown = kindDescriptor.value;
      if (
        typeof path !== 'string' || !isRestoreActivationRoot(path) ||
        (kind !== 'file' && kind !== 'folder')
      ) {
        fail(securityRejected('ambiguous restore activation evidence discovery'));
      }
      const key = artifactBasename(path).toLowerCase();
      if (basenames.has(key)) {
        fail(securityRejected('ambiguous restore activation evidence discovery'));
      }
      basenames.add(key);
      captured.push({ path, kind });
    }

    const records: RestoreActivationRecord[] = [];
    const emptyRoots: CompletedRestoreCleanupRequest[] = [];
    for (const { path, kind } of captured) {
      if (kind === 'file') {
        records.push({ root: path, status: 'invalid' });
        continue;
      }

      try {
        const issueCleanup = await captureCleanup?.(path, context);
        const { record, evidenceDigest } = await inspectRestoreRecord(vault, path, context, forCleanup);
        const selection = evidenceDigest ? await issueCleanup?.(evidenceDigest) : undefined;
        if (record) {
          if (selection) record.cleanupRequest = selection;
          records.push(record);
        } else if (selection) {
          emptyRoots.push(selection);
        }
      } catch {
        stop(context);
        records.push({ root: path, status: 'invalid' });
      }
    }

    const dto: RestoreActivationInspection = {
      kind: 'restore-activation-inspection',
      blocked: records.some((record) => record.status !== 'settled'),
      records,
      ...(emptyRoots.length ? { emptyRoots } : {}),
    };
    return okResult(context.operationId, dto);
  } catch (cause) {
    return errorResult(context.operationId, failure(cause));
  }
}

async function emptyRestoreTarget(vault: VaultAdapter, context: OperationContext) {
  const report = await checked(logicalEmptyBootstrapTarget(vault, context), context);
  await checked(checkReadingStatsRoleVacancy(vault, context), context);
  return report;
}

type ActivationArtifacts = Exclude<ReturnType<typeof openRestoreActivationArtifacts>, DomainError>;

/** Both inputs share publication, not source validation or selection authority. */
async function publishPreparedRestore(
  dependencies: RestoreNewDependencies,
  report: BackupPackageReport,
  artifacts: ActivationArtifacts,
  sourceRoot: string,
  checks: readonly RestoreLocatorCheck[],
  manifestRaw: Uint8Array,
  markerRaw: Uint8Array,
  context: OperationContext,
  source?: BackupSourceLocation,
): Promise<ActivatedRestoreNew> {
  const { vault } = dependencies;
  const { V3_ROOT: root } = workspacePaths(vault);
  const { candidateRoot, evidenceRoot } = artifacts;
  const { manifest, manifestSha256 } = report;
  const { workspaceId } = manifest;
  const marker = manifest.files.find((file) => file.path === 'workspace/workspace.json');

  if (
    (await hash(manifestRaw)) !== manifestSha256 ||
    !marker ||
    markerRaw.length !== marker.bytes ||
    (await hash(markerRaw)) !== marker.sha256
  ) {
    fail(createDomainError('conflict', { message: 'restore publication provenance changed' }));
  }

  const candidate = await checked(
    inspectRestoreActivationContents(vault, candidateRoot, manifest, context),
    context,
  );
  const initial = await emptyRestoreTarget(vault, context);
  const target = await checked(captureBootstrapRoles(vault, candidateRoot, context), context);
  const readingStats = await restoreReadingStatsRole(manifest.files);
  const operationId = artifactBasename(candidateRoot).slice('ob-ebook-staging-'.length);
  const roles: BootstrapIntent = {
    kind: 'workspace-role-publication',
    version: 2,
    operationId,
    mode: 'empty',
    workspaceId,
    candidateRoot,
    initial,
    target,
    readingStats,
  };
  const intent: ActivationIntent = {
    kind: 'restore-activation',
    version: 3,
    stageRoot: sourceRoot,
    ...(source ? { source } : {}),
    manifestSha256,
    workspaceId,
    candidateRoot,
    retainedEmptyRoot: candidateRoot + '/reserved-empty',
    inventoryDigest: candidate.observationDigest,
    roles,
  };

  await artifacts.publish(roles, { intentRaw: encode(intent), manifestRaw, markerRaw }, async () => {
    await checked(inspectBootstrapResponsibilities(vault, context, candidateRoot), context);
    const inspection = await checked(inspectRestoreActivations(vault, context), context);
    if (
      inspection.records.some((record) => record.root !== evidenceRoot && record.status !== 'settled')
    ) {
      fail(createDomainError('conflict', {
        message: 'another restore responsibility appeared during preparation',
      }));
    }
  });

  // Caller cancellation must not interrupt readback after publication.
  const settlementContext = { ...context, signal: new AbortController().signal };
  const active = await checked(
    inspectRestoreActivationContents(vault, root, manifest, settlementContext),
    settlementContext,
  );
  if (active.observationDigest !== intent.inventoryDigest) {
    fail(createDomainError('conflict', { message: 'restore target differs from verified candidate' }));
  }

  const { cleanup, candidateCleanup } = await artifacts.settleVerified((path, operation) =>
    inspectRestoreRecord(vault, path, operation),
  );

  return {
    kind: 'restore-activated',
    root,
    stageRoot: sourceRoot,
    evidenceRoot,
    cleanup,
    candidateCleanup,
    workspaceId,
    activated: true,
    identityPolicy: 'preserve',
    manifest,
    manifestSha256,
    inventory: active,
    locatorChecks: checks,
  };
}

export async function activateStagedRestoreNew(
  dependencies: RestoreNewDependencies,
  request: RestoreActivationRequest,
  context: OperationContext,
): Promise<Result<ActivatedRestoreNew>> {
  const admissionError = admission(context);
  if (admissionError) return errorResult(context?.operationId, admissionError);

  const captured = captureRestoreActivationRequest(request);
  context = { ...context };
  dependencies = { ...dependencies };
  if (!captured) {
    return errorResult(context.operationId, securityRejected('invalid restore activation request'));
  }

  const { vault, onProgress: observer } = dependencies;
  const { root: stageRoot } = captured;
  let activation: ActivationArtifacts | undefined;
  let phase: 'verification' | 'candidate' | 'role-publication' = 'verification';

  try {
    stop(context);
    const report = await checked(verifyStagedRestoreNew(dependencies, stageRoot, context), context);
    const { manifest } = report;
    if (report.manifestSha256 !== captured.manifestSha256) {
      fail(createDomainError('conflict', { message: 'restore activation confirmation is stale' }));
    }
    checkExpectedWorkspaceId(captured.expectedWorkspaceId, manifest.workspaceId);

    const inspection = await checked(inspectRestoreActivations(vault, context), context);
    if (inspection.blocked) {
      fail(createDomainError('partial', {
        message: 'unsettled restore activation evidence requires inspection',
        cause: inspection,
      }));
    }
    await checked(inspectBootstrapResponsibilities(vault, context), context);
    await emptyRestoreTarget(vault, context);

    const id = (dependencies.newActivationId ?? (() => crypto.randomUUID()))();
    const opened = openRestoreActivationArtifacts(
      vault,
      id,
      'staged',
      manifest.files.map((file) => file.path),
      context,
    );
    if ('code' in opened) {
      fail(securityRejected('invalid restore activation identity', opened));
    }
    activation = opened;
    phase = 'candidate';
    await activation.prepareCandidate();

    const total = manifest.files.length;
    const totalBytes = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
    let completed = 0;
    let bytes = 0;
    const emitCopying = () =>
      emitBackupProgress(observer, { phase: 'copying', total, completed, bytes, totalBytes });

    emitCopying();
    for (const file of manifest.files) {
      const contents = await member(vault, stageRoot, file, context);
      await activation.copyMember(file.path, contents);
      completed += 1;
      bytes += file.bytes;
      emitCopying();
    }

    const { candidateRoot } = activation;
    await checked(
      inspectRestoreActivationContents(vault, candidateRoot, manifest, context, observer),
      context,
    );
    const fresh = await checked(
      verifyRestoreStagePackage(vault, stageRoot, context, observer),
      context,
    );
    if (
      fresh.manifestSha256 !== captured.manifestSha256 ||
      fresh.inventory.observationDigest !== report.inventory.observationDigest
    ) {
      fail(createDomainError('conflict', { message: 'restore stage changed while preparing activation' }));
    }

    phase = 'role-publication';
    const manifestRaw = await read(vault, `${stageRoot}/${manifestPath}`, context);
    const markerRaw = await read(vault, `${candidateRoot}/workspace/workspace.json`, context);
    return okResult(
      context.operationId,
      await publishPreparedRestore(
        dependencies,
        report,
        activation,
        stageRoot,
        report.locatorChecks,
        manifestRaw,
        markerRaw,
        context,
      ),
    );
  } catch (cause) {
    if (activation?.dispatched) {
      return errorResult(context.operationId, createDomainError('partial', {
        message: 'Restore activation was not confirmed; all backup, stage and activation artifacts are retained',
        userAction: 'repair',
        cause: {
          kind: 'restore-activation-interrupted',
          stageRoot,
          candidateRoot: activation.candidateRoot,
          evidenceRoot: activation.evidenceRoot,
          phase,
          error: failure(cause),
        },
      }));
    }
    return errorResult(context.operationId, failure(cause));
  } finally {
    activation?.release();
  }
}

/**
 * Explicit restart settlement only. It never copies, renames, initializes, or repairs members.
 * A complete unchanged committed tree and consumed candidate are required; a marker alone is insufficient.
 */
export async function settleRestoreActivation(
  dependencies: RestoreNewDependencies,
  request: RestoreActivationRequest,
  context: OperationContext,
): Promise<Result<ActivatedRestoreNew>> {
  return settleVerifiedActivation(dependencies, request, context, context);
}

/** Completion bookkeeping can observe independently after dispatch;
 * optional retirement must still use the caller's signal. */
async function settleVerifiedActivation(
  dependencies: RestoreNewDependencies,
  request: RestoreActivationRequest,
  context: OperationContext,
  retirement: OperationContext,
): Promise<Result<ActivatedRestoreNew>> {
  const { V3_ROOT } = workspacePaths(dependencies.vault);
  const invalid = admission(context);
  if (invalid) return errorResult(context?.operationId, invalid);

  const captured = captureRestoreActivationSettlementRequest(request);
  context = { ...context };
  retirement = { ...retirement };
  const deps = { ...dependencies };
  if (!captured) {
    return errorResult(context.operationId, securityRejected('invalid restore settlement request'));
  }

  let receiptDispatched = false;
  try {
    stop(context);
    const { vault } = deps;
    const { records } = await checked(inspectRestoreActivations(vault, context), context);
    const selected = records.find(record => record.root === captured.root);
    if (
      selected?.status !== 'pending' ||
      records.some(record => record.root !== captured.root && record.status !== 'settled')
    ) {
      fail(createDomainError('conflict', {
        message: 'settlement requires one explicitly selected pending activation and no other unknown evidence',
      }));
    }

    const intentBytes = await read(vault, `${captured.root}/activation.json`, context);
    const intent = activationIntent(JSON.parse(decoder.decode(intentBytes)), captured.root);
    if (!intent || intent.manifestSha256 !== captured.manifestSha256) {
      fail(createDomainError('conflict', {
        message: 'restore settlement confirmation is stale',
      }));
    }

    const report = intent.version >= 2
      ? await activationSourceReport(deps, captured.root, intent, context)
      : await checked(verifyStagedRestoreNew(deps, intent.stageRoot, context), context);
    if (
      report.manifestSha256 !== intent.manifestSha256 ||
      report.manifest.workspaceId !== intent.workspaceId
    ) {
      fail(createDomainError('conflict', {
        message: 'restore settlement provenance changed',
      }));
    }
    checkExpectedWorkspaceId(captured.expectedWorkspaceId, intent.workspaceId);

    let retainedEmptyRoot: string | undefined;
    if (intent.version === 3) {
      const publication = await checked(observeBootstrapPublication(vault, intent.roles!, context), context);
      if (!publication.complete) {
        fail(createDomainError('conflict', {
          message: 'role publication is incomplete; settlement cannot resume or replay it',
        }));
      }
    } else {
      if (await checked(vault.exists(intent.candidateRoot, context), context)) {
        fail(createDomainError('conflict', {
          message: 'activation candidate is still present; settlement cannot resume or replay it',
        }));
      }
      if (await checked(vault.exists(intent.retainedEmptyRoot, context), context)) {
        const listing = await checked(vault.list(intent.retainedEmptyRoot, context), context);
        if (!Array.isArray(listing) || listing.length !== 0) {
          fail(createDomainError('conflict', {
            message: 'reserved empty root contains unknown data; inspection required',
          }));
        }
        retainedEmptyRoot = intent.retainedEmptyRoot;
      }
    }

    const active = await checked(
      inspectRestoreActivationContents(vault, V3_ROOT, report.manifest, context, deps.onProgress),
      context,
    );
    if (active.observationDigest !== intent.inventoryDigest) {
      fail(createDomainError('conflict', {
        message: 'active tree does not match the original complete activation candidate',
      }));
    }

    const settled = await settleSelectedRestoreArtifacts(
      vault,
      captured.root,
      intentBytes,
      intent.roles,
      retainedEmptyRoot,
      context,
      retirement,
      (root, operation) => inspectRestoreRecord(vault, root, operation),
      () => { receiptDispatched = true; },
    );
    return okResult(context.operationId, {
      kind: 'restore-activated',
      root: V3_ROOT,
      stageRoot: intent.stageRoot,
      evidenceRoot: captured.root,
      cleanup: settled.cleanup,
      ...(settled.candidateCleanup ? { candidateCleanup: settled.candidateCleanup } : {}),
      ...(settled.retainedEmptyRoot ? { retainedEmptyRoot: settled.retainedEmptyRoot } : {}),
      workspaceId: intent.workspaceId,
      activated: true,
      identityPolicy: 'preserve',
      manifest: report.manifest,
      manifestSha256: report.manifestSha256,
      inventory: active,
      locatorChecks: report.locatorChecks,
    });
  } catch (cause) {
    return errorResult(
      context.operationId,
      receiptDispatched
        ? createDomainError('partial', {
            message: 'restore settlement receipt outcome requires inspection',
            userAction: 'repair',
            cause: { evidenceRoot: captured.root, error: failure(cause) },
          })
        : failure(cause),
    );
  }
}

export type { RestoreContinuationPreview } from "./reader-data-contracts";
interface FrozenRestoreContinuation {
  preview: RestoreContinuationPreview; intent: ActivationIntent; raw: Uint8Array;
  publication: Awaited<ReturnType<typeof captureRestoreContinuationArtifacts>>; expectedWorkspaceId?: string;
}
const restoreContinuationPreviews = new WeakMap<VaultAdapter, Map<string, FrozenRestoreContinuation>>();

/** A read-only logical target assembled from the intent's exact slots, not a second candidate. */
async function roleTargetReport(
  dependencies: RestoreNewDependencies,
  root: string,
  intent: ActivationIntent,
  context: OperationContext,
): Promise<BackupPackageReport & { manifestRaw: Uint8Array; markerRaw: Uint8Array }> {
  const { vault } = dependencies;
  const { V3_ROOT } = workspacePaths(vault);
  const roles = intent.roles!;
  const original = await checked(observeBootstrapPublication(vault, roles, context), context);

  const manifestRaw = await read(vault, `${root}/${manifestPath}`, context);
  const manifest = validateBackupManifest(JSON.parse(decoder.decode(manifestRaw)));
  const manifestSha256 = await hash(manifestRaw);
  if (
    manifestSha256 !== intent.manifestSha256 ||
    !manifest ||
    manifest.workspaceId !== intent.workspaceId ||
    manifest.profile === 'knowledge'
  ) {
    fail(securityRejected('restore continuation provenance changed'));
  }

  const markerRaw = await read(vault, `${root}/marker.json`, context);
  const marker = manifest.files.find((file) => file.path === 'workspace/workspace.json');
  if (!marker || markerRaw.length !== marker.bytes || (await hash(markerRaw)) !== marker.sha256) {
    fail(securityRejected('restore continuation marker evidence changed'));
  }

  const expectedStats = await restoreReadingStatsRole(manifest.files);
  if (!sameJsonValue(roles.readingStats ?? null, expectedStats)) {
    fail(securityRejected('restore statistics role does not match the manifest'));
  }

  const prefix = `${V3_ROOT}/`;
  const targetRoles = [...BOOTSTRAP_ROLES, ...(expectedStats ? [READING_STATS_ARTIFACT_PATH] : [])];
  const slots = new Map<string, string>();
  for (const role of targetRoles) {
    const candidate = `${roles.candidateRoot}/${role}`;
    const exists = await checked(vault.exists(candidate, context), context);
    slots.set(role, exists ? candidate : `${prefix}${role}`);
  }

  function physical(path: string): string | undefined {
    const suffix = path.slice(prefix.length);
    for (const [role, source] of slots) {
      if (suffix === role || suffix.startsWith(`${role}/`)) {
        return `${source}${suffix.slice(role.length)}`;
      }
    }
    return undefined;
  }

  type VaultEntry = import('./adapter-contracts').VaultEntry;
  const folder = (path: string): VaultEntry => ({ path, kind: 'folder' });
  const reader = {
    workspaceRoot: V3_ROOT,
    async read(path: string, op: OperationContext) {
      const actual = physical(path);
      if (actual === undefined) {
        return errorResult<Uint8Array>(
          op.operationId,
          securityRejected('role target read outside fixed slots'),
        );
      }
      return vault.read(actual, op);
    },
    async list(path: string, op: OperationContext) {
      if (path === V3_ROOT) {
        return okResult(op.operationId, [
          folder(`${path}/library`),
          folder(`${path}/notes`),
          folder(`${path}/workspace`),
        ]);
      }
      if (path === `${prefix}workspace`) {
        const entries: VaultEntry[] = [
          folder(`${path}/books`),
          folder(`${path}/states`),
          { path: `${path}/workspace.json`, kind: 'file' },
        ];
        if (expectedStats) entries.push(folder(`${path}/artifacts`));
        return okResult(op.operationId, entries);
      }
      if (expectedStats && path === `${prefix}workspace/artifacts`) {
        return okResult(op.operationId, [folder(`${prefix}${READING_STATS_ARTIFACT_PATH}`)]);
      }

      const actual = physical(path);
      if (actual === undefined) {
        return errorResult<readonly VaultEntry[]>(
          op.operationId,
          securityRejected('role target listing outside fixed slots'),
        );
      }
      const entries = await checked(vault.list(actual, op), op);
      return okResult(
        op.operationId,
        entries.map((entry) => ({
          ...entry,
          path: `${path}${entry.path.slice(actual.length)}`,
        })),
      );
    },
  };

  const inventory = await checked(
    inspectRestoreActivationContents(reader, V3_ROOT, manifest, context),
    context,
  );
  const final = await checked(observeBootstrapPublication(vault, roles, context), context);
  if (
    inventory.observationDigest !== intent.inventoryDigest ||
    final.observationDigest !== original.observationDigest
  ) {
    fail(createDomainError('conflict', {
      message: 'restore target slots changed during continuation preview',
    }));
  }

  return { root: V3_ROOT, manifest, manifestSha256: intent.manifestSha256, inventory, manifestRaw, markerRaw };
}

/** Read-only fresh preview. No settlement API is allowed to use this as an implicit replay request. */
export async function previewRestoreActivationContinuation(
  dependencies: RestoreNewDependencies,
  request: RestoreActivationRequest,
  context: OperationContext,
): Promise<Result<RestoreContinuationPreview>> {
  const invalid = admission(context);
  const captured = captureRestoreActivationSettlementRequest(request);
  if (invalid || !captured) {
    return errorResult(
      context?.operationId,
      invalid ?? securityRejected('invalid restore continuation scope'),
    );
  }

  context = { ...context };
  const deps = { ...dependencies };
  const { vault } = deps;
  let publication: FrozenRestoreContinuation['publication'] | undefined;

  try {
    const { records } = await checked(inspectRestoreActivations(vault, context), context);
    if (
      !records.some((record) => record.root === captured.root && record.status === 'pending') ||
      records.some((record) => record.root !== captured.root && record.status !== 'settled')
    ) {
      fail(createDomainError('conflict', {
        message: 'explicit continuation requires one selected pending operation',
      }));
    }

    const intentPath = `${captured.root}/activation.json`;
    const raw = await read(vault, intentPath, context);
    const intent = activationIntent(JSON.parse(decoder.decode(raw)), captured.root);
    if (!intent || intent.version !== 3 || intent.manifestSha256 !== captured.manifestSha256) {
      fail(createDomainError('conflict', {
        message: 'not a matching role-publication activation intent',
      }));
    }

    checkExpectedWorkspaceId(captured.expectedWorkspaceId, intent.workspaceId);
    publication = await captureRestoreContinuationArtifacts(
      vault,
      captured.root,
      intent.roles!,
      context,
    );
    await checked(inspectBootstrapResponsibilities(vault, context, intent.candidateRoot), context);
    await roleTargetReport(deps, captured.root, intent, context);
    await publication.verify(context);
    if (!equal(await read(vault, intentPath, context), raw)) {
      fail(createDomainError('conflict', {
        message: 'restore intent changed during preview',
      }));
    }

    const preview: RestoreContinuationPreview = {
      kind: 'restore-continuation-preview',
      root: captured.root,
      manifestSha256: captured.manifestSha256,
      ...publication.observation,
      previewId: crypto.randomUUID(),
      operationId: intent.roles!.operationId,
      workspaceId: intent.workspaceId,
      intentSha256: await hash(raw),
    };
    stop(context);

    const previews = restoreContinuationPreviews.get(vault) ??
      new Map<string, FrozenRestoreContinuation>();
    for (const previous of previews.values()) {
      previous.publication.release();
    }
    previews.clear();
    previews.set(preview.previewId, {
      preview: structuredClone(preview),
      intent,
      raw,
      publication,
      expectedWorkspaceId: captured.expectedWorkspaceId,
    });
    restoreContinuationPreviews.set(vault, previews);
    publication = undefined;

    return okResult(context.operationId, structuredClone(preview));
  } catch (error) {
    return errorResult(context.operationId, failure(error));
  } finally {
    publication?.release();
  }
}

/** Consume the explicit confirmation synchronously, before the first provider call. */
export async function continueRestoreActivation(
  dependencies: RestoreNewDependencies,
  previewId: string,
  context: OperationContext,
  expectedWorkspaceId?: string,
): Promise<Result<ActivatedRestoreNew>> {
  const invalid = admission(context);
  if (invalid) {
    return errorResult(context?.operationId, invalid);
  }

  context = { ...context };
  const deps = { ...dependencies };
  const { vault } = deps;
  const previews = restoreContinuationPreviews.get(vault);
  const frozen = previews?.get(previewId);
  previews?.delete(previewId);
  if (!frozen) {
    return errorResult(context.operationId, createDomainError('conflict', {
      message: 'fresh explicit restore continuation preview required',
    }));
  }

  try {
    const { preview, intent, raw } = frozen;
    if (!equal(await read(vault, `${preview.root}/activation.json`, context), raw)) {
      fail(createDomainError('conflict', {
        message: 'restore intent changed after preview',
      }));
    }

    await checked(inspectBootstrapResponsibilities(vault, context, intent.candidateRoot), context);
    const { records } = await checked(inspectRestoreActivations(vault, context), context);
    if (records.some((record) => record.root !== preview.root && record.status !== 'settled')) {
      fail(createDomainError('conflict', {
        message: 'another restore responsibility appeared after preview',
      }));
    }

    const { manifestRaw, markerRaw } = await roleTargetReport(deps, preview.root, intent, context);
    checkExpectedWorkspaceId(frozen.expectedWorkspaceId, intent.workspaceId);
    checkExpectedWorkspaceId(expectedWorkspaceId, intent.workspaceId);
    await frozen.publication.publish({ intentRaw: raw, manifestRaw, markerRaw }, context);

    // Do not await here: release the publication lease after dispatching settlement.
    return settleVerifiedActivation(
      deps,
      {
        root: preview.root,
        manifestSha256: preview.manifestSha256,
        expectedWorkspaceId: expectedWorkspaceId ?? frozen.expectedWorkspaceId,
      },
      { ...context, signal: new AbortController().signal },
      context,
    );
  } catch (error) {
    return errorResult(context.operationId, failure(error));
  } finally {
    frozen.publication.release();
  }
}

async function activationSourceReport(
  dependencies: RestoreNewDependencies,
  root: string,
  intent: ActivationIntent,
  context: OperationContext,
): Promise<BackupPackageReport & { locatorChecks: RestoreLocatorCheck[] }> {
  const { V3_ROOT: activeRoot } = workspacePaths(dependencies.vault);

  const manifestBytes = await read(dependencies.vault, `${root}/${manifestPath}`, context);
  if ((await hash(manifestBytes)) !== intent.manifestSha256) {
    fail(createDomainError("conflict", { message: "Activation manifest changed" }));
  }

  const manifest = validateBackupManifest(JSON.parse(decoder.decode(manifestBytes)));
  if (
    !manifest ||
    manifest.profile === "knowledge" ||
    manifest.workspaceId !== intent.workspaceId
  ) {
    fail(securityRejected("Invalid activation provenance"));
  }

  if (
    !sameJsonValue(
      intent.roles?.readingStats ?? null,
      await restoreReadingStatsRole(manifest.files),
    )
  ) {
    fail(securityRejected("restore statistics role does not match the manifest"));
  }

  const markerBytes = await read(dependencies.vault, `${root}/marker.json`, context);
  const markerFile = manifest.files.find(({ path }) => path === "workspace/workspace.json");
  if (
    !markerFile ||
    markerFile.bytes !== markerBytes.length ||
    markerFile.sha256 !== (await hash(markerBytes))
  ) {
    fail(securityRejected("Activation marker changed"));
  }

  const marker = validateWorkspaceMarkerV3(JSON.parse(decoder.decode(markerBytes)));
  if (!marker.ok || marker.value.workspaceId !== intent.workspaceId) {
    fail(securityRejected("Activation marker identity changed"));
  }

  const inventory = await checked(
    inspectRestoreActivationContents(
      dependencies.vault,
      activeRoot,
      manifest,
      context,
      dependencies.onProgress,
    ),
    context,
  );
  if (inventory.observationDigest !== intent.inventoryDigest) {
    fail(createDomainError("conflict", { message: "Active tree changed before settlement" }));
  }

  const report: BackupPackageReport = {
    root: activeRoot,
    manifest,
    manifestSha256: intent.manifestSha256,
    inventory,
  };
  return { ...report, locatorChecks: await locatorChecks(dependencies, report, context) };
}

export async function previewBackupSourceNew(
  source: VerifiedBackupSource,
  context: OperationContext,
  onProgress?: BackupProgressObserver,
  targetRoot = V3_ROOT,
): Promise<Result<RestoreNewPreview>> {
  const { V3_ROOT: configuredTargetRoot } = workspacePaths({ workspaceRoot: targetRoot });
  const invalid = admission(context);
  if (invalid) return errorResult(context?.operationId, invalid);

  try {
    if (!isVerifiedBackupSource(source)) {
      fail(securityRejected("Invalid selected backup source capability"));
    }

    const report = await checked(source.verify(context, onProgress), context);
    const blockers: RestoreNewPreview["blockers"] =
      report.manifest.profile === "knowledge"
        ? ["knowledge-profile-is-not-a-restorable-workspace"]
        : [];

    return okResult<RestoreNewPreview>(context.operationId, {
      ...report,
      kind: "restore-preview",
      canStage: !blockers.length,
      blockers,
      targetRoot: configuredTargetRoot,
    });
  } catch (cause) {
    return errorResult(context.operationId, failure(cause));
  }
}

export async function restoreBackupSourceNew(
  dependencies: RestoreNewDependencies,
  source: VerifiedBackupSource,
  manifestSha256: string,
  context: OperationContext,
  expectedWorkspaceId?: string,
): Promise<Result<ActivatedRestoreNew>> {
  const invalid = admission(context);
  if (invalid) return errorResult(context?.operationId, invalid);

  const ctx = { ...context };
  const deps = { ...dependencies };
  let artifacts: ActivationArtifacts | undefined;
  let phase: "verification" | "candidate" | "role-publication" = "verification";

  try {
    stop(ctx);
    if (!isVerifiedBackupSource(source) || !isBackupSourceId(source.id) || !digest(manifestSha256)) {
      fail(securityRejected("Invalid direct restore source"));
    }

    const report = await checked(source.verify(ctx, deps.onProgress), ctx);
    if (report.manifestSha256 !== manifestSha256) {
      fail(createDomainError("conflict", { message: "Restore source confirmation changed" }));
    }
    if (report.manifest.profile === "knowledge") {
      fail(securityRejected("Knowledge profile cannot restore a workspace"));
    }
    checkExpectedWorkspaceId(expectedWorkspaceId, report.manifest.workspaceId);

    const inspection = await checked(inspectRestoreActivations(deps.vault, ctx), ctx);
    if (inspection.blocked) {
      fail(createDomainError("partial", {
        message: "Unsettled activation requires inspection",
        cause: inspection,
      }));
    }
    await checked(inspectBootstrapResponsibilities(deps.vault, ctx), ctx);
    await emptyRestoreTarget(deps.vault, ctx);

    const manifestBytes = await checked(source.read(manifestPath, ctx), ctx);
    const markerBytes = await checked(source.read("workspace/workspace.json", ctx), ctx);

    const sourceView = {
      read(path: string, operation: OperationContext): Promise<Result<Uint8Array>> {
        const prefix = `${source.id}/`;
        if (path.startsWith(prefix)) {
          return source.read(path.slice(prefix.length), operation);
        }
        return Promise.resolve(errorResult<Uint8Array>(
          operation.operationId,
          securityRejected("Source locator read escaped selected package"),
        ));
      },
    };
    const checks = await locatorChecks(deps, report, ctx, sourceView);

    const files = report.manifest.files;
    const activation = openRestoreActivationArtifacts(
      deps.vault,
      (deps.newActivationId ?? (() => crypto.randomUUID()))(),
      "direct-source",
      files.map(({ path }) => path),
      ctx,
    );
    if ("code" in activation) {
      fail(securityRejected("invalid activation identity", activation));
    }

    artifacts = activation;
    phase = "candidate";
    await activation.prepareCandidate();

    const total = files.length;
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    let completed = 0;
    let bytes = 0;
    emitBackupProgress(deps.onProgress, { phase: "copying", completed, total, bytes, totalBytes });
    for (const { path } of files) {
      const memberBytes = await checked(source.read(path, ctx), ctx);
      await activation.copyMember(path, memberBytes);
      completed += 1;
      bytes += memberBytes.length;
      emitBackupProgress(deps.onProgress, { phase: "copying", completed, total, bytes, totalBytes });
    }

    await checked(
      inspectRestoreActivationContents(
        deps.vault,
        activation.candidateRoot,
        report.manifest,
        ctx,
        deps.onProgress,
      ),
      ctx,
    );

    const fresh = await checked(source.verify(ctx, deps.onProgress), ctx);
    if (
      fresh.manifestSha256 !== manifestSha256 ||
      fresh.inventory.observationDigest !== report.inventory.observationDigest
    ) {
      fail(createDomainError("conflict", { message: "Source changed while preparing restore" }));
    }

    phase = "role-publication";
    return okResult(
      ctx.operationId,
      await publishPreparedRestore(
        deps,
        report,
        activation,
        source.id,
        checks,
        manifestBytes,
        markerBytes,
        ctx,
        source.location,
      ),
    );
  } catch (cause) {
    return errorResult(
      ctx.operationId,
      artifacts?.dispatched
        ? createDomainError("partial", {
            message: "Direct restore was not confirmed; all artifacts were retained",
            userAction: "repair",
            cause: {
              kind: "restore-activation-interrupted",
              stageRoot: source.id,
              candidateRoot: artifacts.candidateRoot,
              evidenceRoot: artifacts.evidenceRoot,
              phase,
              error: failure(cause),
            },
          })
        : failure(cause),
    );
  } finally {
    artifacts?.release();
  }
}
