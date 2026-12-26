import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_UI_LOCALE,
  UI_LOCALES,
  contentText,
  createI18n,
  getIntlLocale,
  getUiLocale,
  getUiLocaleOptions,
  onUiLocaleChange,
  resolveUiLocale,
  setUiLocale,
  uiKey,
  uiText,
  type LocaleCatalogs,
  type UiLocale,
} from "../src/i18n";

const UI_CATALOGS = {
  ru: {
    "Hello, {0}!": "Привет, {0}!",
    "Order: {0}/{1}": "Порядок: {1}/{0}",
    "Repeated: {0}, {0}": "Повтор: {0}, {0}",
    "Hide label": "",
    Shared: "UI на русском",
  },
  "zh-CN": {
    "Hello, {0}!": "你好，{0}！",
    "Order: {0}/{1}": "顺序：{1}/{0}",
    Shared: "中文界面",
  },
} as const satisfies LocaleCatalogs;

const CONTENT_CATALOGS = {
  ru: {
    "## Quotes": "## Цитаты",
    Shared: "Контент на русском",
    "Empty content": "",
  },
} as const satisfies LocaleCatalogs;

afterEach(() => {
  if (getUiLocale() !== DEFAULT_UI_LOCALE) setUiLocale(DEFAULT_UI_LOCALE);
  vi.restoreAllMocks();
});

describe("resolveUiLocale", () => {
  it("keeps a valid manual choice regardless of the system locale", () => {
    expect(resolveUiLocale({ savedLocale: "ru", languagePicked: true, systemLocale: "zh-TW" })).toBe("ru");
    expect(resolveUiLocale({ savedLocale: "zh-CN", languagePicked: true, systemLocale: "en-US" })).toBe("zh-CN");
    expect(resolveUiLocale({ savedLocale: "en", languagePicked: true, systemLocale: "ru-RU" })).toBe("en");
  });

  it("falls back to English for an invalid manual choice", () => {
    expect(resolveUiLocale({ savedLocale: "de-DE", languagePicked: true, systemLocale: "ru-RU" })).toBe("en");
    expect(resolveUiLocale({ savedLocale: null, languagePicked: true, systemLocale: "zh-CN" })).toBe("en");
  });

  it.each([
    ["ru", "ru"],
    ["ru-RU", "ru"],
    [" RU_ru ", "ru"],
    ["en", "en"],
    ["EN-us", "en"],
    [" en_GB ", "en"],
    ["zh", "zh-CN"],
    ["zh-CN", "zh-CN"],
    ["zh_SG", "zh-CN"],
    ["zh-TW", "zh-CN"],
    ["zh-HK", "zh-CN"],
    ["zh-MO", "zh-CN"],
    ["zh-Hant", "zh-CN"],
    [" ZH_hant_TW ", "zh-CN"],
    ["de-DE", "en"],
  ] as const)("resolves system locale %s to %s", (systemLocale, expected) => {
    expect(resolveUiLocale({ systemLocale, savedLocale: "ru", languagePicked: false })).toBe(expected);
  });

  it("uses the saved locale only when the system locale is unavailable", () => {
    expect(resolveUiLocale({ systemLocale: "", savedLocale: "ru", languagePicked: false })).toBe("ru");
    expect(resolveUiLocale({ systemLocale: "   ", savedLocale: "zh_TW", languagePicked: false })).toBe("zh-CN");
    expect(resolveUiLocale({ systemLocale: null, savedLocale: "en", languagePicked: false })).toBe("en");
  });

  it("defaults to English when neither source contains a supported locale", () => {
    expect(resolveUiLocale()).toBe("en");
    expect(resolveUiLocale({ systemLocale: undefined, savedLocale: undefined })).toBe("en");
    expect(resolveUiLocale({ systemLocale: 42, savedLocale: {} })).toBe("en");
  });
});

describe("locale metadata", () => {
  it("exposes stable locale order, native labels, and Intl locales", () => {
    expect(UI_LOCALES).toEqual([
      { id: "en", label: "English", intlLocale: "en" },
      { id: "ru", label: "Русский", intlLocale: "ru" },
      { id: "zh-CN", label: "简体中文", intlLocale: "zh-CN" },
    ]);
    expect(getUiLocaleOptions()).toEqual([
      { value: "en", label: "English" },
      { value: "ru", label: "Русский" },
      { value: "zh-CN", label: "简体中文" },
    ]);
    expect(Object.isFrozen(UI_LOCALES)).toBe(true);
    expect(Object.isFrozen(getUiLocaleOptions())).toBe(true);
  });

  it("returns the canonical key without reading locale state", () => {
    const key = "Welcome to {0}!" as const;
    expect(uiKey(key)).toBe(key);
  });
});

