/** Host-side IO for externally selected, streamed backup files. This module deliberately
 * does not decide whether a written archive is a valid backup; callers must read it back
 * and validate it before reporting a completed backup or offering it to system share. */

import { sha256Hex } from "./data/source-bytes";
import { desktopModuleLoader } from "./desktop-host-modules";

export interface BackupReadableFile {
  /** Snapshot byte length captured when the output was closed. */
  size: number;
  /** Read exactly the requested range or reject; callers choose the chunk budget. */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface BackupFileTarget {
  kind: "chosen-file" | "system-share";
  fileName: string;
  write(chunk: Uint8Array): Promise<void>;
  /** Close output and return a bounded random-access snapshot; this does not validate ZIP contents. */
  finish(): Promise<BackupReadableFile>;
  /** Recheck the selected destination after archive validation and before reporting success. */
  confirm?(): Promise<void>;
  abort(): Promise<void>;
  /** Releases read handles and, for system-share staging, only this call's temporary OPFS entries. */
  release(): Promise<void>;
  /** Invoke directly from a fresh user click after the caller has validated the completed archive. */
  share?(): Promise<"shared" | "cancelled">;
}

export type BackupFileTargetErrorCode =
  | "unsupported"
  | "cancelled"
  | "existing-file"
  | "invalid-range"
  | "invalid-state"
  | "failed";

export class BackupFileTargetError extends Error {
  constructor(
    readonly code: BackupFileTargetErrorCode,
    message: string,
    readonly cause?: unknown,
    readonly externalFileSelected?: boolean,
  ) {
    super(message);
    this.name = 'BackupFileTargetError';
  }
}

export interface BackupBrowserWritable {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

export interface BackupBrowserEntryHandle {
  isSameEntry(other: object): Promise<boolean>;
}

export interface BackupBrowserFileHandle extends BackupBrowserEntryHandle {
  name?: string;
  getFile(): Promise<File>;
  createWritable(options?: { keepExistingData?: boolean; mode?: 'exclusive' }): Promise<BackupBrowserWritable>;
}

export interface BackupBrowserDirectoryHandle extends BackupBrowserEntryHandle {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<BackupBrowserFileHandle>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<BackupBrowserDirectoryHandle>;
  removeEntry(name: string): Promise<void>;
}

/** Narrow seam for host-capability tests; production callers should omit this option. */
export interface BackupFileTargetTestLoaders {
  loadNativeDriver?: (view: Window) => Promise<BackupNativeFileDriver | null>;
  getOPFSDirectory?: (view: Window) => Promise<BackupBrowserDirectoryHandle>;
  canShareFiles?: (view: Window, files: readonly File[]) => boolean;
  shareFiles?: (view: Window, files: readonly File[]) => Promise<void>;
}

/** Minimal native driver signature used by the lazy Electron loader and isolated host tests. */
export interface BackupNativeFileHandle {
  write(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesWritten: number }>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  stat(): Promise<{ size: number }>;
  close(): Promise<void>;
}

export interface BackupNativeFileDriver {
  showSaveDialog(options: { defaultPath: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<{
    canceled: boolean;
    filePath?: string;
  }>;
  openExclusive(path: string): Promise<BackupNativeFileHandle>;
  openReadOnly(path: string): Promise<BackupNativeFileHandle>;
  /** The desktop driver always checks identity. Minimal in-memory test drivers may omit it. */
  inspect?(entry: string | BackupNativeFileHandle): Promise<{ identity: string; revision: string; size: number }>;
}

export interface ChooseBackupFileTargetOptions {
  view: Window;
  desktopApp: boolean;
  suggestedName: string;
  signal: AbortSignal;
  testLoaders?: BackupFileTargetTestLoaders;
}

export type BackupFileTargetCapability = BackupFileTarget["kind"] | "unsupported";

export interface BackupFileTargetCapabilityReport {
  capability: BackupFileTargetCapability;
  isSecureContext: boolean;
  hasSavePicker: boolean;
  desktopApp: boolean;
  hasNativeDriver: boolean;
  hasOPFS: boolean;
  hasShare: boolean;
  hasCanShare: boolean;
  hasFile: boolean;
  canShareZip: boolean | "threw" | "skipped";
  error?: BackupFileTargetError;
}

const lastCapabilityReports = new WeakMap<Window, Omit<BackupFileTargetCapabilityReport, "error">>();

/** Read the latest privacy-safe capability report recorded for this host window, if any. */
export function getLastBackupFileTargetCapabilityReport(
  view: Window | null | undefined,
): Omit<BackupFileTargetCapabilityReport, "error"> | null {
  if (!view || typeof view !== "object") return null;
  return lastCapabilityReports.get(view) ?? null;
}

interface TargetBackend {
  kind: BackupFileTarget["kind"];
  fileName: string;
  write(chunk: Uint8Array, checkCurrent: () => void): Promise<void>;
  finish(checkCurrent: () => void): Promise<{ readable: BackupReadableFile; share?: () => Promise<void> }>;
  confirm?(): Promise<void>;
  /** Called immediately on cancellation when the underlying writer supports interruption. */
  interrupt?(): Promise<void>;
  /** Close an unfinished output. External targets are never removed. */
  abort(): Promise<void>;
  release(): Promise<void>;
}

function fail(
  cause: unknown,
  fallback = 'Backup file operation failed',
): BackupFileTargetError {
  return cause instanceof BackupFileTargetError
    ? cause
    : new BackupFileTargetError('failed', fallback, cause);
}

function cancelled(externalFileSelected?: boolean): BackupFileTargetError {
  return new BackupFileTargetError(
    'cancelled',
    'Backup file operation was cancelled',
    undefined,
    externalFileSelected,
  );
}

function unsupported(): BackupFileTargetError {
  return new BackupFileTargetError(
    'unsupported',
    'No supported backup file destination is available',
  );
}

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw cancelled();
}

function isNamedError(error: unknown, name: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === name
  );
}

function isNotFound(error: unknown): boolean {
  return isNamedError(error, 'NotFoundError');
}

function isModuleMissing(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  const code = String(error.code);
  return code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND';
}

function checkedSize(size: number): number {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new BackupFileTargetError('failed', 'Backup file has an invalid size');
  }
  return size;
}

function checkRange(size: number, offset: number, length: number): void {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    offset > size ||
    length > size - offset
  ) {
    throw new BackupFileTargetError(
      'invalid-range',
      'Backup file read range is outside the file',
    );
  }
}

