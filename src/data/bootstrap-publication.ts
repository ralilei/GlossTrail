import { createWorkspacePaths, isInternalArtifactRoot, internalArtifactNamespace } from "./v3-paths";
import { workspacePaths } from "./v3-paths";
import type { BootstrapPublicationWitness, VaultAdapter } from "./adapter-contracts";
import { createDomainError, errorResult, isResult, isStableId, okResult, type OperationContext, type Result } from "./contracts";
import { isJsonStagingRoot } from "./v3-paths";
import { retireSettledWorkingCopy } from "./working-copy-retirement";
import type { BackupInventoryFile, WriteReceipt } from "./reader-data-contracts";
import { isBookNoteOwnershipLeaf } from "./book-note-ownership";
import { classifyReadingStatsArtifactMember, isReadingStatsArtifactDirectory, READING_STATS_ARTIFACT_NAME, READING_STATS_ARTIFACT_PATH,
  READING_STATS_ARTIFACT_MAX_BYTES } from "./reading-stats-artifact";
import { portableSourcePathKey } from "./v3-paths";

/** This is a finite bootstrap protocol, not a writer transaction or a per-step journal. */
export const BOOTSTRAP_ROLES = ["library", "notes", "workspace/books", "workspace/states", "workspace/workspace.json"] as const;
export type BootstrapRole = typeof BOOTSTRAP_ROLES[number];
export type RoleSnapshot = { kind: "folder" | "file"; digest: string } | null;
export type BootstrapRoles = Record<BootstrapRole, RoleSnapshot>;
export interface BootstrapIntent {
  kind: "workspace-role-publication";
  version: 1 | 2;
  operationId: string;
  mode: "empty" | "marker-only" | "new-identity";
  workspaceId: string;
  candidateRoot: string;
  retainedRoot?: string;
  initial: BootstrapRoles;
  target: BootstrapRoles;
  /** Restore-only v2: initial statistics role is vacant; the target may also be vacant. */
  readingStats?: RoleSnapshot;
}
export interface BootstrapCompletion {
  kind: "workspace-role-publication-settled";
  version: 2;
  operationId: string;
  candidateRoot: string;
  workspaceId: string;
  intentSha256: string;
}
export function decodeBootstrapCompletion(
  value: unknown,
  root: string,
): BootstrapCompletion | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as BootstrapCompletion;
  const keys = Object.keys(input);
  const expectedKeys = [
    'kind', 'version', 'candidateRoot', 'operationId', 'workspaceId', 'intentSha256',
  ];
  if (keys.length !== expectedKeys.length || keys.some((key) => !expectedKeys.includes(key))) {
    return undefined;
  }
  if (
    input.kind !== 'workspace-role-publication-settled' ||
    input.version !== 2 ||
    !isJsonStagingRoot(root) ||
    !isInternalArtifactRoot(root) ||
    input.candidateRoot !== root ||
    input.operationId !== root.slice(root.lastIndexOf('/') + 1).slice('ob-ebook-staging-'.length) ||
    !isStableId(input.workspaceId) ||
    !/^[a-f0-9]{64}$/.test(input.intentSha256)
  ) {
    return undefined;
  }
  return { ...input };
}

