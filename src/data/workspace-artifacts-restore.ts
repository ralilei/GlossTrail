import type { BootstrapPublicationWitness, VaultAdapter } from "./adapter-contracts";
import { captureBootstrapPublication, ensureBootstrapContainers, prepareBootstrapSlots, publishBootstrapRoles,
  retireBootstrapCandidate, type BootstrapIntent } from "./bootstrap-publication";
import { createDomainError, isJsonObject, isResult, securityRejected, type DomainError, type OperationContext, type Result } from "./contracts";
import { describeArtifacts, type ArtifactLocation } from "./internal-artifact-tools";
import type { CompletedRestoreCleanupRequest, RestoreActivationRecord, RestoreCleanupOutcome } from "./reader-data-contracts";
import { encodeRestoreCleanupTerminal, type RestoreFileFingerprint } from "./restore-cleanup";
import { sha256Hex } from "./source-bytes";
import { artifactBasename, isRestoreActivationRoot, workspacePaths } from "./v3-paths";

const manifestName = "backup-manifest.json";
const intentName = "activation.json";
const markerName = "marker.json";
const receiptName = "settled.json";

export class RestoreArtifactFailure extends Error {
  constructor(readonly error: DomainError) {
    super(error.message ?? error.code);
  }
}

function reject(error: DomainError): never {
  throw new RestoreArtifactFailure(error);
}

function conflict(message: string): never {
  return reject(createDomainError('conflict', { message }));
}

function stop(ctx: OperationContext): void {
  if (ctx.signal.aborted) reject(createDomainError('cancelled'));
}

function independent(ctx: OperationContext): OperationContext {
  return { ...ctx, signal: new AbortController().signal };
}

async function take<T>(pending: Promise<Result<T>>, ctx: OperationContext): Promise<T> {
  const result = await pending;
  stop(ctx);
  if (!isResult(result) || result.operationId !== ctx.operationId) {
    reject(securityRejected('invalid restore artifact result or operation'));
  }
  if (!result.ok) reject(result.error);
  return result.value;
}

async function vacant(
  vault: VaultAdapter,
  paths: readonly string[],
  ctx: OperationContext,
): Promise<void> {
  stop(ctx);
  for (const path of paths) {
    const exists = await take(vault.exists(path, ctx), ctx);
    if (typeof exists !== 'boolean') {
      reject(securityRejected('invalid restore artifact existence result'));
    }
    if (exists) conflict('restore artifact destination already exists; it was not reused');
  }
}

async function expectBytes(
  vault: VaultAdapter,
  path: string,
  expected: Uint8Array,
  ctx: OperationContext,
  message: string,
): Promise<void> {
  const actual = await take(vault.read(path, ctx), ctx);
  if (!(actual instanceof Uint8Array) || actual.length !== expected.length) {
    conflict(message);
  }
  for (let index = 0; index < expected.length; index += 1) {
    if (actual[index] !== expected[index]) conflict(message);
  }
}

function payloadTree(vault: VaultAdapter, layout: ArtifactLocation, ctx: OperationContext) {
  const prefix = `${layout.root}/`;
  const payloads = new Map<string, string>();
  for (const slot of layout.slots) {
    if (slot.role === 'payload') payloads.set(slot.path.slice(prefix.length), slot.path);
  }

  let allocationStarted = false;
  let dispatched = false;
  let allocated = false;
  let busy = false;
  const attempted = new Set<string>();
  const confirmed = new Set<string>();

  return {
    get dispatched() {
      return dispatched;
    },

    async createDirectories(): Promise<void> {
      if (allocationStarted) conflict('restore artifact tree has already been allocated');
      allocationStarted = true;
      await vacant(vault, [layout.root], ctx);
      dispatched = true;
      for (const path of layout.directories) {
        stop(ctx);
        await take(vault.mkdir(path, ctx), ctx);
      }
      allocated = true;
    },

    async copy(member: string, bytes: Uint8Array): Promise<void> {
      const path = payloads.get(member);
      // A failed create may still have written data. An unconfirmed claim cannot be retried or bypassed.
      if (path === undefined || !allocated || busy || attempted.has(member) || attempted.size !== confirmed.size) {
        conflict('restore payload slot is outside the current copy');
      }
      stop(ctx);
      attempted.add(member);
      busy = true;
      try {
        await take(vault.create(path, Uint8Array.from(bytes), ctx, () => !ctx.signal.aborted), ctx);
        confirmed.add(member);
      } finally {
        busy = false;
      }
    },

    ready(): void {
      if (!allocated || confirmed.size !== payloads.size) {
        conflict('restore payload has not been fully copied');
      }
    },
  };
}

