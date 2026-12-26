import { afterEach, describe, expect, it } from "vitest";
import {
  contentText,
  getUiLocale,
  setUiLocale,
  uiText,
} from "../src/i18n";
import {
  appendToManagedSection,
  findUniqueWhatsNewSentinel,
  QUOTES_MARKER,
  whatsNewSentinel,
} from "../src/i18n/markdown";

const DEFAULT_LOCALE = "en" as const;

afterEach(() => {
  if (getUiLocale() !== DEFAULT_LOCALE) setUiLocale(DEFAULT_LOCALE);
});

describe("content translation channel", () => {
  it("uses the Russian content catalog without reading the UI catalog", () => {
    setUiLocale("ru");

    expect(contentText("## Quotes")).toBe("## Цитаты");
    expect(contentText("Theme and settings")).toBe("Theme and settings");
    expect(uiText("## Quotes")).toBe("## Quotes");
    expect(uiText("Theme and settings")).toBe("Тема и настройки");
  });

  it("uses English content fallback for the Chinese UI", () => {
    setUiLocale("zh-CN");

    expect(contentText("## Quotes")).toBe("## Quotes");
    expect(contentText("— from [[{0}]], p. {1}", "Book", 4)).toBe("— from [[Book]], p. 4");
    expect(uiText("Theme and settings")).toBe("主题与设置");
    expect(uiText("## Quotes")).toBe("## Quotes");
  });

  it("formats content placeholders after the locale lookup", () => {
    setUiLocale("ru");

    expect(contentText("— from [[{0}]], p. {1}", "Книга", 7)).toBe("— из [[Книга]], стр. 7");
    expect(contentText(" *(p. {0})*", 0)).toBe(" *(стр. 0)*");
  });
});

describe("content section mutation", () => {
  it("keeps quote section writes idempotent across the content locale", () => {
    const append = (markdown: string) => appendToManagedSection(markdown, {
      section: "quotes",
      heading: contentText("## Quotes"),
      buildAppend: ({ sectionText }) => sectionText.includes("> quote") ? null : "> quote",
    });

    setUiLocale("ru");
    const russian = append("");
    expect(russian.markdown).toContain(`${QUOTES_MARKER}\n## Цитаты`);
    const unchanged = append(russian.markdown);
    expect(unchanged).toEqual({ status: "unchanged", markdown: russian.markdown, line: null });

    setUiLocale("en");
    const english = append("");
    expect(english.markdown).toContain(`${QUOTES_MARKER}\n## Quotes`);
  });
});

describe("What's New marker lookup", () => {
  it("finds a renamed note by its stable version marker", async () => {
    const files = [{ path: "renamed-release.md" }, { path: "other.md" }];
    const result = await findUniqueWhatsNewSentinel(files, "3.1.0", async (file) => (
      file.path === "renamed-release.md" ? whatsNewSentinel("3.1.0") : "plain"
    ));

    expect(result).toEqual({ status: "found", file: files[0], matches: [files[0]] });
  });

  it("refuses to choose between two notes for the same version", async () => {
    const files = [{ path: "one.md" }, { path: "two.md" }];
    const result = await findUniqueWhatsNewSentinel(files, "3.1.0", async () => whatsNewSentinel("3.1.0"));

    expect(result).toEqual({ status: "ambiguous", matches: files });
  });
});