/** Completion alone never supplies a replay or retirement lease. */
export async function inspectBootstrapCandidateResponsibility(
  vault: VaultAdapter,
  root: string,
  ctx: OperationContext,
): Promise<Result<{ pending: boolean }>> {
  try {
    const outcome = (pending: boolean) => okResult(ctx.operationId, { pending });
    const intentPath = `${root}/bootstrap.json`;
    const settledPath = `${root}/settled.json`;
    const entries = await checked(vault.list(root, ctx), ctx);
    const settlementFile = entries.find((entry) => entry.path === settledPath && entry.kind === 'file');
    let completion: BootstrapCompletion | undefined;
    if (settlementFile) {
      const raw = await checked(vault.read(settledPath, ctx), ctx);
      try {
        completion = decodeBootstrapCompletion(JSON.parse(new TextDecoder().decode(raw)), root);
      } catch {
        // A malformed settlement is not completion evidence; adapter failures still propagate.
      }
    }
    const hasIntent = entries.some((entry) => entry.path === intentPath);
    if (hasIntent && completion) {
      const raw = await checked(vault.read(intentPath, ctx), ctx);
      const intent = decodeBootstrapIntent(JSON.parse(new TextDecoder().decode(raw)));
      if (
        !intent ||
        intent.operationId !== completion.operationId ||
        intent.workspaceId !== completion.workspaceId ||
        intent.candidateRoot !== root ||
        (await bootstrapHash(raw)) !== completion.intentSha256
      ) {
        return outcome(true);
      }
    } else if (hasIntent || (settlementFile && !completion)) {
      return outcome(true);
    }

    const reserved = `${root}/reserved-empty`;
    const roles = BOOTSTRAP_ROLES.slice(0, 4);
    const dirs = new Set([
      root,
      `${root}/workspace`,
      `${root}/workspace/artifacts`,
      reserved,
      `${reserved}/workspace`,
      ...roles.map((role) => `${reserved}/${role}`),
    ]);
    if (!completion) {
      for (const role of roles) dirs.add(`${root}/${role}`);
    }
    for (const dir of dirs) {
      if (!(await checked(vault.exists(dir, ctx), ctx))) continue;
      const seen = new Set<string>();
      for (const entry of await checked(vault.list(dir, ctx), ctx)) {
        const { path, kind } = entry;
        if (seen.has(path)) return outcome(true);
        seen.add(path);
        if (kind === 'folder') {
          if (
            !dirs.has(path) ||
            !path.startsWith(`${dir}/`) ||
            path.lastIndexOf('/') !== dir.length
          ) {
            return outcome(true);
          }
        } else if (
          kind !== 'file' ||
          !completion ||
          dir !== root ||
          (path !== intentPath && path !== settledPath)
        ) {
          return outcome(true);
        }
      }
    }
    return outcome(false);
  } catch (cause) {
    return errorResult(ctx.operationId, error(cause));
  }
}