/** A verified handoff returns the reusable stage; this scope cannot retire it. */
export function openRestoreStageArtifacts(
  vault: VaultAdapter,
  id: string,
  members: readonly string[],
  operation: OperationContext,
) {
  const described = describeArtifacts(
    { kind: 'restore-stage', id, memberPaths: members },
    workspacePaths(vault).V3_ROOT,
  );
  if ('code' in described) return described;

  const layout = described[0];
  const manifestPath = layout.slots.find((slot) => slot.role === 'manifest')!.path;
  const ctx = { ...operation };
  const tree = payloadTree(vault, {
    ...layout,
    directories: [...layout.directories].sort((left, right) => {
      const depthDifference = left.split('/').length - right.split('/').length;
      return depthDifference || (left < right ? -1 : left > right ? 1 : 0);
    }),
  }, ctx);
  let prepareStarted = false;
  let manifestDispatched = false;

  return {
    root: layout.root,
    get dispatched() {
      return tree.dispatched;
    },

    async prepare(): Promise<void> {
      if (prepareStarted) conflict('restore stage already prepared');
      prepareStarted = true;
      await vacant(vault, [layout.root], ctx);
      await take(ensureBootstrapContainers(vault, ctx), ctx);
      await tree.createDirectories();
    },

    copyMember(member: string, bytes: Uint8Array): Promise<void> {
      return tree.copy(member, bytes);
    },

    async handoff<T>(
      bytes: Uint8Array,
      verify: (ctx: OperationContext) => Promise<Result<T>>,
    ): Promise<T> {
      tree.ready();
      if (manifestDispatched) conflict('restore stage manifest already dispatched');
      stop(ctx);
      const privateBytes = Uint8Array.from(bytes);
      manifestDispatched = true;

      let written: unknown;
      try {
        written = await vault.create(manifestPath, privateBytes, ctx, () => !ctx.signal.aborted);
      } catch (cause) {
        written = { cause };
      }

      // Only independent verification decides whether the dispatch was confirmed.
      const verified = await verify(independent(ctx));
      if (!isResult(verified) || !verified.ok || verified.operationId !== ctx.operationId) {
        reject(createDomainError('partial', {
          message: 'restore manifest dispatch could not be independently confirmed',
          cause: { written, verified },
        }));
      }
      return verified.value;
    },
  };
}

export interface RestorePublicationEvidence { intentRaw: Uint8Array; manifestRaw: Uint8Array; markerRaw: Uint8Array }
type RestoreEvidenceRecord = { path: string; bytes: Uint8Array };

function processEvidence(
  root: string,
  evidence: RestorePublicationEvidence,
): [RestoreEvidenceRecord, RestoreEvidenceRecord, RestoreEvidenceRecord] {
  return [
    { path: `${root}/${manifestName}`, bytes: Uint8Array.from(evidence.manifestRaw) },
    { path: `${root}/${markerName}`, bytes: Uint8Array.from(evidence.markerRaw) },
    { path: `${root}/${intentName}`, bytes: Uint8Array.from(evidence.intentRaw) },
  ];
}

