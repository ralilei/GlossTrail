import { workspacePaths } from "./v3-paths";
import JSZip from "jszip";
import type { VaultAdapter } from "./adapter-contracts";
import {
  createDomainError, errorResult, okResult, operationContextError, securityRejected,
  type DomainError, type OperationContext, type Result,
} from "./contracts";
import { backupOutputStillMatches, planBackupOutput } from "./backup-generation";
import { inspectBackupPackageContents, validateBackupManifest, verifyBackupPackage } from "./backup-package";
import { emitBackupProgress, type BackupProgressObserver } from "./backup-progress";
import type { BackupArchiveSource, BackupArchiveTarget, BackupInventory, BackupInventoryRequest, BackupManifest, SavedBackupArchive, VerifiedBackup } from "./reader-data-contracts";
import { captureBackupInventoryRequest } from "./backup-inventory";
import type { BackupPackageReader } from "./backup-package";
import { backupRootName, isBackupRoot, V3_DIRECTORIES } from "./v3-paths";

/** Browser/mobile envelope, not a promise that an entire Vault fits in a ZIP. Includes directory entries. */
export const BACKUP_TRANSFER_LIMITS = Object.freeze({
  maxArchiveBytes: 64 * 1024 * 1024,
  maxMemberBytes: 32 * 1024 * 1024,
  maxExpandedBytes: 128 * 1024 * 1024,
  maxEntries: 4096,
  maxManifestBytes: 2 * 1024 * 1024,
});
const manifestName = "backup-manifest.json";
const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", { fatal: true });
const portable = (path: string): string =>
  path.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');

class TransferFailure extends Error {
  readonly error: DomainError;

  constructor(error: DomainError) {
    super(error.message ?? error.code);
    this.error = error;
  }
}

function reject(message: string): never {
  throw new TransferFailure(securityRejected(message));
}

function stop(context: OperationContext): void {
  if (context.signal.aborted) {
    throw new TransferFailure(createDomainError('cancelled'));
  }
}

function failure(cause: unknown): DomainError {
  return cause instanceof TransferFailure
    ? cause.error
    : createDomainError('failed', { message: 'backup archive transfer failed', cause });
}

async function io<T>(context: OperationContext, dispatch: () => Promise<Result<T>>): Promise<T> {
  stop(context);
  // A dispatch rejection propagates as-is. Stop wins only against a fulfilled Result.
  const result = await dispatch();
  stop(context);
  if (!result.ok) throw new TransferFailure(result.error);
  return result.value;
}

async function hash(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  let hex = '';
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc >>> 1) ^ ((crc & 1) !== 0 ? 0xEDB88320 : 0);
  }
  return crc >>> 0;
});

function crcUpdate(crc: number, bytes: Uint8Array): number {
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  }
  return crc >>> 0;
}

