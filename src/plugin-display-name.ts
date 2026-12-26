import { uiText } from "./i18n";

export interface PluginDisplayOwner {
  readonly manifest?: {
    readonly name?: unknown;
  } | null;
}

/** Localize our own brand while respecting custom host names. */
export function getPluginDisplayName(
  plugin: PluginDisplayOwner | null | undefined,
  fallback: string,
): string {
  const name = plugin?.manifest?.name;
  const displayName = typeof name === "string" ? name.trim() : "";
  return displayName === "GlossTrail" ? uiText("GlossTrail") : displayName || fallback;
}