export interface BootstrapObservation {
  prefix: number;
  total: number;
  complete: boolean;
  sourcePreserved: boolean;
  /** Binds a fresh, explicit continuation to this exact finite slot observation. */
  observationDigest: string;
}
const encoder = new TextEncoder();
export function bootstrapBytes(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

export async function bootstrapHash(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

class BootstrapFailure extends Error {
  constructor(readonly detail: ReturnType<typeof createDomainError>) {
    super(detail.message);
  }
}

function reject(message: string): never {
  throw new BootstrapFailure(createDomainError('conflict', { message }));
}

function stop(context: OperationContext): void {
  if (context.signal.aborted) throw new BootstrapFailure(createDomainError('cancelled'));
}

async function checked<T>(pending: Promise<Result<T>>, context: OperationContext): Promise<T> {
  const result = await pending;
  stop(context);
  if (!isResult(result) || result.operationId !== context.operationId) {
    reject('invalid bootstrap adapter result');
  }
  if (!result.ok) throw new BootstrapFailure(result.error);
  return result.value;
}

function error(cause: unknown): ReturnType<typeof createDomainError> {
  return cause instanceof BootstrapFailure
    ? cause.detail
    : createDomainError('failed', { message: 'bootstrap observation failed', cause });
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const markerRole: BootstrapRole = "workspace/workspace.json";


/** Only the SDK adapter may create and identify these formal ancestors. */
export async function ensureBootstrapContainers(
  vault: VaultAdapter,
  ctx: OperationContext,
): Promise<Result<void>> {
  const root = workspacePaths(vault).V3_ROOT;
  try {
    for (const path of [root, `${root}/workspace`, `${root}/workspace/artifacts`]) {
      if (!(await checked(vault.exists(path, ctx), ctx))) {
        await checked(vault.mkdir(path, ctx), ctx);
      }
      const slash = path.lastIndexOf('/');
      const parent = slash < 0 ? '' : path.slice(0, slash);
      if (parent && (parent === root || parent.startsWith(`${root}/`))) {
        const entries = await checked(vault.list(parent, ctx), ctx);
        const exactFolders = entries.filter((entry) => entry.path === path && entry.kind === 'folder');
        if (exactFolders.length !== 1) {
          reject('bootstrap parent is not one exact SDK folder');
        }
      } else {
        await checked(vault.list(path, ctx), ctx);
      }
    }
    return okResult(ctx.operationId, undefined);
  } catch (cause) {
    return errorResult(ctx.operationId, error(cause));
  }
}

async function envelope(
  vault: VaultAdapter,
  root: string,
  allowed: readonly string[],
  ctx: OperationContext,
): Promise<void> {
  if (!(await checked(vault.exists(root, ctx), ctx))) return;

  const entries = await checked(vault.list(root, ctx), ctx);
  const seen = new Set<string>();
  for (const { path } of entries) {
    if (seen.has(path)) reject('duplicate bootstrap envelope member');
    seen.add(path);
  }

  const prefix = `${root}/`;
  for (const { path, kind } of entries) {
    const leaf = path.slice(prefix.length);
    if (!path.startsWith(prefix) || leaf.includes('/') || !allowed.includes(leaf)) {
      reject('unknown bootstrap envelope member');
    }
    const expected = leaf === 'workspace.json' || leaf === 'bootstrap.json' || leaf === 'settled.json'
      ? 'file'
      : 'folder';
    if (kind !== expected) reject('invalid bootstrap envelope member kind');
  }
}

async function formalEnvelope(vault: VaultAdapter, ctx: OperationContext): Promise<void> {
  const root = workspacePaths(vault).V3_ROOT;
  await envelope(vault, root, ['library', 'notes', 'workspace'], ctx);
  await envelope(vault, `${root}/workspace`, ['books', 'states', 'workspace.json', 'artifacts'], ctx);
}

// Compare the portable key as well as the exact SDK path; a case alias is not vacancy.
async function formalStatsRoleEntry(
  vault: VaultAdapter,
  root: string,
  ctx: OperationContext,
): Promise<boolean> {
  const parent = `${root}/workspace/artifacts`;
  const path = `${root}/${READING_STATS_ARTIFACT_PATH}`;
  const key = portableSourcePathKey(path);
  if (!(await checked(vault.exists(parent, ctx), ctx))) return false;

  const entries = await checked(vault.list(parent, ctx), ctx);
  const matches = entries.filter((entry) => portableSourcePathKey(entry.path) === key);
  if (matches.length > 1 || (matches.length === 1 &&
      (matches[0].path !== path || matches[0].kind !== 'folder'))) {
    reject('ambiguous reading statistics role slot');
  }
  return matches.length === 1;
}

export async function checkReadingStatsRoleVacancy(
  vault: VaultAdapter,
  ctx: OperationContext,
): Promise<Result<void>> {
  try {
    const root = workspacePaths(vault).V3_ROOT;
    const listed = await formalStatsRoleEntry(vault, root, ctx);
    if (listed || await checked(vault.exists(`${root}/${READING_STATS_ARTIFACT_PATH}`, ctx), ctx)) {
      reject('publication requires a vacant reading statistics role');
    }
    return okResult(ctx.operationId, undefined);
  } catch (cause) {
    return errorResult(ctx.operationId, error(cause));
  }
}

type PublicationRole = BootstrapRole | typeof READING_STATS_ARTIFACT_PATH;
type StatsSlot = [string, 'folder'] | [string, number, string];

async function statsFolderSnapshot(entries: StatsSlot[]): Promise<RoleSnapshot> {
  entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return { kind: 'folder', digest: await bootstrapHash(bootstrapBytes(entries)) };
}

async function snapshot(
  vault: VaultAdapter,
  path: string,
  role: PublicationRole,
  ctx: OperationContext,
): Promise<RoleSnapshot> {
  if (!(await checked(vault.exists(path, ctx), ctx))) return null;

  if (role === READING_STATS_ARTIFACT_PATH) {
    const slots: StatsSlot[] = [];
    const directories = [path];
    for (const directory of directories) {
      const prefix = `${directory}/`;
      const seen = new Set<ReturnType<typeof portableSourcePathKey>>();
      const entries = await checked(vault.list(directory, ctx), ctx);
      for (const entry of entries) {
        const leaf = entry.path.slice(prefix.length);
        if (!entry.path.startsWith(prefix) || leaf.length === 0 || leaf.includes('/')) {
          reject('ambiguous reading statistics role member');
        }
        const key = portableSourcePathKey(leaf);
        if (seen.has(key)) reject('ambiguous reading statistics role member');
        seen.add(key);

        const relative = entry.path.slice(path.length + 1);
        if (entry.kind === 'folder' && isReadingStatsArtifactDirectory(relative)) {
          directories.push(entry.path);
          slots.push([relative, 'folder']);
        } else if (entry.kind === 'file' && classifyReadingStatsArtifactMember(relative)) {
          const bytes = await checked(vault.read(entry.path, ctx), ctx);
          if (bytes.length > READING_STATS_ARTIFACT_MAX_BYTES) {
            reject('reading statistics role member is too large');
          }
          slots.push([relative, bytes.length, await bootstrapHash(bytes)]);
        } else {
          reject('unknown reading statistics role member');
        }
      }
    }
    return statsFolderSnapshot(slots);
  }

  if (role === markerRole) {
    const bytes = await checked(vault.read(path, ctx), ctx);
    return { kind: 'file', digest: await bootstrapHash(bytes) };
  }

  const entries = await checked(vault.list(path, ctx), ctx);
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.path)) reject('duplicate bootstrap role member');
    seen.add(entry.path);
  }
  const sorted = [...entries].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const prefix = `${path}/`;
  const members: [string, number, string][] = [];
  for (const entry of sorted) {
    const leaf = entry.path.slice(prefix.length);
    if (!entry.path.startsWith(prefix) || entry.kind !== 'file' || leaf.includes('/')) {
      reject('unknown bootstrap role member');
    }
    const allowed = role === 'library' ? leaf.endsWith('.epub')
      : role === 'notes' ? leaf.endsWith('.md')
      : /^[A-Za-z0-9_-]{1,128}\.json$/.test(leaf) ||
        (role === 'workspace/books' && isBookNoteOwnershipLeaf(leaf));
    if (!allowed) reject('unknown bootstrap role member');
    const bytes = await checked(vault.read(entry.path, ctx), ctx);
    members.push([leaf, bytes.length, await bootstrapHash(bytes)]);
  }
  return { kind: 'folder', digest: await bootstrapHash(bootstrapBytes(members)) };
}