function checkRoles(root: string, roles?: BootstrapIntent): void {
  if (!isRestoreActivationRoot(root)) {
    reject(securityRejected('invalid restore process root'));
  }
  if (!roles) return;

  const basename = artifactBasename(root);
  const id = basename.slice('ob-ebook-restore-activation-'.length);
  const parentPrefix = root.slice(0, root.length - basename.length);
  if (
    roles.mode !== 'empty' ||
    roles.operationId !== id ||
    roles.candidateRoot !== `${parentPrefix}ob-ebook-staging-${id}`
  ) {
    reject(securityRejected('restore role publication does not match the original operation'));
  }
}

export function openRestoreActivationArtifacts(
  vault: VaultAdapter,
  id: string,
  provenance: 'staged' | 'direct-source',
  members: readonly string[],
  operation: OperationContext,
) {
  const layout = describeArtifacts(
    { kind: 'restore-activation', id, provenance, memberPaths: members },
    workspacePaths(vault).V3_ROOT,
  );
  if ('code' in layout) return layout;

  const [candidate, process, legacyEmpty] = layout;
  const ctx = { ...operation };
  const tree = payloadTree(vault, candidate, ctx);
  let phase:
    | 'fresh'
    | 'preparing'
    | 'prepared'
    | 'publishing'
    | 'published'
    | 'settling'
    | 'closed' = 'fresh';
  let dispatched = false;
  let preparation: BootstrapPublicationWitness | undefined;
  let published: { roles: BootstrapIntent; intentRaw: Uint8Array } | undefined;

  const releasePreparation = () => {
    const witness = preparation;
    preparation = undefined;
    witness?.release();
  };

  return {
    candidateRoot: candidate.root,
    evidenceRoot: process.root,
    get dispatched() { return dispatched; },

    async prepareCandidate() {
      if (phase !== 'fresh') conflict('restore activation candidate already allocated');
      phase = 'preparing';
      await vacant(vault, [candidate.root, process.root, legacyEmpty.root], ctx);
      if (!vault.captureBootstrapPublicationWitness) {
        reject(createDomainError('unsupported', { message: 'bootstrap SDK object witness unavailable' }));
      }
      const result = await vault.captureBootstrapPublicationWitness(
        { candidateRoot: candidate.root, mode: 'empty', readingStats: true },
        ctx,
      );
      if (isResult(result) && result.ok) preparation = result.value;
      await take(Promise.resolve(result), ctx);
      dispatched = true;
      await take(ensureBootstrapContainers(vault, ctx), ctx);
      await tree.createDirectories();
      phase = 'prepared';
    },

    copyMember: (member: string, bytes: Uint8Array) => tree.copy(member, bytes),

    async publish(
      roles: BootstrapIntent,
      evidence: RestorePublicationEvidence,
      checkAdmission: () => Promise<void>,
    ) {
      tree.ready();
      if (phase !== 'prepared' || !preparation) {
        conflict('restore activation is not prepared for publication');
      }
      phase = 'publishing';
      checkRoles(process.root, roles);
      const records = processEvidence(process.root, evidence);

      await take(prepareBootstrapSlots(vault, roles, ctx), ctx);
      await vacant(vault, [process.root], ctx);
      await take(vault.mkdir(process.root, ctx), ctx);
      for (const record of records) {
        stop(ctx);
        await take(vault.create(record.path, record.bytes.slice(), ctx, () => !ctx.signal.aborted), ctx);
        await expectBytes(vault, record.path, record.bytes, ctx,
          'restore process evidence changed before publication');
      }
      await checkAdmission();
      const captured = await captureBootstrapPublication(vault, roles, ctx);
      let transferred = false;
      try {
        const { observation, witness } = await take(Promise.resolve(captured), ctx);
        const original = await preparation.verify(ctx);
        releasePreparation();
        if (!original.ok || observation.prefix !== 0) {
          conflict('restore original SDK slots changed during preparation');
        }
        stop(ctx);
        // Publish keeps the caller's signal; the returned evidence may confirm a late dispatch.
        transferred = true;
        await take(
          publishBootstrapRoles(vault, roles, ctx, observation.observationDigest, records, witness),
          independent(ctx),
        );
      } finally {
        if (!transferred && captured.ok) captured.value.witness.release();
      }
      published = { roles, intentRaw: records[2].bytes };
      phase = 'published';
    },

    async settleVerified(inspectProcess: InspectRestoreCleanup) {
      if (phase !== 'published' || !published) {
        conflict('restore publication is not ready for settlement');
      }
      const saved = published;
      phase = 'settling';
      // Completion has already been proven; only receipt confirmation outlives cancellation.
      await confirmReceipt(vault, process.root, saved.intentRaw, independent(ctx));
      return settleProcess(vault, process.root, saved.roles, undefined, 'owned', ctx, inspectProcess);
    },

    release() {
      phase = 'closed';
      releasePreparation();
    },
  };
}

