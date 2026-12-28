import MarkdownIt from "markdown-it/browser";
import { describe, expect, it } from "vitest";
import {
  appendMarkdownHighlightV2,
  bookNoteFilename,
  createBookNoteV2,
  decodeHighlightRecordV2,
  decodeMetadata,
  encodeHighlightRecordV2,
  encodeMetadata,
  equivalentHighlightAnchor,
  equivalentHighlightRequest,
  isValidBookId,
  parseAnnotations,
  parseMarkdownV2,
  patchAnnotationMetadata,
  patchAnnotationNote,
  patchHighlightRecordV2,
  patchMarkdownHighlightNoteV2,
  removeMarkdownHighlightEntryV2,
  removeMarkdownHighlightNoteV2,
  resolveBookBinding,
  resolveBookStorageMode,
  serializeHighlightStoreV2,
  shortBookId,
  upsertAnnotation,
  validateHighlightRecordV2,
  parseHighlightStoreV2,
  type AnnotationInput,
  type AnnotationMetadataV1,
  type HighlightRecordV2,
  type MarkdownHighlightEntryInputV2,
} from "../src/annotation-format";

function metadata(annotationId = "ann-1"): AnnotationMetadataV1 {
  return {
    schemaVersion: 1,
    annotationId,
    bookId: "book-1",
    anchor: {
      version: 1,
      format: "epub",
      spineHref: "Text/chapter-1.xhtml",
      elementId: "p-1",
      start: 2,
      end: 9,
      exact: "中文 📚",
      prefix: "前文",
      suffix: "后文",
      normalization: "text-v1",
      contentFingerprint: "sha256:test",
    },
    color: "yellow",
    highlightEnabled: true,
    state: "active",
    createdAt: "2026-09-08T00:00:00.000Z",
    updatedAt: "2026-09-08T00:00:00.000Z",
  };
}

function input(annotationId = "ann-1"): AnnotationInput {
  return {
    metadata: metadata(annotationId),
    heading: "第一章",
    quote: "中文 📚",
    noteMarkdown: "这是一条想法，也可以链接 [[已有笔记]]。",
    backlink: "[返回原文](obsidian://ob-ebook-open?vault=V&book=book-1&annotation=ann-1)",
  };
}

