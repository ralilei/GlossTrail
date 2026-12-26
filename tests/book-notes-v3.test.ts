import { describe, expect, it, vi } from "vitest";

const Buffer = (globalThis as unknown as { Buffer: { from(text: string): Uint8Array } }).Buffer;
import { inspectBookNoteIdentityV3, parseBookNoteV3, patchBookNoteUnitV3 } from "../src/data/book-notes-v3";

const bookId = "123e4567-e89b-12d3-a456-426614174000";
const first = "123e4567-e89b-12d3-a456-426614174001";
const second = "123e4567-e89b-12d3-a456-426614174002";
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

function header(eol = "\n", id = bookId): string {
  return `---${eol}kind: ob-ebook-markdown-book-note${eol}schemaVersion: 1${eol}bookId: ${id}${eol}---${eol}`;
}

function unit(id: string, body: string, eol = "\n", finalEol = eol): string {
  return `<!-- ob-ebook:annotation:start annotationId="${id}" -->${eol}${body}${eol}<!-- ob-ebook:annotation:end annotationId="${id}" -->${finalEol}`;
}

describe("UT-004 frozen V3 note wire", () => {
  it("dispatches a bounded hash window and keeps physical order across completion timing", async () => {
    const original = crypto.subtle.digest.bind(crypto.subtle);
    let active = 0, peak = 0;
    const digest = vi.spyOn(crypto.subtle, "digest").mockImplementation(async (type, data) => {
      active++;
      peak = Math.max(peak, active);
      try { return await original(type, data); }
      finally { active--; }
    });
    const ids = Array.from({ length: 65 }, (_, at) => `123e4567-e89b-12d3-a456-${(at + 1).toString(16).padStart(12, "0")}`);
    try {
      const output = await parseBookNoteV3(utf8(header() + ids.map(id => unit(id, "摘录 📚")).join("")), bookId);
      expect(output.ok).toBe(true);
      if (output.ok) expect(output.value.units.map(value => value.annotationId)).toEqual(ids);
      expect(digest).toHaveBeenCalledTimes(65);
      expect(peak).toBeGreaterThan(1); expect(peak).toBeLessThanOrEqual(16);
      expect(active).toBe(0);
    } finally { digest.mockRestore(); }
  });
  it("hashes raw Unicode UTF-8 bytes, including both marker EOLs, for LF and CRLF", async () => {
    for (const [eol, expected] of [
      ["\n", "sha256:f864edb138ba33337dc1ea09ff6d95c431d3e8d37eb6b5ac2ee734856c6c9ae9"],
      ["\r\n", "sha256:438d12b170fdb2485fbb3bc41fb2840446ae5aac2f173be0482eaf0f99fca169"],
    ]) {
      const content = unit(first, "📚 café 文", eol);
      const note = utf8(`${header(eol)}free${eol}${content}end`);
      const parsed = await parseBookNoteV3(note, bookId);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.value.units).toHaveLength(1);
      const entry = parsed.value.units[0];
      expect(entry.entryHash).toBe(expected);
      expect(note.subarray(entry.start, entry.end)).toEqual(utf8(content));
      expect(entry.start).toBe(utf8(`${header(eol)}free${eol}`).length);
    }
  });

  it("ignores marker-like lines in CommonMark backtick and tilde fences, including longer fences", async () => {
    const fake = `<!-- ob-ebook:annotation:start annotationId="${second}" -->`;
    const content = `${header()}~~~ md\n${fake}\n~~~\n${unit(first, `\`\`\`\` md\n${fake}\n<!-- ob-ebook:annotation:end annotationId="${second}" -->\n\`\`\`\``)}`;
    const result = await parseBookNoteV3(utf8(content), bookId);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.units.map((item) => item.annotationId)).toEqual([first]);
  });

  it("does not open fences inside CommonMark HTML blocks and miss later duplicate markers", async () => {
    const firstUnit = unit(first, "body");
    for (const html of [
      "<!--\n```\n-->\n",
      "<div>\n```\n\n",
      "<pre>\n~~~\n</pre>\n",
      "<?processing\n```\n?>\n",
      "<![CDATA[\n~~~\n]]>\n",
      "<custom-tag>\n```\n\n",
      "<custom-tag title=\"a>b\">\n~~~\n\n",
      "    indented code\n<custom-tag>\n```\n\n",
      "[label]: /destination\n<custom-tag>\n```\n\n",
    ]) {
      const note = utf8(header() + firstUnit + html + unit(first, "duplicate"));
      expect(await parseBookNoteV3(note, bookId), html).toMatchObject({ ok: false });
    }
  });

  it("recognizes fences after paragraph text even when a type-7 HTML tag cannot interrupt it", async () => {
    const fake = `<!-- ob-ebook:annotation:start annotationId="${second}" -->`;
    for (const prefix of ["paragraph", "paragraph\n    lazy paragraph continuation"]) {
      const note = utf8(header() + unit(first, `${prefix}\n<custom-tag>\n\`\`\`\n${fake}\n\`\`\``));
      const parsed = await parseBookNoteV3(note, bookId);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value.units.map((item) => item.annotationId)).toEqual([first]);
    }
  });

  it("rejects duplicate, malformed, mismatched, misordered and nested markers", async () => {
    const start = (id: string) => `<!-- ob-ebook:annotation:start annotationId="${id}" -->\n`;
    const end = (id: string) => `<!-- ob-ebook:annotation:end annotationId="${id}" -->\n`;
    for (const body of [
      unit(first, "x") + unit(first, "y"),
      end(first) + start(first),
      start(first) + start(second) + end(second) + end(first),
      start(first) + end(second),
      start(first),
      end(first),
      start(first) + `<!-- ob-ebook:annotation:end annotationId="${first}" --> extra\n`,
      start(first.toUpperCase()) + end(first.toUpperCase()),
      start(first) + `\`\`\`\n${end(first)}\`\`\`\n`,
      ` <!-- ob-ebook:annotation:start annotationId="${first}" -->\n`,
    ]) {
      expect(await parseBookNoteV3(utf8(header() + body), bookId), body).toMatchObject({ ok: false });
    }
  });

  it("rejects invalid UTF-8, wrong identity, missing or duplicate frontmatter keys and unknown schemas", async () => {
    for (const text of [
      `body\n${unit(first, "x")}`,
      header().replace(`bookId: ${bookId}`, `bookId: ${second}`),
      header().replace("schemaVersion: 1", "schemaVersion: 2"),
      header().replace("schemaVersion: 1", "schemaVersion: 1\nschemaVersion: 1"),
      header().replace("---\nkind", "---\nbookId: " + bookId + "\nkind"),
      header().replace(bookId, "NOT-A-UUID"),
      header() + unit(first, "x") + header(),
    ]) {
      expect(await parseBookNoteV3(utf8(text), bookId)).toMatchObject({ ok: false });
    }
    expect(await parseBookNoteV3(new Uint8Array([0xff]), bookId)).toMatchObject({ ok: false });
    expect(await parseBookNoteV3(utf8("﻿" + header()), bookId)).toMatchObject({ ok: false });
  });

  it("reads identity from header lines but still rejects invalid UTF-8 in the tail", () => {
    const text = header() + "externally edited free Markdown\n".repeat(1024);
    const valid = utf8(text);
    expect(inspectBookNoteIdentityV3(valid)).toEqual({ ok: true, value: { bookId } });
    const invalidTail = new Uint8Array(valid.length + 1);
    invalidTail.set(valid);
    invalidTail[invalidTail.length - 1] = 0xff;
    expect(inspectBookNoteIdentityV3(invalidTail)).toMatchObject({
      ok: false, code: "invalid", reason: "document is not valid UTF-8",
    });
    expect(inspectBookNoteIdentityV3(utf8("﻿" + header()))).toMatchObject({ ok: false });
  });

  it("patches only the target unit's bytes while preserving free areas, other units and mixed EOLs", async () => {
    const before = `${header("\r\n")}前置\r未管理\n`;
    const oldTarget = unit(first, "old 📚", "\r\n", "\r");
    const between = `free \r\n\`\`\`\n<!-- ob-ebook:annotation:start annotationId="${first}" -->\n\`\`\`\r`;
    const other = unit(second, "autre 📖", "\n", "");
    const after = "\r\n尾\r";
    const original = utf8(before + oldTarget + between + other + after);
    const parsed = await parseBookNoteV3(original, bookId);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const replacement = utf8(unit(first, "edited ✨", "\n", "\r\n"));
    const patched = await patchBookNoteUnitV3(original, bookId, first, parsed.value.units[0].entryHash, replacement);
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;
    const expected = utf8(before + new TextDecoder().decode(replacement) + between + other + after);
    expect(Array.from(patched.value)).toEqual(Array.from(expected));
    expect(original).toEqual(utf8(before + oldTarget + between + other + after));
    const reparsed = await parseBookNoteV3(patched.value, bookId);
    expect(reparsed.ok).toBe(true);
    if (reparsed.ok) expect(reparsed.value.units[1].entryHash).toBe(parsed.value.units[1].entryHash);
    expect(await patchBookNoteUnitV3(utf8(before + unit(first, "externally changed") + between + other + after), bookId, first, parsed.value.units[0].entryHash, replacement)).toMatchObject({ ok: false, code: "conflict" });
    expect(await patchBookNoteUnitV3(original, bookId, first, "sha256:" + "A".repeat(64), replacement)).toMatchObject({ ok: false });
    expect(await patchBookNoteUnitV3(original, bookId, second, parsed.value.units[0].entryHash, replacement)).toMatchObject({ ok: false, code: "conflict" });
    const freeChanged = utf8(before + oldTarget + "external free-area edit\r" + between + other + after);
    const safe = await patchBookNoteUnitV3(freeChanged, bookId, first, parsed.value.units[0].entryHash, replacement);
    expect(safe.ok).toBe(true);
    if (safe.ok) expect(Array.from(safe.value)).toEqual(Array.from(utf8(before + new TextDecoder().decode(replacement) + "external free-area edit\r" + between + other + after)));
  });

  it("rejects patches that join the next line or absorb non-target EOL, but allows EOF without EOL", async () => {
    const original = utf8(header() + unit(first, "old") + unit(second, "other"));
    const parsed = await parseBookNoteV3(original, bookId);
    if (!parsed.ok) throw new Error(parsed.reason);
    const noFinalEol = utf8(unit(first, "new", "\n", ""));
    expect(await patchBookNoteUnitV3(original, bookId, first, parsed.value.units[0].entryHash, noFinalEol)).toMatchObject({ ok: false });
    const newlineSuffix = utf8(header() + unit(first, "old") + "\r\nfree");
    const suffixParsed = await parseBookNoteV3(newlineSuffix, bookId);
    if (!suffixParsed.ok) throw new Error(suffixParsed.reason);
    expect(await patchBookNoteUnitV3(newlineSuffix, bookId, first, suffixParsed.value.units[0].entryHash, noFinalEol)).toMatchObject({ ok: false });
    const atEof = utf8(header() + unit(first, "old", "\n", ""));
    const eofParsed = await parseBookNoteV3(atEof, bookId);
    if (!eofParsed.ok) throw new Error(eofParsed.reason);
    expect(await patchBookNoteUnitV3(atEof, bookId, first, eofParsed.value.units[0].entryHash, noFinalEol)).toMatchObject({ ok: true });
  });

  it("copies actual Node Buffer inputs before asynchronous parse and patch hashing", async () => {
    const noteText = header() + unit(first, "original");
    const input = Buffer.from(noteText);
    const pendingParse = parseBookNoteV3(input, bookId);
    input.fill(0);
    const parsed = await pendingParse;
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const original = Buffer.from(noteText);
    const replacement = Buffer.from(unit(first, "updated"));
    const pendingPatch = patchBookNoteUnitV3(original, bookId, first, parsed.value.units[0].entryHash, replacement);
    original.fill(0);
    replacement.fill(0);
    const patched = await pendingPatch;
    expect(patched.ok).toBe(true);
    if (patched.ok) expect(Array.from(patched.value)).toEqual(Array.from(utf8(header() + unit(first, "updated"))));
  });

  it("uses one input snapshot even if caller buffers change during asynchronous hashing", async () => {
    const original = utf8(header() + unit(first, "original"));
    const replacement = utf8(unit(first, "updated"));
    const parsed = await parseBookNoteV3(original, bookId);
    if (!parsed.ok) throw new Error(parsed.reason);
    const pending = patchBookNoteUnitV3(original, bookId, first, parsed.value.units[0].entryHash, replacement);
    original.fill(0);
    replacement.fill(0);
    const result = await pending;
    expect(result.ok).toBe(true);
    if (result.ok) expect(Array.from(result.value)).toEqual(Array.from(utf8(header() + unit(first, "updated"))));
  });

  it("refuses replacement whose unit identity or boundaries are ambiguous", async () => {
    const original = utf8(header() + unit(first, "original"));
    const parsed = await parseBookNoteV3(original, bookId);
    if (!parsed.ok) throw new Error(parsed.reason);
    for (const replacement of [
      unit(second, "changed"),
      unit(first, "changed") + unit(first, "duplicate"),
      "free\n" + unit(first, "changed"),
      unit(first, "changed") + "free",
      `<!-- ob-ebook:annotation:start annotationId="${first}" -->\nchanged`,
    ]) {
      expect(await patchBookNoteUnitV3(original, bookId, first, parsed.value.units[0].entryHash, utf8(replacement))).toMatchObject({ ok: false });
    }
  });
});

