import type { BootstrapPublicationWitness, VaultAdapter, WorkspaceRecoveryRetirementLease } from "./adapter-contracts";
import {
  BOOTSTRAP_ROLES, bootstrapBytes, bootstrapHash, captureBootstrapPublication, captureBootstrapRoles, checkReadingStatsRoleVacancy, decodeBootstrapIntent,
  ensureBootstrapContainers, logicalEmptyBootstrapTarget, observeBootstrapPublication, prepareBootstrapSlots,
  publishBootstrapRoles, retireBootstrapCandidate, type BootstrapIntent, type BootstrapObservation, type BootstrapRoles,
} from "./bootstrap-publication";
import { createDomainError, errorResult, isResult, isStableId, okResult, operationContextError, securityRejected, type DomainError, type OperationContext, type Result } from "./contracts";
import { describeArtifacts } from "./internal-artifact-tools";
import type { WorkspaceRecoveryCheckpoint, WriteReceipt } from "./reader-data-contracts";
import { artifactBasename, workspacePaths } from "./v3-paths";
import { validateWorkspaceMarkerV3 } from "./v3-models";

export const BOOTSTRAP_MARKER = "workspace/workspace.json" as const;
const folderRoles = BOOTSTRAP_ROLES.filter(role => role !== BOOTSTRAP_MARKER);
const decoder = new TextDecoder("utf-8", { fatal: true });
const bootstrapOperationUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function decodeJson(raw: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(raw));
  } catch {
    return undefined;
  }
}

