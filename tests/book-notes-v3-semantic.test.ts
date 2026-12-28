import { describe, expect, it, vi } from "vitest";
import { parseBookNoteV3 } from "../src/data/book-notes-v3";
import {
  parseSemanticBookNoteV3, patchSemanticBookNoteV3, patchSemanticBookNoteCreateBatchV3, semanticBookNoteAggregateV3,
  rebindBookNoteWorkspaceV3, rebindImportedBookNoteV3,
} from "../src/data/book-notes-v3-semantic";
import { noteMarkdownParser, noteMarkdownBlockParser, type NoteOutcome } from "../src/data/book-notes-v3-markdown";
import {
  validateMarkdownAggregate, validateMarkdownPatchReceipt,
  type CreateMarkdownUnitCommand, type MarkdownPatchCommand, type NoteEolV3,
} from "../src/data/reader-data-contracts";

const bookId = "123e4567-e89b-12d3-a456-426614174000";
const first = "123e4567-e89b-12d3-a456-426614174001";
const second = "123e4567-e89b-12d3-a456-426614174002";
const workspaceId = "workspace_A-1";
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
function expectBytesEqual(actual: Uint8Array, expected: Uint8Array): void {
  // Encoder and jsdom arrays can have different realms; preservation concerns every raw byte.
  expect(actual.byteLength).toBe(expected.byteLength);
  expect(Array.from(actual)).toEqual(Array.from(expected));
}
const uri = (id = first): string => `obsidian://ob-ebook-open?workspace=${workspaceId}&book=${bookId}&annotation=${id}`;
const marker = (kind: "annotation" | "note", side: "start" | "end", id = first): string => `<!-- ob-ebook:${kind}:${side} annotationId="${id}" -->`;
const header = (eol = "\n"): string => `---${eol}kind: ob-ebook-markdown-book-note${eol}schemaVersion: 1${eol}bookId: ${bookId}${eol}---${eol}`;
function unit(id = first, body: string | null = null, eol = "\n", heading = "Note", finalEol = eol): string {
  const note = body === null ? "" : `${marker("note", "start", id)}${eol}### ${heading}${eol}${eol}${body}${eol}${marker("note", "end", id)}${eol}${eol}`;
  return `${marker("annotation", "start", id)}${eol}> editable quotation 📚${eol}${eol}${note}*未识别章节 · 2026-10-24 12:34 UTC*${eol}${eol}[返回原文](${uri(id)})${eol}${eol}---${eol}${marker("annotation", "end", id)}${finalEol}`;
}
function value<T>(result: NoteOutcome<T>): T {
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}
const parse = (bytes: Uint8Array) => parseSemanticBookNoteV3(bytes, bookId, workspaceId);
function create(excerpt = "source quotation", noteMarkdown?: string, id = first, eol: NoteEolV3 = "\n"): CreateMarkdownUnitCommand {
  return { bookId, annotationId: id, precondition: { kind: "create" },
    payload: { operation: "create-unit", annotationCreatedAt: "2026-10-24T12:34:56.789Z", excerpt, ...(noteMarkdown === undefined ? {} : { noteMarkdown }), eol } };
}
function update(hash: string, operation: "set-note" | "remove-note" | "remove-unit", noteMarkdown?: string, id = first): MarkdownPatchCommand {
  return { bookId, annotationId: id, precondition: { kind: "update", expectedEntryHash: hash },
    payload: { operation, ...(noteMarkdown === undefined ? {} : { noteMarkdown }) } };
}
const apply = (bytes: Uint8Array | null, command: MarkdownPatchCommand) => patchSemanticBookNoteV3(bytes, bookId, workspaceId, command);

// Synthetic bytes only: these fixtures do not instantiate a persistence adapter or touch a Vault.
describe("V3 Markdown byte preservation on rebind", () => {
  it("copies CRLF, mixed Unicode and free-area BOM exactly across many changed backlinks", async () => {
    const newWorkspaceId = "longer-historical-library", newBookId = "223e4567-e89b-12d3-a456-426614174000";
    const free = "\uFEFF私人备注 📚\r\n\r\n````md\r\n" + marker("annotation", "start", second) + "\r\n````\r\n\r\n";
    const body = "汉字 é 🎷\r\n保持使用者字节";
    const ids = Array.from({ length: 96 }, (_, index) => `123e4567-e89b-12d3-a456-${(index + 1).toString(16).padStart(12, "0")}`);
    const units = ids.map((id, index) => unit(id, body, index % 2 === 0 ? "\r\n" : "\r")
      .replace("[返回原文](", "[书签 📚  回跳]("));
    const source = header("\r\n") + free + units.join("") + "\r\n";
    const input = utf8(source);
    const rebound = value(await rebindBookNoteWorkspaceV3(input, bookId, newWorkspaceId));
    const expected = (book: string) => ids.reduce((document, id) => document.replace(
      uri(id), `obsidian://ob-ebook-open?workspace=${newWorkspaceId}&book=${book}&annotation=${id}`,
    ), source);
    expect(rebound.changedAnnotationIds).toEqual(ids);
    expectBytesEqual(rebound.bytes, utf8(expected(bookId)));
    const imported = value(await rebindImportedBookNoteV3(input, { bookId, workspaceId }, { bookId: newBookId, workspaceId: newWorkspaceId }));
    expectBytesEqual(imported, utf8(expected(newBookId).replace(`bookId: ${bookId}`, `bookId: ${newBookId}`)));
    expectBytesEqual(input, utf8(source));
    expect(await parse(utf8("\uFEFF" + source))).toMatchObject({ ok: false, code: "invalid" });
  });
});

