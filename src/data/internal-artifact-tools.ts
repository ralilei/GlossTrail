import { createWorkspacePaths } from "./v3-paths";
import { isBookNoteOwnershipLeaf } from "./book-note-ownership";
import { READING_STATS_ARTIFACT_PATH } from "./reading-stats-artifact";
import {
  createDomainError, invalidInput, isErrorCode, isResult, isStableId, operationContextError,
  type DomainError, type JsonObject, type OperationContext, type Result,
} from "./contracts";
import { isAssetImportRoot, isImportStageRoot, isJsonStagingRoot, isRestoreActivationRoot, isRestoreStageRoot, validateV3PhysicalPath, V3_DIRECTORIES, V3_ROOT, artifactBasename } from "./v3-paths";

export type ArtifactSpec =
  | { kind: "json-replacement"; id: string; area: "books" | "states"; bookId: string }
  | { kind: "book-notes"; id: string }
  | { kind: "highlight-transaction"; id: string; bookId: string }
  | { kind: "epub-source"; id: string; sourcePath: string }
  | { kind: "epub-import"; id: string; sourcePath?: string; withNote?: true }
  | { kind: "asset-import"; id: string; outputs: readonly ("source" | "note" | "state" | "book")[] }
  | { kind: "record-import"; id: string; sequence: number }
  | { kind: "note-rename-claim"; id: string; claimPath: string }
  | { kind: "source-restore-copy"; id: string; withProbe: boolean }
  | { kind: "restore-stage"; id: string; memberPaths: readonly string[] }
  | { kind: "restore-activation"; id: string; provenance: "staged" | "direct-source"; memberPaths: readonly string[] }
  | { kind: "workspace-init"; id: string }
  | { kind: "workspace-recovery"; id: string; mode: "original-marker" | "new-identity"; memberPaths?: readonly string[] };
export type ArtifactKind = ArtifactSpec["kind"];
export type ArtifactRole = "working-copy" | "candidate" | "evidence" | "reserved-empty" | "preservation";
export type ArtifactSlotRole = "candidate" | "preimage" | "checkpoint" | "source-receipt" | "terminal"
  | "intent" | "result" | "manifest" | "marker" | "activation" | "settled" | "payload" | "claim" | "probe";

/** Named slots describe the existing layout, NOT an inventory, creation receipt or cleanup authority. */
export interface ArtifactLocation {
  readonly kind: ArtifactKind;
  readonly root: string;
  readonly role: ArtifactRole;
  /** Shared across operations (record sequence) or the stable artifact container itself. Never retire this root. */
  readonly sharedRoot?: true;
  readonly directories: readonly string[];
  readonly slots: readonly { readonly path: string; readonly role: ArtifactSlotRole }[];
}

