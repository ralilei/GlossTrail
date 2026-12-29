import { Platform } from "obsidian";

/** Lazy platform modules for the requesting Obsidian window, including popouts. */
export function desktopHostModules(view: Window) {
  if (Platform.isDesktopApp) {
    const load = (view as Window & { require?: (id: string) => unknown }).require;
    if (typeof load !== "function") return undefined;
    // A caller can retain these lazy loaders across changes of host context.
    const require = (id: string) => Platform.isDesktopApp ? load.call(view, id) : undefined;
    return {
      path: () => require("node:path"),
      fs: () => require("node:fs") as { promises: unknown; constants: Record<string, number> } | undefined,
      electronRemote: () => require("@electron/remote"),
      electron: () => require("electron"),
    };
  }
  return undefined;
}
