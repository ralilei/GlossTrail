// @ts-ignore Isolated Node fixture; production intentionally has no Node ambient types.
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
// @ts-ignore Isolated Node fixture.
import { tmpdir } from "node:os";
// @ts-ignore Isolated Node fixture.
import { join } from "node:path";
// @ts-ignore Isolated Node fixture.
import * as fsPromises from "node:fs/promises";
// @ts-ignore Isolated Node fixture.
import * as nodePath from "node:path";
import type { Vault } from "obsidian";
import type { SettledWorkingCopyRemoval } from "../../src/data/adapter-contracts";
import { V3_ROOT } from "../../src/data/v3-paths";
import { ObsidianVaultAdapter } from "../../src/data/obsidian-vault-adapter";
const readBinaryFile = readFileSync as unknown as (path: string) => Uint8Array;
const writeBinaryFile = writeFileSync as unknown as (path: string, data: Uint8Array, options?: { flag: "wx" }) => void;

/** Fresh private OS directory. Public Vault deletes and local trash stay inside this fixture. */
export interface RetirementDiskVaultOptions {
  /** Reproduce the observed Obsidian rm(path,{recursive:false}) implementation, not ideal rmdir. */
  observedRm?: boolean;
  desktopApp?: boolean;
  /** Only desktop restore tests receive the optional FileSystemAdapter surface. */
  desktopRestore?: boolean;
  /** Use the read methods of the disk model as a CapacitorAdapter for source recovery. */
  mobileRestore?: boolean;
  /** Compatibility for existing disk-restore callers; never provides trashSystem. */
  sourceCopy?: "exclusive" | "overwrite";
  /** Keep task-owned physical data below the job's disposable temporary directory. */
  tempDirectory?: string;
  /** In large libraries, populate child folders only when the SDK consumer lists them. */
  listOnDemand?: boolean;
  staleDirectoryIndex?: boolean;
}
export function retirementDiskVault(options: RetirementDiskVaultOptions = {}) {
  const tempDirectory = options.tempDirectory ?? tmpdir();
  mkdirSync(tempDirectory, { recursive: true });
  const base = mkdtempSync(join(tempDirectory, "ob-ebook-retirement-"));
  const desktopRestore = options.desktopRestore ?? options.sourceCopy !== undefined;
  const ids = new Map<string, any>();
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  const emit = (event: string, node: { path: string } = { path: "" }) => {
    for (const listener of [...listeners.get(event) ?? []]) listener(node);
  };
  const calls: { method: string; path: string; recursive?: boolean; force?: boolean; system?: boolean }[] = [];
  const localTrashEntries: { path: string; destination: string }[] = [];
  const physical = (path: string) => join(base, path);
  const trashLocal = async (path: string) => {
    calls.push({ method: "trash-local", path });
    if (!existsSync(physical(path))) throw new Error("local trash source is missing");
    const destination = `.trash/${path}`;
    if (existsSync(physical(destination))) throw new Error("occupied local-trash destination");
    mkdirSync(nodePath.dirname(physical(destination)), { recursive: true });
    renameSync(physical(path), physical(destination));
    const file = ids.get(path);
    if (file?.parent) file.parent.children = file.parent.children.filter((child: unknown) => child !== file);
    for (const indexed of ids.keys()) if (indexed === path || indexed.startsWith(`${path}/`)) ids.delete(indexed);
    localTrashEntries.push({ path, destination }); emit("delete", file ?? { path });
  };
  const lookup = (path: string): any => {
    // Always re-stat the requested path. A recursive walk also re-reads the
    // descendants. Merely asking for a folder need not walk unrelated books.
    const absolute = physical(path);
    const st = statSync(absolute, { throwIfNoEntry: false });
    if (!st) return options.staleDirectoryIndex && ids.get(path)?.children ? ids.get(path) : null;
    let node = ids.get(path);
    if (!node) { node = { path }; ids.set(path, node); }
    node.name = path ? nodePath.basename(path) : "";
    const root = ids.get("");
    if (path === "") node.root = node;
    else if (root) node.root = root;
    if (st.isDirectory()) {
      const list = () => readdirSync(physical(node.path)).map((name: string) => {
        const child = lookup(node.path ? `${node.path}/${name}` : name);
        child.parent = node; child.root = node.path ? ids.get("") : node;
        return child;
      });
      if (options.listOnDemand && !options.staleDirectoryIndex) {
        // A new lookup invalidates the previous child list. Keep the same SDK
        // folder object and permit parent index updates after a move or delete.
        let entries: any[] | undefined;
        Object.defineProperty(node, "children", {
          configurable: true, enumerable: true,
          get: () => entries ??= list(),
          set: (children: any[]) => { entries = children; },
        });
      } else node.children = list();
    } else {
      node.extension = path.slice(path.lastIndexOf(".") + 1);
      node.stat = { size: st.size, ctime: st.ctimeMs, mtime: st.mtimeMs };
    }
    return node;
  };
  let fileIndex = 0;
  const state = {
    delayCreate: undefined as undefined | ((node: { path: string }) => boolean),
    beforeExists: undefined as undefined | ((path: string) => void),
    beforeCopy: undefined as undefined | ((path: string) => void),
    beforeSourceRead: undefined as undefined | ((path: string) => void | Promise<void>),
    beforeRetirement: undefined as undefined | ((request: SettledWorkingCopyRemoval) => void),
    afterFile: undefined as undefined | ((path: string, index: number) => void),
    beforeDirectoryStat: undefined as undefined | ((path: string) => void | Promise<void>),
    beforeNativeRmdir: undefined as undefined | ((path: string) => void),
    afterNativeRmdir: undefined as undefined | ((path: string) => void),
    nativeRmdirError: undefined as unknown,
    moduleLoads: [] as string[],
    subscriptions: [] as string[],
    unsubscriptions: [] as string[],
    onSubscribe: undefined as undefined | ((event: string) => void),
  };
  // Desktop-only copy/stat/list methods used solely to retain the existing restore verification test.
  // This deliberately has no trashSystem method; source removal always enters the fake host FileManager.
  class DiskFileSystemAdapter {
    getBasePath() { return base; }
    getFullPath(path: string) { return physical(path); }
    async copy(from: string, path: string) {
      calls.push({ method: "copy", path }); state.beforeCopy?.(path);
      copyFileSync(physical(from), physical(path), options.sourceCopy === "overwrite" ? 0 : constants.COPYFILE_EXCL); emit("create", lookup(path));
    }
    async stat(path: string) {
      if (!existsSync(physical(path))) return null;
      const st = statSync(physical(path));
      return { type: st.isDirectory() ? "folder" : "file", size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs };
    }
    async list(path: string) {
      const names: string[] = readdirSync(physical(path)).map((name: string) => path ? `${path}/${name}` : name);
      return { files: names.filter(n => !statSync(physical(n)).isDirectory()), folders: names.filter(n => statSync(physical(n)).isDirectory()) };
    }
    async exists(path: string) { state.beforeExists?.(path); return existsSync(physical(path)); }
    async readBinary(path: string) {
      await state.beforeSourceRead?.(path); return Uint8Array.from(readBinaryFile(physical(path))).buffer;
    }
  }
  const fileSystemAdapter = desktopRestore || options.mobileRestore ? DiskFileSystemAdapter : undefined;
  const host = {
    adapter: Object.assign(fileSystemAdapter ? new DiskFileSystemAdapter() : {}, {
      ...(!fileSystemAdapter ? {
        getBasePath: () => base,
        getFullPath: physical,
        exists: async (path: string) => existsSync(physical(path)),
        stat: async (path: string) => {
          if (!existsSync(physical(path))) return null;
          const st = statSync(physical(path));
          return { type: st.isDirectory() ? "folder" : "file", size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs };
        },
        list: async (path: string) => {
          const names: string[] = readdirSync(physical(path)).map((name: string) => path ? `${path}/${name}` : name);
          return { files: names.filter(n => !statSync(physical(n)).isDirectory()), folders: names.filter(n => statSync(physical(n)).isDirectory()) };
        },
        readBinary: async (path: string) => {
          calls.push({ method: "adapter-read", path }); await state.beforeSourceRead?.(path);
          return Uint8Array.from(readBinaryFile(physical(path))).buffer;
        },
      } : {}),
      getName: () => "disposable-vault",
      trashLocal,
      remove: async (path: string) => {
        const file = lookup(path);
        if (!file || statSync(physical(path)).isDirectory()) throw new Error("remove requires an existing file");
        calls.push({ method: "retire-file", path, recursive: false });
        unlinkSync(physical(path)); ids.delete(path);
        if (file.parent) file.parent.children = file.parent.children.filter((child: unknown) => child !== file);
        emit("delete", file);
        state.afterFile?.(path, fileIndex++);
      },
      rmdir: async (path: string, recursive: boolean) => {
        calls.push({ method: "rmdir", path, recursive });
        if (recursive !== false) throw new Error("fixture forbids recursive rmdir");
        if (options.observedRm) await fsPromises.rm(physical(path), { recursive });
        else rmdirSync(physical(path));
        ids.delete(path);
      },
    }),
    getAbstractFileByPath: lookup,
    getRoot: () => lookup(""),
    createFolder: async (path: string) => { calls.push({ method: "mkdir", path }); mkdirSync(physical(path)); return lookup(path); },
    createBinary: async (path: string, bytes: ArrayBuffer) => {
      calls.push({ method: "create", path }); writeBinaryFile(physical(path), new Uint8Array(bytes), { flag: "wx" });
      const file = lookup(path); if (!state.delayCreate?.(file)) emit("create", file); return file;
    },
    readBinary: async (file: { path: string }) => {
      calls.push({ method: "read", path: file.path }); await state.beforeSourceRead?.(file.path);
      return Uint8Array.from(readBinaryFile(physical(file.path))).buffer;
    },
    modifyBinary: async (file: { path: string }, bytes: ArrayBuffer) => {
      calls.push({ method: "write", path: file.path }); writeBinaryFile(physical(file.path), new Uint8Array(bytes));
    },
    process: async (file: { path: string }, transform: (text: string) => string) => {
      const text = transform(new TextDecoder("utf-8", { ignoreBOM: true }).decode(readBinaryFile(physical(file.path))));
      writeBinaryFile(physical(file.path), new TextEncoder().encode(text)); calls.push({ method: "process", path: file.path }); return text;
    },
    rename: async (file: { path: string }, next: string) => {
      calls.push({ method: "rename", path: file.path });
      if (existsSync(physical(next))) throw new Error("occupied rename destination");
      const previous = file.path;
      const moving = [...ids.entries()].filter(([path]) => path === previous || path.startsWith(`${previous}/`));
      renameSync(physical(previous), physical(next));
      // The SDK relocates indexed descendants with their folder; do not manufacture replacement TFiles.
      for (const [path] of moving) ids.delete(path);
      for (const [path, node] of moving) { node.path = `${next}${path.slice(previous.length)}`; ids.set(node.path, node); }
    },
    delete: async (file: { path: string; parent?: { children: unknown[] } }, force?: boolean) => {
      if (force !== undefined && force !== false || lookup(file.path) !== file || statSync(physical(file.path)).isDirectory()) {
        throw new Error("delete requires the current indexed file and no recursive deletion");
      }
      const path = file.path;
      if (force === false) return host.adapter.remove(path);
      calls.push({ method: "delete", path });
      unlinkSync(physical(path)); ids.delete(path);
      if (file.parent) file.parent.children = file.parent.children.filter((child: unknown) => child !== file);
      emit("delete", file);
    },
    trash: async (file: { path: string }, system: boolean) => {
      const path = file.path;
      calls.push({ method: "trash", path, system });
      if (system !== false) throw new Error("fixture only supports the Vault's local .trash");
      if (lookup(path) !== file || !existsSync(physical(path))) throw new Error("Vault.trash requires the currently indexed file or folder");
      await host.adapter.trashLocal(path);
    },
    on: (event: string, listener: (...args: any[]) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener); listeners.set(event, set); state.subscriptions.push(event);
      state.onSubscribe?.(event);
      return { event, listener };
    },
    offref: (ref: { event: string; listener: (...args: any[]) => void }) => {
      listeners.get(ref.event)?.delete(ref.listener); state.unsubscriptions.push(ref.event);
    },
  };
  const view = { require(id: string) {
    state.moduleLoads.push(id);
    if (id === "node:path") return nodePath;
    if (id === "node:fs") return { promises: { ...fsPromises, lstat: async (path: string, options: { bigint: true }) => {
      await state.beforeDirectoryStat?.(nodePath.relative(base, path));
      return fsPromises.lstat(path, options);
    }, rmdir: async (path: string, ...args: unknown[]) => {
      if (args.length) throw new Error("native compatibility must not pass recursive/options");
      const relative = nodePath.relative(base, path);
      calls.push({ method: "native-rmdir", path: relative });
      state.beforeNativeRmdir?.(relative);
      if (state.nativeRmdirError !== undefined) throw state.nativeRmdirError;
      await fsPromises.rmdir(path);
      state.afterNativeRmdir?.(relative);
    } } };
    throw new Error(`unexpected native module: ${id}`);
  } } as unknown as Window;
  const adapter = new ObsidianVaultAdapter(host as unknown as Vault,
    options.desktopApp === undefined ? undefined : { desktopApp: options.desktopApp, view }, V3_ROOT,
    desktopRestore || options.mobileRestore ? { desktopApp: desktopRestore,
      FileSystemAdapter: DiskFileSystemAdapter as unknown as typeof import("obsidian").FileSystemAdapter,
      ...(options.mobileRestore ? { CapacitorAdapter: DiskFileSystemAdapter as unknown as typeof import("obsidian").CapacitorAdapter } : {}) } : undefined);
  const productionRemove = adapter.removeSettledWorkingCopy.bind(adapter);
  adapter.removeSettledWorkingCopy = async (request, context, isCurrent) => {
    fileIndex = 0; state.beforeRetirement?.(request);
    return productionRemove(request, context, isCurrent);
  };
  const measure = () => {
    let directories = 0, bytes = 0, trashBytes = 0;
    const visit = (path: string) => {
      for (const name of readdirSync(physical(path))) {
        const next = path ? `${path}/${name}` : name;
        if (statSync(physical(next)).isDirectory()) { directories++; visit(next); }
        else if (next.startsWith(".trash/")) trashBytes += statSync(physical(next)).size;
        else bytes += statSync(physical(next)).size;
      }
    };
    visit(""); return { directories, bytes, trashBytes };
  };
  return { adapter, base, physical, lookup, host, calls, state, measure, emit, fileSystemAdapter, localTrashEntries,
    readLocalTrash: (index = 0) => Uint8Array.from(readBinaryFile(physical(localTrashEntries[index]!.destination))),
    localTrashPath: (path: string) => `.trash/${path}`,
    listenerCount: () => [...listeners.values()].reduce((total, set) => total + set.size, 0),
    reconcileDirectoryIndexes: () => {
      const removed = [...ids.entries()].filter(([path, node]) => node.children && !existsSync(physical(path)));
      for (const [path] of removed) ids.delete(path);
      for (const [, node] of removed) emit("delete", node);
    },
    reconcileDirectoryIndex: (path: string) => { const node = ids.get(path); if (node && !existsSync(physical(path))) { ids.delete(path); emit("delete", node); } },
    replaceDirectoryIndex: (path: string) => { const node = { path, children: [] }; ids.set(path, node); emit("create", node); return node; },
    // Compatibility for older fixture callers: deliberately grants NOTHING beyond production.
    enableExclusiveRetirement: () => undefined,
    write: (path: string, bytes: Uint8Array) => writeBinaryFile(physical(path), bytes),
    read: (path: string) => Uint8Array.from(readBinaryFile(physical(path))),
    exists: (path: string) => existsSync(physical(path)),
    replaceIdentity: (path: string, bytes: Uint8Array) => { unlinkSync(physical(path)); ids.delete(path); writeBinaryFile(physical(path), bytes); return lookup(path); },
    removeFile: (path: string) => { unlinkSync(physical(path)); ids.delete(path); },
    mkdir: (path: string) => mkdirSync(physical(path), { recursive: true }),
    dispose: () => rmSync(base, { recursive: true, force: true }),
  };
}
