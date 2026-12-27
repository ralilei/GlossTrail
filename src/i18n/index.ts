import { RU_CONTENT_CATALOG } from "./content/ru";
import { RU_UI_CATALOG } from "./locales/ru";
import { ZH_CN_UI_CATALOG } from "./locales/zh-cn";

export type UiLocale = "en" | "ru" | "zh-CN";
export type TranslatedUiLocale = Exclude<UiLocale, "en">;

export const DEFAULT_UI_LOCALE: UiLocale = "en";

export interface UiLocaleMetadata {
  readonly id: UiLocale;
  readonly label: string;
  readonly intlLocale: string;
}

export interface UiLocaleOption {
  readonly value: UiLocale;
  readonly label: string;
}

const EN_LOCALE: UiLocaleMetadata = Object.freeze({
  id: "en",
  label: "English",
  intlLocale: "en",
});

const RU_LOCALE: UiLocaleMetadata = Object.freeze({
  id: "ru",
  label: "Русский",
  intlLocale: "ru",
});

const ZH_CN_LOCALE: UiLocaleMetadata = Object.freeze({
  id: "zh-CN",
  label: "简体中文",
  intlLocale: "zh-CN",
});

export const UI_LOCALES: readonly UiLocaleMetadata[] = Object.freeze([
  EN_LOCALE,
  RU_LOCALE,
  ZH_CN_LOCALE,
]);

const UI_LOCALE_OPTIONS: readonly UiLocaleOption[] = Object.freeze([
  Object.freeze({ value: EN_LOCALE.id, label: EN_LOCALE.label }),
  Object.freeze({ value: RU_LOCALE.id, label: RU_LOCALE.label }),
  Object.freeze({ value: ZH_CN_LOCALE.id, label: ZH_CN_LOCALE.label }),
]);

const UI_LOCALE_METADATA: Readonly<Record<UiLocale, UiLocaleMetadata>> = Object.freeze({
  en: EN_LOCALE,
  ru: RU_LOCALE,
  "zh-CN": ZH_CN_LOCALE,
});

export type MessageCatalog = Readonly<Record<string, string>>;
export type LocaleCatalogs = Readonly<Partial<Record<TranslatedUiLocale, MessageCatalog>>>;

export interface ResolveUiLocaleInput {
  readonly systemLocale?: unknown;
  readonly savedLocale?: unknown;
  readonly languagePicked?: boolean;
}

export interface UiLocaleChangeContext {
  readonly previousLocale: UiLocale;
  readonly nextLocale: UiLocale;
}

export type UiLocaleListener = (
  nextLocale: UiLocale,
  previousLocale: UiLocale,
) => void;

export type I18nErrorReporter = (
  error: unknown,
  context: UiLocaleChangeContext,
) => void;

export interface CreateI18nOptions {
  readonly initialLocale?: UiLocale;
  readonly uiCatalogs?: LocaleCatalogs;
  readonly contentCatalogs?: LocaleCatalogs;
  readonly reportError?: I18nErrorReporter;
}

export interface I18nController {
  setUiLocale: (locale: UiLocale) => boolean;
  getUiLocale: () => UiLocale;
  uiText: (key: string, ...args: unknown[]) => string;
  contentText: (key: string, ...args: unknown[]) => string;
  onUiLocaleChange: (listener: UiLocaleListener) => () => void;
  getIntlLocale: () => string;
  getUiLocaleOptions: () => readonly UiLocaleOption[];
  uiKey: <T extends string>(key: T) => T;
}

const EMPTY_CATALOGS: LocaleCatalogs = Object.freeze({});
const LISTENER_ERROR_PREFIX = "[GlossTrail:i18n] locale-change listener failed";
const REPORTER_ERROR_PREFIX = "[GlossTrail:i18n] error reporter failed";

function isUiLocale(value: unknown): value is UiLocale {
  return value === "en" || value === "ru" || value === "zh-CN";
}

function assertUiLocale(value: unknown): asserts value is UiLocale {
  if (!isUiLocale(value)) {
    throw new RangeError(`Unsupported UI locale: ${String(value)}`);
  }
}

function normalizeLocaleToken(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().replace(/_/g, "-").toLowerCase();
}

function localeFromToken(token: string): UiLocale {
  if (token === "ru" || token.startsWith("ru-")) return "ru";
  // Product decision: Traditional Chinese environments use Simplified Chinese.
  if (token === "zh" || token.startsWith("zh-")) return "zh-CN";
  if (token === "en" || token.startsWith("en-")) return "en";
  return DEFAULT_UI_LOCALE;
}

function localeFromUnknown(value: unknown): UiLocale | null {
  const token = normalizeLocaleToken(value);
  return token ? localeFromToken(token) : null;
}

export function resolveUiLocale(input: ResolveUiLocaleInput = {}): UiLocale {
  const savedLocale = localeFromUnknown(input.savedLocale) || DEFAULT_UI_LOCALE;
  if (input.languagePicked === true) return savedLocale;

  const systemToken = normalizeLocaleToken(input.systemLocale);
  return systemToken ? localeFromToken(systemToken) : savedLocale;
}

export function getUiLocaleOptions(): readonly UiLocaleOption[] {
  return UI_LOCALE_OPTIONS;
}

export function uiKey<T extends string>(key: T): T {
  return key;
}