export async function captureRestoreContinuationArtifacts(
  vault: VaultAdapter,
  root: string,
  roles: BootstrapIntent,
  context: OperationContext,
) {
  checkRoles(root, roles);
  const captured = await captureBootstrapPublication(vault, roles, context);
  let handedToCapability = false;
  try {
    const { observation, witness } = await take(Promise.resolve(captured), context);
    let released = false;
    let spent = false;

    const capability = {
      observation,
      verify: (ctx: OperationContext) => take(witness.verify(ctx), ctx),
      release() {
        if (released) return;
        released = true;
        witness.release();
      },
      async publish(evidence: RestorePublicationEvidence, operation: OperationContext) {
        if (released || spent) conflict('restore continuation witness has expired');
        spent = true;
        if (observation.complete) {
          conflict('completed restore requires settlement, not continuation');
        }
        const ctx = { ...operation };
        const records = processEvidence(root, evidence);
        try {
          await take(
            publishBootstrapRoles(vault, roles, ctx, observation.observationDigest, records, witness),
            independent(ctx),
          );
        } finally {
          released = true;
        }
      },
    };
    handedToCapability = true;
    return capability;
  } finally {
    if (!handedToCapability && captured.ok) captured.value.witness.release();
  }
}

async function confirmReceipt(
  vault: VaultAdapter,
  root: string,
  intentRaw: Uint8Array,
  ctx: OperationContext,
  onDispatch?: () => void,
): Promise<void> {
  checkRoles(root);
  await expectBytes(vault, `${root}/${intentName}`, intentRaw, ctx,
    'restore intent changed before settlement');
  const receipt = new TextEncoder().encode(JSON.stringify({
    kind: 'restore-activation-settled',
    version: 1,
    intentSha256: await sha256Hex(intentRaw),
  }));
  const path = `${root}/${receiptName}`;
  const exists = await take(vault.exists(path, ctx), ctx);
  if (typeof exists !== 'boolean') {
    reject(securityRejected('invalid restore receipt existence result'));
  }
  if (!exists) {
    stop(ctx);
    onDispatch?.();
    try {
      await vault.create(path, receipt.slice(), ctx, () => !ctx.signal.aborted);
    } catch {
      // A failed response can follow a committed write; readback is authoritative.
    }
  }
  await expectBytes(vault, path, receipt, independent(ctx), 'restore completion receipt not confirmed');
}

/** The domain supplies this proof only after the original activation protocol has been checked. */
export interface RestoreCleanupSnapshot {
  record?: RestoreActivationRecord;
  files: readonly RestoreFileFingerprint[];
  terminalRaw?: Uint8Array;
  evidenceDigest?: string;
}
type InspectRestoreCleanup = (root: string, context: OperationContext) => Promise<RestoreCleanupSnapshot>;
interface RestoreCleanupWitness { current(): boolean }
interface RestoreCleanupPreview { token: string; digest: string; witness: RestoreCleanupWitness }
const restoreCleanupPreviews = new WeakMap<VaultAdapter, Map<string, RestoreCleanupPreview>>();
function cleanupWitnessCurrent(witness: RestoreCleanupWitness): boolean {
  try {
    return witness.current() === true;
  } catch {
    return false;
  }
}

