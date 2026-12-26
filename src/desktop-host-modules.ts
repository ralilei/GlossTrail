import { Platform } from "obsidian";

/** Lazy platform modules for the requesting Obsidian window, including popouts. */
export function desktopHostModules(view: Window) {
  if (Platform.isDesktopApp) {
    const load = (view as Window & { require?: (id: string) => unknown }).require;
    if (typeof load !== "function") return undefined;
    const require = load.bind(view);
    return {
      fsPromises: () => require("node:fs/promises"),
      path: () => require("node:path"),
      fs: () => require("node:fs"),
      electronRemote: () => require("@electron/remote"),
      electron: () => require("electron"),
    };
  }
  return undefined;
}