/** Pure layout calculation. IDs and already-validated payload member paths remain the caller's. */
export function describeArtifacts(spec: ArtifactSpec, workspaceRoot = V3_ROOT): readonly ArtifactLocation[] | DomainError {
  const paths = createWorkspacePaths(workspaceRoot);
  if (!spec || typeof spec !== "object" || Array.isArray(spec) || typeof spec.id !== "string") return invalidInput("invalid artifact specification");
  const stage = paths.internalArtifactRoot(`ob-ebook-staging-${spec.id}`);
  if (!isJsonStagingRoot(stage)) return invalidInput("invalid artifact ID");
  const fields: Record<ArtifactKind, readonly string[]> = {
    "json-replacement": ["area", "bookId"], "book-notes": [], "highlight-transaction": ["bookId"],
    "epub-source": ["sourcePath"], "epub-import": ["sourcePath", "withNote"], "asset-import": ["outputs"],
    "record-import": ["sequence"], "note-rename-claim": ["claimPath"], "source-restore-copy": ["withProbe"],
    "restore-stage": ["memberPaths"], "restore-activation": ["provenance", "memberPaths"],
    "workspace-init": [], "workspace-recovery": ["mode", "memberPaths"],
  };
  const allowed = Object.hasOwn(fields, spec.kind) ? fields[spec.kind] : undefined;
  if (!allowed || Object.keys(spec).some(key => key !== "id" && key !== "kind" && !allowed.includes(key))) return invalidInput("unknown artifact fields or kind");
  type Slot = { path: string; role: ArtifactSlotRole };
  const slot = (root: string, leaf: string, role: ArtifactSlotRole): Slot => ({ path: `${root}/${leaf}`, role });
  const locate = (root: string, role: ArtifactRole, directories: readonly string[], slots: readonly Slot[], sharedRoot?: true): ArtifactLocation => Object.freeze({
    kind: spec.kind, root, role, ...(sharedRoot ? { sharedRoot } : {}), directories: Object.freeze([...directories]),
    slots: Object.freeze(slots.map(({ path, role }) => Object.freeze({ path, role }))),
  });
  const finish = (...entries: ArtifactLocation[]): readonly ArtifactLocation[] => Object.freeze(entries);
  const workspaceDirs = (root: string) => [root, ...V3_DIRECTORIES.map(path => `${root}/${path}`)];
  const emptyRoot = paths.internalArtifactRoot(`ob-ebook-empty-${spec.id}`);
  const empty = () => locate(emptyRoot, "reserved-empty", [emptyRoot], []);
  const validMembers = (members: readonly string[]) => Array.isArray(members) && new Set(members).size === members.length
    && members.every(path => typeof path === "string" && (/\.(?:epub|md|json)$/.test(path)
      || (path.startsWith("workspace/books/") && isBookNoteOwnershipLeaf(path.slice("workspace/books/".length))))
      && paths.validateV3PhysicalPath(`${paths.V3_ROOT}/${path}`) === null);
  const addParents = (dirs: Set<string>, root: string, leaf: string) => {
    const parts = leaf.split("/");
    let prefix = root;
    for (const part of parts.slice(0, -1)) { prefix = `${prefix}/${part}`; dirs.add(prefix); }
  };
  const epub = /^library\/[^/]+\.epub$/;
  switch (spec.kind) {
    case "json-replacement": {
      const { area, bookId } = spec;
      if ((area !== "books" && area !== "states") || !isStableId(bookId)) return invalidInput("invalid JSON artifact scope");
      const file = `workspace/${area}/${bookId}.json`;
      return finish(locate(stage, "working-copy", [stage, `${stage}/workspace`, `${stage}/workspace/${area}`],
        [slot(stage, file, "candidate"), slot(stage, `${file}.old`, "preimage")]));
    }
    case "book-notes":
      return finish(locate(stage, "working-copy", [stage, `${stage}/notes`],
        [slot(stage, "notes/proposed.md", "candidate"), slot(stage, "notes/previous.md", "preimage")]));
    case "highlight-transaction":
      if (!isStableId(spec.bookId)) return invalidInput("invalid highlight artifact book scope");
      return finish(locate(stage, "evidence", [stage], [slot(stage, `${spec.bookId}.highlight.json`, "preimage"),
        slot(stage, `${spec.bookId}.highlight-settled.json`, "terminal")]));
    case "epub-source":
      if (typeof spec.sourcePath !== "string" || !epub.test(spec.sourcePath) || paths.validateV3PhysicalPath(`${stage}/${spec.sourcePath}`)) {
        return invalidInput("invalid EPUB source candidate");
      }
      return finish(locate(stage, "candidate", [stage, `${stage}/library`], [slot(stage, spec.sourcePath, "candidate")]));
    case "epub-import": {
      const root = paths.internalArtifactRoot(`ob-ebook-staging-import-${spec.id}`);
      const { sourcePath, withNote } = spec;
      if (!isImportStageRoot(root) || sourcePath !== undefined && (!epub.test(sourcePath)
        || paths.validateV3PhysicalPath(`${root}/${sourcePath}`))) return invalidInput("invalid import artifact source");
      if (withNote !== undefined && withNote !== true) return invalidInput("invalid import note artifact scope");
      const slots = [slot(root, "workspace/import.json", "checkpoint"), slot(root, "workspace/import-source.json", "source-receipt"),
        slot(root, "workspace/import-settled.json", "terminal")];
      if (withNote) slots.push(slot(root, "workspace/import-note.md", "candidate"), slot(root, "workspace/import-note.json", "activation"));
      const dirs = [root, `${root}/workspace`];
      if (sourcePath !== undefined) { dirs.push(`${root}/library`); slots.push(slot(root, sourcePath, "candidate")); }
      return finish(locate(root, "working-copy", dirs, slots));
    }
    case "asset-import": {
      const root = paths.internalArtifactRoot(`ob-ebook-asset-import-${spec.id}`);
      const files = { source: "source.epub", note: "note.md", state: "state.json", book: "book.json" };
      if (!isAssetImportRoot(root) || !Array.isArray(spec.outputs) || new Set(spec.outputs).size !== spec.outputs.length
        || spec.outputs.some(role => typeof role !== "string" || !Object.hasOwn(files, role))) return invalidInput("invalid asset import roles or ID");
      const outputs: readonly (keyof typeof files)[] = spec.outputs;
      return finish(locate(root, "evidence", [root, `${root}/candidate`], [slot(root, "intent.json", "intent"),
        slot(root, "result.json", "result"), slot(root, "cleanup-complete.json", "terminal"),
        ...outputs.map(role => slot(root, `candidate/${files[role]}`, "candidate"))]));
    }
    case "record-import": {
      const { id, sequence } = spec;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
        || !Number.isSafeInteger(sequence) || sequence < 0 || sequence > 999999999) return invalidInput("invalid record import generation");
      // Journal names keep the Book identity's spelling; only the shared root folds case.
      const root = paths.internalArtifactRoot(`ob-ebook-staging-${id.toLowerCase()}`), leaf = `${id}.record-import${sequence ? `-${sequence}` : ""}`;
      return finish(locate(root, "evidence", [root], [slot(root, `${leaf}.json`, "checkpoint"), slot(root, `${leaf}-settled.json`, "terminal")], true));
    }
    case "note-rename-claim":
      if (typeof spec.claimPath !== "string" || !/^workspace\/books\/[0-9a-f]{64}\.note-owner$/.test(spec.claimPath)
        || paths.validateV3PhysicalPath(`${stage}/${spec.claimPath}`)) return invalidInput("invalid old note claim slot");
      return finish(locate(stage, "evidence", [stage, `${stage}/workspace`, `${stage}/workspace/books`], [slot(stage, spec.claimPath, "claim")]));
    case "source-restore-copy": {
      if (typeof spec.withProbe !== "boolean" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(spec.id)) {
        return invalidInput("invalid source restore slots");
      }
      const root = paths.V3_ARTIFACTS, name = `ob-ebook-source-recovery-${spec.id}`;
      const slots = [slot(root, `${name}.bin`, "candidate")];
      if (spec.withProbe) slots.push(slot(root, `${name}-probe.bin`, "probe"));
      return finish(locate(root, "candidate", [], slots, true));
    }
    case "restore-stage": {
      const root = paths.internalArtifactRoot(`ob-ebook-staging-restore-${spec.id}`);
      if (!isRestoreStageRoot(root) || !validMembers(spec.memberPaths)) return invalidInput("invalid restore stage members");
      const dirs = new Set([root]);
      for (const member of spec.memberPaths) addParents(dirs, root, member);
      return finish(locate(root, "evidence", [...dirs], [...spec.memberPaths.map(member => slot(root, member, "payload")),
        slot(root, "backup-manifest.json", "manifest")]));
    }
    case "restore-activation": {
      const root = paths.internalArtifactRoot(`ob-ebook-restore-activation-${spec.id}`), { provenance, memberPaths } = spec;
      if (!isRestoreActivationRoot(root) || (provenance !== "staged" && provenance !== "direct-source") || !validMembers(memberPaths)) {
        return invalidInput("invalid restore activation specification");
      }
      const dirs = new Set(workspaceDirs(stage));
      for (const member of memberPaths.filter(path => path.startsWith(`${READING_STATS_ARTIFACT_PATH}/`))) addParents(dirs, stage, member);
      const evidence = [slot(root, "activation.json", "activation"), slot(root, "settled.json", "settled")];
      if (provenance === "direct-source") evidence.push(slot(root, "backup-manifest.json", "manifest"), slot(root, "marker.json", "marker"));
      evidence.push(slot(root, "cleanup-complete.json", "terminal"));
      return finish(locate(stage, "candidate", [...dirs], memberPaths.map(member => slot(stage, member, "payload"))),
        locate(root, "evidence", [root], evidence), empty());
    }
    case "workspace-init":
      return finish(locate(stage, "candidate", workspaceDirs(stage), [slot(stage, "workspace/workspace.json", "marker")]), empty());
    case "workspace-recovery": {
      const { id, mode, memberPaths } = spec;
      if (id !== id.toLowerCase() || mode !== "original-marker" && mode !== "new-identity"
        || mode === "original-marker" && memberPaths !== undefined
        || mode === "new-identity" && (!validMembers(memberPaths!) || memberPaths!.some(path => path.startsWith("workspace/artifacts/")))) {
        return invalidInput("invalid workspace recovery specification");
      }
      if (mode === "original-marker") return finish(locate(stage, "candidate", [stage, `${stage}/workspace`], [slot(stage, "workspace/workspace.json", "marker")]));
      return finish(locate(stage, "candidate", workspaceDirs(stage), memberPaths!.map(path => slot(stage, path,
        path === "workspace/workspace.json" ? "marker" : "payload"))),
        locate(paths.internalArtifactRoot(`retained-${id}`), "preservation", [], []));
    }
  }
}