export async function captureBootstrapRoles(
  vault: VaultAdapter,
  root: string,
  ctx: OperationContext,
): Promise<Result<BootstrapRoles>> {
  const formalRoot = workspacePaths(vault).V3_ROOT;
  try {
    if (root === formalRoot) await formalEnvelope(vault, ctx);
    const roles = {} as BootstrapRoles;
    for (const role of BOOTSTRAP_ROLES) {
      roles[role] = await snapshot(vault, `${root}/${role}`, role, ctx);
    }
    return okResult(ctx.operationId, roles);
  } catch (cause) {
    return errorResult(ctx.operationId, error(cause));
  }
}

export async function logicalEmptyBootstrapTarget(
  vault: VaultAdapter,
  ctx: OperationContext,
): Promise<Result<BootstrapRoles>> {
  const result = await captureBootstrapRoles(vault, workspacePaths(vault).V3_ROOT, ctx);
  if (!result.ok) return result;

  const emptyDigest = await bootstrapHash(bootstrapBytes([]));
  for (const role of BOOTSTRAP_ROLES) {
    const value = result.value[role];
    if (value && (role === markerRole || value.digest !== emptyDigest)) {
      return errorResult(ctx.operationId, createDomainError('conflict', {
        message: 'bootstrap requires absent or verified empty formal roles',
      }));
    }
  }
  return result;
}

export async function restoreReadingStatsRole(
  files: readonly BackupInventoryFile[],
): Promise<RoleSnapshot> {
  const prefix = `${READING_STATS_ARTIFACT_PATH}/`;
  const members: StatsSlot[] = [];
  const directories = new Set<string>();
  for (const file of files) {
    if (file.kind !== 'reading-stats') continue;
    const relative = file.path.slice(prefix.length);
    members.push([relative, file.bytes, file.sha256]);
    const segments = relative.split('/');
    for (let end = 1; end < segments.length; end += 1) {
      directories.add(segments.slice(0, end).join('/'));
    }
  }
  if (members.length === 0) return null;
  const folders = Array.from(directories, (relative): StatsSlot => [relative, 'folder']);
  return statsFolderSnapshot([...members, ...folders]);
}