function layoutFor(
  root: string,
  id: string,
  mode: BootstrapIntent['mode'],
  members: readonly string[],
) {
  switch (mode) {
    case 'empty':
      return describeArtifacts({ kind: 'workspace-init', id }, root);
    case 'marker-only':
      return describeArtifacts({ kind: 'workspace-recovery', id, mode: 'original-marker' }, root);
    default:
      return describeArtifacts({
        kind: 'workspace-recovery', id, mode: 'new-identity', memberPaths: members,
      }, root);
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameRoles(a: BootstrapRoles, b: BootstrapRoles): boolean {
  return BOOTSTRAP_ROLES.every((role) =>
    a[role]?.kind === b[role]?.kind && a[role]?.digest === b[role]?.digest,
  );
}

function conflict(message: string): DomainError {
  return createDomainError('conflict', { message });
}

class Refusal extends Error {
  constructor(readonly detail: DomainError) {
    super(detail.message);
  }
}

function demand(value: unknown, message: string): asserts value {
  if (!value) throw new Refusal(conflict(message));
}

function authorize(ctx: OperationContext): void {
  const invalid = operationContextError(ctx);
  if (invalid) throw new Refusal(invalid);
  if (ctx.bookId !== undefined) {
    throw new Refusal(securityRejected('bootstrap requires whole-workspace scope'));
  }
  if (ctx.signal.aborted) {
    throw new Refusal(createDomainError('cancelled'));
  }
}

async function get<T>(pending: Promise<Result<T>>, ctx: OperationContext): Promise<T> {
  const result = await pending;
  authorize(ctx);
  demand(isResult(result) && result.operationId === ctx.operationId, 'invalid bootstrap adapter result');
  if (!result.ok) throw new Refusal(result.error);
  return result.value;
}

async function run<T>(ctx: OperationContext, work: () => Promise<T>): Promise<Result<T>> {
  try {
    authorize(ctx);
    return okResult(ctx.operationId, await work());
  } catch (cause) {
    const error = cause instanceof Refusal
      ? cause.detail
      : createDomainError('partial', { message: 'bootstrap interrupted; inspect original operation', cause });
    return errorResult(ctx.operationId, error);
  }
}

interface OperationRecord { intent: BootstrapIntent; raw: Uint8Array; sha256: string }
interface Completion { record: OperationRecord; terminal: Uint8Array; marker: Uint8Array }
interface Attempt { record: OperationRecord; observation: BootstrapObservation; witness: BootstrapPublicationWitness }
interface RecoveryInventory { observation: BootstrapObservation; source: Map<string, Uint8Array>; target: Map<string, Uint8Array> }

export interface LegacyWorkspaceMarkerTransfer {
  verify(context: OperationContext): Promise<Result<void>>;
  publish(expected: Uint8Array, context: OperationContext): Promise<Result<WriteReceipt>>;
  release(): void;
}

/** One compatibility edge for a selected v1 checkpoint. Never copies, moves or grants cleanup
 * authority over its original external full tree; the Store checks both legacy tree digests. */
export function captureLegacyWorkspaceMarker(
  vault: VaultAdapter,
  checkpoint: WorkspaceRecoveryCheckpoint,
  context: OperationContext,
): Promise<Result<LegacyWorkspaceMarkerTransfer>> {
  return run<LegacyWorkspaceMarkerTransfer>(context, async () => {
    const { operationId, mode, stageRoot, retainedRoot, targetWorkspaceId } = checkpoint;
    demand(
      checkpoint.version === undefined
        && mode === 'original-marker'
        && bootstrapOperationUuid.test(operationId)
        && stageRoot === `ob-ebook-staging-${operationId}`
        && retainedRoot === `ob-ebook-staging-preserved-${operationId}`,
      'not a legacy marker checkpoint',
    );
    if (!vault.captureBootstrapPublicationWitness) {
      throw new Refusal(createDomainError('unsupported', { message: 'legacy marker SDK object witness unavailable' }));
    }
    const witness = await get(vault.captureBootstrapPublicationWitness({
      candidateRoot: stageRoot,
      mode: 'marker-only',
    }, context), context);
    const from = `${stageRoot}/${BOOTSTRAP_MARKER}`;
    const to = workspacePaths(vault).V3_MARKER;
    let spent = false;

    return {
      verify(operation) {
        return witness.verify(operation);
      },
      publish(expected, operation) {
        return run(operation, async () => {
          demand(!spent, 'legacy marker confirmation already spent');
          spent = true;
          const validated = validateWorkspaceMarkerV3(decodeJson(expected));
          demand(
            validated.ok && validated.value.workspaceId === targetWorkspaceId,
            'legacy marker does not match the original workspace identity',
          );
          await get(witness.verify(operation), operation);
          demand(!await get(vault.exists(to, operation), operation), 'legacy marker destination is occupied');
          const actual = await get(vault.read(from, operation), operation);
          demand(sameBytes(actual, expected), 'legacy marker candidate changed after confirmation');
          return get(witness.rename(from, to, operation), operation);
        });
      },
      release() {
        spent = true;
        witness.release();
      },
    };
  });
}

/** Fixed slots for Store initialization and repair only. Backup activation shares the wire grammar,
 * not this authority; legacy external roots are neither adopted nor migrated here. */
export class WorkspaceBootstrapArtifacts {
  static initialization(
    vault: VaultAdapter,
    id: string,
    workspaceId?: string,
  ): WorkspaceBootstrapArtifacts | DomainError {
    return this.bind(vault, id, 'empty', workspaceId);
  }

  static initializationAt(
    vault: VaultAdapter,
    root: string,
    expectedOperation?: string,
  ): WorkspaceBootstrapArtifacts | DomainError {
    if (typeof root !== 'string') return securityRejected('invalid initialization candidate');
    const id = artifactBasename(root).slice('ob-ebook-staging-'.length);
    const op = this.initialization(vault, id);
    if ('code' in op || op.root !== root
      || (expectedOperation !== undefined && op.operationId !== expectedOperation)) {
      return securityRejected('initialization candidate is outside the selected operation and workspace');
    }
    return op;
  }

  static recovery(
    vault: VaultAdapter,
    request: Pick<WorkspaceRecoveryCheckpoint, 'operationId' | 'mode' | 'targetWorkspaceId'>,
  ): WorkspaceBootstrapArtifacts | DomainError {
    return this.bind(
      vault,
      request.operationId,
      request.mode === 'original-marker' ? 'marker-only' : 'new-identity',
      request.targetWorkspaceId,
    );
  }

  static recoveryAt(
    vault: VaultAdapter,
    checkpoint: WorkspaceRecoveryCheckpoint,
  ): WorkspaceBootstrapArtifacts | DomainError {
    const op = this.recovery(vault, checkpoint);
    if ('code' in op || checkpoint.version !== 2
      || op.root !== checkpoint.stageRoot || op.retainedRoot !== checkpoint.retainedRoot) {
      return securityRejected('recovery checkpoint is outside the selected operation and workspace');
    }
    return op;
  }

  private static bind(
    vault: VaultAdapter,
    id: string,
    mode: BootstrapIntent['mode'],
    workspaceId?: string,
  ): WorkspaceBootstrapArtifacts | DomainError {
    if (!bootstrapOperationUuid.test(id)
      || (workspaceId !== undefined && !isStableId(workspaceId))) {
      return securityRejected('invalid bootstrap operation scope');
    }
    const paths = workspacePaths(vault);
    const layout = layoutFor(paths.V3_ROOT, id, mode, []);
    if ('code' in layout) return layout;
    const retainedRoot = mode === 'new-identity'
      ? layout[1].root
      : `${paths.V3_ARTIFACTS}/retained-${id}`;
    return new WorkspaceBootstrapArtifacts(vault, id, mode, layout[0].root, retainedRoot, workspaceId);
  }

  private readonly formal: string;
  private readonly restoreRoot: string;
  private readonly intentPath: string;
  private readonly terminalPath: string;
  private preparation?: BootstrapPublicationWitness;
  private attempt?: Attempt;
  private published = false;
  private completion?: Completion;
  private retirementSelected = false;

  private constructor(
    private readonly vault: VaultAdapter,
    readonly operationId: string,
    private readonly mode: BootstrapIntent['mode'],
    readonly root: string,
    readonly retainedRoot: string,
    private readonly workspaceId?: string,
  ) {
    const { V3_ROOT, V3_ARTIFACTS } = workspacePaths(vault);
    this.formal = V3_ROOT;
    this.restoreRoot = `${V3_ARTIFACTS}/ob-ebook-restore-activation-${operationId}`;
    this.intentPath = `${root}/bootstrap.json`;
    this.terminalPath = `${root}/settled.json`;
  }

  release(): void {
    this.preparation?.release();
    this.preparation = undefined;
    this.attempt?.witness.release();
    this.attempt = undefined;
  }

  private async noRestore(ctx: OperationContext): Promise<void> {
    demand(
      !await get(this.vault.exists(this.restoreRoot, ctx), ctx),
      'backup activation owns this operation identity',
    );
  }

  private async vacant(ctx: OperationContext): Promise<void> {
    await this.noRestore(ctx);
    if (this.mode === 'new-identity') {
      await get(checkReadingStatsRoleVacancy(this.vault, ctx), ctx);
    }
    for (const root of [this.root, this.retainedRoot]) {
      demand(!await get(this.vault.exists(root, ctx), ctx), 'bootstrap operation slot already occupied');
    }
  }

  pinNew(ctx: OperationContext): Promise<Result<void>> {
    return run(ctx, async () => {
      demand(!this.preparation && !this.attempt, 'bootstrap preparation already selected');
      await this.vacant(ctx);
      if (!this.vault.captureBootstrapPublicationWitness) {
        throw new Refusal(createDomainError('unsupported', { message: 'bootstrap SDK object witness unavailable' }));
      }
      this.preparation = await get(this.vault.captureBootstrapPublicationWitness({
        candidateRoot: this.root,
        mode: this.mode,
        ...(this.mode === 'new-identity' ? { retainedRoot: this.retainedRoot } : {}),
      }, ctx), ctx);
    });
  }

  private marker(raw: Uint8Array, id: string): void {
    const validated = validateWorkspaceMarkerV3(decodeJson(raw));
    demand(
      validated.ok && validated.value.workspaceId === id
        && (this.mode !== 'empty' || validated.value.schemaVersion === 3),
      'bootstrap marker does not match the original workspace identity',
    );
  }

  private async roles(files: ReadonlyMap<string, Uint8Array>): Promise<BootstrapRoles> {
    const folders = new Map<string, [string, number, string][]>();
    for (const role of folderRoles) folders.set(role, []);
    const ordered = [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    for (const [path, bytes] of ordered) {
      if (path === BOOTSTRAP_MARKER) continue;
      const role = folderRoles.find((candidate) => path.startsWith(`${candidate}/`));
      demand(role !== undefined, 'unknown bootstrap payload role');
      const leaf = path.slice(role.length + 1);
      demand(leaf.length > 0 && !leaf.includes('/'), 'unknown bootstrap payload role');
      folders.get(role)!.push([leaf, bytes.length, await bootstrapHash(bytes)]);
    }
    const result = {} as BootstrapRoles;
    for (const role of folderRoles) {
      result[role] = { kind: 'folder', digest: await bootstrapHash(bootstrapBytes(folders.get(role)!)) };
    }
    const marker = files.get(BOOTSTRAP_MARKER);
    result[BOOTSTRAP_MARKER] = marker
      ? { kind: 'file', digest: await bootstrapHash(marker) }
      : null;
    return result;
  }

  stage(
    target: ReadonlyMap<string, Uint8Array>,
    context: OperationContext,
    source?: ReadonlyMap<string, Uint8Array>,
  ): Promise<Result<string>> {
    return run(context, async () => {
      const preparation = this.preparation;
      try {
        const workspaceId = this.workspaceId;
        demand(
          preparation && workspaceId && (this.mode === 'empty' ? !source && target.size === 1 : source),
          'bootstrap staging requires a pinned, mode-matching preview',
        );
        const marker = target.get(BOOTSTRAP_MARKER);
        demand(marker, 'bootstrap candidate marker missing');
        this.marker(marker, workspaceId);

        const layout = layoutFor(
          this.formal,
          this.operationId,
          this.mode,
          this.mode === 'new-identity' ? [...target.keys()] : [BOOTSTRAP_MARKER],
        );
        if ('code' in layout) throw new Refusal(layout);
        const [candidate, preservation] = layout;
        demand(
          candidate.root === this.root && (this.mode !== 'new-identity' || preservation.root === this.retainedRoot),
          'invalid fixed bootstrap layout',
        );

        const targetRoles = await this.roles(target);
        const initial = source
          ? await this.roles(source)
          : await get(logicalEmptyBootstrapTarget(this.vault, context), context);
        const intent = decodeBootstrapIntent({
          kind: 'workspace-role-publication',
          version: 1,
          operationId: this.operationId,
          mode: this.mode,
          workspaceId,
          candidateRoot: this.root,
          initial,
          target: targetRoles,
          ...(this.mode === 'new-identity' ? { retainedRoot: this.retainedRoot } : {}),
        });
        demand(intent, 'invalid bootstrap source or target roles');

        await get(preparation.verify(context), context);
        await this.vacant(context);
        await get(ensureBootstrapContainers(this.vault, context), context);
        for (const directory of candidate.directories) {
          await get(this.vault.mkdir(directory, context), context);
        }
        for (const { path } of candidate.slots) {
          const bytes = target.get(path.slice(this.root.length + 1));
          demand(bytes, 'unapproved bootstrap payload member');
          await get(this.vault.create(path, bytes.slice(), context), context);
        }
        const staged = await get(captureBootstrapRoles(this.vault, this.root, context), context);
        if (this.mode === 'marker-only') {
          for (const role of folderRoles) staged[role] = initial[role];
        }
        demand(sameRoles(staged, targetRoles), 'bootstrap candidate differs from the approved bytes');
        const formal = await get(captureBootstrapRoles(this.vault, this.formal, context), context);
        demand(sameRoles(formal, initial), 'formal roles changed during bootstrap preparation');
        await get(prepareBootstrapSlots(this.vault, intent, context), context);
        const raw = bootstrapBytes(intent);
        const sha = await bootstrapHash(raw);
        await get(this.vault.create(this.intentPath, raw, context), context);
        const captured = await get(this.capture(context, sha), context);
        await get(preparation.verify(context), context);
        demand(captured.observation.prefix === 0, 'new bootstrap is not at the original publication prefix');
        return sha;
      } catch (cause) {
        this.release();
        throw cause;
      } finally {
        preparation?.release();
        this.preparation = undefined;
      }
    });
  }

  private async processScope(ctx: OperationContext): Promise<void> {
    await this.noRestore(ctx);
    if (this.mode !== "new-identity") {
      demand(
        !(await get(this.vault.exists(this.retainedRoot, ctx), ctx)),
        "unexpected bootstrap preservation root",
      );
    }
    if (this.mode !== "empty") {
      demand(
        !(await get(this.vault.exists(`${this.root}/reserved-empty`, ctx), ctx)),
        "unexpected recovery reservation slots",
      );
    }
  }

  private async load(
    ctx: OperationContext,
    digest?: string,
  ): Promise<OperationRecord> {
    await this.processScope(ctx);
    const raw = await get(this.vault.read(this.intentPath, ctx), ctx);
    const sha256 = await bootstrapHash(raw);
    if (digest !== undefined) {
      demand(sha256 === digest, "bootstrap intent changed from the selected operation");
    }
    const intent = decodeBootstrapIntent(decodeJson(raw));
    demand(
      intent &&
        intent.candidateRoot === this.root &&
        intent.operationId === this.operationId &&
        intent.mode === this.mode &&
        (this.workspaceId === undefined || intent.workspaceId === this.workspaceId) &&
        (intent.mode !== "new-identity" || intent.retainedRoot === this.retainedRoot),
      "bootstrap intent is not the selected operation",
    );
    if (intent.mode === "empty") {
      const emptyDigest = await bootstrapHash(bootstrapBytes([]));
      demand(
        folderRoles.every((role) => intent.target[role]?.digest === emptyDigest),
        "initialization target is not empty",
      );
    }
    return { intent, raw, sha256 };
  }

  private terminal(record: OperationRecord): Uint8Array {
    return bootstrapBytes({
      kind: "workspace-role-publication-settled",
      version: 2,
      operationId: record.intent.operationId,
      candidateRoot: this.root,
      workspaceId: record.intent.workspaceId,
      intentSha256: record.sha256,
    });
  }

  private async check(
    record: OperationRecord,
    complete: boolean,
    ctx: OperationContext,
  ): Promise<Uint8Array> {
    if (await get(this.vault.exists(this.terminalPath, ctx), ctx)) {
      demand(
        complete && sameBytes(
          await get(this.vault.read(this.terminalPath, ctx), ctx),
          this.terminal(record),
        ),
        "bootstrap completion is not bound to the observed operation",
      );
    }
    const markerRoot = complete ? this.formal : this.root;
    const raw = await get(this.vault.read(`${markerRoot}/${BOOTSTRAP_MARKER}`, ctx), ctx);
    this.marker(raw, record.intent.workspaceId);
    demand(
      (await bootstrapHash(raw)) === record.intent.target[BOOTSTRAP_MARKER]?.digest,
      "bootstrap marker bytes changed",
    );
    demand(
      sameBytes(await get(this.vault.read(this.intentPath, ctx), ctx), record.raw),
      "bootstrap intent bytes changed",
    );
    return raw;
  }

  /** Selection binds the intent and original SDK objects; scanning alone cannot authorize publication. */
  capture(
    ctx: OperationContext,
    digest?: string,
  ): Promise<Result<{ observation: BootstrapObservation; workspaceId: string; intentSha256: string }>> {
    return run(ctx, async () => {
      demand(!this.attempt && !this.published, "bootstrap attempt already captured or spent");
      const record = await this.load(ctx, digest);
      const { observation, witness } = await get(
        captureBootstrapPublication(this.vault, record.intent, ctx),
        ctx,
      );
      try {
        await this.check(record, observation.complete, ctx);
        await get(witness.verify(ctx), ctx);
        this.attempt = { record, observation, witness };
        return { observation, workspaceId: record.intent.workspaceId, intentSha256: record.sha256 };
      } catch (cause) {
        witness.release();
        throw cause;
      }
    });
  }

  private async prove(ctx: OperationContext) {
    const attempt = this.attempt;
    demand(attempt, "bootstrap requires a fresh operation witness");
    await get(attempt.witness.verify(ctx), ctx);
    await this.processScope(ctx);
    const observation = await get(
      observeBootstrapPublication(this.vault, attempt.record.intent, ctx),
      ctx,
    );
    demand(
      this.published ? observation.complete : observation.observationDigest === attempt.observation.observationDigest,
      "bootstrap observation changed after selection",
    );
    const marker = await this.check(attempt.record, observation.complete, ctx);
    await get(attempt.witness.verify(ctx), ctx);
    return { observation, marker, attempt };
  }

  verify(ctx: OperationContext): Promise<Result<BootstrapObservation>> {
    return run(ctx, async () => (await this.prove(ctx)).observation);
  }

  inspectRecovery(
    digest: string,
    ctx: OperationContext,
  ): Promise<Result<RecoveryInventory>> {
    return run(ctx, async () => {
      demand(this.mode !== "empty", "not a recovery operation");
      const { observation, attempt } = await this.prove(ctx);
      const { record, witness } = attempt;
      demand(record.sha256 === digest, "recovery inventory is not bound to the selected checkpoint");
      const { intent } = record;
      const source = new Map<string, Uint8Array>();
      const target = new Map<string, Uint8Array>();

      const collect = async (
        root: string,
        role: (typeof BOOTSTRAP_ROLES)[number],
        out: Map<string, Uint8Array>,
      ): Promise<void> => {
        const path = `${root}/${role}`;
        if (role === BOOTSTRAP_MARKER) {
          out.set(role, await get(this.vault.read(path, ctx), ctx));
          return;
        }
        const prefix = `${path}/`;
        const entries = await get(this.vault.list(path, ctx), ctx);
        for (const entry of entries) {
          demand(
            entry.kind === "file" &&
              entry.path.startsWith(prefix) &&
              !entry.path.slice(prefix.length).includes("/"),
            "unexpected recovery member",
          );
          const relative = entry.path.slice(root.length + 1);
          demand(!out.has(relative), "duplicate recovery member");
          out.set(relative, await get(this.vault.read(entry.path, ctx), ctx));
        }
      };

      const retainedRoot = intent.retainedRoot;
      for (const role of BOOTSTRAP_ROLES) {
        if (intent.initial[role]) {
          const sourceRoot = retainedRoot &&
            (await get(this.vault.exists(`${retainedRoot}/${role}`, ctx), ctx))
            ? retainedRoot
            : this.formal;
          await collect(sourceRoot, role, source);
        }
        const targetRoot = (this.mode !== "marker-only" || role === BOOTSTRAP_MARKER) &&
          (await get(this.vault.exists(`${this.root}/${role}`, ctx), ctx))
          ? this.root
          : this.formal;
        await collect(targetRoot, role, target);
      }
      demand(
        sameRoles(await this.roles(source), intent.initial) &&
          sameRoles(await this.roles(target), intent.target),
        "recovery inventory differs from the original role intent",
      );
      await this.processScope(ctx);
      await this.check(record, observation.complete, ctx);
      await get(witness.verify(ctx), ctx);
      return { observation, source, target };
    });
  }

  async publish(ctx: OperationContext): Promise<Result<BootstrapObservation>> {
    const ready = await this.verify(ctx);
    const attempt = this.attempt;
    if (!ready.ok) {
      this.release();
      return ready;
    }
    if (!attempt || this.published) {
      return errorResult(ctx.operationId, conflict('bootstrap publication attempt spent'));
    }

    this.published = true;
    try {
      const result = await publishBootstrapRoles(
        this.vault,
        attempt.record.intent,
        ctx,
        ready.value.observationDigest,
        [{ path: this.intentPath, bytes: attempt.record.raw }],
        attempt.witness,
        { retainWitness: true },
      );
      if (!result.ok) this.release();
      return result;
    } catch (cause) {
      this.release();
      return errorResult(ctx.operationId, createDomainError('partial', {
        message: 'bootstrap publication interrupted',
        cause,
      }));
    }
  }

  settle(ctx: OperationContext): Promise<Result<void>> {
    return run(ctx, async () => {
      try {
        demand(this.published && this.attempt, 'bootstrap settlement requires verified publication');
        const { attempt, marker } = await this.prove(ctx);
        const record = attempt.record;
        const terminal = this.terminal(record);
        const exists = await get(this.vault.exists(this.terminalPath, ctx), ctx);
        await get(this.attempt.witness.verify(ctx), ctx);
        if (!exists) {
          try {
            await this.vault.create(this.terminalPath, terminal, ctx);
          } catch {
            // Creation can fail after writing; only the independent read confirms the receipt.
          }
        }
        const raw = await get(this.vault.read(this.terminalPath, ctx), ctx);
        demand(sameBytes(raw, terminal), 'bootstrap completion could not be independently confirmed');
        this.completion = { record, terminal, marker };
      } catch (cause) {
        throw new Refusal(createDomainError('partial', {
          message: 'bootstrap completion receipt not confirmed',
          cause: {
            kind: 'workspace-activation-incomplete',
            stage: this.root,
            expectedWorkspaceId: this.attempt?.record.intent.workspaceId,
            cause,
          },
        }));
      } finally {
        this.release();
      }
    });
  }

  /** The host clears the setup locator separately; later valid Books need not match the old payload. */
  finishInitialization(
    ctx: OperationContext,
    confirmWorkspace: (id: string) => Promise<Result<unknown>>,
  ): Promise<Result<WriteReceipt>> {
    return run(ctx, async () => {
      demand(this.mode === 'empty' && !this.retirementSelected, 'not an unspent initialization settlement');
      const record = this.completion?.record ?? await this.load(ctx);
      const terminal = this.terminal(record);
      const raw = await get(this.vault.read(this.terminalPath, ctx), ctx);
      demand(sameBytes(raw, terminal), 'initialization completion evidence changed');
      await get(confirmWorkspace(record.intent.workspaceId), ctx);
      await this.processScope(ctx);
      const marker = await this.check(record, true, ctx);
      this.retirementSelected = true;
      return retireBootstrapCandidate(this.vault, record.intent, ctx, [
        { path: this.intentPath, expectedRaw: record.raw },
        { path: this.terminalPath, expectedRaw: terminal },
      ], marker);
    });
  }

  /** Own exact process objects only. The Store decides when the host checkpoint is cleared. */
  recoveryRetirement(ctx: OperationContext): Promise<Result<WorkspaceRecoveryRetirementLease>> {
    return run(ctx, async (): Promise<WorkspaceRecoveryRetirementLease> => {
      demand(this.mode !== 'empty' && this.completion && !this.retirementSelected, 'not an unspent recovery settlement');
      this.retirementSelected = true;
      if (!this.vault.prepareCompletedWorkspaceRecoveryRetirement) {
        throw new Refusal(createDomainError('unsupported'));
      }
      const { record, terminal, marker } = this.completion;
      const lease = await get(this.vault.prepareCompletedWorkspaceRecoveryRetirement({
        root: this.root,
        intentRaw: record.raw,
        terminalRaw: terminal,
        markerRaw: marker,
      }, ctx), ctx);

      let spent = false;
      return {
        retire: (operation) => run(operation, async () => {
          demand(!spent, 'recovery retirement lease already spent');
          spent = true;
          await this.processScope(operation);
          const observed = await get(observeBootstrapPublication(this.vault, record.intent, operation), operation);
          demand(observed.complete, 'formal or preserved roles changed after recovery settlement');
          demand(sameBytes(await this.check(record, true, operation), marker), 'recovery marker changed after settlement');
          return get(lease.retire(operation), operation);
        }),
        release: () => {
          spent = true;
          lease.release();
        },
      };
    });
  }
}
