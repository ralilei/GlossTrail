import type { App } from 'obsidian';
import { isStableId } from './contracts';
import {
  createVerifiedStatsLocalStorage,
  type LocalReadingStatsApiVersionGuard,
} from './obsidian-local-reading-stats';
import { openReadingStatsArtifacts } from './workspace-artifacts';
import {
  AUTOMATIC_READING_STATS_GROUP_ID,
  validateSharedReadingStatsControl,
  validateSharedReadingStatsContribution,
  type SharedReadingStatsLocalStore,
  type SharedReadingStatsStore,
} from './shared-reading-stats';

type Entry = { name: string; folder: boolean };
type ObjectValue = Record<string, unknown>;
type Contribution = NonNullable<ReturnType<typeof validateSharedReadingStatsContribution>>;

const FORMAT = 'ob-ebook-stats-v1';
const AUTO = AUTOMATIC_READING_STATS_GROUP_ID;
const FOUNDERS = 'founders';
const SOURCE_FILE = /^source-([A-Za-z0-9_-]{1,128})\.json$/;
const PROPOSAL_FILE = /^proposal-([A-Za-z0-9_-]{1,128})\.json$/;
const EPOCH_FILE = /^epoch-(\d{1,16})-([A-Za-z0-9_-]{1,128})\.json$/;

function fail(message: string): never {
  throw new Error(message);
}

