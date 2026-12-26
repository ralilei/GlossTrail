import { describe, expect, it, vi } from "vitest";
import {
  BackupFileTargetError,
  chooseBackupFileTarget,
  getBackupFileTargetCapability,
  probeBackupFileTargetCapability,
  type BackupBrowserDirectoryHandle,
  type BackupBrowserFileHandle,
  type BackupBrowserWritable,
  type BackupNativeFileDriver,
  type BackupNativeFileHandle,
} from "../src/backup-file-target";

const bytes = (...values: number[]) => Uint8Array.from(values);
const notFound = () => Object.assign(new Error("not found"), { name: "NotFoundError" });
const namedError = (name: string) => Object.assign(new Error(name), { name });
const entryIdentity = (identity: object) => ({
  _entryIdentity: identity,
  async isSameEntry(other: object) { return (other as { _entryIdentity?: object })._entryIdentity === identity; },
});
const view = (extra: Record<string, unknown> = {}) => Object.assign({
  isSecureContext: true,
  navigator: {},
  File: globalThis.File,
  crypto: { randomUUID: () => "test-random-id" },
}, extra) as unknown as Window;
const signal = () => new AbortController().signal;

function fileFrom(data: Uint8Array, sliceCalls: Array<[number, number]> = [], name = "backup.zip"): File {
  return {
    name,
    size: data.byteLength,
    slice(start = 0, end = data.byteLength) {
      sliceCalls.push([start, end]);
      return { arrayBuffer: async () => Uint8Array.from(data.slice(start, end)).buffer } as Blob;
    },
  } as File;
}

function shareFixture(options: {
  write?: (chunk: Uint8Array) => Promise<void>;
  close?: () => Promise<void>;
  abort?: () => Promise<void>;
  readback?: () => Promise<File>;
} = {}) {
  const output: number[] = [];
  const calls = { writes: 0, closes: 0, aborts: 0 };
  const slices: Array<[number, number]> = [];
  let closed = false;
  let fileName: string | undefined;
  let directoryName: string | undefined;
  const handle: BackupBrowserFileHandle = {
    ...entryIdentity({}),
    async getFile() {
      if (closed && options.readback) return options.readback();
      return Object.assign(fileFrom(closed ? Uint8Array.from(output) : bytes(), slices), { lastModified: closed ? 2 : 1 });
    },
    async createWritable() {
      const writer: BackupBrowserWritable = {
        async write(chunk) { calls.writes++; await options.write?.(chunk); output.push(...chunk); },
        async close() { calls.closes++; await options.close?.(); closed = true; },
        async abort() { calls.aborts++; await options.abort?.(); },
      };
      return writer;
    },
  };
  const directory: BackupBrowserDirectoryHandle = {
    ...entryIdentity({}),
    async getDirectoryHandle() { throw new Error("Unexpected nested directory"); },
    async getFileHandle(name: string, settings?: { create?: boolean }) {
      if (fileName === name) return handle;
      if (!settings?.create) throw notFound();
      fileName = name; return handle;
    },
    async removeEntry() { fileName = undefined; },
  };
  const root: BackupBrowserDirectoryHandle = {
    ...entryIdentity({}),
    async getFileHandle() { throw new Error("Unexpected root file"); },
    async getDirectoryHandle(name: string, settings?: { create?: boolean }) {
      if (directoryName === name) return directory;
      if (!settings?.create) throw notFound();
      directoryName = name; return directory;
    },
    async removeEntry() { directoryName = undefined; },
  };
  const getOPFSDirectory = vi.fn(async () => root);
  return {
    calls,
    slices,
    getOPFSDirectory,
    select(cancelSignal: AbortSignal = signal()) {
      return chooseBackupFileTarget({ view: view(), desktopApp: false, suggestedName: "backup.zip", signal: cancelSignal,
        testLoaders: { getOPFSDirectory, canShareFiles: () => true, shareFiles: async () => {} } });
    },
  };
}

async function codeOf(promise: Promise<unknown>, code: BackupFileTargetError["code"]) {
  await expect(promise).rejects.toMatchObject({ code });
}