function crc32(bytes: Uint8Array): number {
  return (crcUpdate(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

function join(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function safeName(name: string): void {
  if (name.length === 0 || name.length > 1024 || /[\\<>:"|?*\p{Cc}\p{Cf}]/u.test(name)) {
    reject('unsafe or nonportable ZIP path');
  }
  for (const segment of name.split('/')) {
    if (
      segment === '' || segment === '.' || segment === '..' ||
      segment.endsWith('.') || segment.endsWith(' ') ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(segment)
    ) {
      reject('unsafe or nonportable ZIP path');
    }
  }
}

interface ZipEntry {
  name: string;
  directory: boolean;
  size: number;
  crc: number;
  local: number;
  localEnd: number;
  central: number;
  centralEnd: number;
}
interface ZipIndex { entries: ZipEntry[]; central: number }

/** Inspect original records BEFORE JSZip can normalize paths or collapse duplicate names.
 * Only single-disk classic ZIP, STORE/DEFLATE, UTF-8 (or ASCII), and ordinary files/directories.
 * Reject prepended/trailing payloads, ZIP64, alternate Unicode names and nonstandard record gaps.
 */
function indexZip(bytes: Uint8Array): ZipIndex {
  const length = bytes.byteLength;
  const { maxArchiveBytes, maxEntries, maxMemberBytes, maxExpandedBytes } =
    BACKUP_TRANSFER_LIMITS;

  if (length > maxArchiveBytes || length < 22) {
    reject('ZIP size exceeds transfer limits or is truncated');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, length);
  const u8 = (at: number) => view.getUint8(at);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);

  function requireRange(at: number, size: number, end: number): void {
    if (at < 0 || size < 0 || at > end || size > end - at) {
      reject('truncated ZIP record');
    }
  }

  function checkExtras(
    at: number,
    end: number,
    nameBytes: Uint8Array,
    name: string,
  ): void {
    const seen = new Set<number>();
    while (at < end) {
      requireRange(at, 4, end);
      const id = u16(at);
      const size = u16(at + 2);
      const data = at + 4;
      requireRange(data, size, end);
      const next = data + size;

      if (seen.has(id)) reject('duplicate ZIP extra field');
      seen.add(id);

      switch (id) {
        case 0x7075:
          if (
            size < 5 ||
            u8(data) !== 1 ||
            u32(data + 1) !== (crc32(nameBytes) >>> 0) ||
            decoder.decode(bytes.subarray(data + 5, next)) !== name
          ) {
            reject('ambiguous ZIP Unicode path');
          }
          break;
        case 0x5455:
          if ((size !== 1 && size !== 5 && size !== 9 && size !== 13) || u8(data) > 7) {
            reject('invalid ZIP timestamp field');
          }
          break;
        case 0x000a:
          if (size !== 32 || u32(data) !== 0 || u16(data + 4) !== 1 || u16(data + 6) !== 24) {
            reject('unsupported ZIP NTFS metadata');
          }
          break;
        case 0x7875: {
          const error = 'invalid ZIP Unix ownership metadata';
          if (size < 5 || u8(data) !== 1) reject(error);

          const uidSize = u8(data + 1);
          const gidAt = data + 2 + uidSize;
          if (uidSize < 1 || uidSize > 8 || gidAt >= next) reject(error);

          const gidSize = u8(gidAt);
          if (gidSize < 1 || gidSize > 8 || gidAt + 1 + gidSize !== next) reject(error);
          break;
        }
        default:
          reject('unsupported ZIP extra field');
      }

      at = next;
    }
  }

  function matchesTuple(at: number, crc: number, compressed: number, size: number): boolean {
    return u32(at) === crc && u32(at + 4) === compressed && u32(at + 8) === size;
  }

  let eocd = length - 22;
  const earliestEnd = Math.max(0, eocd - 0xffff);
  for (; eocd >= earliestEnd; eocd--) {
    if (u32(eocd) === 0x06054b50 && u16(eocd + 20) === length - eocd - 22) break;
  }
  if (eocd < earliestEnd) reject('missing ZIP end record');

  const count = u16(eocd + 10);
  const centralSize = u32(eocd + 12);
  const central = u32(eocd + 16);
  if (
    u16(eocd + 4) !== 0 ||
    u16(eocd + 6) !== 0 ||
    u16(eocd + 8) !== count ||
    count === 0xffff ||
    count > maxEntries ||
    centralSize === 0xffffffff ||
    central === 0xffffffff ||
    central + centralSize !== eocd
  ) {
    reject('unsupported ZIP layout or entry count');
  }

  const entries: ZipEntry[] = [];
  const namespace = new Map<string, { path: string; directory: boolean }>();
  let expanded = 0;
  let at = central;

  for (let i = 0; i < count; i++) {
    requireRange(at, 46, eocd);
    if (u32(at) !== 0x02014b50) reject('invalid ZIP central record');

    const nameLength = u16(at + 28);
    const extraLength = u16(at + 30);
    const commentLength = u16(at + 32);
    const nameAt = at + 46;
    requireRange(nameAt, nameLength + extraLength + commentLength, eocd);
    const extraAt = nameAt + nameLength;
    const extraEnd = extraAt + extraLength;
    const centralEnd = extraEnd + commentLength;

    const host = u8(at + 5);
    const version = u16(at + 6);
    const flags = u16(at + 8);
    const method = u16(at + 10);
    const crc = u32(at + 16);
    const compressed = u32(at + 20);
    const size = u32(at + 24);
    const local = u32(at + 42);
    if (
      (host !== 0 && host !== 3) ||
      (version !== 10 && version !== 20) ||
      u16(at + 34) !== 0 ||
      size === 0xffffffff ||
      compressed === 0xffffffff ||
      local === 0xffffffff ||
      (method !== 0 && method !== 8) ||
      (flags & ~0x080e) !== 0 ||
      (method !== 8 && (flags & 0x0006) !== 0)
    ) {
      reject('encrypted or unsupported ZIP variant');
    }

    const nameBytes = bytes.subarray(nameAt, extraAt);
    if ((flags & 0x0800) === 0 && nameBytes.some((byte) => byte > 0x7f)) {
      reject('ZIP names must be UTF-8 or ASCII');
    }

    const name = decoder.decode(nameBytes);
    const directory = name.endsWith('/');
    const path = directory ? name.slice(0, -1) : name;
    safeName(path);

    const attributes = u32(at + 38);
    const unixType = host === 3 ? (attributes >>> 16) & 0xf000 : 0;
    const dosDirectory = (attributes & 0x10) !== 0;
    if (
      (unixType !== 0 && unixType !== (directory ? 0x4000 : 0x8000)) ||
      (attributes & 0x08) !== 0 ||
      (dosDirectory && !directory) ||
      (directory && ((!dosDirectory && unixType !== 0x4000) || size !== 0 || crc !== 0))
    ) {
      reject('ZIP member is not an ordinary file or directory');
    }

    const key = portable(path);
    if (namespace.has(key)) reject('duplicate or portable-colliding ZIP member');
    namespace.set(key, { path, directory });

    expanded += size;
    if (size > maxMemberBytes || expanded > maxExpandedBytes) {
      reject('expanded ZIP exceeds transfer limits');
    }

    // These metadata fields can confirm the original name, never replace it.
    checkExtras(extraAt, extraEnd, nameBytes, name);

    requireRange(local, 30, central);
    if (
      u32(local) !== 0x04034b50 ||
      u16(local + 4) !== version ||
      u16(local + 6) !== flags ||
      u16(local + 8) !== method ||
      u16(local + 26) !== nameLength
    ) {
      reject('ZIP local/central header mismatch');
    }

    const localExtraLength = u16(local + 28);
    const localNameAt = local + 30;
    requireRange(localNameAt, nameLength + localExtraLength, central);
    const localExtraAt = localNameAt + nameLength;
    const payload = localExtraAt + localExtraLength;
    for (let j = 0; j < nameLength; j++) {
      if (u8(localNameAt + j) !== nameBytes[j]) reject('ZIP local/central path mismatch');
    }
    checkExtras(localExtraAt, payload, nameBytes, name);
    requireRange(payload, compressed, central);

    let localEnd = payload + compressed;
    const localTuple = local + 14;
    const matchesCentral = matchesTuple(localTuple, crc, compressed, size);
    if ((flags & 0x0008) === 0) {
      if (!matchesCentral) reject('ZIP local/central size or CRC mismatch');
    } else {
      if (!matchesCentral && !matchesTuple(localTuple, 0, 0, 0)) {
        reject('ZIP descriptor header mismatch');
      }

      requireRange(localEnd, 12, central);
      const signatureLength = u32(localEnd) === 0x08074b50 ? 4 : 0;
      if (signatureLength !== 0) requireRange(localEnd, 16, central);
      if (!matchesTuple(localEnd + signatureLength, crc, compressed, size)) {
        reject('invalid ZIP data descriptor');
      }

      localEnd += 12 + signatureLength;
    }

    if (method === 0 && size !== compressed) reject('invalid stored ZIP size');
    // JSZip does not attest compressed bytes for zero-length members.
    if (method === 8 && size === 0) {
      const emptyFixed = compressed === 2 && u8(payload) === 0x03 && u8(payload + 1) === 0;
      const emptyStored =
        compressed === 5 &&
        u8(payload) === 0x01 &&
        u16(payload + 1) === 0 &&
        u16(payload + 3) === 0xffff;
      if (!emptyFixed && !emptyStored) {
        reject('unsupported or corrupt empty ZIP DEFLATE member');
      }
    }

    entries.push({ name, directory, size, crc, local, localEnd, central: at, centralEnd });
    at = centralEnd;
  }

  if (at !== eocd) reject('extra ZIP central records');

  let cursor = 0;
  for (const entry of [...entries].sort((a, b) => a.local - b.local)) {
    if (entry.local !== cursor) reject('overlapping or hidden ZIP local records');
    cursor = entry.localEnd;

    const path = entry.directory ? entry.name.slice(0, -1) : entry.name;
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
      const parent = path.slice(0, slash);
      const key = portable(parent);
      const existing = namespace.get(key);
      if (existing === undefined) {
        namespace.set(key, { path: parent, directory: true });
      } else if (!existing.directory || existing.path !== parent) {
        reject('ZIP file/directory or portable parent collision');
      }
    }
  }

  if (cursor !== central) reject('hidden ZIP payload before central directory');
  return { entries, central };
}

/** JSZip documents internalStream on file objects, but its bundled declarations omit it. */
type StreamingZipObject = JSZip.JSZipObject & { internalStream(type: "uint8array"): JSZip.JSZipStreamHelper<Uint8Array> };
async function collect(
  stream: JSZip.JSZipStreamHelper<Uint8Array>,
  limit: number,
  context: OperationContext,
  observe?: (chunk: Uint8Array) => void,
): Promise<Uint8Array> {
  stop(context);

  return new Promise<Uint8Array>((resolve, rejectPromise) => {
    const chunks: Uint8Array[] = [];
    let length = 0;
    let settled = false;

    function fail(cause: unknown): void {
      if (settled) return;
      settled = true;
      stream.pause();
      chunks.length = 0;
      context.signal.removeEventListener('abort', onAbort);
      rejectPromise(
        cause instanceof Error ? cause : new TransferFailure(failure(cause)),
      );
    }

    function onAbort(): void {
      if (!settled) fail(new TransferFailure(createDomainError('cancelled')));
    }

    context.signal.addEventListener('abort', onAbort, { once: true });
    stream
      .on('data', (chunk) => {
        if (settled) return;
        try {
          stop(context);
          const nextLength = length + chunk.length;
          if (nextLength > limit) {
            reject('actual ZIP output exceeds transfer limits or declared size');
          }
          observe?.(chunk);
          chunks.push(Uint8Array.from(chunk));
          length = nextLength;
        } catch (cause) {
          fail(cause);
        }
      })
      .on('error', fail)
      .on('end', () => {
        if (settled) return;
        try {
          stop(context);
          const bytes = join(chunks, length);
          settled = true;
          chunks.length = 0;
          context.signal.removeEventListener('abort', onAbort);
          resolve(bytes);
        } catch (cause) {
          fail(cause);
        }
      }).resume();
  });
}

async function expand(
  zip: JSZip,
  entry: ZipEntry,
  budget: { bytes: number },
  context: OperationContext,
): Promise<Uint8Array> {
  const member = zip.file(entry.name) as StreamingZipObject | null;
  if (
    !member ||
    member.dir ||
    member.name !== entry.name ||
    member.unsafeOriginalName !== entry.name
  ) {
    reject('ZIP decoder changed member identity');
  }

  const limit = Math.min(
    entry.size,
    BACKUP_TRANSFER_LIMITS.maxMemberBytes,
    BACKUP_TRANSFER_LIMITS.maxExpandedBytes - budget.bytes,
  );
  let crc = 0xffffffff;
  const bytes = await collect(member.internalStream('uint8array'), limit, context, (chunk) => {
    budget.bytes += chunk.length;
    crc = crcUpdate(crc, chunk);
  });

  if (bytes.length !== entry.size || ((crc ^ 0xffffffff) >>> 0) !== entry.crc) {
    reject('ZIP member length or CRC mismatch');
  }
  return bytes;
}

function captureManifest(
  bytes: Uint8Array,
  limits: { maxExpandedBytes: number } = BACKUP_TRANSFER_LIMITS,
): BackupManifest {
  if (bytes.length > BACKUP_TRANSFER_LIMITS.maxManifestBytes) {
    reject('backup manifest exceeds transfer limits');
  }

  let input: unknown;
  try {
    input = JSON.parse(decoder.decode(bytes));
  } catch {
    reject('invalid backup manifest JSON');
  }

  const manifest = validateBackupManifest(input);
  if (!manifest) reject('invalid backup manifest');

  let total = bytes.length;
  if (
    manifest.files.length + 1 > BACKUP_TRANSFER_LIMITS.maxEntries ||
    total > limits.maxExpandedBytes
  ) {
    reject('backup manifest exceeds transfer limits');
  }

  for (const file of manifest.files) {
    total += file.bytes;
    if (
      file.bytes > BACKUP_TRANSFER_LIMITS.maxMemberBytes ||
      total > limits.maxExpandedBytes
    ) {
      reject('backup manifest exceeds transfer limits');
    }
  }
  for (const file of manifest.files) safeName(file.path);

  return manifest;
}

function selectPackage(index: ZipIndex): { prefix: string; manifest: ZipEntry } {
  const candidates = index.entries.filter((entry) => {
    if (entry.directory) return false;
    const slash = entry.name.indexOf('/');
    return (
      entry.name === manifestName ||
      (slash > 0 && entry.name.slice(slash + 1) === manifestName)
    );
  });

  const [manifest] = candidates;
  if (!manifest || candidates.length !== 1) {
    reject('ZIP must contain exactly one flat or single-wrapper backup package');
  }

  const prefix = manifest.name.slice(0, -manifestName.length);
  if (manifest.size > BACKUP_TRANSFER_LIMITS.maxManifestBytes) {
    reject('backup manifest exceeds transfer limits');
  }
  if (prefix && index.entries.some((entry) => !entry.name.startsWith(prefix))) {
    reject('ZIP has ambiguous roots or extra members');
  }

  return { prefix, manifest };
}

function authorizeMembers(
  index: ZipIndex,
  prefix: string,
  manifest: BackupManifest,
): Map<string, ZipEntry> {
  const expected = new Map(manifest.files.map((file) => [file.path, file] as const));
  const directories = new Set<string>();

  for (const directory of V3_DIRECTORIES) {
    if (
      manifest.profile === 'full' ||
      (manifest.profile === 'knowledge' && directory === 'notes') ||
      (manifest.profile === 'workspace' && directory !== 'library')
    ) {
      directories.add(directory);
    }
  }

  for (const file of manifest.files) {
    if (file.kind !== 'reading-stats') continue;
    for (let slash = file.path.lastIndexOf('/'); slash > 0; slash = file.path.lastIndexOf('/', slash - 1)) {
      directories.add(file.path.slice(0, slash));
    }
  }

  const members = new Map<string, ZipEntry>();
  for (const entry of index.entries) {
    if (prefix && entry.directory && entry.name === prefix) continue;
    const path = entry.name.slice(prefix.length);
    if (entry.directory) {
      const directory = path.endsWith('/') ? path.slice(0, -1) : path;
      if (!directories.has(directory)) reject('ZIP has an unauthorized directory');
      continue;
    }
    if (path === manifestName) continue;

    const file = expected.get(path);
    if (!file || file.bytes !== entry.size) {
      reject('ZIP contains an unknown member or manifest size discrepancy');
    }
    members.set(path, entry);
  }

  if (members.size !== expected.size) {
    reject('ZIP is missing manifest-authorized members');
  }
  return members;
}

async function exact(
  bytes: Uint8Array,
  expectedBytes: number,
  digest: string,
  context: OperationContext,
): Promise<void> {
  if (bytes.length !== expectedBytes || (await hash(bytes)) !== digest) {
    reject('backup member bytes differ from the manifest');
  }
  stop(context);
}

/** Container import only: preserve manifest/IDs/raw bytes; create a new, independent physical root. */
export async function importBackupArchive(
  dependencies: { vault: VaultAdapter; newImportId?: () => string; now?: () => string },
  input: Uint8Array,
  context: OperationContext,
  onProgress?: BackupProgressObserver,
): Promise<Result<VerifiedBackup>> {
  const invalid = operationContextError(context);
  if (invalid) return errorResult(context?.operationId, invalid);
  context = { ...context };

  let root: string | undefined;
  let mayHaveDispatched = false;
  try {
    stop(context);
    emitBackupProgress(onProgress, { phase: 'checking' });
    if (!(input instanceof Uint8Array) || input.length > BACKUP_TRANSFER_LIMITS.maxArchiveBytes) {
      reject('ZIP input exceeds transfer limits');
    }
    const bytes = Uint8Array.from(input);
    const index = indexZip(bytes);
    const { prefix, manifest: manifestEntry } = selectPackage(index);
    const zip = await JSZip.loadAsync(bytes, { createFolders: false, checkCRC32: false });
    stop(context);
    const budget = { bytes: 0 };
    const manifestBytes = await expand(zip, manifestEntry, budget, context);
    const manifest = captureManifest(manifestBytes);
    const files = authorizeMembers(index, prefix, manifest);

    const destination = backupRootName(
      (dependencies.newImportId ?? (() => crypto.randomUUID()))(),
      (dependencies.now ?? (() => new Date().toISOString()))(),
    );
    if (!destination) reject('invalid new import directory identity');
    root = destination;
    const { vault } = dependencies;
    if (await io(context, () => vault.exists(destination, context))) {
      throw new TransferFailure(createDomainError('conflict', {
        message: 'import destination already exists; it was not reused',
      }));
    }
    stop(context);
    mayHaveDispatched = true;
    await io(context, () => vault.mkdir(destination, context));

    const directories = new Set<string>();
    for (const { path } of manifest.files) {
      for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
        directories.add(path.slice(0, slash));
      }
    }
    for (const directory of [...directories].sort((a, b) =>
      a.split('/').length - b.split('/').length || a.localeCompare(b))) {
      await io(context, () => vault.mkdir(`${destination}/${directory}`, context));
    }

    const total = manifest.files.length;
    const totalBytes = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
    let completed = 0;
    let confirmedBytes = 0;
    emitBackupProgress(onProgress, { phase: 'copying', completed, total, bytes: confirmedBytes, totalBytes });
    for (const file of manifest.files) {
      const memberBytes = await expand(zip, files.get(file.path)!, budget, context);
      await exact(memberBytes, file.bytes, file.sha256, context);
      const path = `${destination}/${file.path}`;
      await io(context, () => vault.create(path, memberBytes, context));
      const readback = await io(context, () => vault.read(path, context));
      await exact(readback, file.bytes, file.sha256, context);
      completed += 1;
      confirmedBytes += file.bytes;
      emitBackupProgress(onProgress, { phase: 'copying', completed, total, bytes: confirmedBytes, totalBytes });
    }

    await io(context, () => inspectBackupPackageContents(vault, destination, manifest, context, onProgress));
    emitBackupProgress(onProgress, { phase: 'settling' });
    await io(context, () => vault.create(`${destination}/${manifestName}`, manifestBytes, context));
    const report = await io(context, () => verifyBackupPackage(vault, destination, context, onProgress));
    if (report.manifestSha256 !== (await hash(manifestBytes))) {
      reject('imported manifest readback changed');
    }
    stop(context);
    return okResult(context.operationId, report);
  } catch (cause) {
    return errorResult(context.operationId, mayHaveDispatched && root
      ? createDomainError('partial', {
        message: 'Archive import was not confirmed; the new folder was retained',
        userAction: 'repair',
        cause: { kind: 'backup-transfer-interrupted', root, error: failure(cause) },
      })
      : failure(cause));
  }
}

/** Read-only view enforces byte/cancellation limits even during the shared full package verifier. */
function boundedVault(
  vault: VaultAdapter,
  root: string,
  manifest: BackupManifest,
  manifestBytes: Uint8Array,
): VaultAdapter {
  const prefix = `${root}/`;
  const manifestPath = `${prefix}${manifestName}`;

  return new Proxy(vault, {
    get(target, key): unknown {
      if (key !== 'read') {
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      }

      const read: VaultAdapter['read'] = async (path, ctx) => {
        try {
          const bytes = await io(ctx, () => target.read(path, ctx));
          const relative = path.slice(root.length + 1);
          const member = manifest.files.find((file) => file.path === relative);

          if (path === manifestPath) {
            if (
              bytes.length !== manifestBytes.length ||
              !bytes.every((byte, index) => byte === manifestBytes[index])
            ) {
              reject('backup manifest changed during export');
            }
          } else if (
            !path.startsWith(prefix) ||
            !member ||
            bytes.length !== member.bytes ||
            bytes.length > BACKUP_TRANSFER_LIMITS.maxMemberBytes
          ) {
            reject('backup member size changed during export');
          }

          return okResult(ctx.operationId, Uint8Array.from(bytes));
        } catch (cause) {
          return errorResult(ctx.operationId, failure(cause));
        }
      };
      return read;
    },
  });
}

function backupArchiveName(manifest: BackupManifest): string {
  const name = backupRootName(manifest.backupId, manifest.createdAt);
  if (!name) reject('backup identity cannot be used as an archive name');
  return `${name}.zip`;
}

export async function exportBackupArchive(
  vault: VaultAdapter,
  root: string,
  context: OperationContext,
  onProgress?: BackupProgressObserver,
): Promise<Result<{ bytes: Uint8Array; fileName: string; root: string; manifestSha256: string }>> {
  const invalid = operationContextError(context);
  if (invalid) return errorResult(context?.operationId, invalid);
  const ctx = { ...context };

  try {
    stop(ctx);
    if (!isBackupRoot(root)) {
      reject('export requires a selected canonical backup root');
    }

    emitBackupProgress(onProgress, { phase: 'checking' });
    const rawManifest = await io(ctx, () => vault.read(`${root}/${manifestName}`, ctx));
    if (rawManifest.length > BACKUP_TRANSFER_LIMITS.maxManifestBytes) {
      reject('backup manifest exceeds transfer limits');
    }
    const manifestBytes = Uint8Array.from(rawManifest);
    const manifest = captureManifest(manifestBytes);
    const fileName = backupArchiveName(manifest);
    const source = boundedVault(vault, root, manifest, manifestBytes);
    const before = await io(ctx, () => verifyBackupPackage(source, root, ctx, onProgress));

    const locals: Uint8Array[] = [];
    const centrals: Uint8Array[] = [];
    let localLength = 0;
    let centralLength = 0;
    let completed = 0;
    let copiedBytes = 0;
    const total = manifest.files.length + 1;
    emitBackupProgress(onProgress, { phase: 'copying', completed, total });

    for (const member of [
      ...manifest.files,
      { path: manifestName, bytes: manifestBytes.length, sha256: before.manifestSha256 },
    ]) {
      const bytes = member.path === manifestName
        ? manifestBytes
        : await io(ctx, () => source.read(`${root}/${member.path}`, ctx));
      await exact(bytes, member.bytes, member.sha256, ctx);

      const zip = new JSZip();
      zip.file(member.path, bytes, {
        createFolders: false,
        date: new Date(manifest.createdAt),
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
      });
      const encoded = await collect(
        zip.generateInternalStream({ type: 'uint8array', compression: 'DEFLATE', streamFiles: false }),
        BACKUP_TRANSFER_LIMITS.maxArchiveBytes - localLength - centralLength,
        ctx,
      );
      const index = indexZip(encoded);
      const [entry] = index.entries;
      if (index.entries.length !== 1 || !entry || entry.name !== member.path) {
        reject('ZIP encoder changed member identity');
      }

      const local = encoded.slice(0, index.central);
      const central = encoded.slice(entry.central, entry.centralEnd);
      new DataView(central.buffer, central.byteOffset, central.byteLength).setUint32(42, localLength, true);
      locals.push(local);
      centrals.push(central);
      localLength += local.byteLength;
      centralLength += central.byteLength;
      if (localLength + centralLength + 22 > BACKUP_TRANSFER_LIMITS.maxArchiveBytes) {
        reject('export ZIP exceeds transfer limits');
      }
      completed += 1;
      copiedBytes += bytes.length;
      emitBackupProgress(onProgress, { phase: 'copying', completed, total, bytes: copiedBytes });
    }

    emitBackupProgress(onProgress, { phase: 'checking-source' });
    const after = await io(ctx, () => verifyBackupPackage(source, root, ctx, onProgress));
    if (
      after.manifestSha256 !== before.manifestSha256 ||
      after.inventory.observationDigest !== before.inventory.observationDigest
    ) {
      throw new TransferFailure(createDomainError('conflict', { message: 'backup changed during archive export' }));
    }

    const end = zipEnd(total, localLength, centralLength);
    stop(ctx);

    return okResult(ctx.operationId, {
      bytes: join([...locals, ...centrals, end], localLength + centralLength + end.byteLength),
      fileName,
      root,
      manifestSha256: before.manifestSha256,
    });
  } catch (cause) {
    return errorResult(ctx.operationId, failure(cause));
  }
}

/** Cumulative I/O limits, not an in-memory archive budget. Legacy buffer APIs retain their envelope.
 * Admitted members are <=32MiB; inflaters/capsules may hold several member-sized buffers.
 * VaultAdapter and inventory still use whole-file reads: an oversized/changing source can be
 * allocated by that adapter before core rejects it. These limits do not promise constant RSS.
 * Metadata and caller I/O chunks have separate finite bounds.
 */
export const BACKUP_STREAM_LIMITS = Object.freeze({
  ...BACKUP_TRANSFER_LIMITS,
  maxArchiveBytes: 512 * 1024 * 1024,
  maxExpandedBytes: 512 * 1024 * 1024,
  maxChunkBytes: 1024 * 1024,
  maxCentralBytes: 8 * 1024 * 1024,
  maxCompressedMemberBytes: 33 * 1024 * 1024,
});
interface RangeEntry extends ZipEntry { record: Uint8Array }
interface RangeArchive {
  index: ZipIndex;
  manifest: BackupManifest;
  manifestBytes: Uint8Array;
  files: Map<string, ZipEntry>;
  member(entry: ZipEntry, context: OperationContext): Promise<Uint8Array>;
  unchanged(context: OperationContext): Promise<void>;
}
function zipEnd(count: number, localLength: number, centralLength: number): Uint8Array {
  const bytes = new Uint8Array(22);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, centralLength, true);
  view.setUint32(16, localLength, true);
  return bytes;
}

/** Every host request is <=1MiB, exact-length and owned before the next await. */
function rangeReader(source: BackupArchiveSource) {
  const size = source?.size;
  const { maxArchiveBytes, maxChunkBytes } = BACKUP_STREAM_LIMITS;
  if (!Number.isSafeInteger(size) || size < 22 || size > maxArchiveBytes ||
      typeof source?.read !== 'function') {
    reject('ZIP input exceeds range-transfer limits');
  }

  async function read(offset: number, length: number, context: OperationContext): Promise<Uint8Array> {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
        offset < 0 || length < 0 || offset > size || length > size - offset) {
      reject('truncated ZIP range');
    }

    const owned = new Uint8Array(length);
    for (let written = 0; written < length;) {
      const count = Math.min(maxChunkBytes, length - written);
      stop(context);
      if (source.size !== size) reject('ZIP source size changed');
      const chunk = await io(context, () => source.read(offset + written, count, context));
      if (!(chunk instanceof Uint8Array) || chunk.length !== count) {
        reject('ZIP source returned a short or oversized range');
      }
      owned.set(chunk, written);
      written += count;
    }
    return owned;
  }

  return { size, read };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function validateRangePaths(entries: ZipEntry[]): void {
  const kinds = new Map<string, boolean>();
  const spellings = new Map<string, string>();
  const pathOf = (entry: ZipEntry): string =>
    entry.directory ? entry.name.slice(0, -1) : entry.name;

  for (const entry of entries) {
    const path = pathOf(entry);
    const key = portable(path);
    if (spellings.has(key)) reject('duplicate or portable-colliding ZIP member');
    spellings.set(key, path);
    kinds.set(path, entry.directory);
  }

  for (const entry of entries) {
    const path = pathOf(entry);
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
      const parent = path.slice(0, slash);
      const key = portable(parent);
      const spelling = spellings.get(key);
      if (spelling === undefined) {
        spellings.set(key, parent);
        kinds.set(parent, true);
      } else if (spelling !== parent || kinds.get(parent) !== true) {
        reject('ZIP file/directory or portable parent collision');
      }
    }
  }
}

