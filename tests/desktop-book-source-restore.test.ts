import type { Vault } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type OperationContext } from "../src/data/contracts";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import type { DesktopBookSourceRestoreHost } from "../src/data/desktop-book-source-restore";

const root = "managed/books-v3", library = `${root}/library`, workspace = `${root}/workspace`, artifacts = `${workspace}/artifacts`;
const book = `${workspace}/books/book-a.json`, marker = `${workspace}/workspace.json`, target = `${library}/Café.epub`;
const uuid = "b292dcb0-779c-48c2-807b-acce03164770", nextUuid = "9231fc32-8857-42fa-a3b6-6b1f956a9b7e";
const stagingBase = `${artifacts}/ob-ebook-source-recovery-${uuid}`;
const stage = `${stagingBase}.bin`, probe = `${stagingBase}-probe.bin`;
const disposableFullPath = (path: string) => `/disposable-vault/${path}`;
const original = new Uint8Array([0, 2, 255, 7]), outsider = new Uint8Array([5, 6, 7]);
const writes = (calls: string[]) => calls.filter(call => /^(?:copy|create|delete|trash):/.test(call));
const publications = (calls: string[]) => calls.filter(call => call.startsWith("copy:") && call.includes(`->${library}/`));
const ctx = (operationId = "placement-test"): OperationContext => ({ operationId, bookId: "book-a", generation: 1, signal: new AbortController().signal });

