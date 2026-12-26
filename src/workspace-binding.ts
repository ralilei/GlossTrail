import { isStableId } from "./data/contracts";
import { DEFAULT_WORKSPACE_ROOT, isWorkspaceRoot } from "./data/workspace-location";

export interface WorkspaceBinding { version: 2; workspaceId: string; root: string }
export interface WorkspaceBindingSnapshot {
  kind: "unbound" | "bound" | "invalid";
  present: boolean;
  readable: boolean;
  raw: unknown;
  serialized: string | null;
  workspaceId?: string;
  root?: string;
  unsupportedVersion?: boolean;
}

/** A locator for one explicitly started operation, never a publication/resume lease. */
export interface WorkspaceSetupLocator {
  version: 1;
  kind: "empty-workspace";
  root: string;
  operationId: string;
}
export interface WorkspaceSetupSnapshot {
  kind: "absent" | "pending" | "invalid";
  readable: boolean;
  present: boolean;
  serialized: string | null;
  locator?: Readonly<WorkspaceSetupLocator>;
}

export const WORKSPACE_BINDING_KEY = 'v3WorkspaceBinding';
export const WORKSPACE_SETUP_KEY = 'v3WorkspaceSetup';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// Compare all JSON data, including unknown fields; object key order alone changes nothing.
export function serializeWorkspaceControl(value: unknown): string {
  const serialized = JSON.stringify(value, (_key: string, item: unknown) =>
    isRecord(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]] as const),
        )
      : item,
  );

  if (serialized === undefined) {
    throw new Error('invalid-workspace-control');
  }

  return serialized;
}

export function workspaceBindingSnapshot(
  data: unknown,
): WorkspaceBindingSnapshot {
  if (data === null || data === undefined) {
    return Object.freeze({
      kind: 'unbound' as const,
      present: false,
      readable: true,
      raw: undefined,
      serialized: null,
    });
  }

  if (!isRecord(data)) {
    return Object.freeze({
      kind: 'invalid' as const,
      present: false,
      readable: false,
      raw: undefined,
      serialized: null,
    });
  }

  if (!Object.prototype.hasOwnProperty.call(data, WORKSPACE_BINDING_KEY)) {
    return Object.freeze({
      kind: 'unbound' as const,
      present: false,
      readable: true,
      raw: undefined,
      serialized: null,
    });
  }

  try {
    const serialized = serializeWorkspaceControl(data[WORKSPACE_BINDING_KEY]);
    const raw: unknown = JSON.parse(serialized);

    if (isRecord(raw)) {
      const keyCount = Object.keys(raw).length;

      if (
        keyCount === 2 &&
        raw.version === 1 &&
        typeof raw.workspaceId === 'string' &&
        isStableId(raw.workspaceId)
      ) {
        return Object.freeze({
          kind: 'bound' as const,
          present: true,
          readable: true,
          raw,
          serialized,
          workspaceId: raw.workspaceId,
          root: DEFAULT_WORKSPACE_ROOT,
        });
      }

      if (
        keyCount === 3 &&
        raw.version === 2 &&
        typeof raw.workspaceId === 'string' &&
        isStableId(raw.workspaceId) &&
        typeof raw.root === 'string' &&
        isWorkspaceRoot(raw.root)
      ) {
        return Object.freeze({
          kind: 'bound' as const,
          present: true,
          readable: true,
          raw,
          serialized,
          workspaceId: raw.workspaceId,
          root: raw.root,
        });
      }
    }

    const unsupportedVersion =
      isRecord(raw) &&
      typeof raw.version === 'number' &&
      raw.version !== 1 &&
      raw.version !== 2;

    if (unsupportedVersion) {
      return Object.freeze({
        kind: 'invalid' as const,
        present: true,
        readable: true,
        raw,
        serialized,
        unsupportedVersion: true,
      });
    }

    return Object.freeze({
      kind: 'invalid' as const,
      present: true,
      readable: true,
      raw,
      serialized,
    });
  } catch {
    return Object.freeze({
      kind: 'invalid' as const,
      present: true,
      readable: false,
      raw: undefined,
      serialized: null,
    });
  }
}

