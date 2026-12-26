import { describe, expect, it } from "vitest";

describe("M0 browser baseline", () => {
  it("preserves chapter source metadata and reading text in the DOM", () => {
    document.body.innerHTML =
      '<section class="obe-section" data-spine-href="Text/chapter-1.xhtml"><p>中文 📚 reading</p></section>';
    const section = document.querySelector(".obe-section");

    expect(section?.getAttribute("data-spine-href")).toBe("Text/chapter-1.xhtml");
    expect(section?.textContent).toBe("中文 📚 reading");
  });

  it("keeps UTF-16 offsets explicit for surrogate-pair content", () => {
    const text = "中文 📚 reading";
    const start = text.indexOf("📚");

    expect(start).toBe(3);
    expect(text.slice(start, start + "📚".length)).toBe("📚");
    expect("📚".length).toBe(2);
  });
});
