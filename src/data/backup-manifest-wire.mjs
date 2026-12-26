const MANIFEST_FIELDS = Object.freeze([
  'format',
  'formatVersion',
  'backupId',
  'createdAt',
  'workspaceId',
  'profile',
  'dataModel',
  'sourceIncluded',
  'files',
]);

const FILE_FIELDS = Object.freeze(['path', 'kind', 'bytes', 'sha256']);
const PROFILES = new Set(['knowledge', 'workspace', 'full']);
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

// Read only own data descriptors so validation never evaluates input getters.
function readExactRecord(record, expectedFields) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return undefined;

  const prototype = Object.getPrototypeOf(record);
  if (prototype !== Object.prototype && prototype !== null) return undefined;

  const keys = Reflect.ownKeys(record);
  if (keys.length !== expectedFields.length) return undefined;

  const keySet = new Set(keys);
  if (expectedFields.some((field) => !keySet.has(field))) return undefined;

  const values = new Map();
  for (const field of expectedFields) {
    const descriptor = Object.getOwnPropertyDescriptor(record, field);
    if (
      descriptor === undefined ||
      descriptor.enumerable !== true ||
      !hasOwn(descriptor, 'value')
    ) {
      return undefined;
    }
    values.set(field, descriptor.value);
  }

  return values;
}

function readExactFilesArray(files) {
  if (!Array.isArray(files) || Object.getPrototypeOf(files) !== Array.prototype) {
    return undefined;
  }

  const lengthDescriptor = Object.getOwnPropertyDescriptor(files, 'length');
  if (
    lengthDescriptor === undefined ||
    lengthDescriptor.enumerable !== false ||
    !hasOwn(lengthDescriptor, 'value') ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0
  ) {
    return undefined;
  }

  const length = lengthDescriptor.value;
  const keys = Reflect.ownKeys(files);
  if (keys.length !== length + 1) return undefined;

  const keySet = new Set(keys);
  if (!keySet.has('length')) return undefined;

  const values = new Array(length);
  for (let index = 0; index < length; index += 1) {
    const key = String(index);
    if (!keySet.has(key)) return undefined;

    const descriptor = Object.getOwnPropertyDescriptor(files, key);
    if (
      descriptor === undefined ||
      descriptor.enumerable !== true ||
      !hasOwn(descriptor, 'value')
    ) {
      return undefined;
    }
    values[index] = descriptor.value;
  }

  return values;
}

/**
 * Validate and detach a backup manifest using the host's trusted policy.
 * Returns a fresh manifest or undefined for any invalid input or policy error.
 */
export function captureManifest(value, policy) {
  try {
    const timeOk = policy.timeOk;
    const idOk = policy.idOk;
    const memberKind = policy.memberKind;
    const allows = policy.allows;
    const maxStatsBytes = policy.maxStatsBytes;

    if (
      typeof timeOk !== 'function' ||
      typeof idOk !== 'function' ||
      typeof memberKind !== 'function' ||
      typeof allows !== 'function' ||
      !Number.isSafeInteger(maxStatsBytes) ||
      maxStatsBytes < 0
    ) {
      return undefined;
    }

    const fields = readExactRecord(value, MANIFEST_FIELDS);
    if (fields === undefined) return undefined;

    const format = fields.get('format');
    const formatVersion = fields.get('formatVersion');
    const backupId = fields.get('backupId');
    const createdAt = fields.get('createdAt');
    const workspaceId = fields.get('workspaceId');
    const profile = fields.get('profile');
    const dataModel = fields.get('dataModel');
    const sourceIncluded = fields.get('sourceIncluded');

    if (
      format !== 'ob-ebook-backup' ||
      formatVersion !== 1 ||
      typeof backupId !== 'string' ||
      backupId.length !== 36 ||
      !UUID_PATTERN.test(backupId) ||
      typeof createdAt !== 'string' ||
      timeOk(createdAt) !== true ||
      typeof workspaceId !== 'string' ||
      idOk(workspaceId) !== true ||
      !PROFILES.has(profile) ||
      dataModel !== 'ob-ebook-v3' ||
      sourceIncluded !== (profile === 'full')
    ) {
      return undefined;
    }

    const inputFiles = readExactFilesArray(fields.get('files'));
    if (inputFiles === undefined) return undefined;

    const outputFiles = [];
    const normalizedPaths = new Set();
    let hasMarker = false;

    for (const inputFile of inputFiles) {
      const file = readExactRecord(inputFile, FILE_FIELDS);
      if (file === undefined) return undefined;

      const path = file.get('path');
      const kind = file.get('kind');
      const bytes = file.get('bytes');
      const sha256 = file.get('sha256');

      if (
        typeof path !== 'string' ||
        typeof kind !== 'string' ||
        kind.length === 0 ||
        !Number.isSafeInteger(bytes) ||
        bytes < 0 ||
        typeof sha256 !== 'string' ||
        sha256.length !== 64 ||
        !SHA256_PATTERN.test(sha256)
      ) {
        return undefined;
      }

      const resolvedKind = memberKind(path);
      if (
        typeof resolvedKind !== 'string' ||
        resolvedKind.length === 0 ||
        resolvedKind !== kind ||
        allows(profile, kind) !== true
      ) {
        return undefined;
      }

      if (kind === 'reading-stats' && (bytes < 1 || bytes > maxStatsBytes)) {
        return undefined;
      }

      const normalizedPath = path.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
      if (normalizedPaths.has(normalizedPath)) return undefined;
      normalizedPaths.add(normalizedPath);

      if (kind === 'marker') hasMarker = true;
      outputFiles.push({ path, kind, bytes, sha256 });
    }

    if (profile !== 'knowledge' && !hasMarker) return undefined;

    return {
      format,
      formatVersion,
      backupId,
      createdAt,
      workspaceId,
      profile,
      dataModel,
      sourceIncluded,
      files: outputFiles,
    };
  } catch {
    return undefined;
  }
}