export function beginRestoreCleanupPreview(vault: VaultAdapter) {
  const batch = new Map<string, RestoreCleanupPreview>();
  restoreCleanupPreviews.set(vault, batch);

  return async (
    root: string,
    context: OperationContext,
  ): Promise<
    ((digest: string) => Promise<CompletedRestoreCleanupRequest | undefined>) | undefined
  > => {
    checkRoles(root);
    if (!vault.captureRestoreCleanupSelection || !vault.removeCompletedRestoreArtifacts) {
      return undefined;
    }

    let witness: RestoreCleanupWitness;
    try {
      witness = await take(vault.captureRestoreCleanupSelection(root, context), context);
    } catch {
      stop(context);
      return undefined;
    }

    return async (digest: string): Promise<CompletedRestoreCleanupRequest | undefined> => {
      // Identical file bytes in a later batch never revive an earlier confirmation.
      const token = await sha256Hex(new TextEncoder().encode(`${digest}:${crypto.randomUUID()}`));
      stop(context);
      if (restoreCleanupPreviews.get(vault) !== batch || !cleanupWitnessCurrent(witness)) {
        return undefined;
      }
      batch.set(root, { token, digest, witness });
      return { root, evidenceDigest: token };
    };
  };
}

async function retireProcess(
  vault: VaultAdapter,
  root: string,
  snapshot: RestoreCleanupSnapshot,
  authorization: 'owned' | 'selected',
  ctx: OperationContext,
  isCurrent?: () => boolean,
): Promise<RestoreCleanupOutcome> {
  if (!vault.removeCompletedRestoreArtifacts) {
    return { status: 'retained', path: root, reason: 'cleanup-unavailable' };
  }
  if (!snapshot.evidenceDigest) {
    return {
      status: 'retained',
      path: root,
      reason: snapshot.record?.cleanupReason ?? 'cleanup-not-proven',
    };
  }
  if (ctx.signal.aborted) {
    return { status: 'retained', path: root, reason: 'cancelled' };
  }
  if (isCurrent && !isCurrent()) {
    return { status: 'retained', path: root, reason: 'cleanup-selection-stale' };
  }

  const terminalRaw = snapshot.terminalRaw ?? (snapshot.files.length !== 0
    ? encodeRestoreCleanupTerminal(root, snapshot.files)
    : undefined);
  let reason = 'cleanup-unconfirmed';
  try {
    // The host rechecks the optional witness immediately before native mutation.
    const result = await vault.removeCompletedRestoreArtifacts({
      root,
      files: snapshot.files,
      ...(terminalRaw ? { terminalRaw } : {}),
      authorization,
    }, ctx, isCurrent);
    if (isResult(result) && result.operationId === ctx.operationId) {
      reason = result.ok ? 'root-or-index-retained' : result.error.code;
    }
  } catch {
    reason = ctx.signal.aborted ? 'cancelled' : 'cleanup-threw';
  }

  // Dispatch may have changed the root even if the reply failed or was cancelled.
  try {
    const observed = await vault.exists(root, independent(ctx));
    if (isResult(observed) && observed.ok && observed.operationId === ctx.operationId &&
        observed.value === false) {
      return { status: 'retired', path: root };
    }
  } catch {
    // A failed observation cannot confirm retirement or replace the dispatch reason.
  }
  return { status: 'retained', path: root, reason };
}

export async function retireSelectedRestoreProcess(
  vault: VaultAdapter,
  selection: CompletedRestoreCleanupRequest,
  context: OperationContext,
  inspectProcess: InspectRestoreCleanup,
): Promise<RestoreCleanupOutcome> {
  const { root, evidenceDigest } = selection;
  checkRoles(root);
  const batch = restoreCleanupPreviews.get(vault);
  const selected = batch?.get(root);
  if (!batch || !selected || selected.token !== evidenceDigest) {
    conflict('fresh explicit restore cleanup preview required');
  }
  // Consume before cancellation or any asynchronous inspection can intervene.
  batch.delete(root);
  stop(context);

  const isCurrent = (): boolean => !context.signal.aborted &&
    restoreCleanupPreviews.get(vault) === batch && cleanupWitnessCurrent(selected.witness);
  if (!isCurrent()) {
    conflict('selected restore process objects changed; inspect them again');
  }
  const snapshot = await inspectProcess(root, context);
  if (snapshot.evidenceDigest !== selected.digest ||
      (snapshot.record && snapshot.record.status !== 'settled') || !isCurrent()) {
    conflict('selected restore process files changed; inspect them again');
  }
  return retireProcess(vault, root, snapshot, 'selected', context, isCurrent);
}