/** Persisted summaries have fixed roles, never caller-selected paths or a role progress bitmap. */
export function decodeBootstrapIntent(value: unknown, restoreRoles?: true): BootstrapIntent | undefined {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const input = value as Record<string, unknown>;
    const { mode, version } = input;
    const expectedKeys = ['kind', 'version', 'operationId', 'mode', 'workspaceId', 'candidateRoot', 'initial', 'target'];
    if (mode === 'new-identity') expectedKeys.push('retainedRoot');
    if (version === 2) expectedKeys.push('readingStats');
    const keys = Object.keys(input);
    if (keys.length !== expectedKeys.length || keys.some((key) => !expectedKeys.includes(key))) {
      return undefined;
    }
    const { kind, operationId, workspaceId, candidateRoot } = input as unknown as BootstrapIntent;
    if (
      kind !== 'workspace-role-publication' ||
      (version !== 1 && (version !== 2 || restoreRoles !== true)) ||
      (mode !== 'empty' && mode !== 'marker-only' && mode !== 'new-identity') ||
      !isStableId(operationId) ||
      !isStableId(workspaceId) ||
      !isJsonStagingRoot(candidateRoot) ||
      !isInternalArtifactRoot(candidateRoot)
    ) {
      return undefined;
    }
    if (version === 2) {
      const stats = input.readingStats as { kind: unknown; digest: string } | null;
      if (
        mode !== 'empty' ||
        (stats !== null && (
          !stats || Object.keys(stats).length !== 2 ||
          stats.kind !== 'folder' || !/^[0-9a-f]{64}$/.test(stats.digest)
        ))
      ) {
        return undefined;
      }
    }
    const id = candidateRoot.slice(candidateRoot.lastIndexOf('/') + 1).slice('ob-ebook-staging-'.length);
    if (operationId !== id) return undefined;
    if (mode === 'new-identity' && input.retainedRoot !== `${internalArtifactNamespace(candidateRoot)}/retained-${id}`) {
      return undefined;
    }

    for (const roles of [input.initial, input.target]) {
      if (!roles || typeof roles !== 'object') return undefined;
      const roleKeys = Object.keys(roles);
      if (
        roleKeys.length !== BOOTSTRAP_ROLES.length ||
        roleKeys.some((key) => !BOOTSTRAP_ROLES.some((role) => role === key))
      ) {
        return undefined;
      }
      for (const role of BOOTSTRAP_ROLES) {
        const slot = (roles as Record<string, unknown>)[role] as { kind: unknown; digest: string } | null;
        if (
          slot !== null && (
            !slot || Object.keys(slot).length !== 2 ||
            slot.kind !== (role === markerRole ? 'file' : 'folder') ||
            !/^[0-9a-f]{64}$/.test(slot.digest)
          )
        ) {
          return undefined;
        }
      }
    }

    const initial = input.initial as Record<string, { digest: string } | null>;
    const target = input.target as Record<string, unknown>;
    const emptyDigest = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
    for (const role of BOOTSTRAP_ROLES) {
      const before = initial[role];
      const after = target[role];
      if (after === null) return undefined;
      if (role === markerRole) {
        if (mode !== 'new-identity' && before !== null) return undefined;
      } else {
        if (mode === 'empty' && before !== null && before?.digest !== emptyDigest) return undefined;
        if (mode === 'new-identity' && before === null) return undefined;
        if (mode === 'marker-only' && !same(before, after)) return undefined;
      }
    }
    return structuredClone(value as BootstrapIntent);
  } catch {
    return undefined;
  }
}

function bootstrapTargetRoot(intent: BootstrapIntent): string {
  const suffix = '/workspace/artifacts';
  const namespace = internalArtifactNamespace(intent.candidateRoot);
  if (!namespace) reject('invalid bootstrap target namespace');
  return namespace.slice(0, -suffix.length);
}

type Move = { from: string; to: string; role: PublicationRole };

