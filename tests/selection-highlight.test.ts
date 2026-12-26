import { describe, expect, it, vi } from "vitest";
import {
  persistHighlightsBatch,
  rangeIntersectsExistingHighlight,
  validateReaderSelection,
} from "../src/selection-highlight";

function textNode(selector: string): Text {
  const node = document.querySelector(selector)?.firstChild;
  if (!(node instanceof Text)) throw new Error(`text missing: ${selector}`);
  return node;
}

function selection(start: Text, end: Text): Range {
  const range = document.createRange();
  range.setStart(start, 0);
  range.setEnd(end, end.nodeValue?.length ?? 0);
  return range;
}

describe("reader selection validation", () => {
  it("requires both endpoints in the flow and preserves a pending range snapshot", () => {
    document.body.innerHTML = '<div id="flow"><section class="obe-section"><p>one</p><p>two</p></section></div>';
    const flow = document.querySelector("#flow");
    if (!(flow instanceof Element)) throw new Error("flow missing");
    const range = selection(textNode("p"), document.querySelectorAll("p")[1].firstChild as Text);

    const result = validateReaderSelection(range, flow, { requireSection: true });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.range).not.toBe(range);
    expect(result.range.toString()).toBe("onetwo");
    expect(result.section?.className).toBe("obe-section");
  });

  it("accepts a normal legacy paragraph inside the reader section", () => {
    document.body.innerHTML = '<div id="flow"><section class="obe-section"><p>one</p><p>two</p></section></div>';
    const flow = document.querySelector("#flow");
    if (!(flow instanceof Element)) throw new Error("flow missing");
    const paragraphs = document.querySelectorAll("p");
    const range = selection(paragraphs[0].firstChild as Text, paragraphs[1].firstChild as Text);

    expect(validateReaderSelection(range, flow, {
      requireSection: true,
      rejectUnsupportedLegacy: true,
    })).toMatchObject({ ok: true });
  });

  it("rejects cross-section ranges before any format-specific fallback", () => {
    document.body.innerHTML = '<div id="flow"><section class="obe-section"><p>one</p></section><section class="obe-section"><p>two</p></section></div>';
    const flow = document.querySelector("#flow");
    if (!(flow instanceof Element)) throw new Error("flow missing");
    const sections = document.querySelectorAll("section");
    const range = selection(sections[0].querySelector("p")!.firstChild as Text, sections[1].querySelector("p")!.firstChild as Text);

    expect(validateReaderSelection(range, flow, { requireSection: true })).toMatchObject({
      ok: false,
      reason: "cross-section",
    });
  });

  it("rejects unsupported legacy content as a whole selection", () => {
    document.body.innerHTML = [
      '<div id="flow"><section class="obe-section">',
      "<p>before</p><pre>code</pre><table><tbody><tr><td>cell</td></tr></tbody></table><h5>heading</h5>",
      "</section></div>",
    ].join("");
    const flow = document.querySelector("#flow");
    if (!(flow instanceof Element)) throw new Error("flow missing");

    for (const selector of ["pre", "td", "h5"]) {
      const node = textNode(selector);
      const nonEmpty = document.createRange();
      nonEmpty.setStart(node, 0);
      nonEmpty.setEnd(node, node.length);
      expect(validateReaderSelection(nonEmpty, flow, {
        requireSection: true,
        rejectUnsupportedLegacy: true,
      })).toMatchObject({ ok: false, reason: "unsupported-block" });
    }
  });

  it("still checks a highlight at the end of an unbounded candidate list", () => {
    const root = document.createElement("div"), range = document.createRange();
    const first = document.createElement("span"), last = document.createElement("span");
    first.className = last.className = "obe-hl";
    root.append(first, last); range.selectNode(last);
    expect(range.intersectsNode(first)).toBe(false);
    const many = Array<Element>(220_000).fill(first);
    many[many.length - 1] = last;
    // Use the real Range against these nodes without building a huge document.
    vi.spyOn(root, "querySelectorAll").mockReturnValue(many as unknown as NodeListOf<Element>);
    expect(rangeIntersectsExistingHighlight(range, root)).toBe(true);
  });

  it("rejects overlap and nesting instead of partially wrapping a range", () => {
    document.body.innerHTML = '<div id="flow"><section class="obe-section"><p>before <span class="obe-hl" data-hl-id="old">existing</span> after</p></section></div>';
    const flow = document.querySelector("#flow");
    if (!(flow instanceof Element)) throw new Error("flow missing");
    const paragraph = document.querySelector("p")!;
    const existing = document.querySelector(".obe-hl")!;
    const overlapping = document.createRange();
    overlapping.setStart(paragraph.firstChild!, 0);
    overlapping.setEnd(existing.firstChild!, existing.textContent?.length ?? 0);
    expect(validateReaderSelection(overlapping, flow, { requireSection: true, rejectExistingHighlights: true })).toMatchObject({
      ok: false,
      reason: "overlap",
    });

    const nested = document.createRange();
    nested.selectNodeContents(existing);
    expect(validateReaderSelection(nested, flow, { requireSection: true, rejectExistingHighlights: true })).toMatchObject({
      ok: false,
      reason: "overlap",
    });
  });
});

describe("highlight batch persistence", () => {
  it("does not publish or save a partial batch when writing fails", async () => {
    const disk = { "book.epub": [{ id: "old", text: "old" }] };
    let writes = 0;
    const result = await persistHighlightsBatch(
      async () => disk,
      async () => {
        writes += 1;
        throw new Error("disk full");
      },
      "book.epub",
      [{ id: "new", text: "new" }],
    );

    expect(result).toMatchObject({ ok: false, reason: "persistence-failed" });
    expect(writes).toBe(1);
    expect(disk["book.epub"]).toEqual([{ id: "old", text: "old" }]);
  });

  it("does not write a conflicting batch", async () => {
    let writes = 0;
    const result = await persistHighlightsBatch(
      async () => ({ "book.epub": [{ id: "same", text: "old" }] }),
      async () => { writes += 1; },
      "book.epub",
      [{ id: "same", text: "new" }],
    );

    expect(result).toEqual({ ok: false, reason: "highlight-conflict" });
    expect(writes).toBe(0);
  });
});
