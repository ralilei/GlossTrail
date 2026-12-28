import { isStableId, type JsonObject } from "./contracts";
import { sha256Hex } from "./source-bytes";
import { createBookNoteBacklinkV3, inspectBookNoteBacklinkV3, parseBookNoteBacklinkV3 } from "./book-note-backlink-v3";
import { createBookNoteV3PatchParser, parseBookNoteV3Document, type NoteUnitV3, type ParsedBookNoteV3Document } from "./book-notes-v3";
import {
  invalidNote, noteMarkdownParser, noteMarkdownBlockParser, notePhysicalLines, noteUtf8Decoder, spliceNoteBytes,
  type NoteOutcome, type NotePhysicalLine,
} from "./book-notes-v3-markdown";
import {
  captureSemanticMarkdownCreateCohort, validateSemanticMarkdownPatchCommand, isAnnotationCreatedAtV3,
  type CreateMarkdownUnitCommand, type CreateMarkdownUnitPayload, type MarkdownAggregate, type MarkdownPatchCommand,
  type MarkdownPatchReceipt, type NoteEolV3, type NoteHeadingV3, type BookNotePlacementV3,
} from "./reader-data-contracts";

const encoder = new TextEncoder();
const NOTE_BACKLINK_LABEL = "↩︎";
const LEGACY_NOTE_BACKLINK_LABEL = "返回原文";
const BACKLINK_LABELS = [NOTE_BACKLINK_LABEL, LEGACY_NOTE_BACKLINK_LABEL];
const NOTE_MARKER = /^<!-- ob-ebook:note:(start|end) annotationId="([0-9a-f-]+)" -->$/;
const NOTE_PREFIX = /^\s*<!--\s*ob-ebook:note\b/;
const BLANK = /^[ \t]*$/;
const QUOTE_ROW = /^ {0,3}>[ \t]?/;
/** A single canonical paragraph whose characters cannot introduce Markdown syntax. */
const PLAIN_QUOTE = /^> (?!.* $)([\p{L}\p{Extended_Pictographic}][\p{L}\p{M}\p{N}\p{Extended_Pictographic}\u200d.,:，。！？；：、… ]*)$/u;

export interface NoteByteSpanV3 { start: number; end: number }
export interface NoteSlotSpansV3 extends NoteByteSpanV3 {
  heading: NoteByteSpanV3;
  userMarkdown: NoteByteSpanV3;
  framing: NoteByteSpanV3;
  /** The note:start line fixes the separator, independently of user trailing EOL bytes. */
  eol: NoteEolV3;
}
export interface SemanticNoteUnitV3 extends NoteUnitV3 {
  /** Omitted if the readable quotation cannot prove an exact plaintext excerpt. */
  excerpt?: string;
  noteMarkdown: string | null;
  spans: {
    body: NoteByteSpanV3;
    footer: NoteByteSpanV3;
    divider: NoteByteSpanV3;
    quote: NoteByteSpanV3;
    backlink: NoteByteSpanV3;
    noteSlot: NoteSlotSpansV3 | null;
  };
}
export interface ParsedSemanticBookNoteV3 {
  bookId: string;
  units: readonly SemanticNoteUnitV3[];
}
export interface SemanticBookNotePatchV3 {
  bytes: Uint8Array;
  aggregate: MarkdownAggregate;
  receipt: MarkdownPatchReceipt;
}

function conflict(reason: string): NoteOutcome<never> {
  return { ok: false, code: "conflict", reason };
}
function isBlankLine(line: NotePhysicalLine): boolean {
  return BLANK.test(line.text);
}

function firstContentLine(lines: readonly NotePhysicalLine[], index: number, limit: number, step = 1): number {
  while (index !== limit && isBlankLine(lines[index])) index += step;
  return index;
}

const allowedQuoteBlocks = new Set(["blockquote_open", "blockquote_close", "paragraph_open", "paragraph_close", "inline"]);
const allowedQuoteChildren = new Set(["text", "softbreak", "hardbreak"]);
const allowedBacklinkLabelTokens = new Set(["text", "code_inline", "em_open", "em_close", "strong_open", "strong_close"]);

type MarkdownToken = ReturnType<typeof noteMarkdownParser.parse>[number];

function inspectBacklink(
  tokens: readonly MarkdownToken[],
  expected: Parameters<typeof parseBookNoteBacklinkV3>[1],
) {
  // An actual terminal link may contain formatted labels, but cannot have a
  // title, images, nested links, or any trailing text in the label tokens.
  const first = tokens[0];
  if (first?.type !== "link_open" || first.attrs?.length !== 1 || tokens[tokens.length - 1].type !== "link_close"
    || tokens.slice(1, -1).some(token => !allowedBacklinkLabelTokens.has(token.type))) {
    return invalidNote("backlink requires one inline return link");
  }
  return parseBookNoteBacklinkV3(String(first.attrGet("href")), expected);
}

function trailingBacklinkSeparator(row: string): number {
  // Keep source offsets from the Markdown tokenizer. Searching for a literal
  // bracket can select part of the quotation or a nested bracket in a label.
  const parser = noteMarkdownParser.inline;
  const state = new parser.State(row.trimEnd(), noteMarkdownParser, {}, []);
  let start = 0;
  while (state.pos < state.posMax) {
    start = state.pos;
    parser.skipToken(state);
  }
  return state.src.startsWith(" [", start - 1) ? start - 1 : -1;
}

function provenExcerpt(
  lines: readonly NotePhysicalLine[],
  tokens: ReturnType<typeof noteMarkdownParser.parse>,
  documentEnvironment: Record<string, unknown>,
): string | undefined {
  if (tokens.some(token => !allowedQuoteBlocks.has(token.type) || token.type === "blockquote_open" && token.level !== 0)) {
    return undefined;
  }

  const inlineTokens = tokens.filter((token) => token.type === "inline");
  for (const token of inlineTokens) {
    if (
      token.children?.some((child) => !allowedQuoteChildren.has(child.type))
    ) {
      return undefined;
    }
  }

  const parts: string[] = [];
  let inlineIndex = 0;
  for (const [relative, line] of lines.entries()) {
    const row = line.text.replace(QUOTE_ROW, "");
    if (row.trim().length > 0) {
      for (; inlineIndex < inlineTokens.length; inlineIndex++) {
        // These MarkdownIt block rules assign a line map to every inline token.
        if (relative < inlineTokens[inlineIndex].map![1]) break;
      }
      if (inlineIndex === inlineTokens.length || relative < inlineTokens[inlineIndex].map![0]) return undefined;
    }
    if (/^ {0,3}>\t/.test(line.text) || row.includes("\u0000")) return undefined;

    const plain = PLAIN_QUOTE.exec(line.text)?.[1];
    if (row === "" || plain) {
      parts.push(row);
    } else {
      const rowTokens = noteMarkdownParser.parseInline(row, documentEnvironment);
      const children = rowTokens[0]?.children;
      if (!children || children.some((token) => token.type !== "text")) return undefined;
      for (const child of children) parts.push(child.content);
    }
    if (relative + 1 < lines.length) parts.push(line.eol);
  }
  return parts.join("");
}