describe("annotation-format", () => {
  it("round-trips UTF-8 metadata through base64url", () => {
    const value = metadata();
    expect(decodeMetadata(encodeMetadata(value))).toEqual(value);
  });

  it("creates and parses a structured annotation without losing the note", () => {
    const result = upsertAnnotation("---\ncustom: keep\n---\n\n# Book\n", input());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const parsed = parseAnnotations(result.markdown);
    expect(parsed.issues).toEqual([]);
    expect(parsed.annotations).toHaveLength(1);
    expect(parsed.annotations[0].quote).toBe("中文 📚");
    expect(parsed.annotations[0].noteMarkdown).toContain("[[已有笔记]]");
    expect(result.markdown).toContain("custom: keep");
  });

  it("updates only the target annotation block", () => {
    const first = upsertAnnotation("# Book\n\n自由编辑\n", input("ann-1"));
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = upsertAnnotation(first.markdown, {
      ...input("ann-1"),
      noteMarkdown: "更新后的想法",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.markdown).toContain("自由编辑");
    expect(second.markdown).toContain("更新后的想法");
    expect(second.markdown).not.toContain("这是一条想法");
  });

  it("patches note and metadata without losing heading or backlink", () => {
    const first = upsertAnnotation("# Book\n", input());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const notePatched = patchAnnotationNote(first.markdown, "ann-1", "新的想法");
    expect(notePatched.ok).toBe(true);
    if (!notePatched.ok) return;

    const metadataPatched = patchAnnotationMetadata(notePatched.markdown, "ann-1", {
      color: "blue",
      highlightEnabled: false,
      updatedAt: "2026-09-08T01:00:00.000Z",
    });
    expect(metadataPatched.ok).toBe(true);
    if (!metadataPatched.ok) return;

    const parsed = parseAnnotations(metadataPatched.markdown);
    expect(parsed.issues).toEqual([]);
    expect(parsed.annotations[0].heading).toBe("第一章");
    expect(parsed.annotations[0].backlink).toContain("ob-ebook-open");
    expect(parsed.annotations[0].noteMarkdown).toBe("新的想法");
    expect(parsed.annotations[0].metadata.color).toBe("blue");
    expect(parsed.annotations[0].metadata.highlightEnabled).toBe(false);
  });

  it("round-trips an archived metadata patch without losing the annotation", () => {
    const first = upsertAnnotation("# Book\n", input());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const archived = patchAnnotationMetadata(first.markdown, "ann-1", {
      state: "archived",
      highlightEnabled: false,
      updatedAt: "2026-09-08T02:00:00.000Z",
    });
    expect(archived.ok).toBe(true);
    if (!archived.ok) return;

    const parsed = parseAnnotations(archived.markdown);
    expect(parsed.issues).toEqual([]);
    expect(parsed.annotations).toHaveLength(1);
    expect(parsed.annotations[0].quote).toBe("中文 📚");
    expect(parsed.annotations[0].noteMarkdown).toContain("[[已有笔记]]");
    expect(parsed.annotations[0].metadata.state).toBe("archived");
    expect(parsed.annotations[0].metadata.highlightEnabled).toBe(false);
    expect(parsed.annotations[0].metadata.updatedAt).toBe("2026-09-08T02:00:00.000Z");
  });

  it("ignores marker-like text inside fenced code", () => {
    const markdown = [
      "# Example",
      "```markdown",
      "<!-- obebook:annotation fake begin -->",
      "<!-- obebook:annotation fake end -->",
      "```",
      "",
    ].join("\n");

    const parsed = parseAnnotations(markdown);
    expect(parsed.annotations).toEqual([]);
    expect(parsed.issues).toEqual([]);
  });

  it("reports duplicate and incomplete markers instead of guessing", () => {
    const first = upsertAnnotation("", input("duplicate"));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const duplicateMarkdown = `${first.markdown}\n${first.markdown}`;
    const parsed = parseAnnotations(duplicateMarkdown + "\n<!-- obebook:annotation broken begin -->\n");
    expect(parsed.issues.some((issue) => issue.code === "duplicate-id")).toBe(true);
    expect(parsed.issues.some((issue) => issue.code === "missing-end")).toBe(true);
  });

  it("escapes marker-like note lines and restores them on parse", () => {
    const result = upsertAnnotation("", {
      ...input(),
      noteMarkdown: "before\n<!-- obebook:annotation fake begin -->\nafter",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const parsed = parseAnnotations(result.markdown);
    expect(parsed.issues).toEqual([]);
    expect(parsed.annotations[0].noteMarkdown).toContain("<!-- obebook:annotation fake begin -->");
  });

  it("validates v2 records strictly without changing the v1 codec", () => {
    const record: HighlightRecordV2 = {
      schemaVersion: 2,
      annotationId: "ann-v2",
      bookId: "book-v2",
      anchor: {
        kind: "text",
        version: 1,
        format: "epub",
        spineHref: "Text/chapter.xhtml",
        start: 1,
        end: 3,
        exact: "😀",
        prefix: "前",
        suffix: "后",
        normalization: "text-v1",
        contentFingerprint: "sha256:test",
        extraAnchorField: { preserved: true },
      },
      color: "green",
      projectionState: "pending",
      createdAt: "2026-09-08T00:00:00.000Z",
      updatedAt: "2026-09-08T00:00:00.000Z",
      extraRecordField: "preserve-me",
    };

    expect(validateHighlightRecordV2(record)).toMatchObject({ ok: true });
    expect(decodeHighlightRecordV2(encodeHighlightRecordV2(record))).toEqual(record);
    expect(patchHighlightRecordV2(record, { color: "blue" })).toMatchObject({
      ok: true,
      record: { color: "blue", extraRecordField: "preserve-me" },
    });
    expect(validateHighlightRecordV2({ ...record, annotationId: "../unsafe" }).ok).toBe(false);
    expect(validateHighlightRecordV2({ ...record, anchor: { ...record.anchor, start: 3, end: 3 } }).ok).toBe(false);
    expect(validateHighlightRecordV2({ ...record, schemaVersion: 3 } as unknown)).toMatchObject({ ok: false, readOnly: true });
    expect(validateHighlightRecordV2({ ...record, anchor: { kind: "unresolved", version: 1, format: "epub", reason: "legacy-location-missing", exact: "old" } }).ok).toBe(false);
    expect(validateHighlightRecordV2({ ...record, anchor: { kind: "unresolved", version: 1, format: "epub", reason: "legacy-location-missing", exact: "old" } }, { allowUnresolved: true }).ok).toBe(true);
    expect(validateHighlightRecordV2({
      ...record,
      anchor: { ...record.anchor, spineHref: "x/".repeat(300) },
    }).issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: "anchor.spineHref" })]));
    expect(validateHighlightRecordV2({
      ...record,
      anchor: { ...record.anchor, end: 4 },
    }).issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: "anchor" })]));
    expect(equivalentHighlightAnchor(record.anchor, { ...record.anchor, extraAnchorField: "changed" })).toBe(true);
    expect(equivalentHighlightAnchor(record.anchor, { ...record.anchor, start: 2 })).toBe(false);
    expect(equivalentHighlightRequest(record, { ...record })).toBe(true);
  });

  it("parses a mixed legacy/v2 highlight store without rewriting legacy records", () => {
    const v2: HighlightRecordV2 = {
      schemaVersion: 2,
      annotationId: "ann-v2",
      bookId: "book-v2",
      anchor: {
        kind: "text",
        version: 1,
        format: "epub",
        spineHref: "Text/chapter.xhtml",
        start: 0,
        end: 3,
        exact: "old",
        prefix: "",
        suffix: "",
        normalization: "text-v1",
        contentFingerprint: "sha256:test",
      },
      color: "yellow",
      projectionState: "detached",
      createdAt: "2026-09-08T00:00:00.000Z",
      updatedAt: "2026-09-08T00:00:00.000Z",
      deletedAt: "2026-09-08T01:00:00.000Z",
    };
    const store = {
      "Books/example.epub": [
        { id: "legacy-1", text: "old", block: 1 },
        v2,
      ],
    };
    const parsed = parseHighlightStoreV2(store);
    expect(parsed.ok).toBe(true);
    expect(parsed.legacy["Books/example.epub"]).toEqual([{ id: "legacy-1", text: "old", block: 1 }]);
    expect(parsed.v2["Books/example.epub"]).toEqual([v2]);
    expect(serializeHighlightStoreV2(store)).toContain('"legacy-1"');

    const invalidStore = { "Books/example.epub": [{ ...v2, anchor: { ...v2.anchor, end: 2 } }] };
    expect(parseHighlightStoreV2(invalidStore)).toMatchObject({ ok: false, readOnly: true });
    expect(parseHighlightStoreV2({ "Books/example.epub": [{ ...v2, anchor: { ...v2.anchor }, schemaVersion: 3 }] })).toMatchObject({
      ok: false,
      readOnly: true,
      issues: [expect.objectContaining({ code: "higher-schema" })],
    });
    expect(parseHighlightStoreV2({ "Books/example.epub": [v2, { ...v2 }] })).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ code: "duplicate-id" })],
    });
  });

  it("rejects malformed source URI shapes instead of accepting arbitrary paths", () => {
    const valid = bookNote([markdownEntry()]);
    const missingVault = valid.replace("vault=Vault&", "");
    expect(parseMarkdownV2(missingVault, "book-v2").issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-link" })]));

    const arbitraryPath = valid.replace("obsidian://ob-ebook-open?", "obsidian://ob-ebook-open/arbitrary?");
    expect(parseMarkdownV2(arbitraryPath, "book-v2").issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-link" })]));
  });

  it("rejects empty or structurally reserved note content", () => {
    const valid = bookNote([markdownEntry()]);
    expect(patchMarkdownHighlightNoteV2(valid, "ann-v2", "")).toMatchObject({ ok: false, code: "invalid-entry" });
    expect(patchMarkdownHighlightNoteV2(valid, "ann-v2", "#### 笔记\n\n重复标题")).toMatchObject({ ok: false, code: "ambiguous-structure" });
    expect(patchMarkdownHighlightNoteV2(valid, "ann-v2", "[额外回链](obsidian://ob-ebook-open?vault=Vault&book=book-v2&annotation=other)")).toMatchObject({ ok: false, code: "multiple-links" });
    expect(patchMarkdownHighlightNoteV2(valid, "ann-v2", "```\n未闭合围栏")).toMatchObject({ ok: false, code: "ambiguous-structure" });
    expect(parseMarkdownV2(valid.replace("保留这段自由编辑", "```"), "book-v2")).toMatchObject({ ok: false, readOnly: true });
  });

  it("writes the temporary top-level managed heading without a duplicate book title", () => {
    const created = createBookNoteV2({
      bookId: "book-v2",
      title: "示例书",
      entries: [markdownEntry()],
    });
    expect(created).toMatchObject({ ok: true });
    if (!created.ok) return;
    expect(created.markdown).not.toContain("# 《示例书》");
    expect(created.markdown).toContain("# 高亮与笔记");
    expect(parseMarkdownV2(created.markdown, "book-v2")).toMatchObject({ ok: true, entries: [{ chapterLabel: "第二章" }] });

    const legacyTemplate = created.markdown.replace("# 高亮与笔记", "# 《示例书》\n\n## 高亮与笔记");
    expect(parseMarkdownV2(legacyTemplate, "book-v2")).toMatchObject({ ok: true, entries: [{ chapterLabel: "第二章" }] });
  });

  it("validates book-level entry identity and output before creating a v2 note", () => {
    expect(createBookNoteV2({
      bookId: "book-v2",
      title: "示例书",
      entries: [markdownEntry()],
    })).toMatchObject({ ok: true });
    expect(createBookNoteV2({
      bookId: "book-v2",
      title: "示例书",
      entries: [{ ...markdownEntry(), bookId: "book-other" }],
    })).toMatchObject({ ok: false });
    expect(createBookNoteV2({
      bookId: "book-v2",
      title: "示例书",
      entries: [markdownEntry(), markdownEntry()],
    })).toMatchObject({ ok: false });
  });

  it("derives stable filenames from injected IDs rather than title or path", () => {
    expect(isValidBookId("book-1")).toBe(true);
    expect(isValidBookId("book/1")).toBe(false);
    expect(shortBookId("book-a")).toBe(shortBookId("book-a"));
    expect(shortBookId("book-a")).not.toBe(shortBookId("book-b"));
    expect(bookNoteFilename("Same title / unsafe?", "book-a")).toMatch(/^Same title - unsafe---[a-z0-9]+\.md$/);
    expect(bookNoteFilename("Same title / unsafe?", "book-a")).not.toBe(bookNoteFilename("Same title / unsafe?", "book-b"));
  });

  it("keeps new EPUBs on schema2 while preserving explicit legacy modes", () => {
    expect(resolveBookStorageMode({ extension: "epub" })).toBe("schema2");
    expect(resolveBookStorageMode({ extension: "epub", linkedNoteMode: "markdown-v1" })).toBe("markdown-v1");
    expect(resolveBookStorageMode({ extension: "epub", hasLegacyJson: true })).toBe("legacy-json");
    expect(resolveBookStorageMode({ extension: "pdf", linkedNoteMode: "markdown-v1" })).toBe("legacy-json");
    expect(resolveBookStorageMode({ extension: "epub", explicitMode: "legacy-json" })).toBe("legacy-json");
  });

  it("resolves a moved note by bookId and reports missing or duplicate bindings", () => {
    expect(resolveBookBinding({
      bookId: "book-1",
      currentBookPath: "Books/renamed.epub",
      boundNotePath: "Reading/Books/old.md",
      candidates: [{ path: "Reading/Books/new.md", bookId: "book-1" }],
    })).toMatchObject({ status: "bound", bookId: "book-1", notePath: "Reading/Books/new.md", pathChanged: true });
    expect(resolveBookBinding("book-1", "Books/book.epub", [])).toMatchObject({ status: "missing", bookId: "book-1" });
    expect(resolveBookBinding({
      bookId: "book-1",
      currentBookPath: "Books/book.epub",
      candidates: [
        { path: "a.md", bookId: "book-1" },
        { path: "b.md", bookId: "book-1" },
      ],
    })).toMatchObject({ status: "duplicate", reason: "duplicate-book-id" });
    expect(resolveBookBinding({
      bookId: "book-1",
      currentBookPath: "Books/book.epub",
      candidates: [{ path: "other.md", bookId: "book-2" }],
    })).toMatchObject({ status: "repair", reason: "book-id-mismatch" });
  });

  function markdownEntry(annotationId = "ann-v2", noteMarkdown?: string): MarkdownHighlightEntryInputV2 {
    return {
      annotationId,
      bookId: "book-v2",
      chapterLabel: "第二章",
      excerptMarkdown: "> 思考让知识产生连接。",
      ...(noteMarkdown !== undefined ? { noteMarkdown } : {}),
      sourceLink: `obsidian://ob-ebook-open?vault=Vault&book=book-v2&annotation=${annotationId}`,
    };
  }

  function bookNote(entries: readonly MarkdownHighlightEntryInputV2[] = [], freeMarkdown = "## 我的整理\n\n保留这段自由编辑") {
    const created = createBookNoteV2({
      bookId: "book-v2",
      title: "示例书",
      author: "作者",
      frontmatter: { custom_field: "keep-me" },
      entries,
      freeMarkdown,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.message);
    return created.markdown;
  }

  it("round-trips a readable Markdown v2 note and preserves unknown frontmatter", () => {
    const parsed = parseMarkdownV2(bookNote([markdownEntry("ann-v2", "与 [[知识积累]] 有关。\n\n- 一点记录")]), "book-v2");
    expect(parsed.ok).toBe(true);
    expect(parsed.issues).toEqual([]);
    expect(parsed.frontmatter.custom_field).toBe("keep-me");
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]).toMatchObject({
      annotationId: "ann-v2",
      bookId: "book-v2",
      chapterLabel: "第二章",
      noteMarkdown: "与 [[知识积累]] 有关。\n\n- 一点记录",
      sourceLink: "obsidian://ob-ebook-open?vault=Vault&book=book-v2&annotation=ann-v2",
    });
    expect(parsed.entries[0].revision).toMatch(/^fnv1a64-[a-f0-9]{16}$/);
    expect(parsed.entries[0].sourceRange.end).toBeGreaterThan(parsed.entries[0].sourceRange.start);
    expect(parsed.entries[0].sourceRangeUtf16!.end).toBeGreaterThan(parsed.entries[0].sourceRangeUtf16!.start);
    expect(parsed.entries[0].noteRange?.end).toBeGreaterThan(parsed.entries[0].noteRange?.start ?? 0);
    expect(parsed.source).toContain("## 我的整理");
    expect(parsed.source).not.toContain("obebook:annotation");
  });

  it.each(["> 文字 📚", "> 第一行\n>\n> 末行 📚  "])("retains the quote and ranges before its inline return link (%s)", (excerptMarkdown) => {
    const entry = { ...markdownEntry(), excerptMarkdown, noteMarkdown: "原札记" };
    const source = bookNote([entry]).replace(/\n/g, "\r\n");
    expect(source).toContain(`${excerptMarkdown.replace(/\n/g, "\r\n")} [\u21a9\ufe0e](${entry.sourceLink})\r\n\r\n#### 笔记`);
    const parsed = parseMarkdownV2(source, entry.bookId);
    expect(parsed).toMatchObject({ ok: true, entries: [{ excerptMarkdown, sourceLink: entry.sourceLink, noteMarkdown: "原札记" }] });
    const { sourceRange, sourceRangeUtf16, revision } = parsed.entries[0];
    const bytes = new TextEncoder().encode(source);
    const expected = excerptMarkdown.replace(/\n/g, "\r\n");
    expect(new TextDecoder().decode(bytes.subarray(sourceRange.start, sourceRange.end))).toBe(expected);
    expect(source.slice(sourceRangeUtf16!.start, sourceRangeUtf16!.end)).toBe(expected);
    const updated = patchMarkdownHighlightNoteV2(source, entry.annotationId, "新札记", revision, entry.bookId);
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.markdown.split("#### 笔记")[0]).toBe(source.split("#### 笔记")[0]);
    expect(updated.markdown.slice(updated.markdown.indexOf("## 我的整理"))).toBe(source.slice(source.indexOf("## 我的整理")));
    expect(parseMarkdownV2(updated.markdown, entry.bookId)).toMatchObject({ ok: true, entries: [{ excerptMarkdown, noteMarkdown: "新札记" }] });
  });

  it.each([">     indented", "> ```js\n> code\n> ```"])("keeps a backlink clickable and preserves code in an older excerpt (%s)", excerptMarkdown => {
    const entry = { ...markdownEntry(), excerptMarkdown };
    const source = bookNote([entry]);
    expect(parseMarkdownV2(source, entry.bookId)).toMatchObject({ ok: true, entries: [{ excerptMarkdown, sourceLink: entry.sourceLink }] });
    const html = new MarkdownIt("commonmark").render(source);
    expect(html).toContain("<pre><code");
    expect(html).toContain(`href="${entry.sourceLink.replaceAll("&", "&amp;")}">↩︎</a>`);
  });

  it.each([
    ["> [example][ref]\n>\n> [ref]: https://example.test/", '<a href="https://example.test/">example</a>'],
    ["> title\n> ---", "<h2>title</h2>"],
  ])("keeps older quotation block structure (%s)", (excerptMarkdown, preservedHtml) => {
    const entry = { ...markdownEntry(), excerptMarkdown };
    const source = bookNote([entry]);
    const html = new MarkdownIt("commonmark").render(source);
    expect(html).toContain(preservedHtml);
    expect(html).toContain(`href="${entry.sourceLink.replaceAll("&", "&amp;")}">↩︎</a>`);
    expect(parseMarkdownV2(source, entry.bookId)).toMatchObject({ ok: true, entries: [{ excerptMarkdown, sourceLink: entry.sourceLink }] });
  });

  it("rejects text after an inline return link as an ambiguous edit", () => {
    const entry = markdownEntry();
    const source = bookNote([entry]).replace(`(${entry.sourceLink})`, `(${entry.sourceLink}) other text`);
    expect(patchMarkdownHighlightNoteV2(source, entry.annotationId, "新札记")).toMatchObject({
      ok: false, code: "ambiguous-structure", readOnly: true,
    });
  });

  it("scans fences, preserves CRLF, and patches only the target note", () => {
    const base = bookNote([markdownEntry("ann-v2", "旧想法"), markdownEntry("ann-two", "另一条")]);
    const crlf = base.replace(/\n/g, "\r\n").replace("保留这段自由编辑", "```markdown\r\n### not-an-entry\r\n[link](obsidian://ob-ebook-open?book=bad&annotation=bad)\r\n```\r\n\r\n保留这段自由编辑");
    const parsed = parseMarkdownV2(crlf, "book-v2");
    expect(parsed.ok).toBe(true);
    expect(parsed.entries).toHaveLength(2);
    const beforeFreeArea = crlf.slice(crlf.indexOf("## 我的整理"));
    const patched = patchMarkdownHighlightNoteV2(crlf, "ann-v2", "更新后的想法\n- 保留 CRLF", parsed.entries[0].revision, "book-v2");
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;
    expect(patched.markdown).toContain("\r\n#### 笔记\r\n\r\n更新后的想法\r\n- 保留 CRLF");
    expect(patched.markdown).toContain(beforeFreeArea);
    expect(parseMarkdownV2(patched.markdown, "book-v2").entries[1].noteMarkdown).toBe("另一条");
    expect(patched.markdown).toContain("### not-an-entry");
  });

  it("rejects missing, duplicate, multiple, and mismatched source links as read-only", () => {
    const valid = bookNote([markdownEntry()]);
    const missing = valid.replace("[↩︎](obsidian://ob-ebook-open?vault=Vault&book=book-v2&annotation=ann-v2)", "[普通链接](https://example.test)");
    expect(parseMarkdownV2(missing, "book-v2")).toMatchObject({ ok: false, readOnly: true });
    expect(parseMarkdownV2(missing, "book-v2").issues.some((issue) => issue.code === "missing-link")).toBe(true);

    const duplicate = valid.replace("## 我的整理", "### 第二章\n\n> duplicate\n\n[↩︎](obsidian://ob-ebook-open?vault=Vault&book=book-v2&annotation=ann-v2)\n\n## 我的整理");
    expect(parseMarkdownV2(duplicate, "book-v2").issues.some((issue) => issue.code === "duplicate-id")).toBe(true);

    const multiple = valid.replace("[↩︎](obsidian://ob-ebook-open?vault=Vault&book=book-v2&annotation=ann-v2)", "[↩︎](obsidian://ob-ebook-open?vault=Vault&book=book-v2&annotation=ann-v2) [再次返回](obsidian://ob-ebook-open?vault=Vault&book=book-v2&annotation=ann-other)");
    expect(parseMarkdownV2(multiple, "book-v2").issues.some((issue) => issue.code === "multiple-links")).toBe(true);

    const mismatch = valid.replace("book=book-v2", "book=book-other");
    expect(parseMarkdownV2(mismatch, "book-v2").issues.some((issue) => issue.code === "book-id-mismatch")).toBe(true);
    expect(patchMarkdownHighlightNoteV2(mismatch, "ann-v2", "must not write", undefined, "book-v2")).toMatchObject({ ok: false, readOnly: true });
  });

  it("treats higher schema and ambiguous regions as read-only", () => {
    const higher = bookNote([markdownEntry()]).replace("schema_version: 2", "schema_version: 3");
    expect(parseMarkdownV2(higher)).toMatchObject({ ok: false, readOnly: true });
    expect(parseMarkdownV2(higher).issues.some((issue) => issue.code === "higher-schema")).toBe(true);
    expect(appendMarkdownHighlightV2(higher, markdownEntry("ann-new"))).toMatchObject({ ok: false, readOnly: true });

    const duplicateRegion = bookNote([markdownEntry()]).replace("## 我的整理", "## 高亮与笔记\n\n## 我的整理");
    expect(parseMarkdownV2(duplicateRegion).issues.some((issue) => issue.code === "duplicate-managed-region")).toBe(true);
    expect(removeMarkdownHighlightEntryV2(duplicateRegion, "ann-v2")).toMatchObject({ ok: false, readOnly: true });
  });

  it("creates, removes a note exactly, and then removes only the target entry", () => {
    const initial = bookNote([markdownEntry()]).replace(" [↩︎]", "\n\n[返回原文]");
    const withNote = patchMarkdownHighlightNoteV2(initial, "ann-v2", "可选笔记", undefined, "book-v2");
    expect(withNote.ok).toBe(true);
    if (!withNote.ok) return;
    expect(parseMarkdownV2(withNote.markdown, "book-v2").entries[0].noteMarkdown).toBe("可选笔记");

    const parsed = parseMarkdownV2(withNote.markdown, "book-v2");
    const removedNote = removeMarkdownHighlightNoteV2(withNote.markdown, "ann-v2", parsed.entries[0].revision, "book-v2");
    expect(removedNote.ok).toBe(true);
    if (!removedNote.ok) return;
    expect(removedNote.markdown).not.toContain("#### 笔记");
    expect(removedNote.markdown).toContain("[返回原文](obsidian://ob-ebook-open?vault=Vault&book=book-v2&annotation=ann-v2)");

    const removedEntry = removeMarkdownHighlightEntryV2(removedNote.markdown, "ann-v2", { expectedBookId: "book-v2" });
    expect(removedEntry.ok).toBe(true);
    if (!removedEntry.ok) return;
    const final = parseMarkdownV2(removedEntry.markdown, "book-v2");
    expect(final.entries).toHaveLength(0);
    expect(removedEntry.markdown).toContain("## 我的整理");
    expect(removedEntry.markdown).not.toContain("ann-v2");
  });

  it("does not create a missing bound file implicitly and reports stale revisions", () => {
    expect(appendMarkdownHighlightV2("", markdownEntry())).toMatchObject({ ok: false, code: "missing-bound-note" });
    const initial = bookNote([markdownEntry()]);
    const parsed = parseMarkdownV2(initial, "book-v2");
    expect(patchMarkdownHighlightNoteV2(initial, "ann-v2", "stale", "not-current", "book-v2")).toMatchObject({ ok: false, code: "revision-mismatch", currentRevision: parsed.entries[0].revision });
  });
});
