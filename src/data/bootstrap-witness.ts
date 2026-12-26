import { createWorkspacePaths } from "./v3-paths";
import type { BootstrapPublicationWitness, BootstrapWitnessRequest } from "./adapter-contracts";
import { createDomainError, errorResult, okResult, operationContextError, type OperationContext, type Result } from "./contracts";
import type { WriteReceipt } from "./reader-data-contracts";
import { artifactBasename, isJsonStagingRoot, portableSourcePathKey, V3_ROOT } from "./v3-paths";
import { classifyReadingStatsArtifactMember, isReadingStatsArtifactDirectory, READING_STATS_ARTIFACT_PATH } from "./reading-stats-artifact";

const roles = ["library", "notes", "workspace/books", "workspace/states", "workspace/workspace.json"] as const;
export interface BootstrapWitnessHost {
  lookup(path: string): object | null;
  describe(node: object): { path: string; kind: "folder" | "file"; children?: readonly object[] };
  /** Must invoke fence after its last asynchronous preflight and immediately before host rename. */
  rename(from: string, to: string, context: OperationContext, fence: () => void): Promise<Result<WriteReceipt>>;
}
/** SDK references live only in this one attempt. No lookup of matching bytes can renew a reference. */
export function captureBootstrapObjectWitness(
  request: BootstrapWitnessRequest,
  host: BootstrapWitnessHost,
  workspaceRoot = V3_ROOT,
): BootstrapPublicationWitness {
  const { V3_ROOT: root, V3_ARTIFACTS: artifacts } =
    createWorkspacePaths(workspaceRoot);
  const { candidateRoot: candidate, mode, retainedRoot: retained, readingStats } =
    request;

  if (
    (mode !== 'empty' && mode !== 'marker-only' && mode !== 'new-identity') ||
    typeof candidate !== 'string' ||
    !isJsonStagingRoot(candidate) ||
    (!candidate.startsWith(`${artifacts}/`) &&
      !(mode === 'marker-only' &&
        !candidate.includes('/') &&
        candidate === candidate.toLowerCase())) ||
    (readingStats !== undefined && (readingStats !== true || mode !== 'empty'))
  ) {
    throw new Error('invalid fixed bootstrap witness layout');
  }

  const id = artifactBasename(candidate).slice('ob-ebook-staging-'.length);
  if (
    mode === 'new-identity'
      ? retained !== `${artifacts}/retained-${id}`
      : retained !== undefined
  ) {
    throw new Error('invalid fixed bootstrap witness layout');
  }

  const preparationOnly = host.lookup(candidate) === null;
  const markerRole = 'workspace/workspace.json';
  const reserved = `${candidate}/reserved-empty`;
  const slots = new Set<string>();
  const edges = new Set<string>();
  const formalContainers = [root, `${root}/workspace`, artifacts];
  const containers = new Set<string>([
    ...formalContainers,
    candidate,
    `${candidate}/workspace`,
  ]);

  function edgeKey(from: string, to: string): string {
    return from + '\n' + to;
  }

  for (const role of roles) {
    const formalSlot = `${root}/${role}`;
    const candidateSlot = `${candidate}/${role}`;
    slots.add(formalSlot);
    slots.add(candidateSlot);
    if (mode === 'empty' && role !== markerRole) {
      const reservedSlot = `${reserved}/${role}`;
      slots.add(reservedSlot);
      edges.add(edgeKey(formalSlot, reservedSlot));
    }
    if (mode === 'new-identity') {
      const retainedSlot = `${retained}/${role}`;
      slots.add(retainedSlot);
      edges.add(edgeKey(formalSlot, retainedSlot));
    }
    if (mode !== 'marker-only' || role === markerRole) {
      edges.add(edgeKey(candidateSlot, formalSlot));
    }
  }

  const protectStats = readingStats === true || mode === 'new-identity';
  const formalStats = `${root}/${READING_STATS_ARTIFACT_PATH}`;
  const candidateStats = `${candidate}/${READING_STATS_ARTIFACT_PATH}`;
  if (protectStats) slots.add(formalStats);
  if (readingStats === true) {
    containers.add(`${candidate}/workspace/artifacts`);
    slots.add(candidateStats);
    edges.add(edgeKey(candidateStats, formalStats));
  }
  if (mode === 'empty') {
    containers.add(reserved);
    containers.add(`${reserved}/workspace`);
  }
  if (retained) {
    containers.add(retained);
    containers.add(`${retained}/workspace`);
  }

  const evidence = `${artifacts}/ob-ebook-restore-activation-${id}`;
  containers.add(evidence);
  slots.add(`${candidate}/bootstrap.json`);
  slots.add(`${candidate}/settled.json`);
  slots.add(`${evidence}/activation.json`);
  slots.add(`${evidence}/backup-manifest.json`);
  slots.add(`${evidence}/marker.json`);

  type FrozenObject =
    | { node: null }
    | {
        node: object;
        kind: 'folder' | 'file';
        children?: ReadonlyMap<string, object>;
      };
  const expected = new Map<string, FrozenObject>();

  function descendants(path: string, node: object): Map<string, object> {
    const found = new Map<string, object>();
    const queue = [{ path, node }];
    const statsInventory =
      readingStats === true && (path === formalStats || path === candidateStats);

    for (let index = 0; index < queue.length; index += 1) {
      const parent = queue[index];
      const prefix = `${parent.path}/`;
      for (const child of host.describe(parent.node).children ?? []) {
        const item = host.describe(child);
        const relative = item.path.slice(path.length + 1);
        const allowed = statsInventory
          ? item.kind === 'folder' ? isReadingStatsArtifactDirectory(relative) : classifyReadingStatsArtifactMember(relative)
          : item.kind === 'file';
        if (!allowed || !item.path.startsWith(prefix) || item.path.slice(prefix.length).includes('/') ||
            found.has(item.path) || host.lookup(item.path) !== child) {
          throw new Error('bootstrap witness found unknown or duplicate role member');
        }
        found.set(item.path, child);
        if (item.kind === 'folder') queue.push({ path: item.path, node: child });
      }
    }
    return found;
  }

  function freeze(path: string, container: boolean): void {
    const node = host.lookup(path);
    if (node === null) {
      expected.set(path, { node: null });
      return;
    }
    if (mode === 'new-identity' && path === formalStats) {
      throw new Error('new identity cannot adopt reading statistics from the original workspace');
    }
    const { path: describedPath, kind } = host.describe(node);
    if (describedPath !== path) {
      throw new Error('bootstrap witness found aliased SDK object');
    }
    if (container && kind !== 'folder') {
      throw new Error('bootstrap parent is not a folder');
    }
    expected.set(path, slots.has(path) && kind === 'folder'
      ? { node, kind, children: descendants(path, node) }
      : { node, kind });
  }

  // Freeze each originally present formal container as it is found. A preparation
  // witness has no move authority and deliberately ignores its future candidate.
  if (preparationOnly) edges.clear();
  for (const path of [...containers, ...slots]) {
    if (preparationOnly && !(protectStats && path === formalStats || roles.some(role => path === `${root}/${role}`)
      || formalContainers.includes(path) && host.lookup(path))) continue;
    freeze(path, containers.has(path));
  }

  let released = false;
  let poisoned = false;
  let busy = false;

  function assertWitness(): void {
    if (released) throw new Error('bootstrap witness was released');

    if (protectStats) {
      const original = expected.get(formalStats)?.node ?? null;
      const parent = host.lookup(artifacts);
      const children = parent === null ? [] : (host.describe(parent).children ?? []);
      const key = portableSourcePathKey(formalStats);
      const matches = children.filter(
        child => portableSourcePathKey(host.describe(child).path) === key,
      );
      if (matches.length !== (original === null ? 0 : 1) ||
          matches.some(child => child !== original)) {
        throw new Error('bootstrap statistics slot has an aliased or replaced object');
      }
    }

    for (const [path, frozen] of expected) {
      if (host.lookup(path) !== frozen.node) {
        throw new Error('bootstrap SDK object or frozen vacancy changed');
      }
      if (frozen.node === null) continue;
      const current = host.describe(frozen.node);
      if (current.path !== path || current.kind !== frozen.kind) {
        throw new Error('bootstrap SDK identity moved or changed kind');
      }
      if (frozen.children !== undefined) {
        const inventory = descendants(path, frozen.node);
        if (inventory.size !== frozen.children.size) {
          throw new Error('bootstrap role inventory changed');
        }
        for (const [memberPath, member] of inventory) {
          if (frozen.children.get(memberPath) !== member) {
            throw new Error('bootstrap role member object changed');
          }
        }
      }
    }
  }

  function refusal(ctx: OperationContext, cause: unknown): Result<never> {
    return errorResult(ctx.operationId, createDomainError('conflict', {
      message: 'bootstrap SDK object witness changed; fresh explicit preview required',
      cause,
    }));
  }

  function contextRefusal(ctx: OperationContext): Result<never> | undefined {
    const error = operationContextError(ctx);
    if (error) return errorResult(ctx.operationId, error);
    if (ctx.bookId !== undefined) {
      return refusal(ctx, 'bootstrap witness requires whole-workspace context');
    }
    return undefined;
  }

  function cancelled(ctx: OperationContext): Result<never> {
    return errorResult(ctx.operationId, createDomainError('cancelled'));
  }

  return {
    async verify(ctx: OperationContext) {
      const rejected = contextRefusal(ctx);
      if (rejected !== undefined) return rejected;
      if (ctx.signal.aborted) return cancelled(ctx);
      try {
        assertWitness();
        return okResult(ctx.operationId, undefined);
      } catch (cause) {
        poisoned = true;
        return refusal(ctx, cause);
      }
    },

    async rename(from: string, to: string, ctx: OperationContext): Promise<Result<WriteReceipt>> {
      const rejected = contextRefusal(ctx);
      if (rejected !== undefined) return rejected;
      const source = expected.get(from);
      if (
        busy || poisoned || released || !edges.has(edgeKey(from, to)) ||
        source === undefined || source.node === null || expected.get(to)?.node !== null
      ) {
        return refusal(ctx, 'not a vacant fixed bootstrap edge');
      }
      if (ctx.signal.aborted) return cancelled(ctx);

      busy = true;
      const original = source;
      let fenced = false;

      function observeOriginalMove(): void {
        if (released || !fenced || host.lookup(from) !== null ||
            host.lookup(to) !== original.node) return;

        // A confirmed dispatch may move the original even when the host reports failure.
        // Transfer only the captured references; never adopt a newly observed inventory.
        if (original.children === undefined) {
          expected.set(to, original);
        } else {
          const children = new Map<string, object>();
          for (const [path, member] of original.children) {
            children.set(`${to}${path.slice(from.length)}`, member);
          }
          expected.set(to, { node: original.node, kind: original.kind, children });
        }
        expected.set(from, { node: null });
      }

      try {
        assertWitness();
        const result = await host.rename(from, to, ctx, () => {
          assertWitness();
          if (ctx.signal.aborted) throw new Error('bootstrap aborted before dispatch');
          fenced = true;
        });
        observeOriginalMove();
        if (!fenced || !result.ok || ctx.signal.aborted) {
          poisoned = true;
          return result.ok
            ? refusal(ctx, 'late cancellation or missing dispatch fence')
            : result;
        }
        assertWitness();
        return result;
      } catch (cause) {
        poisoned = true;
        observeOriginalMove();
        return refusal(ctx, cause);
      } finally {
        busy = false;
      }
    },

    release(): void {
      released = true;
      poisoned = true;
      expected.clear();
    },
  };
}