export function createBackupReadableFile(
  file: Pick<File, 'size' | 'slice'>,
  signal?: AbortSignal,
): BackupReadableFile {
  const size = checkedSize(file.size);

  return {
    size,
    async read(offset: number, length: number): Promise<Uint8Array> {
      if (signal) checkSignal(signal);
      checkRange(size, offset, length);
      if (length === 0) return new Uint8Array();

      try {
        const result = await file.slice(offset, offset + length).arrayBuffer();
        const bytes = new Uint8Array(result);
        if (signal) checkSignal(signal);
        if (bytes.byteLength !== length) {
          throw new BackupFileTargetError('failed', 'Backup file range was truncated');
        }
        return bytes;
      } catch (cause) {
        if (signal?.aborted) throw cancelled();
        throw fail(cause, 'Backup file range could not be read');
      }
    },
  };
}

function aggregateFailure(errors: unknown[], message: string): void {
  if (errors.length === 0) return;
  if (errors.length === 1) throw fail(errors[0], message);
  throw new BackupFileTargetError('failed', message, new AggregateError(errors, message));
}

function makeTarget(backend: TargetBackend, signal: AbortSignal): BackupFileTarget {
  type TargetState = "open" | "finishing" | "finished" | "failed" | "released";
  let state: TargetState = "open";
  let abortRequested = false;
  let disposed = false;
  let finishSucceeded = false;
  let firstWriteFailure: unknown;
  let hasFirstWriteFailure = false;
  let observedAbortFailure: unknown;
  let hasObservedAbortFailure = false;
  let writeTail: Promise<void> = Promise.resolve();
  let finishPromise: Promise<BackupReadableFile> | undefined;
  let disposePromise: Promise<void> | undefined;
  let shareAction: (() => Promise<void>) | undefined;
  const shares = new Set<Promise<"shared" | "cancelled">>();
  let activeReads = 0;
  let readsIdle: Promise<void> = Promise.resolve();
  let resolveReadsIdle: (() => void) | undefined;
  const invalidState = (message: string) => new BackupFileTargetError("invalid-state", message);

  function checkCurrent(): void {
    checkSignal(signal);
    if (abortRequested || disposed) throw cancelled();
  }

  function beginRead(): void {
    if (activeReads++ === 0) readsIdle = new Promise<void>(resolve => { resolveReadsIdle = resolve; });
  }

  function endRead(): void {
    if (--activeReads === 0) {
      resolveReadsIdle?.();
      resolveReadsIdle = undefined;
    }
  }

  async function confirm(): Promise<void> {
    if (state !== "finished" || disposed || !backend.confirm) {
      throw invalidState("Backup file target is not available for confirmation");
    }
    checkCurrent();
    beginRead();
    try {
      await backend.confirm();
      checkCurrent();
    } catch (error) {
      throw fail(error, "Backup destination could not be confirmed");
    } finally {
      endRead();
    }
  }

  async function readRange(source: BackupReadableFile, size: number, offset: number, length: number): Promise<Uint8Array> {
    if (disposed) throw invalidState("Backup file target has been released");
    checkSignal(signal);
    checkRange(size, offset, length);
    beginRead();
    try {
      const bytes = await source.read(offset, length);
      if (disposed) throw invalidState("Backup file target has been released");
      checkSignal(signal);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length) {
        throw new BackupFileTargetError("failed", "Backup file range was truncated");
      }
      return bytes;
    } catch (error) {
      if (error instanceof BackupFileTargetError && error.code === "cancelled") throw error;
      if (signal.aborted && isNamedError(error, "AbortError")) throw cancelled();
      throw fail(error, "Backup file range could not be read");
    } finally {
      endRead();
    }
  }

  function write(chunk: Uint8Array): Promise<void> {
    if (state !== "open" || abortRequested || disposed) {
      return Promise.reject(abortRequested || signal.aborted ? cancelled() : invalidState("Backup file target is not writable"));
    }
    try { checkSignal(signal); }
    catch (error) { return Promise.reject(fail(error)); }
    const copy = Uint8Array.from(chunk);
    const operation = writeTail.then(async () => {
      if (hasFirstWriteFailure) throw fail(firstWriteFailure, "Backup file write failed");
      checkCurrent();
      await backend.write(copy, checkCurrent);
      if (signal.aborted || abortRequested) throw cancelled();
    });
    writeTail = operation.catch(error => {
      if (!hasFirstWriteFailure) {
        firstWriteFailure = error;
        hasFirstWriteFailure = true;
      }
    });
    return operation.catch(error => {
      if ((signal.aborted || abortRequested) && isNamedError(error, "AbortError")) throw cancelled();
      throw fail(error, "Backup file write failed");
    });
  }

  function finish(): Promise<BackupReadableFile> {
    if (finishPromise) return finishPromise;
    if (state !== "open" || abortRequested || disposed) {
      return Promise.reject(abortRequested || signal.aborted ? cancelled() : invalidState("Backup file target cannot be finished"));
    }
    try { checkSignal(signal); }
    catch (error) { return Promise.reject(fail(error)); }
    state = "finishing";
    finishPromise = (async () => {
      try {
        await writeTail;
        if (hasFirstWriteFailure) throw fail(firstWriteFailure, "Backup file write failed");
        checkCurrent();
        const result = await backend.finish(checkCurrent);
        // The backend may have committed before the UI learns that Stop was requested.
        finishSucceeded = true;
        if (signal.aborted || abortRequested) throw cancelled();
        const size = checkedSize(result.readable.size);
        const source = result.readable;
        const wrapped: BackupReadableFile = { size, read: (offset, length) => readRange(source, size, offset, length) };
        shareAction = result.share;
        state = "finished";
        signal.removeEventListener("abort", onAbort);
        return wrapped;
      } catch (error) {
        state = "failed";
        if (error instanceof BackupFileTargetError && error.code === "cancelled") throw error;
        if ((signal.aborted || abortRequested) && isNamedError(error, "AbortError")) throw cancelled();
        throw fail(error, "Backup file could not be finished");
      }
    })();
    return finishPromise;
  }

  function abort(): Promise<void> {
    abortRequested = true;
    return dispose(true);
  }

  async function releaseAfterFinish(pendingFinish: Promise<BackupReadableFile>): Promise<void> {
    let finishError: unknown;
    try { await pendingFinish; } catch (error) { finishError = error; }
    try { await dispose(!finishSucceeded); }
    catch (error) {
      if (finishError !== undefined) {
        throw new BackupFileTargetError("failed", "Backup finish and cleanup both failed", new AggregateError([finishError, error]));
      }
      throw fail(error, "Backup target cleanup failed");
    }
    if (finishError !== undefined) throw fail(finishError, "Backup finish failed");
  }

  function release(): Promise<void> {
    if (state === "finishing" && finishPromise) return releaseAfterFinish(finishPromise);
    return dispose(state !== "finished");
  }

  function dispose(abortOutput: boolean): Promise<void> {
    if (disposePromise) {
      if (hasObservedAbortFailure) return Promise.reject(fail(observedAbortFailure, "Backup writer abort failed"));
      return disposePromise;
    }
    disposed = true;
    abortRequested ||= abortOutput;
    signal.removeEventListener("abort", onAbort);
    let interrupted: Promise<void> | undefined;
    if (abortOutput && !finishSucceeded && backend.interrupt) {
      try { interrupted = backend.interrupt(); }
      catch (error) { interrupted = Promise.reject(fail(error, "Backup writer abort failed")); }
    }
    disposePromise = (async () => {
      const errors: unknown[] = [];
      if (interrupted) {
        try { await interrupted; } catch (error) { errors.push(error); }
      }
      if (finishPromise) {
        try { await finishPromise; } catch { /* finish owns its result */ }
      }
      await writeTail;
      const settledShares = await Promise.allSettled([...shares]);
      for (const share of settledShares) if (share.status === "rejected") errors.push(share.reason);
      // Keep the native read descriptor and any shared File until their dispatched work settles.
      await readsIdle;
      if ((abortOutput || !finishSucceeded) && !interrupted) {
        try { await backend.abort(); } catch (error) { errors.push(error); }
      }
      try { await backend.release(); } catch (error) { errors.push(error); }
      state = "released";
      aggregateFailure(errors, "Backup file target cleanup failed");
    })();
    return disposePromise;
  }

  async function share(): Promise<"shared" | "cancelled"> {
    if (!shareAction || state !== "finished" || disposed) {
      if (abortRequested || signal.aborted) throw cancelled();
      throw invalidState("System share is available only after the output is finished");
    }
    checkSignal(signal);
    let invocation: Promise<void>;
    // Invoke on the original click stack: no awaited capability check may consume the gesture.
    try { invocation = shareAction(); }
    catch (error) { throw fail(error, "System share could not be opened"); }
    const operation = (async (): Promise<"shared" | "cancelled"> => {
      try {
        await invocation;
        checkSignal(signal);
        return abortRequested || disposed ? "cancelled" : "shared";
      } catch (error) {
        if (signal.aborted) throw cancelled();
        if (abortRequested || disposed || isNamedError(error, "AbortError")) return "cancelled";
        throw fail(error, "System share could not be completed");
      }
    })();
    shares.add(operation);
    try { return await operation; }
    finally { shares.delete(operation); }
  }

  const target: BackupFileTarget = { kind: backend.kind, fileName: backend.fileName, write, finish, abort, release };
  const onAbort = () => {
    if (state === "finished" || state === "released" || disposePromise) return;
    const pendingAbort = target.abort();
    void pendingAbort.then(undefined, error => {
      observedAbortFailure = error;
      hasObservedAbortFailure = true;
    });
  };
  if (backend.confirm) target.confirm = confirm;
  if (backend.kind === "system-share") target.share = share;
  signal.addEventListener("abort", onAbort);
  if (signal.aborted) onAbort();
  return target;
}

