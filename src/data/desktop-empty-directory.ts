import type { DataAdapter, EventRef, FileSystemAdapter, TAbstractFile, Vault } from "obsidian";
import { desktopModuleLoader } from "../desktop-host-modules";

export type DirectoryIndexSettlement =
  | { status: 'settled' | 'replacement' | 'timeout' }
  | { status: 'failed'; cause: unknown };

// Observe an already dispatched native removal; view cancellation cannot undo it.
export function observeRemovedDirectoryIndexes(
  vault: Pick<Vault, 'on' | 'offref' | 'getAbstractFileByPath'>,
  directories: readonly { path: string; node: TAbstractFile | null }[],
  timeoutMs = 1500,
): Promise<DirectoryIndexSettlement> {
  const timers = typeof window === "undefined" ? { setTimeout, clearTimeout } : window;
  return new Promise((resolve) => {
    const refs: EventRef[] = [];
    let registrationComplete = false;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: DirectoryIndexSettlement): void => {
      if (finished) return;
      finished = true;

      if (timer !== undefined) timers.clearTimeout(timer);
      const cleanupFailures: unknown[] = [];
      for (const ref of refs.splice(0)) {
        try {
          vault.offref(ref);
        } catch (cause) {
          cleanupFailures.push(cause);
        }
      }

      resolve(
        cleanupFailures.length === 0
          ? result
          : {
              status: 'failed',
              cause: { result, cleanupFailures },
            },
      );
    };

    const inspect = (): DirectoryIndexSettlement | undefined => {
      let allNull = true;
      for (const directory of directories) {
        const indexed = vault.getAbstractFileByPath(directory.path);
        if (indexed === null) continue;

        allNull = false;
        if (indexed !== directory.node || indexed.path !== directory.path) {
          return { status: 'replacement' };
        }
      }
      return allNull ? { status: 'settled' } : undefined;
    };

    const observe = (atDeadline: boolean): void => {
      if (finished) return;
      try {
        const result = inspect();
        if (result !== undefined) {
          finish(result);
        } else if (atDeadline) {
          finish({ status: 'timeout' });
        }
      } catch (cause) {
        finish({ status: 'failed', cause });
      }
    };

    const onVaultEvent = (): void => {
      if (registrationComplete && !finished) observe(false);
    };

    try {
      refs.push(vault.on('delete', onVaultEvent));
      refs.push(vault.on('create', onVaultEvent));
      refs.push(vault.on('rename', onVaultEvent));
      registrationComplete = true;
      // A full read after all subscriptions closes the registration race without arming a timer for a settled index.
      observe(false);
      if (!finished) timer = timers.setTimeout(() => observe(true), timeoutMs);
    } catch (cause) {
      finish({ status: 'failed', cause });
    }
  });
}

export function isDesktopEmptyDirectoryError(cause: unknown): boolean {
  if (cause === null || typeof cause !== 'object') return false;

  const error = cause as { code?: unknown; syscall?: unknown; errno?: unknown };
  return error.code === 'ERR_FS_EISDIR' && error.syscall === 'rm' && error.errno === 21;
}

export interface DesktopEmptyDirectoryHost {
  desktopApp: boolean;
  view: Window;
}

type DesktopPathAdapter = Partial<Pick<FileSystemAdapter, "getBasePath" | "getFullPath">>;

type Identity = {
  path: string;
  dev: bigint;
  ino: bigint;
};

type Registration =
  | { kind: 'unavailable'; error: CapabilityUnavailableError }
  | { kind: 'failed'; error: unknown }
  | {
      kind: 'ready';
      relative: string;
      full: string;
      chain: Identity[];
    };

interface PhysicalStats {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}
interface FsPromisesModule {
  lstat(path: string, options: { bigint: true }): Promise<PhysicalStats>;
  rmdir(path: string): Promise<void>;
  stat(path: string, options: { bigint: true }): Promise<PhysicalStats>;
}
interface PathModule {
  resolve(...paths: string[]): string;
  join(...paths: string[]): string;
  isAbsolute(path: string): boolean;
}
interface RuntimeModules {
  fs: FsPromisesModule;
  path: PathModule;
}
class CapabilityUnavailableError extends Error {
  constructor(message: string, readonly cause?: unknown) { super(message); }
}

export class DesktopEmptyDirectoryRemoval {
  private readonly registrations = new WeakMap<object, Registration>();
  private runtimeCache: RuntimeModules | undefined;