type Node = { path: string; parent?: Node; children?: Node[]; extension?: string; stat?: { ctime: number; mtime: number; size: number } };
function fixture(withArtifacts = true) {
  const bytes = new Map<string, Uint8Array>(), nodes = new Map<string, Node>(), folders = new Set<string>();
  const listeners = new Set<(node: Node) => void>();
  const calls: string[] = [], trashed = new Map<string, Uint8Array>();
  const hooks: { create?: () => void; afterWrite?: (original: Node) => Node; beforeCopy?: (source: string, destination: string) => void;
    collision?: (source: string, destination: string, cause: Error) => void;
    createEvent?: (node: Node, emit: () => void) => void;
    afterCopy?: () => void; afterDelete?: (path: string) => void; beforeRead?: (path: string) => void } = {};
  const parentPath = (path: string) => path.slice(0, path.lastIndexOf("/"));
  const putFolder = (path: string) => {
    const parent = nodes.get(parentPath(path)), entry = { path, parent, children: [] };
    parent?.children?.push(entry); folders.add(path); nodes.set(path, entry);
    return entry;
  };
  const unindex = (path: string) => {
    const node = nodes.get(path);
    if (node?.parent?.children) node.parent.children = node.parent.children.filter(child => child !== node);
    nodes.delete(path);
  };
  const file = (path: string, data: Uint8Array, indexed = true, event = true) => {
    bytes.set(path, data.slice());
    if (!indexed) return;
    unindex(path);
    const parent = nodes.get(parentPath(path));
    const entry = { path, parent, extension: path.split(".").at(-1), stat: { ctime: 1, mtime: 2, size: data.length } };
    parent?.children?.push(entry); nodes.set(path, entry);
    if (event) for (const listener of listeners) listener(entry);
    return entry;
  };
  for (const folder of ["managed", root, library, workspace, `${workspace}/books`]) putFolder(folder);
  if (withArtifacts) putFolder(artifacts);
  file(book, outsider); file(marker, outsider);

  // Split the physical inventory from the Vault index, like the actual SDK. Only
  // the reviewed copy operation has the exclusive destination fence at dispatch.
  class FileSystemAdapter {
    getFullPath(path: string) { return disposableFullPath(path); }
    async copy(source: string, destination: string) {
      calls.push(`copy:${source}->${destination}`);
      hooks.beforeCopy?.(source, destination);
      if (!bytes.has(source)) throw new Error("missing private source");
      if (bytes.has(destination) || folders.has(destination)) {
        const cause = Object.assign(new Error("exclusive collision"), {
          code: "EEXIST", syscall: "copyfile", path: disposableFullPath(source), dest: disposableFullPath(destination),
        });
        if (hooks.collision) return hooks.collision(source, destination, cause);
        throw cause;
      }
      file(destination, bytes.get(source)!);
      hooks.afterCopy?.();
    }
    async exists(path: string) { return bytes.has(path) || folders.has(path); }
    async stat(path: string) {
      if (folders.has(path)) return { type: "folder", ctime: 1, mtime: 2, size: 0 };
      return bytes.has(path) ? { type: "file", ctime: 1, mtime: 2, size: bytes.get(path)!.length } : null;
    }
    async list(parent: string) {
      return { files: [...bytes.keys()].filter(path => parentPath(path) === parent), folders: [...folders].filter(path => parentPath(path) === parent) };
    }
    async readBinary(path: string) {
      calls.push(`read:${path}`); hooks.beforeRead?.(path);
      if (!bytes.has(path)) throw new Error("file disappeared");
      return bytes.get(path)!.slice().buffer;
    }
  }
  const disk = new FileSystemAdapter();
  const host = {
    adapter: disk,
    getAbstractFileByPath: (path: string) => nodes.get(path) ?? null,
    on: (name: string, listener: (node: Node) => void) => { expect(name).toBe("create"); listeners.add(listener); return { listener }; },
    offref: ({ listener }: { listener: (node: Node) => void }) => { listeners.delete(listener); },
    createFolder: vi.fn(async (path: string) => {
      calls.push(`mkdir:${path}`);
      if (bytes.has(path) || folders.has(path)) throw new Error("SDK artifacts name exists");
      return putFolder(path);
    }),
    createBinary: vi.fn(async (path: string, raw: ArrayBuffer) => {
      calls.push(`create:${path}`); hooks.create?.();
      if (bytes.has(path) || folders.has(path)) throw new Error("SDK staging name exists");
      const original = file(path, new Uint8Array(raw), true, !hooks.createEvent)!;
      hooks.createEvent?.(original, () => { for (const listener of listeners) listener(original); });
      return hooks.afterWrite?.(original) ?? original;
    }),
    trash: vi.fn(async (node: Node, system: boolean) => {
      calls.push(`trash:${node.path}`);
      expect(system).toBe(false); expect(nodes.get(node.path)).toBe(node);
      trashed.set(node.path, bytes.get(node.path)!); bytes.delete(node.path); unindex(node.path);
    }),
    delete: vi.fn(async (node: Node, force: boolean) => {
      const { path } = node;
      calls.push(`delete:${path}`);
      expect(force).toBe(false); expect(nodes.get(path)).toBe(node); expect(node.children).toBeUndefined();
      bytes.delete(path); unindex(path); hooks.afterDelete?.(path);
    }),
    modifyBinary: vi.fn(), rename: vi.fn(),
  };
  const evidence = { desktopApp: true, FileSystemAdapter } as unknown as DesktopBookSourceRestoreHost;
  const makeAdapter = (desktop = evidence) => new ObsidianVaultAdapter(host as unknown as Vault, undefined, root, desktop);
  const adapter = makeAdapter(), verifyScope = vi.fn(async (context: OperationContext) => okResult(context.operationId, undefined));
  const input = { path: target, bytes: original.slice(), verifyScope, isCurrent: () => true };
  const randomName = vi.spyOn(crypto, "randomUUID").mockReturnValue(uuid);
  return { adapter, evidence, makeAdapter, input, verifyScope, host, disk, hooks, bytes, nodes, file, putFolder, unindex, listeners, calls, trashed, randomName };
}

afterEach(() => vi.restoreAllMocks());