describe("V3 public CommonMark fence authority", () => {
  const fakeStart = `<!-- ob-ebook:annotation:start annotationId="${second}" -->`;
  const fakeEnd = `<!-- ob-ebook:annotation:end annotationId="${second}" -->`;

  it.each([
    "- ```\n  code\n  ```\n",
    `- ~~~~\n  ${fakeStart}\n  ${fakeEnd}\n  ~~~~~\n`,
    "> ```\n> quoted code\n> ```\n",
    "- outer\n  > ~~~\n  > nested code\n  > ~~~\n",
    "1. outer\n   - ```\n     code\n     ```\n",
    "- ```\n  code\n",
    "> ```\n> code\n",
    "-\t~~~\n\tcode\n\t~~~\n",
    "paragraph\n> quote\nlazy continuation\n\n",
    "- <div>\n  ```\n\n",
    "- <!--\n  ~~~\n  -->\n",
  ])("uses container/HTML/outdent/lazy/tab context for %j", async (prefix) => {
    const parsed = await parseBookNoteV3(utf8(header() + prefix + unit(first, "body")), bookId);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.units.map((entry) => entry.annotationId)).toEqual([first]);
  });

  it.each(["\n", "\r\n", "\r"])("maps physical %j lines to original UTF-8 offsets", async (eol) => {
    const prefix = header(eol) + `📚 é${eol}- \`\`\`${eol}  ${fakeStart}${eol}  ${fakeEnd}${eol}  \`\`\`${eol}`;
    const target = unit(first, "文 🧪 é", eol);
    const bytes = utf8(prefix + target);
    const parsed = await parseBookNoteV3(bytes, bookId);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.units).toHaveLength(1);
    expect(parsed.value.units[0].start).toBe(utf8(prefix).length);
    expect(bytes.subarray(parsed.value.units[0].start, parsed.value.units[0].end)).toEqual(utf8(target));
  });

  it("does not ignore markers after a fence outdents from its container", async () => {
    const parsed = await parseBookNoteV3(utf8(header() + `- \`\`\`\n  code\n${unit(first, "x")}${unit(first, "duplicate")}`), bookId);
    expect(parsed).toMatchObject({ ok: false });
    expect(await parseBookNoteV3(utf8(header() + `> \`\`\`\n> code\n ${fakeStart}\n`), bookId)).toMatchObject({ ok: false });
  });

  it("ignores both outer markers and second headers in a real fence but not an unclosed owned unit", async () => {
    expect(await parseBookNoteV3(utf8(header() + `\`\`\`\n${unit(first, "fake")}${header()}\`\`\`\n`), bookId)).toMatchObject({ ok: true, value: { units: [] } });
    expect(await parseBookNoteV3(utf8(header() + `<!-- ob-ebook:annotation:start annotationId="${first}" -->\n\`\`\`\n${fakeEnd}\n`), bookId)).toMatchObject({ ok: false });
  });

  it("rejects unknown frontmatter fields without touching the input bytes", async () => {
    for (const extra of ["tags: [user]", "aliases: custom", "# user comment", "title: editable"]) {
      const text = header().replace("schemaVersion: 1\n", `schemaVersion: 1\n${extra}\n`) + unit(first, "x");
      const bytes = utf8(text);
      expect(await parseBookNoteV3(bytes, bookId)).toMatchObject({ ok: false });
      expect(bytes).toEqual(utf8(text));
    }
  });
});
