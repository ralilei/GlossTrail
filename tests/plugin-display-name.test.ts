import { describe, expect, it } from "vitest";
import { combinedRuntimeSource as mainSource } from "./helpers/runtime-sources";
import { createI18n } from "../src/i18n";
import { RU_UI_CATALOG } from "../src/i18n/locales/ru";
import { ZH_CN_UI_CATALOG } from "../src/i18n/locales/zh-cn";
import { getPluginDisplayName } from "../src/plugin-display-name";

const i18n = createI18n({
  uiCatalogs: { ru: RU_UI_CATALOG, "zh-CN": ZH_CN_UI_CATALOG },
});
const label = (key: string, name: string, ...args: unknown[]) => i18n.uiText(key, name, ...args);

describe("plugin display name", () => {
  it("uses the host manifest name rather than the stable plugin id", () => {
    const plugin: { manifest: { id: string; name: string } } = { manifest: { id: "glosstrail", name: "Field Notes Reader" } };

    expect(getPluginDisplayName(plugin, "Book reader")).toBe("Field Notes Reader");
    plugin.manifest.name = "Another Host Name";
    expect(getPluginDisplayName(plugin, "Book reader")).toBe("Another Host Name");
  });

  it("uses a localized functional fallback only when the host has no display name", () => {
    const plugin = { manifest: { id: "glosstrail", name: "  " } };
    expect(getPluginDisplayName(plugin, "Book reader")).toBe("Book reader");

    i18n.setUiLocale("ru");
    expect(getPluginDisplayName(undefined, i18n.uiText("Book reader"))).toBe("Читалка книг");
    i18n.setUiLocale("zh-CN");
    expect(getPluginDisplayName(null, i18n.uiText("Book reader"))).toBe("书籍阅读器");
  });

  it("localizes library names and active status copy without translating the host name", () => {
    i18n.setUiLocale("en");
    const plugin = { manifest: { id: "glosstrail", name: "Field Notes Reader" } };
    const name = getPluginDisplayName(plugin, "Book reader");

    expect(label("{0} — Library", name)).toBe("Field Notes Reader — Library");

    i18n.setUiLocale("ru");
    expect(label("{0} — Library", name)).toBe("Field Notes Reader — Библиотека");
    expect(i18n.uiText("Could not list books: {0}", "timeout")).toBe("Не удалось получить список книг: timeout");

    i18n.setUiLocale("zh-CN");
    expect(label("{0} — Library", name)).toBe("Field Notes Reader — 书库");
    expect(i18n.uiText("Could not list books: {0}", "timeout")).toBe("无法列出书籍：timeout");
  });

  it("removes placeholder About links without inventing a new contact address", () => {
    expect(mainSource).not.toContain('href: "https://t.me/"');
    expect(mainSource).not.toContain('text: "@_"');
  });

  it("wires the same manifest-backed name into the localized ribbon and accessible name", () => {
    expect(mainSource).toContain('uiText("{0} — Library", getPluginDisplayName(this, uiText("Book reader")))');
    expect(mainSource).toContain('setAttribute("aria-label", uiText("{0} — Library"');
    expect(mainSource).toContain('uiText("Could not list books: {0}", result.error.message || result.error.code)');
  });
});