export async function openRangeArchive(
  source: BackupArchiveSource,
  context: OperationContext,
): Promise<RangeArchive> {
  const limits = BACKUP_STREAM_LIMITS;
  const { size, read } = rangeReader(source);
  const tailLength = Math.min(size, 22 + 0xffff);
  const tailOffset = size - tailLength;
  const tail = await read(tailOffset, tailLength, context);
  const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let end = tailLength - 22;
  for (; end >= 0; end--) {
    if (tailView.getUint32(end, true) === 0x06054b50 &&
        end + 22 + tailView.getUint16(end + 20, true) === tailLength) {
      break;
    }
  }
  if (end < 0) reject('missing ZIP end record');

  const count = tailView.getUint16(end + 10, true);
  const centralLength = tailView.getUint32(end + 12, true);
  const central = tailView.getUint32(end + 16, true);
  if (tailView.getUint16(end + 4, true) !== 0 || tailView.getUint16(end + 6, true) !== 0 ||
      tailView.getUint16(end + 8, true) !== count || count === 0xffff || count > limits.maxEntries ||
      central === 0xffffffff || centralLength === 0xffffffff || centralLength > limits.maxCentralBytes ||
      central + centralLength !== tailOffset + end) {
    reject('unsupported ZIP layout or entry count');
  }

  const centralBytes = await read(central, centralLength, context);
  const view = new DataView(centralBytes.buffer, centralBytes.byteOffset, centralBytes.byteLength);
  const entries: RangeEntry[] = [];
  let cursor = 0;
  let expanded = 0;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > centralLength || view.getUint32(cursor, true) !== 0x02014b50) {
      reject('invalid ZIP central record');
    }
    const next = cursor + 46 + view.getUint16(cursor + 28, true) +
      view.getUint16(cursor + 30, true) + view.getUint16(cursor + 32, true);
    if (next > centralLength) reject('truncated ZIP central record');

    const compressed = view.getUint32(cursor + 20, true);
    const memberSize = view.getUint32(cursor + 24, true);
    const local = view.getUint32(cursor + 42, true);
    if (memberSize > limits.maxMemberBytes || compressed > limits.maxCompressedMemberBytes ||
        memberSize > limits.maxExpandedBytes - expanded || local >= central) {
      reject('ZIP member exceeds range-transfer limits');
    }
    expanded += memberSize;
    entries.push({
      name: '',
      directory: false,
      size: memberSize,
      crc: 0,
      local,
      localEnd: 0,
      central: central + cursor,
      centralEnd: central + next,
      record: centralBytes.slice(cursor, next),
    });
    cursor = next;
  }
  if (cursor !== centralLength) reject('extra ZIP central records');

  const byLocal = [...entries].sort((a, b) => a.local - b.local);
  if (byLocal.length === 0) {
    if (central !== 0) reject('hidden ZIP payload');
  } else if (byLocal[0].local !== 0) {
    reject('prepended ZIP payload');
  }
  const maxLocalLength = limits.maxCompressedMemberBytes + 30 + 2 * 0xffff + 16;
  for (let i = 0; i < byLocal.length; i++) {
    const entry = byLocal[i];
    const localEnd = byLocal[i + 1]?.local ?? central;
    const span = localEnd - entry.local;
    if (span <= 0 || span > maxLocalLength) reject('overlapping or oversized ZIP local record');
    entry.localEnd = localEnd;
  }

  async function readCapsule(entry: RangeEntry, operation: OperationContext) {
    const localLength = entry.localEnd - entry.local;
    const recordLength = entry.record.length;
    const owned = new Uint8Array(localLength + recordLength + 22);
    for (let copied = 0; copied < localLength;) {
      const count = Math.min(limits.maxChunkBytes, localLength - copied);
      owned.set(await read(entry.local + copied, count, operation), copied);
      copied += count;
    }
    owned.set(entry.record, localLength);
    // Rebase the central pointer so the classic ZIP validator can check this capsule in isolation.
    new DataView(owned.buffer).setUint32(localLength + 42, 0, true);
    owned.set(zipEnd(1, localLength, recordLength), localLength + recordLength);
    const { entries: validated } = indexZip(owned);
    const validatedEntry = validated[0];
    if (validated.length !== 1 || validatedEntry === undefined) reject('invalid ZIP member capsule');
    return { owned, validatedEntry };
  }

  for (const entry of entries) {
    const { validatedEntry } = await readCapsule(entry, context);
    entry.name = validatedEntry.name;
    entry.directory = validatedEntry.directory;
    entry.crc = validatedEntry.crc;
  }
  validateRangePaths(entries);

  const index: ZipIndex = { entries, central };
  const selected = selectPackage(index);

  async function member(entry: ZipEntry, operation: OperationContext): Promise<Uint8Array> {
    const { owned, validatedEntry } = await readCapsule(entry as RangeEntry, operation);
    const zip = await JSZip.loadAsync(owned, { createFolders: false, checkCRC32: false });
    return expand(zip, validatedEntry, { bytes: 0 }, operation);
  }

  const manifestBytes = await member(selected.manifest, context);
  const manifest = captureManifest(manifestBytes, limits);
  const files = authorizeMembers(index, selected.prefix, manifest);

  async function unchanged(operation: OperationContext): Promise<void> {
    // Rechecking layout bytes does not make the source an atomic snapshot.
    if (!sameBytes(tail, await read(tailOffset, tailLength, operation)) ||
        !sameBytes(centralBytes, await read(central, centralLength, operation))) {
      reject('ZIP layout changed during transfer');
    }
  }

  return { index, manifest, manifestBytes, files, member, unchanged };
}

