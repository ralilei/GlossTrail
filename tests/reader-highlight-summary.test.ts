// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { appendSummary } from "../src/reader-actions/summary";

describe("highlight summary in the active document", () => {
  it.each([0, 159, 160, 161, 256])("renders %i characters without replacing the selection control", length => {
    const doc = document.implementation.createHTMLDocument();
    const row = doc.createElement("div");
    const control = row.appendChild(doc.createElement("button"));
    const text = "页".repeat(length);
    appendSummary(row, {
      text, color: "#ff0000", comment: "<img src=x>", chapter: "第二章", date: "2026-12-25",
      page: 1, pageLabel: "第 1 页",
    });
    expect(row.firstChild).toBe(control);
    expect(row.querySelector(".obe-hl-dot")).toBeTruthy();
    expect(row.querySelector(".obe-hl-body")?.getAttribute("type")).toBe("button");
    expect(row.querySelector(".obe-hl-text")?.textContent).toBe(length > 160 ? "页".repeat(160) + "…" : text);
    const page = row.querySelector(".obe-hl-page.obe-contents-page");
    expect(page?.textContent).toBe("1");
    expect(page?.getAttribute("aria-label")).toBe("第 1 页");
    expect(row.querySelector(".obe-hl-comment")?.textContent).toBe("<img src=x>");
    expect(row.querySelector("img")).toBeNull();
    expect(row.querySelector(".obe-hl-chapter")?.textContent).toBe("第二章");
    expect(row.querySelector(".obe-contents-date")?.textContent).toBe("2026-12-25");
    expect(row.querySelector(".obe-contents-unavailable")).toBeNull();
  });

  it("shows a missing destination without fabricating a page or metadata", () => {
    const row = document.createElement("div");
    appendSummary(row, {text: "A", color: "red", unavailable: "missing"});
    expect(row.querySelector(".obe-contents-unavailable")?.textContent).toBe("missing");
    expect(row.querySelector(".obe-hl-comment,.obe-hl-chapter,.obe-hl-page,.obe-contents-date")).toBeNull();
  });
});