describe("V3 semantic parser scan bounds", () => {
  it("keeps hundreds of edited units linear without repeating the full-body fence parse", async () => {
    const unitCount = 240;
    const idFor = (index: number) => `123e4567-e89b-12d3-a456-${index.toString(16).padStart(12, "0")}`;
    const freePrefix = `# User-edited title\r\n\r\n~~~~md\r\n${marker("note", "start", second)}\r\n${marker("note", "end", second)}\r\n~~~~\r\n\r\n`;
    const records = Array.from({ length: unitCount }, (_, index) => {
      const id = idFor(index + 1);
      const editedQuote = index % 3 === 0 ? `> externally edited excerpt ${index}` : "> [shared]";
      return unit(id, `externally edited note ${index} **kept**\n`, "\n", "Edited")
        .replace("> editable quotation 📚", editedQuote);
    });
    const freeSuffix = "\r\n[shared]: https://example.test/shared\r\n";
    const source = header("\r\n") + freePrefix + records.join("") + freeSuffix;
    const bytes = utf8(source);
    const body = source.slice(header("\r\n").length);
    const methods = Array.prototype as unknown as {
      find: (this: unknown[], ...args: unknown[]) => unknown;
      findIndex: (this: unknown[], ...args: unknown[]) => number;
    };
    const originalFind = methods.find;
    const originalFindIndex = methods.findIndex;
    const isRecord = (item: unknown): item is Record<string, unknown> => typeof item === "object" && item !== null;
    let physicalLineFindIndexCalls = 0;
    let wireUnitFindCalls = 0;
    const markdownParse = vi.spyOn(noteMarkdownParser, "parse");
    const markdownBlockParse = vi.spyOn(noteMarkdownBlockParser, "parse");
    let fullBodyMarkdownParses = 0, fullBodyBlockParses = 0;
    let result: Awaited<ReturnType<typeof parse>> | undefined;
    try {
      methods.findIndex = function (this: unknown[], ...args: unknown[]): number {
        const row = this[0];
        if (isRecord(row) && typeof row.text === "string" && typeof row.textEnd === "number" &&
            typeof row.start === "number" && typeof row.end === "number" && typeof row.eol === "string") {
          physicalLineFindIndexCalls++;
        }
        return Reflect.apply(originalFindIndex, this, args) as number;
      };
      methods.find = function (this: unknown[], ...args: unknown[]): unknown {
        const item = this[0];
        if (isRecord(item) && typeof item.annotationId === "string" && typeof item.entryHash === "string" &&
            typeof item.start === "number" && typeof item.end === "number") wireUnitFindCalls++;
        return Reflect.apply(originalFind, this, args);
      };
      result = await parse(bytes);
      fullBodyMarkdownParses = markdownParse.mock.calls.filter(([input]) => input === body).length;
      fullBodyBlockParses = markdownBlockParse.mock.calls.filter(([input]) => input === body).length;
    } finally {
      markdownParse.mockRestore();
      markdownBlockParse.mockRestore();
      methods.find = originalFind;
      methods.findIndex = originalFindIndex;
    }
    expect(result?.ok).toBe(true);
    if (!result?.ok) return;
    expect(result.value.units).toHaveLength(unitCount);
    expect(result.value.units[0].excerpt).toBe("externally edited excerpt 0");
    expect(result.value.units[1].excerpt).toBeUndefined();
    expect(result.value.units[1].noteMarkdown).toBe("externally edited note 1 **kept**\n");
    expect(Array.from(bytes)).toEqual(Array.from(utf8(source)));
    expect({ physicalLineFindIndexCalls, wireUnitFindCalls, fullBodyMarkdownParses, fullBodyBlockParses }).toEqual({
      physicalLineFindIndexCalls: 0, wireUnitFindCalls: 0, fullBodyMarkdownParses: 0, fullBodyBlockParses: 1,
    });
  });
});

