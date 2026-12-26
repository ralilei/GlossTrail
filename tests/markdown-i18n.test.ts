import { describe, expect, it, vi } from "vitest";
import {
  NOTES_FROM_HIGHLIGHTS_MARKER,
  QUOTES_MARKER,
  appendToManagedSection,
  findUniqueWhatsNewSentinel,
  hasExactLineOutsideFences,
  hasWhatsNewSentinel,
  whatsNewSentinel,
} from "../src/i18n/markdown";

const appendQuote = (markdown: string, payload = "> new quote") => appendToManagedSection(markdown, {
  section: "quotes",
  buildAppend: () => payload,
});

describe("appendToManagedSection", () => {
  it("creates a marker immediately followed by its H2", () => {
    const result = appendQuote("# Book\n");
    expect(result).toEqual({
      status: "changed",
      markdown: `# Book\n\n${QUOTES_MARKER}\n## Quotes\n\n> new quote\n`,
      line: 5,
    });
  });

  it("appends to an existing marker section", () => {
    const source = `${QUOTES_MARKER}\n## Quotes\n\n> old\n`;
    const result = appendQuote(source);
    expect(result.status).toBe("changed");
    expect(result.markdown).toBe(`${source}\n> new quote\n`);
    expect(result.line).toBe(5);
  });

  it.each([
    "## Quotes",
    "## Цитаты",
  ])("upgrades the unique legacy quotes heading %s", (heading) => {
    const result = appendQuote(`# Book\n\n${heading}\n\n> old`);
    expect(result.status).toBe("changed");
    expect(result.markdown).toContain(`${QUOTES_MARKER}\n${heading}`);
    expect(result.markdown).toContain("> old\n\n> new quote");
  });

  it.each([
    "## Notes from highlights",
    "## Заметки из выделений",
  ])("upgrades the unique legacy notes heading %s", (heading) => {
    const result = appendToManagedSection(`${heading}\n- [[old]]`, {
      section: "notes-from-highlights",
      buildAppend: () => "- [[new]]",
    });
    expect(result.status).toBe("changed");
    expect(result.markdown).toBe(`${NOTES_FROM_HIGHLIGHTS_MARKER}\n${heading}\n- [[old]]\n\n- [[new]]`);
  });

  it("does not upgrade a legacy heading without a real append", () => {
    const source = "## Цитаты\n\n> old";
    const nullResult = appendToManagedSection(source, {
      section: "quotes",
      buildAppend: () => null,
    });
    const emptyResult = appendToManagedSection(source, {
      section: "quotes",
      buildAppend: () => "",
    });
    expect(nullResult).toEqual({ status: "unchanged", markdown: source, line: null });
    expect(emptyResult).toEqual({ status: "unchanged", markdown: source, line: null });
  });

  it("requires exact whole-line marker and legacy heading matches", () => {
    const source = [
      `prefix ${QUOTES_MARKER}`,
      " ## Quotes",
      "## Quotes ",
    ].join("\n");
    const result = appendQuote(source);
    expect(result).toMatchObject({ status: "refused", reason: "malformed-marker", markdown: source });
  });

  it("preserves CRLF and the source terminal-newline policy", () => {
    const withEol = appendQuote(`${QUOTES_MARKER}\r\n## Quotes\r\n`);
    expect(withEol.markdown).toBe(`${QUOTES_MARKER}\r\n## Quotes\r\n\r\n> new quote\r\n`);
    expect(withEol.markdown.replace(/\r\n/g, "")).not.toContain("\n");

    const withoutEol = appendQuote(`${QUOTES_MARKER}\n## Quotes`);
    expect(withoutEol.markdown).toBe(`${QUOTES_MARKER}\n## Quotes\n\n> new quote`);
  });

  it.each([
    ["```", "```"],
    ["~~~~", "~~~~~"],
    ["````", "`````"],
  ])("ignores marker and heading lookalikes inside %s fences", (open, close) => {
    const source = `${open}\n${QUOTES_MARKER}\n## Quotes\n${close}\n`;
    const result = appendQuote(source);
    expect(result.status).toBe("changed");
    expect(result.markdown.split(QUOTES_MARKER)).toHaveLength(3);
  });

  it("does not close a longer fence with a shorter run", () => {
    const source = `\`\`\`\`\n${QUOTES_MARKER}\n\`\`\`\n`;
    const result = appendQuote(source);
    expect(result).toEqual({
      status: "refused",
      markdown: source,
      line: null,
      reason: "unclosed-fence",
    });
  });

  it("refuses unclosed fences, duplicate markers, and malformed markers", () => {
    const unclosed = `~~~\n${QUOTES_MARKER}\n`;
    expect(appendQuote(unclosed)).toMatchObject({ status: "refused", reason: "unclosed-fence", markdown: unclosed });

    const duplicate = `${QUOTES_MARKER}\n## Quotes\n${QUOTES_MARKER}\n## Quotes\n`;
    expect(appendQuote(duplicate)).toMatchObject({ status: "refused", reason: "duplicate-marker", markdown: duplicate });

    const malformed = "<!-- obebook:section quotes --> extra\n## Quotes\n";
    expect(appendQuote(malformed)).toMatchObject({ status: "refused", reason: "malformed-marker", markdown: malformed });
  });

  it("refuses multiple EN/RU legacy headings", () => {
    const source = "## Quotes\nold\n## Цитаты\nстарое";
    expect(appendQuote(source)).toEqual({
      status: "refused",
      markdown: source,
      line: null,
      reason: "ambiguous-legacy-heading",
    });
  });

  it.each(["# Next", "## Next"])('stops before the next fence-external heading "%s"', (next) => {
    const source = `${QUOTES_MARKER}\n## Quotes\n### Chapter\nold\n${next}\nkeep`;
    const result = appendQuote(source);
    expect(result.markdown).toBe(`${QUOTES_MARKER}\n## Quotes\n### Chapter\nold\n\n> new quote\n\n${next}\nkeep`);
  });

  it("passes exact full and section text to an idempotent builder", () => {
    const builder = ({ fullText, sectionText }: { fullText: string; sectionText: string }) => {
      expect(fullText).toContain("outside");
      return sectionText.indexOf("unique payload") === -1 ? "unique payload" : null;
    };
    const source = `outside\n${QUOTES_MARKER}\n## Quotes\nold\n## Next\nkeep`;
    const first = appendToManagedSection(source, { section: "quotes", buildAppend: builder });
    const second = appendToManagedSection(first.markdown, { section: "quotes", buildAppend: builder });
    expect(first.status).toBe("changed");
    expect(second).toEqual({ status: "unchanged", markdown: first.markdown, line: null });
  });
});