export function archivePackageReader(archive: RangeArchive, root: string): BackupPackageReader {
  const manifestPath = `${root}/${manifestName}`;
  const files = new Map<string, BackupManifest["files"][number]>(
    archive.manifest.files.map((file) => [`${root}/${file.path}`, file] as const),
  );
  const directories = new Set<string>([root]);
  for (const path of files.keys()) {
    for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) {
      directories.add(path.slice(0, slash));
    }
  }

  return {
    async read(path, context) {
      try {
        if (path === manifestPath) {
          const { manifest } = selectPackage(archive.index);
          return okResult(context.operationId, await archive.member(manifest, context));
        }

        const file = files.get(path);
        if (!file) reject('archive view read outside selected members');
        return okResult(context.operationId, await archive.member(archive.files.get(file.path)!, context));
      } catch (cause) {
        return errorResult(context.operationId, failure(cause));
      }
    },

    async list(path, context) {
      stop(context);
      if (!directories.has(path)) {
        return errorResult(context.operationId, createDomainError('missing'));
      }

      const prefix = `${path}/`;
      const isChild = (candidate: string): boolean =>
        candidate.startsWith(prefix) &&
        !candidate.includes('/', prefix.length);

      const entries: { path: string; kind: 'folder' | 'file' }[] = [];
      for (const directory of directories) {
        if (isChild(directory)) entries.push({ path: directory, kind: 'folder' });
      }
      for (const file of files.keys()) {
        if (isChild(file)) entries.push({ path: file, kind: 'file' });
      }
      if (isChild(manifestPath)) entries.push({ path: manifestPath, kind: 'file' });

      return okResult(context.operationId, entries);
    },
  };
}

