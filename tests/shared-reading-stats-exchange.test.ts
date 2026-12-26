import { afterEach, describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { obsidianSharedStatsPorts } from "../src/data/obsidian-shared-reading-stats";
import { localReadingDayKey, type LocalReadingStatsData, type LocalReadingStatsOwnership } from "../src/data/local-reading-stats";
import type { LocalReadingStatsApiVersionGuard } from "../src/data/obsidian-local-reading-stats";
import { createSharedReadingStats, type SharedReadingStats } from "../src/data/shared-reading-stats";
import { readingStatsArtifactRoot } from "../src/data/reading-stats-artifact";

const WORKSPACE_ID = "shared-workspace";
const WORKSPACE_KEY = "shared-workspace";
const LIBRARY_ROOT = "bookshelf";
const NOW = new Date(2026, 11, 4, 12, 0, 0, 0);
const TODAY = localReadingDayKey(NOW);
const YESTERDAY_DATE = new Date(NOW);
YESTERDAY_DATE.setDate(YESTERDAY_DATE.getDate() - 1);
const YESTERDAY = localReadingDayKey(YESTERDAY_DATE);
const supportedHost: LocalReadingStatsApiVersionGuard = version => version === "1.8.7";

type VaultNode = {
  path: string;
  name: string;
  children?: VaultNode[];
  extension?: string;
  stat?: { size: number };
  text?: string;
};

type FakeVault = ReturnType<typeof fakeVault>;
const touchedLocalStorageKeys = new Set<string>();
const activeInstances: SharedReadingStats[] = [];
let profileSequence = 0;

afterEach(async () => {
  await Promise.all(activeInstances.splice(0).map(instance => instance.dispose()));
  for (const key of touchedLocalStorageKeys) window.localStorage.removeItem(key);
  touchedLocalStorageKeys.clear();
});

function fakeVault() {
  const entries = new Map<string, VaultNode>();
  const unreadable = new Set<string>();

  function ensureFolder(path: string): VaultNode {
    const present = entries.get(path);
    if (present) {
      if (!present.children) throw new Error(`Not a folder: ${path}`);
      return present;
    }
    const separator = path.lastIndexOf("/");
    const parent = separator < 0 ? undefined : ensureFolder(path.slice(0, separator));
    const node: VaultNode = { path, name: path.slice(separator + 1), children: [] };
    entries.set(path, node);
    parent?.children?.push(node);
    return node;
  }

  function addFile(path: string, text: string): VaultNode {
    if (entries.has(path)) throw new Error(`Path already exists: ${path}`);
    const separator = path.lastIndexOf("/");
    const parent = ensureFolder(path.slice(0, separator));
    const node: VaultNode = { path, name: path.slice(separator + 1), extension: "json", text,
      stat: { size: new TextEncoder().encode(text).byteLength } };
    entries.set(path, node);
    parent.children!.push(node);
    return node;
  }

  function writeBytes(path: string, bytes: Uint8Array): void {
    const text = new TextDecoder().decode(bytes);
    const existing = entries.get(path);
    if (!existing) {
      addFile(path, text);
      return;
    }
    if (existing.children) throw new Error(`Cannot replace folder with file: ${path}`);
    existing.text = text;
    existing.stat = { size: bytes.byteLength };
  }

  const marker = JSON.stringify({ schemaVersion: 3, bookNoteOwnership: "markdown-id-v1", kind: "ob-ebook-workspace",
    dataModel: "ob-ebook-v3", workspaceId: WORKSPACE_ID, createdAt: "2026-12-04T00:00:00.000Z" });
  addFile(`${LIBRARY_ROOT}/workspace/workspace.json`, marker);

  const vault = {
    getAbstractFileByPath(path: string) { return entries.get(path) ?? null; },
    async read(node: VaultNode) {
      if (unreadable.has(node.path)) throw new Error(`Simulated unreadable Vault file: ${node.path}`);
      if (node.text === undefined) throw new Error(`Not a file: ${node.path}`);
      return node.text;
    },
    async create(path: string, text: string) { return addFile(path, text); },
    async createFolder(path: string) { return ensureFolder(path); },
    async process(node: VaultNode, update: (old: string) => string) {
      if (node.text === undefined) throw new Error(`Not a file: ${node.path}`);
      node.text = update(node.text);
      node.stat = { size: new TextEncoder().encode(node.text).byteLength };
    },
  };

  return {
    vault,
    unreadable,
    filePaths(prefix: string) {
      return [...entries.values()].filter(node => node.text !== undefined && node.path.startsWith(prefix)).map(node => node.path);
    },
    bytes(path: string) {
      const text = entries.get(path)?.text;
      return text === undefined ? null : new TextEncoder().encode(text);
    },
    writeBytes,
    text(path: string) { return entries.get(path)?.text ?? null; },
  };
}

function device(deviceId: string, todaySeconds: number) {
  const localVault = fakeVault();
  const appId = `stats-test-profile-${deviceId}-${++profileSequence}`;
  const localStorageKey = `${appId}-ob-ebook:shared-reading-stats:v1:${WORKSPACE_ID}:${LIBRARY_ROOT}`;
  let held = false;
  let nextIdentity = 0;
  let local: LocalReadingStatsData = {
    schemaVersion: 2,
    workspaceKey: WORKSPACE_KEY,
    deviceScope: deviceId,
    epoch: 0,
    revision: 0,
    days: { [YESTERDAY]: 600, [TODAY]: todaySeconds },
    goal: { currentGoalMinutes: 30, revision: 0, changes: [{ date: TODAY, minutes: 30 }] },
  };
  let now = new Date(NOW);
  const ownership: LocalReadingStatsOwnership = {
    async acquire() {
      if (held) return null;
      held = true;
      return () => { held = false; };
    },
  };
  const app = {
    appId,
    vault: localVault.vault,
    loadLocalStorage(key: string) {
      const raw = window.localStorage.getItem(`${appId}-${key}`);
      if (raw === null) return null;
      try { return JSON.parse(raw) as unknown; } catch { return null; }
    },
    saveLocalStorage(key: string, value: unknown) {
      const storageKey = `${appId}-${key}`;
      if (value) {
        window.localStorage.setItem(storageKey, JSON.stringify(value));
        touchedLocalStorageKeys.add(storageKey);
      } else {
        window.localStorage.removeItem(storageKey);
      }
    },
  } as unknown as Pick<App, "vault" | "loadLocalStorage" | "saveLocalStorage"> & { appId: string };
  const ports = obsidianSharedStatsPorts(app, WORKSPACE_ID, LIBRARY_ROOT, () => true, supportedHost);

  function newInstance() {
    const instance = createSharedReadingStats({
      workspaceKey: WORKSPACE_KEY,
      store: ports.store,
      localStore: ports.localStore,
      ownership,
      readLocal: () => structuredClone(local),
      now: () => new Date(now),
      newId: () => `${deviceId}-identity-${++nextIdentity}`,
    });
    activeInstances.push(instance);
    return instance;
  }

  let current = newInstance();
  return {
    app,
    vault: localVault,
    ports,
    localStorageKey,
    get stats() { return current; },
    setToday(seconds: number, revision: number) {
      local = { ...local, revision, days: { ...local.days, [TODAY]: seconds } };
    },
    setDays(days: Record<string, number>, revision = local.revision + 1) { local = { ...local, revision, days: { ...days } }; },
    moveTo(day: string) { now = new Date(`${day}T12:00:00`); },
    clearRecorder() { local = { ...local, epoch: local.epoch + 1, revision: 0, days: {} }; },
    restart: async () => {
      await current.dispose();
      current = newInstance();
      return current;
    },
  };
}

function exchangePrefix() { return `${readingStatsArtifactRoot(LIBRARY_ROOT)}/`; }
function lanePath(root: string, groupId: string, deviceId: string) {
  return `${root}/${groupId}/source-${deviceId}.json`;
}
function transferFile(source: FakeVault, target: FakeVault, path: string): Uint8Array {
  const bytes = source.bytes(path);
  if (!bytes) throw new Error(`Missing transfer source: ${path}`);
  const copied = bytes.slice();
  target.writeBytes(path, copied);
  return copied;
}
function transferExchangeFiles(source: FakeVault, target: FakeVault): string[] {
  const paths = source.filePaths(exchangePrefix()).sort();
  for (const path of paths) transferFile(source, target, path);
  return paths;
}
function payloadAt(vault: FakeVault, path: string): Record<string, unknown> {
  const text = vault.text(path);
  if (!text) throw new Error(`Missing shared-statistics wire: ${path}`);
  return JSON.parse(text).payload as Record<string, unknown>;
}
function todayTotal(view: SharedReadingStats["snapshot"] extends () => infer V ? V : never): number {
  return view.data?.days[TODAY] ?? 0;
}

async function linkedDevices() {
  const phone = device("phone", 30);
  const laptop = device("laptop", 60);
  expect(phone.vault).not.toBe(laptop.vault);
  expect(await phone.stats.enableSync()).toBe(true);
  const control = phone.stats.snapshot().control!;
  const groupId = control.groupId;
  const phoneLane = lanePath(phone.ports.root, groupId, "phone");
  expect(payloadAt(phone.vault, phoneLane).days).toEqual({ [TODAY]: 30 });

  transferExchangeFiles(phone.vault, laptop.vault);
  expect(await laptop.stats.enableSync()).toBe(true);
  const laptopLane = lanePath(laptop.ports.root, groupId, "laptop");
  expect(payloadAt(laptop.vault, laptopLane).days).toEqual({ [TODAY]: 60 });
  transferExchangeFiles(laptop.vault, phone.vault);
  const phoneView = await phone.stats.refresh();
  expect(todayTotal(phoneView)).toBe(90);
  expect(todayTotal(laptop.stats.snapshot())).toBe(90);
  expect(phoneView.data?.days).not.toHaveProperty(YESTERDAY);
  expect(laptop.stats.snapshot().data?.days).not.toHaveProperty(YESTERDAY);
  expect(window.localStorage.getItem(phone.localStorageKey)).not.toBeNull();
  expect(window.localStorage.getItem(laptop.localStorageKey)).not.toBeNull();
  expect(phone.localStorageKey).not.toBe(laptop.localStorageKey);
  return { phone, laptop, groupId, phoneLane, laptopLane };
}

describe("shared reading statistics Vault exchange", () => {
  it("binds two offline first-time installations without shared setup, then reopens the same totals", async () => {
    const a = device("desk", 1799), b = device("phone", 1);
    await Promise.all([a.stats.initialize(), b.stats.initialize()]);
    expect([a, b].every(d => d.vault.filePaths(exchangePrefix()).length === 0)).toBe(true);
    expect(await Promise.all([a.stats.enableSync(), b.stats.enableSync()])).toEqual([true, true]);
    expect(a.stats.snapshot().control?.groupId).toBe(b.stats.snapshot().control?.groupId);
    const filesA = a.vault.filePaths(exchangePrefix()), filesB = b.vault.filePaths(exchangePrefix());
    // Neither client should overwrite a different bootstrap value at the same path.
    for (const p of filesA.filter(p => filesB.includes(p))) expect(a.vault.bytes(p)).toEqual(b.vault.bytes(p));
    for (const p of filesB.slice().reverse()) transferFile(b.vault, a.vault, p);
    for (const p of filesA) transferFile(a.vault, b.vault, p);
    for (const d of [a, b]) {
      const combined = await d.stats.refresh(); expect(combined.error).toBeUndefined();
      expect(combined.data?.days).toEqual({ [TODAY]: 1800 });
      await d.restart(); expect((await d.stats.initialize()).data?.days).toEqual({ [TODAY]: 1800 });
    }
    expect(a.stats.snapshot().control).toEqual(b.stats.snapshot().control);
    expect(await b.stats.pause()).toBe(true); b.setToday(11, 1);
    expect(await b.stats.enableSync()).toBe(true); expect(todayTotal(b.stats.snapshot())).toBe(1810);
  });

  it("merges offline device totals and ignores replayed or out-of-order file bytes", async () => {
    const { phone, laptop, groupId, phoneLane, laptopLane } = await linkedDevices();

    // Each device checkpoints against its own local source while neither Vault has the other's update.
    phone.setToday(270, 1);
    expect(await phone.stats.checkpoint()).toBe(true);
    const olderPhoneBytes = phone.vault.bytes(phoneLane)!;
    phone.setToday(300, 2);
    expect(await phone.stats.checkpoint()).toBe(true);
    const newestPhoneBytes = phone.vault.bytes(phoneLane)!;

    laptop.setToday(150, 1);
    expect(await laptop.stats.checkpoint()).toBe(true);
    expect(todayTotal(phone.stats.snapshot())).toBe(360); // phone 300 plus the cached laptop 60
    expect(todayTotal(laptop.stats.snapshot())).toBe(180); // laptop 150 plus the cached phone 30

    // Cross-copy each writer's changed canonical lane bytes after both offline checkpoints complete.
    transferFile(phone.vault, laptop.vault, phoneLane);
    transferFile(laptop.vault, phone.vault, laptopLane);
    expect(todayTotal(await phone.stats.refresh())).toBe(450);
    expect(todayTotal(await laptop.stats.refresh())).toBe(450);

    // Replaying an older whole-file snapshot cannot roll the cached source back; replay is idempotent.
    laptop.vault.writeBytes(phoneLane, olderPhoneBytes.slice());
    expect(todayTotal(await laptop.stats.refresh())).toBe(450);
    laptop.vault.writeBytes(phoneLane, olderPhoneBytes.slice());
    expect(todayTotal(await laptop.stats.refresh())).toBe(450);
    laptop.vault.writeBytes(phoneLane, newestPhoneBytes.slice());
    expect(todayTotal(await laptop.stats.refresh())).toBe(450);

    // The real Obsidian adapter returns an unreadable lane as unverified, not as confirmed absence.
    laptop.vault.unreadable.add(phoneLane);
    const partial = await laptop.stats.refresh();
    expect(partial).toMatchObject({ status: "active", cached: true, error: "One or more shared statistics files could not be verified" });
    expect(todayTotal(partial)).toBe(450);
    laptop.vault.unreadable.delete(phoneLane);
    const recovered = await laptop.stats.refresh();
    expect(recovered.error).toBeUndefined();
    expect(recovered.cached).toBe(false);
    expect(todayTotal(recovered)).toBe(450);
    expect(payloadAt(laptop.vault, phoneLane).groupId).toBe(groupId);
  });

  it("exchanges and restarts all explicitly authorized history and more than ninety-one goal changes", async () => {
    const historicalDays: Record<string, number> = {}, oldest = new Date(NOW);
    for (let index = 1; index <= 121; index++) {
      const date = new Date(oldest); date.setDate(date.getDate() - index);
      historicalDays[localReadingDayKey(date)] = index;
    }
    historicalDays[YESTERDAY] = 600; // Match the exchange fixture's pre-existing yesterday bucket.
    const defaultDevice = device("history-default", 20);
    defaultDevice.setDays({ ...historicalDays, [TODAY]: 20 }, 1);
    expect(await defaultDevice.stats.enableSync()).toBe(true);
    const defaultLane = lanePath(defaultDevice.ports.root, defaultDevice.stats.snapshot().control!.groupId, "history-default");
    expect(payloadAt(defaultDevice.vault, defaultLane).days).toEqual({ [TODAY]: 20 });
    await defaultDevice.restart();
    expect((await defaultDevice.stats.initialize()).data?.days).toEqual({ [TODAY]: 20 });

    const phone = device("history-phone", 30), laptop = device("history-laptop", 60);
    phone.setDays({ ...historicalDays, [YESTERDAY]: 600, [TODAY]: 30 }, 1);
    laptop.setDays({ [TODAY]: 60 }, 1);

    expect(await phone.stats.create({ includeHistory: true })).toBe(true);
    const groupId = phone.stats.snapshot().control!.groupId;
    const phoneLane = lanePath(phone.ports.root, groupId, "history-phone");
    expect(Object.keys(payloadAt(phone.vault, phoneLane).days as object)).toHaveLength(122);
    transferExchangeFiles(phone.vault, laptop.vault);
    expect(await laptop.stats.join({ groupId, includeHistory: true })).toBe(true);
    const laptopLane = lanePath(laptop.ports.root, groupId, "history-laptop");
    expect(payloadAt(laptop.vault, laptopLane).days).toEqual({ [TODAY]: 60 });
    transferExchangeFiles(laptop.vault, phone.vault);
    expect((await phone.stats.refresh()).data?.days).toMatchObject(historicalDays);
    expect(Object.keys(phone.stats.snapshot().data!.days)).toHaveLength(122);

    const goalDate = new Date(NOW);
    for (let index = 1; index <= 100; index++) {
      goalDate.setDate(goalDate.getDate() + 1);
      phone.moveTo(localReadingDayKey(goalDate));
      expect((await phone.stats.saveGoal(30 + index, phone.stats.snapshot().goalEdit!)).status).toBe("saved");
    }
    expect(phone.stats.snapshot().control?.goal.changes).toHaveLength(101);
    transferExchangeFiles(phone.vault, laptop.vault);
    expect((await laptop.stats.refresh()).control?.goal.changes).toHaveLength(101);
    expect(Object.keys(laptop.stats.snapshot().data!.days)).toHaveLength(122);

    await phone.restart(); await laptop.restart();
    expect((await phone.stats.initialize()).data?.days).toMatchObject(historicalDays);
    expect((await laptop.stats.initialize()).control?.goal.changes).toHaveLength(101);
    expect(Object.keys(laptop.stats.snapshot().data!.days)).toHaveLength(122);
  });

  it("persists a higher clear epoch across cold start and does not revive a stale remote lane", async () => {
    const { phone, laptop, groupId, phoneLane, laptopLane } = await linkedDevices();
    phone.setToday(130, 1);
    expect(await phone.stats.checkpoint()).toBe(true);
    laptop.setToday(140, 1);
    expect(await laptop.stats.checkpoint()).toBe(true);
    transferFile(phone.vault, laptop.vault, phoneLane);
    transferFile(laptop.vault, phone.vault, laptopLane);
    expect(todayTotal(await phone.stats.refresh())).toBe(270);
    expect(todayTotal(await laptop.stats.refresh())).toBe(270);

    const stalePhoneBytes = phone.vault.bytes(phoneLane)!;
    const stalePayload = payloadAt(phone.vault, phoneLane);
    phone.clearRecorder();
    expect(await phone.stats.checkpoint()).toBe(true);
    const clearedPayload = payloadAt(phone.vault, phoneLane);
    expect(clearedPayload.epoch).toBeGreaterThan(stalePayload.epoch as number);
    expect(clearedPayload.days).toEqual({});

    // A mobile provider may deliver the duration-free fence before replacing the canonical lane.
    const fence = phone.vault.filePaths(exchangePrefix()).find(path => path.includes("/epoch-"))!;
    transferFile(phone.vault, laptop.vault, fence);
    expect(todayTotal(await laptop.stats.refresh())).toBe(140);
    await laptop.restart(); expect(todayTotal(await laptop.stats.initialize())).toBe(140);
    transferFile(phone.vault, laptop.vault, phoneLane);
    expect(todayTotal(await laptop.stats.refresh())).toBe(140);
    expect(payloadAt(laptop.vault, phoneLane).epoch).toBe(clearedPayload.epoch);

    // Reload from the second device's actual App localStorage cache, then replay the old Vault bytes.
    await laptop.restart();
    expect(todayTotal(await laptop.stats.initialize())).toBe(140);
    laptop.vault.writeBytes(phoneLane, stalePhoneBytes.slice());
    expect(todayTotal(await laptop.stats.refresh())).toBe(140);
    expect(laptop.stats.snapshot().data?.days).not.toHaveProperty(YESTERDAY);

    // Re-delivering the current tombstone restores the transport file without changing the aggregate.
    transferFile(phone.vault, laptop.vault, phoneLane);
    expect(todayTotal(await laptop.stats.refresh())).toBe(140);
    expect(payloadAt(laptop.vault, phoneLane).epoch).toBe(clearedPayload.epoch);
  });
});
