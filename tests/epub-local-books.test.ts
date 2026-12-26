// @ts-ignore The local-only input files are never part of a distribution.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { VaultAdapter } from "../src/data/adapter-contracts";
import { epubImagePointHints, EPUB_TEXT_NORMALIZATION, okResult } from "../src/data/contracts";
import type { PublicationContentSection } from "../src/data/publication-contracts";
import { captureV3Selection, renderG2Content, renderedEpubImages } from "../src/data/g2-content-renderer";
import { applyEpubPresentation } from "../src/epub-presentation";
import { readReaderPreferences } from "../src/reader-settings";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import { visibleReaderTextPoint } from "../src/reader-ui";
import * as readerRuntime from "../src/v3-reader-orchestration.js";

type ReaderHost = {
  pager: { flow: HTMLElement; clip: HTMLElement; cols: number; scrollMode: boolean };
  _v3Sections: readonly PublicationContentSection[];
  _v3BookId: string;
  _v3BookDocument: { source: { sha256: string } };
  _v3Session: { currentGeneration: number };
};
type ReaderPoint = { payload: { href: string; sectionIndex?: number; image?: { cfiPath: string }; cfi?: string } };
const captureV3ReflowPoint: (reader: ReaderHost) => ReaderPoint | null = Reflect.get(readerRuntime, "captureV3ReflowPoint");
const v3CurrentResumeSelection: (reader: ReaderHost) => ReaderPoint | null = Reflect.get(readerRuntime, "v3CurrentResumeSelection");
function readerFor(flow: HTMLElement, clip: HTMLElement, sections: readonly PublicationContentSection[], sha256: string): ReaderHost {
  return { pager: { flow, clip, cols: 1, scrollMode: false }, _v3Sections: sections,
    _v3BookId: "field-book", _v3BookDocument: { source: { sha256 } }, _v3Session: { currentGeneration: 1 } };
}

// Keep the real book's nodes but put each chapter in its own synthetic column.
// Count work on *unrelated* chapters, not frames or device time.
function probeCaptureCost(flow: HTMLElement, sections: readonly PublicationContentSection[], sha: string, cover: number) {
  const chapters = Array.from(flow.children), doc = flow.ownerDocument, clip = doc.createElement("div");
  const reader = readerFor(flow, clip, sections, sha);
  clip.append(flow);
  const owners = new WeakMap<Node, number>();
  let active = 0, ranges = 0, images = 0;
  const box = (i: number) => new DOMRect((i - active) * 400, 0, 400, 500);
  clip.getBoundingClientRect = () => box(active);
  for (const [i, chapter] of chapters.entries()) {
    chapter.getBoundingClientRect = () => box(i);
    chapter.getClientRects = () => [box(i)] as unknown as DOMRectList;
    const nodes = doc.createTreeWalker(chapter, 4);
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) owners.set(node, i);
    for (const [index, { element }] of renderedEpubImages(chapter).entries()) {
      Object.defineProperties(element, { complete: { value: true }, naturalWidth: { value: 20 }, naturalHeight: { value: 30 } });
      element.style.margin = "8px auto";
      element.getClientRects = () => {
        if (i !== active) images++;
        return [new DOMRect(box(i).left + 26, index * 500 + 8, 348, 484)] as unknown as DOMRectList;
      };
    }
  }
  const proto = doc.defaultView!.Range.prototype, original = Object.getOwnPropertyDescriptor(proto, "getClientRects");
  Object.defineProperty(proto, "getClientRects", { configurable: true, value: function(this: Range) {
    const i = owners.get(this.startContainer) ?? -1; if (i !== active) ranges++; return [box(i)];
  } });
  try {
    const targets = [cover, 3, Math.floor(chapters.length / 2), chapters.length - 2];
    for (active of targets) {
      for (const scrollMode of [false, true]) {
        reader.pager.scrollMode = scrollMode;
        for (const capture of [captureV3ReflowPoint, v3CurrentResumeSelection]) {
          ranges = images = 0;
          const start = performance.now(), point = capture(reader);
          expect(point?.payload.href).toBe(sections[active].sourceHref);
          if (capture === captureV3ReflowPoint) expect(point?.payload.sectionIndex).toBe(active);
          if (active === cover) {
            const cfiPath = renderedEpubImages(chapters[cover])[0].cfiPath;
            if (capture === captureV3ReflowPoint) expect(point?.payload.image?.cfiPath).toBe(cfiPath);
            else expect(point?.payload.cfi).toBe(`epubcfi(${cfiPath}@50:0)`);
          }
          if (env.OB_EBOOK_QA_POSITION_COST) console.info(`Spine ${active}: foreign text Range reads ${ranges}; foreign image rect reads ${images}; ${Math.round(performance.now()-start)} ms.`);
          expect(ranges).toBe(0); expect(images).toBe(0);
        }
      }
    }
  } finally { if (original) Object.defineProperty(proto, "getClientRects", original); else Reflect.deleteProperty(proto, "getClientRects"); }
}