export type ArtifactPhase = "inspection" | "retirement" | "directory-removal" | "display-prepare" | "display-confirm" | "display-release";
export type ArtifactDisposition = "retained" | "released" | "consumed" | "evidence-retained" | "unsupported" | "uncertain";
export type ArtifactDiagnostic = JsonObject & { kind: ArtifactKind; phase: ArtifactPhase; disposition: ArtifactDisposition };

/** Project agreed error metadata only; host messages may include private content. */
export function artifactDiagnostic({ kind, phase, disposition, context, path, error }: {
  kind: ArtifactKind; phase: ArtifactPhase; disposition: ArtifactDisposition;
  context?: OperationContext; path?: string; error?: unknown;
}): ArtifactDiagnostic {
  const diagnostic: Record<string, string | number> = { kind, phase, disposition };
  if (isStableId(context?.operationId)) diagnostic.operationId = context.operationId;
  if (isStableId(context?.bookId)) diagnostic.bookId = context.bookId;
  if (path && validateV3PhysicalPath(path) === null) diagnostic.relativePath = path;
  const read = (node: object, key: string): unknown => {
    try { return Reflect.get(node, key); } catch { return undefined; }
  };
  const visited = new Set<object>();
  function collect(node: unknown, depth: number): void {
    if (!node || typeof node !== "object" || depth > 4 || visited.size >= 12 || visited.has(node)) return;
    visited.add(node);
    const code = read(node, "code"), syscall = read(node, "syscall"), errno = read(node, "errno"), observation = read(node, "observation");
    if (diagnostic.reasonCode === undefined && isErrorCode(code)) diagnostic.reasonCode = code;
    if (diagnostic.hostCode === undefined && typeof code === "string" && /^(?:E[A-Z0-9_]{1,48}|ERR_[A-Z0-9_]{1,48})$/.test(code)) diagnostic.hostCode = code;
    if (diagnostic.hostOperation === undefined && typeof syscall === "string"
      && ["rm", "rmdir", "unlink", "open", "read", "write", "stat", "lstat", "mkdir", "rename"].includes(syscall)) diagnostic.hostOperation = syscall;
    if (diagnostic.hostErrno === undefined && typeof errno === "number" && Number.isSafeInteger(errno) && Math.abs(errno) < 65536) diagnostic.hostErrno = errno;
    if (diagnostic.observation === undefined && typeof observation === "string"
      && ["absent", "same-identity-present", "replacement-present", "unknown"].includes(observation)) diagnostic.observation = observation;
    collect(read(node, "cause"), depth + 1);
    collect(read(node, "error"), depth + 1);
  }
  collect(error, 0);
  return Object.freeze(diagnostic) as ArtifactDiagnostic;
}

