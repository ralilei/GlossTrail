import { resolveUiLocale, type UiLocale } from "./i18n";

export const V3_TRANSLATION_TARGETS = {
  ru: 'Русский',
  en: 'English',
  de: 'Deutsch',
  fr: 'Français',
  es: 'Español',
  'zh-CN': '简体中文',
} as const;
export type V3TranslationTarget = keyof typeof V3_TRANSLATION_TARGETS;

export interface V3PluginPreferences {
  language: UiLocale;
  languagePicked: boolean;
  quoteTemplate: string;
  quoteBacklinks: boolean;
  quoteBacklinkLabel: string;
  translateEnabled: boolean;
  translateTo: V3TranslationTarget;
}

export type V3QuotePreferences = Pick<V3PluginPreferences, "quoteTemplate" | "quoteBacklinks" | "quoteBacklinkLabel">;
export type V3PluginPreferencePatch = Partial<V3PluginPreferences>;

export const V3_PLUGIN_PREFERENCE_DEFAULTS: Readonly<V3PluginPreferences> = Object.freeze({
  language: 'en',
  languagePicked: false,
  quoteTemplate: '',
  quoteBacklinks: true,
  quoteBacklinkLabel: '',
  translateEnabled: false,
  translateTo: 'ru',
});

function isV3PreferenceRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isV3TranslationTarget(value: unknown): value is V3TranslationTarget {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(V3_TRANSLATION_TARGETS, value);
}

export function readV3PluginPreferences(settings: unknown): V3PluginPreferences {
  if (settings !== undefined && !isV3PreferenceRecord(settings)) {
    throw new Error('invalid-plugin-configuration');
  }

  const source = settings === undefined ? {} : settings;
  return {
    language: resolveUiLocale({ savedLocale: source.language, languagePicked: true }),
    languagePicked: source.languagePicked === true,
    quoteTemplate: typeof source.quoteTemplate === 'string'
      ? source.quoteTemplate
      : V3_PLUGIN_PREFERENCE_DEFAULTS.quoteTemplate,
    quoteBacklinks: source.quoteBacklinks !== false,
    quoteBacklinkLabel: typeof source.quoteBacklinkLabel === 'string'
      ? source.quoteBacklinkLabel
      : V3_PLUGIN_PREFERENCE_DEFAULTS.quoteBacklinkLabel,
    translateEnabled: source.translateEnabled === true,
    translateTo: isV3TranslationTarget(source.translateTo)
      ? source.translateTo
      : V3_PLUGIN_PREFERENCE_DEFAULTS.translateTo,
  };
}

function isValidV3PreferencePatchEntry(key: string, value: unknown): boolean {
  switch (key) {
    case 'language':
      return value === 'en' || value === 'ru' || value === 'zh-CN';
    case 'languagePicked':
    case 'quoteBacklinks':
    case 'translateEnabled':
      return typeof value === 'boolean';
    case 'quoteTemplate':
    case 'quoteBacklinkLabel':
      return typeof value === 'string';
    case 'translateTo':
      return isV3TranslationTarget(value);
    default:
      return false;
  }
}

export function captureV3PluginPreferencePatch(input: unknown): Readonly<V3PluginPreferencePatch> {
  if (!isV3PreferenceRecord(input) || Object.keys(input).length === 0) {
    throw new Error('invalid-v3-preference-patch');
  }
  const { language, languagePicked } = input;
  for (const [key, value] of Object.entries(input)) {
    if (!isValidV3PreferencePatchEntry(key, value)) {
      throw new Error('invalid-v3-preference-patch');
    }
  }
  // An automatic-mode patch does not replace the stored convention for manual use.
  if ((Object.prototype.hasOwnProperty.call(input, 'language') && languagePicked !== true)
    || (languagePicked === true && language === undefined)) {
    throw new Error('invalid-v3-language-patch');
  }
  return Object.freeze({ ...input });
}

export function mergeV3PluginPreferencePatch(
  fresh: unknown,
  patch: Readonly<V3PluginPreferencePatch>,
): Record<string, unknown> {
  if (fresh !== null && fresh !== undefined && !isV3PreferenceRecord(fresh)) {
    throw new Error('invalid-plugin-configuration');
  }

  const freshRecord = fresh === null || fresh === undefined ? {} : fresh;
  const settingsValue = freshRecord.settings;
  if (settingsValue !== undefined && !isV3PreferenceRecord(settingsValue)) {
    throw new Error('invalid-plugin-configuration');
  }

  const settings = settingsValue ?? {};
  if (settings.v3DataEnabled !== undefined && typeof settings.v3DataEnabled !== 'boolean') {
    throw new Error('invalid-plugin-configuration');
  }

  // Do not materialize preference defaults or copy workspace data into settings.
  return {
    ...freshRecord,
    settings: {
      ...settings,
      ...patch,
    },
  };
}
