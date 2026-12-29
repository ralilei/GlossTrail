import { Platform } from "obsidian";

type DesktopFileSystem = { promises: unknown; constants: Record<string, number> };

/** Lazy platform modules for the requesting Obsidian window, including popouts. */
export function desktopHostModules(view: Window) {
  if (!Platform.isDesktopApp) return undefined;
  const load = (view as Window & { require?: (id: string) => unknown }).require;
  if (typeof load !== "function") return undefined;

  const require = load.bind(view);
  // Keep the platform check at each call. A caller can retain these loaders.
  return {
    path: () => Platform.isDesktopApp ? require("node:path") : undefined,
    fs: () => Platform.isDesktopApp ? require("node:fs") as DesktopFileSystem : undefined,
    electronRemote: () => Platform.isDesktopApp ? require("@electron/remote") : undefined,
    electron: () => Platform.isDesktopApp ? require("electron") : undefined,
  };
}