/** Large selected ZIP import: sequential range reads, independent fresh root, manifest published last. */
export async function importBackupArchiveSource(
  dependencies: { vault: VaultAdapter; newImportId?: () => string; now?: () => string },
  source: BackupArchiveSource,
  context: OperationContext,
  onProgress?: BackupProgressObserver,
): Promise<Result<VerifiedBackup>> {
  const invalid = operationContextError(context);
  if (invalid) return errorResult(context?.operationId, invalid);
  context = { ...context };

  let root: string | undefined;
  let mayHaveDispatched = false;
  try {
    stop(context);
    emitBackupProgress(onProgress, { phase: 'checking' });
    const archive = await openRangeArchive(source, context);
    const { manifest, manifestBytes, files } = archive;

    const destination = backupRootName(
      (dependencies.newImportId ?? (() => crypto.randomUUID()))(),
      (dependencies.now ?? (() => new Date().toISOString()))(),
    );
    if (!destination) reject('invalid new import directory identity');
    root = destination;
    const { vault } = dependencies;
    if (await io(context, () => vault.exists(destination, context))) {
      throw new TransferFailure(createDomainError('conflict', {
        message: 'import destination already exists; it was not reused',
      }));
    }
    // Range imports cross the partial-result boundary before io checks cancellation.
    mayHaveDispatched = true;
    await io(context, () => vault.mkdir(destination, context));

    const directories = new Set<string>();
    for (const { path } of manifest.files) {
      for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
        directories.add(path.slice(0, slash));
      }
    }
    for (const directory of [...directories].sort((a, b) =>
      a.split('/').length - b.split('/').length || a.localeCompare(b))) {
      await io(context, () => vault.mkdir(`${destination}/${directory}`, context));
    }

    const total = manifest.files.length;
    const totalBytes = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
    let completed = 0;
    let confirmedBytes = 0;
    emitBackupProgress(onProgress, { phase: 'copying', completed, total, bytes: confirmedBytes, totalBytes });
    for (const file of manifest.files) {
      const memberBytes = await archive.member(files.get(file.path)!, context);
      await exact(memberBytes, file.bytes, file.sha256, context);
      const path = `${destination}/${file.path}`;
      await io(context, () => vault.create(path, memberBytes, context));
      const readback = await io(context, () => vault.read(path, context));
      await exact(readback, file.bytes, file.sha256, context);
      completed += 1;
      confirmedBytes += file.bytes;
      emitBackupProgress(onProgress, { phase: 'copying', completed, total, bytes: confirmedBytes, totalBytes });
    }

    await io(context, () => inspectBackupPackageContents(vault, destination, manifest, context, onProgress));
    await archive.unchanged(context);
    const currentManifest = await archive.member(selectPackage(archive.index).manifest, context);
    if (!sameBytes(manifestBytes, currentManifest)) reject('ZIP manifest changed during import');

    emitBackupProgress(onProgress, { phase: 'settling' });
    await io(context, () => vault.create(`${destination}/${manifestName}`, manifestBytes, context));
    const report = await io(context, () => verifyBackupPackage(vault, destination, context, onProgress));
    if (report.manifestSha256 !== (await hash(manifestBytes))) {
      reject('imported manifest readback changed');
    }
    stop(context);
    return okResult(context.operationId, report);
  } catch (cause) {
    return errorResult(context.operationId, mayHaveDispatched && root
      ? createDomainError('partial', {
        message: 'Archive import was not confirmed; the new folder was retained',
        userAction: 'repair',
        cause: { kind: 'backup-transfer-interrupted', root, error: failure(cause) },
      })
      : failure(cause));
  }
}