function busyFile(): BackupFileTargetError {
  return new BackupFileTargetError('existing-file', 'Backup destination already has a writer');
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

interface NativeFileStats {
  isFile(): boolean;
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  size: bigint;
  birthtimeNs: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

function changedNativeFile(): BackupFileTargetError {
  return new BackupFileTargetError('failed', 'Selected native backup file changed or could not be confirmed');
}

async function loadNativeDriver(view: Window): Promise<BackupNativeFileDriver | null> {
  const loadModule = desktopModuleLoader(view);
  if (!loadModule) return null;

  let selectedDialog: Record<string, unknown> | undefined;

  try {
    const remoteModule = objectRecord(loadModule('@electron/remote'));
    const remoteDialog = objectRecord(remoteModule?.dialog);
    if (typeof remoteDialog?.showSaveDialog === 'function') selectedDialog = remoteDialog;
  } catch (cause) {
    if (!isModuleMissing(cause)) {
      throw fail(cause, 'Electron remote capability could not be loaded');
    }
  }

  if (selectedDialog === undefined) {
    try {
      const electronModule = objectRecord(loadModule('electron'));
      const remote = objectRecord(electronModule?.remote);
      const electronDialog = objectRecord(remote?.dialog);
      if (typeof electronDialog?.showSaveDialog === 'function') selectedDialog = electronDialog;
    } catch (cause) {
      if (!isModuleMissing(cause)) {
        throw fail(cause, 'Electron dialog capability could not be loaded');
      }
    }
  }

  if (selectedDialog === undefined) {
    return null;
  }

  let filesystemModule: Record<string, unknown> | undefined;
  try {
    filesystemModule = objectRecord(loadModule('node:fs')?.promises);
  } catch (cause) {
    if (isModuleMissing(cause)) return null;
    throw fail(cause, 'Native filesystem capability could not be loaded');
  }

  if (typeof filesystemModule?.open !== 'function' || typeof filesystemModule.lstat !== 'function') return null;
  const lstat = filesystemModule.lstat as (path: string, options: { bigint: true }) => Promise<NativeFileStats>;

  const dialog = selectedDialog;
  const showSaveDialog = dialog.showSaveDialog as BackupNativeFileDriver['showSaveDialog'];
  const open = filesystemModule.open as (
    path: string,
    flags: 'ax' | 'r',
  ) => Promise<BackupNativeFileHandle & {
    write(buffer: Uint8Array, offset: number, length: number, position: null): Promise<{ bytesWritten: number }>;
  }>;

  return {
    showSaveDialog(options) {
      return showSaveDialog.call(dialog, options);
    },
    async openExclusive(path) {
      // A competing append can still happen between the last stat and the OS write.
      // Create exclusively and append without an explicit file position.
      const file = await open(path, 'ax');
      return {
        write: (buffer, offset, length) => file.write(buffer, offset, length, null),
        read: (...args) => file.read(...args),
        stat: file.stat.bind(file),
        close: () => file.close(),
      };
    },
    openReadOnly(path) {
      return open(path, 'r');
    },
    async inspect(entry) {
      // lstat refuses a symlink substituted for the selected leaf. Never surface its path.
      try {
        const stats = typeof entry === 'string'
          ? await lstat(entry, { bigint: true })
          : await (entry as unknown as { stat(options: { bigint: true }): Promise<NativeFileStats> }).stat({ bigint: true });
        if (!stats.isFile() || stats.nlink !== BigInt(1) || typeof stats.dev !== 'bigint' || typeof stats.ino !== 'bigint' || stats.ino === BigInt(0)
          || typeof stats.birthtimeNs !== 'bigint' || typeof stats.mtimeNs !== 'bigint' || typeof stats.ctimeNs !== 'bigint') {
          throw changedNativeFile();
        }
        return {
          identity: `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`,
          revision: `${stats.mtimeNs}:${stats.ctimeNs}`,
          size: checkedSize(Number(stats.size)),
        };
      } catch {
        throw changedNativeFile();
      }
    },
  };
}

function nativeReadable(
  handle: BackupNativeFileHandle,
  size: number,
  signal: AbortSignal,
): BackupReadableFile {
  return {
    size,
    async read(offset: number, length: number): Promise<Uint8Array> {
      checkSignal(signal);
      checkRange(size, offset, length);
      const buffer = new Uint8Array(length);
      let filled = 0;

      try {
        while (filled < length) {
          checkSignal(signal);
          const remaining = length - filled;
          const result = await handle.read(
            buffer,
            filled,
            remaining,
            offset + filled,
          );
          if (!Number.isSafeInteger(result.bytesRead) || result.bytesRead <= 0 || result.bytesRead > remaining) {
            throw new BackupFileTargetError('failed', 'Native backup read was truncated');
          }
          filled += result.bytesRead;
        }

        checkSignal(signal);
        return buffer;
      } catch (cause) {
        if (signal.aborted) throw cancelled();
        throw fail(cause, 'Native backup range could not be read');
      }
    },
  };
}

async function selectWithNative(
  driver: BackupNativeFileDriver,
  suggestedName: string,
  signal: AbortSignal,
): Promise<BackupFileTarget | null> {
  checkSignal(signal);

  let dialogResult: { canceled: boolean; filePath?: string };
  try {
    dialogResult = await driver.showSaveDialog({
      defaultPath: suggestedName,
      filters: [{ name: 'ZIP backup', extensions: ['zip'] }],
    });
  } catch (cause) {
    if (signal.aborted) throw cancelled();
    throw fail(cause, 'Native save-file dialog failed');
  }

  checkSignal(signal);
  if (dialogResult.canceled) return null;

  if (typeof dialogResult.filePath !== 'string' || !dialogResult.filePath) {
    throw new BackupFileTargetError('failed', 'Native save-file dialog returned no selected path');
  }
  const selectedPath = dialogResult.filePath;
  const pathSegments = selectedPath
    .split(/[\\/]/)
    .filter((segment) => segment.length > 0);
  const fileName = pathSegments[pathSegments.length - 1];
  if (fileName === undefined) {
    throw new BackupFileTargetError('failed', 'Native save-file dialog returned an invalid path');
  }

  let outputHandle: BackupNativeFileHandle;
  try {
    outputHandle = await driver.openExclusive(selectedPath);
  } catch (cause) {
    if (signal.aborted) throw cancelled();
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'EEXIST') {
      throw new BackupFileTargetError('existing-file', 'Refusing to overwrite an existing native backup path', cause);
    }
    throw fail(cause, 'Selected native path could not be created exclusively');
  }

  type Stamp = Awaited<ReturnType<NonNullable<BackupNativeFileDriver['inspect']>>>;
  let totalWritten = 0;
  let outputClosed = false;
  let readHandle: BackupNativeFileHandle | undefined;
  let verified: Stamp | undefined;
  let lastWrite: Stamp | undefined;

  // The dialog reserves a path before source checks and archive generation. The
  // OS file can be edited, moved or linked while that work is in progress.
  async function checkWriter(checkCurrent: () => void, advanced = false): Promise<void> {
    if (!driver.inspect) return;
    const writer = await driver.inspect(outputHandle);
    checkCurrent();
    if (writer.size !== totalWritten || (lastWrite && (writer.identity !== lastWrite.identity ||
        (!advanced && writer.revision !== lastWrite.revision)))) throw changedNativeFile();
    const current = await driver.inspect(selectedPath);
    checkCurrent();
    if (current.identity !== writer.identity || current.revision !== writer.revision || current.size !== totalWritten) {
      throw changedNativeFile();
    }
    lastWrite = writer;
  }

  try {
    checkSignal(signal);
    if (driver.inspect) await checkWriter(() => checkSignal(signal));
    checkSignal(signal);
  } catch (error) {
    try {
      await outputHandle.close();
    } catch (cause) {
      throw new BackupFileTargetError('failed', 'Native output could not be closed', cause, true);
    }
    if (signal.aborted) throw cancelled(true);
    throw new BackupFileTargetError('failed', 'Native output could not be confirmed', error, true);
  }

  async function checkSelectedPath(): Promise<void> {
    if (!driver.inspect || !verified) throw changedNativeFile();
    const current = await driver.inspect(selectedPath);
    if (current.identity !== verified.identity || current.revision !== verified.revision || current.size !== totalWritten) {
      throw changedNativeFile();
    }
  }

  const backend: TargetBackend = {
    kind: 'chosen-file',
    fileName,
    async write(chunk, checkCurrent) {
      let chunkOffset = 0;
      while (chunkOffset < chunk.byteLength) {
        checkCurrent();
        if (driver.inspect) await checkWriter(checkCurrent);
        checkCurrent();
        const remaining = chunk.byteLength - chunkOffset;
        const result = await outputHandle.write(
          chunk,
          chunkOffset,
          remaining,
          totalWritten,
        );
        if (!Number.isSafeInteger(result.bytesWritten) || result.bytesWritten <= 0 || result.bytesWritten > remaining) {
          throw new BackupFileTargetError('failed', 'Native backup write made no progress');
        }
        chunkOffset += result.bytesWritten;
        totalWritten += result.bytesWritten;
        checkCurrent();
        if (driver.inspect) await checkWriter(checkCurrent, true);
      }
    },

    async finish(checkCurrent) {
      if (driver.inspect) await checkWriter(checkCurrent);
      const written = lastWrite;
      await outputHandle.close();
      outputClosed = true;
      checkCurrent();
      // A descriptor can continue reading the old file after the selected path changes.
      // Bind the path after close, the new read descriptor and the final UI confirmation.
      if (driver.inspect && written) {
        verified = await driver.inspect(selectedPath);
        if (written.identity !== verified.identity || written.revision !== verified.revision || verified.size !== totalWritten) {
          throw changedNativeFile();
        }
        checkCurrent();
      }
      const openedReadHandle = await driver.openReadOnly(selectedPath);
      readHandle = openedReadHandle;
      checkCurrent();
      if (driver.inspect && verified) {
        const reopened = await driver.inspect(openedReadHandle);
        if (reopened.identity !== verified.identity || reopened.revision !== verified.revision || reopened.size !== totalWritten) {
          throw changedNativeFile();
        }
      } else if (checkedSize((await openedReadHandle.stat()).size) !== totalWritten) {
        throw changedNativeFile();
      }
      return { readable: nativeReadable(openedReadHandle, totalWritten, signal) };
    },
    confirm: driver.inspect ? checkSelectedPath : undefined,

    async abort(): Promise<void> {
      if (!outputClosed) {
        await outputHandle.close();
        outputClosed = true;
      }
    },
    async release() {
      const handleToClose = readHandle;
      if (handleToClose !== undefined) {
        readHandle = undefined;
        await handleToClose.close();
      }
    },
  };

  return makeTarget(backend, signal);
}

function directoryApi(
  view: Window,
  testLoaders?: BackupFileTargetTestLoaders,
): (() => Promise<BackupBrowserDirectoryHandle>) | undefined {
  if (testLoaders?.getOPFSDirectory) return () => testLoaders.getOPFSDirectory!(view);
  const navigator = (view as unknown as { navigator?: { storage?: { getDirectory?: () => Promise<BackupBrowserDirectoryHandle> } } }).navigator;
  const getDirectory = navigator?.storage?.getDirectory;
  return typeof getDirectory === 'function' ? () => getDirectory.call(navigator!.storage) : undefined;
}

function randomId(view: Window): string {
  const crypto = (view as unknown as { crypto?: { randomUUID?: () => string; getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto;
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  if (typeof crypto?.getRandomValues === 'function') {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  throw unsupported();
}

function simpleFileName(name: string): boolean {
  if (name.length === 0 || name === "." || name === ".." || /[\\/]/.test(name)) {
    return false;
  }

  for (const character of name) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0x1f || codePoint === 0x7f) {
      return false;
    }
  }

  return true;
}

// A locator can resolve to a replacement before the first post-close File snapshot.
// Match the staged bytes to the writer before accepting that snapshot for cleanup.
// Pack small ZIP writes together so memory and read count scale with MiB, not ZIP entries.
function stagingContent() {
  const blockSize = 1024 * 1024;
  const digests: string[] = [];
  let block: Uint8Array | undefined, filled = 0;
  async function append(chunk: Uint8Array): Promise<void> {
    block ??= new Uint8Array(blockSize);
    for (let start = 0; start < chunk.length;) {
      const size = Math.min(chunk.length - start, blockSize - filled);
      block.set(chunk.subarray(start, start + size), filled);
      start += size;
      filled += size;
      if (filled === blockSize) {
        digests.push(await sha256Hex(block));
        filled = 0;
      }
    }
  }
  async function verify(file: File): Promise<void> {
    if (block && filled) digests.push(await sha256Hex(block.subarray(0, filled)));
    block = undefined;
    const source = createBackupReadableFile(file);
    for (let index = 0; index < digests.length; index++) {
      const offset = index * blockSize;
      const bytes = await source.read(offset, Math.min(blockSize, source.size - offset));
      if (await sha256Hex(bytes) !== digests[index]) {
        throw new BackupFileTargetError("failed", "Temporary backup content changed before readback");
      }
    }
    digests.length = 0;
  }
  return { append, verify };
}

type OPFSFileRevision = Pick<File, 'size' | 'lastModified'>;

function opfsFileRevision(file: File): OPFSFileRevision {
  return { size: checkedSize(file.size), lastModified: file.lastModified };
}

function sameOPFSRevision(left: OPFSFileRevision, right: OPFSFileRevision): boolean {
  return left.size === right.size && left.lastModified === right.lastModified;
}

async function findOwnedOPFSEntry<T extends BackupBrowserEntryHandle>(
  findCurrent: () => Promise<T>,
  owned: T,
): Promise<T> {
  const first = await findCurrent();
  if (!(await owned.isSameEntry(first))) throw new Error("Temporary backup entry ownership changed");
  // A lookup can go stale while its asynchronous identity comparison is pending.
  const current = await findCurrent();
  if (!(await owned.isSameEntry(current))) throw new Error("Temporary backup entry ownership changed");
  return current;
}

async function removeOwnedOPFSEntries(
  root: BackupBrowserDirectoryHandle,
  directoryName: string,
  directory: BackupBrowserDirectoryHandle,
  file?: { name: string; handle: BackupBrowserFileHandle; revision: OPFSFileRevision },
): Promise<void> {
  try {
    const findDirectory = () => findOwnedOPFSEntry(() => root.getDirectoryHandle(directoryName), directory);
    const currentDirectory = await findDirectory();
    if (file) {
      const verifyFile = async () => {
        const currentFile = await findOwnedOPFSEntry(() => currentDirectory.getFileHandle(file.name), file.handle);
        if (!sameOPFSRevision(file.revision, opfsFileRevision(await currentFile.getFile()))) {
          throw new Error("Temporary backup file changed before cleanup");
        }
      };
      try {
        await verifyFile();
        await findDirectory();
        await verifyFile();
        // OPFS has no atomic compare-and-remove. A change after the last check can still race removal.
        await currentDirectory.removeEntry(file.name);
      } catch (cause) {
        if (!isNotFound(cause)) throw cause;
      }
    }
    await findDirectory();
    // The default non-recursive removal leaves unexpected children alone.
    await root.removeEntry(directoryName);
  } catch (cause) {
    if (!isNotFound(cause)) throw fail(cause, "Temporary backup entries could not be safely released");
  }
}

async function createOPFSTarget(
  view: Window,
  suggestedName: string,
  signal: AbortSignal,
  testLoaders?: BackupFileTargetTestLoaders,
): Promise<BackupFileTarget> {
  if (!simpleFileName(suggestedName)) {
    throw new BackupFileTargetError("failed", "Suggested backup file name is invalid");
  }

  const getOPFSDirectory = directoryApi(view, testLoaders);
  const navigator = (view as unknown as { navigator?: {
    share?: (data: { files: File[] }) => Promise<void>;
    canShare?: (data: { files: File[] }) => boolean;
  } }).navigator;
  const shareFiles = testLoaders?.shareFiles
    ? (files: readonly File[]) => testLoaders.shareFiles!(view, files)
    : typeof navigator?.share === "function"
      ? (files: readonly File[]) => navigator.share!.call(navigator, { files: [...files] })
      : undefined;
  const canShareFiles = testLoaders?.canShareFiles
    ? (files: readonly File[]) => testLoaders.canShareFiles!(view, files)
    : typeof navigator?.canShare === "function"
      ? (files: readonly File[]) => navigator.canShare!.call(navigator, { files: [...files] })
      : undefined;

  if (!getOPFSDirectory || !shareFiles || !canShareFiles) {
    throw unsupported();
  }

  const FileConstructor = (view as unknown as { File?: typeof File }).File;
  if (typeof FileConstructor !== "function") {
    throw unsupported();
  }

  let probe: File;
  try {
    probe = new FileConstructor([], suggestedName, { type: "application/zip" });
  } catch {
    throw unsupported();
  }

  try {
    if (!canShareFiles([probe])) {
      throw unsupported();
    }
  } catch (cause) {
    if (cause instanceof BackupFileTargetError) {
      throw cause;
    }
    throw fail(cause, "System file sharing is unavailable");
  }

  checkSignal(signal);

  let root: BackupBrowserDirectoryHandle;
  try {
    root = await getOPFSDirectory();
  } catch (cause) {
    if (signal.aborted) {
      throw cancelled();
    }
    throw fail(cause, "Temporary backup storage is unavailable");
  }
  checkSignal(signal);

  let directoryName: string | undefined;
  let directory: BackupBrowserDirectoryHandle | undefined;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidateName = `.ob-ebook-backup-${randomId(view)}`;

    try {
      await root.getDirectoryHandle(candidateName);
      checkSignal(signal);
      continue;
    } catch (cause) {
      if (signal.aborted) {
        throw cancelled();
      }
      if (!isNotFound(cause)) {
        throw fail(cause, "Temporary backup storage could not be inspected");
      }
    }

    try {
      directory = await root.getDirectoryHandle(candidateName, { create: true });
      directoryName = candidateName;
      break;
    } catch (cause) {
      if (signal.aborted) {
        throw cancelled();
      }
      if (isNotFound(cause)) {
        continue;
      }
      throw fail(cause, "Temporary backup storage could not be created");
    }
  }

  if (directory && directoryName !== undefined && signal.aborted) {
    await removeOwnedOPFSEntries(root, directoryName, directory);
    throw cancelled();
  }

  if (!directory || directoryName === undefined) {
    throw new BackupFileTargetError("failed", "Could not reserve a unique temporary backup entry");
  }

  const ownedDirectory = directory;
  const ownedDirectoryName = directoryName;
  let fileHandle: BackupBrowserFileHandle | undefined;
  let revision: OPFSFileRevision | undefined;
  let releasePermitted = true;
  let writer: BackupBrowserWritable | undefined;
  const releaseStaging = async () => {
    if (!releasePermitted) return;
    await removeOwnedOPFSEntries(root, ownedDirectoryName, ownedDirectory, fileHandle && revision
      ? { name: suggestedName, handle: fileHandle, revision }
      : undefined);
  };
  const currentStagedFile = async (ownedFile: BackupBrowserFileHandle): Promise<File> => {
    const currentDirectory = await findOwnedOPFSEntry(() => root.getDirectoryHandle(ownedDirectoryName), ownedDirectory);
    const liveFile = await findOwnedOPFSEntry(() => currentDirectory.getFileHandle(suggestedName), ownedFile);
    return liveFile.getFile();
  };
  const requireEmpty = (state: OPFSFileRevision) => {
    if (state.size === 0) return;
    releasePermitted = false;
    throw new BackupFileTargetError("existing-file", "Temporary backup entry already contains data");
  };

  try {
    try {
      await ownedDirectory.getFileHandle(suggestedName);
      releasePermitted = false;
      checkSignal(signal);
      throw new BackupFileTargetError("existing-file", "Temporary backup entry already exists");
    } catch (cause) {
      if (signal.aborted) {
        throw cancelled();
      }
      if (!isNotFound(cause)) {
        throw cause;
      }
    }

    const currentDirectory = await findOwnedOPFSEntry(() => root.getDirectoryHandle(ownedDirectoryName), ownedDirectory);
    checkSignal(signal);
    fileHandle = await currentDirectory.getFileHandle(suggestedName, { create: true });
    const initial = opfsFileRevision(await currentStagedFile(fileHandle));
    requireEmpty(initial);
    revision = initial;
    checkSignal(signal);

    try {
      writer = await fileHandle.createWritable({ keepExistingData: false, mode: "exclusive" });
    } catch (cause) {
      if (!isNamedError(cause, "NoModificationAllowedError")) throw cause;
      // A competing writer can still have the same empty file and timestamp.
      releasePermitted = false;
      throw busyFile();
    }
    const opened = opfsFileRevision(await currentStagedFile(fileHandle));
    requireEmpty(opened);
    if (!sameOPFSRevision(initial, opened)) {
      throw new BackupFileTargetError("failed", "Temporary backup file changed while opening its writer");
    }
    checkSignal(signal);
  } catch (cause) {
    const errors = [cause];
    if (writer) {
      try { await writer.abort(); } catch (abortCause) { errors.push(abortCause); }
    }
    try { await releaseStaging(); } catch (cleanupCause) { errors.push(cleanupCause); }
    if (errors.length > 1) {
      throw new BackupFileTargetError("failed", "Temporary backup staging failed and cleanup was incomplete", new AggregateError(errors));
    }
    if (signal.aborted) throw cancelled();
    throw fail(cause, "Temporary backup writer could not be prepared");
  }
  const output = writer;
  const ownedFile = fileHandle;
  const contents = stagingContent();

  let closed = false;
  let bytesWritten = 0;
  let abortWriterPromise: Promise<void> | undefined;
  const abortWriter = (): Promise<void> => {
    if (closed) {
      return Promise.resolve();
    }
    if (!abortWriterPromise) {
      try {
        abortWriterPromise = output.abort();
      } catch (cause) {
        abortWriterPromise = Promise.reject(fail(cause, "Backup writer abort failed"));
      }
    }
    return abortWriterPromise;
  };

  const target = makeTarget(
    {
      kind: "system-share",
      fileName: suggestedName,
      write: async (chunk, checkCurrent) => {
        await contents.append(chunk);
        checkCurrent();
        await output.write(chunk);
        bytesWritten += chunk.byteLength;
      },
      finish: async checkCurrent => {
        const beforeCommit = opfsFileRevision(await currentStagedFile(ownedFile));
        if (!revision || !sameOPFSRevision(revision, beforeCommit)) {
          throw new BackupFileTargetError("failed", "Temporary backup file changed before commit");
        }
        checkCurrent();
        await output.close();
        closed = true;
        releasePermitted = false;
        const fileSnapshot = await currentStagedFile(ownedFile);
        const committed = opfsFileRevision(fileSnapshot);
        if (committed.size !== bytesWritten) {
          throw new BackupFileTargetError("failed", "Temporary backup file length changed after writing");
        }
        // A stop after close still requires this bounded check to establish ownership for release.
        await contents.verify(fileSnapshot);
        revision = committed;
        releasePermitted = true;
        const readable = createBackupReadableFile(fileSnapshot, signal);
        return {
          readable,
          share: async () => {
            const files = [fileSnapshot];
            if (canShareFiles && !canShareFiles(files)) throw unsupported();
            await shareFiles(files);
          },
        };
      },
      interrupt: abortWriter,
      abort: abortWriter,
      async confirm() {
        const current = opfsFileRevision(await currentStagedFile(ownedFile));
        if (!revision || !sameOPFSRevision(revision, current)) {
          throw new BackupFileTargetError("failed", "Temporary backup file changed during verification");
        }
      },
      release: releaseStaging,
    },
    signal,
  );

  if (signal.aborted) {
    await target.abort();
    throw cancelled();
  }
  return target;
}

/** Read-only UI capability probe collecting privacy-safe boolean feature availability.
 * Never opens a chooser, storage directory, or output file. */
export async function probeBackupFileTargetCapability({
  view,
  desktopApp,
  testLoaders,
}: Pick<ChooseBackupFileTargetOptions, "view" | "desktopApp" | "testLoaders">): Promise<BackupFileTargetCapabilityReport> {
  const isSecureContext = Boolean(view.isSecureContext);
  const hasSavePicker = typeof (view as Window & { showSaveFilePicker?: unknown }).showSaveFilePicker === "function";
  const navigator = (view as unknown as { navigator?: {
    share?: (data: { files: File[] }) => Promise<void>;
    canShare?: (data: { files: File[] }) => boolean;
  } }).navigator;
  const share = testLoaders?.shareFiles || navigator?.share;
  const canShare = testLoaders?.canShareFiles
    ? (files: readonly File[]) => testLoaders.canShareFiles!(view, files)
    : typeof navigator?.canShare === "function"
      ? (files: readonly File[]) => navigator.canShare!.call(navigator, { files: [...files] })
      : undefined;
  const FileConstructor = (view as unknown as { File?: typeof File }).File;
  const hasOPFS = Boolean(directoryApi(view, testLoaders));
  const hasShare = typeof share === "function";
  const hasCanShare = typeof canShare === "function";
  const hasFile = typeof FileConstructor === "function";
  let hasNativeDriver = false;
  let canShareZip: BackupFileTargetCapabilityReport["canShareZip"] = "skipped";
  let capability: BackupFileTargetCapability = "unsupported";
  let error: BackupFileTargetError | undefined;

  if (desktopApp) {
    const driver = testLoaders?.loadNativeDriver
      ? await testLoaders.loadNativeDriver(view)
      : await loadNativeDriver(view);
    hasNativeDriver = Boolean(driver);
    if (driver) capability = "chosen-file";
  }
  if (capability === "unsupported" && hasOPFS && hasShare && canShare && typeof FileConstructor === "function") {
    try {
      const allowed = Boolean(canShare([new FileConstructor([], "backup.zip", { type: "application/zip" })]));
      canShareZip = allowed;
      capability = allowed ? "system-share" : "unsupported";
    } catch (cause) {
      canShareZip = "threw";
      error = fail(cause, "System file sharing is unavailable");
    }
  }

  const publicReport = {
    capability,
    isSecureContext,
    hasSavePicker,
    desktopApp,
    hasNativeDriver,
    hasOPFS,
    hasShare,
    hasCanShare,
    hasFile,
    canShareZip,
  };
  if (view && typeof view === "object") lastCapabilityReports.set(view, publicReport);
  return error ? { ...publicReport, error } : publicReport;
}

/** Read-only UI projection: never opens a chooser, storage directory, or output file.
 * Availability is not permission or successful delivery. The actual chooser must
 * still be dispatched directly from its user click, without awaiting this probe. */
export async function getBackupFileTargetCapability({
  view,
  desktopApp,
  testLoaders,
}: Pick<ChooseBackupFileTargetOptions, "view" | "desktopApp" | "testLoaders">): Promise<BackupFileTargetCapability> {
  const report = await probeBackupFileTargetCapability({ view, desktopApp, testLoaders });
  if (report.error) throw report.error;
  return report.capability;
}

/** Select one actual host capability. A null result means the user cancelled a chooser. */
export async function chooseBackupFileTarget({
  view,
  desktopApp,
  suggestedName,
  signal,
  testLoaders,
}: ChooseBackupFileTargetOptions): Promise<BackupFileTarget | null> {
  if (!simpleFileName(suggestedName)) {
    throw new BackupFileTargetError("failed", "Suggested backup file name is invalid");
  }
  checkSignal(signal);

  // A browser save picker can change the selected file before returning its
  // handle. A check after the picker cannot protect the pre-existing bytes.
  // Open a desktop path only through exclusive creation. Otherwise stage for
  // system share, leaving the delivery and any conflict prompt to the OS.
  if (desktopApp) {
    const driver = testLoaders?.loadNativeDriver
      ? await testLoaders.loadNativeDriver(view)
      : await loadNativeDriver(view);
    checkSignal(signal);
    if (driver) {
      return selectWithNative(driver, suggestedName, signal);
    }
  }

  const target = await createOPFSTarget(view, suggestedName, signal, testLoaders);
  return target;
}
