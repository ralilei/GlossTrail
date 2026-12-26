import { Platform } from "obsidian";
import type {
  DeviceProfileSnapshot, DeviceProfileValues, ReaderFontFamily, ReaderLayoutSettings,
  ReaderThemeMode, ReaderThemePalette,
} from "../cleanroom-contracts/reader-layout";
import { READER_FONT_FAMILIES, READER_RECOMMENDED_STYLE } from "../reader-settings";

// Paper, ink and controls are separate roles. Auto follows the active Obsidian theme.
const themes: Readonly<Record<ReaderThemeMode, ReaderThemePalette>> = Object.freeze({
  auto: {
    text: "var(--text-normal)", muted: "var(--text-muted)", accent: "var(--interactive-accent)",
    bg: "var(--background-primary)", ui: "var(--background-secondary)", border: "var(--background-modifier-border)",
  },
  light: {
    text: "#203537", muted: "#516768", accent: "#00695d",
    bg: "#fbfcf9", ui: "#eef4f1", border: "#c6d7d1",
  },
  dark: {
    text: "#e1eae9", muted: "#a2b6b4", accent: "#70d6bc",
    bg: "#142025", ui: "#1e2c31", border: "#40565b",
  },
  sepia: {
    text: "#403022", muted: "#705b40", accent: "#89442e",
    bg: "#f8efdc", ui: "#f1e3cb", border: "#cebb9c",
  },
  eink: {
    text: "#000000", muted: "#444444", accent: "#000000",
    bg: "#ffffff", ui: "#ffffff", border: "#000000",
  },
});
for (const palette of Object.values(themes)) Object.freeze(palette);

export const fontStacks: Readonly<Record<ReaderFontFamily, string>> = Object.freeze({ ...READER_FONT_FAMILIES });
export const defaults = Object.freeze({ ...READER_RECOMMENDED_STYLE, libTheme: "auto", perDevice: false } satisfies ReaderLayoutSettings);

/** Complete V3 generic preference defaults used by plugin entry and settings snapshots. */
export const V3_DEFAULT_SETTINGS = Object.freeze({
  // Persisted keys also serve older profiles. A saved value always wins.
  v3DataEnabled: true, showTechnicalWorkspace: false,
  languagePicked: false, language: "en",
  onboarded: false, lastSeenVersion: "", whatsNewNote: false,
  libCategory: "all", libTheme: "auto", libCoverSize: 176,

  theme: "auto", einkMode: false, immersive: true,
  fontFamily: "georgia", fontSize: 18, lineHeight: 1.8,
  textAlign: "left", vAlign: "top", maxLineCh: 0, columns: "1",
  readMode: "pages", navMode: "buttons", pageTurnAnimation: true,
  mobileTopInset: 0, perDevice: false, deviceProfiles: {},
  readerHistOpen: false, readerAdvOpen: false,

  dailyGoalMin: 15, timerEnabled: true,
  translateEnabled: false, translateTo: "ru",
  noteOpenMode: "split", exportColors: true,
  quoteBacklinks: true, quoteBacklinkLabel: "", quoteTemplate: "",
});

function palette(mode: ReaderThemeMode | undefined): ReaderThemePalette {
  return mode !== undefined && Object.hasOwn(themes, mode) ? themes[mode] : themes.auto;
}

export function resolveReaderTheme(settings?: ReaderLayoutSettings | null): ReaderThemePalette {
  return palette(settings?.einkMode === true ? "eink" : settings?.theme);
}

export function resolveLibraryTheme(settings?: ReaderLayoutSettings | null): ReaderThemePalette {
  const mode = settings?.libTheme;
  if (mode === "reader") return resolveReaderTheme(settings);
  return palette(settings?.einkMode === true ? "eink" : mode);
}

export const deviceKeys = Object.freeze([
  "theme", "fontSize", "fontFamily", "lineHeight", "columns", "textAlign", "vAlign", "einkMode",
] as const satisfies readonly (keyof DeviceProfileValues)[]);

export function detectDeviceKey(): "phone" | "tablet" | "desktop" {
  try {
    if (Platform?.isPhone) return "phone";
    if (Platform?.isTablet) return "tablet";
  } catch {
    // Platform information is optional in host stubs and during early initialization.
  }
  return "desktop";
}

export function isMobileHost(app?: unknown): boolean {
  try {
    const flag = Platform?.isMobile;
    if (typeof flag === "boolean") return flag;
  } catch {
    // Fall back to the app capability when the platform flag is unavailable.
  }
  return Boolean((app as { isMobile?: unknown } | null)?.isMobile);
}

type ProfileSettings = ReaderLayoutSettings | Record<string, unknown>;

export function applyDeviceProfile(settings: ProfileSettings | null | undefined, key: string = detectDeviceKey()): void {
  if (!settings?.perDevice) return;
  const profiles = settings.deviceProfiles as Record<string, DeviceProfileValues> | undefined;
  if (!profiles || !Object.hasOwn(profiles, key)) return;
  const profile = profiles[key];
  if (!profile) return;
  const target = settings as Record<string, unknown>;
  for (const field of deviceKeys) {
    if (profile[field] !== undefined) target[field] = profile[field];
  }
}

export function captureDeviceProfile(settings: ProfileSettings | null | undefined, key: string = detectDeviceKey()): DeviceProfileSnapshot | null {
  if (!settings?.perDevice) return null;
  const source = settings as Record<string, unknown>;
  const values: DeviceProfileValues = Object.fromEntries(deviceKeys.map(field => [field, source[field]]));
  const profiles = settings.deviceProfiles && typeof settings.deviceProfiles === "object" ? settings.deviceProfiles : {};
  settings.deviceProfiles = { ...profiles, [key]: values };
  return { key, values };
}

export function autoFocus(element: HTMLElement | null | undefined, delayMs = 0): void {
  if (!element || isMobileHost()) return;
  const focus = () => {
    try { element.focus(); } catch { /* Focus is advisory on detached or closing surfaces. */ }
  };
  if (delayMs) element.ownerDocument.defaultView?.setTimeout(focus, delayMs);
  else focus();
}