describe("read-only backup output capabilities", () => {
  it("prefers native exclusive output in the presence of a browser save picker", async () => {
    const picker = vi.fn();
    const driver = { showSaveDialog: vi.fn(), openExclusive: vi.fn(), openReadOnly: vi.fn() };
    const loadNativeDriver = vi.fn(async () => driver);
    await expect(probeBackupFileTargetCapability({
      view: view({ showSaveFilePicker: picker }), desktopApp: true, testLoaders: { loadNativeDriver },
    })).resolves.toMatchObject({ capability: "chosen-file", hasSavePicker: true, hasNativeDriver: true });
    expect(loadNativeDriver).toHaveBeenCalledOnce();
    expect(driver.showSaveDialog).not.toHaveBeenCalled();
    expect(picker).not.toHaveBeenCalled();
  });

  it("falls back to system share when the desktop native capability is missing", async () => {
    const picker = vi.fn();
    const getDirectory = vi.fn();
    await expect(probeBackupFileTargetCapability({
      view: view({ showSaveFilePicker: picker,
        navigator: { storage: { getDirectory }, share: vi.fn(), canShare: () => true } }),
      desktopApp: true, testLoaders: { loadNativeDriver: async () => null },
    })).resolves.toMatchObject({ capability: "system-share", hasSavePicker: true, hasNativeDriver: false });
    expect(picker).not.toHaveBeenCalled();
    expect(getDirectory).not.toHaveBeenCalled();
  });

  it("checks a native driver without opening a dialog or file", async () => {
    const driver = { showSaveDialog: vi.fn(), openExclusive: vi.fn(), openReadOnly: vi.fn() };
    await expect(getBackupFileTargetCapability({
      view: view(), desktopApp: true, testLoaders: { loadNativeDriver: async () => driver },
    })).resolves.toBe("chosen-file");
    expect(driver.showSaveDialog).not.toHaveBeenCalled();
    expect(driver.openExclusive).not.toHaveBeenCalled();
    expect(driver.openReadOnly).not.toHaveBeenCalled();
  });

  it("requires real file-sharing support but does not open storage or invoke share", async () => {
    const getDirectory = vi.fn(async () => { throw new Error("Capability checks must not open storage"); });
    const share = vi.fn();
    const canShare = vi.fn(() => true);
    await expect(getBackupFileTargetCapability({
      view: view({ navigator: { storage: { getDirectory }, share, canShare } }), desktopApp: false,
    })).resolves.toBe("system-share");
    expect(canShare).toHaveBeenCalledOnce();
    expect(getDirectory).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
  });

  it("does not infer share support from a mobile-like host or an insecure picker", async () => {
    const picker = vi.fn();
    await expect(getBackupFileTargetCapability({
      view: view({ isSecureContext: false, showSaveFilePicker: picker }), desktopApp: false,
    })).resolves.toBe("unsupported");
    expect(picker).not.toHaveBeenCalled();
    const getDirectory = vi.fn();
    const share = vi.fn();
    await expect(getBackupFileTargetCapability({
      view: view({ navigator: { storage: { getDirectory }, share, canShare: () => false } }), desktopApp: false,
    })).resolves.toBe("unsupported");
    expect(getDirectory).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
  });

  it("preserves capability failures instead of claiming a fallback is available", async () => {
    const getDirectory = vi.fn();
    await expect(getBackupFileTargetCapability({
      view: view({ navigator: { storage: { getDirectory } } }), desktopApp: true,
      testLoaders: { loadNativeDriver: async () => { throw new Error("Native capability denied"); } },
    })).rejects.toThrow("Native capability denied");
    expect(getDirectory).not.toHaveBeenCalled();
  });

  it("reports privacy-safe boolean probe fields across Android WebView, system-share, and chosen-file routes", async () => {
    const webviewLike = await probeBackupFileTargetCapability({
      view: view({ isSecureContext: true, navigator: { storage: { getDirectory: vi.fn() } } }),
      desktopApp: false,
    });
    expect(webviewLike).toEqual({
      capability: "unsupported",
      isSecureContext: true,
      hasSavePicker: false,
      desktopApp: false,
      hasNativeDriver: false,
      hasOPFS: true,
      hasShare: false,
      hasCanShare: false,
      hasFile: true,
      canShareZip: "skipped",
    });

    const shareable = await probeBackupFileTargetCapability({
      view: view({ navigator: { storage: { getDirectory: vi.fn() }, share: vi.fn(), canShare: vi.fn(() => true) } }),
      desktopApp: false,
    });
    expect(shareable).toMatchObject({
      capability: "system-share",
      hasOPFS: true,
      hasShare: true,
      hasCanShare: true,
      canShareZip: true,
    });
    expect(Object.keys(shareable)).not.toContain("error");
  });
});

function pauseHostCall() {
  let resume!: () => void;
  const pending = new Promise<void>(resolve => { resume = resolve; });
  return { pending, resume };
}

