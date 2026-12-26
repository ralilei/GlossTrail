import { workspacePaths } from "./v3-paths";
import { bookNoteOwnershipKey, isBookNoteOwnershipLeaf } from "./book-note-ownership";
import type { BookNoteRenameProof } from "./book-note-rename";
import type { VaultAdapter, VaultChange } from "./adapter-contracts";
import { createDomainError, errorResult, isSafeRelativePath, okResult, operationContextError, securityRejected,
  type BookId, type OperationContext, type Result } from "./contracts";
import type { DirectNotification, Unsubscribe } from "./reader-data-contracts";
import { parseSemanticBookNoteV3 } from "./book-notes-v3-semantic";
import { validateBookDocumentV3, type BookDocumentV3 } from "./v3-models";


type SourceIssue = "source-missing" | "source-changed";
type SourceIdentity = Pick<BookDocumentV3["source"], "path" | "sha256" | "byteSize">;
const sourceKey = (source: SourceIdentity) => JSON.stringify([source.path, source.sha256, source.byteSize]);
// Only unfinished observations are retained. Overflow fails closed rather than becoming a path alias registry.
const MAX_RENAME_PATHS = 32;
const MAX_PENDING_RENAMES = 64;
interface RenameObservation {
  paths: string[];
  boundPath: string;
  bookEvents: Set<string>;
  invalid: boolean;
  controller?: AbortController;
  running: boolean;
  previousSource?: SourceIdentity;
  notifiedPath?: string;
}
interface ExternalFileDependencies {
  vault: VaultAdapter;
  readDocument(bookId: BookId, context: OperationContext): Promise<Result<BookDocumentV3>>;
  enqueue<T>(bookId: BookId, context: OperationContext, run: () => Promise<Result<T>>): Promise<Result<T>>;
  queuedBooks(): readonly BookId[];
  readNoteRenameOwner?: (path: string, context: OperationContext, destinationPath?: string) => Promise<Result<BookId | null>>;
  rebind(document: BookDocumentV3, field: "source" | "note", path: string, context: OperationContext,
    noteRename?: BookNoteRenameProof): Promise<Result<BookDocumentV3>>;
  publish(notification: DirectNotification): void;
}
const equal = (left: Uint8Array, right: Uint8Array) => left.length === right.length && left.every((byte, index) => byte === right[index]);
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
function defaultContentPath(path: unknown, locationPaths: ReturnType<typeof workspacePaths>): "source" | "note" | undefined {
  if (!isSafeRelativePath(path) || path.includes(":")) return undefined;
  return locationPaths.pattern(/^library\/[^/]+\.epub$/).test(path) ? "source"
    : locationPaths.pattern(/^notes\/[^/]+\.md$/).test(path) ? "note" : undefined;
}

