import type { BackupInventoryFile, BackupManifest } from './reader-data-contracts';

interface ManifestPolicy {
  timeOk(value: unknown): boolean;
  idOk(value: unknown): boolean;
  memberKind(path: unknown): BackupInventoryFile['kind'] | undefined;
  allows(profile: BackupManifest['profile'], kind: BackupInventoryFile['kind']): boolean;
  maxStatsBytes: number;
}

export function captureManifest(value: unknown, policy: ManifestPolicy): BackupManifest | undefined;