/** Format a regular English noun in a composite count. Other locales use the full message catalog. */
export function englishCount(count: number | "?", singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function formatMessage(template: string, args: readonly unknown[]): string {
  return template.replace(/\{(\d+)\}/g, (placeholder, rawIndex: string) => {
    const value = args[Number(rawIndex)];
    // Placeholder values intentionally use JavaScript's normal string conversion.
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- placeholder values intentionally use normal JavaScript string conversion
    return value === null || value === undefined ? placeholder : String(value);
  });
}

function messageFromCatalog(
  catalogs: LocaleCatalogs,
  locale: UiLocale,
  key: string,
): string {
  // English source text is both the canonical key and the final fallback.
  if (locale === "en") return key;

  const catalog = catalogs[locale];
  if (!catalog || !Object.prototype.hasOwnProperty.call(catalog, key)) return key;

  const translated = catalog[key];
  return typeof translated === "string" ? translated : key;
}

function defaultErrorReporter(error: unknown, context: UiLocaleChangeContext): void {
  console.error(LISTENER_ERROR_PREFIX, context, error);
}

export function createI18n(options: CreateI18nOptions = {}): I18nController {
  const initialLocale = options.initialLocale || DEFAULT_UI_LOCALE;
  assertUiLocale(initialLocale);

  const uiCatalogs = options.uiCatalogs || EMPTY_CATALOGS;
  const contentCatalogs = options.contentCatalogs || EMPTY_CATALOGS;
  const reportError = options.reportError || defaultErrorReporter;
  const listeners = new Set<UiLocaleListener>();
  const pendingLocales: UiLocale[] = [];
  let currentLocale = initialLocale;
  let isDispatching = false;

  const safelyReportListenerError = (
    error: unknown,
    context: UiLocaleChangeContext,
  ): void => {
    try {
      reportError(error, context);
    } catch (reporterError) {
      // A broken custom reporter must not stop the remaining UI surfaces refreshing.
      console.error(LISTENER_ERROR_PREFIX, context, error);
      console.error(REPORTER_ERROR_PREFIX, context, reporterError);
    }
  };

  const setUiLocale = (locale: UiLocale): boolean => {
    assertUiLocale(locale);

    const effectiveLocale = pendingLocales.length > 0
      ? pendingLocales[pendingLocales.length - 1]
      : currentLocale;
    if (locale === effectiveLocale) return false;

    // Finish the current snapshot before applying a listener's nested locale change.
    if (isDispatching) {
      pendingLocales.push(locale);
      return true;
    }

    isDispatching = true;
    try {
      let nextLocale: UiLocale | undefined = locale;
      while (nextLocale !== undefined) {
        if (nextLocale !== currentLocale) {
          const previousLocale = currentLocale;
          currentLocale = nextLocale;
          const context: UiLocaleChangeContext = { previousLocale, nextLocale };

          // A snapshot makes subscription changes during dispatch affect only the next event.
          for (const listener of Array.from(listeners)) {
            try {
              listener(nextLocale, previousLocale);
            } catch (error) {
              safelyReportListenerError(error, context);
            }
          }
        }
        nextLocale = pendingLocales.shift();
      }
    } finally {
      isDispatching = false;
      pendingLocales.length = 0;
    }
    return true;
  };

  const getUiLocale = (): UiLocale => currentLocale;

  const uiText = (key: string, ...args: unknown[]): string => {
    // Keep storage diagnostics intact for recovery checks. Only format the workspace error detail.
    if (key === "Workspace unavailable: {0}" && typeof args[0] === "string") {
      args[0] = args[0].replace(/^(invalid or unknown |invalid |unknown |ambiguous )?V3 (?=workspace |marker\b|root contents|layout listing)/, "$1");
    }
    return formatMessage(messageFromCatalog(uiCatalogs, currentLocale, key), args);
  };

  const contentText = (key: string, ...args: unknown[]): string => (
    formatMessage(messageFromCatalog(contentCatalogs, currentLocale, key), args)
  );

  const onUiLocaleChange = (listener: UiLocaleListener): (() => void) => {
    if (typeof listener !== "function") {
      throw new TypeError("UI locale listener must be a function");
    }

    listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
    };
  };

  const getIntlLocale = (): string => UI_LOCALE_METADATA[currentLocale].intlLocale;

  return Object.freeze({
    setUiLocale,
    getUiLocale,
    uiText,
    contentText,
    onUiLocaleChange,
    getIntlLocale,
    getUiLocaleOptions,
    uiKey,
  });
}

const PRODUCTION_UI_CATALOGS: LocaleCatalogs = Object.freeze({
  ru: RU_UI_CATALOG,
  "zh-CN": ZH_CN_UI_CATALOG,
});

/** Settings search may keep the original index after the plugin changes language. */
export function uiSearchAliases(keys: readonly string[]): string[] {
  const terms = UI_LOCALES.flatMap(({ id }) => keys.map(key => messageFromCatalog(PRODUCTION_UI_CATALOGS, id, key)));
  return [...new Set(terms)];
}

// Old Markdown readers use these templates through the content exports only.
// Current UI consumers do not need to ship another catalog.
const PRODUCTION_CONTENT_CATALOGS: LocaleCatalogs = /* @__PURE__ */ Object.freeze({
  ru: RU_CONTENT_CATALOG,
});

/** Recognize generated filenames after a language change without switching the active locale. */
export function contentTextVariants(key: string, ...args: unknown[]): string[] {
  return UI_LOCALES.map(({ id }) => formatMessage(messageFromCatalog(PRODUCTION_CONTENT_CATALOGS, id, key), args));
}

const defaultI18n = createI18n({
  uiCatalogs: PRODUCTION_UI_CATALOGS,
});

export const setUiLocale = defaultI18n.setUiLocale;
export const getUiLocale = defaultI18n.getUiLocale;
export const uiText = defaultI18n.uiText;
export function contentText(key: string, ...args: unknown[]): string {
  return formatMessage(messageFromCatalog(PRODUCTION_CONTENT_CATALOGS, getUiLocale(), key), args);
}
export const onUiLocaleChange = defaultI18n.onUiLocaleChange;
export const getIntlLocale = defaultI18n.getIntlLocale;