/** Wire-valid does not imply semantically writable. */
export function parseSemanticBookNoteV3(
  bytes: Uint8Array,
  bookId: string,
  workspaceId: string,
): Promise<NoteOutcome<ParsedSemanticBookNoteV3>> {
  return parseSemanticSnapshot(bytes, bookId, workspaceId, parseBookNoteV3Document);
}

function createSemanticPatchParser(): typeof parseSemanticBookNoteV3 {
  const parseWire = createBookNoteV3PatchParser();
  const state: { units?: ReadonlyMap<string, SemanticNoteUnitV3> } = {};
  return (bytes, bookId, workspaceId) => parseSemanticSnapshot(bytes, bookId, workspaceId, parseWire, state);
}

async function parseSemanticSnapshot(
  bytes: Uint8Array,
  bookId: string,
  workspaceId: string,
  parseWire: typeof parseBookNoteV3Document,
  previous?: { units?: ReadonlyMap<string, SemanticNoteUnitV3> },
): Promise<NoteOutcome<ParsedSemanticBookNoteV3>> {
  if (!isStableId(workspaceId)) {
    return invalidNote("invalid active workspace identity");
  }

  const documentEnvironment: Record<string, unknown> = {};
  const wireResult = await parseWire(bytes, bookId, documentEnvironment);
  if (!wireResult.ok) return wireResult;

  const wire = wireResult.value;
  // Reference definitions can change the interpretation of any quotation,
  // including a byte-identical unit. Full parsing remains necessary there.
  const reusable = previous && wire.byteIdenticalUnits
    && !wire.lines.some(line => line.text.includes("]:"));
  const result = parseSemanticDocument(
    wire, bookId, workspaceId, documentEnvironment, reusable ? previous.units : undefined,
  );
  if (previous) {
    previous.units = reusable && result.ok
      ? new Map(result.value.units.map(unit => [unit.annotationId, unit]))
      : undefined;
  }
  return result;
}