describe("V3 canonical semantic unit and exact byte spans", () => {
  it("hashes only new bytes during an edit and a creation cohort", async () => {
    const ids = Array.from({ length: 64 }, (_, index) =>
      `123e4567-e89b-12d3-a456-${(index + 1).toString(16).padStart(12, "0")}`);
    const original = utf8(header("\r\n") + ids.map(id => unit(id, "pinned body", "\r\n")).join(""));
    const before = value(await parse(original));
    const target = before.units[31];
    const command = update(target.entryHash, "set-note", "replacement 📚", target.annotationId);
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      const edited = value(await apply(original, command));
      expect(digest).toHaveBeenCalledTimes(ids.length + 1);
      expect(edited.aggregate).toEqual(semanticBookNoteAggregateV3(value(await parse(edited.bytes))));

      digest.mockClear();
      const commands = [65, 66, 67].map(index =>
        create("new unit", undefined, `123e4567-e89b-12d3-a456-${index.toString(16).padStart(12, "0")}`, "\r\n"));
      const batch = value(await patchSemanticBookNoteCreateBatchV3(original, bookId, workspaceId, commands));
      expect(digest).toHaveBeenCalledTimes(ids.length + commands.length);
      expect(batch.aggregate).toEqual(semanticBookNoteAggregateV3(value(await parse(batch.bytes))));
      expectBytesEqual(batch.bytes.subarray(0, original.length), original);
    } finally {
      digest.mockRestore();
    }
  });

  it("checks unchanged units again when an edit changes shared Markdown references", async () => {
    const quotedReference = unit(second).replace("> editable quotation 📚", "> [shared]");
    const others = Array.from({ length: 64 }, (_, index) =>
      unit(`123e4567-e89b-12d3-a456-${(index + 3).toString(16).padStart(12, "0")}`)).join("");
    const original = utf8(header() + unit(first, "old body") + quotedReference + others);
    const before = value(await parse(original));
    expect(before.units[1].excerpt).toBe("[shared]");
    const after = await apply(original, update(before.units[0].entryHash, "set-note", "[shared]: https://example.test/note"));
    expect(after).toMatchObject({ ok: false, reason: "patch changes non-target semantics, hashes, or boundaries" });
  });

  it("rejects sparse, accessor and revoked-proxy create cohorts without invoking caller code", async () => {
    let accessed = 0;
    const accessor: MarkdownPatchCommand[] = [];
    Object.defineProperty(accessor, "0", { enumerable: true, get: () => { accessed++; return create(); } });
    const revoked = Proxy.revocable([create()], {}); revoked.revoke();
    const malformed: unknown[] = [new Array<MarkdownPatchCommand>(1), accessor, revoked.proxy,
      [create(), create()], Object.assign([create()], { extra: true })];
    for (const commands of malformed) expect(await patchSemanticBookNoteCreateBatchV3(utf8(header()), bookId, workspaceId,
      commands as readonly MarkdownPatchCommand[])).toMatchObject({ ok: false });
    expect(accessed).toBe(0);
  });
  it("honors runtime requireExistingFile rather than silently initializing a missing byte snapshot", async () => {
    const command = create(); command.payload = { ...command.payload, requireExistingFile: true };
    expect(await apply(null, command)).toMatchObject({ ok: false, code: "conflict" });
  });
  it.each([undefined, false, true])("runtime requireExistingFile=%s is not serialized or included in entry hash", async (flag) => {
    const command = create(); if (flag !== undefined) command.payload = { ...command.payload, requireExistingFile: flag };
    const existing = utf8(header() + "User free bytes\r\n");
    const original = value(await apply(existing, create()));
    const guarded = value(await apply(existing, command));
    expectBytesEqual(guarded.bytes, original.bytes); expect(guarded.receipt).toEqual(original.receipt);
    expect(text(guarded.bytes)).not.toContain("requireExistingFile");
    if (flag !== true) expect(value(await apply(null, command)).receipt).toEqual(value(await apply(null, create())).receipt);
  });
  it("compares raw byte values across allocations and rejects EOL, Unicode, or length changes", () => {
    const encoded = utf8("📚\r\n");
    expectBytesEqual(Uint8Array.from(encoded), encoded);
    const changedEol = Uint8Array.from(encoded);
    changedEol[changedEol.length - 1] = 13;
    expect(() => expectBytesEqual(changedEol, encoded)).toThrow();
    const changedUnicode = Uint8Array.from(encoded);
    changedUnicode[0] ^= 1;
    expect(() => expectBytesEqual(changedUnicode, encoded)).toThrow();
    expect(() => expectBytesEqual(encoded.subarray(0, encoded.length - 1), encoded)).toThrow();
  });

  it.each(["Note", "Заметка", "笔记", "My **custom** display heading"])("uses same-ID markers, not heading identity, for %s", async (heading) => {
    const bytes = utf8(header("\r\n") + unit(first, "user\r\nMarkdown 📖\n", "\r\n", heading));
    const parsed = value(await parse(bytes));
    const target = parsed.units[0];
    expect(target.excerpt).toBe("editable quotation 📚");
    expect(target.noteMarkdown).toBe("user\r\nMarkdown 📖\n");
    const slot = target.spans.noteSlot!;
    expect(text(bytes.subarray(slot.heading.start, slot.heading.end))).toBe(`### ${heading}\r\n`);
    expect(text(bytes.subarray(slot.userMarkdown.start, slot.userMarkdown.end))).toBe(target.noteMarkdown);
    expect(text(bytes.subarray(slot.framing.start, slot.framing.end))).toBe("\r\n");
    const aggregate = semanticBookNoteAggregateV3(parsed);
    expect(validateMarkdownAggregate(aggregate)).toBeNull();
    expect(aggregate.units[0]).not.toHaveProperty("spans");
    expect(aggregate.units[0]).not.toHaveProperty("hasNote");
  });

  it.each(["\n", "\r\n", "\r"])("accepts body/frame seams for outer EOL %j without trimming user EOLs", async (eol) => {
    for (const body of ["plain", "tail\n", "tail\r", "tail\r\n", "tail\r\n\n\r", "📚 é\rline\nlast\r\n", "", " \r\n"]) {
      const bytes = utf8(header(eol) + unit(first, body, eol));
      const parsed = value(await parse(bytes));
      expect(parsed.units[0].noteMarkdown).toBe(body);
      const slot = parsed.units[0].spans.noteSlot!;
      expect(bytes.subarray(slot.userMarkdown.start, slot.userMarkdown.end)).toEqual(utf8(body));
    }
  });

  it.each(["📚", "文", "é"])("returns invalid, not a decoder rejection, for malformed CRLF framing after %s", async (body) => {
    const source = header("\r\n") + unit(first, body, "\r\n");
    const bytes = utf8(source.replace(`${body}\r\n${marker("note", "end")}`, `${body}\n${marker("note", "end")}`));
    const wire = value(await parseBookNoteV3(bytes, bookId));
    await expect(parse(bytes)).resolves.toMatchObject({ ok: false, code: "invalid" });
    await expect(apply(bytes, update(wire.units[0].entryHash, "set-note", "draft"))).resolves.toMatchObject({ ok: false, code: "invalid" });
    expect(bytes).toEqual(utf8(source.replace(`${body}\r\n${marker("note", "end")}`, `${body}\n${marker("note", "end")}`)));
  });

  it("allows arbitrary note Markdown, including HTML, links, and fenced fake markers", async () => {
    const body = `# User title\n\n<div>raw <em>tag</em></div>\n\n[external](https://example.test/)\n\n~~~~ md\n${marker("note", "start", second)}\n${marker("annotation", "start", second)}\n${marker("note", "end", second)}\n${marker("annotation", "end", second)}\n~~~~~\n`;
    const parsed = value(await parse(utf8(header() + unit(first, body))));
    expect(parsed.units).toHaveLength(1);
    expect(parsed.units[0].noteMarkdown).toBe(body);
  });

  it("uses document-context fences for nested note-body containers", async () => {
    const body = `- \`\`\`\n  ${marker("note", "start", second)}\n  ${marker("note", "end", second)}\n  \`\`\`\n\n> ~~~\n> ${marker("note", "end")}\n> ~~~\n`;
    expect(value(await parse(utf8(header() + unit(first, body)))).units[0].noteMarkdown).toBe(body);
  });

  it("does not claim an exact excerpt from complex edited quotations", async () => {
    for (const replacement of ["> **formatted** text\n", "> `code` text\n", "> <span>HTML</span> text\n", "> [label](https://example.test/)\n", "> # edited heading\n", "> > nested quote\n", ">\tindented prefix\n", "> [label]: /destination\n"]) {
      const bytes = utf8(header() + unit().replace("> editable quotation 📚\n", replacement));
      const parsed = value(await parse(bytes));
      expect(parsed.units[0].excerpt).toBeUndefined();
      const patched = value(await apply(bytes, update(parsed.units[0].entryHash, "set-note", "new user body")));
      expect(patched.aggregate.units[0].excerpt).toBeUndefined();
      expect(text(patched.bytes)).toContain(replacement);
    }
  });

  it.each(["before", "after", "note"])("omits plaintext proof for a reference quotation with a definition %s the unit", async (location) => {
    const definition = "[ref]: https://example.test/";
    const body = location === "note" ? `${definition}\n\nbody` : "body";
    const managed = unit(first, body).replace("> editable quotation 📚\n", "> [ref]\n");
    const bytes = utf8(header() + (location === "before" ? `${definition}\n\n` : "") + managed +
      (location === "after" ? `\n${definition}\n` : ""));
    const parsed = value(await parse(bytes));
    expect(parsed.units[0].excerpt).toBeUndefined();
    expect(semanticBookNoteAggregateV3(parsed).units[0]).not.toHaveProperty("excerpt");
    const replacement = location === "note" ? `${definition}\n\nedited body` : "edited body";
    const patched = value(await apply(bytes, update(parsed.units[0].entryHash, "set-note", replacement)));
    expect(patched.aggregate.units[0]).not.toHaveProperty("excerpt");
    expect(text(patched.bytes)).toContain("> [ref]\n");
    expect(text(patched.bytes)).toContain(definition);
  });

  it("does not invent plaintext proof when a note edit changes a document reference definition", async () => {
    const definition = "[ref]: https://example.test/original";
    const bytes = utf8(header() + unit(first, `${definition}\n\nbody`).replace("> editable quotation 📚\n", "> [ref]\n"));
    const parsed = value(await parse(bytes));
    expect(parsed.units[0].excerpt).toBeUndefined();
    const body = "[ref]: https://example.test/edited\n\nnew body";
    const patched = value(await apply(bytes, update(parsed.units[0].entryHash, "set-note", body)));
    expect(patched.aggregate.units[0]).not.toHaveProperty("excerpt");
    expect(patched.aggregate.units[0].noteMarkdown).toBe(body);
    expect(text(patched.bytes)).toContain("> [ref]\n");
  });

  it.each([first, second])("rejects a note edit that changes existing quotation proof for %s", async (quoteId) => {
    const source = header() + unit(first, "old body") + (quoteId === second ? unit(second) : "");
    const bytes = utf8(source.replace(`${marker("annotation", "start", quoteId)}\n> editable quotation 📚\n`,
      `${marker("annotation", "start", quoteId)}\n> [ref]\n`));
    const parsed = value(await parse(bytes));
    expect(parsed.units.find((item) => item.annotationId === quoteId)?.excerpt).toBe("[ref]");
    expect(await apply(bytes, update(parsed.units[0].entryHash, "set-note", "[ref]: https://example.test/\n\nnew body")))
      .toMatchObject({ ok: false, code: "invalid" });
    expect(bytes).toEqual(utf8(source.replace(`${marker("annotation", "start", quoteId)}\n> editable quotation 📚\n`,
      `${marker("annotation", "start", quoteId)}\n> [ref]\n`)));
  });

  it("keeps simple wire parsing separate from semantic write eligibility", async () => {
    const bytes = utf8(header() + `${marker("annotation", "start")}\nopaque wire body\n${marker("annotation", "end")}\n`);
    expect(await parseBookNoteV3(bytes, bookId)).toMatchObject({ ok: true });
    expect(await parse(bytes)).toMatchObject({ ok: false });
    const wire = value(await parseBookNoteV3(bytes, bookId));
    expect(await apply(bytes, update(wire.units[0].entryHash, "remove-unit"))).toMatchObject({ ok: false });
  });

  it("accepts an edited inline label but rejects old autolinks and ambiguous backlinks", async () => {
    for (const link of [`[label **display**](${uri()})`]) {
      expect(await parse(utf8(header() + unit().replace(`[返回原文](${uri()})`, link)))).toMatchObject({ ok: true });
    }
    for (const invalid of [
      `<${uri()}>`, uri(),
      `[返回原文](${uri()}) [duplicate](${uri()})`, `[返回原文](${uri()}&vault=other)`,
      `[返回原文](${uri().replace(workspaceId, "foreign")})`, `[返回原文](${uri(second)})`,
      `[返回原文](${uri().replace(bookId, second)})`, `[返回原文](${uri()})\nunknown paragraph`,
      `[返回原文](${uri()})\n\nunknown paragraph`, `[返回原文](${uri()} "unknown title")`,
    ]) expect(await parse(utf8(header() + unit().replace(`[返回原文](${uri()})`, invalid)))).toMatchObject({ ok: false });
  });

  it("rejects malformed, foreign, duplicate, nested, and misplaced note markers", async () => {
    const valid = header() + unit(first, "body");
    for (const invalid of [
      valid.replace(marker("note", "start"), marker("note", "start", second)),
      valid.replace(marker("note", "end"), marker("note", "end", second)),
      valid.replace(marker("note", "start"), marker("note", "end")),
      valid.replace(marker("note", "end"), marker("note", "start")),
      valid.replace(marker("note", "end"), ""),
      valid.replace(marker("note", "start"), ""),
      valid.replace("body\n", `body\n${marker("note", "start")}\n`),
      valid.replace("body\n", `body\n${marker("note", "end")}\n`),
      valid.replace(marker("note", "start"), " " + marker("note", "start")),
      valid.replace(marker("note", "start"), marker("note", "start") + " extra"),
      valid.replace("### Note", "## Note"),
      valid.replace("### Note\n\n", "### Note\n"),
      valid.replace(marker("annotation", "end"), `unknown outside note\n${marker("annotation", "end")}`),
      header() + marker("note", "start") + "\n" + unit(),
      header() + unit() + marker("note", "end") + "\n",
      header() + unit(first, "```\n"),
      header() + unit(first, `<div>\n\`\`\`\n${marker("note", "start", second)}\n\n`),
    ]) expect(await parse(utf8(invalid)), invalid).toMatchObject({ ok: false });
  });

  it("does not pair an unfenced note start with a fenced fake end", async () => {
    const bytes = utf8(header() + unit(first, `\`\`\`\n${marker("note", "end")}\n\`\`\``).replace(`${marker("note", "end")}\n\n*未识别章节 · 2026-10-24 12:34 UTC*`, `\n*未识别章节 · 2026-10-24 12:34 UTC*`));
    expect(await parse(bytes)).toMatchObject({ ok: false });
  });
});

