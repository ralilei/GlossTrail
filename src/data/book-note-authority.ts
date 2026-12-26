import type { VaultAdapter } from './adapter-contracts';
import {
  bookNoteOwnershipFiles,
  isBookNoteOwnershipLeaf,
  type BookNoteOwnershipFile,
} from './book-note-ownership';
import { inspectBookNoteIdentityV3 } from './book-notes-v3';
import {
  createDomainError,
  errorResult,
  isResult,
  okResult,
  securityRejected,
  type BookId,
  type OperationContext,
  type Result,
} from './contracts';
import type { BookNoteBinding } from './reader-data-contracts';
import {
  validateBookDocumentV3,
  validateWorkspaceMarkerV3,
  type BookDocumentV3,
  type WorkspaceMarkerV3,
} from './v3-models';
import { workspacePaths } from './v3-paths';

const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });
const bookDocumentLeaf = /^([A-Za-z0-9_-]{1,128})\.json$/;

type NoteIdentity = { bookId: BookId; bytes: Uint8Array };
type CapturedBook = { document: BookDocumentV3; bytes: Uint8Array };
type OwnershipInputs = {
  books: Map<string, CapturedBook>;
  claims: Map<string, Uint8Array>;
};
type OwnershipExpectation = { path: string; expectedRaw: Uint8Array };

function reject(ctx: OperationContext, message: string) {
  return errorResult<never>(ctx.operationId, securityRejected(message));
}

function checkedObservation<T>(raw: Result<T>, ctx: OperationContext): Result<T> {
  if (!isResult(raw) || raw.operationId !== ctx.operationId) {
    return reject(ctx, 'Invalid BookNotes ownership observation');
  }
  if (ctx.signal.aborted) {
    return errorResult(ctx.operationId, createDomainError('cancelled'));
  }
  return raw;
}

export function authorityBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  // Preserve the byte port's failure boundary: a lookalike with only length and indexes is not a readback.
  return a.every((byte, index) => byte === b[index]);
}

export function decodeBookNoteAuthorityMarker(raw: Uint8Array): WorkspaceMarkerV3 | undefined {
  try {
    const value: unknown = JSON.parse(fatalUtf8.decode(raw));
    const checked = validateWorkspaceMarkerV3(value);
    return checked.ok ? checked.value : undefined;
  } catch {
    return undefined;
  }
}

export async function readMarkdownNoteIdentity(
  vault: VaultAdapter,
  path: string,
  ctx: OperationContext,
  expectedBookId?: BookId,
): Promise<Result<NoteIdentity>> {
  const observed = checkedObservation(await vault.read(path, ctx), ctx);
  if (!observed.ok) return observed;

  const bytes = Uint8Array.from(observed.value);
  const identity = inspectBookNoteIdentityV3(bytes);
  if (!identity.ok || (expectedBookId !== undefined && identity.value.bookId !== expectedBookId)) {
    return reject(ctx, 'BookNotes Markdown does not identify the canonical Book');
  }
  return okResult(ctx.operationId, { bookId: identity.value.bookId, bytes });
}

export async function readBookNoteOwnershipFiles(
  vault: VaultAdapter,
  files: readonly BookNoteOwnershipFile[],
  ctx: OperationContext,
): Promise<Result<true>> {
  const { V3_ROOT: root } = workspacePaths(vault);
  for (const file of files) {
    const observed = checkedObservation(await vault.read(`${root}/${file.path}`, ctx), ctx);
    if (!observed.ok) {
      if (observed.error.code === 'missing') {
        return reject(ctx, 'BookNotes ownership record is missing');
      }
      return observed;
    }
    if (!authorityBytesEqual(observed.value, file.bytes)) {
      return reject(ctx, 'BookNotes ownership record conflicts with the canonical binding');
    }
  }
  return okResult(ctx.operationId, true);
}

export async function captureBookNoteOwnershipInputs(
  vault: VaultAdapter,
  ctx: OperationContext,
): Promise<Result<OwnershipInputs>> {
  const paths = workspacePaths(vault);
  const directory = `${paths.V3_ROOT}/workspace/books`;
  const prefix = `${directory}/`;
  const listed = checkedObservation(await vault.list(directory, ctx), ctx);
  if (!listed.ok) return listed;

  const books = new Map<string, CapturedBook>();
  const claims = new Map<string, Uint8Array>();
  const seenLeaves = new Set<string>();

  for (const entry of listed.value) {
    const path = entry.path;
    const leaf = path.startsWith(prefix) ? path.slice(prefix.length) : '';
    const match = bookDocumentLeaf.exec(leaf);
    const foldedLeaf = leaf.toLowerCase();
    if (entry.kind !== 'file' || (match === null && !isBookNoteOwnershipLeaf(leaf)) || seenLeaves.has(foldedLeaf)) {
      return reject(ctx, 'Incomplete or ambiguous BookNotes ownership inventory');
    }
    seenLeaves.add(foldedLeaf);

    const observed = checkedObservation(await vault.read(path, ctx), ctx);
    if (!observed.ok) return observed;
    const bytes = Uint8Array.from(observed.value);

    if (match === null) {
      claims.set(`workspace/books/${leaf}`, bytes);
      continue;
    }

    let value: unknown;
    try {
      value = JSON.parse(fatalUtf8.decode(bytes));
    } catch {
      return reject(ctx, 'Cannot prove BookNotes ownership from malformed BookDocument bytes');
    }

    const document = validateBookDocumentV3(value);
    if (
      !document.ok ||
      document.value.bookId !== match[1] ||
      typeof paths.v3VaultPath(document.value.source.path) !== 'string'
    ) {
      return reject(ctx, 'Cannot prove BookNotes ownership from invalid BookDocument');
    }
    books.set(path, { document: document.value, bytes });
  }

  return okResult(ctx.operationId, { books, claims });
}

export function ordinaryHighlightNoteAuthority(
  vault: VaultAdapter,
  marker: WorkspaceMarkerV3,
  document: BookDocumentV3,
) {
  if (marker.schemaVersion === 1) return undefined;

  const { bookId, note: { path: relativeNote } } = document;
  const { workspaceId, schemaVersion } = marker;
  const paths = workspacePaths(vault);
  const bookPath = paths.v3BookPath(bookId, 'books');
  const notePath = paths.v3VaultPath(relativeNote);
  if (
    typeof bookPath !== 'string' ||
    typeof notePath !== 'string' ||
    paths.validateV3PhysicalPath(notePath) ||
    typeof paths.v3VaultPath(document.source.path) !== 'string'
  ) {
    return undefined;
  }

  const binding: BookNoteBinding = { workspaceId, bookId, notePath };
  const root = paths.V3_ROOT;
  let slotsPromise: ReturnType<typeof bookNoteOwnershipFiles> | undefined;
  const proveOwnership = schemaVersion === 3
    ? undefined
    : async (ctx: OperationContext): Promise<Result<OwnershipExpectation[]>> => {
        // Cache the slots promise, not the observations made for a particular operation.
        slotsPromise ??= bookNoteOwnershipFiles(workspaceId, bookId, relativeNote);
        const slots = await slotsPromise;
        const observed = await readBookNoteOwnershipFiles(vault, slots, ctx);
        if (!observed.ok) return observed;
        return okResult(ctx.operationId, slots.map((slot) => ({
          path: `${root}/${slot.path}`,
          expectedRaw: slot.bytes,
        })));
      };

  return {
    binding,
    bookPath,
    notePath,
    readNote: (ctx: OperationContext) => readMarkdownNoteIdentity(vault, notePath, ctx, bookId),
    proveOwnership,
  };
}