function parseSemanticDocument(
  wire: ParsedBookNoteV3Document,
  bookId: string,
  workspaceId: string,
  documentEnvironment: Record<string, unknown>,
  previousUnits?: ReadonlyMap<string, SemanticNoteUnitV3>,
): NoteOutcome<ParsedSemanticBookNoteV3> {
  const lines = wire.lines;
  const markersByAnnotationId = new Map<string, number[]>();
  const owners = wire.parsed.units;
  let ownerCursor = 0;
  for (let lineIndex = wire.bodyStart; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (wire.fenced.has(lineIndex) || !NOTE_PREFIX.test(line.text)) continue;
    while (ownerCursor < owners.length && line.start >= owners[ownerCursor].end) ownerCursor += 1;
    const owner = owners[ownerCursor];
    const match = NOTE_MARKER.exec(line.text);
    if (!match || !owner || line.start <= owner.start || line.end >= owner.end || match[2] !== owner.annotationId) {
      return invalidNote("malformed or misplaced note marker");
    }
    const markers = markersByAnnotationId.get(owner.annotationId);
    if (markers) markers.push(lineIndex);
    else markersByAnnotationId.set(owner.annotationId, [lineIndex]);
  }

  const semanticUnits: SemanticNoteUnitV3[] = [];
  const knownFooters = new Set<string>();
  let physicalIndex = wire.bodyStart;
  for (const unit of wire.parsed.units) {
    const previousUnit = wire.byteIdenticalUnits?.has(unit.annotationId) && previousUnits?.get(unit.annotationId);
    const unitMarkers = markersByAnnotationId.get(unit.annotationId) ?? [];
    if (previousUnit && sameSemanticMarkers(previousUnit, unit.start, lines, unitMarkers)) {
      semanticUnits.push(moveSemanticUnit(previousUnit, unit.start));
      continue;
    }
    while (physicalIndex < lines.length && lines[physicalIndex].start < unit.start) physicalIndex++;
    const startIndex = physicalIndex;
    while (physicalIndex < lines.length && lines[physicalIndex].end < unit.end) physicalIndex++;
    const closingIndex = physicalIndex;
    if (lines[startIndex]?.start !== unit.start || lines[closingIndex]?.end !== unit.end || closingIndex <= startIndex) {
      return invalidNote("invalid unit line boundaries");
    }
    physicalIndex++;

    const dividerIndex = closingIndex - 1;
    const blankBeforeDividerIndex = dividerIndex - 1;
    if (
      dividerIndex <= startIndex + 2 ||
      lines[dividerIndex].text !== "---" ||
      lines[blankBeforeDividerIndex].text !== ""
    ) {
      return invalidNote("unit requires its own blank-separated trailing divider");
    }

    const backlinkIndex = firstContentLine(lines, dividerIndex - 2, startIndex, -1);

    // Older units place the return link between the UTC footer and the divider.
    let footerIndex = backlinkIndex;
    const inline = !lines[backlinkIndex].text.startsWith("[");
    if (!inline) {
      if (backlinkIndex - 1 <= startIndex || !isBlankLine(lines[backlinkIndex - 1])) {
        return invalidNote("footer and backlink need a blank separator");
      }
      footerIndex = firstContentLine(lines, backlinkIndex - 1, startIndex, -1);
    }

    const quoteStart = firstContentLine(lines, Math.min(startIndex + 1, footerIndex), footerIndex);
    let quoteEnd = quoteStart;
    while (quoteEnd < footerIndex && QUOTE_ROW.test(lines[quoteEnd].text)) {
      quoteEnd += 1;
    }
    if (quoteEnd === quoteStart) return invalidNote("unit is missing its readable blockquote");

    const expectedBacklink = { workspaceId, bookId, annotationId: unit.annotationId };
    const canonicalBacklink = createBookNoteBacklinkV3(expectedBacklink);
    if (!canonicalBacklink.ok) return canonicalBacklink;
    const canonicalLink = `[${NOTE_BACKLINK_LABEL}](${canonicalBacklink.value})`;
    const last = lines[quoteEnd - 1];
    let quoteTail = last;
    let backlinkLine = lines[backlinkIndex];
    if (inline) {
      // Generated brackets in the excerpt are escaped. Use the exact suffix
      // first so edits to the leading excerpt can keep their literal brackets.
      const split = last.text.endsWith(" " + canonicalLink)
        ? last.text.length - canonicalLink.length - 1
        : trailingBacklinkSeparator(last.text);
      if (split < 1) return invalidNote("quote requires a trailing return link");
      const text = last.text.slice(split + 1);
      const start = last.textEnd - encoder.encode(text).byteLength;
      backlinkLine = { ...last, text, start };
      quoteTail = { ...last, text: last.text.slice(0, split), textEnd: start - 1, end: start - 1 };
    }
    if (backlinkLine.text !== canonicalLink && backlinkLine.text !== `[${LEGACY_NOTE_BACKLINK_LABEL}](${canonicalBacklink.value})`) {
      const children = noteMarkdownParser.parseInline(backlinkLine.text.trimEnd(), {})[0]?.children ?? [];
      const checked = inspectBacklink(children, expectedBacklink);
      if (!checked.ok) return checked;
    }

    const footerLine = lines[footerIndex];
    if (!knownFooters.has(footerLine.text)) {
      const footerMatch = footerLine.text.match(/^\*(.+) · (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC\*$/);
      const footerTokens = noteMarkdownParser.parse(footerLine.text, {});
      const footerChildren = footerTokens[1]?.children;
      if (
        !footerMatch ||
        !isAnnotationCreatedAtV3(`${footerMatch[2]}T${footerMatch[3]}:00Z`) ||
        footerTokens.length !== 3 ||
        footerTokens[0].type !== "paragraph_open" ||
        footerChildren?.[0]?.type !== "em_open" ||
        footerChildren[footerChildren.length - 1]?.type !== "em_close"
      ) {
        return invalidNote("unit requires an emphasis chapter and absolute UTC minute footer");
      }
      if (knownFooters.size < 64) knownFooters.add(footerLine.text);
    }

    const plainQuote = quoteEnd === quoteStart + 1 && PLAIN_QUOTE.exec(quoteTail.text)?.[1];
    let quoteTokens: MarkdownToken[] | undefined;
    if (!plainQuote || inline && backlinkLine.text !== canonicalLink) {
      const quoteMarkdown = lines.slice(quoteStart, quoteEnd)
        .map((line) => line.text + line.eol)
        .join("");
      quoteTokens = noteMarkdownParser.parse(quoteMarkdown, documentEnvironment);
      if (
        quoteTokens[0]?.type !== "blockquote_open" ||
        quoteTokens[quoteTokens.length - 1]?.type !== "blockquote_close" ||
        quoteTokens.filter((token) => token.type === "blockquote_open" && token.level === 0).length !== 1
      ) {
        return invalidNote("quotation is not a single readable blockquote");
      }
      if (inline) {
        // Verify the Markdown output, including the position of the link.
        // A suffix inside an indented block, fence, or code span is not a link.
        const tail = quoteTokens.filter(token => token.type === "inline").at(-1);
        if (tail?.map?.[1] !== quoteEnd - quoteStart) return invalidNote("quotation does not end with a visible return link");
        const children = tail.children ?? [];
        let linkIndex = children.length - 1;
        while (linkIndex >= 0 && children[linkIndex].type !== "link_open") linkIndex--;
        const checked = inspectBacklink(children.slice(linkIndex), expectedBacklink);
        if (!checked.ok) return checked;
        children.length = linkIndex;
        const duplicate = quoteTokens.some(token => token.children?.some(child =>
          child.type === "link_open" && String(child.attrGet("href")).startsWith("obsidian://ob-ebook-open?")));
        if (duplicate) return invalidNote("duplicate return link in quotation");
      }
    }

    if (
      quoteEnd >= footerIndex ||
      !isBlankLine(lines[quoteEnd])
    ) {
      return invalidNote("quote and note/footer need a blank separator");
    }
    const firstRemainingNonblank = firstContentLine(lines, quoteEnd, footerIndex);

    let noteMarkdown: string | null = null;
    let noteSlot: NoteSlotSpansV3 | null = null;
    if (unitMarkers.length === 0) {
      if (firstRemainingNonblank !== footerIndex) {
        return invalidNote("unknown unit structure outside note slot");
      }
    } else {
      if (unitMarkers.length !== 2) return invalidNote("note markers must be unique and paired");
      const [openingIndex, closingIndex] = unitMarkers;
      const openingMarkerLine = lines[openingIndex];
      const closingMarkerLine = lines[closingIndex];
      const openingMarker = NOTE_MARKER.exec(openingMarkerLine.text);
      const closingMarker = NOTE_MARKER.exec(closingMarkerLine.text);
      if (
        openingMarker?.[1] !== "start" || closingMarker?.[1] !== "end"
        || openingIndex !== firstRemainingNonblank || closingIndex <= openingIndex + 2
        || closingIndex + 1 >= footerIndex
      ) return invalidNote("unpaired, misplaced, or foreign note marker");
      for (let index = closingIndex + 1; index < footerIndex; index += 1) {
        if (!isBlankLine(lines[index])) {
          return invalidNote("unpaired, misplaced, or foreign note marker");
        }
      }

      const headingLine = lines[openingIndex + 1];
      const ownedBlankLine = lines[openingIndex + 2];
      const firstAfterCloseLine = lines[closingIndex + 1];
      const headingTokens = noteMarkdownBlockParser.parse(headingLine.text, {});
      if (
        headingLine.eol.length === 0 ||
        headingTokens.length !== 3 ||
        headingTokens[0].type !== "heading_open" ||
        headingTokens[0].tag !== "h3" ||
        ownedBlankLine.text !== "" ||
        ownedBlankLine.eol.length === 0 ||
        firstAfterCloseLine.eol.length === 0
      ) {
        return invalidNote("note slot requires its heading and owned blank separator");
      }

      const eol = openingMarkerLine.eol;
      if (!eol) return invalidNote("note marker has no framing EOL");
      const userStart = ownedBlankLine.end;
      const framingEol = encoder.encode(eol);
      const userEnd = closingMarkerLine.start - framingEol.byteLength;
      if (
        userEnd < userStart ||
        !sameBytes(wire.snapshot.subarray(userEnd, closingMarkerLine.start), framingEol)
      ) {
        return invalidNote("note slot lacks its deterministic framing EOL");
      }

      noteMarkdown = noteUtf8Decoder.decode(wire.snapshot.subarray(userStart, userEnd));
      noteSlot = {
        start: openingMarkerLine.start,
        end: firstAfterCloseLine.end,
        heading: {
          start: headingLine.start,
          end: headingLine.end,
        },
        userMarkdown: { start: userStart, end: userEnd },
        framing: { start: userEnd, end: closingMarkerLine.start },
        eol,
      };
    }

    const excerpt = quoteTokens ? provenExcerpt(
      [...lines.slice(quoteStart, quoteEnd - 1), quoteTail],
      quoteTokens,
      documentEnvironment,
    ) : plainQuote || undefined;
    const quoteFirstLine = lines[quoteStart];
    const semanticUnit: SemanticNoteUnitV3 = {
      ...unit,
      ...(excerpt === undefined ? {} : { excerpt }),
      noteMarkdown,
      spans: {
        body: {
          start: lines[startIndex].end,
          end: lines[closingIndex].start,
        },
        footer: { start: footerLine.start, end: footerLine.end },
        divider: {
          start: lines[blankBeforeDividerIndex].start,
          end: lines[dividerIndex].end,
        },
        quote: {
          start: quoteFirstLine.start,
          end: quoteTail.end,
        },
        backlink: { start: backlinkLine.start, end: backlinkLine.end },
        noteSlot,
      },
    };
    semanticUnits.push(semanticUnit);
  }

  return {
    ok: true,
    value: { bookId: wire.parsed.bookId, units: semanticUnits },
  };
}

function sameSemanticMarkers(
  previous: SemanticNoteUnitV3, start: number, lines: readonly NotePhysicalLine[], indices: readonly number[],
): boolean {
  // The full wire parse still determines which note markers are outside
  // fences. Unchanged bytes can acquire different marker semantics.
  const slot = previous.spans.noteSlot;
  if (!slot) return indices.length === 0;
  const delta = start - previous.start;
  return indices.length === 2
    && lines[indices[0]].start === slot.start + delta
    && lines[indices[1]].start === slot.framing.end + delta;
}

function moveSemanticUnit(unit: SemanticNoteUnitV3, start: number): SemanticNoteUnitV3 {
  const delta = start - unit.start;
  if (!delta) return unit;
  const move = (span: NoteByteSpanV3): NoteByteSpanV3 => ({ start: span.start + delta, end: span.end + delta });
  const { body, footer, divider, quote, backlink, noteSlot } = unit.spans;
  return {
    ...unit,
    ...move(unit),
    spans: {
      body: move(body),
      footer: move(footer),
      divider: move(divider),
      quote: move(quote),
      backlink: move(backlink),
      noteSlot: noteSlot && {
        ...move(noteSlot),
        heading: move(noteSlot.heading),
        userMarkdown: move(noteSlot.userMarkdown),
        framing: move(noteSlot.framing),
        eol: noteSlot.eol,
      },
    },
  };
}

type ClosureNoteLiteralMatchV3 = {
  literal: string;
  index: number;
};

type ClosureNoteByteSpliceV3 = {
  start: number;
  end: number;
  replacement: Uint8Array;
};

function closureNoteLiteralMatchesV3(text: string): ClosureNoteLiteralMatchV3[] {
  return Array.from(text.matchAll(/obsidian:\/\/ob-ebook-open\?[^\s<>()]+/g),
    match => ({ literal: match[0], index: match.index }));
}

function closureNoteIsInlineDestinationV3(spanText: string, literal: string): boolean {
  const trimmed = spanText.trim();
  return trimmed.startsWith("[") && (trimmed.endsWith(`](${literal})`) || trimmed.endsWith(`](<${literal}>)`));
}

function closureNoteUtf16PrefixBytesV3(text: string, offset: number): number {
  return encoder.encode(text.slice(0, offset)).length;
}

function applyClosureNoteSplices(bytes: Uint8Array, splices: readonly ClosureNoteByteSpliceV3[]): Uint8Array {
  if (splices.length === 0) return bytes;
  // Callers discover the header and backlink spans in physical document order.
  const length = bytes.byteLength + splices.reduce((delta, splice) =>
    delta + splice.replacement.byteLength - (splice.end - splice.start), 0);
  const result = new Uint8Array(length);
  let sourceOffset = 0, targetOffset = 0;
  for (const splice of splices) {
    const prefix = bytes.subarray(sourceOffset, splice.start);
    result.set(prefix, targetOffset);
    targetOffset += prefix.byteLength;
    result.set(splice.replacement, targetOffset);
    targetOffset += splice.replacement.byteLength;
    sourceOffset = splice.end;
  }
  result.set(bytes.subarray(sourceOffset), targetOffset);
  return result;
}

function closureNoteManagedContentPreservedV3(
  before: ParsedSemanticBookNoteV3,
  after: ParsedSemanticBookNoteV3,
): boolean {
  if (before.units.length !== after.units.length) return false;
  for (let index = 0; index < before.units.length; index += 1) {
    const oldUnit = before.units[index];
    const newUnit = after.units[index];
    if (oldUnit.annotationId !== newUnit.annotationId
      || oldUnit.noteMarkdown !== newUnit.noteMarkdown
      || oldUnit.excerpt !== newUnit.excerpt) {
      return false;
    }
  }
  return true;
}

function inspectManagedBacklink(
  bytes: Uint8Array,
  unit: SemanticNoteUnitV3,
  expected: { workspaceId: string; bookId: string },
) {
  const span = unit.spans.backlink;
  const text = noteUtf8Decoder.decode(bytes.subarray(span.start, span.end));
  const matches = closureNoteLiteralMatchesV3(text);
  if (matches.length !== 1) return invalidNote("backlink destination has no unique literal byte span");
  const { literal, index } = matches[0];
  if (!closureNoteIsInlineDestinationV3(text, literal)) return invalidNote("backlink is not a proven inline destination");
  const parsed = inspectBookNoteBacklinkV3(literal);
  if (!parsed.ok || parsed.value.workspaceId !== expected.workspaceId
    || parsed.value.bookId !== expected.bookId || parsed.value.annotationId !== unit.annotationId) {
    return invalidNote("recovery backlink identity changed");
  }
  const before = text.slice(0, index);
  return { ok: true as const, value: { ...parsed.value, literal, start: span.start + encoder.encode(before).length } };
}

/** Historical IDs are not authority; rewrite only the proven workspace bytes. */
export async function rebindBookNoteWorkspaceV3(
  bytes: Uint8Array,
  bookId: string,
  targetWorkspaceId: string,
): Promise<NoteOutcome<{
  bytes: Uint8Array;
  historicalWorkspaceIds: string[];
  changedAnnotationIds: string[];
}>> {
  const capturedBytes = new Uint8Array(bytes);
  if (!isStableId(targetWorkspaceId)) {
    return invalidNote("invalid recovery target identity");
  }

  const documentEnvironment: Record<string, unknown> = {};
  const wire = await parseBookNoteV3Document(capturedBytes, bookId, documentEnvironment);
  if (!wire.ok) return wire;
  const document = wire.value;

  if (document.parsed.units.length === 0) {
    const semanticAtTarget = parseSemanticDocument(document, bookId, targetWorkspaceId, documentEnvironment);
    if (!semanticAtTarget.ok) return semanticAtTarget;
    return {
      ok: true,
      value: {
        bytes: capturedBytes,
        historicalWorkspaceIds: [],
        changedAnnotationIds: [],
      },
    };
  }

  const candidateWorkspaceIds = new Set<string>();
  for (const wireUnit of document.parsed.units) {
    const unitText = noteUtf8Decoder.decode(capturedBytes.subarray(wireUnit.start, wireUnit.end));
    for (const { literal } of closureNoteLiteralMatchesV3(unitText)) {
      const inspected = inspectBookNoteBacklinkV3(literal);
      if (!inspected.ok
        || inspected.value.bookId !== bookId
        || inspected.value.annotationId !== wireUnit.annotationId) {
        continue;
      }
      candidateWorkspaceIds.add(inspected.value.workspaceId);
    }
  }

  let source: { workspaceId: string; semantic: ParsedSemanticBookNoteV3 } | undefined;
  for (const candidateWorkspaceId of candidateWorkspaceIds) {
    const candidateSemantic = parseSemanticDocument(document, bookId, candidateWorkspaceId, structuredClone(documentEnvironment));
    if (!candidateSemantic.ok) continue;
    if (source) return invalidNote("ambiguous recovery backlink scope");
    source = { workspaceId: candidateWorkspaceId, semantic: candidateSemantic.value };
  }
  if (!source) return invalidNote("unproved recovery backlink scope");
  const { workspaceId: sourceWorkspaceId, semantic: sourceSemantic } = source;

  const destination = encoder.encode(targetWorkspaceId);
  const splices: ClosureNoteByteSpliceV3[] = [];
  const changedAnnotationIds: string[] = [];
  for (const unit of sourceSemantic.units) {
    const inspected = inspectManagedBacklink(capturedBytes, unit, { workspaceId: sourceWorkspaceId, bookId });
    if (!inspected.ok) return inspected;
    const link = inspected.value;
    if (link.workspaceId !== targetWorkspaceId) {
      const workspaceByteStart = link.start + closureNoteUtf16PrefixBytesV3(link.literal, link.workspaceStart);
      const workspaceByteEnd = link.start + closureNoteUtf16PrefixBytesV3(link.literal, link.workspaceEnd);
      splices.push({
        start: workspaceByteStart,
        end: workspaceByteEnd,
        replacement: destination,
      });
      changedAnnotationIds.push(unit.annotationId);
    }
  }

  const reboundBytes = applyClosureNoteSplices(capturedBytes, splices);

  const reboundSemantic = await parseSemanticBookNoteV3(reboundBytes, bookId, targetWorkspaceId);
  if (!reboundSemantic.ok || !closureNoteManagedContentPreservedV3(sourceSemantic, reboundSemantic.value)) {
    return invalidNote("rebound note failed semantic preservation proof");
  }

  return {
    ok: true,
    value: {
      bytes: reboundBytes,
      historicalWorkspaceIds: [sourceWorkspaceId],
      changedAnnotationIds,
    },
  };
}

/** Rewrite the managed Book field and proven literal return destinations only. */
export async function rebindImportedBookNoteV3(
  bytes: Uint8Array,
  from: { bookId: string; workspaceId: string },
  to: { bookId: string; workspaceId: string },
): Promise<NoteOutcome<Uint8Array>> {
  const capturedBytes = new Uint8Array(bytes);
  if (!isStableId(from.workspaceId)) return invalidNote("invalid active workspace identity");
  const environment: Record<string, unknown> = {};
  const document = await parseBookNoteV3Document(capturedBytes, from.bookId, environment);
  if (!document.ok) return document;
  const sourceSemantic = parseSemanticDocument(document.value, from.bookId, from.workspaceId, environment);
  if (!sourceSemantic.ok) return sourceSemantic;

  if (from.bookId === to.bookId && from.workspaceId === to.workspaceId) {
    return { ok: true, value: capturedBytes };
  }

  const splices: ClosureNoteByteSpliceV3[] = [];
  if (from.bookId !== to.bookId) {
    const prefix = "bookId: ";
    const line = document.value.lines.slice(0, document.value.bodyStart).find((line) => line.text === `${prefix}${from.bookId}`);
    if (!line) return invalidNote("missing literal imported Book identity");
    const start = line.start + prefix.length;
    splices.push({ start, end: start + from.bookId.length, replacement: encoder.encode(to.bookId) });
  }

  for (const unit of sourceSemantic.value.units) {
    const inspected = inspectManagedBacklink(capturedBytes, unit, from);
    if (!inspected.ok) return inspected;
    const canonical = createBookNoteBacklinkV3({ ...to, annotationId: unit.annotationId });
    if (!canonical.ok) return canonical;
    const { start, literal } = inspected.value;
    splices.push({
      start,
      end: start + encoder.encode(literal).length,
      replacement: encoder.encode(canonical.value),
    });
  }

  const reboundBytes = applyClosureNoteSplices(capturedBytes, splices);

  const reboundSemantic = await parseSemanticBookNoteV3(reboundBytes, to.bookId, to.workspaceId);
  if (!reboundSemantic.ok
    || !closureNoteManagedContentPreservedV3(sourceSemantic.value, reboundSemantic.value)) {
    return invalidNote("Imported Note rebind did not preserve its managed content");
  }

  return { ok: true, value: reboundBytes };
}

/** Runtime receipts omit all physical byte spans. */
export function semanticBookNoteAggregateV3(parsed: ParsedSemanticBookNoteV3): MarkdownAggregate {
  const units = parsed.units.map((unit) => ({
    annotationId: unit.annotationId,
    entryHash: unit.entryHash,
    ...(unit.excerpt !== undefined ? { excerpt: unit.excerpt } : {}),
    noteMarkdown: unit.noteMarkdown,
  }));
  return {
    bookId: parsed.bookId,
    units,
  };
}

/** Source-position evidence is provided by the source-verifying adapter only. */
export interface BookNoteSourceOrderV3 {
  positions: readonly { annotationId: string; entryHash?: string; spineIndex: number; start: number; end: number }[];
  unavailableReason?: BookNotePlacementV3["reason"];
}

type SemanticBookNoteSourcePositionV3 = BookNoteSourceOrderV3['positions'][number];
type SemanticBookNoteInsertionV3 = {
  offset: number;
  placement: BookNotePlacementV3;
};

const semanticMarkdownPlaintextEscapesV3 = new Set([
  '\\',
  '`',
  '*',
  '_',
  '{',
  '}',
  '[',
  ']',
  '(',
  ')',
  '#',
  '+',
  '-',
  '.',
  '!',
  '<',
  '>',
  '&',
  '|',
]);

function escapeSemanticMarkdownPlaintextV3(value: string): string {
  let escaped = '';
  for (const character of value) {
    escaped += semanticMarkdownPlaintextEscapesV3.has(character)
      ? `\\${character}`
      : character;
  }
  return escaped;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/** Initial editable Markdown; the title is not ownership evidence. */
export function createEmptyBookNoteV3(
  bookId: string,
  title: string,
  eol: NoteEolV3 = '\n',
): Uint8Array {
  const normalizedTitle = title.replace(/[\r\n\p{Zl}\p{Zp}]+/gu, ' ').trim() || 'Untitled';
  const escapedTitle = escapeSemanticMarkdownPlaintextV3(normalizedTitle);
  return encoder.encode(
    `---${eol}` +
      `kind: ob-ebook-markdown-book-note${eol}` +
      `schemaVersion: 1${eol}` +
      `bookId: ${bookId}${eol}` +
      `---${eol}${eol}` +
      `# ${escapedTitle}${eol}${eol}`,
  );
}

function quoteSemanticMarkdownExcerptV3(excerpt: string): string {
  const rows = excerpt.split(/(\r\n|\r|\n)/);
  let quoted = '';

  for (let index = 0; index < rows.length; index += 2) {
    const row = rows[index] ?? '';
    const escapedRow = escapeSemanticMarkdownPlaintextV3(row).replace(/^[\t ]+/, (leading) =>
      Array.from(leading, (character) => (character === ' ' ? '&#32;' : '&#9;')).join(''),
    );
    quoted += `> ${escapedRow}${rows[index + 1] ?? ""}`;
  }

  return quoted;
}

function serializeSemanticBookNoteSlotV3(
  annotationId: string,
  userMarkdown: string,
  heading: NoteHeadingV3,
  eol: NoteEolV3,
): string {
  return `<!-- ob-ebook:note:start annotationId="${annotationId}" -->${eol}` +
    `### ${heading}${eol}${eol}` +
    `${userMarkdown}${eol}` +
    `<!-- ob-ebook:note:end annotationId="${annotationId}" -->${eol}${eol}`;
}

function serializeSemanticBookNoteUnitV3(
  bookId: string,
  workspaceId: string,
  annotationId: string,
  payload: CreateMarkdownUnitPayload,
  legacyFooterLabel?: string,
): NoteOutcome<Uint8Array> {
  const backlink = createBookNoteBacklinkV3({ workspaceId, bookId, annotationId });
  if (!backlink.ok) return backlink;

  const eol = payload.eol ?? '\n';
  const link = `[${legacyFooterLabel ?? NOTE_BACKLINK_LABEL}](${backlink.value})`;
  const noteMarkdown = payload.noteMarkdown;
  const chapterTitle = payload.chapterTitle ?? '未识别章节';
  const annotationCreatedAt = payload.annotationCreatedAt;
  let unit =
    `<!-- ob-ebook:annotation:start annotationId="${annotationId}" -->${eol}` +
    quoteSemanticMarkdownExcerptV3(payload.excerpt) + (legacyFooterLabel ? '' : ' ' + link) + eol + eol;

  if (noteMarkdown?.trim()) {
    unit += serializeSemanticBookNoteSlotV3(annotationId, noteMarkdown, payload.noteHeading ?? 'Note', eol);
  }

  unit +=
    `*${escapeSemanticMarkdownPlaintextV3(chapterTitle)} · ` +
    `${annotationCreatedAt.slice(0, 10)} ${annotationCreatedAt.slice(11, 16)} UTC*${eol}${eol}` +
    (legacyFooterLabel ? link + eol + eol : '') +
    `---${eol}` +
    `<!-- ob-ebook:annotation:end annotationId="${annotationId}" -->${eol}`;

  return { ok: true, value: encoder.encode(unit) };
}

/** Pending creations may have used either historical footer label. */
export function legacyBookNoteCreationHashesV3(workspaceId: string, command: CreateMarkdownUnitCommand) {
  return Promise.all(BACKLINK_LABELS.map(async label => {
    const unit = serializeSemanticBookNoteUnitV3(command.bookId, workspaceId, command.annotationId, command.payload, label);
    if (!unit.ok) throw new Error(unit.reason);
    return "sha256:" + await sha256Hex(unit.value);
  }));
}

function compareSemanticBookNoteSourcePositionV3(
  left: SemanticBookNoteSourcePositionV3,
  right: SemanticBookNoteSourcePositionV3,
): number {
  const spineDifference = left.spineIndex - right.spineIndex;
  if (spineDifference !== 0) return spineDifference;
  const startDifference = left.start - right.start;
  if (startDifference !== 0) return startDifference;
  return left.end - right.end;
}

function hasSemanticBookNoteFreeContentV3(
  bytes: Uint8Array,
  start: number,
  end: number,
): boolean {
  return !/^[\r\n\t ]*$/.test(noteUtf8Decoder.decode(bytes.subarray(start, end)));
}

function safeAppendSemanticBookNoteV3(
  bytes: Uint8Array,
  reason: BookNotePlacementV3['reason'],
): SemanticBookNoteInsertionV3 {
  return {
    offset: bytes.byteLength,
    placement: { kind: 'safe-append', reason },
  };
}

function resolveSemanticBookNoteInsertionV3(
  bytes: Uint8Array,
  parsed: ParsedSemanticBookNoteV3,
  targetAnnotationId: string,
  order?: BookNoteSourceOrderV3,
): SemanticBookNoteInsertionV3 {
  if (!order || order.unavailableReason) return safeAppendSemanticBookNoteV3(bytes, order?.unavailableReason ?? 'source-unavailable');
  const positionsById = new Map(order.positions.map((position) => [position.annotationId, position] as const));
  if (positionsById.size !== order.positions.length || order.positions.some((position) =>
    ![position.spineIndex, position.start, position.end].every((value) => Number.isSafeInteger(value) && value >= 0)
    || position.end <= position.start)) return safeAppendSemanticBookNoteV3(bytes, 'unproved-position');

  const targetPosition = positionsById.get(targetAnnotationId);
  if (targetPosition === undefined) {
    return safeAppendSemanticBookNoteV3(bytes, 'unproved-position');
  }

  for (const unit of parsed.units) {
    const position = positionsById.get(unit.annotationId);
    if (position === undefined || position.entryHash !== unit.entryHash) {
      return safeAppendSemanticBookNoteV3(bytes, 'unproved-position');
    }
  }

  for (let index = 0; index < parsed.units.length; index += 1) {
    const unit = parsed.units[index];
    const nextUnit = parsed.units[index + 1];

    if (nextUnit !== undefined) {
      const currentPosition = positionsById.get(unit.annotationId)!;
      const nextPosition = positionsById.get(nextUnit.annotationId)!;
      if (compareSemanticBookNoteSourcePositionV3(currentPosition, nextPosition) > 0) {
        return safeAppendSemanticBookNoteV3(bytes, 'custom-order');
      }
    }

    const gapEnd = nextUnit?.start ?? bytes.byteLength;
    if (hasSemanticBookNoteFreeContentV3(bytes, unit.end, gapEnd)) {
      return safeAppendSemanticBookNoteV3(bytes, 'free-content');
    }
  }

  for (const unit of parsed.units) {
    const position = positionsById.get(unit.annotationId)!;
    if (compareSemanticBookNoteSourcePositionV3(targetPosition, position) < 0) {
      return { offset: unit.start, placement: { kind: 'source-order' } };
    }
  }

  return { offset: bytes.byteLength, placement: { kind: 'source-order' } };
}

function expectedSemanticBookNoteMarkdownV3(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function semanticBookNoteSpanBytesEqualV3(
  beforeBytes: Uint8Array,
  beforeSpan: NoteByteSpanV3,
  afterBytes: Uint8Array,
  afterSpan: NoteByteSpanV3,
): boolean {
  return sameBytes(
    beforeBytes.subarray(beforeSpan.start, beforeSpan.end),
    afterBytes.subarray(afterSpan.start, afterSpan.end),
  );
}

function semanticBookNoteNonTargetsRemainEquivalentV3(
  before: ParsedSemanticBookNoteV3,
  after: ParsedSemanticBookNoteV3,
  targetAnnotationId: string,
  spliceEnd: number,
  spliceDelta: number,
): boolean {
  const beforeUnits = before.units.filter((unit) => unit.annotationId !== targetAnnotationId);
  const afterUnits = after.units.filter((unit) => unit.annotationId !== targetAnnotationId);
  if (beforeUnits.length !== afterUnits.length) return false;

  for (let index = 0; index < beforeUnits.length; index += 1) {
    const beforeUnit = beforeUnits[index];
    const afterUnit = afterUnits[index];
    const shift = beforeUnit.start >= spliceEnd ? spliceDelta : 0;
    if (
      beforeUnit.annotationId !== afterUnit.annotationId ||
      beforeUnit.entryHash !== afterUnit.entryHash ||
      beforeUnit.excerpt !== afterUnit.excerpt ||
      beforeUnit.noteMarkdown !== afterUnit.noteMarkdown ||
      afterUnit.start !== beforeUnit.start + shift ||
      afterUnit.end !== beforeUnit.end + shift
    ) {
      return false;
    }
  }

  return true;
}

/** Only absent bytes can initialize a document; an empty existing file is still parsed. */
export async function patchSemanticBookNoteV3(
  bytes: Uint8Array | null,
  bookId: string,
  workspaceId: string,
  command: MarkdownPatchCommand,
  order?: BookNoteSourceOrderV3,
): Promise<NoteOutcome<SemanticBookNotePatchV3>> {
  const snapshot = bytes === null ? null : new Uint8Array(bytes);
  const parseNote = snapshot && snapshot.byteLength >= 16 * 1024 ? createSemanticPatchParser() : parseSemanticBookNoteV3;
  const result = await patchSemanticSnapshot(
    snapshot, bookId, workspaceId, command, parseNote, order && structuredClone(order),
  );
  if (!result.ok) return result;
  const { parsed, bytes: patchedBytes, receipt } = result.value;
  return { ok: true, value: { bytes: patchedBytes, aggregate: semanticBookNoteAggregateV3(parsed), receipt } };
}

async function patchSemanticSnapshot(
  sourceSnapshot: Uint8Array | null,
  bookId: string,
  workspaceId: string,
  command: MarkdownPatchCommand,
  parseNote: typeof parseSemanticBookNoteV3,
  orderSnapshot?: BookNoteSourceOrderV3,
  beforeSnapshot?: ParsedSemanticBookNoteV3,
): Promise<NoteOutcome<Omit<SemanticBookNotePatchV3, "aggregate"> & { parsed: ParsedSemanticBookNoteV3 }>> {
  const validationError = validateSemanticMarkdownPatchCommand(command);
  if (validationError) {
    return invalidNote(validationError.message ?? 'invalid semantic patch command');
  }
  if (command.bookId !== bookId || !isStableId(workspaceId)) {
    return invalidNote('patch scope mismatch');
  }

  const annotationId = command.annotationId!;
  const payload: JsonObject = { ...command.payload };
  const precondition = { ...command.precondition };
  const operation = payload.operation as MarkdownPatchReceipt['operation'];
  let sourceForPatch: Uint8Array;
  let before: ParsedSemanticBookNoteV3;
  if (sourceSnapshot === null) {
    if (operation !== 'create-unit') return conflict('note document is missing');
    if (payload.requireExistingFile === true) return conflict('create-unit requires an existing note document');
    before = { bookId, units: [] };
  } else if (beforeSnapshot) {
    before = beforeSnapshot;
  } else {
    const beforeResult = await parseNote(sourceSnapshot, bookId, workspaceId);
    if (!beforeResult.ok) return beforeResult;
    before = beforeResult.value;
  }
  const beforeTarget = before.units.find((unit) => unit.annotationId === annotationId);
  let spliceStart: number;
  let spliceEnd: number;
  let replacement: Uint8Array;
  let previousEntryHash: string | null = null;
  let createdStart: number | undefined;
  let createdEnd: number | undefined;
  let createdPlacement: BookNotePlacementV3 | undefined;

  if (operation === 'create-unit') {
    if (beforeTarget !== undefined) return conflict('target unit already exists');

    const serializedUnit = serializeSemanticBookNoteUnitV3(
      bookId,
      workspaceId,
      annotationId,
      payload as CreateMarkdownUnitPayload,
    );
    if (!serializedUnit.ok) return serializedUnit;
    const eol = (payload.eol as NoteEolV3 | undefined) ?? '\n';
    sourceForPatch = sourceSnapshot ?? createEmptyBookNoteV3(bookId, (payload.bookTitle as string | undefined) ?? 'Untitled', eol);

    const insertion = resolveSemanticBookNoteInsertionV3(
      sourceForPatch,
      before,
      annotationId,
      orderSnapshot,
    );
    const offset = insertion.offset;
    const byteBeforeOffset = offset === 0 ? undefined : sourceForPatch[offset - 1];
    const needsLeadingEol =
      offset === 0 || (byteBeforeOffset !== 0x0a && byteBeforeOffset !== 0x0d);
    if (
      needsLeadingEol &&
      before.units.some((unit) => unit.end === offset)
    ) {
      return conflict('cannot insert after a managed marker without EOL');
    }

    const leadingEol = needsLeadingEol
      ? encoder.encode(eol)
      : new Uint8Array(0);
    replacement = new Uint8Array(leadingEol.byteLength + serializedUnit.value.byteLength);
    replacement.set(leadingEol, 0);
    replacement.set(serializedUnit.value, leadingEol.byteLength);
    spliceStart = offset;
    spliceEnd = offset;
    createdStart = offset + leadingEol.byteLength;
    createdEnd = createdStart + serializedUnit.value.byteLength;
    createdPlacement = insertion.placement;
  } else {
    if (
      !sourceSnapshot || beforeTarget === undefined ||
      precondition.kind !== 'update' || precondition.expectedEntryHash !== beforeTarget.entryHash
    ) {
      return conflict('target unit is missing or changed');
    }
    sourceForPatch = sourceSnapshot;
    previousEntryHash = beforeTarget.entryHash;

    if (operation === 'remove-unit') {
      spliceStart = beforeTarget.start;
      spliceEnd = beforeTarget.end;
      replacement = new Uint8Array(0);
    } else if (operation === 'remove-note') {
      const noteSlot = beforeTarget.spans.noteSlot;
      if (noteSlot === null) return conflict('target has no note slot');
      spliceStart = noteSlot.start;
      spliceEnd = noteSlot.end;
      replacement = new Uint8Array(0);
    } else {
      const userMarkdown = payload.noteMarkdown as string;
      const noteSlot = beforeTarget.spans.noteSlot;
      if (noteSlot !== null) {
        spliceStart = noteSlot.userMarkdown.start;
        spliceEnd = noteSlot.userMarkdown.end;
        replacement = encoder.encode(userMarkdown);
      } else {
        const physicalResult = notePhysicalLines(sourceForPatch.subarray(beforeTarget.start, beforeTarget.end));
        if (!physicalResult.ok) return physicalResult;
        const eol = physicalResult.value[0].eol as NoteEolV3;
        spliceStart = beforeTarget.spans.footer.start;
        spliceEnd = spliceStart;
        replacement = encoder.encode(serializeSemanticBookNoteSlotV3(
          annotationId,
          userMarkdown,
          (payload.noteHeading as NoteHeadingV3 | undefined) ?? 'Note',
          eol,
        ));
      }
    }
  }

  const nextBytes = spliceNoteBytes(sourceForPatch, spliceStart, spliceEnd, replacement);
  const spliceDelta = replacement.byteLength - (spliceEnd - spliceStart);
  const afterResult = await parseNote(nextBytes, bookId, workspaceId);
  if (!afterResult.ok) {
    return invalidNote(`patch produces an invalid semantic note: ${afterResult.reason}`);
  }
  const after = afterResult.value;

  if (
    !semanticBookNoteNonTargetsRemainEquivalentV3(
      before,
      after,
      annotationId,
      spliceEnd,
      spliceDelta,
    )
  ) {
    return invalidNote('patch changes non-target semantics, hashes, or boundaries');
  }

  const afterTarget = after.units.find((unit) => unit.annotationId === annotationId);
  if (operation === 'remove-unit') {
    if (afterTarget !== undefined || after.units.length !== before.units.length - 1) {
      return invalidNote('unit removal failed verification');
    }
  } else {
    const expectedUnitCount = before.units.length + (operation === 'create-unit' ? 1 : 0);
    if (afterTarget === undefined || after.units.length !== expectedUnitCount) {
      return invalidNote('target unit failed verification');
    }
  }

  if (operation === 'create-unit') {
    if (
      afterTarget!.excerpt !== payload.excerpt ||
      afterTarget!.noteMarkdown !== expectedSemanticBookNoteMarkdownV3(payload.noteMarkdown) ||
      afterTarget!.start !== createdStart ||
      afterTarget!.end !== createdEnd
    ) {
      return invalidNote('created unit cannot prove exact excerpt, body, or append boundary');
    }
  } else if (operation !== 'remove-unit') {
    const expectedMarkdown = operation === 'remove-note' ? null : payload.noteMarkdown;
    const beforeUnit = beforeTarget!;
    const afterUnit = afterTarget!;
    if (
      afterUnit.excerpt !== beforeUnit.excerpt ||
      afterUnit.noteMarkdown !== expectedMarkdown ||
      afterUnit.start !== beforeUnit.start ||
      afterUnit.end !== beforeUnit.end + spliceDelta ||
      !semanticBookNoteSpanBytesEqualV3(
        sourceForPatch,
        beforeUnit.spans.quote,
        nextBytes,
        afterUnit.spans.quote,
      ) ||
      !semanticBookNoteSpanBytesEqualV3(
        sourceForPatch,
        beforeUnit.spans.backlink,
        nextBytes,
        afterUnit.spans.backlink,
      ) ||
      !semanticBookNoteSpanBytesEqualV3(
        sourceForPatch,
        beforeUnit.spans.footer,
        nextBytes,
        afterUnit.spans.footer,
      )
    ) {
      return invalidNote('patch changes quote, footer, backlink, body, or target boundaries');
    }
  }

  let receipt: MarkdownPatchReceipt;
  if (operation === 'create-unit') {
    receipt = {
      bookId,
      annotationId,
      operation,
      previousEntryHash: null,
      entryHash: afterTarget!.entryHash,
      removed: false,
      placement: createdPlacement!,
    };
  } else if (operation === 'remove-unit') {
    receipt = {
      bookId,
      annotationId,
      operation,
      previousEntryHash,
      entryHash: null,
      removed: true,
    };
  } else {
    receipt = {
      bookId,
      annotationId,
      operation,
      previousEntryHash,
      entryHash: afterTarget!.entryHash,
      removed: false,
    };
  }

  return {
    ok: true,
    value: {
      bytes: nextBytes,
      parsed: after,
      receipt,
    },
  };
}

/** The complete cohort is built in memory before the adapter may activate its bytes. */
export async function patchSemanticBookNoteCreateBatchV3(
  bytes: Uint8Array | null,
  bookId: string,
  workspaceId: string,
  commands: readonly MarkdownPatchCommand[],
  order?: BookNoteSourceOrderV3,
): Promise<
  NoteOutcome<{
    bytes: Uint8Array;
    aggregate: MarkdownAggregate;
    receipts: readonly MarkdownPatchReceipt[];
  }>
> {
  const cohort = captureSemanticMarkdownCreateCohort(commands);
  if (!cohort || cohort[0].bookId !== bookId) return invalidNote('invalid creation cohort');
  const workingOrder = order && structuredClone(order);
  let currentBytes = bytes === null ? null : new Uint8Array(bytes);
  const parseNote = createSemanticPatchParser();
  let provenSnapshot: ParsedSemanticBookNoteV3 | undefined;
  const receipts: MarkdownPatchReceipt[] = [];

  for (const command of cohort) {
    // The next command reads the exact in-memory candidate the preceding
    // command already verified. Both bytes and the parse stay local.
    const patch = await patchSemanticSnapshot(
      currentBytes, bookId, workspaceId, command, parseNote, workingOrder, provenSnapshot,
    );
    if (!patch.ok) return patch;

    currentBytes = patch.value.bytes;
    provenSnapshot = patch.value.parsed;
    receipts.push(patch.value.receipt);

    if (workingOrder) {
      // Commit the hash from the re-parsed candidate, not from caller input.
      workingOrder.positions = workingOrder.positions.map((position) => position.annotationId === command.annotationId
        ? { ...position, entryHash: patch.value.receipt.entryHash ?? undefined } : position);
    }
  }

  return {
    ok: true,
    value: {
      bytes: currentBytes!,
      aggregate: semanticBookNoteAggregateV3(provenSnapshot!),
      receipts,
    },
  };
}