function requireId(value: unknown, message: string): asserts value is string {
  if (!isStableId(value)) fail(message);
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function copyOf(name: string): string | undefined {
  return /^(group|(?:source|proposal|goal)-[A-Za-z0-9_-]{1,128})(?:[ (.].*)\.json$/i.exec(name)?.[1];
}

function assertUnambiguous(entries: Entry[], expected: string): void {
  const folded = expected.toLowerCase();
  const stem = folded.slice(0, -5);
  for (const entry of entries) {
    if (entry.name === expected) continue;
    if (entry.name.toLowerCase() === folded || copyOf(entry.name)?.toLowerCase() === stem) {
      fail('Conflicting statistics files; last verified value retained');
    }
  }
}

function parseFrame(raw: string, workspaceId: string): unknown {
  const frame: unknown = JSON.parse(raw);
  if (!frame || typeof frame !== 'object' || !('workspaceId' in frame) || frame.workspaceId !== workspaceId
    || !('format' in frame) || frame.format !== FORMAT || !('payload' in frame) || !frame.payload || Object.keys(frame).length !== 3) {
    fail('Invalid reading statistics exchange file');
  }
  return frame.payload;
}

function sourceName(id: string): string {
  requireId(id, 'Invalid contribution identity');
  return `source-${id}.json`;
}

function autoProposal(value: unknown) {
  const proposal = validateSharedReadingStatsControl(value);
  return proposal?.groupId === AUTO && proposal.revision === 0 ? proposal : null;
}

function autoGoal(value: unknown) {
  const goal = validateSharedReadingStatsControl(value);
  return goal?.groupId === AUTO && goal.revision > 0 ? goal : null;
}

export function obsidianSharedStatsPorts(
  app: Pick<App, 'vault' | 'loadLocalStorage' | 'saveLocalStorage'>,
  workspaceId: string,
  libraryRoot: string,
  current: () => boolean,
  api: LocalReadingStatsApiVersionGuard,
  exchangeAllowed: () => boolean = () => true,
): {
  root: string;
  store: SharedReadingStatsStore;
  localStore: SharedReadingStatsLocalStore;
} {
  const files = openReadingStatsArtifacts(
    app.vault,
    workspaceId,
    libraryRoot,
    () => current() && exchangeAllowed(),
  );
  const local = createVerifiedStatsLocalStorage(app, api);
  const localKey = `ob-ebook:shared-reading-stats:v1:${workspaceId}:${libraryRoot}`;

  async function readAt(parts: string[]): Promise<unknown> {
    requireId(parts[0], 'Invalid statistics group');
    const raw = await files.read(parts);
    return raw === null ? null : parseFrame(raw, workspaceId);
  }

  async function checkName(parts: string[]): Promise<void> {
    requireId(parts[0], 'Invalid statistics group');
    const name = parts[parts.length - 1];
    assertUnambiguous(await files.list(parts.slice(0, -1)), name);
  }

  async function readChecked(parts: string[]): Promise<unknown> {
    await checkName(parts);
    return readAt(parts);
  }

  async function writeAt(
    parts: string[], value: unknown, before: unknown, normalize: (value: unknown) => unknown,
  ): Promise<void> {
    await checkName(parts);
    const raw = await files.read(parts);
    const previous = raw === null ? null : normalize(parseFrame(raw, workspaceId));
    const expected = before === null ? null : normalize(before);
    if ((raw !== null && !previous) || (before !== null && !expected) || !sameJson(previous, expected)) {
      fail('Statistics write precondition changed');
    }
    await files.put(parts, JSON.stringify({ format: FORMAT, workspaceId, payload: value }), raw);
  }

  // The immutable fence is only authority over the source and epoch, never a time contribution.
  async function readFencesFromEntries(groupId: string, entries: Entry[]) {
    const highest = new Map<string, { epoch: number; name: string }>();
    for (const entry of entries) {
      const match = EPOCH_FILE.exec(entry.name);
      if (!match) continue;
      const [, epochText, deviceId] = match;
      const epoch = Number(epochText);
      if (!Number.isSafeInteger(epoch) || epoch < 1 || String(epoch) !== epochText || entry.folder) {
        fail('Invalid statistics epoch fence');
      }
      const prior = highest.get(deviceId);
      if (!prior || epoch > prior.epoch) highest.set(deviceId, { epoch, name: entry.name });
    }

    const result = new Map<string, { deviceId: string; sourceId: string; epoch: number }>();
    for (const [deviceId, chosen] of highest) {
      const fence = await readAt([groupId, chosen.name]) as ObjectValue | null;
      if (!fence || fence.groupId !== groupId || fence.deviceId !== deviceId
        || fence.epoch !== chosen.epoch || !isStableId(fence.sourceId)) fail('Unverified statistics epoch fence');
      result.set(deviceId, { deviceId, sourceId: fence.sourceId, epoch: chosen.epoch });
    }
    return result;
  }

  const listGroupIds = async (): Promise<string[]> => {
    await files.verified();
    const entries = await files.list();
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.') && !entry.folder) continue;
      const key = entry.name.toLowerCase();
      if (!entry.folder || !isStableId(entry.name) || seen.has(key) || (key === AUTO && entry.name !== AUTO)) {
        fail('Shared statistics group discovery could not be verified');
      }
      seen.add(key);
      ids.push(entry.name);
    }
    return ids;
  };

  const store: SharedReadingStatsStore = {
    automatic: {
      listGroupIds,

      listProposals: async () => {
        const autoEntries = await files.list([AUTO]);
        const badEntry = autoEntries.some(({ name, folder }) => {
          const folded = name.toLowerCase();
          return folded === 'group.json' || copyOf(name)?.toLowerCase() === 'group'
            || (folded === FOUNDERS && (name !== FOUNDERS || !folder));
        });
        if (badEntry) fail('Conflicting automatic statistics directory');
        const entries = await files.list([AUTO, FOUNDERS]);
        const proposals: Array<{ writerId: string; value: unknown }> = [];
        for (const entry of entries) {
          if (!entry.name.toLowerCase().startsWith('proposal')) continue;
          const match = PROPOSAL_FILE.exec(entry.name);
          if (!match || entry.folder) fail('Conflicting automatic statistics proposal files');
          const value = await readChecked([AUTO, FOUNDERS, entry.name]);
          proposals.push({ writerId: match[1], value });
        }
        return proposals;
      },

      writeProposal: async (value) => {
        if (!autoProposal(value)) fail('Invalid automatic statistics proposal');
        await writeAt([AUTO, FOUNDERS, `proposal-${value.ownerDeviceId}.json`], value, null, autoProposal);
      },
    },

    readControl: async (groupId, ownerId) => {
      if (groupId !== AUTO) return readChecked([groupId, 'group.json']);
      requireId(ownerId, 'Invalid automatic statistics owner');
      const goal = await readChecked([AUTO, FOUNDERS, `goal-${ownerId}.json`]);
      if (goal === null) return readChecked([AUTO, FOUNDERS, `proposal-${ownerId}.json`]);
      if (!autoGoal(goal)) fail('Invalid automatic statistics goal');
      return goal;
    },

    writeControl: async (value, before) => {
      if (value.groupId !== AUTO) {
        await writeAt([value.groupId, 'group.json'], value, before, validateSharedReadingStatsControl);
        return;
      }
      const owner = value.ownerDeviceId;
      if (!autoGoal(value) || !before || before.groupId !== AUTO || before.ownerDeviceId !== owner
        || value.revision !== before.revision + 1) fail('Invalid automatic statistics goal change');
      const goalPath = [AUTO, FOUNDERS, `goal-${owner}.json`];
      if (before.revision === 0) {
        // First goal edit does not replace bytes of the immutable proposal.
        const proposal = await readChecked([AUTO, FOUNDERS, `proposal-${owner}.json`]);
        if (!sameJson(autoProposal(proposal), autoProposal(before))) fail('Automatic statistics proposal precondition changed');
      }
      await writeAt(goalPath, value, before.revision === 0 ? null : before, autoGoal);
    },

    listEpochFences: async (groupId) => {
      const floors = await readFencesFromEntries(groupId, await files.list([groupId]));
      return Array.from(floors.values());
    },

    readContribution: async (groupId, deviceId) => readChecked([groupId, sourceName(deviceId)]),

    writeContribution: async (value, before) => {
      if (!validateSharedReadingStatsContribution(value)) fail('Invalid statistics contribution');
      const { groupId, deviceId, sourceId, epoch } = value;
      const entries = await files.list([groupId]);
      const floors = await readFencesFromEntries(groupId, entries);
      const observed = floors.get(deviceId);
      const floor = observed?.epoch ?? 0;
      if (observed && observed.sourceId !== sourceId) fail('Statistics source changed');
      if (epoch < floor) fail('Obsolete statistics epoch');

      if (epoch > floor) {
        const predecessor = await readAt([groupId, sourceName(deviceId)]);
        if ((predecessor !== null && !validateSharedReadingStatsContribution(predecessor))
          || !sameJson(validateSharedReadingStatsContribution(predecessor), validateSharedReadingStatsContribution(before))) {
          fail('Statistics epoch predecessor changed');
        }
        await writeAt([groupId, `epoch-${epoch}-${deviceId}.json`], { groupId, deviceId, sourceId, epoch }, null, v => v);
      }
      await writeAt([groupId, sourceName(deviceId)], value, before, validateSharedReadingStatsContribution);
    },

    listContributions: async (groupId) => {
      requireId(groupId, 'Invalid statistics group');
      const entries = await files.list([groupId]);
      const floors = await readFencesFromEntries(groupId, entries);
      const result: Array<{ deviceId: string; value: unknown }> = [];

      for (const entry of entries) {
        if (EPOCH_FILE.test(entry.name)) continue;
        if (entry.name === 'group.json' && !entry.folder) continue;
        if (groupId === AUTO && entry.name === FOUNDERS && entry.folder) continue;

        const match = SOURCE_FILE.exec(entry.name);
        if (!match || entry.folder) {
          result.push({ deviceId: copyOf(entry.name)?.replace(/^source-/, '') ?? '', value: null });
          continue;
        }

        const deviceId = match[1];
        let value: Contribution | null = null;
        try {
          value = validateSharedReadingStatsContribution(await readAt([groupId, entry.name]));
          const floor = floors.get(deviceId);
          if (value && floor && (value.sourceId !== floor.sourceId || value.epoch < floor.epoch)) {
            value = null;
          }
        } catch {
          value = null;
        }
        result.push({ deviceId, value });
      }
      return result;
    },
  };

  const localStore: SharedReadingStatsLocalStore = {
    load: async () => {
      if (!current()) fail('Reading library changed');
      return local.readLocal(localKey);
    },

    save: async (value) => {
      if (!current()) fail('Reading library changed');
      local.writeLocal(localKey, value);
      if (!sameJson(local.readLocal(localKey), value)) {
        fail('Local statistics exchange state was not saved');
      }
    },
  };

  return { root: files.root, store, localStore };
}