describe("V3 pure document creation and safe append", () => {
  it("initializes only an explicit nonempty create operation, never on parse/load", async () => {
    expect(await parse(new Uint8Array())).toMatchObject({ ok: false });
    expect(await apply(new Uint8Array(), create())).toMatchObject({ ok: false });
    expect(await apply(null, create(" \n"))).toMatchObject({ ok: false });
    expect(await apply(null, update(`sha256:${"a".repeat(64)}`, "remove-unit"))).toMatchObject({ ok: false, code: "conflict" });
    const result = value(await apply(null, create()));
    expect(text(result.bytes)).toBe(header() + "\n# Untitled\n\n" + unit()
      .replace("> editable quotation 📚", `> source quotation [↩︎](${uri()})`)
      .replace(`[返回原文](${uri()})\n\n`, ""));
    expect(result.receipt).toMatchObject({ operation: "create-unit", previousEntryHash: null, removed: false });
    expect(validateMarkdownPatchReceipt(result.receipt)).toBeNull();
  });

  it.each(["\n", "\r\n", "\r"] as const)("creates escaped plaintext with exact original excerpt EOL under frame %j", async (eol) => {
    for (const excerpt of [" leading/trailing spaces  ", "\tleading tab\t", "    indented plain text", "**literal** [label](url)", "a&#32;&#32;", "<html>&value", "📚 é 文", "first\rsecond\nthird\r\n", "\nfirst\n\nlast\r", "line  \nnext", "# heading\n- list\n> literal quote"]) {
      const result = value(await apply(null, create(excerpt, undefined, first, eol)));
      expect(result.aggregate.units[0].excerpt).toBe(excerpt);
      expect(result.aggregate.units[0].noteMarkdown).toBeNull();
      expect(text(result.bytes)).not.toContain("ob-ebook:note:");
      expect(text(result.bytes)).not.toContain("### Note");
    }
  });

  it.each(["Note", "Заметка", "笔记"] as const)("creates the chosen display heading %s only when a note exists", async (noteHeading) => {
    const command = create("source", "body\r\n");
    command.payload = { ...command.payload, noteHeading };
    const result = value(await apply(null, command));
    expect(text(result.bytes)).toContain(`### ${noteHeading}\n`);
    expect(result.aggregate.units[0].noteMarkdown).toBe("body\r\n");
    const empty = value(await apply(null, { ...command, payload: { ...command.payload, noteMarkdown: " \r\n" } }));
    expect(empty.aggregate.units[0].noteMarkdown).toBeNull();
    expect(text(empty.bytes)).not.toContain("ob-ebook:note:");
  });

  it("appends after free EOF text without rewriting it or existing units", async () => {
    const prefix = header("\r\n") + "自由区\r" + unit(first, "old", "\r\n") + "unmanaged EOF 📚";
    const bytes = utf8(prefix);
    const before = value(await parse(bytes));
    const result = value(await apply(bytes, create("new", undefined, second)));
    expectBytesEqual(result.bytes.subarray(0, bytes.length), bytes);
    expect(text(result.bytes)).toContain("unmanaged EOF 📚\n" + marker("annotation", "start", second));
    expect(result.aggregate.units[0].entryHash).toBe(before.units[0].entryHash);
    expect(result.aggregate.units.map((item) => item.annotationId)).toEqual([first, second]);
    expect(bytes).toEqual(utf8(prefix));
  });

  it.each(["\n", "\r\n", "\r"] as const)("keeps the divider inside the appended unit using %j", async (eol) => {
    const bytes = utf8(header(eol) + unit(first, null, eol));
    const before = value(await parse(bytes));
    const result = value(await apply(bytes, create("new", undefined, second, eol)));
    const parsed = value(await parse(result.bytes));
    const appended = parsed.units.find((item) => item.annotationId === second)!;
    expectBytesEqual(result.bytes.subarray(0, bytes.length), bytes);
    expect(text(result.bytes.subarray(bytes.length, appended.start))).toBe("");
    expect(appended.excerpt).toBe("new");
    expect(appended.noteMarkdown).toBeNull();
    expect(parsed.units.find((item) => item.annotationId === first)?.entryHash).toBe(before.units[0].entryHash);
    const removed = value(await apply(result.bytes, update(appended.entryHash, "remove-unit", undefined, second)));
    expectBytesEqual(removed.bytes, bytes);
    expect(removed.aggregate.units[0].entryHash).toBe(before.units[0].entryHash);
  });

  it("preserves free text before the first managed unit when it has no final EOL", async () => {
    const prefix = header() + "unmanaged free text without final EOL";
    const bytes = utf8(prefix);
    const result = value(await apply(bytes, create("new", undefined, second)));
    const parsed = value(await parse(result.bytes));
    const appended = parsed.units[0];
    expectBytesEqual(result.bytes.subarray(0, bytes.length), bytes);
    expect(text(result.bytes.subarray(bytes.length, appended.start))).toBe("\n");
    expect(appended.excerpt).toBe("new");
  });

  it("writes the text presentation arrow label without mixing it into the quoted excerpt or note body", async () => {
    const command = create("source quotation");
    command.payload = { ...command.payload, chapterTitle: "Chapter" };
    const result = value(await apply(null, command));
    const parsed = value(await parse(result.bytes));
    const target = parsed.units[0];
    expect(text(result.bytes.subarray(target.spans.quote.start, target.spans.quote.end))).toContain("> source quotation");
    expect(text(result.bytes.subarray(target.spans.backlink.start, target.spans.backlink.end)))
      .toBe(`[\u21a9\ufe0e](${uri()})\n`);
    expect(target.excerpt).toBe("source quotation");
    expect(target.noteMarkdown).toBeNull();
  });

  it.each(["\n", "\r\n", "\r"] as const)("keeps byte-exact quote and inline link spans when editing and rebinding %j", async eol => {
    const excerpt = "多行 📚\n\n末行 [内容]  ";
    const built = value(await apply(null, create(excerpt, "札记", first, eol)));
    const target = value(await parse(built.bytes)).units[0];
    const link = `[↩︎](${uri()})`;
    expect(text(built.bytes.subarray(target.spans.quote.start, target.spans.quote.end))).toBe("> 多行 📚\n> \n> 末行 \\[内容\\]  ");
    expect(text(built.bytes.subarray(target.spans.quote.end, target.spans.backlink.start))).toBe(" ");
    expect(text(built.bytes.subarray(target.spans.backlink.start, target.spans.backlink.end))).toBe(link + eol);
    expect(target.excerpt).toBe(excerpt);
    const spaced = utf8(text(built.bytes).replace(link, link + " \t"));
    const editedTarget = value(await parse(spaced)).units[0];
    expect(editedTarget.excerpt).toBe(excerpt);
    expect(editedTarget.entryHash).not.toBe(target.entryHash);
    expect(text(spaced.subarray(editedTarget.spans.backlink.start, editedTarget.spans.backlink.end))).toBe(link + " \t" + eol);
    const raw = text(built.bytes).replace("[↩︎]", "[回到 **书中** 📚]");
    const edited = utf8(raw);
    const entry = value(await parse(edited)).units[0];
    const saved = value(await apply(edited, update(entry.entryHash, "set-note", "新札记")));
    expect(text(saved.bytes)).toBe(raw.replace("札记", "新札记"));
    const rebound = value(await rebindBookNoteWorkspaceV3(edited, bookId, "other-workspace"));
    expect(text(rebound.bytes)).toBe(raw.replace(uri(), uri().replace(workspaceId, "other-workspace")));
    for (const invalid of ["", `${link} ${link}`, `<${uri()}>`, `[↩︎](${uri(second)})`]) {
      expect(await parse(utf8(text(built.bytes).replace(link, invalid)))).toMatchObject({ ok: false });
    }
  });

  it("recognizes displayed return links and preserves code literals in older quotations", async () => {
    const raw = text(value(await apply(null, create("word"))).bytes);
    const link = `[↩︎](${uri()})`;
    const nested = raw.replace("[↩︎]", "[Open [Book]]");
    expect(value(await parse(utf8(nested))).units[0].excerpt).toBe("word");
    for (const quote of ["> ```md\n> code\n> ```", ">     code", `> word ${link}\n> other`]) {
      expect(await parse(utf8(raw.replace("> word", quote)))).toMatchObject({ ok: false });
    }
    const legacy = unit().replace("editable quotation 📚", "`](obsidian://ob-ebook-open?`");
    expect(await parse(utf8(header() + legacy))).toMatchObject({ ok: true });
  });

  it("finds the final custom return link after literal brackets or an earlier ordinary link", async () => {
    const raw = text(value(await apply(null, create("word"))).bytes);
    for (const label of ["**返回**", "Open [Book] `[`"]) {
      const link = `[${label}](${uri()})`;
      for (const [before, excerpt] of [
        ["sample [middle]", "sample [middle]"],
        ["sample [example](https://example.test/)", undefined],
      ] as const) {
        const input = utf8(raw.replace("> word", `> ${before}`).replace(`[↩︎](${uri()})`, link));
        const [entry] = value(await parse(input)).units;
        expect(entry.excerpt).toBe(excerpt);
        expect(text(input.subarray(entry.spans.backlink.start, entry.spans.backlink.end))).toBe(link + "\n");
      }
    }
  });

  it("rejects append after a managed EOF marker without EOL, even though prefix bytes could be retained", async () => {
    const bytes = utf8(header() + unit(first, null, "\n", "Note", ""));
    const before = value(await parse(bytes));
    expect(await apply(bytes, create("new", undefined, second))).toMatchObject({ ok: false, code: "conflict" });
    const unsafe = utf8(text(bytes) + "\n" + unit(second));
    const changed = value(await parse(unsafe));
    expect(changed.units[0].entryHash).not.toBe(before.units[0].entryHash);
    expect(bytes).toEqual(utf8(header() + unit(first, null, "\n", "Note", "")));
  });

  it("rejects duplicate creation, unknown existing files, strict frontmatter extras and unclosed free-area fences", async () => {
    const bytes = utf8(header() + unit());
    expect(await apply(bytes, create())).toMatchObject({ ok: false, code: "conflict" });
    for (const invalid of ["unknown.md", header().replace("schemaVersion: 1\n", "schemaVersion: 1\ntags: [keep]\n") + unit(), header() + "```\nfree area\n"]) {
      const input = utf8(invalid);
      expect(await apply(input, create("new", undefined, second))).toMatchObject({ ok: false });
      expect(input).toEqual(utf8(invalid));
    }
    expect(await apply(null, create("source \u0000"))).toMatchObject({ ok: false });
    expect(await apply(null, create("source \ud800"))).toMatchObject({ ok: false });
  });
});