describe("createI18n", () => {
  it("starts in English and keeps factory instances isolated", () => {
    const first = createI18n({ uiCatalogs: UI_CATALOGS });
    const second = createI18n({ initialLocale: "ru", uiCatalogs: UI_CATALOGS });

    expect(first.getUiLocale()).toBe("en");
    expect(first.getIntlLocale()).toBe("en");
    expect(second.getUiLocale()).toBe("ru");
    expect(second.getIntlLocale()).toBe("ru");

    first.setUiLocale("zh-CN");
    expect(first.getUiLocale()).toBe("zh-CN");
    expect(first.getIntlLocale()).toBe("zh-CN");
    expect(second.getUiLocale()).toBe("ru");
  });

  it("rejects a non-canonical locale without changing state or notifying", () => {
    const i18n = createI18n({ initialLocale: "ru" });
    const listener = vi.fn();
    i18n.onUiLocaleChange(listener);

    expect(() => i18n.setUiLocale("zh-TW" as UiLocale)).toThrow(RangeError);
    expect(i18n.getUiLocale()).toBe("ru");
    expect(listener).not.toHaveBeenCalled();
  });

  it("rejects a non-function listener", () => {
    const i18n = createI18n();
    expect(() => i18n.onUiLocaleChange(null as never)).toThrow(TypeError);
  });

  it("keeps UI and content catalogs isolated with English fallback", () => {
    const i18n = createI18n({
      uiCatalogs: UI_CATALOGS,
      contentCatalogs: CONTENT_CATALOGS,
    });

    expect(i18n.uiText("Hello, {0}!", "Ada")).toBe("Hello, Ada!");
    expect(i18n.contentText("## Quotes")).toBe("## Quotes");

    i18n.setUiLocale("ru");
    expect(i18n.uiText("Hello, {0}!", "Ада")).toBe("Привет, Ада!");
    expect(i18n.uiText("Shared")).toBe("UI на русском");
    expect(i18n.contentText("Shared")).toBe("Контент на русском");
    expect(i18n.contentText("## Quotes")).toBe("## Цитаты");
    expect(i18n.uiText("## Quotes")).toBe("## Quotes");
    expect(i18n.uiText("Missing key")).toBe("Missing key");
    expect(i18n.uiText("Hide label")).toBe("");
    expect(i18n.contentText("Empty content")).toBe("");

    i18n.setUiLocale("zh-CN");
    expect(i18n.uiText("Hello, {0}!", "小明")).toBe("你好，小明！");
    expect(i18n.uiText("Shared")).toBe("中文界面");
    expect(i18n.contentText("Shared")).toBe("Shared");
    expect(i18n.contentText("## Quotes")).toBe("## Quotes");
  });

  it("formats positional placeholders after lookup or fallback", () => {
    const i18n = createI18n({ initialLocale: "ru", uiCatalogs: UI_CATALOGS });

    expect(i18n.uiText("Order: {0}/{1}", "first", "second")).toBe("Порядок: second/first");
    expect(i18n.uiText("Repeated: {0}, {0}", "again")).toBe("Повтор: again, again");
    expect(i18n.uiText("Fallback: {0}/{1}", "left", "right")).toBe("Fallback: left/right");
    expect(i18n.uiText("Values: {0}|{1}|{2}|{3}|{4}", 0, false, "", null)).toBe("Values: 0|false||{3}|{4}");
    expect(i18n.uiText("Missing: {0}/{1}", undefined, "value")).toBe("Missing: {0}/value");
    expect(i18n.uiText("Named: {name}; positional: {0}", "done")).toBe("Named: {name}; positional: done");
  });

  it("notifies synchronously after state changes and skips duplicate values", () => {
    const i18n = createI18n();
    const seen: Array<{ next: UiLocale; previous: UiLocale; current: UiLocale }> = [];
    i18n.onUiLocaleChange((next, previous) => {
      seen.push({ next, previous, current: i18n.getUiLocale() });
    });

    expect(i18n.setUiLocale("ru")).toBe(true);
    expect(seen).toEqual([{ next: "ru", previous: "en", current: "ru" }]);
    expect(i18n.setUiLocale("ru")).toBe(false);
    expect(seen).toHaveLength(1);
  });

  it("uses a dispatch snapshot and preserves listener order", () => {
    const i18n = createI18n();
    const calls: string[] = [];
    const late = () => calls.push("late");
    let unsubscribeSecond = () => {};

    i18n.onUiLocaleChange(() => {
      calls.push("first");
      unsubscribeSecond();
      i18n.onUiLocaleChange(late);
    });
    unsubscribeSecond = i18n.onUiLocaleChange(() => calls.push("second"));

    i18n.setUiLocale("ru");
    expect(calls).toEqual(["first", "second"]);

    calls.length = 0;
    i18n.setUiLocale("zh-CN");
    expect(calls).toEqual(["first", "late"]);
  });

  it("serializes locale changes requested by a listener", () => {
    const i18n = createI18n();
    const events: string[] = [];

    i18n.onUiLocaleChange((next, previous) => {
      events.push(`first:${previous}->${next}:${i18n.getUiLocale()}`);
      if (next === "ru") {
        expect(i18n.setUiLocale("zh-CN")).toBe(true);
        expect(i18n.getUiLocale()).toBe("ru");
      }
    });
    i18n.onUiLocaleChange((next, previous) => {
      events.push(`second:${previous}->${next}:${i18n.getUiLocale()}`);
    });

    expect(i18n.setUiLocale("ru")).toBe(true);
    expect(events).toEqual([
      "first:en->ru:ru",
      "second:en->ru:ru",
      "first:ru->zh-CN:zh-CN",
      "second:ru->zh-CN:zh-CN",
    ]);
    expect(i18n.getUiLocale()).toBe("zh-CN");
  });

  it("supports idempotent unsubscribe", () => {
    const i18n = createI18n();
    const listener = vi.fn();
    const unsubscribe = i18n.onUiLocaleChange(listener);

    unsubscribe();
    expect(() => unsubscribe()).not.toThrow();
    i18n.setUiLocale("ru");
    expect(listener).not.toHaveBeenCalled();
  });

  it("reports a listener error and continues notifying", () => {
    const listenerError = new Error("surface failed");
    const reportError = vi.fn();
    const i18n = createI18n({ reportError });
    const laterListener = vi.fn();

    i18n.onUiLocaleChange(() => {
      throw listenerError;
    });
    i18n.onUiLocaleChange(laterListener);

    expect(i18n.setUiLocale("ru")).toBe(true);
    expect(reportError).toHaveBeenCalledWith(listenerError, {
      previousLocale: "en",
      nextLocale: "ru",
    });
    expect(laterListener).toHaveBeenCalledOnce();
    expect(i18n.getUiLocale()).toBe("ru");
  });

  it("falls back to console reporting when a custom reporter fails", () => {
    const listenerError = new Error("listener failed");
    const reporterError = new Error("reporter failed");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const i18n = createI18n({
      reportError: () => {
        throw reporterError;
      },
    });
    const laterListener = vi.fn();

    i18n.onUiLocaleChange(() => {
      throw listenerError;
    });
    i18n.onUiLocaleChange(laterListener);

    expect(i18n.setUiLocale("ru")).toBe(true);
    expect(consoleError).toHaveBeenCalledTimes(2);
    expect(laterListener).toHaveBeenCalledOnce();
  });
});