// Optional, read-only field fixtures. Assertions cover projection and source identity;
// JSDOM does not provide physical page layout or prove in-viewport placement.
const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
it("looks up cover, title and deep-page positions without measuring leaves in other laid-out chapters", () => {
  const chapters: PublicationContentSection[] = Array.from({ length: 10 }, (_, i) => ({ sourceHref: `chapter-${i}.xhtml`, text: "",
    nodes: i % 2 ? [{ kind: "text", text: "Title" }] : [{ kind: "image", src: "data:image/png;base64,iVBORw0KGgo=", alt: "",
      imageCfiPath: `/6/${2*i+2}!/4/2`, epubPresentation: { image: "illustration" } }],
  }));
  const flow = document.createElement("div"); renderG2Content(flow, chapters); probeCaptureCost(flow, chapters, "a".repeat(64), 0);
});

it.each(["cover", "partial", "undecoded", "changed", "alternate-source", "shifted", "same-chapter", "hidden", "transparent", "hidden-ancestor",
  "invalid-source", "duplicate-href", "invalid-layout", "ambiguous-images", "zero-size"] as const)(
  "only a confirmed chapter plate can avoid the displaced glyph fallback (%s)", mode => {
    const flow = document.createElement("div"), clip = document.createElement("div");
    clip.append(flow);
    const image = { kind: "image", src: "data:image/png;base64,iVBORw0KGgo=", alt: "",
      imageCfiPath: "/6/4!/4/2", epubPresentation: { image: "illustration" } } as const;
    const sections: PublicationContentSection[] = [
      { sourceHref: "letter.xhtml", text: "A", nodes: [{ kind: "text", text: "A" }] },
      { sourceHref: mode === "duplicate-href" ? "letter.xhtml" : "cover.xhtml", text: "",
        nodes: mode === "ambiguous-images" ? [image, { ...image, imageCfiPath: "/6/4!/4/4" }] : [image] },
    ];
    renderG2Content(flow, sections);
    const reader = readerFor(flow, clip, sections, mode === "invalid-source" ? "" : "a".repeat(64));
    const [letter, cover] = Array.from(flow.children), glyph = letter.firstChild!;
    const plate = renderedEpubImages(cover)[0].element;
    const page = new DOMRect(0, 0, 400, 500);
    clip.getBoundingClientRect = () => page;
    letter.getClientRects = () => [new DOMRect(-8000, 0, 400, 500)] as unknown as DOMRectList;
    cover.getClientRects = () => [page] as unknown as DOMRectList;
    if (mode === "changed") plate.setAttribute("src", "data:image/png;base64,AA==");
    if (mode === "alternate-source") Object.defineProperty(plate, "currentSrc", { value: "data:image/png;base64,AA==" });
    if (mode === "hidden") plate.style.visibility = "hidden";
    if (mode === "transparent") plate.style.opacity = "0";
    if (mode === "hidden-ancestor") (cover as HTMLElement).style.opacity = "0";
    if (mode === "invalid-layout") cover.setAttribute("data-section-index", "4");
    if (mode === "same-chapter") cover.append(glyph);
    for (const { element } of renderedEpubImages(cover)) {
      Object.defineProperties(element, { complete: { value: mode !== "undecoded" }, naturalWidth: { value: 40 }, naturalHeight: { value: 50 } });
      element.getClientRects = () => [mode === "partial" ? new DOMRect(0, 90, 400, 410)
        : mode === "shifted" ? new DOMRect(-800, 0, 1200, 500)
        : mode === "zero-size" ? new DOMRect(0, 0, 0, 0) : page] as unknown as DOMRectList;
    }
    let glyphReads = 0;
    const proto = flow.ownerDocument.defaultView!.Range.prototype;
    const original = Object.getOwnPropertyDescriptor(proto, "getClientRects");
    Object.defineProperty(proto, "getClientRects", { configurable: true, value: function(this: Range) {
      if (this.startContainer !== glyph) return [];
      glyphReads++;
      return [new DOMRect(15, mode === "same-chapter" ? -2 : 12, 40, 18)];
    } });
    try {
      const text = visibleReaderTextPoint(flow, clip);
      expect(text?.startContainer).toBe(glyph);
      expect(text?.startOffset).toBe(0);
      for (const capture of [captureV3ReflowPoint, v3CurrentResumeSelection]) {
        glyphReads = 0;
        const point = capture(reader);
        if (mode === "cover") {
          expect(glyphReads).toBe(0);
          expect(point?.payload.href).toBe("cover.xhtml");
        } else {
          expect(glyphReads).toBeGreaterThan(0);
          // An invalid DOM spine mapping rejects both kinds of payload.
          if (mode === "invalid-layout") expect(point).toBeNull();
          else if (mode === "same-chapter") {
            expect(point?.payload.href).toBe("cover.xhtml");
            expect(point?.payload.image).toBeUndefined();
          }
          else expect(point?.payload.href).toBe("letter.xhtml");
        }
      }
    } finally {
      if (original) Object.defineProperty(proto, "getClientRects", original);
      else Reflect.deleteProperty(proto, "getClientRects");
    }
  });