/** Application-lifetime coordination only; reads never call recovery/reconcile or write note/source bytes. */
export function createExternalFileCoordinator(dependencies: ExternalFileDependencies) {
  const locationPaths = workspacePaths(dependencies.vault);
  const { vault } = dependencies;
  const contentPath = (path: unknown) => defaultContentPath(path, locationPaths);
  const issues = new Map<BookId, { source: BookDocumentV3["source"]; kind: SourceIssue }>();
  // Private, verified commit evidence outlives event disposal so an accepted old-path position can drain.
  // These are exact per-book byte identities, not path/title aliases or input from BookNotes notifications.
  const committedSources = new Map<BookId, Map<string, SourceIdentity>>();
  let disposed = false;
  let stop: Unsubscribe | undefined;
  let serial: Promise<void> = Promise.resolve();
  const pending = new Set<AbortController>();
  const renames = new Set<RenameObservation>();
  let proof: { controller: AbortController; bookPath: string; paths: readonly string[] } | undefined;

  // Unlike a presentation scan, an ownership proof cannot skip malformed records.
  async function documents(ctx: OperationContext): Promise<Result<BookDocumentV3[]>> {
    const directory = `${locationPaths.V3_ROOT}/workspace/books`;
    const listing = await vault.list(directory, ctx);
    if (!listing.ok) return listing;
    const entries = [...listing.value];
    for (const bookId of dependencies.queuedBooks()) {
      const path = locationPaths.v3BookPath(bookId, "books");
      if (typeof path === "string" && !entries.some(entry => entry.path === path)) entries.push({ path, kind: "file" });
    }
    const values: BookDocumentV3[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      const match = locationPaths.pattern(/^workspace\/books\/([A-Za-z0-9_-]{1,128})\.json$/).exec(entry.path);
      const prefix = `${locationPaths.V3_ROOT}/workspace/books/`;
      const sidecar = entry.path.startsWith(prefix) && isBookNoteOwnershipLeaf(entry.path.slice(prefix.length));
      if (entry.kind !== "file" || (!match && !sidecar) || seen.has(entry.path)) {
        return errorResult(ctx.operationId, securityRejected("ambiguous external event book listing"));
      }
      seen.add(entry.path);
      if (!match) continue; // Count membership evidence without reading it as a Book.
      const scoped = { ...ctx, bookId: match[1] };
      // Join existing writers; inside this Book's own queue, read directly.
      const read = ctx.bookId === match[1] ? await dependencies.readDocument(match[1], scoped)
        : await dependencies.enqueue(match[1], scoped, () => dependencies.readDocument(match[1], scoped));
      if (!read.ok) return read;
      values.push(read.value);
    }

    const after = await vault.list(`${locationPaths.V3_ROOT}/workspace/books`, ctx);
    if (!after.ok) return after;
    if (after.value.length !== seen.size || new Set(after.value.map(entry => entry.path)).size !== seen.size
      || after.value.some(entry => entry.kind !== "file" || !seen.has(entry.path))) {
      return errorResult(ctx.operationId, createDomainError("conflict", { message: "external event ownership listing changed" }));
    }
    return okResult(ctx.operationId, values);
  }

  async function sourceIssue(document: BookDocumentV3, ctx: OperationContext): Promise<Result<SourceIssue | undefined>> {
    const path = `${locationPaths.V3_ROOT}/${document.source.path}`;
    const exists = await vault.exists(path, ctx);
    if (!exists.ok) return exists;
    if (!exists.value) return okResult(ctx.operationId, "source-missing");

    const read = await vault.read(path, ctx);
    if (!read.ok) {
      // A read error becomes absence only if another exact existence check proves deletion.
      if (ctx.signal.aborted) return read;
      const latest = await vault.exists(path, ctx);
      if (latest.ok && !latest.value) return okResult(ctx.operationId, "source-missing");
      return read;
    }
    const bytes = Uint8Array.from(read.value);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    const changed = hash !== document.source.sha256.toLowerCase() || bytes.length !== document.source.byteSize;
    return okResult(ctx.operationId, changed ? "source-changed" : undefined);
  }

  async function handle(change: VaultChange, ctx: OperationContext, observation?: RenameObservation): Promise<void> {
    const paths = observation ? [...observation.paths]
      : change.kind === "rename" ? [change.previousPath!, change.path] : [change.path];
    const field = contentPath(change.kind === "rename" ? change.previousPath : change.path);
    if (!field || ctx.signal.aborted) return;
    const oldPath = change.kind === "rename" ? change.previousPath! : change.path;
    let bookId: BookId;
    if (field === "note") {
      const owner = await dependencies.readNoteRenameOwner?.(oldPath, ctx, change.path);
      if (!owner?.ok || !owner.value || ctx.signal.aborted) return;
      bookId = owner.value;
    } else {
      const all = await documents(ctx);
      if (!all.ok || ctx.signal.aborted) return;
      const owners = all.value.filter(document => `${locationPaths.V3_ROOT}/${document[field].path}` === oldPath);
      if (owners.length !== 1) return;
      bookId = owners[0].bookId;
    }

    const scoped = { ...ctx, bookId };
    const result = await dependencies.enqueue(bookId, scoped, async () => {
      const captured = await dependencies.readDocument(bookId, scoped);
      if (!captured.ok) return captured;
      if (`${locationPaths.V3_ROOT}/${captured.value[field].path}` !== oldPath) {
        return errorResult(ctx.operationId, createDomainError("conflict"));
      }
      const controller = [...pending].find(candidate => candidate.signal === ctx.signal)!;
      const bookPath = locationPaths.v3BookPath(bookId, "books") as string;
      proof = { controller, bookPath, paths };
      const revoked = () => observation && (observation.invalid || [...observation.bookEvents].some(path => path !== bookPath));

      try {
        if (change.kind !== "rename") {
          if (field === "source") {
            const checked = await sourceIssue(captured.value, scoped);
            if (!checked.ok) return checked;
            const current = await dependencies.readDocument(bookId, scoped);
            if (!current.ok) return current;
            if (ctx.signal.aborted || !same(current.value, captured.value)) {
              return errorResult(ctx.operationId, createDomainError("cancelled"));
            }
            if (checked.value) issues.set(bookId, { source: { ...captured.value.source }, kind: checked.value });
            else issues.delete(bookId);
            dependencies.publish({ bookId, payload: { kind: checked.value ?? "source-verified" } });
          }
          return okResult(ctx.operationId, undefined);
        }
        if (contentPath(change.path) !== field) {
          return errorResult(ctx.operationId, securityRejected("invalid external rename destination"));
        }
        if (revoked()) {
          return errorResult(ctx.operationId, createDomainError("conflict", { message: "external rename chain is ambiguous or was interrupted" }));
        }
        if (observation && field === "source" && !observation.previousSource) observation.previousSource = { ...captured.value.source };

        const marker = await vault.read(locationPaths.V3_MARKER, scoped);
        if (!marker.ok) return marker;
        const markerBytes = Uint8Array.from(marker.value);
        const target = await vault.read(change.path, scoped);
        if (!target.ok) return target;
        const targetBytes = Uint8Array.from(target.value);
        const relativePath = change.path.slice(`${locationPaths.V3_ROOT}/`.length);
        const moved: BookDocumentV3 = field === "source"
          ? { ...captured.value, source: { path: relativePath, sha256: captured.value.source.sha256, byteSize: captured.value.source.byteSize } }
          : { ...captured.value, note: { ...captured.value.note, path: relativePath } };
        if (!validateBookDocumentV3(moved).ok) return errorResult(ctx.operationId, securityRejected("invalid external rename reference"));
        if (field === "source") {
          const valid = await sourceIssue(moved, scoped);
          if (!valid.ok) return valid;
          if (valid.value) {
            return errorResult(ctx.operationId, createDomainError("source-changed", { message: "renamed source no longer matches recorded bytes" }));
          }
        } else {
          let markerValue: unknown;
          try { markerValue = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(markerBytes)); }
          catch { return errorResult(ctx.operationId, securityRejected("invalid rename workspace marker")); }
          const workspaceId = markerValue && typeof markerValue === "object" && "workspaceId" in markerValue ? markerValue.workspaceId : undefined;
          if (typeof workspaceId !== "string") return errorResult(ctx.operationId, securityRejected("missing rename workspace identity"));
          const parsed = await parseSemanticBookNoteV3(targetBytes, bookId, workspaceId);
          if (!parsed.ok || new Set(parsed.value.units.map(unit => unit.annotationId)).size !== parsed.value.units.length) {
            return errorResult(ctx.operationId, securityRejected("renamed note identity is invalid or ambiguous"));
          }
        }

        const fresh = await documents(scoped);
        if (!fresh.ok) return fresh;
        // A complete Book inventory can veto ambiguous names, not grant Note authority.
        const noteKeys = field === "note" ? new Set(paths.map(path => bookNoteOwnershipKey(path.slice(locationPaths.V3_ROOT.length + 1)))) : null;
        const originalOwners = fresh.value.filter(document => `${locationPaths.V3_ROOT}/${document[field].path}` === oldPath);
        if (originalOwners.length !== 1 || fresh.value.some(document => (noteKeys ? noteKeys.has(bookNoteOwnershipKey(document.note.path))
          : paths.includes(`${locationPaths.V3_ROOT}/${document.source.path}`))
          && !(document.bookId === bookId && `${locationPaths.V3_ROOT}/${document[field].path}` === oldPath))
          || revoked() || !same(fresh.value.find(document => document.bookId === bookId), captured.value)) {
          return errorResult(ctx.operationId, createDomainError("conflict", { message: "external rename ownership changed or is ambiguous" }));
        }
        for (const path of paths.slice(0, -1)) {
          const previous = await vault.exists(path, scoped);
          if (!previous.ok) return previous;
          if (previous.value) {
            return errorResult(ctx.operationId, createDomainError("conflict", { message: "external rename old or intermediate name was recreated" }));
          }
        }
        const finalMarker = await vault.read(locationPaths.V3_MARKER, scoped);
        if (!finalMarker.ok) return finalMarker;
        const finalTarget = await vault.read(change.path, scoped);
        if (!finalTarget.ok) return finalTarget;
        if (revoked() || !equal(markerBytes, finalMarker.value) || !equal(targetBytes, finalTarget.value) || ctx.signal.aborted) {
          return errorResult(ctx.operationId, createDomainError("conflict", { message: "external rename proof was revoked" }));
        }
        const noteRename = field === "note" ? {
          paths, markerBytes, targetBytes,
          continued: () => !!observation && controller.signal.aborted && !revoked()
            && observation.paths.length > paths.length && observation.paths[paths.length - 1] === change.path,
        } : undefined;
        const written = await dependencies.rebind(captured.value, field, moved[field].path, scoped, noteRename);
        if (!written.ok) return written;
        if (field === "source") {
          // A confirmed host write still happened if the original signal stopped while awaiting it.
          const edges = committedSources.get(bookId) ?? new Map<string, SourceIdentity>();
          edges.set(sourceKey(captured.value.source), { ...written.value.source });
          committedSources.set(bookId, edges);
        }
        if (observation) observation.boundPath = change.path;
        if (!ctx.signal.aborted) {
          if (field === "source") issues.delete(bookId);
          dependencies.publish({ bookId, payload: {
            kind: field === "source" ? "external-source-renamed" : "external-note-renamed",
            previousPath: observation?.notifiedPath ?? observation?.paths[0] ?? oldPath,
            path: change.path,
            ...(field === "source" ? {
              previousSource: { ...(observation?.previousSource ?? captured.value.source) }, source: { ...written.value.source },
            } : {}),
          } });
          if (observation) {
            observation.notifiedPath = change.path;
            if (field === "source") observation.previousSource = { ...written.value.source };
          }
        }
        return okResult(ctx.operationId, undefined);
      } finally {
        proof = undefined;
      }
    });
    if (!result.ok && !ctx.signal.aborted) {
      dependencies.publish({ bookId, payload: {
        kind: "external-file-rejected", field, code: result.error.code,
        message: result.error.message ?? "External file change could not be applied",
        ...(change.kind === "rename" && contentPath(change.path) !== field ? { reason: "unsupported-path" } : {}),
      } });
    }
  }

  function start(context: OperationContext): Result<Unsubscribe> {
    const invalid = operationContextError(context);
    if (invalid) return errorResult(context?.operationId, invalid);
    if (disposed || context.signal.aborted) return errorResult(context.operationId, createDomainError("cancelled"));
    if (context.bookId !== undefined) return errorResult(context.operationId, securityRejected("external file events require application scope"));
    if (stop) return errorResult(context.operationId, createDomainError("conflict", { message: "external file events already active" }));

    let live = true;
    const schedule = (captured: VaultChange, observation?: RenameObservation): void => {
      const controller = new AbortController();
      if (observation) observation.controller = controller;
      pending.add(controller);
      const scoped = { ...context, operationId: `${context.operationId}-external`, signal: controller.signal };
      serial = serial.then(async () => {
        if (!live || disposed || controller.signal.aborted) return;
        if (observation) observation.running = true;
        try {
          const change: VaultChange = observation ? {
            kind: "rename", previousPath: observation.boundPath, path: observation.paths[observation.paths.length - 1],
          } : captured;
          await handle(change, scoped, observation);
        } catch (cause) {
          if (!controller.signal.aborted) console.error("G4 external file coordination failed", cause);
        }
      }).finally(() => {
        pending.delete(controller);
        if (observation && observation.controller === controller) renames.delete(observation);
      });
    };

    const detach = vault.subscribe(event => {
      if (!live || disposed || context.signal.aborted) return;
      // The event's host file can be renamed again before any scheduled read.
      const change = { kind: event.kind, path: event.path, previousPath: event.previousPath };
      const touched = [change.path, change.previousPath].filter((path): path is string => typeof path === "string");
      const bookDirectory = `${locationPaths.V3_ROOT}/workspace/books/`;
      const isBookEvent = (path: string) => path.startsWith(bookDirectory)
        && !isBookNoteOwnershipLeaf(path.slice(bookDirectory.length));
      if (proof && touched.some(path => path === locationPaths.V3_MARKER || proof!.paths.includes(path)
        || (isBookEvent(path) && path !== proof!.bookPath))) {
        proof.controller.abort();
      }
      const related = [...renames].filter(observation => touched.some(path => observation.paths.includes(path)));
      let continuation: RenameObservation | undefined;
      for (const observation of renames) {
        for (const path of touched) {
          if (path === locationPaths.V3_MARKER) observation.invalid = true;
          // Do not revoke the other waiting bursts on our own guarded Book write.
          if (isBookEvent(path) && path !== proof?.bookPath) {
            if (observation.bookEvents.size >= MAX_RENAME_PATHS && !observation.bookEvents.has(path)) observation.invalid = true;
            else observation.bookEvents.add(path);
          }
        }
        if (!related.includes(observation)) continue;
        const last = observation.paths[observation.paths.length - 1];
        if (related.length === 1 && !observation.invalid && change.kind === "rename" && change.previousPath === last
          && contentPath(last) === contentPath(observation.paths[0]) && !observation.paths.includes(change.path)
          && observation.paths.length < MAX_RENAME_PATHS) {
          observation.paths.push(change.path);
          continuation = observation;
        } else {
          observation.invalid = true;
        }
      }
      if (continuation) {
        if (continuation.running) {
          continuation.controller?.abort();
          schedule(change, continuation);
        }
        return;
      }
      if (related.length && change.kind === "rename") return;
      if (!["modify", "delete", "rename", "create"].includes(change.kind)) return;
      const field = contentPath(change.kind === "rename" ? change.previousPath : change.path);
      // BookNotes owns non-rename Note events; revocation above still sees all paths.
      if (!field || (field === "note" && change.kind !== "rename")) return;
      if (change.kind !== "rename") {
        schedule(change);
        return;
      }
      if (renames.size >= MAX_PENDING_RENAMES) {
        // Treat overflow as an invalid burst, never as detached rename edges.
        for (const observation of renames) {
          observation.invalid = true;
          if (observation.running) observation.controller?.abort();
        }
        return;
      }
      const observation: RenameObservation = {
        paths: [change.previousPath!, change.path], boundPath: change.previousPath!,
        bookEvents: new Set(), invalid: false, running: false,
      };
      renames.add(observation);
      schedule(change, observation);
    });

    const unsubscribe = () => {
      if (!live) return;
      live = false;
      context.signal.removeEventListener("abort", unsubscribe);
      for (const controller of pending) controller.abort();
      pending.clear();
      renames.clear();
      if (stop === unsubscribe) stop = undefined;
      // A throwing host detach cannot keep any queued authority alive.
      detach();
    };
    stop = unsubscribe;
    context.signal.addEventListener("abort", unsubscribe, { once: true });
    if (context.signal.aborted) unsubscribe();
    return okResult(context.operationId, unsubscribe);
  }

  function matchesCommittedSourceRename(document: BookDocumentV3, expected: SourceIdentity): boolean {
    const byBook = committedSources.get(document.bookId);
    if (!byBook || expected.sha256 !== document.source.sha256 || expected.byteSize !== document.source.byteSize) return false;
    const target = sourceKey(document.source);
    const visited = new Set<string>();
    let current = expected;
    while (!visited.has(sourceKey(current))) {
      const key = sourceKey(current);
      if (key === target) return true;
      visited.add(key);
      const next = byBook.get(key);
      if (!next) return false;
      current = next;
    }
    return false;
  }

  function diagnostic(document: BookDocumentV3): SourceIssue | undefined {
    const issue = issues.get(document.bookId);
    if (!issue || issue.source.path !== document.source.path || issue.source.sha256 !== document.source.sha256
      || issue.source.byteSize !== document.source.byteSize) return undefined;
    return issue.kind;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    stop?.();
    issues.clear();
  }

  return { start, matchesCommittedSourceRename, diagnostic, dispose };
}