describe("backup output ownership and cancellation", () => {
  it.each(["signal", "target"])("stops a native short write on %s cancellation and closes once", async via => {
    const started = pauseHostCall(), first = pauseHostCall(), controller = new AbortController();
    const positions: number[] = [];
    const close = vi.fn(async () => {});
    const writer: BackupNativeFileHandle = {
      async write(_chunk, _offset, _length, position) {
        positions.push(position);
        started.resume();
        await first.pending;
        return { bytesWritten: 1 };
      },
      async read() { throw new Error("unexpected read"); },
      async stat() { throw new Error("unexpected stat"); },
      close,
    };
    const driver: BackupNativeFileDriver = {
      async showSaveDialog() { return { canceled: false, filePath: "partial.zip" }; },
      async openExclusive() { return writer; },
      async openReadOnly() { throw new Error("unexpected reopen"); },
    };
    const target = (await chooseBackupFileTarget({ view: view(), desktopApp: true, suggestedName: "partial.zip",
      signal: controller.signal, testLoaders: { loadNativeDriver: async () => driver } }))!;
    const writing = codeOf(target.write(bytes(1, 2, 3, 4)), "cancelled");
    const queued = codeOf(target.write(bytes(5, 6)), "cancelled");
    await started.pending;
    const cancelling = via === "signal" ? controller.abort() : target.abort();
    first.resume();
    await Promise.all([writing, queued, cancelling, target.release()]);
    expect(positions).toEqual([0]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("does not reopen a native target cancelled while its writer closes", async () => {
    const started = pauseHostCall(), pending = pauseHostCall();
    const writer: BackupNativeFileHandle = {
      async write() { return { bytesWritten: 1 }; },
      async read() { throw new Error("unexpected read"); },
      async stat() { return { size: 1 }; },
      close: vi.fn(async () => { started.resume(); await pending.pending; }),
    };
    const driver: BackupNativeFileDriver = {
      async showSaveDialog() { return { canceled: false, filePath: "stopped.zip" }; },
      async openExclusive() { return writer; },
      openReadOnly: vi.fn(async () => writer),
    };
    const target = (await chooseBackupFileTarget({ view: view(), desktopApp: true, suggestedName: "stopped.zip",
      signal: signal(), testLoaders: { loadNativeDriver: async () => driver } }))!;
    await target.write(bytes(8));
    const finishing = codeOf(target.finish(), "cancelled");
    await started.pending;
    const cancelling = target.abort();
    pending.resume();
    await Promise.all([finishing, cancelling]);
    expect(driver.openReadOnly).not.toHaveBeenCalled();
    expect(writer.close).toHaveBeenCalledOnce();
  });

});

describe("backup host file targets", () => {
  it("serializes chunks and provides exact segmented File.slice reads with validated ranges", async () => {
    const controller = new AbortController();
    const f = shareFixture();
    const target = await f.select(controller.signal);
    await Promise.all([target!.write(bytes(1, 2)), target!.write(bytes(3, 4, 5))]);
    const source = await target!.finish();
    expect(source.size).toBe(5);
    expect([...await source.read(0, 2)]).toEqual([1, 2]);
    expect([...await source.read(2, 3)]).toEqual([3, 4, 5]);
    expect(f.slices).toEqual([[0, 5], [0, 2], [2, 5]]);
    await codeOf(source.read(Number.MAX_SAFE_INTEGER, 1), "invalid-range");
    controller.abort();
    await codeOf(source.read(0, 1), "cancelled");
    expect(f.calls.aborts).toBe(0);
    await target!.release();
  });

  it("surfaces write, close, and readback failures and does not report failed finish as success", async () => {
    const write = shareFixture({ write: async () => { throw Error("write failed"); } });
    const writeTarget = await write.select();
    await codeOf(writeTarget!.write(bytes(1)), "failed");
    await codeOf(writeTarget!.finish(), "failed");
    await writeTarget!.abort();
    expect(write.calls.aborts).toBe(1);

    const close = shareFixture({ close: async () => { throw Error("close failed"); }, abort: async () => { throw Error("abort failed"); } });
    const closeTarget = await close.select();
    await codeOf(closeTarget!.finish(), "failed");
    await codeOf(closeTarget!.abort(), "failed");
    expect(close.calls.aborts).toBe(1);

    const readback = shareFixture({ readback: async () => { throw Error("readback failed"); } });
    const readbackTarget = await readback.select();
    await codeOf(readbackTarget!.finish(), "failed");
    await readbackTarget!.abort();
  });

  it.each([0, undefined, null, false, ""])("keeps falsey backend write rejection %s as a failed finish", async reason => {
    const f = shareFixture({ write: async () => { throw reason; } });
    const target = await f.select();
    await codeOf(target!.write(bytes(1)), "failed");
    await codeOf(target!.finish(), "failed");
    await target!.abort();
  });

  it("signal abort requests one staging writer interrupt but waits for the in-flight write", async () => {
    let settleWrite!: () => void, startWrite!: () => void;
    const controller = new AbortController();
    const pendingWrite = new Promise<void>(resolve => { settleWrite = resolve; });
    const writeStarted = new Promise<void>(resolve => { startWrite = resolve; });
    const f = shareFixture({ write: async () => { startWrite(); return pendingWrite; } });
    const target = await f.select(controller.signal);
    const first = target!.write(bytes(1));
    const second = target!.write(bytes(2));
    await writeStarted;
    controller.abort();
    expect(f.calls.aborts).toBe(1);

    let abortSettled = false;
    const aborted = target!.abort().then(() => { abortSettled = true; });
    await Promise.resolve();
    expect(abortSettled).toBe(false);
    expect(f.calls.aborts).toBe(1);
    settleWrite();
    await expect(first).rejects.toMatchObject({ code: "cancelled" });
    await expect(second).rejects.toMatchObject({ code: "cancelled" });
    await aborted;
    expect(abortSettled).toBe(true);
    expect(f.calls.writes).toBe(1);
  });

  it("keeps event-driven abort errors awaitable without unhandled rejection", async () => {
    let settleWrite!: () => void, startWrite!: () => void;
    const controller = new AbortController();
    const pendingWrite = new Promise<void>(resolve => { settleWrite = resolve; });
    const writeStarted = new Promise<void>(resolve => { startWrite = resolve; });
    const f = shareFixture({
      write: async () => { startWrite(); return pendingWrite; },
      abort: async () => { throw Error("underlying abort failed"); },
    });
    const target = await f.select(controller.signal);
    const first = target!.write(bytes(1));
    await writeStarted;
    controller.abort();
    expect(f.calls.aborts).toBe(1);
    settleWrite();
    await expect(first).rejects.toMatchObject({ code: "cancelled" });
    await codeOf(target!.release(), "failed");
    await codeOf(target!.abort(), "failed");
    expect(f.calls.aborts).toBe(1);
  });

  it("uses only an injected native driver on desktop and handles partial writes and reads", async () => {
    const stored: number[] = [];
    const writer: BackupNativeFileHandle = {
      async write(buffer, offset, length, position) {
        const count = Math.min(2, length);
        for (let i = 0; i < count; i++) stored[position + i] = buffer[offset + i]!;
        return { bytesWritten: count };
      },
      async read(buffer, offset, length, position) {
        const count = Math.min(1, length, stored.length - position);
        for (let i = 0; i < count; i++) buffer[offset + i] = stored[position + i]!;
        return { bytesRead: count };
      },
      async stat() { return { size: stored.length }; },
      async close() {},
    };
    const driver: BackupNativeFileDriver = {
      async showSaveDialog() { return { canceled: false, filePath: "/tmp/selected.zip" }; },
      async openExclusive(path) { expect(path).toBe("/tmp/selected.zip"); return writer; },
      async openReadOnly() { return writer; },
    };
    const loadNative = vi.fn(async () => driver);
    const picker = vi.fn();
    const options = {
      view: view({ showSaveFilePicker: picker }), desktopApp: true, suggestedName: "backup.zip",
      signal: signal(), testLoaders: { loadNativeDriver: loadNative },
    };
    const target = await chooseBackupFileTarget(options);
    expect(loadNative).toHaveBeenCalledOnce();
    expect(picker).not.toHaveBeenCalled();
    expect(target).toMatchObject({ kind: "chosen-file", fileName: "selected.zip" });
    await Promise.all([target!.write(bytes(1, 2, 3)), target!.write(bytes(4, 5))]);
    const file = await target!.finish();
    expect([...await file.read(1, 3)]).toEqual([2, 3, 4]);
    await target!.release();
  });

  it("does not retry another destination when exclusive native creation refuses an existing path", async () => {
    const existing = Object.assign(new Error("already exists"), { code: "EEXIST" });
    const driver: BackupNativeFileDriver = {
      async showSaveDialog() { return { canceled: false, filePath: "/tmp/old-backup.zip" }; },
      async openExclusive() { throw existing; },
      async openReadOnly() { throw Error("not opened"); },
    };
    const getOPFSDirectory = vi.fn(async () => { throw Error("must not open another destination"); });
    await codeOf(chooseBackupFileTarget({
      view: view({ navigator: {} }), desktopApp: true, suggestedName: "backup.zip", signal: signal(),
      testLoaders: { loadNativeDriver: async () => driver, getOPFSDirectory },
    }), "existing-file");
    expect(getOPFSDirectory).not.toHaveBeenCalled();
  });

  it("never invokes a browser picker or probes native capabilities on mobile", async () => {
    const loadNative = vi.fn(async () => null), requireFunction = vi.fn();
    await codeOf(chooseBackupFileTarget({
      view: view({ navigator: {}, require: requireFunction }), desktopApp: false, suggestedName: "backup.zip", signal: signal(),
      testLoaders: { loadNativeDriver: loadNative },
    }), "unsupported");
    expect(loadNative).not.toHaveBeenCalled();
    expect(requireFunction).not.toHaveBeenCalled();

    const picker = vi.fn();
    await codeOf(chooseBackupFileTarget({
      view: view({ isSecureContext: true, showSaveFilePicker: picker, navigator: {} }), desktopApp: false,
      suggestedName: "backup.zip", signal: signal(),
    }), "unsupported");
    expect(picker).not.toHaveBeenCalled();
  });

  it("rejects unsupported file sharing before creating temporary storage", async () => {
    const getOPFSDirectory = vi.fn(async () => { throw Error("must not allocate an unsupported temporary file"); });
    await codeOf(chooseBackupFileTarget({
      view: view({ navigator: {} }), desktopApp: false, suggestedName: "backup.zip", signal: signal(),
      testLoaders: { getOPFSDirectory, canShareFiles: () => false, shareFiles: async () => {} },
    }), "unsupported");
    expect(getOPFSDirectory).not.toHaveBeenCalled();
  });

  it("does not fall through after a native chooser cancellation", async () => {
    const getOPFS = vi.fn(async () => { throw Error("must not open temporary storage"); });
    const driver: BackupNativeFileDriver = {
      async showSaveDialog() { return { canceled: true }; },
      async openExclusive() { throw Error("not selected"); },
      async openReadOnly() { throw Error("not selected"); },
    };
    const result = await chooseBackupFileTarget({
      view: view({ navigator: {} }), desktopApp: true, suggestedName: "backup.zip", signal: signal(),
      testLoaders: { loadNativeDriver: async () => driver, getOPFSDirectory: getOPFS },
    });
    expect(result).toBeNull();
    expect(getOPFS).not.toHaveBeenCalled();
  });

  it("shares the actual OPFS File only when share is called and releases only its owned entry", async () => {
    const files = new Map<string, Uint8Array>();
    const directories = new Map<string, Map<string, Uint8Array>>();
    directories.set(".ob-ebook-backup-preexisting", new Map([["keep.zip", bytes(8)]]));
    const ids = ["preexisting", "owned"];
    const root: BackupBrowserDirectoryHandle = {
      ...entryIdentity(directories),
      async getDirectoryHandle(name, options) {
        const existing = directories.get(name);
        if (existing) return directoryFor(name, existing);
        if (!options?.create) throw notFound();
        const entries = new Map<string, Uint8Array>(); directories.set(name, entries);
        return directoryFor(name, entries);
      },
      async getFileHandle() { throw Error("root only holds directories"); },
      async removeEntry(name) {
        const entries = directories.get(name);
        if (!entries) throw notFound();
        if (entries.size) throw Error("directory not empty");
        directories.delete(name);
      },
    };
    function directoryFor(name: string, entries: Map<string, Uint8Array>): BackupBrowserDirectoryHandle {
      return {
        ...entryIdentity(entries),
        async getDirectoryHandle() { throw Error("nested directory not used"); },
        async getFileHandle(fileName, options) {
          if (entries.has(fileName)) return makeFileHandle(entries, fileName);
          if (!options?.create) throw notFound();
          entries.set(fileName, new Uint8Array());
          return makeFileHandle(entries, fileName);
        },
        async removeEntry(fileName) { if (!entries.delete(fileName)) throw notFound(); },
      };
    }
    function makeFileHandle(entries: Map<string, Uint8Array>, fileName: string): BackupBrowserFileHandle {
      return {
        ...entryIdentity(entries),
        name: fileName,
        async getFile() { return fileFrom(entries.get(fileName) ?? new Uint8Array(), [], fileName); },
        async createWritable() {
          let output = new Uint8Array();
          return {
            async write(chunk) { output = Uint8Array.from([...output, ...chunk]); },
            async close() { entries.set(fileName, output); }, async abort() {},
          };
        },
      };
    }
    const shared: File[][] = [];
    let finishShare!: () => void;
    const shareGate = new Promise<void>(resolve => { finishShare = resolve; });
    let clickActive = false, gestureSeen = false;
    const shareFiles = vi.fn(async (_host: Window, selected: readonly File[]) => {
      gestureSeen = clickActive;
      shared.push([...selected]); await shareGate; throw namedError("AbortError");
    });
    const options = {
      view: view({ crypto: { randomUUID: () => ids.shift()! }, navigator: {} }), desktopApp: false,
      suggestedName: "backup-20261102.zip", signal: signal(),
      testLoaders: {
        getOPFSDirectory: async () => root,
        canShareFiles: () => true,
        shareFiles,
      },
    };
    const target = await chooseBackupFileTarget(options);
    expect(target).toMatchObject({ kind: "system-share", fileName: "backup-20261102.zip" });
    await target!.write(bytes(1, 2, 3));
    const readable = await target!.finish();
    expect([...await readable.read(0, 3)]).toEqual([1, 2, 3]);
    expect(shared).toEqual([]);

    const click = () => { clickActive = true; try { return target!.share!(); } finally { clickActive = false; } };
    const sharePromise = click();
    expect(shareFiles).toHaveBeenCalledOnce();
    expect(gestureSeen).toBe(true);
    expect(shared[0]?.[0]?.name).toBe("backup-20261102.zip");
    expect(clickActive).toBe(false);
    const release = target!.release();
    expect(directories.has(".ob-ebook-backup-owned")).toBe(true);
    finishShare();
    await expect(sharePromise).resolves.toBe("cancelled");
    await release;
    expect(directories.has(".ob-ebook-backup-owned")).toBe(false);
    expect([...directories.get(".ob-ebook-backup-preexisting")!.get("keep.zip")!]).toEqual([8]);
    expect(files.size).toBe(0);
  });

  it("cleans only its OPFS temporary entry after writer failure", async () => {
    const directories = new Map<string, Map<string, Uint8Array>>([
      [".ob-ebook-backup-existing", new Map([["keep.zip", bytes(7)]])],
    ]);
    const directoryFor = (entries: Map<string, Uint8Array>): BackupBrowserDirectoryHandle => ({
      ...entryIdentity(entries),
      async getDirectoryHandle() { throw Error("nested directory not used"); },
      async getFileHandle(name, options) {
        if (entries.has(name)) return {
          ...entryIdentity(entries),
          async getFile() { return fileFrom(entries.get(name)!, [], name); },
          async createWritable() { throw Error("existing file must not be rewritten"); },
        };
        if (!options?.create) throw notFound();
        entries.set(name, new Uint8Array());
        return {
          ...entryIdentity(entries),
          async getFile() { return fileFrom(entries.get(name)!, [], name); },
          async createWritable() { return { async write() {}, async close() { throw Error("close failed"); }, async abort() {} }; },
        };
      },
      async removeEntry(name) { if (!entries.delete(name)) throw notFound(); },
    });
    const root: BackupBrowserDirectoryHandle = {
      ...entryIdentity(directories),
      async getDirectoryHandle(name, options) {
        const existing = directories.get(name);
        if (existing) return directoryFor(existing);
        if (!options?.create) throw notFound();
        const entries = new Map<string, Uint8Array>(); directories.set(name, entries);
        return directoryFor(entries);
      },
      async getFileHandle() { throw Error("root only holds directories"); },
      async removeEntry(name) {
        const entries = directories.get(name);
        if (!entries || entries.size) throw Error("directory is missing or not empty");
        directories.delete(name);
      },
    };
    const ids = ["existing", "owned"];
    const target = await chooseBackupFileTarget({
      view: view({ crypto: { randomUUID: () => ids.shift()! }, navigator: {} }), desktopApp: false,
      suggestedName: "backup.zip", signal: signal(),
      testLoaders: { getOPFSDirectory: async () => root, shareFiles: async () => {}, canShareFiles: () => true },
    });
    await codeOf(target!.finish(), "failed");
    await target!.abort();
    expect(directories.has(".ob-ebook-backup-owned")).toBe(false);
    expect([...directories.get(".ob-ebook-backup-existing")!.get("keep.zip")!]).toEqual([7]);
  });

  it("waits for a dispatched native range read before releasing its handle", async () => {
    let settleRead!: () => void;
    const gate = new Promise<void>(resolve => { settleRead = resolve; });
    const read = vi.fn(async (buffer: Uint8Array) => { await gate; buffer[0] = 7; return { bytesRead: 1 }; });
    const closeReader = vi.fn(async () => {}), closeWriter = vi.fn(async () => {});
    const reader: BackupNativeFileHandle = { read, close: closeReader,
      async stat() { return { size: 1 }; }, async write() { throw new Error("read handle is not writable"); } };
    const writer: BackupNativeFileHandle = { close: closeWriter,
      async write() { return { bytesWritten: 1 }; }, async read() { throw new Error("write handle is not readable"); },
      async stat() { throw new Error("output length is checked on the read handle"); } };
    const driver: BackupNativeFileDriver = {
      async showSaveDialog() { return { canceled: false, filePath: "/fixture/backup.zip" }; },
      async openExclusive() { return writer; }, async openReadOnly() { return reader; },
    };
    const target = (await chooseBackupFileTarget({ view: view(), desktopApp: true, suggestedName: "backup.zip", signal: signal(),
      testLoaders: { loadNativeDriver: async () => driver } }))!;
    await target.write(bytes(7));
    const readable = await target.finish();
    const firstRead = codeOf(readable.read(0, 1), "invalid-state");
    expect(read).toHaveBeenCalledOnce();
    const release = target.release();
    try {
      await codeOf(readable.read(0, 1), "invalid-state");
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(closeReader).not.toHaveBeenCalled();
    } finally {
      settleRead();
      await firstRead;
      await release;
    }
    expect(read).toHaveBeenCalledOnce();
    expect(closeReader).toHaveBeenCalledOnce();
    expect(closeWriter).toHaveBeenCalledOnce();
  });
});

describe("OPFS backup staging ownership", () => {
  function fixture() {
    const name = "backup.zip";
    type StagedFile = { contents: Uint8Array; version: number; locator?: object };
    type StagedDirectory = { file?: StagedFile };
    let current: StagedDirectory | undefined;
    const createWriter = vi.fn<(file: StagedFile, options?: { keepExistingData?: boolean }) => Promise<BackupBrowserWritable>>();
    const beforeDirectoryCompare = vi.fn<() => void>();
    const beforeFileCompare = vi.fn<() => void>();
    const beforeFileCreate = vi.fn<() => StagedFile | undefined>();
    const beforeFileInspect = vi.fn<() => Promise<void>>();
    const slices: Array<[number, number]> = [];
    const beforeWriterOpen = vi.fn<() => void>();
    const close = vi.fn();
    const abort = vi.fn();
    const removeFile = vi.fn((directory: StagedDirectory) => {
      if (!directory.file) throw notFound();
      delete directory.file;
    });
    const removeDirectory = vi.fn(() => {
      if (!current) throw notFound();
      if (current.file) throw Error("directory not empty");
      current = undefined;
    });
    const shareFiles = vi.fn(async () => {});
    createWriter.mockImplementation(async file => {
      beforeWriterOpen();
      let staged = new Uint8Array();
      return {
        async write(chunk) { staged = Uint8Array.from([...staged, ...chunk]); },
        async close() { file.contents = staged; file.version++; close(); },
        async abort() { abort(); },
      };
    });
    const controller = new AbortController();
    function fileHandle(file: StagedFile): BackupBrowserFileHandle {
      const identity = entryIdentity(file.locator ?? file);
      return {
        ...identity,
        async isSameEntry(other) { beforeFileCompare(); return identity.isSameEntry(other); },
        async getFile() {
          await beforeFileInspect();
          const live = file.locator && current?.file?.locator === file.locator ? current.file : file;
          return Object.assign(fileFrom(live.contents, slices, name), { lastModified: live.version });
        },
        async createWritable(options) { return createWriter(file, options); },
      };
    }
    function directoryHandle(directory: StagedDirectory): BackupBrowserDirectoryHandle {
      const identity = entryIdentity(directory);
      return {
        ...identity,
        async isSameEntry(other) { beforeDirectoryCompare(); return identity.isSameEntry(other); },
        async getFileHandle(_fileName, options) {
          if (!directory.file && !options?.create) throw notFound();
          directory.file ??= beforeFileCreate() ?? { contents: bytes(), version: 1 };
          return fileHandle(directory.file);
        },
        async getDirectoryHandle() { throw Error("nested directory not used"); },
        async removeEntry() { removeFile(directory); },
      };
    }
    const root: BackupBrowserDirectoryHandle = {
      ...entryIdentity({}),
      async getDirectoryHandle(_directoryName, options) {
        if (!current && !options?.create) throw notFound();
        current ??= {};
        return directoryHandle(current);
      },
      async getFileHandle() { throw Error("root only holds directories"); },
      async removeEntry() { removeDirectory(); },
    };
    const choose = () => chooseBackupFileTarget({
      view: view(), desktopApp: false, suggestedName: name, signal: controller.signal,
      testLoaders: { getOPFSDirectory: async () => root, canShareFiles: () => true, shareFiles },
    });
    return {
      choose, controller, createWriter, close, abort, shareFiles, removeFile, removeDirectory, slices,
      beforeDirectoryCompare, beforeFileCompare, beforeFileCreate, beforeFileInspect, beforeWriterOpen,
      current: () => current,
      replaceDirectory: (directory: StagedDirectory) => { current = directory; },
    };
  }

  it("preserves a replacement file installed during the ownership check", async () => {
    const f = fixture();
    const target = (await f.choose())!;
    await target.write(bytes(1, 2, 3));
    await target.finish();
    const replacement = { contents: bytes(9), version: 3 };
    f.beforeFileCompare.mockImplementationOnce(() => { f.current()!.file = replacement; });
    await codeOf(target.release(), "failed");
    expect(f.current()?.file).toBe(replacement);
    expect(f.removeFile).not.toHaveBeenCalled();
    expect(f.removeDirectory).not.toHaveBeenCalled();
  });

  it("checks the live directory before touching its child and preserves an empty replacement directory", async () => {
    const f = fixture();
    const target = (await f.choose())!;
    const detached = f.current();
    const replacement = {};
    f.beforeDirectoryCompare.mockImplementationOnce(() => f.replaceDirectory(replacement));
    await codeOf(target.abort(), "failed");
    expect(f.current()).toBe(replacement);
    expect(detached?.file).toBeDefined();
    expect(f.abort).toHaveBeenCalledOnce();
    expect(f.removeFile).not.toHaveBeenCalled();
    expect(f.removeDirectory).not.toHaveBeenCalled();
  });

  it("leaves a nonempty entry that appeared between the existence check and create", async () => {
    const f = fixture();
    const foreign = { contents: bytes(9), version: 2 };
    f.beforeFileCreate.mockReturnValueOnce(foreign);
    await codeOf(f.choose(), "existing-file");
    expect(f.current()?.file).toBe(foreign);
    expect(f.createWriter).not.toHaveBeenCalled();
    expect(f.removeFile).not.toHaveBeenCalled();
    expect(f.removeDirectory).not.toHaveBeenCalled();
  });

  it("aborts the writer and preserves populated data found after opening it", async () => {
    const f = fixture();
    f.beforeWriterOpen.mockImplementationOnce(() => {
      f.current()!.file!.contents = bytes(9);
      f.current()!.file!.version++;
    });
    await codeOf(f.choose(), "existing-file");
    expect(f.abort).toHaveBeenCalledOnce();
    expect(f.current()?.file?.contents).toEqual(bytes(9));
    expect(f.close).not.toHaveBeenCalled();
    expect(f.removeFile).not.toHaveBeenCalled();
    expect(f.removeDirectory).not.toHaveBeenCalled();
  });

  it("clears its own empty entry when cancelled while inspecting it before opening a writer", async () => {
    const f = fixture();
    f.beforeFileInspect.mockImplementationOnce(async () => { f.controller.abort(); });
    await codeOf(f.choose(), "cancelled");
    expect(f.current()).toBeUndefined();
    expect(f.createWriter).not.toHaveBeenCalled();
    expect(f.removeFile).toHaveBeenCalledOnce();
    expect(f.removeDirectory).toHaveBeenCalledOnce();
  });

  it("refuses to commit the writer after a same-name file replacement", async () => {
    const f = fixture();
    const target = (await f.choose())!;
    await target.write(bytes(1, 2, 3));
    const replacement = { contents: bytes(9), version: 3 };
    f.current()!.file = replacement;
    await codeOf(target.finish(), "failed");
    await codeOf(target.abort(), "failed");
    expect(f.current()?.file).toBe(replacement);
    expect(f.close).not.toHaveBeenCalled();
    expect(f.shareFiles).not.toHaveBeenCalled();
    expect(f.abort).toHaveBeenCalledOnce();
    expect(f.removeFile).not.toHaveBeenCalled();
  });

  it("keeps changed data at the same locator even if identity comparison still succeeds", async () => {
    const f = fixture();
    const location = {};
    f.beforeFileCreate.mockReturnValueOnce({ contents: bytes(), version: 1, locator: location });
    const target = (await f.choose())!;
    await target.write(bytes(1, 2, 3));
    await target.finish();
    const replacement = { contents: bytes(9, 8, 7), version: 3, locator: location };
    f.current()!.file = replacement;
    await codeOf(target.release(), "failed");
    expect(f.current()?.file).toBe(replacement);
    expect(f.removeFile).not.toHaveBeenCalled();
    expect(f.removeDirectory).not.toHaveBeenCalled();
  });

  it("preserves changed data at the same locator during the cleanup directory recheck", async () => {
    const f = fixture();
    const location = {};
    f.beforeFileCreate.mockReturnValueOnce({ contents: bytes(), version: 1, locator: location });
    const target = (await f.choose())!;
    await target.write(bytes(1, 2, 3));
    await target.finish();
    const replacement = { contents: bytes(9, 8, 7), version: 3, locator: location };
    f.beforeFileInspect.mockImplementationOnce(async () => {
      f.beforeDirectoryCompare.mockImplementationOnce(() => { f.current()!.file = replacement; });
    });
    await codeOf(target.release(), "failed");
    expect(f.current()?.file).toBe(replacement);
    expect(f.removeFile).not.toHaveBeenCalled();
    expect(f.removeDirectory).not.toHaveBeenCalled();
  });

  it("does not remove an empty entry when another writer has the exclusive lock", async () => {
    const f = fixture();
    f.createWriter.mockRejectedValueOnce(namedError("NoModificationAllowedError"));
    await codeOf(f.choose(), "existing-file");
    expect(f.removeFile).not.toHaveBeenCalled();
    expect(f.removeDirectory).not.toHaveBeenCalled();
    expect(f.current()?.file?.contents).toEqual(bytes());
  });

  it("does not adopt or delete an equal-length replacement between close and first readback", async () => {
    const f = fixture(), locator = {};
    f.beforeFileCreate.mockReturnValueOnce({ contents: bytes(), version: 0, locator });
    const target = (await f.choose())!;
    const block = new Uint8Array(1024 * 1024).fill(17);
    await target.write(block.subarray(0, 9));
    await target.write(block.subarray(9));
    await target.write(bytes(4, 5));
    const changed = new Uint8Array(block.length + 2);
    changed.set(block);
    changed.set([4, 9], block.length);
    const replacement = { contents: changed, version: 1, locator };
    f.close.mockImplementationOnce(() => { f.current()!.file = replacement; });
    try {
      await codeOf(target.finish(), "failed");
    } finally {
      await target.release();
    }
    expect(f.current()?.file).toBe(replacement);
    expect(f.removeFile).not.toHaveBeenCalled();
    expect(f.removeDirectory).not.toHaveBeenCalled();
    expect(f.shareFiles).not.toHaveBeenCalled();
  });

  it("confirms cross-chunk writes and keeps OPFS checks bounded to one MiB", async () => {
    const f = fixture(), target = (await f.choose())!;
    const block = new Uint8Array(1024 * 1024).fill(9);
    await target.write(bytes(8, 7));
    await target.write(block);
    await target.write(block.subarray(0, block.length - 2));
    try {
      const snapshot = await target.finish();
      expect(snapshot.size).toBe(2 * block.length);
      expect(await snapshot.read(0, 3)).toEqual(bytes(8, 7, 9));
      await target.confirm!();
      expect(f.slices.slice(0, 2)).toEqual([[0, block.length], [block.length, 2 * block.length]]);
      expect(f.slices.every(([start, end]) => end - start <= block.length)).toBe(true);
    } finally { await target.release(); }
    expect(f.current()).toBeUndefined();
  });

  it("refuses to confirm a changed file after readback and preserves it on release", async () => {
    const f = fixture(), target = (await f.choose())!;
    await target.write(bytes(1, 2));
    const snapshot = await target.finish();
    expect(await snapshot.read(0, 2)).toEqual(bytes(1, 2));
    await target.confirm!();
    const entry = f.current()!.file!;
    entry.contents = bytes(2, 1);
    entry.version++;
    await codeOf(target.confirm!(), "failed");
    await codeOf(target.release(), "failed");
    expect(f.removeFile).not.toHaveBeenCalled();
    expect(f.shareFiles).not.toHaveBeenCalled();
  });

  it.each(["signal", "target"])("interrupts without committing on %s cancellation during precommit inspection", async via => {
    const f = fixture();
    const target = (await f.choose())!;
    expect(f.createWriter).toHaveBeenCalledWith(expect.anything(), { keepExistingData: false, mode: "exclusive" });
    await target.write(bytes(1, 2, 3));
    f.beforeFileInspect.mockImplementationOnce(async () => {
      if (via === "signal") f.controller.abort();
      else void target.abort();
    });
    await codeOf(target.finish(), "cancelled");
    await target.abort();
    expect(f.current()).toBeUndefined();
    expect(f.abort).toHaveBeenCalledOnce();
    expect(f.close).not.toHaveBeenCalled();
    expect(f.removeFile).toHaveBeenCalledOnce();
    expect(f.removeDirectory).toHaveBeenCalledOnce();
    expect(f.shareFiles).not.toHaveBeenCalled();
  });
});