describe("V3 exact body patch, note removal, and whole unit removal", () => {
  it.each(["\n", "\r\n", "\r"])("patches only user body with marker/frame EOL %j", async (eol) => {
    const prefix = header("\r\n") + "自由 Markdown\r";
    const old = unit(first, "old", eol, "Custom **heading**");
    const suffix = "free\r\n" + unit(second, "other\n", "\r\n") + "tail\r";
    const bytes = utf8(prefix + old + suffix);
    const before = value(await parse(bytes));
    const slot = before.units[0].spans.noteSlot!;
    for (const body of ["changed 📚", "ends CR\r", "ends LF\n", "ends CRLF\r\n", "mixed\r\n\n\r", "```\ncode\n```\r\n", "<div>HTML</div>\n\n[link](https://example.test/)\n"]) {
      const command = update(before.units[0].entryHash, "set-note", body);
      command.payload = { ...command.payload, noteHeading: "笔记" };
      const result = value(await apply(bytes, command));
      const expected = utf8(text(bytes.subarray(0, slot.userMarkdown.start)) + body + text(bytes.subarray(slot.userMarkdown.end)));
      expectBytesEqual(result.bytes, expected);
      expect(result.aggregate.units[0].noteMarkdown).toBe(body);
      expect(result.aggregate.units[0].excerpt).toBe(before.units[0].excerpt);
      expect(result.aggregate.units[1].entryHash).toBe(before.units[1].entryHash);
      expect(text(result.bytes)).toContain(`### Custom **heading**${eol}`);
      expect(validateMarkdownPatchReceipt(result.receipt)).toBeNull();
    }
    expect(bytes).toEqual(utf8(prefix + old + suffix));
  });

  it("preserves an existing custom heading and mixed heading/spacer EOL bytes", async () => {
    const source = header() + unit(first, "old", "\n", "Custom display");
    const bytes = utf8(source.replace("### Custom display\n\n", "### Custom display\r\n\r"));
    const before = value(await parse(bytes));
    const result = value(await apply(bytes, update(before.units[0].entryHash, "set-note", "new\r")));
    expect(text(result.bytes)).toContain("### Custom display\r\n\rnew\r\n");
    expect(result.aggregate.units[0].noteMarkdown).toBe("new\r");
  });

  it("preserves independent quote/footer/backlink edits using the current hash instead of JSON excerpt", async () => {
    const original = utf8(header() + unit(first, "old"));
    const old = value(await parse(original));
    const edited = utf8(text(original).replace("editable quotation 📚", "independently edited 📖")
      .replace("*未识别章节 · 2026-10-24 12:34 UTC*", "*User **chapter** · 2024-02-29 23:59 UTC*")
      .replace("[返回原文]", "[Custom return label]"));
    const current = value(await parse(edited));
    expect(await apply(edited, update(old.units[0].entryHash, "set-note", "draft"))).toMatchObject({ ok: false, code: "conflict" });
    const result = value(await apply(edited, update(current.units[0].entryHash, "set-note", "draft\r")));
    expect(result.aggregate.units[0].excerpt).toBe("independently edited 📖");
    expect(text(result.bytes)).toContain("[Custom return label]");
    const slot = current.units[0].spans.noteSlot!;
    expectBytesEqual(result.bytes, utf8(text(edited.subarray(0, slot.userMarkdown.start)) + "draft\r" + text(edited.subarray(slot.userMarkdown.end))));
    expect(text(result.bytes)).toContain("*User **chapter** · 2024-02-29 23:59 UTC*");
  });

  it("removes the whole optional slot, preserving quote/backlink/free areas and other unit bytes", async () => {
    const prefix = header("\r\n") + "free 📚\r";
    const suffix = "between\n" + unit(second, "untouched", "\r") + "tail";
    const bytes = utf8(prefix + unit(first, "body\r\n", "\r\n", "Заметка") + suffix);
    const before = value(await parse(bytes));
    const slot = before.units[0].spans.noteSlot!;
    const result = value(await apply(bytes, update(before.units[0].entryHash, "remove-note")));
    expectBytesEqual(result.bytes, utf8(text(bytes.subarray(0, slot.start)) + text(bytes.subarray(slot.end))));
    expect(result.aggregate.units[0].noteMarkdown).toBeNull();
    expect(result.aggregate.units[0].excerpt).toBe(before.units[0].excerpt);
    expect(result.aggregate.units[1].entryHash).toBe(before.units[1].entryHash);
    expect(text(result.bytes)).not.toContain("### Заметка");
    expect(await apply(result.bytes, update(result.aggregate.units[0].entryHash, "remove-note"))).toMatchObject({ ok: false, code: "conflict" });
  });

  it("adds a slot to a note-free unit, and requires explicit removal for existing blank notes", async () => {
    const bytes = utf8(header("\r") + unit(first, null, "\r"));
    const before = value(await parse(bytes));
    const command = update(before.units[0].entryHash, "set-note", "body\r");
    command.payload = { ...command.payload, noteHeading: "笔记" };
    const result = value(await apply(bytes, command));
    expect(result.aggregate.units[0].noteMarkdown).toBe("body\r");
    expect(text(result.bytes)).toContain("### 笔记\r");
    expect(await apply(result.bytes, update(result.aggregate.units[0].entryHash, "set-note", " \r\n"))).toMatchObject({ ok: false });
    const blank = utf8(header() + unit(first, ""));
    const parsed = value(await parse(blank));
    expect(parsed.units[0].noteMarkdown).toBe("");
    expect(value(await apply(blank, update(parsed.units[0].entryHash, "remove-note"))).aggregate.units[0].noteMarkdown).toBeNull();
  });

  it.each(["\n", "\r\n", "\r"])("removes a unit without seam cleanup under %j", async (eol) => {
    const prefix = header("\r\n") + "free-before\r";
    const suffix = "\r\nfree-between\n" + unit(second, null, eol, "Note", "") + "";
    const bytes = utf8(prefix + unit(first, "body", eol) + suffix);
    const before = value(await parse(bytes));
    const result = value(await apply(bytes, update(before.units[0].entryHash, "remove-unit")));
    expectBytesEqual(result.bytes, utf8(prefix + suffix));
    expect(result.aggregate.units).toHaveLength(1);
    expect(result.aggregate.units[0].entryHash).toBe(before.units[1].entryHash);
    expect(result.receipt).toMatchObject({ operation: "remove-unit", entryHash: null, removed: true, previousEntryHash: before.units[0].entryHash });
  });

  it("patches and removes a note at EOF without adding an outer marker EOL", async () => {
    const bytes = utf8(header() + unit(first, "old", "\n", "Custom", ""));
    const before = value(await parse(bytes));
    const edited = value(await apply(bytes, update(before.units[0].entryHash, "set-note", "user trailing CR\r")));
    expect(edited.aggregate.units[0].noteMarkdown).toBe("user trailing CR\r");
    expect(text(edited.bytes).endsWith(marker("annotation", "end"))).toBe(true);
    const removed = value(await apply(edited.bytes, update(edited.aggregate.units[0].entryHash, "remove-note")));
    expect(text(removed.bytes).endsWith(marker("annotation", "end"))).toBe(true);
    expect(removed.aggregate.units[0].noteMarkdown).toBeNull();
    const added = value(await apply(removed.bytes, update(removed.aggregate.units[0].entryHash, "set-note", "new body\n")));
    expect(text(added.bytes).endsWith(marker("annotation", "end"))).toBe(true);
    expect(added.aggregate.units[0].noteMarkdown).toBe("new body\n");
  });

  it("rejects removal that merges a non-target end-marker CR with a free-area LF", async () => {
    const bytes = utf8(header() + unit(first, null, "\r") + unit(second, "remove", "\n") + "\nfree suffix");
    const before = value(await parse(bytes));
    expect(await apply(bytes, update(before.units[1].entryHash, "remove-unit", undefined, second))).toMatchObject({ ok: false });
    expect(bytes).toEqual(utf8(header() + unit(first, null, "\r") + unit(second, "remove", "\n") + "\nfree suffix"));
    const unsafe = utf8(header() + unit(first, null, "\r") + "\nfree suffix");
    expect(value(await parse(unsafe)).units[0].entryHash).not.toBe(before.units[0].entryHash);
  });

  it("retains the document and all free bytes when removing its last unit at EOF without EOL", async () => {
    const prefix = header() + "free\n";
    const bytes = utf8(prefix + unit(first, "body", "\n", "Note", ""));
    const parsed = value(await parse(bytes));
    const result = value(await apply(bytes, update(parsed.units[0].entryHash, "remove-unit")));
    expectBytesEqual(result.bytes, utf8(prefix));
    expect(result.aggregate.units).toEqual([]);
    expect(await parse(result.bytes)).toMatchObject({ ok: true, value: { units: [] } });
  });

  it("rejects marker injection, unclosed fences and unsupported body patches without mutating bytes", async () => {
    const bytes = utf8(header() + unit(first, "old"));
    const before = value(await parse(bytes));
    for (const body of ["```\nnever closed", `body\n${marker("note", "end")}\n`, `body\n${marker("annotation", "end")}\n`, `body\n${marker("note", "start", second)}\n`]) {
      expect(await apply(bytes, update(before.units[0].entryHash, "set-note", body))).toMatchObject({ ok: false });
      expect(bytes).toEqual(utf8(header() + unit(first, "old")));
    }
    expect(await apply(bytes, update(`sha256:${"a".repeat(64)}`, "remove-unit"))).toMatchObject({ ok: false, code: "conflict" });
  });

  it("snapshots Node Buffer memory and DTO fields before asynchronous hashing", async () => {
    const Buffer = (globalThis as unknown as { Buffer: { from(text: string): Uint8Array } }).Buffer;
    const sourceText = header() + unit(first, "old");
    const bytes = Buffer.from(sourceText);
    const pendingParse = parse(bytes);
    bytes.fill(0);
    const parsed = value(await pendingParse);
    expect(parsed.units[0].noteMarkdown).toBe("old");
    const input = Buffer.from(sourceText);
    const command = update(parsed.units[0].entryHash, "set-note", "draft\r");
    const pendingPatch = apply(input, command);
    input.fill(0);
    command.payload = { operation: "set-note", noteMarkdown: "mutated" };
    command.annotationId = second;
    command.precondition = { kind: "create" };
    const result = value(await pendingPatch);
    expect(result.aggregate.units[0].noteMarkdown).toBe("draft\r");
    expect(result.receipt.annotationId).toBe(first);
    const creation = create("snapshot excerpt", "snapshot body\n");
    const pendingCreate = apply(null, creation);
    creation.payload = { operation: "create-unit", annotationCreatedAt: "2026-10-24T12:34:56.789Z", excerpt: "changed" };
    expect(value(await pendingCreate).aggregate.units[0]).toMatchObject({ excerpt: "snapshot excerpt", noteMarkdown: "snapshot body\n" });
  });
});


