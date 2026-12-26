import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { obsidianSharedStatsPorts } from "../src/data/obsidian-shared-reading-stats";
import { assertLegacyStatsReady, migrateLegacyReadingStats } from "../src/data/reading-stats-vault-files";
import type { SharedReadingStatsContribution } from "../src/data/shared-reading-stats";

function fixture(exchangeAllowed = () => true) {
  type Node = { path: string; name: string; children?: Node[]; extension?: string; stat?: { size: number }; text?: string };
  const entries = new Map<string, Node>();
  function add(path: string, text?: string) {
    if (entries.has(path)) throw Error("occupied");
    const node: Node = { path, name: path.split("/").at(-1)!, ...(text === undefined ? { children: [] } : { text, stat: { size: text.length }, extension: "json" }) };
    entries.set(path, node); entries.get(path.slice(0, path.lastIndexOf("/")))?.children?.push(node); return node;
  }
  const marker = add("bookshelf/workspace/workspace.json", JSON.stringify({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId: "w", createdAt: "2026-12-04T00:00:00.000Z" }));
  let live = true; const app = { vault: {
    getAbstractFileByPath: (path: string) => entries.get(path) ?? null, read: async (node: Node) => node.text,
    create: async (path: string, text: string) => add(path, text), createFolder: async (path: string) => add(path),
    process: async (node: Node, fn: (old: string) => string) => { node.text = fn(node.text!); },
    delete: async (node: Node) => {
      if (node.children || entries.get(node.path) !== node) throw new Error("not a matching file");
      entries.delete(node.path); const parent = entries.get(node.path.slice(0, node.path.lastIndexOf("/")));
      if (parent?.children) parent.children = parent.children.filter(child => child !== node);
    },
    rename: async (node: Node, dest: string) => {
      if (entries.has(dest)) throw new Error("occupied");
      const old = node.path, parent = entries.get(old.slice(0, old.lastIndexOf("/")));
      if (parent?.children) parent.children = parent.children.filter(n => n !== node);
      for (const [path, item] of [...entries]) if (path === old || path.startsWith(old + "/")) {
        entries.delete(path); item.path = dest + path.slice(old.length); entries.set(item.path, item);
      }
      node.name = dest.split("/").at(-1)!; entries.get(dest.slice(0, dest.lastIndexOf("/")))?.children?.push(node);
    },
  } } as unknown as App;
  const { store, root } = obsidianSharedStatsPorts(app, "w", "bookshelf", () => live, () => true, exchangeAllowed);
  const value: SharedReadingStatsContribution = { schemaVersion: 1, groupId: "g", deviceId: "phone", sourceId: "phone", writerId: "writer-phone", withdrawn: false, epoch: 0, revision: 1, days: { "2026-12-04": 840 } };
  return { store, root, vault: app.vault, entries, marker, value, add, retire: () => { live = false; } };
}
describe("statistics Vault exchange", () => {
  it("makes no files before enrollment; keeps lanes in the managed statistics namespace; refuses concurrent replacements", async () => {
    const f = fixture(); expect(await f.store.readControl("g")).toBeNull(); expect(f.entries.size).toBe(1);
    await f.store.writeContribution(f.value, null);
    expect(await f.store.listContributions("g")).toEqual([{ deviceId: "phone", value: f.value }]);
    expect(await f.store.listContributions("different-group")).toEqual([]);
    const next = { ...f.value, revision: 2 }; await f.store.writeContribution(next, f.value);
    await expect(f.store.writeContribution({ ...next, revision: 3 }, f.value)).rejects.toThrow();
    expect(await f.store.readContribution("g", "phone")).toEqual(next);
    expect(f.root).toBe("bookshelf/workspace/artifacts/ob-ebook-reading-stats");
    expect([...f.entries.keys()].filter(p => p.endsWith(".json"))).toEqual([f.marker.path, `${f.root}/g/source-phone.json`]);
  });
  it("upgrades only this workspace's verified legacy subtree, preserving file bytes and other libraries", async () => {
    const f = fixture(), legacy = "ob-ebook-reading-stats/w";
    for (const path of ["ob-ebook-reading-stats", legacy, `${legacy}/g`, "ob-ebook-reading-stats/other"]) f.add(path);
    const wire = JSON.stringify({ format: "ob-ebook-stats-v1", workspaceId: "w", payload: f.value });
    f.add(`${legacy}/g/source-phone.json`, wire); f.add("ob-ebook-reading-stats/other/untouched", "private");
    expect(() => assertLegacyStatsReady(f.vault, "w", "bookshelf")).toThrow();
    const migrate = () => migrateLegacyReadingStats(f.vault, "w", "bookshelf", () => true);
    await Promise.all([migrate(), migrate()]); await migrate();
    expect(() => assertLegacyStatsReady(f.vault, "w", "bookshelf")).not.toThrow();
    expect(f.entries.has(legacy)).toBe(false); expect(f.entries.get(`${f.root}/g/source-phone.json`)?.text).toBe(wire);
    expect(await f.store.readContribution("g", "phone")).toEqual(f.value);
    expect(f.entries.get("ob-ebook-reading-stats/other/untouched")?.text).toBe("private");
  });
  it("rechecks the source tree before moving it if file sync delivers an unexpected sibling", async () => {
    const f = fixture(), old = "ob-ebook-reading-stats/w";
    for (const path of ["ob-ebook-reading-stats", old, `${old}/g`]) f.add(path);
    f.add(`${old}/g/source-phone.json`, JSON.stringify({ format: "ob-ebook-stats-v1", workspaceId: "w", payload: f.value }));
    let markerReads = 0; const read = f.vault.read;
    f.vault.read = async item => {
      if (item.path === f.marker.path && ++markerReads === 2) f.add(`${old}/g/pending.tmp`, "in transit");
      return read(item);
    };
    await expect(migrateLegacyReadingStats(f.vault, "w", "bookshelf", () => true)).rejects.toThrow();
    expect(f.entries.has(f.root)).toBe(false); expect(f.entries.get(`${old}/g/pending.tmp`)?.text).toBe("in transit");
    expect(() => assertLegacyStatsReady(f.vault, "w", "bookshelf")).toThrow();
  });
  it("never accepts an unconfirmed relocation after restart; retries against the original digest", async () => {
    const f = fixture(), old = "ob-ebook-reading-stats/w", rel = "g/source-phone.json";
    for (const path of ["ob-ebook-reading-stats", old, `${old}/g`]) f.add(path);
    const wire = JSON.stringify({ format: "ob-ebook-stats-v1", workspaceId: "w", payload: f.value });
    f.add(`${old}/${rel}`, wire);
    const rename = f.vault.rename; f.vault.rename = async (node, dest) => { await rename(node, dest); f.entries.get(`${dest}/${rel}`)!.text = "{}"; };
    const move = () => migrateLegacyReadingStats(f.vault, "w", "bookshelf", () => true);
    await expect(move()).rejects.toThrow(); expect(f.entries.has(old)).toBe(false);
    await expect(move()).rejects.toThrow(); expect(() => assertLegacyStatsReady(f.vault, "w", "bookshelf")).toThrow();
    await expect(f.store.readContribution("g", "phone")).rejects.toThrow();
    f.entries.get(`${f.root}/${rel}`)!.text = wire; await move();
    expect(() => assertLegacyStatsReady(f.vault, "w", "bookshelf")).not.toThrow(); expect(f.entries.has(`${old}.move.json`)).toBe(false);
  });
  it("keeps the relocation receipt if a committed rename loses both its reply and current owner", async () => {
    const f = fixture(), source = "ob-ebook-reading-stats/w", relative = "g/source-phone.json";
    for (const path of ["ob-ebook-reading-stats", source, `${source}/g`]) f.add(path);
    const wire = JSON.stringify({ format: "ob-ebook-stats-v1", workspaceId: "w", payload: f.value });
    f.add(`${source}/${relative}`, wire);
    const rename = f.vault.rename;
    let current = true, dispatches = 0;
    f.vault.rename = async (node, destination) => {
      dispatches++;
      await rename.call(f.vault, node, destination);
      current = false;
      throw new Error("SDK reply lost after moving the directory");
    };
    await expect(migrateLegacyReadingStats(f.vault, "w", "bookshelf", () => current)).rejects.toThrow("Reading library changed");
    expect(dispatches).toBe(1); expect(f.entries.has(source)).toBe(false);
    expect(f.entries.get(`${f.root}/${relative}`)?.text).toBe(wire);
    expect(() => assertLegacyStatsReady(f.vault, "w", "bookshelf")).toThrow();
    await migrateLegacyReadingStats(f.vault, "w", "bookshelf", () => true);
    expect(dispatches).toBe(1); expect(f.entries.has(`${source}.move.json`)).toBe(false);
    expect(f.entries.get(`${f.root}/${relative}`)?.text).toBe(wire);
    expect(() => assertLegacyStatsReady(f.vault, "w", "bookshelf")).not.toThrow();
  });
  it("preserves unrecognized legacy bytes and never replaces a restored asset tree", async () => {
    const f = fixture(), legacy = "ob-ebook-reading-stats/w"; f.add(legacy); f.add(`${legacy}/other.txt`, "untouched");
    const migrate = () => migrateLegacyReadingStats(f.vault, "w", "bookshelf", () => true);
    await expect(migrate()).rejects.toThrow(); expect(f.entries.has(f.root)).toBe(false);
    f.add(f.root); await expect(migrate()).rejects.toThrow("conflict");
    expect(f.entries.get(`${legacy}/other.txt`)?.text).toBe("untouched");
  });
  it("does not read or write exchange files when local recording is disabled", async () => {
    const f = fixture(() => false);
    await expect(f.store.readControl("g")).rejects.toThrow();
    await expect(f.store.writeContribution(f.value, null)).rejects.toThrow();
    expect([...f.entries.keys()]).toEqual([f.marker.path]);
  });
  it("reads back many years of days without trimming or the old 64 KiB wire limit", async () => {
    const f = fixture(), days: Record<string, number> = {};
    for (let i = 0; i < 5000; i++) days[new Date(Date.UTC(2010, 0, 1 + i)).toISOString().slice(0, 10)] = 1234;
    const lane = { ...f.value, days }; expect(JSON.stringify(lane).length).toBeGreaterThan(65536);
    await f.store.writeContribution(lane, null); expect(await f.store.readContribution("g", "phone")).toEqual(lane);
  });
  it("an epoch fence rejects replayed old bytes even with no in-memory receipts", async () => {
    const f = fixture(); await f.store.writeContribution(f.value, null);
    const entry = f.entries.get(`${f.root}/g/source-phone.json`)!; const stale = entry.text!;
    const cleared = { ...f.value, epoch: 1, revision: 0, days: {} }; await f.store.writeContribution(cleared, f.value);
    entry.text = stale; expect(await f.store.listContributions("g")).toEqual([{ deviceId: "phone", value: null }]);
    await expect(f.store.writeContribution({ ...f.value, revision: 20 }, f.value)).rejects.toThrow("Obsolete");
  });
  it("never touches an invalid scope, conflicted frame or foreign marker", async () => {
    const f = fixture(); await expect(f.store.readContribution("../w", "phone")).rejects.toThrow();
    await f.store.writeContribution(f.value, null); const path = `${f.root}/g/source-phone.json`;
    f.entries.get(path)!.text = '{"format":"unknown"}';
    await expect(f.store.writeContribution(f.value, null)).rejects.toThrow();
    expect(f.entries.get(path)!.text).toBe('{"format":"unknown"}');
    f.add(`${f.root}/g/source-phone (conflict).json`, "{}");
    expect(await f.store.listContributions("g")).toEqual([{ deviceId: "phone", value: null }, { deviceId: "phone", value: null }]);
    f.marker.text = f.marker.text!.replace('"workspaceId":"w"', '"workspaceId":"other"');
    await expect(f.store.writeContribution({ ...f.value, deviceId: "desktop" }, null)).rejects.toThrow(); f.retire();
    await expect(f.store.readControl("g")).rejects.toThrow();
  });
});