export function sameWorkspaceBinding(
  left: WorkspaceBindingSnapshot,
  right: WorkspaceBindingSnapshot,
): boolean {
  return (
    left.readable &&
    right.readable &&
    left.present === right.present &&
    left.serialized === right.serialized
  );
}

export function workspaceBindingPayload(
  data: unknown,
  expected: WorkspaceBindingSnapshot,
  workspaceId: string,
  root: string = DEFAULT_WORKSPACE_ROOT,
): Record<string, unknown> {
  if (!isStableId(workspaceId) || !isWorkspaceRoot(root)) {
    throw new Error('invalid-workspace-identity');
  }

  if (!sameWorkspaceBinding(expected, workspaceBindingSnapshot(data))) {
    throw new Error('workspace-binding-changed');
  }

  const payload = isRecord(data) ? data : {};
  const binding: WorkspaceBinding = { version: 2, workspaceId, root };
  return { ...payload, [WORKSPACE_BINDING_KEY]: binding };
}

const WORKSPACE_SETUP_OPERATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function workspaceSetupSnapshot(
  data: unknown,
): WorkspaceSetupSnapshot {
  if (data === null || data === undefined) {
    return Object.freeze({
      kind: 'absent' as const,
      readable: true,
      present: false,
      serialized: null,
    });
  }

  if (!isRecord(data)) {
    return Object.freeze({
      kind: 'invalid' as const,
      readable: false,
      present: false,
      serialized: null,
    });
  }

  if (!Object.hasOwn(data, WORKSPACE_SETUP_KEY)) {
    return Object.freeze({
      kind: 'absent' as const,
      readable: true,
      present: false,
      serialized: null,
    });
  }

  try {
    const serialized = serializeWorkspaceControl(data[WORKSPACE_SETUP_KEY]);
    const raw: unknown = JSON.parse(serialized);

    if (
      isRecord(raw) &&
      Object.keys(raw).length === 4 &&
      raw.version === 1 &&
      raw.kind === 'empty-workspace' &&
      typeof raw.root === 'string' &&
      isWorkspaceRoot(raw.root) &&
      typeof raw.operationId === 'string' &&
      WORKSPACE_SETUP_OPERATION_ID_PATTERN.test(raw.operationId)
    ) {
      const locator = Object.freeze(raw as unknown as WorkspaceSetupLocator);
      return Object.freeze({
        kind: 'pending' as const,
        readable: true,
        present: true,
        serialized,
        locator,
      });
    }

    return Object.freeze({
      kind: 'invalid' as const,
      readable: true,
      present: true,
      serialized,
    });
  } catch {
    return Object.freeze({
      kind: 'invalid' as const,
      readable: false,
      present: true,
      serialized: null,
    });
  }
}

export function workspaceSetupPayload(
  data: unknown,
  expected: WorkspaceSetupSnapshot,
  locator: WorkspaceSetupLocator | null,
): Record<string, unknown> {
  const observed = workspaceSetupSnapshot(data);
  if (
    !observed.readable ||
    !expected.readable ||
    observed.present !== expected.present ||
    observed.serialized !== expected.serialized
  ) {
    throw new Error('workspace-setup-changed');
  }

  const payload: Record<string, unknown> = isRecord(data) ? { ...data } : {};

  if (locator === null) {
    delete payload[WORKSPACE_SETUP_KEY];
    return payload;
  }

  if (
    workspaceSetupSnapshot({ [WORKSPACE_SETUP_KEY]: locator }).kind !== 'pending'
  ) {
    throw new Error('invalid-workspace-setup');
  }

  payload[WORKSPACE_SETUP_KEY] = { ...locator };
  return payload;
}