async function writeBackupArchive(
  source: {
    root: string;
    manifest: BackupManifest;
    manifestBytes: Uint8Array;
    manifestSha256: string;
    read(file: BackupManifest['files'][number]): Promise<Uint8Array>;
    checkSource(): Promise<void>;
  },
  target: BackupArchiveTarget,
  context: OperationContext,
  onDispatch: () => void,
  onProgress?: BackupProgressObserver,
): Promise<SavedBackupArchive> {
  const fileName = backupArchiveName(source.manifest);
  const firstDosTime = Date.UTC(1980, 0, 1);
  const lastDosTime = Date.UTC(2107, 11, 31, 23, 59, 58);
  const createdAt = Date.parse(source.manifest.createdAt);
  const date = new Date(Math.min(lastDosTime, Math.max(firstDosTime, createdAt)));
  const dosDate = ((date.getUTCFullYear() - 1980) << 9)
    | ((date.getUTCMonth() + 1) << 5)
    | date.getUTCDate();
  const dosTime = (date.getUTCHours() << 11)
    | (date.getUTCMinutes() << 5)
    | (date.getUTCSeconds() >> 1);

  const manifestFile: BackupManifest['files'][number] = {
    path: manifestName,
    kind: 'marker',
    bytes: source.manifestBytes.byteLength,
    sha256: source.manifestSha256,
  };
  const members = [...source.manifest.files, manifestFile];
  const archiveLength = members.reduce(
    (length, file) => length + 30 + 46 + 2 * encoder.encode(file.path).length + file.bytes,
    22,
  );
  if (archiveLength > BACKUP_STREAM_LIMITS.maxArchiveBytes) {
    reject('export ZIP exceeds range-transfer limits');
  }

  let written = 0;
  async function write(bytes: Uint8Array): Promise<void> {
    for (let offset = 0; offset < bytes.byteLength; offset += BACKUP_STREAM_LIMITS.maxChunkBytes) {
      stop(context);
      onDispatch();
      // Await one owned slice before dispatching another to the host target.
      await io(context, () => target.write(bytes.slice(offset, offset + BACKUP_STREAM_LIMITS.maxChunkBytes), context));
    }
    written += bytes.byteLength;
  }

  const centralRecords: Uint8Array[] = [];
  let completed = 0, copiedBytes = 0;
  emitBackupProgress(onProgress, { phase: 'copying', completed, total: members.length, bytes: 0 });
  for (const file of members) {
    stop(context);
    const original = file.path === manifestName ? source.manifestBytes : await source.read(file);
    if (original.byteLength !== file.bytes) reject('backup member size changed');
    const bytes = Uint8Array.from(original);
    await exact(bytes, file.bytes, file.sha256, context);
    const name = encoder.encode(file.path);
    const checksum = crc32(bytes);

    const local = new Uint8Array(30 + name.byteLength);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, dosTime, true);
    localView.setUint16(12, dosDate, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, file.bytes, true);
    localView.setUint32(22, file.bytes, true);
    localView.setUint16(26, name.byteLength, true);
    local.set(name, 30);

    const central = new Uint8Array(46 + name.byteLength);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, dosTime, true);
    centralView.setUint16(14, dosDate, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, file.bytes, true);
    centralView.setUint32(24, file.bytes, true);
    centralView.setUint16(28, name.byteLength, true);
    centralView.setUint32(42, written, true);
    central.set(name, 46);
    centralRecords.push(central);

    await write(local);
    await write(bytes);
    completed++;
    copiedBytes += bytes.length;
    emitBackupProgress(onProgress, { phase: 'copying', completed, total: members.length, bytes: copiedBytes });
  }

  emitBackupProgress(onProgress, { phase: 'checking-source' });
  await source.checkSource();
  const localLength = written;
  const centralLength = centralRecords.reduce((sum, record) => sum + record.length, 0);
  for (const central of centralRecords) await write(central);
  await write(zipEnd(members.length, localLength, centralLength));

  emitBackupProgress(onProgress, { phase: 'settling' });
  const readback = await io(context, () => target.close(context));
  if (readback.size !== written) reject('external ZIP readback size mismatch');
  const archive = await openRangeArchive(readback, context);
  if (!sameBytes(archive.manifestBytes, source.manifestBytes)) {
    reject('external ZIP manifest readback mismatch');
  }
  const report = await io(context, () => verifyBackupPackage(
    archivePackageReader(archive, source.root), source.root, context, onProgress,
  ));
  await archive.unchanged(context);
  if (report.manifestSha256 !== source.manifestSha256) {
    reject('external ZIP manifest changed during verification');
  }
  stop(context);
  return {
    kind: 'backup-archive-saved',
    fileName,
    byteLength: written,
    manifest: report.manifest,
    manifestSha256: source.manifestSha256,
    inventory: report.inventory,
  };
}

