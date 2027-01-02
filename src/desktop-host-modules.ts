import { Platform } from "obsidian";

type DesktopModules = {
  "node:path": unknown;
  "node:fs": { promises: unknown; constants: Record<string, number> };
  "@electron/remote": unknown;
  electron: unknown;
};

/** Lazy platform modules for the requesting Obsidian window, including popouts. */
export function desktopModuleLoader(view: Window) {
  if (!Platform.isDesktopApp) return undefined;
  const load = (view as Window & { require?: (id: string) => unknown }).require;
  if (typeof load !== "function") return undefined;

  const require = load.bind(view);
  // A retained loader may outlive its host. Mobile layout alone does not
  // disable filesystem access in the Electron app.
  return <K extends keyof DesktopModules>(id: K): DesktopModules[K] | undefined => {
    if (Platform.isDesktopApp) return require(id) as DesktopModules[K];
  };
}