describe("statistics migration ownership at dispatch", () => {
  it.each(["receipt-created", "source-reread", "marker-replaced", "receipt-before-delete"] as const)(
    "stops on same-path workspace change at %s and can finish under the original owner", async phase => {
      const f = fixture(), source = "ob-ebook-reading-stats/w", member = "g/source-phone.json";
      for (const path of ["ob-ebook-reading-stats", source, source + "/g"]) f.add(path);
      const wire = JSON.stringify({ format: "ob-ebook-stats-v1", workspaceId: "w", payload: f.value });
      const receipt = source + ".move.json", marker = f.marker.text!;
      f.add(source + "/" + member, wire);
      const { create, rename, read, delete: remove } = f.vault;
      let renamed = 0, removed = 0, sourceReads = 0, switched = false;
      function change() {
        switched = true;
        f.marker.text = JSON.stringify({ ...JSON.parse(marker), workspaceId: "other" });
      }
      f.vault.create = async (path, data, options) => {
        const node = await create.call(f.vault, path, data, options);
        if (phase === "receipt-created" && path === receipt) change();
        return node;
      };
      f.vault.read = async node => {
        const data = await read.call(f.vault, node);
        if (phase === "source-reread" && node.path === source + "/" + member && ++sourceReads === 2) change();
        if (phase === "receipt-before-delete" && node.path === receipt && renamed && !switched) change();
        if (phase === "marker-replaced" && node.path === f.marker.path && !switched) {
          switched = true;
          f.entries.set(f.marker.path, { ...f.marker, text: JSON.stringify({ ...JSON.parse(marker), workspaceId: "other" }) });
        }
        return data;
      };
      f.vault.rename = async (node, path) => { renamed++; await rename.call(f.vault, node, path); };
      f.vault.delete = async (node, force) => { removed++; await remove.call(f.vault, node, force); };
      const move = () => migrateLegacyReadingStats(f.vault, "w", "bookshelf", () => true);
      await expect(move()).rejects.toThrow("Reading library identity changed");
      expect(switched).toBe(true);
      const moved = phase === "receipt-before-delete";
      expect(renamed).toBe(moved ? 1 : 0); expect(removed).toBe(0);
      expect(f.entries.get((moved ? f.root : source) + "/" + member)?.text).toBe(wire);
      expect(f.entries.has(moved ? source : f.root)).toBe(false);
      expect(f.entries.has(receipt)).toBe(phase !== "marker-replaced");
      f.marker.text = marker;
      f.entries.set(f.marker.path, f.marker);
      f.vault.read = read; f.vault.create = create;
      await move();
      expect(renamed).toBe(1); expect(removed).toBe(1);
      expect(f.entries.get(f.root + "/" + member)?.text).toBe(wire);
      expect(() => assertLegacyStatsReady(f.vault, "w", "bookshelf")).not.toThrow();
    });
});