describe("public desktop original EPUB placement path", () => {
  it("binds the exact public desktop adapter prototype without a version check or instance overrides", () => {
    const f = fixture();
    expect(f.adapter.restoreBookSourceIfAbsent).toBeTypeOf("function");
    expect(f.calls).toEqual([]);
    for (const override of [{ desktopApp: false }, { FileSystemAdapter: undefined }]) {
      expect(f.makeAdapter({ ...f.evidence, ...override } as DesktopBookSourceRestoreHost).restoreBookSourceIfAbsent).toBeUndefined();
    }
    f.host.adapter = { ...f.disk, copy: f.disk.copy } as typeof f.disk;
    expect(f.makeAdapter().restoreBookSourceIfAbsent).toBeUndefined();
    f.host.adapter = f.disk;
    f.disk.copy = vi.fn(f.disk.copy);
    expect(f.makeAdapter().restoreBookSourceIfAbsent).toBeUndefined();
  });

  const mobileFor = (f: ReturnType<typeof fixture>) => f.makeAdapter({ ...f.evidence, desktopApp:false,
    CapacitorAdapter:f.disk.constructor as typeof import("obsidian").CapacitorAdapter });

  it("restores the original path on an overwriting mobile copy adapter without a probe or staging file", async () => {
    const f = fixture(false);
    // This is the device behavior: copying one byte into an occupied EPUB silently replaces it.
    f.hooks.collision = (from,to) => { f.file(to,f.bytes.get(from)!); };
    f.hooks.createEvent = () => {}; // The SDK's returned live TFile suffices even without a notification.
    const operation = mobileFor(f).restoreBookSourceIfAbsent!(f.input, ctx()); f.input.bytes.fill(88);
    expect(await operation).toMatchObject({ok:true,value:{path:target,staging:"cleared"}});
    expect(f.bytes.get(target)).toEqual(original);
    expect(writes(f.calls)).toEqual([`create:${target}`]); expect(f.calls).toContain(`read:${target}`);
    expect(f.verifyScope).toHaveBeenCalledTimes(2); expect(f.host.createFolder).not.toHaveBeenCalled();
    expect(f.bytes.get(book)).toEqual(outsider); expect(f.bytes.get(marker)).toEqual(outsider);
  });

  it("accepts delayed indexing of the same mobile create receipt without writing again", async () => {
    const f = fixture();
    f.hooks.afterWrite = file => {
      const parent = file.parent!; f.unindex(target); file.parent = undefined;
      setTimeout(() => { file.parent = parent; parent.children!.push(file); f.nodes.set(target, file); }, 10);
      return file;
    };
    expect(await mobileFor(f).restoreBookSourceIfAbsent!(f.input,ctx())).toMatchObject({ok:true});
    expect(writes(f.calls)).toEqual([`create:${target}`]); expect(f.bytes.get(target)).toEqual(original);
  });

  it("requires only the mobile SDK's read operations and ordinary create, not desktop copy capabilities", async () => {
    const f = fixture(), Base = f.disk.constructor as new () => typeof f.disk;
    class MobileSdkSubclass extends Base {}
    f.host.adapter = new MobileSdkSubclass(); Object.defineProperty(f.host.adapter,"copy",{value:undefined});
    const evidence = { ...f.evidence,desktopApp:false,CapacitorAdapter:Base as typeof import("obsidian").CapacitorAdapter };
    expect(await f.makeAdapter(evidence).restoreBookSourceIfAbsent!(f.input,ctx())).toMatchObject({ok:true});
    expect(f.makeAdapter(evidence).restoreBookRecordIfAbsent).toBeUndefined();
    f.host.adapter = { ...f.disk } as typeof f.disk;
    expect(f.makeAdapter(evidence).restoreBookSourceIfAbsent).toBeUndefined();
  });

  it("does not apply mobile EPUB creation to a Note or State", async () => {
    const f = fixture(), mobile = mobileFor(f); f.hooks.collision = (from,to) => { f.file(to,f.bytes.get(from)!); };
    expect(await mobile.restoreBookSourceIfAbsent!(f.input,ctx())).toMatchObject({ok:true});
    for (const role of ["note","state"] as const) {
      const folder = role === "note" ? `${root}/notes` : `${workspace}/states`; f.putFolder(folder);
      const path = `${folder}/${role === "note" ? "History.md" : "book-a.json"}`;
      expect(await mobile.restoreBookRecordIfAbsent!({...f.input,role,path},ctx(role))).toMatchObject({ok:false,error:{code:"unsupported"}});
      expect(f.bytes.has(path)).toBe(false);
    }
  });

  it.each(["indexed","physical only","portable alias","folder","scope changed"])("does not create a mobile EPUB on a known conflict: %s", async mode => {
    const f = fixture(), occupant = mode === "portable alias" ? `${library}/CAFÉ.EPUB` : target;
    if (mode === "folder") f.putFolder(occupant);
    else if (mode === "scope changed") f.input.isCurrent = () => false;
    else f.file(occupant,outsider,mode === "indexed");
    expect((await mobileFor(f).restoreBookSourceIfAbsent!(f.input,ctx())).ok).toBe(false);
    expect(writes(f.calls)).toEqual([]);
    if (["indexed","physical only","portable alias"].includes(mode)) expect(f.bytes.get(occupant)).toEqual(outsider);
  });

  it("dispatches only one create across two simultaneous mobile restore requests", async () => {
    const f = fixture(); let entered!: () => void, release!: () => void;
    const creating = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const create = f.host.createBinary.getMockImplementation()!;
    f.host.createBinary.mockImplementation(async (path, bytes) => { entered(); await resume; return create(path,bytes); });
    const first = mobileFor(f).restoreBookSourceIfAbsent!(f.input,ctx("first"));
    try {
      await creating;
      expect(await mobileFor(f).restoreBookSourceIfAbsent!(f.input,ctx("second"))).toMatchObject({ok:false,error:{code:"conflict"}});
    } finally { release(); }
    expect(await first).toMatchObject({ok:true}); expect(f.host.createBinary).toHaveBeenCalledOnce();
  });

  it.each(["truncated","same-size wrong bytes","reject after write","identity changed","cancelled","SDK collision"])("does not confirm, remove or reissue an uncertain mobile create: %s", async mode => {
    const f = fixture(), controller = new AbortController();
    if (mode === "SDK collision") f.hooks.create = () => { f.file(target,outsider); };
    f.hooks.afterWrite = file => {
      if (mode === "truncated") f.bytes.set(target,original.slice(0,1));
      if (mode === "same-size wrong bytes") f.bytes.set(target,Uint8Array.from(original, byte => byte ^ 1));
      if (mode === "reject after write") throw new Error("acknowledgment lost");
      if (mode === "identity changed") f.file(target,original);
      if (mode === "cancelled") controller.abort();
      return file;
    };
    const place = mobileFor(f).restoreBookSourceIfAbsent!;
    expect(await place(f.input,{...ctx(),signal:controller.signal})).toMatchObject({ok:false,error:{code:"partial"}});
    expect(await mobileFor(f).restoreBookSourceIfAbsent!(f.input,ctx("retry"))).toMatchObject({ok:false,error:{code:"partial"}});
    expect(writes(f.calls)).toEqual([`create:${target}`]); expect(f.bytes.has(target)).toBe(true);
    if (mode === "SDK collision") expect(f.bytes.get(target)).toEqual(outsider);
  });

  it("freezes selected bytes, publishes by exclusive copy, then permanently retires only its stage and probe", async () => {
    const f = fixture(), operation = ctx();
    const result = f.adapter.restoreBookSourceIfAbsent!(f.input, operation);
    f.input.bytes.fill(88);
    await expect(result).resolves.toEqual({ ok: true, operationId: operation.operationId, value: { path: target, staging: "cleared" } });
    expect(f.bytes.get(target)).toEqual(original); expect(f.trashed.size).toBe(0);
    expect(f.bytes.has(stage)).toBe(false); expect(f.bytes.has(probe)).toBe(false);
    expect(f.bytes.get(book)).toEqual(outsider); expect(f.bytes.get(marker)).toEqual(outsider);
    expect(f.verifyScope).toHaveBeenCalledTimes(6);
    expect(writes(f.calls)).toEqual([`create:${stage}`, `create:${probe}`, `copy:${probe}->${stage}`, `copy:${stage}->${target}`, `delete:${probe}`, `delete:${stage}`]);
    expect(f.calls.filter(call => call === `read:${stage}`)).toHaveLength(3);
    expect(f.host.delete).toHaveBeenCalledTimes(2); expect(f.host.trash).not.toHaveBeenCalled();
    expect(f.host.modifyBinary).not.toHaveBeenCalled(); expect(f.host.rename).not.toHaveBeenCalled();
    expect(f.listeners.size).toBe(0);
  });

  it.each(["overwrite", "silent no-op", "preflight EEXIST", "wrapped EEXIST", "plain object", "wrong source", "wrong destination"])(
    "does not publish or retry a private probe when copy reports %s", async mode => {
      const f = fixture(), probeBytes = Uint8Array.of(original[0] ^ 0xff);
      f.hooks.collision = (source, destination, cause) => {
        if (mode === "overwrite") { f.file(destination, f.bytes.get(source)!); return; }
        if (mode === "silent no-op") return;
        if (mode === "preflight EEXIST") throw Object.assign(new Error("destination exists before writing"), { code: "EEXIST" });
        if (mode === "wrapped EEXIST") throw Object.assign(new Error("wrapped", { cause }), cause);
        if (mode === "plain object") throw { ...cause };
        if (mode === "wrong source") throw Object.assign(cause, { path: f.disk.getFullPath(target) });
        throw Object.assign(cause, { dest: f.disk.getFullPath(target) });
      };
      const unsupported = { ok: false, error: { code: "unsupported", retryable: false } };
      await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, ctx())).resolves.toMatchObject(unsupported);
      f.randomName.mockReturnValue(nextUuid);
      await expect(f.makeAdapter().restoreBookSourceIfAbsent!(f.input, ctx("another-attempt"))).resolves.toMatchObject(unsupported);
      expect(writes(f.calls)).toEqual([`create:${stage}`, `create:${probe}`, `copy:${probe}->${stage}`]);
      expect(f.bytes.get(stage)).toEqual(mode === "overwrite" ? probeBytes : original);
      expect(f.bytes.get(probe)).toEqual(probeBytes);
      expect(f.bytes.has(target)).toBe(false); expect(f.listeners.size).toBe(0);
    },
  );

  it.each(["changed candidate bytes", "same-byte candidate replacement", "changed method identity"])(
    "does not use a matching collision if it also observes %s", async mode => {
      const f = fixture(), prototype = Object.getPrototypeOf(f.disk) as typeof f.disk;
      f.hooks.collision = (_source, destination, cause) => {
        if (mode === "changed candidate bytes") f.bytes.set(destination, outsider);
        if (mode === "same-byte candidate replacement") f.file(destination, original);
        if (mode === "changed method identity") prototype.getFullPath = vi.fn(f.disk.getFullPath);
        throw cause;
      };
      await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, ctx())).resolves.toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(writes(f.calls)).toEqual([`create:${stage}`, `create:${probe}`, `copy:${probe}->${stage}`]);
      expect(f.bytes.has(target)).toBe(false); expect(f.listeners.size).toBe(0);
    },
  );

  it("reuses proof for the same adapter and requires new evidence if a public method changes", async () => {
    const f = fixture(), prototype = Object.getPrototypeOf(f.disk) as typeof f.disk;
    const secondTarget = `${library}/second.epub`, nextStage = stage.replace(uuid, nextUuid);
    await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, ctx())).resolves.toMatchObject({ ok: true });
    f.randomName.mockReturnValue(nextUuid);
    const captured = f.makeAdapter().restoreBookSourceIfAbsent!;
    await expect(captured({ ...f.input, path: secondTarget }, ctx("another-attempt"))).resolves.toMatchObject({ ok: true });
    expect(writes(f.calls).slice(6)).toEqual([`create:${nextStage}`, `copy:${nextStage}->${secondTarget}`, `delete:${nextStage}`]);
    const originalCopy = f.disk.copy;
    prototype.copy = vi.fn(originalCopy);
    const thirdTarget = `${library}/third.epub`;
    await expect(captured({ ...f.input, path: thirdTarget }, ctx("outdated"))).resolves.toMatchObject({ ok: false });
    const thirdUuid = "a5da98e8-013f-48d3-a643-3c234eb78f45";
    f.randomName.mockReturnValue(thirdUuid);
    f.hooks.collision = () => { throw new Error("unsupported new method"); };
    await expect(f.makeAdapter().restoreBookSourceIfAbsent!({ ...f.input, path: thirdTarget }, ctx("changed")))
      .resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(f.bytes.has(thirdTarget)).toBe(false); expect(publications(f.calls)).toHaveLength(2);
    expect(f.disk.copy).toHaveBeenCalledExactlyOnceWith(probe.replace(uuid, thirdUuid), stage.replace(uuid, thirdUuid));
  });

  it("creates only the reserved artifacts folder on an older workspace and keeps its failure residue out of canonical layout", async () => {
    const f = fixture(false);
    f.hooks.beforeCopy = (_source, destination) => { if (destination === target) throw new Error("copy outcome unknown"); };
    await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, ctx())).resolves.toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.host.createFolder).toHaveBeenCalledExactlyOnceWith(artifacts);
    expect(f.nodes.get(workspace)?.children?.map(node => node.path)).toEqual([`${workspace}/books`, marker, artifacts]);
    expect(f.nodes.get(artifacts)?.children?.map(node => node.path)).toEqual([stage, probe]);
    expect(f.bytes.get(stage)).toEqual(original); expect(f.host.trash).not.toHaveBeenCalled();
  });

  it.each(["indexed file", "unindexed file", "unindexed alias", "portable folder", "private candidate collision"])("refuses %s before write or copy", async mode => {
    const f = fixture();
    const occupied = mode === "unindexed alias" ? `${library}/CAFÉ.EPUB` : mode === "portable folder" ? `${library}/CAFÉ.EPUB` : mode === "private candidate collision" ? stage : target;
    if (mode === "portable folder") f.putFolder(occupied); else f.file(occupied, outsider, mode === "indexed file");
    await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, ctx())).resolves.toMatchObject({ ok: false, error: { code: "conflict" } });
    if (mode !== "portable folder") expect(f.bytes.get(occupied)).toEqual(outsider);
    expect(f.calls.filter(call => /^(?:copy|create|trash):/.test(call))).toEqual([]);
    expect(f.listeners.size).toBe(0);
  });

  it("refuses out-of-scope paths, path transformations and calls without book scope", async () => {
    const f = fixture(), operation = ctx();
    for (const path of [book, `${library}/sub/book.epub`, `${library}/CAFÉ.epub`, `${library}/a b.epub`, `other/library/a.epub`]) {
      await expect(f.adapter.restoreBookSourceIfAbsent!({ ...f.input, path }, operation)).resolves.toMatchObject({ ok: false, error: { code: "security-rejected" } });
    }
    await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, { ...operation, bookId: undefined })).resolves.toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.calls).toEqual([]);
  });

  it("preserves a last-moment exact destination collision even though the Vault index has not seen it", async () => {
    const f = fixture(); f.hooks.beforeCopy = (_source, destination) => { if (destination === target) f.file(target, outsider, false); };
    await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, ctx())).resolves.toMatchObject({ ok: false, error: { code: "conflict", retryable: false } });
    expect(f.bytes.get(target)).toEqual(outsider); expect(f.bytes.get(stage)).toEqual(original);
    expect(f.host.trash).not.toHaveBeenCalled(); expect(publications(f.calls)).toHaveLength(1);
  });

  it.each(["lost stage reply", "different stage bytes", "same-byte candidate replacement", "scope refusal", "Book replacement", "new alias", "abort", "SDK swap"])(
    "does not dispatch publication or trash on %s before copying", async mode => {
      const f = fixture(), abort = new AbortController(), operation = { ...ctx(), signal: abort.signal };
      if (mode === "lost stage reply") f.hooks.afterWrite = () => { throw new Error("staging reply lost"); };
      if (mode === "different stage bytes") f.hooks.afterWrite = file => { f.bytes.set(stage, outsider); return file; };
      if (mode === "same-byte candidate replacement") f.hooks.afterWrite = () => f.file(stage, original)!;
      f.verifyScope.mockImplementation(async context => {
        if (f.verifyScope.mock.calls.length === 2) {
          if (mode === "scope refusal") return errorResult(context.operationId, createDomainError("conflict"));
          if (mode === "Book replacement") f.file(book, outsider);
          if (mode === "new alias") f.file(`${library}/CAFÉ.EPUB`, outsider, false);
          if (mode === "abort") abort.abort();
          if (mode === "SDK swap") f.host.adapter = Object.create(Object.getPrototypeOf(f.disk));
        }
        return okResult(context.operationId, undefined);
      });
      const code = mode === "abort" ? "cancelled" : mode === "lost stage reply" ? "failed" : "conflict";
      await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, operation)).resolves.toMatchObject({ ok: false, error: { code } });
      expect(f.bytes.has(target)).toBe(false); expect(f.bytes.has(stage)).toBe(true); expect(f.host.trash).not.toHaveBeenCalled();
      expect(publications(f.calls)).toEqual([]);
    },
  );

  it.each(["copy rejected after writing", "copy rejected before writing", "target bytes differ", "same-byte target replacement", "late portable alias", "post-copy scope refused"])(
    "preserves evidence and blocks a second dispatch after %s", async mode => {
      const f = fixture();
      if (mode === "copy rejected before writing") f.hooks.beforeCopy = (_source, destination) => {
        if (destination === target) throw new Error("copy timed out");
      };
      f.hooks.afterCopy = () => {
        if (mode === "copy rejected after writing") throw new Error("reconciliation reply lost");
        if (mode === "target bytes differ") f.bytes.set(target, outsider);
        if (mode === "same-byte target replacement") f.file(target, original);
        if (mode === "late portable alias") f.file(`${library}/CAFÉ.EPUB`, outsider, false);
      };
      f.verifyScope.mockImplementation(async context => f.verifyScope.mock.calls.length === 3 && mode === "post-copy scope refused"
        ? errorResult(context.operationId, createDomainError("conflict")) : okResult(context.operationId, undefined));
      const apply = f.adapter.restoreBookSourceIfAbsent!;
      const result = await apply(f.input, ctx());
      expect(result).toMatchObject({ ok: false, error: { code: "partial", retryable: false } });
      expect(f.bytes.get(stage)).toEqual(original);
      expect(f.bytes.get(target)).toEqual(mode === "copy rejected before writing" ? undefined : mode === "target bytes differ" ? outsider : original);
      f.unindex(target); f.bytes.delete(target);
      await expect(apply(f.input, ctx("another-attempt"))).resolves.toMatchObject({ ok: false, error: { code: "partial" } });
      expect(publications(f.calls)).toHaveLength(1); expect(f.host.trash).not.toHaveBeenCalled();
    },
  );

  it.each(["changed content", "same-byte replacement", "lost candidate delete reply", "lost probe delete reply"])("does not mistake optional cleanup for publication failure: %s", async mode => {
    const f = fixture();
    if (mode.startsWith("lost")) f.hooks.afterDelete = path => {
      if (path === (mode === "lost probe delete reply" ? probe : stage)) throw new Error("delete reply lost");
    };
    if (mode === "changed content") f.hooks.beforeRead = path => {
      if (path === stage && f.bytes.has(target)) f.bytes.set(stage, outsider);
    };
    if (mode === "same-byte replacement") f.hooks.beforeRead = path => {
      if (path === stage && f.bytes.has(target)) f.file(stage, original);
    };
    await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, ctx())).resolves.toMatchObject({ ok: true, value: { path: target, staging: "retained" } });
    expect(f.bytes.get(target)).toEqual(original); expect(f.bytes.has(probe)).toBe(false);
    expect(writes(f.calls).filter(call => call.startsWith("delete:"))).toEqual(mode === "lost candidate delete reply"
      ? [`delete:${probe}`, `delete:${stage}`] : [`delete:${probe}`]);
    expect(f.bytes.get(stage)).toEqual(mode === "lost candidate delete reply" ? undefined : mode === "changed content" ? outsider : original);
    expect(f.host.trash).not.toHaveBeenCalled(); expect(f.listeners.size).toBe(0);
  });

  it("reports retained if the probe was replaced even though its own EPUB candidate was cleared", async () => {
    const f = fixture(), probeBytes = Uint8Array.of(original[0] ^ 0xff);
    f.hooks.beforeRead = path => { if (path === probe && f.bytes.has(target)) f.file(probe, probeBytes); };
    await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, ctx())).resolves.toMatchObject({ ok: true, value: { path: target, staging: "retained" } });
    expect(f.bytes.get(target)).toEqual(original);
    expect(f.bytes.has(stage)).toBe(false);
    expect(f.bytes.get(probe)).toEqual(probeBytes); expect(f.host.trash).not.toHaveBeenCalled();
    expect(writes(f.calls).filter(call => call.startsWith("delete:"))).toEqual([`delete:${stage}`]);
  });

  it.each(["same-size mutation", "same-byte indexed replacement", "stopped"])(
    "guards the formal slot before the first retirement: %s", async mode => {
      const f = fixture(), controller = new AbortController();
      const changed = Uint8Array.from(original, byte => byte ^ 1);
      f.hooks.beforeRead = path => {
        if (path !== probe || !f.bytes.has(target)) return;
        if (mode === "same-size mutation") f.bytes.set(target, changed); // Physical stats and indexed object are unchanged.
        if (mode === "same-byte indexed replacement") f.file(target, original, true, false);
        if (mode === "stopped") controller.abort();
      };
      await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, { ...ctx(), signal: controller.signal }))
        .resolves.toMatchObject({ ok: false, error: { code: "partial" } });
      expect(f.bytes.get(target)).toEqual(mode === "same-size mutation" ? changed : original);
      expect(f.bytes.get(stage)).toEqual(original); expect(f.bytes.get(probe)).toEqual(Uint8Array.of(original[0] ^ 0xff));
      expect(f.host.delete).not.toHaveBeenCalled(); expect(f.host.trash).not.toHaveBeenCalled(); expect(f.listeners.size).toBe(0);
    },
  );

  it("does not retire staging or report success if the target disappears during cleanup inspection", async () => {
    const f = fixture();
    f.hooks.beforeRead = path => {
      if (path === stage && f.bytes.has(target)) { f.unindex(target); f.bytes.delete(target); }
    };
    await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, ctx())).resolves.toMatchObject({ ok: false, error: { code: "partial" } });
    expect(writes(f.calls).filter(call => call.startsWith("delete:"))).toEqual([`delete:${probe}`]);
    expect(f.host.trash).not.toHaveBeenCalled(); expect(f.bytes.get(stage)).toEqual(original);
  });

  it("does not reissue the same generated staging name after a diagnosed failure", async () => {
    const f = fixture();
    f.hooks.afterWrite = () => { throw new Error("lost staging reply"); };
    await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, ctx())).resolves.toMatchObject({ ok: false, error: { code: "failed" } });
    f.unindex(stage); f.bytes.delete(stage);
    await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, ctx("another-attempt"))).resolves.toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.host.createBinary).toHaveBeenCalledTimes(1);
  });

  it("holds the same-slot exclusion across asynchronous scope verification", async () => {
    const f = fixture();
    let resume!: () => void;
    const hold = new Promise<void>(resolve => { resume = resolve; });
    f.verifyScope.mockImplementationOnce(async context => { await hold; return okResult(context.operationId, undefined); });
    const pending = f.adapter.restoreBookSourceIfAbsent!(f.input, ctx());
    try {
      await expect(f.adapter.restoreBookSourceIfAbsent!(f.input, ctx("concurrent"))).resolves.toMatchObject({ ok: false, error: { code: "conflict" } });
    } finally { resume(); }
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(publications(f.calls)).toHaveLength(1);
  });
});