function publication(intent: BootstrapIntent): {
  slots: Map<string, { role: PublicationRole; value: RoleSnapshot }>;
  moves: Move[];
  preservationEnd: number;
} {
  const root = createWorkspacePaths(bootstrapTargetRoot(intent)).V3_ROOT;
  const candidate = intent.candidateRoot;
  const slots = new Map<string, { role: PublicationRole; value: RoleSnapshot }>();
  const moves: Move[] = [];

  // Slot insertion order is part of the observation digest.
  for (const role of BOOTSTRAP_ROLES) {
    const formal = `${root}/${role}`;
    slots.set(formal, { role, value: intent.initial[role] });
    slots.set(`${candidate}/${role}`, {
      role,
      value: intent.mode === 'marker-only' && role !== markerRole ? null : intent.target[role],
    });
    if (intent.mode === 'empty' && role !== markerRole) {
      const reserved = `${candidate}/reserved-empty/${role}`;
      slots.set(reserved, { role, value: null });
      if (intent.initial[role]) moves.push({ from: formal, to: reserved, role });
    }
    if (intent.mode === 'new-identity') {
      slots.set(`${intent.retainedRoot!}/${role}`, { role, value: null });
    }
  }

  if (intent.mode === 'new-identity') {
    const retained = intent.retainedRoot!;
    // Withdrawing an existing marker precedes preserving old payload, but it may be absent.
    if (intent.initial[markerRole]) {
      moves.push({ from: `${root}/${markerRole}`, to: `${retained}/${markerRole}`, role: markerRole });
    }
    for (const role of BOOTSTRAP_ROLES) {
      if (role !== markerRole && intent.initial[role]) {
        moves.push({ from: `${root}/${role}`, to: `${retained}/${role}`, role });
      }
    }
  }
  const preservationEnd = moves.length;

  const statsRole = READING_STATS_ARTIFACT_PATH;
  const formalStats = `${root}/${statsRole}`;
  const candidateStats = `${candidate}/${statsRole}`;
  if (intent.version === 2) {
    slots.set(formalStats, { role: statsRole, value: null });
    slots.set(candidateStats, { role: statsRole, value: intent.readingStats ?? null });
  }

  for (const role of BOOTSTRAP_ROLES) {
    if (role === markerRole && intent.readingStats) {
      moves.push({ from: candidateStats, to: formalStats, role: statsRole });
    }
    if (intent.mode !== 'marker-only' || role === markerRole) {
      moves.push({ from: `${candidate}/${role}`, to: `${root}/${role}`, role });
    }
  }
  return { slots, moves, preservationEnd };
}

export async function observeBootstrapPublication(
  vault: VaultAdapter,
  input: BootstrapIntent,
  context: OperationContext,
): Promise<Result<BootstrapObservation>> {
  try {
    const intent = decodeBootstrapIntent(input, true);
    if (!intent || bootstrapTargetRoot(intent) !== workspacePaths(vault).V3_ROOT) {
      reject('invalid bootstrap role intent or target scope');
    }

    await formalEnvelope(vault, context);
    if (intent.mode === 'new-identity') {
      await checked(checkReadingStatsRoleVacancy(vault, context), context);
    }

    const candidate = intent.candidateRoot;
    const candidateWorkspace = `${candidate}/workspace`;
    await envelope(vault, candidate,
      ['library', 'notes', 'workspace', 'reserved-empty', 'bootstrap.json', 'settled.json'], context);
    await envelope(vault, candidateWorkspace, intent.readingStats
      ? ['books', 'states', 'workspace.json', 'artifacts']
      : ['books', 'states', 'workspace.json'], context);
    if (intent.readingStats) {
      await envelope(vault, `${candidateWorkspace}/artifacts`, [READING_STATS_ARTIFACT_NAME], context);
    }
    const reserved = `${candidate}/reserved-empty`;
    await envelope(vault, reserved, ['library', 'notes', 'workspace'], context);
    await envelope(vault, `${reserved}/workspace`, ['books', 'states'], context);
    if (intent.retainedRoot) {
      await envelope(vault, intent.retainedRoot, ['library', 'notes', 'workspace'], context);
      await envelope(vault, `${intent.retainedRoot}/workspace`, ['books', 'states', 'workspace.json'], context);
    }

    const { slots, moves, preservationEnd } = publication(intent);
    const actual = new Map<string, RoleSnapshot>();
    for (const [path, { role }] of slots) {
      actual.set(path, await snapshot(vault, path, role, context));
    }
    if (intent.version === 2) {
      const root = workspacePaths(vault).V3_ROOT;
      const listed = await formalStatsRoleEntry(vault, root, context);
      if (listed !== Boolean(actual.get(`${root}/${READING_STATS_ARTIFACT_PATH}`))) {
        reject('reading statistics role listing changed');
      }
    }
    const observationDigest = await bootstrapHash(bootstrapBytes([...actual]));

    const total = moves.length;
    for (let prefix = 0; prefix <= total; prefix += 1) {
      let matches = true;
      for (const [path, { value }] of slots) {
        if (!same(value, actual.get(path))) {
          matches = false;
          break;
        }
      }
      if (matches) {
        return okResult(context.operationId, {
          prefix,
          total,
          complete: prefix === total,
          sourcePreserved: prefix >= preservationEnd,
          observationDigest,
        });
      }
      if (prefix < total) {
        const move = moves[prefix];
        const source = slots.get(move.from)!;
        const target = slots.get(move.to)!;
        target.value = source.value;
        source.value = null;
      }
    }
    reject('bootstrap slots are not one reachable publication prefix; inspect without replay');
  } catch (cause) {
    return errorResult(context.operationId, error(cause));
  }
}

