import { isStableId } from "./contracts";
import { AUTOMATIC_READING_STATS_GROUP_ID as AUTO, validateSharedReadingStatsControl, validateSharedReadingStatsContribution } from "./shared-reading-stats";
import { assertWorkspaceRoot } from "./workspace-location";

type Member = { kind: "control"; group: string }
  | { kind: "contribution"; group: string; id: string }
  | { kind: "fence"; group: string; id: string; epoch: number }
  | { kind: "proposal" | "goal"; group: string; id: string };

export const READING_STATS_ARTIFACT_NAME = 'ob-ebook-reading-stats';
export const READING_STATS_ARTIFACT_PATH = `workspace/artifacts/${READING_STATS_ARTIFACT_NAME}`;
export const READING_STATS_ARTIFACT_MAX_BYTES = 16 * 1024 * 1024;

export function readingStatsArtifactRoot(workspaceRoot: string): string {
  assertWorkspaceRoot(workspaceRoot);
  return `${workspaceRoot}/${READING_STATS_ARTIFACT_PATH}`;
}

function isCanonicalReadingStatsGroup(group: string): boolean {
  return (
    isStableId(group) &&
    (group.toLowerCase() !== AUTO || group === AUTO)
  );
}

/** Exact owned filenames: not conflict copies or in-progress files. */
export function classifyReadingStatsArtifactMember(
  relative: unknown,
): Member | undefined {
  if (typeof relative !== 'string') return undefined;

  const parts = relative.split('/');
  if (parts.length < 2 || parts.length > 3) return undefined;

  const group = parts[0];
  if (!isCanonicalReadingStatsGroup(group)) return undefined;

  if (parts.length === 2) {
    const filename = parts[1];

    if (group.toLowerCase() !== AUTO && filename === 'group.json') {
      return { kind: 'control', group };
    }

    const sourceMatch = /^source-([A-Za-z0-9_-]{1,128})\.json$/.exec(filename);
    if (sourceMatch && sourceMatch[0] === filename) {
      return { kind: 'contribution', group, id: sourceMatch[1] };
    }

    const fenceMatch = /^epoch-([1-9]\d{0,15})-([A-Za-z0-9_-]{1,128})\.json$/.exec(
      filename,
    );
    if (fenceMatch && fenceMatch[0] === filename) {
      const epoch = Number(fenceMatch[1]);
      if (Number.isSafeInteger(epoch)) {
        return { kind: 'fence', group, id: fenceMatch[2], epoch };
      }
    }

    return undefined;
  }

  if (group !== AUTO || parts[1] !== 'founders') return undefined;

  const proposalOrGoalMatch = /^(proposal|goal)-([A-Za-z0-9_-]{1,128})\.json$/.exec(
    parts[2],
  );
  if (!proposalOrGoalMatch || proposalOrGoalMatch[0] !== parts[2]) {
    return undefined;
  }

  return {
    kind: proposalOrGoalMatch[1] as 'proposal' | 'goal',
    group,
    id: proposalOrGoalMatch[2],
  };
}

export function isReadingStatsArtifactDirectory(relative: string): boolean {
  return relative === '' || isCanonicalReadingStatsGroup(relative) || relative === `${AUTO}/founders`;
}

/** Layout only; does not grant a host identity witness or permission to write. */
export function readingStatsArtifactPaths(workspaceRoot: string) {
  const root = readingStatsArtifactRoot(workspaceRoot);

  return Object.freeze({
    root,
    exchangeRoot: root,
    exchangePath(parts: readonly string[]): string {
      if (
        parts.some(
          (part) =>
            !part || part.includes('/'),
        )
      ) {
        throw new Error('Invalid reading statistics asset path');
      }

      const relative = parts.join('/');
      if (
        !isReadingStatsArtifactDirectory(relative) &&
        !classifyReadingStatsArtifactMember(relative)
      ) {
        throw new Error('Invalid reading statistics exchange path');
      }

      return relative === '' ? root : `${root}/${relative}`;
    },
  });
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** Before JSON.parse can overwrite a duplicate, compare decoded keys within each object. */
function uniqueJson(text: string): unknown {
  const stack: Array<Set<string> | null> = [];

  for (let i = 0; i < text.length; ) {
    const character = text[i];

    if (character === '"') {
      const start = i;
      let cursor = i + 1;
      let closed = false;

      while (cursor < text.length) {
        const current = text[cursor];
        if (current === '\\') {
          cursor += 2;
          continue;
        }
        if (current === '"') {
          cursor += 1;
          closed = true;
          break;
        }
        cursor += 1;
      }

      if (closed) {
        let afterString = cursor;
        while (
          afterString < text.length &&
          (text[afterString] === ' ' ||
            text[afterString] === '\t' ||
            text[afterString] === '\r' ||
            text[afterString] === '\n')
        ) {
          afterString += 1;
        }

        if (text[afterString] === ':') {
          const currentObject = stack[stack.length - 1];
          const key: unknown = JSON.parse(text.slice(start, cursor));
          if (
            currentObject === undefined ||
            currentObject === null ||
            typeof key !== 'string' ||
            currentObject.has(key)
          ) {
            throw new Error('Duplicate reading statistics JSON key');
          }
          currentObject.add(key);
        }
      }

      i = cursor;
      continue;
    }

    if (character === '{' || character === '[') {
      if (stack.length >= 5) {
        throw new Error('Reading statistics JSON nesting is invalid');
      }
      stack.push(character === '{' ? new Set<string>() : null);
      i += 1;
      continue;
    }

    if (character === '}' || character === ']') {
      stack.pop();
      i += 1;
      continue;
    }

    i += 1;
  }

  return JSON.parse(text);
}

/** Portable statistics only, never a device binding or pending writes. */
export function validateReadingStatsArtifactMember(
  relativeMember: string,
  workspaceId: string,
  raw: Uint8Array | string,
): boolean {
  const member = classifyReadingStatsArtifactMember(relativeMember);
  if (!member || !isStableId(workspaceId)) return false;

  if (typeof raw === 'string') {
    if (raw.length > READING_STATS_ARTIFACT_MAX_BYTES) return false;
    if (encoder.encode(raw).length > READING_STATS_ARTIFACT_MAX_BYTES) {
      return false;
    }
  } else if (raw.length > READING_STATS_ARTIFACT_MAX_BYTES) {
    return false;
  }

  try {
    const text =
      typeof raw === 'string'
        ? raw
        : decoder.decode(raw);
    const envelope = record(uniqueJson(text));
    if (
      !envelope ||
      Object.keys(envelope).length !== 3 ||
      envelope.format !== 'ob-ebook-stats-v1' ||
      envelope.workspaceId !== workspaceId
    ) {
      return false;
    }

    const payload = envelope.payload;

    if (member.kind === 'contribution') {
      const contribution = validateSharedReadingStatsContribution(payload);
      return (
        !!contribution &&
        contribution.groupId === member.group &&
        contribution.deviceId === member.id
      );
    }

    if (member.kind === 'fence') {
      const fence = record(payload);
      if (!fence || Object.keys(fence).length !== 4) return false;
      return (
        fence.groupId === member.group &&
        fence.deviceId === member.id &&
        fence.epoch === member.epoch &&
        isStableId(fence.sourceId)
      );
    }

    const control = validateSharedReadingStatsControl(payload);
    if (!control || control.groupId !== member.group) return false;
    if (member.kind === 'control') return true;

    if (control.ownerDeviceId !== member.id) return false;
    if (member.kind === 'proposal') return control.revision === 0;
    return control.revision > 0;
  } catch {
    return false;
  }
}