export interface ArtifactVisibilityLease {
  /** The host confirms its real creation witness, not a later lookup at the same path. */
  confirmCreated(): Promise<Result<void>>;
  release(): Promise<void>;
}
export interface ArtifactVisibilityPort {
  /** A refusal or throw revokes provisional display rules; success hands that duty to the lease. */
  prepare(location: ArtifactLocation, context: OperationContext): Promise<Result<ArtifactVisibilityLease>>;
}
export type ArtifactDisplayOutcome = { status: "confirmed" | "released" | "unsupported" | "uncertain"; diagnostic?: ArtifactDiagnostic };
export type PreparedArtifactDisplay =
  | { status: "prepared"; confirmCreated(): Promise<ArtifactDisplayOutcome>; release(): Promise<ArtifactDisplayOutcome> }
  | { status: "unsupported" | "uncertain"; diagnostic: ArtifactDiagnostic };

/** The optional display lease grants no file creation, activation or retirement authority. */
export async function prepareArtifactDisplay(location: ArtifactLocation, context: OperationContext,
  visibility?: ArtifactVisibilityPort): Promise<PreparedArtifactDisplay> {
  const request = Object.freeze({ ...context });
  const outcome = (phase: ArtifactPhase, error: unknown, status: "unsupported" | "uncertain" = "uncertain") => ({
    status, diagnostic: artifactDiagnostic({ kind: location.kind, phase, disposition: status, context: request, path: location.root, error }),
  });
  const root = location.root;
  const emptyRoot = artifactBasename(root).startsWith("ob-ebook-empty-") && isJsonStagingRoot(root.replace("ob-ebook-empty-", "ob-ebook-staging-"));
  const eligible = !location.sharedRoot && location.role !== "preservation" && (emptyRoot
    || [isJsonStagingRoot, isImportStageRoot, isAssetImportRoot, isRestoreStageRoot, isRestoreActivationRoot].some(check => check(root)));
  const invalid = operationContextError(request);
  if (invalid || !eligible || request.signal.aborted) return outcome("display-prepare", invalid ?? createDomainError(eligible ? "cancelled" : "security-rejected"));
  if (!visibility) return outcome("display-prepare", createDomainError("unsupported"), "unsupported");
  const frozen = Object.freeze({ ...location, directories: Object.freeze([...location.directories]),
    slots: Object.freeze(location.slots.map(slot => Object.freeze({ ...slot }))) });
  let response: Result<ArtifactVisibilityLease>;
  try { response = await visibility.prepare(frozen, request); }
  catch (error) { return outcome("display-prepare", error); }

  let revoke: ArtifactVisibilityLease["release"] | undefined, confirm: ArtifactVisibilityLease["confirmCreated"] | undefined;
  let problem: unknown, unavailable: "unsupported" | "uncertain" = "uncertain";
  try {
    // Invalid envelopes can still contain a usable revocation. Capture it before checking anything else.
    const lease = response && typeof response === "object" && "value" in response ? response.value : undefined;
    if (lease) revoke = lease.release.bind(lease);
    if (!isResult(response)) problem = invalidInput("invalid display preparation result");
    else if (!response.ok) {
      problem = response.error;
      if (response.error.code === "unsupported") unavailable = "unsupported";
    } else {
      const bound = lease?.confirmCreated.bind(lease);
      if (!bound || !revoke) problem = invalidInput("invalid display lease");
      else {
        confirm = bound;
        if (request.signal.aborted || response.operationId !== request.operationId) {
          problem = createDomainError(request.signal.aborted ? "cancelled" : "conflict");
        }
      }
    }
  } catch (error) { problem = invalidInput("invalid display preparation", error); }
  if (!revoke) return outcome("display-prepare", problem ?? invalidInput("invalid display lease"), unavailable);
  const boundRelease = revoke, boundConfirm = confirm;
  let released = false, releaseResult: Promise<ArtifactDisplayOutcome> | undefined, confirmResult: Promise<ArtifactDisplayOutcome> | undefined;
  const release = () => {
    if (releaseResult) return releaseResult;
    released = true;
    releaseResult = Promise.resolve().then(boundRelease).then(() => ({ status: "released" as const }), error => outcome("display-release", error));
    return releaseResult;
  };
  if (problem !== undefined || !boundConfirm) {
    const settled = await release();
    return settled.diagnostic ? { status: "uncertain", diagnostic: settled.diagnostic }
      : outcome("display-prepare", problem ?? invalidInput("invalid display lease"), unavailable);
  }
  const settle = async (): Promise<ArtifactDisplayOutcome> => {
    let failure: unknown;
    try {
      if (request.signal.aborted) failure = createDomainError("cancelled");
      else {
        const receipt = await boundConfirm();
        if (!isResult(receipt)) failure = invalidInput("invalid display confirmation result");
        else if (!receipt.ok) failure = receipt.error;
        else if (receipt.operationId !== request.operationId) failure = createDomainError("conflict");
        else if (released || request.signal.aborted) failure = createDomainError("stale");
        else return { status: "confirmed" };
      }
    } catch (error) { failure = error; }
    const settled = await release();
    // A failed revocation is independently uncertain, even when confirmation was already rejected.
    return settled.status === "uncertain" ? settled : outcome("display-confirm", failure);
  };
  return {
    status: "prepared", release,
    confirmCreated() {
      if (released) return Promise.resolve(outcome("display-confirm", createDomainError("stale")));
      return confirmResult ??= settle();
    },
  };
}
