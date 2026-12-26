// backup-progress.ts
export type BackupProgress = {
  phase:
    | 'waiting'
    | 'checking'
    | 'copying'
    | 'checking-source'
    | 'verifying'
    | 'locators'
    | 'settling';
  completed?: number;
  total?: number;
  bytes?: number;
  totalBytes?: number;
};

export type BackupProgressObserver = (progress: BackupProgress) => void;

export function emitBackupProgress(
  observer: BackupProgressObserver | undefined,
  progress: BackupProgress,
): void {
  if (observer === undefined) return;

  try {
    observer(Object.freeze({ ...progress }));
  } catch {
    // Progress observation is best-effort and cannot affect its producer.
  }
}