const witnessOwners = new WeakMap<BootstrapPublicationWitness, { vault: VaultAdapter; intent: string }>();
export async function captureBootstrapPublication(
  vault: VaultAdapter,
  intent: BootstrapIntent,
  context: OperationContext,
): Promise<Result<{ observation: BootstrapObservation; witness: BootstrapPublicationWitness }>> {
  let witness: BootstrapPublicationWitness | undefined;
  try {
    if (!vault.captureBootstrapPublicationWitness) {
      throw new BootstrapFailure(createDomainError('unsupported', {
        message: 'bootstrap SDK object witness capability is unavailable',
      }));
    }
    const scope = {
      candidateRoot: intent.candidateRoot,
      mode: intent.mode,
      ...(intent.retainedRoot ? { retainedRoot: intent.retainedRoot } : {}),
      ...(intent.version === 2 ? { readingStats: true as const } : {}),
    };
    witness = await checked(vault.captureBootstrapPublicationWitness(scope, context), context);
    const observation = await checked(observeBootstrapPublication(vault, intent, context), context);
    await checked(witness.verify(context), context);
    witnessOwners.set(witness, { vault, intent: JSON.stringify(intent) });
    return okResult(context.operationId, { observation, witness });
  } catch (cause) {
    witness?.release();
    return errorResult(context.operationId, error(cause));
  }
}