async function failedArchiveTarget(
  target: BackupArchiveTarget | null | undefined,
  dispatched: boolean,
  cause: unknown,
): Promise<DomainError> {
  let didThrow = false;
  let abortError: unknown;
  try {
    await target?.abort();
  } catch (error) {
    didThrow = true;
    abortError = error;
  }
  const original = failure(cause);
  if (dispatched) {
    return createDomainError('partial', {
      message: 'External backup was not confirmed; inspect the selected file before discarding it',
      userAction: 'repair',
      cause: {
        kind: 'backup-archive-unconfirmed',
        error: original,
        ...(didThrow ? { abortError } : {}),
      },
    });
  }
  if (didThrow) {
    return {
      ...original,
      cause: { kind: 'backup-archive-target-abort-failed', error: original, abortError },
    };
  }
  return original;
}

export async function exportBackupArchiveToTarget(
  vault: VaultAdapter,
  root: string,
  target: BackupArchiveTarget,
  context: OperationContext,
  onProgress?: BackupProgressObserver,
  expectedManifestSha256?: string,
): Promise<Result<SavedBackupArchive>> {
  const invalidContext = operationContextError(context);
  if (invalidContext) return errorResult(context?.operationId, invalidContext);
  context = { ...context };
  let dispatched = false;
  try {
    stop(context);
    if (!isBackupRoot(root)) reject('export requires a selected canonical backup root');
    emitBackupProgress(onProgress, { phase: 'checking' });
    const rawManifest = await io(context, () => vault.read(`${root}/${manifestName}`, context));
    if (rawManifest.byteLength > BACKUP_STREAM_LIMITS.maxManifestBytes) {
      reject('backup manifest exceeds transfer limits');
    }
    const manifestBytes = Uint8Array.from(rawManifest);
    // A directory can be replaced while the user is in the save dialog. Confirm
    // the previewed bytes before reading any member of the replacement package.
    if (expectedManifestSha256 !== undefined) {
      const actual = await hash(manifestBytes);
      stop(context);
      if (actual !== expectedManifestSha256) {
        throw new TransferFailure(createDomainError('stale', {
          message: 'backup changed since preview', cause: { kind: 'backup-preview-changed' },
        }));
      }
    }
    const manifest = captureManifest(manifestBytes, BACKUP_STREAM_LIMITS);
    const bounded = boundedVault(vault, root, manifest, manifestBytes);
    const before = await io(context, () => verifyBackupPackage(bounded, root, context, onProgress));
    const receipt = await writeBackupArchive({
      root,
      manifest,
      manifestBytes,
      manifestSha256: before.manifestSha256,
      read: file => io(context, () => bounded.read(`${root}/${file.path}`, context)),
      async checkSource() {
        const after = await io(context, () => verifyBackupPackage(bounded, root, context, onProgress));
        if (after.manifestSha256 !== before.manifestSha256
          || after.inventory.observationDigest !== before.inventory.observationDigest) {
          throw new TransferFailure(createDomainError('conflict', {
            message: 'backup changed during external archive export',
          }));
        }
      },
    }, target, context, () => { dispatched = true; }, onProgress);
    return okResult(context.operationId, { ...receipt, sourceRoot: root });
  } catch (cause) {
    return errorResult(context.operationId, await failedArchiveTarget(target, dispatched, cause));
  }
}

