import type { BookRecordImportArtifactWitness, VaultAdapter } from "./adapter-contracts";
import { createDomainError, errorResult, isResult, securityRejected, type OperationContext, type Result } from "./contracts";
import { describeArtifacts } from "./internal-artifact-tools";
import { workspacePaths } from "./v3-paths";

type EvidenceSlot = "journal" | "terminal";

export const recordImportUuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const recordImportMember =
  /^([0-9a-f-]{36})\.record-import(?:-([1-9][0-9]{0,8}))?(-settled)?\.json$/i;

export function recordImportPaths(vault: VaultAdapter, bookId: string, sequence = 0) {
  const layouts = describeArtifacts(
    { kind: 'record-import', id: bookId, sequence },
    workspacePaths(vault).V3_ROOT,
  );
  if ('code' in layouts) {
    throw new Error('Invalid reading-record artifact scope', { cause: layouts });
  }
  const layout = layouts[0];
  return {
    root: layout.root,
    journal: layout.slots[0].path,
    terminal: layout.slots[1].path,
  };
}

export function readBookRecordImportArtifacts(
  vault: VaultAdapter,
  bookId: string,
  context: OperationContext,
) {
  const root = recordImportPaths(vault, bookId).root;
  return {
    root,
    exists: () => vault.exists(root, context),
    list: () => vault.list(root, context),
    read: (sequence: number, slot: EvidenceSlot) => {
      if (slot !== 'journal' && slot !== 'terminal') {
        return Promise.resolve(
          errorResult<Uint8Array>(context.operationId, securityRejected('Invalid reading-record evidence slot')),
        );
      }
      const path = recordImportPaths(vault, bookId, sequence)[slot];
      return vault.read(path, context);
    },
  };
}

/** Bound to one explicit confirmation. Shared directories and every generation are evidence, never owned working copies. */
export function openBookRecordImportArtifacts(
  vault: VaultAdapter,
  witness: BookRecordImportArtifactWitness,
  input: {
    sequence: number;
    journal: Uint8Array;
    context: OperationContext;
    guard: () => boolean;
    verifyPrevious: () => Promise<Result<void>>;
    verifyFinal: () => Promise<Result<void>>;
  },
) {
  const { sequence, journal, context, guard, verifyPrevious, verifyFinal } = input;
  if (
    !context.bookId ||
    !recordImportUuid.test(context.bookId) ||
    !witness.belongsTo(vault)
  ) {
    return errorResult<never>(
      context.operationId,
      securityRejected('Invalid reading-record workspace or Book scope'),
    );
  }

  const dispatch = witness.open(sequence, context, guard);
  if (!isResult(dispatch) || dispatch.operationId !== context.operationId) {
    return errorResult<never>(context.operationId, securityRejected('Invalid reading-record artifact scope'));
  }
  if (!dispatch.ok) return dispatch;

  const paths = recordImportPaths(vault, context.bookId, sequence);
  const raw = Uint8Array.from(journal);
  const checked = async (
    slot: EvidenceSlot,
    attempt: ReturnType<typeof dispatch.value.createJournal>,
  ) => {
    const confirmed = await attempt;
    if (
      isResult(confirmed) &&
      confirmed.operationId === context.operationId &&
      (!confirmed.ok || confirmed.value?.path === paths[slot])
    ) {
      return confirmed;
    }
    return errorResult<never>(
      context.operationId,
      createDomainError('partial', { message: 'Unconfirmed reading-record evidence write' }),
    );
  };

  return {
    ...dispatch,
    value: {
      current: () => witness.current(),
      createJournal: () =>
        checked('journal', dispatch.value.createJournal(raw, verifyPrevious)),
      createMissing: (role: 'note' | 'state', bytes: Uint8Array) =>
        dispatch.value.createMissing(role, bytes),
      settle: () => checked('terminal', dispatch.value.createTerminal(verifyFinal)),
    },
  };
}

export function captureBookRecordImportArtifacts(
  vault: VaultAdapter,
  proof: Parameters<NonNullable<VaultAdapter['captureBookRecordImportArtifacts']>>[0],
  context: OperationContext,
) {
  return vault.captureBookRecordImportArtifacts?.(proof, context) ??
    Promise.resolve(
      errorResult<BookRecordImportArtifactWitness>(
        context.operationId,
        createDomainError('unsupported', { message: 'Safe reading-record artifacts are unavailable on this host' }),
      ),
    );
}