describe("V3 new presentation and insertion invariants", () => {
  const third = "123e4567-e89b-12d3-a456-426614174003";
  const position = (annotationId: string, spineIndex: number, start: number, end: number, entryHash?: string) =>
    ({ annotationId, spineIndex, start, end, ...(entryHash ? { entryHash } : {}) });
  it("writes an escaped free-prefix H1, an emphasis UTC footer, fixed backlink, optional H3 and owned final divider", async () => {
    const command = create("one\n\nthree", "[[knowledge]]\r\n#tag\n");
    command.payload = { ...command.payload, bookTitle: "Book [title] <tag>", chapterTitle: "Chapter **one** <html>", noteHeading: "Заметка" };
    const built = value(await apply(null, command)); const parsed = value(await parse(built.bytes)); const unit = parsed.units[0];
    const raw = text(built.bytes);
    expect(raw).toContain("# Book \\[title\\] \\<tag\\>\n\n");
    expect(text(built.bytes.subarray(unit.spans.footer.start, unit.spans.footer.end))).toBe("*Chapter \\*\\*one\\*\\* \\<html\\> · 2026-10-24 12:34 UTC*\n");
    expect(raw.indexOf("[↩︎]")).toBeGreaterThan(raw.indexOf("> three"));
    expect(raw).toContain(`> one\n> \n> three [↩︎](${uri()})\n\n${marker("note", "start")}`);
    expect(raw.indexOf("ob-ebook:note:end")).toBeLessThan(raw.indexOf("*Chapter"));
    expect(raw.match(/\[↩︎\]/g)).toHaveLength(1);
    expect(unit.noteMarkdown).toBe("[[knowledge]]\r\n#tag\n");
    expect(text(built.bytes.subarray(unit.spans.divider.start, unit.spans.divider.end))).toBe("\n---\n");
    const changed = create("second quote", undefined, second);
    changed.payload = { ...changed.payload, bookTitle: "Renamed book" };
    const next = value(await apply(built.bytes, changed));
    expect(text(next.bytes)).not.toContain("Renamed book");
    expectBytesEqual(next.bytes.subarray(0, unit.start), built.bytes.subarray(0, unit.start));
    const removed = value(await apply(built.bytes, update(unit.entryHash, "remove-unit")));
    expectBytesEqual(removed.bytes, built.bytes.subarray(0, unit.start));
  });
  it.each(["heading", "divider", "old-layout", "old-autolink"])("rejects unsupported %s without migration or broad rewrite", async mode => {
    const source = header() + unit();
    let old = source;
    if (mode === "heading" || mode === "old-layout") old = old.replace("*未识别章节 · 2026-10-24 12:34 UTC*\n\n", "");
    if (mode === "divider" || mode === "old-layout") old = old.replace("\n---\n" + marker("annotation", "end"), "\n" + marker("annotation", "end"));
    if (mode === "old-autolink") old = old.replace(`[返回原文](${uri()})`, `<${uri()}>`);
    const input = utf8(old); const wire = value(await parseBookNoteV3(input, bookId));
    expect(await parse(input)).toMatchObject({ ok: false });
    expect(await apply(input, update(wire.units[0].entryHash, "remove-unit"))).toMatchObject({ ok: false });
    expectBytesEqual(input, utf8(old));
  });
  it("inserts spine 3, 1, 2 without reserializing any existing unit or free-prefix byte", async () => {
    let built = value(await apply(utf8(header("\r\n") + "# User title\r\n自由前缀\r\n"), create("third", undefined, third, "\r\n")));
    const thirdHash = built.receipt.entryHash!;
    const prefix = built.bytes.subarray(0, value(await parse(built.bytes)).units[0].start);
    const firstInsert = value(await patchSemanticBookNoteV3(built.bytes, bookId, workspaceId, create("first", undefined, first), { positions: [
      position(third, 2, 0, 3, thirdHash), position(first, 0, 4, 9),
    ] }));
    const firstHash = firstInsert.receipt.entryHash!;
    built = value(await patchSemanticBookNoteV3(firstInsert.bytes, bookId, workspaceId, create("second", "note\r", second, "\r"), { positions: [
      position(third, 2, 0, 3, thirdHash), position(first, 0, 4, 9, firstHash), position(second, 1, 100, 105),
    ] }));
    expect(built.aggregate.units.map(unit => unit.annotationId)).toEqual([first, second, third]);
    expect(built.receipt.placement).toEqual({ kind: "source-order" });
    expect(built.aggregate.units[0].entryHash).toBe(firstHash); expect(built.aggregate.units[2].entryHash).toBe(thirdHash);
    expectBytesEqual(built.bytes.subarray(0, prefix.length), prefix);
  });
  it.each(["equal", "shorter", "longer"])("uses UTF16 start/end and stable %s positions, never IDs or titles", async mode => {
    const original = value(await apply(null, create("📚", undefined, second)));
    const rangeEnd = mode === "shorter" ? 3 : mode === "longer" ? 7 : 5;
    const result = value(await patchSemanticBookNoteV3(original.bytes, bookId, workspaceId, create("new", undefined, first), { positions: [
      position(second, 0, 1, 5, original.receipt.entryHash!), position(first, 0, 1, rangeEnd),
    ] }));
    expect(result.aggregate.units.map(unit => unit.annotationId)).toEqual(mode === "shorter" ? [first, second] : [second, first]);
    expect(result.receipt.placement).toEqual({ kind: "source-order" });
  });
  it.each(["missing", "changed-hash", "negative", "fractional", "duplicate-key", "inverted", "free-content", "custom-order"])("explicitly appends for %s, preserving all previous raw bytes", async mode => {
    let original = value(await apply(null, create("first")));
    original = value(await apply(original.bytes, create("second", undefined, second)));
    if (mode === "free-content") {
      const parsed = value(await parse(original.bytes)); const at = parsed.units[1].start;
      original.bytes = utf8(text(original.bytes.subarray(0, at)) + "自由字节\r\n---\r\n" + text(original.bytes.subarray(at)));
    }
    const parsed = value(await parse(original.bytes));
    let positions = [position(first, 0, 10, 20, parsed.units[0].entryHash), position(second, 1, 10, 20, parsed.units[1].entryHash), position(third, 0, 1, 2)];
    if (mode === "missing") positions = positions.slice(1);
    if (mode === "changed-hash") positions[0].entryHash = `sha256:${"0".repeat(64)}`;
    if (mode === "negative") positions[2].start = -1;
    if (mode === "fractional") positions[2].start = 0.5;
    if (mode === "duplicate-key") positions.push({ ...positions[0] });
    if (mode === "inverted") positions[2].end = positions[2].start;
    if (mode === "custom-order") positions[0].spineIndex = 2;
    const result = value(await patchSemanticBookNoteV3(original.bytes, bookId, workspaceId, create("new", undefined, third), { positions }));
    expect(result.receipt.placement?.kind).toBe("safe-append");
    expect(result.aggregate.units.map(unit => unit.annotationId)).toEqual([first, second, third]);
    expectBytesEqual(result.bytes.subarray(0, original.bytes.length), original.bytes);
    expect(result.aggregate.units.slice(0, 2).map(unit => unit.entryHash)).toEqual(parsed.units.map(unit => unit.entryHash));
  });
});