export async function saveBackupArchive(
  dependencies: {
    vault: VaultAdapter;
    inspect(request: BackupInventoryRequest, context: OperationContext): Promise<Result<BackupInventory>>;
    newBackupId?: () => string;
    now?: () => string;
  },
  request: BackupInventoryRequest,
  target: BackupArchiveTarget,
  context: OperationContext,
  onProgress?: BackupProgressObserver,
): Promise<Result<SavedBackupArchive>> {
  const locationPaths = workspacePaths(dependencies.vault);
  const invalidContext = operationContextError(context);
  if (invalidContext) return errorResult(context?.operationId, invalidContext);
  context = { ...context };
  let dispatched = false;
  try {
    stop(context);
    const captured = captureBackupInventoryRequest(request);
    if (!captured || (context.bookId !== undefined && context.bookId !== captured.bookId)) {
      reject('invalid external backup scope');
    }
    if (!target || typeof target.write !== 'function' || typeof target.close !== 'function'
      || typeof target.abort !== 'function') {
      reject('invalid external backup target');
    }

    emitBackupProgress(onProgress, { phase: 'checking' });
    const before = await io(context, () => dependencies.inspect(captured, context));
    const plan = planBackupOutput(before, captured, dependencies, context);
    if (!plan.ok) throw new TransferFailure(plan.error);
    const { root, manifest: generated } = plan.value;
    const manifestBytes = encoder.encode(JSON.stringify(generated, null, 2));
    const manifest = captureManifest(manifestBytes, BACKUP_STREAM_LIMITS);
    const manifestSha256 = await hash(manifestBytes);
    const receipt = await writeBackupArchive({
      root,
      manifest,
      manifestBytes,
      manifestSha256,
      read: file => io(context, () => dependencies.vault.read(`${locationPaths.V3_ROOT}/${file.path}`, context)),
      async checkSource() {
        const after = await io(context, () => dependencies.inspect(captured, context));
        if (!backupOutputStillMatches(before, after, captured)) {
          throw new TransferFailure(createDomainError('conflict', {
            message: 'workspace changed during external backup export',
          }));
        }
      },
    }, target, context, () => { dispatched = true; }, onProgress);
    return okResult(context.operationId, {
      ...receipt,
      ...(captured.bookId ? { bookId: captured.bookId } : {}),
    });
  } catch (cause) {
    return errorResult(context.operationId, await failedArchiveTarget(target, dispatched, cause));
  }
}
