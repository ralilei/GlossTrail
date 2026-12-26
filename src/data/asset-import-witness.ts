import { createWorkspacePaths } from "./v3-paths";
import type { AssetImportPublicationWitness, AssetImportWitnessRequest } from "./adapter-contracts";
import { createDomainError, errorResult, isStableId, okResult, type OperationContext, type Result } from "./contracts";
import type { WriteReceipt } from "./reader-data-contracts";
import { isAssetImportRoot, V3_ROOT } from "./v3-paths";

interface ObjectHost {
  lookup(path: string): object | null;
  describe(node: object): { path: string; kind: "file" | "folder"; children?: readonly object[] };
  physical(paths: readonly string[], context: OperationContext): Promise<Result<void>>;
  mkdir(path: string, context: OperationContext, fence: () => void): Promise<Result<object>>;
  create(path: string, bytes: Uint8Array, context: OperationContext, fence: () => void): Promise<Result<object>>;
  rename(from: string, to: string, context: OperationContext, fence: () => void): Promise<Result<WriteReceipt>>;
}
const ROLE_FILES = { source: "source.epub", note: "note.md", state: "state.json", book: "book.json" } as const;
const roles: readonly (keyof typeof ROLE_FILES)[] = ["source", "note", "state", "book"];
/** Finite four-file witness. Byte/semantic proof belongs to AssetImports; no path permission is inferred from hashes. */
export function captureAssetImportObjectWitness(request: AssetImportWitnessRequest, host: ObjectHost, workspaceRoot = V3_ROOT): AssetImportPublicationWitness {
  const { V3_ROOT, V3_ARTIFACTS, V3_MARKER, isAssetImportCandidateMove, pattern } = createWorkspacePaths(workspaceRoot);
  const root = request.operationRoot, candidate = `${root}/candidate`;
  const outputs = request.outputs.map(output => ({ ...output }));
  const reject = (message: string): never => { throw new Error(message); };
  const invalidScope = () => reject("Invalid single-book witness scope");
  if (!isAssetImportRoot(root) || !isStableId(request.bookId) || outputs.length < 2 || outputs.length > 4) invalidScope();
  const ordered = roles.filter(role => outputs.some(output => output.role === role));
  if (ordered.length !== outputs.length || ordered.some((role, index) => outputs[index]?.role !== role) ||
      !ordered.includes("book") || !ordered.includes("state")) invalidScope();

  const moves = outputs.map(output => ({ from: `${candidate}/${ROLE_FILES[output.role]}`, to: output.targetPath }));
  if (moves.some(move => !isAssetImportCandidateMove(move.from, move.to, request.bookId)) || request.vacantPaths.length > 2 ||
      request.vacantPaths.some(path => !pattern(/^(library\/[^/]+\.epub|notes\/[^/]+\.md)$/).test(path))) invalidScope();

  const dirname = (path: string) => path.slice(0, path.lastIndexOf("/"));
  const parents = new Set([V3_ROOT, `${V3_ROOT}/workspace`]);
  if (root.startsWith(`${V3_ARTIFACTS}/`)) parents.add(V3_ARTIFACTS);
  parents.add(root);
  for (const move of moves) parents.add(dirname(move.to));
  for (const path of request.vacantPaths.map(dirname)) parents.add(path);
  const intentPath = `${root}/intent.json`, resultPath = `${root}/result.json`;
  const files = [V3_MARKER, intentPath, resultPath, ...request.vacantPaths];
  for (const move of moves) files.push(move.from, move.to);
  const paths = [...parents, candidate, ...files];
  if (new Set(paths).size !== paths.length) reject("Ambiguous single-book witness paths");
  const pins = new Map<string, object | null>();
  for (const path of paths) pins.set(path, host.lookup(path));
  let released = false, poisoned = false, moving: { from: string; to: string; node: object } | undefined;
  const reconcile = () => {
    if (moving && host.lookup(moving.from) === null && host.lookup(moving.to) === moving.node) {
      pins.set(moving.from, null); pins.set(moving.to, moving.node); moving = undefined;
    }
  };
  const rootSlots = [intentPath, resultPath, candidate];
  const candidateSlots = moves.map(move => move.from);
  const checkEnvelope = (path: string, slots: readonly string[]) => {
    const node = pins.get(path);
    if (!node) return;
    const children = host.describe(node).children;
    const changed = () => reject("Unknown or changed single-book envelope member");
    if (!children || new Set(children).size !== children.length) return changed();
    for (const child of children) {
      const childPath = host.describe(child).path;
      if (!slots.includes(childPath) || pins.get(childPath) !== child) changed();
    }
    for (const slot of slots) {
      if (pins.get(slot) && !children.includes(pins.get(slot)!)) changed();
    }
  };
  const check = () => {
    if (released) reject("Single-book witness was released");
    reconcile();
    for (const [path, node] of pins) {
      if (host.lookup(path) !== node || node && host.describe(node).path !== path) reject("Single-book SDK object or absence changed");
      if (!node) continue;
      const kind = parents.has(path) || path === candidate ? "folder" : "file";
      if (host.describe(node).kind !== kind) reject("Single-book SDK object kind changed");
    }
    for (const path of parents) if (!pins.get(path)) reject("Single-book stable parent is missing");
    if (!pins.get(V3_MARKER) || !pins.get(intentPath)) reject("Single-book marker or intent is missing");
    checkEnvelope(root, rootSlots);
    checkEnvelope(candidate, candidateSlots);
  };
  check();
  const failure = (context: OperationContext, cause: unknown) => errorResult<never>(context.operationId,
    createDomainError("conflict", { message: "Single-book publication witness refused changed or uncertain objects", cause }));
  async function verify(context: OperationContext): Promise<Result<void>> {
    try {
      check();
      const physical = await host.physical(paths, context);
      if (!physical.ok) return physical;
      check();
      return okResult(context.operationId, undefined);
    } catch (cause) {
      return failure(context, cause);
    }
  }
  async function dispatch(context: OperationContext, action: (fence: () => void) => Promise<Result<WriteReceipt>>): Promise<Result<WriteReceipt>> {
    if (poisoned) return failure(context, "A dispatched failure requires a fresh explicit preview");
    const verified = await verify(context);
    if (!verified.ok) return verified;
    const fence = () => {
      if (context.signal.aborted) reject("Single-book publication cancelled");
      check();
    };
    try {
      fence();
      const result = await action(fence);
      if (!result.ok) poisoned = true;
      return result;
    } catch (cause) {
      poisoned = true;
      return failure(context, cause);
    }
  }
  return {
    verify,
    ensureCandidate: context => dispatch(context, async fence => {
      if (pins.get(candidate)) return okResult(context.operationId, { path: candidate });
      const created = await host.mkdir(candidate, context, fence);
      if (!created.ok) return created;
      if (host.lookup(candidate) !== created.value || host.describe(created.value).kind !== "folder") reject("Created candidate directory was replaced");
      pins.set(candidate, created.value); check(); return okResult(context.operationId, { path: candidate });
    }),
    create: (path, bytes, context) => dispatch(context, async fence => {
      if (path !== resultPath && !candidateSlots.includes(path)) reject("Not a fixed single-book preparation member");
      if (pins.get(path) !== null) reject("Single-book create slot is not absent");
      const created = await host.create(path, Uint8Array.from(bytes), context, fence);
      if (!created.ok) return created;
      if (host.lookup(path) !== created.value || host.describe(created.value).kind !== "file") reject("Created single-book object was replaced");
      pins.set(path, created.value); check(); return okResult(context.operationId, { path });
    }),
    rename: (from, to, context) => dispatch(context, async fence => {
      if (!moves.some(move => move.from === from && move.to === to) || !pins.get(from) || pins.get(to) !== null) {
        reject("Not a remaining single-book role move");
      }
      moving = { from, to, node: pins.get(from)! };
      const result = await host.rename(from, to, context, fence);
      // An independently observable original moved reference is not promotion of a failed call.
      reconcile();
      if (result.ok) { if (moving) reject("Successful single-book move did not preserve its object"); check(); }
      return result;
    }),
    release: () => { released = true; },
  };
}