describe("G4 content-first Markdown footer", () => {
  const createdAt = "2026-10-24T12:34:56.789Z";
  const footerUnit = (eol: NoteEolV3 = "\n") => `${marker("annotation", "start")}${eol}> content first${eol}${eol}*第一章 › 小节 · 2026-10-24 12:34 UTC*${eol}${eol}[返回原文](${uri()})${eol}${eol}---${eol}${marker("annotation", "end")}${eol}`;
  it("parses quote then emphasis UTC footer and independent backlink without an H2", async () => {
    const bytes = utf8(header() + footerUnit()), parsed = value(await parse(bytes));
    expect(parsed.units[0].excerpt).toBe("content first");
    expect(parsed.units[0].spans).not.toHaveProperty("chapter");
    expect(text(bytes.subarray(parsed.units[0].spans.footer.start, parsed.units[0].spans.footer.end))).toBe("*第一章 › 小节 · 2026-10-24 12:34 UTC*\n");
  });
  it("rejects the replaced H2 grammar rather than treating it as a writable legacy unit", async () => {
    const old = header() + `${marker("annotation", "start")}\n## Chapter\n\n> old quote\n\n[返回原文](${uri()})\n\n---\n${marker("annotation", "end")}\n`;
    expect(await parse(utf8(old))).toMatchObject({ ok: false });
  });
  it.each([
    "*Chapter · 2026-02-30 12:34 UTC*", "*Chapter · 2026-10-24 24:00 UTC*",
    "*Chapter · 2026-10-24 12:60 UTC*", "*Chapter · 2026-10-24 12:34*",
    "*Chapter · 2026-10-24 12:34 +00:00*", "Chapter · 2026-10-24 12:34 UTC",
    "**Chapter · 2026-10-24 12:34 UTC**", "## Chapter",
  ])("rejects malformed footer %s without granting write eligibility", async footer => {
    const source = utf8(header() + footerUnit().replace("*第一章 › 小节 · 2026-10-24 12:34 UTC*", footer));
    const wire = value(await parseBookNoteV3(source, bookId));
    expect(await parse(source)).toMatchObject({ ok: false });
    expect(await apply(source, update(wire.units[0].entryHash, "set-note", "draft"))).toMatchObject({ ok: false });
  });
  it.each(["quote-footer", "footer-backlink", "slot-footer", "footer-before-quote", "slot-after-backlink"])("rejects missing separators or incorrect content order: %s", async mode => {
    const footer = "*第一章 › 小节 · 2026-10-24 12:34 UTC*";
    let source = header() + footerUnit();
    if (mode === "quote-footer") source = source.replace("> content first\n\n", "> content first\n");
    if (mode === "footer-backlink") source = source.replace(`${footer}\n\n`, `${footer}\n`);
    if (mode === "footer-before-quote") source = source.replace(`> content first\n\n${footer}`, `${footer}\n\n> content first`);
    const slot = `${marker("note", "start")}\n### 笔记\n\nbody\n${marker("note", "end")}\n`;
    if (mode === "slot-footer") source = source.replace(footer, slot + footer);
    if (mode === "slot-after-backlink") source = source.replace(`[返回原文](${uri()})\n\n`, `[返回原文](${uri()})\n\n${slot}\n`);
    expect(await parse(utf8(source))).toMatchObject({ ok: false });
  });
  it("keeps the backlink with the excerpt before the note and retained-createdAt footer", async () => {
    const command: MarkdownPatchCommand = { bookId, annotationId: first, precondition: { kind: "create" }, payload: {
      operation: "create-unit", excerpt: "content first", noteMarkdown: "user note\n", noteHeading: "笔记",
      chapterTitle: "第一章 › 小节", annotationCreatedAt: createdAt,
    } };
    const built = value(await apply(null, command)), raw = text(built.bytes);
    expect(raw).not.toContain("## 第一章");
    expect(raw.indexOf("user note")).toBeLessThan(raw.indexOf("*第一章 › 小节 · 2026-10-24 12:34 UTC*"));
    expect(raw.indexOf("[↩︎]")).toBeLessThan(raw.indexOf("user note"));
  });
  it.each(["\n", "\r\n", "\r"] as const)("owns only the inserted slot separator and roundtrips %j raw bytes", async eol => {
    const source = utf8(header(eol) + "# Free prefix" + eol + footerUnit(eol) + eol + "Free tail\r\n");
    const before = value(await parse(source)).units[0];
    const added = value(await apply(source, update(before.entryHash, "set-note", "  raw body\r\n", first)));
    const noted = value(await parse(added.bytes)).units[0], slot = noted.spans.noteSlot!;
    expect(slot.end).toBe(noted.spans.footer.start);
    expect(text(added.bytes.subarray(slot.end - utf8(eol).length, slot.end))).toBe(eol);
    const removed = value(await apply(added.bytes, update(noted.entryHash, "remove-note")));
    expectBytesEqual(removed.bytes, source); expect(removed.receipt.entryHash).toBe(before.entryHash);
  });
  it.each(["\n", "\r\n", "\r"] as const)("preserves extra user separator bytes through slot removal under %j", async eol => {
    const source = utf8(header(eol) + unit(first, "body", eol).replace(`${marker("note", "end")}${eol}${eol}`, `${marker("note", "end")}${eol}${eol} \t${eol}${eol}`));
    const before = value(await parse(source)).units[0], slot = before.spans.noteSlot!;
    expect(text(source.subarray(slot.end, before.spans.footer.start))).toBe(` \t${eol}${eol}`);
    const removed = value(await apply(source, update(before.entryHash, "remove-note")));
    expectBytesEqual(removed.bytes, utf8(text(source.subarray(0, slot.start)) + text(source.subarray(slot.end))));
    const added = value(await apply(removed.bytes, update(removed.receipt.entryHash!, "set-note", "new body\r\n")));
    const roundtrip = value(await apply(added.bytes, update(added.receipt.entryHash!, "remove-note")));
    expectBytesEqual(roundtrip.bytes, removed.bytes);
  });
});
