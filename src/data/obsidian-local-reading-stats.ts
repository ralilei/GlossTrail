import type { App } from 'obsidian';
import { isStableId } from './contracts';
import {
  createLocalReadingStats,
  UnknownLocalReadingStatsValue,
  validateLocalReadingStats,
  type LocalReadingStats,
  type LocalReadingStatsOwnership,
  type LocalReadingStatsStore,
  type LocalReadingClock,
  type LocalReadingStatsRelease,
} from './local-reading-stats';

export type LocalReadingStatsApp = Pick<App, 'loadLocalStorage' | 'saveLocalStorage'>;
export type LocalReadingStatsApiVersionGuard = typeof import('obsidian').requireApiVersion;

export const LOCAL_READING_STATS_KEY_PREFIX = 'ob-ebook:local-reading-stats:v1:';

export function localReadingStatsKeys(workspaceKey: string): {
  data: string;
  enabled: string;
  lock: string;
} {
  if (!isStableId(workspaceKey)) {
    throw new Error('A verified stable workspace identity is required');
  }
  const data = `${LOCAL_READING_STATS_KEY_PREFIX}${workspaceKey}`;
  return {
    data,
    enabled: `${data}:enabled`,
    lock: `${data}:writer`,
  };
}

export function createVerifiedStatsLocalStorage(
  app: LocalReadingStatsApp,
  requireApiVersion?: LocalReadingStatsApiVersionGuard,
  preferenceKey?: string,
): {
  readLocal(key: string): unknown;
  writeLocal(key: string, value: unknown): void;
} {
  function access(key: string, write?: { value: unknown }): unknown {
    const unavailable = 'This host does not provide device-local statistics storage (Obsidian 1.8.7 or later is required)';
    if (typeof requireApiVersion !== 'function') throw new Error(unavailable);
    if (requireApiVersion('1.8.7')) {
      if (typeof app?.loadLocalStorage !== 'function' || typeof app?.saveLocalStorage !== 'function') throw new Error(unavailable);
      if (write) return app.saveLocalStorage(key, write.value);
      return app.loadLocalStorage(key);
    }
    throw new Error(unavailable);
  }

  return {
    readLocal(key: string): unknown {
      const value = access(key);
      if (value !== null && value !== undefined) return value;

      const preference = key === preferenceKey;
      let raw: string | null;
      try {
        const appId: unknown = Reflect.get(app, 'appId');
        if (typeof appId !== 'string' || appId.length === 0) {
          throw new Error('Missing Vault storage identity');
        }
        raw = window.localStorage.getItem(`${appId}-${key}`);
      } catch (cause) {
        throw new UnknownLocalReadingStatsValue(preference
          ? 'Cannot verify that the local statistics preference is missing for this Vault'
          : 'Cannot verify that local statistics are missing for this Vault', { cause });
      }
      if (raw !== null) throw new UnknownLocalReadingStatsValue(preference
        ? 'Stored local statistics preference could not be read; existing data was not overwritten'
        : 'Stored local statistics could not be read; existing data was not overwritten');
      return null;
    },

    writeLocal(key: string, value: unknown): void {
      access(key, { value });
    },
  };
}

export function createObsidianLocalReadingStatsStore(
  app: LocalReadingStatsApp,
  workspaceKey: string,
  requireApiVersion?: LocalReadingStatsApiVersionGuard,
): LocalReadingStatsStore {
  const keys = localReadingStatsKeys(workspaceKey);
  const local = createVerifiedStatsLocalStorage(app, requireApiVersion, keys.enabled);

  function readPreference(): unknown {
    const value = local.readLocal(keys.enabled);
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'object' && !Array.isArray(value)) {
      const wire = value as Record<string, unknown>;
      if (wire.schemaVersion === 1 && typeof wire.enabled === 'boolean'
        && Object.keys(wire).length === 2
        && Object.keys(wire).every(key => key === 'schemaVersion' || key === 'enabled')) return wire.enabled;
    }
    throw new Error('Stored local statistics preference is invalid');
  }

  return {
    async load() { return local.readLocal(keys.data); },

    async save(value) {
      const checked = validateLocalReadingStats(value, workspaceKey);
      if (!checked) throw new Error('Refusing to save invalid local statistics');
      const copy = structuredClone(checked);
      local.writeLocal(keys.data, copy);
      const verified = validateLocalReadingStats(local.readLocal(keys.data), workspaceKey);
      if (JSON.stringify(verified) !== JSON.stringify(checked)) {
        throw new Error('Device-local statistics were not saved');
      }
    },

    async loadEnabled() { return readPreference(); },

    async saveEnabled(value) {
      // The SDK cannot persist a bare false; use the existing truthy envelope.
      local.writeLocal(keys.enabled, { schemaVersion: 1, enabled: value });
      if (readPreference() !== value) throw new Error('Device-local statistics preference was not saved');
    },
  };
}

function ownershipError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error('Statistics ownership failed', { cause: error });
}

export function createWebLocksReadingStatsOwnership(
  locks: Pick<LockManager, 'request'> | undefined,
  workspaceKey: string,
  exchange = false,
): LocalReadingStatsOwnership {
  const keys = localReadingStatsKeys(workspaceKey);
  const lockName = `${keys.lock}${exchange ? ':exchange' : ''}`;

  const acquire = (): Promise<LocalReadingStatsRelease | null> => {
    if (!locks || typeof locks.request !== 'function') {
      return Promise.reject(new Error('Safe cross-window statistics ownership is unavailable; recording is paused'));
    }

    return new Promise<LocalReadingStatsRelease | null>((resolve, reject) => {
      try {
        const request = locks.request(lockName, { mode: 'exclusive', ifAvailable: true }, async lock => {
          if (!lock) { resolve(null); return; }

          let signalRelease!: () => void;
          const held = new Promise<void>(done => { signalRelease = done; });
          const release: LocalReadingStatsRelease = async () => {
            signalRelease();
            // The platform keeps ownership until the outer request actually settles.
            await request;
          };
          resolve(release);
          await held;
        });
        void request.catch(error => reject(ownershipError(error)));
      } catch (error) {
        reject(ownershipError(error));
      }
    });
  };

  return { acquire };
}

export function createObsidianLocalReadingStats(options: {
  app: LocalReadingStatsApp;
  workspaceKey: string;
  requireApiVersion?: LocalReadingStatsApiVersionGuard;
  locks: Pick<LockManager, 'request'> | undefined;
  clock?: LocalReadingClock;
  newDeviceScope?: () => string;
}): LocalReadingStats {
  return createLocalReadingStats({
    ...options,
    store: createObsidianLocalReadingStatsStore(
      options.app,
      options.workspaceKey,
      options.requireApiVersion,
    ),
    ownership: createWebLocksReadingStatsOwnership(options.locks, options.workspaceKey),
  });
}