export async function publishBootstrapRoles(
  vault: VaultAdapter,
  intent: BootstrapIntent,
  context: OperationContext,
  expectedObservationDigest?: string,
  evidence: readonly { path: string; bytes: Uint8Array }[] = [],
  witness?: BootstrapPublicationWitness,
  options?: { retainWitness: true },
): Promise<Result<BootstrapObservation>> {
  const retainWitness = Boolean(witness) && options?.retainWitness === true;
  let dispatched = false;
  try {
    if (!witness) {
      const captured = await checked(captureBootstrapPublication(vault, intent, context), context);
      witness = captured.witness;
    }
    const owner = witnessOwners.get(witness);
    if (!owner || owner.vault !== vault || owner.intent !== JSON.stringify(intent)) {
      reject('bootstrap witness does not belong to this adapter and original intent');
    }
    await checked(witness.verify(context), context);
    let observed = await checked(observeBootstrapPublication(vault, intent, context), context);
    if (expectedObservationDigest !== undefined && observed.observationDigest !== expectedObservationDigest) {
      reject('bootstrap continuation preview is stale');
    }

    const { moves } = publication(intent);
    for (let index = observed.prefix; index < moves.length; index += 1) {
      stop(context);
      const fresh = await checked(observeBootstrapPublication(vault, intent, context), context);
      if (fresh.prefix !== index) {
        reject('bootstrap slots changed before publication');
      }
      for (const entry of evidence) {
        const actual = await checked(vault.read(entry.path, context), context);
        if (actual.length !== entry.bytes.length || actual.some((byte, offset) => byte !== entry.bytes[offset])) {
          reject('bootstrap immutable intent/provenance changed before role dispatch');
        }
      }
      const move = moves[index];
      dispatched = true;
      await checked(witness.rename(move.from, move.to, context), context);
      observed = await checked(observeBootstrapPublication(vault, intent, context), context);
      if (observed.prefix !== index + 1) {
        reject('bootstrap role move was not independently confirmed');
      }
    }
    return okResult(context.operationId, observed);
  } catch (cause) {
    if (!dispatched) {
      return errorResult(context.operationId, error(cause));
    }
    // Observation after an ambiguous move never dispatches its successor.
    const recovery = { ...context, signal: new AbortController().signal };
    const observed = await observeBootstrapPublication(vault, intent, recovery);
    const objects = witness ? await witness.verify(recovery) : undefined;
    if (observed.ok && observed.value.complete && objects?.ok) {
      return observed;
    }
    return errorResult(context.operationId, createDomainError('partial', {
      message: 'bootstrap role publication stopped; fresh preview and explicit continuation required',
      cause: {
        kind: 'workspace-activation-incomplete',
        stage: intent.candidateRoot,
        expectedWorkspaceId: intent.workspaceId,
        operationId: intent.operationId,
        candidateRoot: intent.candidateRoot,
        observation: observed.ok ? observed.value : observed.error,
        error: error(cause),
      },
    }));
  } finally {
    if (!retainWitness) {
      witness?.release();
    }
  }
}

export async function retireBootstrapCandidate(
  vault: VaultAdapter,
  intent: BootstrapIntent,
  context: OperationContext,
  records: readonly { path: string; expectedRaw: Uint8Array }[] = [],
  expectedMarker?: Uint8Array,
): Promise<WriteReceipt> {
  const { V3_ROOT } = workspacePaths(vault);
  try {
    const candidate = intent.candidateRoot;
    const empty = `${candidate}/reserved-empty`;
    const paths = [
      candidate,
      `${candidate}/workspace`,
      ...(intent.readingStats ? [`${candidate}/workspace/artifacts`] : []),
      empty,
      `${empty}/workspace`,
      ...BOOTSTRAP_ROLES.slice(0, 4).map((role) => `${empty}/${role}`),
    ];
    const directories: string[] = [];
    for (const path of paths) {
      if (await checked(vault.exists(path, context), context)) {
        directories.push(path);
      }
    }
    const markerPath = `${V3_ROOT}/${markerRole}`;
    const marker = await checked(vault.read(markerPath, context), context);
    if (expectedMarker && (
      marker.length !== expectedMarker.length || marker.some((byte, offset) => byte !== expectedMarker[offset])
    )) {
      reject('bootstrap formal marker changed before retirement');
    }
    // Delegate directly so asynchronous retirement failures are not classified as inspection failures.
    return retireSettledWorkingCopy(vault, {
      kind: 'json-replacement',
      root: candidate,
      directories,
      files: [...records],
      guards: [{ path: markerPath, expectedRaw: marker }],
    }, context);
  } catch {
    return {
      cleanup: {
        status: 'retained',
        path: intent.candidateRoot,
        reason: 'bootstrap-cleanup-inspection-failed',
      },
    };
  }
}

export async function prepareBootstrapSlots(
  vault: VaultAdapter,
  intent: BootstrapIntent,
  context: OperationContext,
): Promise<Result<void>> {
  try {
    let directories: string[] = [];
    if (intent.mode === 'new-identity') {
      directories = [intent.retainedRoot!, `${intent.retainedRoot}/workspace`];
    } else if (intent.mode === 'empty' && BOOTSTRAP_ROLES.slice(0, 4).some((role) => intent.initial[role])) {
      const reserved = `${intent.candidateRoot}/reserved-empty`;
      directories = [reserved, `${reserved}/workspace`];
    }
    for (const path of directories) await checked(vault.mkdir(path, context), context);

    return okResult(context.operationId, undefined);
  } catch (cause) {
    return errorResult(context.operationId, error(cause));
  }
}
