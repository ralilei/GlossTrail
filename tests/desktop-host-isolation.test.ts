import type { DataAdapter } from "obsidian";
import { desktopModuleLoader } from "../src/desktop-host-modules";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chooseBackupFileTarget, probeBackupFileTargetCapability } from "../src/backup-file-target";
import { DesktopEmptyDirectoryRemoval } from "../src/data/desktop-empty-directory";
import { createDesktopWorkspaceInspection } from "../src/data/desktop-workspace-inspection";

const { platform } = vi.hoisted(() => ({ platform: { isDesktopApp: true, isDesktop: true } }));
vi.mock("obsidian", () => ({ Platform: platform }));

const moduleIds = ["node:path", "node:fs", "@electron/remote", "electron"] as const;
const suggestedName = "test-backup.zip";
const select = (view: Window, desktopApp = true) =>
  chooseBackupFileTarget({ view, desktopApp, suggestedName, signal: new AbortController().signal });

describe("desktop host module isolation", () => {
  beforeEach(() => { platform.isDesktopApp = true; platform.isDesktop = true; });

  it("does not read the Window loader on mobile even when a caller passes the desktop flag", async () => {
    platform.isDesktopApp = false;
    const getRequire = vi.fn(() => { throw new Error("Desktop loader access on mobile"); });
    const view = Object.defineProperty({}, "require", { get: getRequire }) as Window;
    const adapter = { getBasePath: vi.fn(() => "/vault"), getFullPath: vi.fn(path => `/vault/${path}`) };

    await expect(probeBackupFileTargetCapability({ view, desktopApp: true }))
      .resolves.toMatchObject({ capability: "unsupported", hasNativeDriver: false });
    await expect(select(view)).rejects.toMatchObject({ code: "unsupported" });
    expect(new DesktopEmptyDirectoryRemoval(adapter as unknown as DataAdapter, { desktopApp: true, view })
      .canInspectBookSourceFiles()).toBe(false);
    expect(createDesktopWorkspaceInspection(adapter, view, "Books")).toBeUndefined();
    expect(adapter.getBasePath).not.toHaveBeenCalled();
    expect(adapter.getFullPath).not.toHaveBeenCalled();
    expect(getRequire).not.toHaveBeenCalled();
  });

  it("keeps native modules available when the desktop app emulates the mobile layout", () => {
    platform.isDesktop = false;
    const load = vi.fn((id: string) => id);
    const loadModule = desktopModuleLoader({ require: load } as unknown as Window)!;
    expect(load).not.toHaveBeenCalled();
    for (const id of moduleIds) {
      expect(loadModule(id)).toBe(id);
    }
  });

  it("checks the desktop host again when a retained loader is invoked", () => {
    const load = vi.fn();
    const loadModule = desktopModuleLoader({ require: load } as unknown as Window)!;
    platform.isDesktopApp = false;
    for (const id of moduleIds) {
      expect(loadModule(id)).toBeUndefined();
    }
    expect(load).not.toHaveBeenCalled();
  });

  it("loads native filesystem and path only when the owning window requests them", () => {
    const owner = {} as Window;
    const path = { resolve: vi.fn() };
    const fs = { promises: {}, constants: {} };
    const load = vi.fn((name: string) => {
      if (name === "node:path") return path;
      if (name === "node:fs") return fs;
      throw new Error("Unexpected desktop module");
    });
    const getter = vi.fn(() => load);
    Object.defineProperty(owner, "require", { get: getter });
    const loadModule = desktopModuleLoader(owner)!;

    expect(load).not.toHaveBeenCalled();
    expect(loadModule("node:fs")).toBe(fs);
    expect(loadModule("node:path")).toBe(path);
    platform.isDesktopApp = false;
    expect(loadModule("node:fs")).toBeUndefined();
    expect(loadModule("node:path")).toBeUndefined();
    expect(getter).toHaveBeenCalledOnce();
    expect(load.mock.calls).toEqual([["node:fs"], ["node:path"]]);
    expect(load.mock.contexts).toEqual([owner, owner]);
  });

  it("keeps loaders local to each window and skips a previously usable window on mobile", async () => {
    const windows = [0, 1].map(() => {
      const dialog = { showSaveDialog: vi.fn(async () => ({ canceled: true })) };
      const load = vi.fn((id: string) => {
        if (id === "@electron/remote") return { dialog };
        if (id === "node:fs") return { promises: { open: vi.fn(), lstat: vi.fn() } };
        throw new Error("Unexpected module");
      });
      const getter = vi.fn(() => load);
      const view = Object.defineProperty({}, "require", { get: getter }) as Window;
      return { view, load, getter, dialog };
    });
    for (const { view } of windows) await expect(select(view)).resolves.toBeNull();
    platform.isDesktopApp = false;
    for (const { view, load, getter, dialog } of windows) {
      await expect(select(view)).rejects.toMatchObject({ code: "unsupported" });
      expect(getter).toHaveBeenCalledOnce();
      expect(load.mock.contexts).toEqual([view, view]);
      expect(dialog.showSaveDialog).toHaveBeenCalledOnce();
    }
  });

  it("preserves desktop window and dialog receivers, legacy fallback, and cancellation", async () => {
    const showSaveDialog = vi.fn(async () => ({ canceled: true }));
    const dialog = { showSaveDialog };
    const open = vi.fn();
    const getDirectory = vi.fn();
    const load = vi.fn(function (id: string) {
      if (id === "@electron/remote") throw Object.assign(new Error("Remote absent"), { code: "MODULE_NOT_FOUND" });
      if (id === "electron") return { remote: { dialog } };
      if (id === "node:fs") return { promises: { open, lstat: vi.fn() } };
      throw new Error("Unexpected desktop module");
    });
    const getRequire = vi.fn(() => load);
    const view = Object.defineProperty({ navigator: { storage: { getDirectory } } }, "require", { get: getRequire }) as unknown as Window;

    await expect(select(view)).resolves.toBeNull();
    expect(load.mock.calls).toEqual([["@electron/remote"], ["electron"], ["node:fs"]]);
    expect(load.mock.contexts).toEqual([view, view, view]);
    expect(getRequire).toHaveBeenCalledOnce();
    expect(showSaveDialog).toHaveBeenCalledOnce();
    expect(showSaveDialog.mock.contexts).toEqual([dialog]);
    expect(open).not.toHaveBeenCalled();
    expect(getDirectory).not.toHaveBeenCalled();
  });

  it("reports a browser picker without using it when the desktop driver is unavailable", async () => {
    const picker = vi.fn();
    const getRequire = vi.fn(() => undefined);
    const view = Object.defineProperty({ isSecureContext: true, showSaveFilePicker: picker }, "require", { get: getRequire }) as unknown as Window;

    await expect(probeBackupFileTargetCapability({ view, desktopApp: true }))
      .resolves.toMatchObject({ capability: "unsupported", hasSavePicker: true, hasNativeDriver: false });
    await expect(select(view)).rejects.toMatchObject({ code: "unsupported" });
    expect(picker).not.toHaveBeenCalled();
    expect(getRequire).toHaveBeenCalledTimes(2);
  });

  it("surfaces loader failures without another module or target when remote is present but fails", async () => {
    const failure = new Error("Electron remote initialization failed");
    const load = vi.fn(() => { throw failure; });
    const getDirectory = vi.fn();
    const view = { require: load, navigator: { storage: { getDirectory } } } as unknown as Window;

    await expect(select(view)).rejects.toMatchObject({ code: "failed", cause: failure });
    expect(load).toHaveBeenCalledExactlyOnceWith("@electron/remote");
    expect(getDirectory).not.toHaveBeenCalled();
  });
});