for (const [kind, file] of [["notes", env.OB_EBOOK_QA_NOTE_BOOK], ["album", env.OB_EBOOK_QA_ALBUM_BOOK]] as const) {
  describe.skipIf(!file)(`local EPUB field fixture: ${kind}`, () => {
    it("projects the complete book, preserves note actions, and resolves specific original image occurrences", async () => {
      const bytes = Uint8Array.from(await readFile(file!));
      const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("");
      const ctx = { operationId: "field-book", generation: 1, bookId: "field-book", signal: new AbortController().signal };
      const source = { sourceId: ctx.bookId, format: "epub" as const, relativePath: "library/field-book.epub" };
      const vault = { exists: async () => okResult(ctx.operationId, true), read: async () => okResult(ctx.operationId, bytes) } as unknown as VaultAdapter;
      const t0 = performance.now();
      const open = await new EpubPublicationAdapter(vault).open(source, ctx, { locatorSourceSha256: sha });
      const t1 = performance.now();
      if (!open.ok) throw new Error(`Local book did not open (${open.error.code})`);
      const book = open.value, flow = document.createElement("div");
      try {
        const sections = book.content!(); let yields = 0;
        expect(await renderG2Content(flow, sections, async () => {
          yields++; expect(flow.childNodes.length).toBe(0); await new Promise(resolve => window.setTimeout(resolve, 0)); return true;
        })).toBe(true);
        applyEpubPresentation(flow, readReaderPreferences({}), key => key);
        const t2 = performance.now();
        const rendered = Array.from(flow.children); expect(rendered.length).toBe(sections.length);
        const markers = Array.from(flow.querySelectorAll('img[data-obe-epub-image="marker"]'));
        if (kind === "notes") {
          expect(markers.length).toBeGreaterThanOrEqual(94);
          expect(markers.filter(img => img.closest('[data-obe-ref]') && !img.closest('[data-obe-ref]')!.nextElementSibling?.matches('[data-obe-epub-open-image]')).length).toBeGreaterThanOrEqual(94);
          // Checked against all 48 centered image groups in this edition's XHTML,
          // including heading-before-image and multiple caption paragraphs.
          expect(flow.querySelectorAll('.obe-epub-figure[data-obe-epub-align="center"] > img[data-obe-epub-image="illustration"]')).toHaveLength(48);
        } else {
          const frontMatter = sections.flatMap((section, sectionIndex) =>
            /\/(cover|titlepage|[sx]_0[12])\.xhtml$/.test(section.sourceHref) ? [{ section, sectionIndex }] : []);
          expect(frontMatter.map(({ sectionIndex }) => sectionIndex)).toEqual([0, 1, 2, 3, 54, 55]);
          for (const { section, sectionIndex } of frontMatter) {
            const chapter = rendered[sectionIndex];
            // The source has a non-readable <h1 hidden title=…> ahead of the
            // real cover/title. It must not take a column of its own.
            expect(chapter.firstElementChild?.matches("h1[hidden]:empty"), section.sourceHref).toBe(true);
            const images = renderedEpubImages(chapter);
            const provenance = { sourceId: source.sourceId, generation: ctx.generation, purpose: "resume" as const };
            if (images.length) {
              expect(images).toHaveLength(1);
              const image = { cfiPath: images[0].cfiPath, offset: 0, sourceSha256: sha };
              const capture = await book.captureLocator({ format: "epub", payload: { ...provenance, href: section.sourceHref,
                range: { unit: "utf16", start: 0, end: 0 }, quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "", prefix: "", suffix: "" },
                ...epubImagePointHints(image) } }, ctx);
              if (!capture.ok) throw new Error(`Cover capture failed (${capture.error.code})`);
              expect(await book.resolveLocator(capture.value, ctx)).toMatchObject({ ok: true, value: { status: "exact", payload: { sectionIndex, image } } });
            } else {
              expect(chapter.querySelectorAll(':scope > div[data-obe-epub-align="center"]')).toHaveLength(2);
              const text = chapter.querySelector(":scope > div > div")!.firstChild as Text;
              const point = document.createRange(); point.setStart(text, text.data.indexOf("滚雪球")); point.collapse(true);
              const selection = captureV3Selection(flow, sections, point, provenance);
              expect(selection?.payload).toMatchObject({ href: section.sourceHref, quote: { suffix: expect.stringMatching(/^滚雪球/) } });
              const capture = await book.captureLocator(selection!, ctx);
              if (!capture.ok) throw new Error(`Title capture failed (${capture.error.code})`);
              expect(await book.resolveLocator(capture.value, ctx)).toMatchObject({ ok: true, value: { status: "exact", payload: { sectionIndex } } });
            }
          }
        }
        const counts = rendered.map(el => renderedEpubImages(el).length);
        const cover = counts.findIndex((count, i) => count === 1 && !rendered[i].textContent?.trim());
        expect(cover).toBeGreaterThanOrEqual(0);
        const album = counts.indexOf(Math.max(...counts));
        if (kind === "album") {
          expect(counts.filter(n => n >= 30).sort((a,b) => a-b)).toEqual([45,47]);
          for (const chapter of rendered.filter(el => renderedEpubImages(el).length >= 30)) {
            const photos = renderedEpubImages(chapter);
            const href = sections[Number((chapter as HTMLElement).dataset.sectionIndex)].sourceHref;
            expect(photos.filter(({element}) => element.dataset.obeEpubImage === "illustration").length,
              `${href}: full photographic plates`).toBe(photos.length);
            const noHint = photos.flatMap(({element},i) => element.dataset.obeImageSize === 'hinted'
              && parseFloat(element.style.getPropertyValue('--obe-epub-image-source-width')) > 0
              && Number(element.style.getPropertyValue('--obe-epub-image-ratio')) > 0 ? [] : [i]);
            expect(noHint, `${href}: native size fallbacks (zero-based)`).toEqual([]);
          }
        }
        for (const [sectionIndex, ordinal] of [[cover, 0], [album, counts[album] - 1]]) {
          const { cfiPath } = renderedEpubImages(rendered[sectionIndex])[ordinal];
          const image = { cfiPath, offset: 0.35, sourceSha256: sha };
          const selected = await book.captureLocator({ format: "epub", payload: { sourceId: source.sourceId, generation: ctx.generation,
            purpose: "resume", href: sections[sectionIndex].sourceHref, range: { unit: "utf16", start: 0, end: 0 },
            quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "", prefix: "", suffix: "" }, ...epubImagePointHints(image) } }, ctx);
          if (!selected.ok) throw new Error(`Image capture failed (${selected.error.code})`);
          expect(await book.resolveLocator(selected.value, ctx)).toMatchObject({ ok: true, value: { status: "exact", payload: { sectionIndex, image } } });
        }
        console.info(`Field fixture ${kind}: ${sections.length} sections, ${markers.length} markers, ${Math.max(...counts)} indexed images in the largest section.`);
        if (env.OB_EBOOK_QA_POSITION_COST) {
          console.info(`Adapter open ${Math.round(t1-t0)} ms; DOM projection ${Math.round(t2-t1)} ms including ${yields} UI handoffs (no native layout).`);
          probeCaptureCost(flow, sections, sha, cover);
        }
      } finally { flow.replaceChildren(); await book.close(ctx); }
    }, 120_000);
  });
}
