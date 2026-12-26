import type { Vault } from "obsidian";
import { describe, expect, it } from "vitest";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import type { OperationContext, Result } from "../src/data/contracts";
import { V3_ARTIFACTS } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";
const candidate = `${V3_ARTIFACTS}/ob-ebook-staging-123e4567-e89b-12d3-a456-426614174092`;
const ctx = (): OperationContext => ({ operationId: "sdk-bootstrap-witness", generation: 0, signal: new AbortController().signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; }
interface Node { path: string; children?: Node[]; extension?: string; stat?: { size: number }; bytes?: Uint8Array }
function fixture() {
  const nodes = new Map<string, Node>(), moved: [string, string][] = [];
  const add = (path: string, folder = true): Node => {
    const node: Node = folder ? { path, children: [] } : { path, extension: path.split(".").pop(), stat: { size: 1 }, bytes: new Uint8Array([7]) };
    nodes.set(path, node); nodes.get(path.slice(0, path.lastIndexOf("/")))?.children?.push(node); return node;
  };
  for (const path of ["ob-ebook", "ob-ebook/workspace", V3_ARTIFACTS, candidate, `${candidate}/workspace`, `${candidate}/library`, `${candidate}/notes`, `${candidate}/workspace/books`, `${candidate}/workspace/states`]) add(path);
  add(`${candidate}/library/a.epub`, false); add(`${candidate}/workspace/workspace.json`, false); add(`${candidate}/bootstrap.json`, false);
  let beforeRename: (() => void) | undefined, afterRename: (() => void) | undefined;
  const host = {
    getAbstractFileByPath: (path: string) => nodes.get(path) ?? null,
    readBinary: async (node: Node) => Uint8Array.from(node.bytes ?? []).buffer,
    rename: async (node: Node, to: string) => {
      beforeRename?.();
      const from = node.path;
      if (nodes.has(to) || nodes.get(from) !== node) throw Error("native SDK object or vacancy changed");
      const oldParent = nodes.get(from.slice(0, from.lastIndexOf("/")));
      if (oldParent?.children) oldParent.children = oldParent.children.filter(child => child !== node);
      for (const [path, child] of [...nodes]) if (path === from || path.startsWith(`${from}/`)) { nodes.delete(path); child.path = `${to}${path.slice(from.length)}`; nodes.set(child.path, child); }
      nodes.get(to.slice(0, to.lastIndexOf("/")))?.children?.push(node);
      moved.push([from, to]); afterRename?.();
    },
    createFolder: async () => { throw Error("capture must be read-only"); },
  };
  const replace = (path: string) => {
    const old = nodes.get(path)!;
    const next = { ...old, ...(old.children ? { children: [...old.children] } : {}) };
    nodes.set(path, next);
    const parent = nodes.get(path.slice(0, path.lastIndexOf("/")));
    if (parent?.children) parent.children = parent.children.map(node => node === old ? next : node);
  };
  return { nodes, moved, replace, add, adapter: new ObsidianVaultAdapter(host as unknown as Vault),
    before(fn: () => void) { beforeRename = fn; }, after(fn: () => void) { afterRename = fn; } };
}

describe("shared fixture models actual bootstrap object ownership", () => {
  it.each(["folder", "member"])("same-byte %s replacement is not a no-op witness", async kind => {
    const vault = new G3MemoryVault();
    for (const path of ["ob-ebook", "ob-ebook/workspace", V3_ARTIFACTS, candidate, `${candidate}/workspace`, `${candidate}/library`]) vault.dirs.add(path);
    vault.files.set(`${candidate}/library/a.epub`, new Uint8Array([7]));
    const lease = value(await vault.captureBootstrapPublicationWitness({ candidateRoot: candidate, mode: "empty" }, ctx()));
    if (kind === "folder") vault.replaceDirectoryIdentity(`${candidate}/library`); else vault.replaceFileIdentity(`${candidate}/library/a.epub`);
    expect(await lease.rename(`${candidate}/library`, "ob-ebook/library", ctx())).toMatchObject({ ok: false });
    expect(vault.calls.filter(call => call.method === "rename")).toHaveLength(0);
  });
});

describe("production adapter bootstrap SDK object witness", () => {
  it.each([`${candidate}/library`, `${candidate}/library/a.epub`, `${candidate}/bootstrap.json`, "ob-ebook/workspace", V3_ARTIFACTS])("same-byte replacement of %s is not adopted", async path => {
    const f = fixture(), lease = value(await f.adapter.captureBootstrapPublicationWitness({ candidateRoot: candidate, mode: "empty" }, ctx()));
    f.replace(path);
    expect(await lease.verify(ctx())).toMatchObject({ ok: false });
    expect(await lease.rename(`${candidate}/library`, "ob-ebook/library", ctx())).toMatchObject({ ok: false });
    expect(f.moved).toHaveLength(0);
  });
  it("preserves exact child objects while role-folder rename updates descendant SDK paths", async () => {
    const f = fixture(), original = f.nodes.get(`${candidate}/library/a.epub`);
    const lease = value(await f.adapter.captureBootstrapPublicationWitness({ candidateRoot: candidate, mode: "empty" }, ctx()));
    expect(await lease.rename(`${candidate}/library`, "ob-ebook/library", ctx())).toMatchObject({ ok: true });
    expect(f.nodes.get("ob-ebook/library/a.epub")).toBe(original);
    expect(await lease.verify(ctx())).toMatchObject({ ok: true });
    f.replace("ob-ebook/library/a.epub");
    expect(await lease.rename(`${candidate}/notes`, "ob-ebook/notes", ctx())).toMatchObject({ ok: false });
    expect(f.moved).toHaveLength(1);
  });
  it("freezes absent destinations and never broadens to another operation", async () => {
    const f = fixture(), lease = value(await f.adapter.captureBootstrapPublicationWitness({ candidateRoot: candidate, mode: "empty" }, ctx()));
    expect(await lease.rename(`${candidate}/library`, `${V3_ARTIFACTS}/retained-123e4567-e89b-12d3-a456-426614174092/library`, ctx())).toMatchObject({ ok: false });
    f.add("ob-ebook/library");
    expect(await lease.rename(`${candidate}/library`, "ob-ebook/library", ctx())).toMatchObject({ ok: false });
    expect(f.moved).toHaveLength(0);
  });
  it("rechecks exact member objects after asynchronous physical source-directory preflight", async () => {
    const f = retirementDiskVault({ desktopApp: true });
    try {
      for (const path of [candidate, `${candidate}/library`, `${candidate}/notes`, `${candidate}/workspace/books`, `${candidate}/workspace/states`]) f.mkdir(path);
      const bytes = new Uint8Array([7]);
      f.write(`${candidate}/library/a.epub`, bytes); f.write(`${candidate}/workspace/workspace.json`, bytes);
      const lease = value(await f.adapter.captureBootstrapPublicationWitness({ candidateRoot: candidate, mode: "empty" }, ctx()));
      const original = f.lookup(`${candidate}/library/a.epub`); let changed = false;
      f.state.beforeDirectoryStat = path => {
        if (!changed && path === `${candidate}/library`) { changed = true; f.replaceIdentity(`${candidate}/library/a.epub`, bytes); }
      };
      expect(await lease.rename(`${candidate}/library`, "ob-ebook/library", ctx())).toMatchObject({ ok: false });
      expect(changed).toBe(true); expect(f.lookup(`${candidate}/library/a.epub`)).not.toBe(original);
      expect([...f.read(`${candidate}/library/a.epub`)]).toEqual([...bytes]);
      expect(f.calls.filter(call => call.method === "rename")).toHaveLength(0);
    } finally { f.dispose(); }
  });

  it("book-scoped context never acquires whole-workspace role movement authority", async () => {
    const f = fixture();
    expect(await f.adapter.captureBootstrapPublicationWitness({ candidateRoot: candidate, mode: "empty" }, { ...ctx(), bookId: "book" })).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.moved).toHaveLength(0);
  });

  it("late host throw poisons the lease and never dispatches a successor", async () => {
    const f = fixture(), lease = value(await f.adapter.captureBootstrapPublicationWitness({ candidateRoot: candidate, mode: "empty" }, ctx()));
    f.after(() => { throw Error("late native failure"); });
    expect(await lease.rename(`${candidate}/library`, "ob-ebook/library", ctx())).toMatchObject({ ok: false });
    expect(await lease.rename(`${candidate}/notes`, "ob-ebook/notes", ctx())).toMatchObject({ ok: false });
    expect(f.moved).toHaveLength(1);
  });
});