  constructor(
    private readonly adapter: DataAdapter,
    private readonly host: DesktopEmptyDirectoryHost,
  ) {}

  canInspectBookSourceFiles(): boolean {
    const adapter = this.pathAdapter();
    if (
      typeof adapter.getBasePath !== 'function' ||
      typeof adapter.getFullPath !== 'function'
    ) {
      return false;
    }

    try {
      return typeof this.loadRuntime().fs.stat === 'function';
    } catch (error) {
      if (error instanceof CapabilityUnavailableError) return false;
      throw error;
    }
  }

  async inspectBookSourcePath(relative: string): Promise<string> {
    const paths = this.getPaths(relative);
    const leaf = paths.pop()!;
    const device = (await this.identifyDirectory(paths[0])).dev;
    for (const directory of paths.slice(1)) {
      const identity = await this.identifyDirectory(directory);
      if (identity.dev !== device) throw new Error('Book source path crosses a mount point');
    }
    const stats = await this.loadRuntime().fs.lstat(leaf, { bigint: true });
    if (!stats.isFile() || stats.isSymbolicLink() || stats.dev !== device
      || typeof stats.ino !== 'bigint' || stats.ino <= 0 || stats.nlink !== BigInt(1)) {
      throw new Error('Expected an independent regular book source');
    }
    return `${stats.dev}:${stats.ino}`;
  }

  async rejectBookSourceAlias(relative: string, sourceId: string): Promise<void> {
    const leaf = this.getPaths(relative).at(-1)!;
    const stats = await this.loadRuntime().fs.stat(leaf, { bigint: true });
    if (!stats.isFile() || typeof stats.ino !== 'bigint' || stats.ino <= 0
      || `${stats.dev}:${stats.ino}` === sourceId) {
      throw new Error('Another Library filename may depend on this original EPUB');
    }
  }

  async register(node: object, relative: string): Promise<void> {
    if (this.registrations.has(node)) return;

    try {
      const paths = this.getPaths(relative);
      const chain: Identity[] = [];
      for (const path of paths) chain.push(await this.identifyDirectory(path));
      this.registrations.set(node, {
        kind: 'ready',
        relative,
        full: paths.at(-1)!,
        chain,
      });
    } catch (error) {
      this.registrations.set(
        node,
        error instanceof CapabilityUnavailableError
          ? { kind: 'unavailable', error }
          : { kind: 'failed', error },
      );
    }
  }

  async relocate(
    node: object,
    previous: string,
    relative: string,
    previousTreeRoot: string = previous,
  ): Promise<void> {
    const registration = this.registrations.get(node);
    if (!registration || registration.kind !== 'ready') return;

    try {
      const withinTree = previous === previousTreeRoot || previous.startsWith(`${previousTreeRoot}/`);
      if (registration.relative !== previous || !withinTree) throw new Error('directory reservation source changed');
      const movedSuffixLength = previous.slice(previousTreeRoot.length).split('/').length;
      // The moved tree root is excluded; only its old, unmoved ancestors are checked here.
      for (const saved of registration.chain.slice(0, -movedSuffixLength)) {
        const actual = await this.identifyDirectory(saved.path);
        this.assertSameIdentity(saved, actual, 'reservation ancestor changed');
      }

      const paths = this.getPaths(relative);
      const newChain: Identity[] = [];
      for (const path of paths) newChain.push(await this.identifyDirectory(path));
      const oldSuffix = registration.chain.slice(-movedSuffixLength);
      const newSuffix = newChain.slice(-movedSuffixLength);
      if (oldSuffix.length !== newSuffix.length) throw new Error('reserved physical directory replaced');
      for (const [index, actual] of newSuffix.entries()) {
        this.assertSameIdentity(oldSuffix[index], actual, 'reserved physical directory replaced');
      }

      this.registrations.set(node, {
        kind: 'ready',
        relative,
        full: paths.at(-1)!,
        chain: newChain,
      });
    } catch (error) {
      this.registrations.set(node, { kind: 'failed', error });
    }
  }

  async verifyIfRegistered(node: object, relative: string): Promise<void> {
    const registration = this.registrations.get(node);
    if (!registration || registration.kind !== 'ready') return;
    await this.verifyReady(registration, relative);
  }

