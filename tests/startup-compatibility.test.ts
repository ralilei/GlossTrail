import { describe, expect, it, vi } from "vitest";
import type { App, PluginManifest } from "obsidian";
import { GlossTrailPlugin } from "../src/main";
import { loadHomeLibraryPreferences, saveHomeLibraryPreferences } from "../src/home-library-host";

function workspaceWithoutReveal() {
  type Leaf = { view: { plugin: GlossTrailPlugin }; setViewState: ReturnType<typeof vi.fn> };
  const leaves: Leaf[] = [];
  const workspace = {
    activeLeaf: null as Leaf | null,
    getLeavesOfType: vi.fn(() => leaves),
    setActiveLeaf: vi.fn<(leaf: Leaf, options: { focus: boolean }) => void>(),
    getLeaf: vi.fn<() => Leaf>(),
    revealLeaf: undefined as ((leaf: Leaf) => Promise<void>) | undefined,
  };
  const plugin = new GlossTrailPlugin({ workspace } as unknown as App, { id: "glosstrail" } as PluginManifest);
  workspace.setActiveLeaf.mockImplementation(leaf => { workspace.activeLeaf = leaf; });
  workspace.getLeaf.mockImplementation(() => {
    const leaf: Leaf = { view: { plugin }, setViewState: vi.fn(async () => { leaves.push(leaf); }) };
    return leaf;
  });
  return { plugin, workspace, leaves };
}

describe("Library startup on older hosts", () => {
  it.each(["enabled", "loaded", "during-load"])("refuses a simultaneous previous plugin (%s)", async phase => {
    const { plugin, workspace } = workspaceWithoutReveal();
    const enabledPlugins = new Set<string>();
    const plugins: Record<string, unknown> = { glosstrail: plugin };
    Object.assign(plugin.app, { plugins: { enabledPlugins, plugins } });
    if (phase === "enabled") enabledPlugins.add("ob-ebook");
    if (phase === "loaded") plugins["ob-ebook"] = {};
    const load = vi.spyOn(plugin, "loadAll").mockImplementation(async () => {
      plugins["ob-ebook"] = {};
    });
    const save = vi.spyOn(plugin, "saveData");
    await expect(plugin.onload()).rejects.toThrow(/ob-ebook/);
    expect(load).toHaveBeenCalledTimes(phase === "during-load" ? 1 : 0);
    expect(save).not.toHaveBeenCalled();
    expect(workspace.getLeaf).not.toHaveBeenCalled();
    expect(plugin._libraryRibbonEl).toBeNull();
  });

  it("activates the registered Library leaf when the reveal API is absent, including after returning to an existing leaf", async () => {
    const { plugin, workspace, leaves } = workspaceWithoutReveal();
    await plugin.openLibrary();
    const [library] = leaves;
    expect(library?.setViewState).toHaveBeenCalledWith({ type: "ob-ebook-library", active: true });
    expect(workspace.setActiveLeaf).toHaveBeenCalledExactlyOnceWith(library, { focus: true });
    workspace.activeLeaf = null;
    workspace.setActiveLeaf.mockClear();
    await plugin.openLibrary(false, { homeAtTop: true });
    expect(workspace.getLeaf).toHaveBeenCalledOnce();
    expect(workspace.setActiveLeaf).toHaveBeenCalledExactlyOnceWith(library, { focus: true });
  });

  it("does not substitute activation after a supported reveal rejects", async () => {
    const { plugin, workspace, leaves } = workspaceWithoutReveal();
    workspace.revealLeaf = vi.fn(async () => { throw new Error("fixture reveal failed"); });
    await expect(plugin.openLibrary()).rejects.toThrow("fixture reveal failed");
    expect(workspace.revealLeaf).toHaveBeenCalledExactlyOnceWith(leaves[0]);
    expect(workspace.setActiveLeaf).not.toHaveBeenCalled();
  });

  it("isolates preferences by app and workspace when the host KV pair is absent", () => {
    const app = { saveLocalStorage: vi.fn() }, other = {};
    expect(loadHomeLibraryPreferences(app, "library-a")).toEqual({ mode: "list", sort: "recent" });
    saveHomeLibraryPreferences(app, "library-a", { mode: "grid", sort: "title" });
    expect(loadHomeLibraryPreferences(app, "library-a")).toEqual({ mode: "grid", sort: "title" });
    expect(loadHomeLibraryPreferences(app, "library-b")).toEqual({ mode: "list", sort: "recent" });
    expect(loadHomeLibraryPreferences(other, "library-a")).toEqual({ mode: "list", sort: "recent" });
    expect(app.saveLocalStorage).not.toHaveBeenCalled();
  });

  it("retains storage errors when both scoped KV operations are present", () => {
    const app = { loadLocalStorage: vi.fn(() => { throw new Error("fixture load error"); }),
      saveLocalStorage: vi.fn(() => { throw new Error("fixture save error"); }) };
    expect(() => loadHomeLibraryPreferences(app, "library-a")).toThrow("fixture load error");
    expect(() => saveHomeLibraryPreferences(app, "library-a", { mode: "grid", sort: "title" })).toThrow("fixture save error");
  });
});