describe("exact lines and What's New sentinels", () => {
  it("matches only exact lines outside backtick and tilde fences", () => {
    const target = "exact target";
    expect(hasExactLineOutsideFences(` ${target}\n${target} `, target)).toBe(false);
    expect(hasExactLineOutsideFences(`\`\`\`\n${target}\n\`\`\``, target)).toBe(false);
    expect(hasExactLineOutsideFences(`~~~\n${target}\n~~~\n${target}`, target)).toBe(true);
  });

  it("isolates versions and ignores fenced sentinels", () => {
    const v310 = whatsNewSentinel("3.1.0");
    const markdown = `~~~markdown\n${v310}\n~~~\n${whatsNewSentinel("3.2.0")}`;
    expect(hasWhatsNewSentinel(markdown, "3.1.0")).toBe(false);
    expect(hasWhatsNewSentinel(markdown, "3.2.0")).toBe(true);
    expect(hasWhatsNewSentinel(markdown, "3.2")).toBe(false);
  });

  it.each([
    "3.1.0\n<!-- injected -->",
    "3.1.0 --> <!-- injected",
    "3.1.0 beta",
    "",
  ])("rejects unsafe version token %j", (version) => {
    expect(() => whatsNewSentinel(version)).toThrow(RangeError);
  });
});

describe("findUniqueWhatsNewSentinel", () => {
  const files = [
    { path: "one.md" },
    { path: "two.md" },
    { path: "three.md" },
  ];

  it("returns none, found, and ambiguous for abstract file values", async () => {
    const none = await findUniqueWhatsNewSentinel(files, "3.1.0", async () => "plain");
    expect(none).toEqual({ status: "none", matches: [] });

    const found = await findUniqueWhatsNewSentinel(files, async (file) => (
      file.path === "two.md" ? whatsNewSentinel("3.1.0") : "plain"
    ), "3.1.0");
    expect(found).toEqual({ status: "found", file: files[1], matches: [files[1]] });

    const ambiguous = await findUniqueWhatsNewSentinel(files, "3.1.0", async (file) => (
      file.path === "three.md" ? "plain" : whatsNewSentinel("3.1.0")
    ));
    expect(ambiguous).toEqual({ status: "ambiguous", matches: [files[0], files[1]] });
  });

  it("propagates read failures instead of silently treating them as no match", async () => {
    const failure = new Error("read failed");
    const read = vi.fn(async (file: { path: string }) => {
      if (file.path === "two.md") throw failure;
      return "plain";
    });
    await expect(findUniqueWhatsNewSentinel(files, "3.1.0", read)).rejects.toBe(failure);
  });
});