  async verifyRestoreCleanup(node: object, relative: string): Promise<void> {
    const registration = this.registrations.get(node);
    if (!registration) throw new Error('restore directory identity was not registered');
    if (registration.kind === 'unavailable') return;
    if (registration.kind === 'failed') {
      throw new Error('restore directory physical identity could not be verified', { cause: registration.error });
    }
    await this.verifyReady(registration, relative);
  }

  async remove(
    node: object,
    relative: string,
    beforeDispatch: () => void,
  ): Promise<void> {
    const registration = this.registrations.get(node);
    if (!registration) throw new Error('no physical directory creation identity');
    if (registration.kind === 'unavailable' || registration.kind === 'failed') {
      throw registration.error;
    }
    await this.verifyReady(registration, relative);
    // This preflight is not an atomic compare-and-swap; rmdir remains one empty-only dispatch.
    beforeDispatch();
    await this.loadRuntime().fs.rmdir(registration.full);
  }

  private pathAdapter(): DesktopPathAdapter {
    return this.adapter as DesktopPathAdapter;
  }

  private loadRuntime(): RuntimeModules {
    if (!this.host.desktopApp) throw new CapabilityUnavailableError('desktop directory compatibility unavailable');
    if (this.runtimeCache) return this.runtimeCache;
    const loadModule = desktopModuleLoader(this.host.view);
    if (!loadModule) throw new CapabilityUnavailableError('desktop Node loader unavailable');
    let fs: FsPromisesModule, path: PathModule;
    try {
      fs = loadModule('node:fs')?.promises as FsPromisesModule;
      path = loadModule('node:path') as PathModule;
    } catch (error) {
      throw new CapabilityUnavailableError('desktop Node modules unavailable', error);
    }
    if (typeof fs?.lstat !== 'function' || typeof fs.rmdir !== 'function'
      || typeof path?.resolve !== 'function' || typeof path.join !== 'function' || typeof path.isAbsolute !== 'function') {
      throw new CapabilityUnavailableError('desktop empty-only directory capability unavailable');
    }
    this.runtimeCache = { fs, path };
    return this.runtimeCache;
  }

  private getPaths(relative: string): string[] {
    const { path } = this.loadRuntime();
    const adapter = this.pathAdapter();
    if (typeof adapter.getBasePath !== 'function' || typeof adapter.getFullPath !== 'function') {
      throw new CapabilityUnavailableError('desktop directory paths unavailable');
    }
    this.validateRelative(relative);
    const base = adapter.getBasePath(), full = adapter.getFullPath(relative);
    if (typeof base !== 'string' || typeof full !== 'string' || !path.isAbsolute(base) || !path.isAbsolute(full)
      || path.resolve(full) !== path.resolve(base, relative) || path.resolve(full) === path.resolve(base)) {
      throw new Error('desktop directory escaped Vault base');
    }
    const chain = [path.resolve(base)];
    let cursor = chain[0];
    for (const part of relative.split('/')) {
      cursor = path.join(cursor, part);
      chain.push(cursor);
    }
    return chain;
  }

  private validateRelative(relative: string): void {
    if (
      !relative || relative.split('/').some(
        (part) =>
          part.length === 0 ||
          part === '.' ||
          part === '..' ||
          part.includes('\\'),
      )
    ) {
      throw new Error('invalid desktop directory path');
    }
  }

  private async identifyDirectory(path: string): Promise<Identity> {
    const stats = await this.loadRuntime().fs.lstat(path, { bigint: true });
    if (!stats.isDirectory() || stats.isSymbolicLink()
      || typeof stats.dev !== 'bigint' || typeof stats.ino !== 'bigint' || stats.ino <= 0) {
      throw new Error('desktop directory is not a pinned physical directory');
    }
    return { path, dev: stats.dev, ino: stats.ino };
  }

  private assertSameIdentity(expected: Identity, actual: Identity, message: string): void {
    if (expected.dev !== actual.dev || expected.ino !== actual.ino) throw new Error(message);
  }

  private async verifyReady(
    registration: Extract<Registration, { kind: 'ready' }>,
    relative: string,
  ): Promise<void> {
    const paths = this.getPaths(relative);
    if (registration.relative !== relative || registration.chain.length !== paths.length) {
      throw new Error('desktop directory path changed');
    }
    for (const [index, path] of paths.entries()) {
      if (registration.chain[index].path !== path) throw new Error('desktop directory path changed');
    }
    for (const saved of registration.chain) {
      const actual = await this.identifyDirectory(saved.path);
      this.assertSameIdentity(saved, actual, 'desktop directory physical identity changed');
    }
  }}