describe("default singleton facade", () => {
  it("loads production Russian UI and content catalogs", () => {
    const listener = vi.fn();
    const unsubscribe = onUiLocaleChange(listener);

    try {
      expect(getUiLocale()).toBe("en");
      expect(getIntlLocale()).toBe("en");
      expect(uiText("Theme and settings")).toBe("Theme and settings");
      expect(contentText("## Quotes")).toBe("## Quotes");

      expect(setUiLocale("ru")).toBe(true);
      expect(getUiLocale()).toBe("ru");
      expect(getIntlLocale()).toBe("ru");
      expect(uiText("Theme and settings")).toBe("Тема и настройки");
      expect(uiText("Version {0}", "3.0")).toBe("Версия 3.0");
      expect(uiText("Library")).toBe("Библиотека");
      expect(contentText("## Quotes")).toBe("## Цитаты");
      expect(contentText("Theme and settings")).toBe("Theme and settings");
      expect(uiText("## Quotes")).toBe("## Quotes");
      expect(listener).toHaveBeenCalledWith("ru", "en");

      expect(setUiLocale("zh-CN")).toBe(true);
      expect(getUiLocale()).toBe("zh-CN");
      expect(getIntlLocale()).toBe("zh-CN");
      expect(uiText("Theme and settings")).toBe("主题与设置");
      expect(uiText("Version {0}", "3.0")).toBe("版本 3.0");
      expect(uiText("Library")).toBe("书库");
      expect(contentText("## Quotes")).toBe("## Quotes");
      expect(contentText("Theme and settings")).toBe("Theme and settings");
      expect(uiText("## Quotes")).toBe("## Quotes");
      expect(listener).toHaveBeenCalledWith("zh-CN", "ru");
    } finally {
      unsubscribe();
      if (getUiLocale() !== "en") setUiLocale("en");
    }

    expect(getUiLocale()).toBe("en");
    expect(getIntlLocale()).toBe("en");
    expect(uiText("Theme and settings")).toBe("Theme and settings");
  });
});