async function settleProcess(
  vault: VaultAdapter,
  root: string,
  roles: BootstrapIntent | undefined,
  legacyEmptyRoot: string | undefined,
  authorization: 'owned' | 'selected',
  ctx: OperationContext,
  inspectProcess: InspectRestoreCleanup,
) {
  let candidateCleanup: RestoreCleanupOutcome | undefined;
  if (roles) {
    if (ctx.signal.aborted) {
      candidateCleanup = { status: 'retained', path: roles.candidateRoot, reason: 'cancelled' };
    } else {
      const { cleanup: detail } = await retireBootstrapCandidate(vault, roles, ctx);
      if (isJsonObject(detail) && (detail.status === 'retired' || detail.status === 'retained') &&
          detail.path === roles.candidateRoot) {
        candidateCleanup = { ...detail, status: detail.status, path: roles.candidateRoot };
      } else {
        candidateCleanup = {
          status: 'retained', path: roles.candidateRoot, reason: 'bootstrap-cleanup-unconfirmed',
        };
      }
    }
  }

  let cleanup: RestoreCleanupOutcome = {
    status: 'retained', path: root, reason: 'cleanup-unavailable',
  };
  if (ctx.signal.aborted) {
    cleanup = { status: 'retained', path: root, reason: 'cancelled' };
  } else if (vault.removeCompletedRestoreArtifacts) {
    try {
      const snapshot = await inspectProcess(root, ctx);
      cleanup = await retireProcess(vault, root, snapshot, authorization, ctx);
    } catch {
      cleanup = {
        status: 'retained',
        path: root,
        reason: ctx.signal.aborted ? 'cancelled' : 'cleanup-inspection-failed',
      };
    }
  }

  let retainedEmptyRoot = legacyEmptyRoot;
  if (legacyEmptyRoot && !ctx.signal.aborted) {
    try {
      if (vault.removeCompletedRestoreArtifacts) {
        await vault.removeCompletedRestoreArtifacts({ root: legacyEmptyRoot, files: [], authorization }, ctx);
      } else if (vault.removeEmptyTemporaryDirectory) {
        await vault.removeEmptyTemporaryDirectory(legacyEmptyRoot, ctx);
      }
    } catch {
      // An error does not establish whether the empty root still exists.
    }
    try {
      const observed = await vault.exists(legacyEmptyRoot, ctx);
      if (isResult(observed) && observed.ok && observed.operationId === ctx.operationId &&
          observed.value === false) {
        retainedEmptyRoot = undefined;
      }
    } catch {
      // Keep the path unless the readback proves it absent.
    }
  }
  return { cleanup, candidateCleanup, retainedEmptyRoot };
}

export async function settleSelectedRestoreArtifacts(
  vault: VaultAdapter,
  root: string,
  intentRaw: Uint8Array,
  roles: BootstrapIntent | undefined,
  legacyEmptyRoot: string | undefined,
  context: OperationContext,
  retirement: OperationContext,
  inspectProcess: InspectRestoreCleanup,
  onDispatch: () => void,
) {
  checkRoles(root, roles);
  if (legacyEmptyRoot && (roles || legacyEmptyRoot !==
      'ob-ebook-empty-' + artifactBasename(root).slice('ob-ebook-restore-activation-'.length))) {
    reject(securityRejected('legacy reserved root does not belong to the selected activation'));
  }
  await confirmReceipt(vault, root, Uint8Array.from(intentRaw), context, onDispatch);
  return settleProcess(vault, root, roles, legacyEmptyRoot, 'selected', retirement, inspectProcess);
}
