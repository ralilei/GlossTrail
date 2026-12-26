import { afterEach, describe, expect, it, vi } from "vitest";
import { Platform, type App, type PluginManifest } from "obsidian";
import { GlossTrailPlugin } from "../src/main";

const configDirectory = ".obsidian-test/plugins/glosstrail";
const manifest = { id: "glosstrail", dir: configDirectory } as PluginManifest;

interface StoredConfiguration {
  settings: Record<string, unknown>;
  v3WorkspaceBinding?: { version: number; workspaceId: string; root: string };
  foreign?: Record<string, unknown>;
}

async function host(initial: StoredConfiguration) {
  let raw = JSON.stringify(initial);
  const read = vi.fn(async (path: string) => {
    expect(path).toBe(configDirectory + "/data.json");
    return raw;
  });
  const app = { vault: { adapter: { read } }, plugins: { plugins: {} as Record<string, unknown> } };
  const plugin = new GlossTrailPlugin(app as unknown as App, manifest);
  app.plugins.plugins["glosstrail"] = plugin;
  const write = vi.spyOn(plugin, "saveData").mockImplementation(async data => { raw = JSON.stringify(data); });
  await plugin.loadAll();
  return {
    plugin, read, write, owners: app.plugins.plugins,
    disk: (): StoredConfiguration => JSON.parse(raw),
    external: (data: StoredConfiguration) => { raw = JSON.stringify(data); },
    corrupt: () => { raw = '{"settings":'; },
  };
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

describe("Reader configuration persistence", () => {
  afterEach(() => vi.restoreAllMocks());

  it("uses a copied test-build configuration under the new ID without rebinding the existing library", async () => {
    const initial = {
      settings: { v3DataEnabled: true, maxLineCh: 0, dailyGoalMin: 25 },
      v3WorkspaceBinding: { version: 2, workspaceId: "library-A", root: "ob-ebook" },
      foreign: { untouched: true },
    };
    const config = await host(initial);
    expect(config.plugin._v3WorkspaceBinding).toMatchObject({ kind: "bound", root: "ob-ebook", workspaceId: "library-A" });
    expect(config.write).not.toHaveBeenCalled();
    await config.plugin.saveAll({ maxLineCh: 60 });
    expect(config.disk()).toEqual({ ...initial, settings: { ...initial.settings, maxLineCh: 60 } });
    expect(config.read.mock.calls.every(([path]) => path === configDirectory + "/data.json")).toBe(true);
  });

  it("refuses to write after external opt-out during a queued Reader save", async () => {
    const initial = { settings: { v3DataEnabled: true, maxLineCh: 0 } };
    const config = await host(initial);
    const gate = deferred();
    config.read.mockImplementationOnce(async () => {
      await gate.promise;
      return JSON.stringify(config.disk());
    });
    config.plugin.settings.maxLineCh = 60;
    const saving = config.plugin.saveAll();
    const rejected = expect(saving).rejects.toThrow("plugin-configuration-unavailable");
    await vi.waitFor(() => expect(config.read).toHaveBeenCalledTimes(2));
    config.external({ settings: { ...initial.settings, v3DataEnabled: false } });
    gate.release();
    await rejected;
    expect(config.disk().settings).toEqual({ v3DataEnabled: false, maxLineCh: 0 });
    expect(config.write).not.toHaveBeenCalled();
  });

  it("persists a width change without overwriting the external reading goal", async () => {
    const initial = { settings: { v3DataEnabled: true, dailyGoalMin: 27, maxLineCh: 0 }, foreign: { opaque: "old" } };
    const config = await host(initial);
    const fresh = { settings: { ...initial.settings, dailyGoalMin: 33, newPreference: true }, foreign: { opaque: "new" } };
    config.external(fresh);
    config.plugin.settings.maxLineCh = 60;
    await config.plugin.saveAll();
    expect(config.disk()).toEqual({ ...fresh, settings: { ...fresh.settings, maxLineCh: 60 } });
  });

  it("saves only the edited style in the captured device profile and reads it back after restart", async () => {
    const phone = Platform.isPhone;
    Object.assign(Platform, { isPhone: true });
    try {
      const initial = { settings: { fontSize: 20, perDevice: true, deviceProfiles: {
        phone: { fontSize: 21, lineHeight: 1.6 }, tablet: { fontSize: 26 }, desktop: { fontSize: 24 },
      } } };
      const config = await host(initial);
      expect(config.plugin.settings.fontSize).toBe(21);
      const fresh = { settings: { ...initial.settings, deviceProfiles: {
        phone: { fontSize: 21, lineHeight: 2.1, opaque: [1, 2] },
        tablet: { fontSize: 28 }, desktop: { fontSize: 24 }, future: { opaque: true },
      } } };
      config.external(fresh);
      config.plugin.settings.fontSize = 23;
      await config.plugin.saveAll({ fontSize: 23 });
      expect(config.disk()).toEqual({ settings: { ...fresh.settings, fontSize: 23, deviceProfiles: {
        ...fresh.settings.deviceProfiles, phone: { ...fresh.settings.deviceProfiles.phone, fontSize: 23 },
      } } });
      expect((await host(config.disk())).plugin.settings).toMatchObject({ fontSize: 23, lineHeight: 2.1 });
      Object.assign(Platform, { isPhone: false });
      expect((await host(config.disk())).plugin.settings.fontSize).toBe(24);
    } finally {
      Object.assign(Platform, { isPhone: phone });
    }
  });

  it("keeps paired theme changes and their undo local to the affected fields", async () => {
    const initial = { settings: { theme: "sepia", einkMode: false, dailyGoalMin: 27, maxLineCh: 0 } };
    const config = await host(initial);
    const eink = { theme: "eink", einkMode: true };
    Object.assign(config.plugin.settings, eink);
    await config.plugin.saveAll(eink);
    expect(config.disk().settings).toEqual({ ...initial.settings, ...eink });
    const external = { ...config.disk().settings, dailyGoalMin: 33, maxLineCh: 70 };
    config.external({ settings: external });
    const undo = { theme: "sepia", einkMode: false };
    Object.assign(config.plugin.settings, undo);
    await config.plugin.saveAll(undo);
    expect(config.disk().settings).toEqual({ ...external, ...undo });
  });

  it("retries the captured patch when an SDK write resolves without updating the file", async () => {
    const config = await host({ settings: { maxLineCh: 0 } });
    const patch = { maxLineCh: 60 };
    Object.assign(config.plugin.settings, patch);
    config.write.mockResolvedValueOnce(undefined);
    await expect(config.plugin.saveAll(patch)).rejects.toThrow("plugin-configuration-write-unconfirmed");
    expect(config.disk().settings).toEqual({ maxLineCh: 0 });
    config.external({ settings: { maxLineCh: 0, dailyGoalMin: 33 } });
    await config.plugin.saveAll(patch);
    expect(config.disk().settings).toEqual({ maxLineCh: 60, dailyGoalMin: 33 });
  });

  it("does not let a second queued Reader action reapply the previous patch", async () => {
    const config = await host({ settings: { maxLineCh: 0, fontSize: 20 } });
    const firstWrite = deferred();
    const finished = { settings: { maxLineCh: 60, fontSize: 20 } };
    config.write.mockImplementationOnce(async () => {
      await firstWrite.promise;
      config.external(finished);
    });
    let externalWidth = false;
    config.read.mockImplementation(async () => {
      const data = config.disk();
      if (data.settings.maxLineCh === 60) {
        if (externalWidth) data.settings.maxLineCh = 90;
        externalWidth = true;
        config.external(data);
      }
      return JSON.stringify(data);
    });
    const width = config.plugin.saveAll({ maxLineCh: 60 });
    try {
      await vi.waitFor(() => expect(config.write).toHaveBeenCalledTimes(1));
      const size = config.plugin.saveAll({ fontSize: 25 });
      expect(config.write).toHaveBeenCalledTimes(1);
      firstWrite.release();
      await Promise.all([width, size]);
      expect(config.disk().settings).toEqual({ maxLineCh: 90, fontSize: 25 });
    } finally {
      firstWrite.release();
    }
  });

  it("refuses the patch when fresh configuration is corrupt or belongs to another workspace", async () => {
    const initial = { settings: { maxLineCh: 0 }, v3WorkspaceBinding: { version: 2, workspaceId: "library-A", root: "ob-ebook" } };
    const config = await host(initial);
    config.corrupt();
    await expect(config.plugin.saveAll({ maxLineCh: 60 })).rejects.toThrow("invalid-plugin-configuration");
    const rebound = { ...initial, v3WorkspaceBinding: { ...initial.v3WorkspaceBinding, workspaceId: "library-B" } };
    config.external(rebound);
    await expect(config.plugin.saveAll({ maxLineCh: 60 })).rejects.toThrow("workspace-binding-changed");
    expect(config.write).not.toHaveBeenCalled();
    expect(config.disk()).toEqual(rebound);
  });

  it("refuses a queued patch after an instance is replaced during the read", async () => {
    const config = await host({ settings: { maxLineCh: 0 } });
    const gate = deferred();
    config.read.mockImplementationOnce(async () => {
      await gate.promise;
      return JSON.stringify(config.disk());
    });
    const saving = config.plugin.saveAll({ maxLineCh: 60 });
    const rejected = expect(saving).rejects.toThrow("plugin-disposed");
    await vi.waitFor(() => expect(config.read).toHaveBeenCalledTimes(2));
    config.owners["glosstrail"] = {};
    gate.release();
    await rejected;
    expect(config.write).not.toHaveBeenCalled();
  });

  it("leaves a malformed device profile untouched by a Reader style write", async () => {
    const initial = { settings: { fontSize: 20, perDevice: true, deviceProfiles: { desktop: { fontSize: 24 } } } };
    const config = await host(initial);
    const fresh = { settings: { ...initial.settings, deviceProfiles: { desktop: ["opaque-value"] } } };
    config.external(fresh);
    await expect(config.plugin.saveAll({ fontSize: 25 })).rejects.toThrow("invalid-device-profile");
    expect(config.write).not.toHaveBeenCalled();
    expect(config.disk()).toEqual(fresh);
  });

  it("does not confirm an already-dispatched save through a replacement instance", async () => {
    const initial = { settings: { maxLineCh: 0 } };
    const config = await host(initial);
    const gate = deferred();
    config.write.mockImplementationOnce(async data => {
      await gate.promise;
      config.external(data as StoredConfiguration);
    });
    const rejected = expect(config.plugin.saveAll({ maxLineCh: 60 })).rejects.toThrow("plugin-disposed");
    try {
      await vi.waitFor(() => expect(config.write).toHaveBeenCalledOnce());
      config.owners["glosstrail"] = {};
    } finally {
      gate.release();
    }
    await rejected;
    expect(config.read).toHaveBeenCalledTimes(2); // Startup and admission only.
    expect(config.disk().settings).toEqual({ maxLineCh: 60 }); // A dispatched write may finish.
  });
});
