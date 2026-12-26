export type ManagedSectionId = "notes-from-highlights" | "quotes";

export const NOTES_FROM_HIGHLIGHTS_MARKER = "<!-- obebook:section notes-from-highlights -->";
export const QUOTES_MARKER = "<!-- obebook:section quotes -->";

export const MANAGED_SECTION_MARKERS: Readonly<Record<ManagedSectionId, string>> = Object.freeze({
  "notes-from-highlights": NOTES_FROM_HIGHLIGHTS_MARKER,
  quotes: QUOTES_MARKER,
});

const MANAGED_SECTIONS: Readonly<Record<ManagedSectionId, {
  readonly defaultHeading: string;
  readonly legacyHeadings: readonly string[];
}>> = Object.freeze({
  "notes-from-highlights": Object.freeze({
    defaultHeading: "## Notes from highlights",
    legacyHeadings: Object.freeze([
      "## Notes from highlights",
      "## Заметки из выделений",
    ]),
  }),
  quotes: Object.freeze({
    defaultHeading: "## Quotes",
    legacyHeadings: Object.freeze([
      "## Quotes",
      "## Цитаты",
    ]),
  }),
});

export interface BuildAppendContext {
  /** The original Markdown, with its bytes and line endings untouched. */
  readonly fullText: string;
  /** The existing section from its H2 through the byte before the next H1/H2. */
  readonly sectionText: string;
}

export interface AppendToManagedSectionOptions {
  readonly section: ManagedSectionId;
  /** A complete H2 line. The canonical English heading is used when omitted. */
  readonly heading?: string;
  readonly buildAppend: (context: BuildAppendContext) => string | null;
}

export type ManagedSectionRefusalReason =
  | "unclosed-fence"
  | "malformed-marker"
  | "duplicate-marker"
  | "ambiguous-legacy-heading";

export type AppendToManagedSectionResult =
  | {
    readonly status: "changed";
    readonly markdown: string;
    /** Zero-based line containing the first line of the appended payload. */
    readonly line: number;
  }
  | {
    readonly status: "unchanged";
    readonly markdown: string;
    readonly line: null;
  }
  | {
    readonly status: "refused";
    readonly markdown: string;
    readonly line: null;
    readonly reason: ManagedSectionRefusalReason;
  };

interface SourceLine {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly eol: string;
}

interface Fence {
  readonly character: "`" | "~";
  readonly length: number;
}

interface MarkdownScan {
  readonly lines: readonly SourceLine[];
  readonly structural: readonly boolean[];
  readonly unclosedFence: boolean;
  readonly malformedMarker: boolean;
  readonly markerLines: Readonly<Record<ManagedSectionId, readonly number[]>>;
}

interface BlockInsertion {
  readonly markdown: string;
  readonly blockStart: number;
}

function splitLines(source: string): SourceLine[] {
  if (source.length === 0) return [{ text: "", start: 0, end: 0, eol: "" }];

  const lines: SourceLine[] = [];
  let start = 0;
  while (start < source.length) {
    let cursor = start;
    while (cursor < source.length && source[cursor] !== "\r" && source[cursor] !== "\n") {
      cursor += 1;
    }

    const textEnd = cursor;
    let eol = "";
    if (cursor < source.length) {
      if (source[cursor] === "\r" && source[cursor + 1] === "\n") {
        eol = "\r\n";
        cursor += 2;
      } else {
        eol = source[cursor];
        cursor += 1;
      }
    }

    lines.push({
      text: source.slice(start, textEnd),
      start,
      end: cursor,
      eol,
    });
    start = cursor;
  }
  return lines;
}

function openingFence(line: string): Fence | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;

  const run = match[1];
  const character = run[0] as "`" | "~";
  // CommonMark does not treat a backtick run with backticks in its info string as an opener.
  if (character === "`" && match[2].indexOf("`") !== -1) return null;
  return { character, length: run.length };
}

function closesFence(line: string, fence: Fence): boolean {
  const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
  return !!match
    && match[1][0] === fence.character
    && match[1].length >= fence.length;
}

function isMarkerLike(line: string): boolean {
  return /<!--[\s\S]*\bobebook:section\b/.test(line);
}

function isH1OrH2(line: string): boolean {
  return /^ {0,3}(?:#(?:[ \t]+|$)|##(?:[ \t]+|$))/.test(line);
}

function isH2(line: string): boolean {
  return /^ {0,3}##(?:[ \t]+|$)/.test(line);
}

function scanMarkdown(markdown: string): MarkdownScan {
  const lines = splitLines(markdown);
  const structural: boolean[] = [];
  const markerLines: Record<ManagedSectionId, number[]> = {
    "notes-from-highlights": [],
    quotes: [],
  };
  let fence: Fence | null = null;
  let malformedMarker = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].text;
    if (fence) {
      structural[index] = false;
      if (closesFence(line, fence)) fence = null;
      continue;
    }

    const opener = openingFence(line);
    if (opener) {
      structural[index] = false;
      fence = opener;
      continue;
    }

    structural[index] = true;
    if (line === NOTES_FROM_HIGHLIGHTS_MARKER) {
      markerLines["notes-from-highlights"].push(index);
    } else if (line === QUOTES_MARKER) {
      markerLines.quotes.push(index);
    } else if (isMarkerLike(line)) {
      malformedMarker = true;
    }
  }

  return {
    lines,
    structural,
    unclosedFence: fence !== null,
    malformedMarker,
    markerLines,
  };
}

function detectEol(markdown: string): string {
  const match = /\r\n|\r|\n/.exec(markdown);
  return match ? match[0] : "\n";
}

function hasTerminalEol(markdown: string): boolean {
  return /(?:\r\n|\r|\n)$/.test(markdown);
}

function withoutFinalEol(value: string): string {
  if (value.endsWith("\r\n")) return value.slice(0, -2);
  if (value.endsWith("\r") || value.endsWith("\n")) return value.slice(0, -1);
  return value;
}

function hasBlankLineAtEnd(value: string): boolean {
  const beforeFinalEol = withoutFinalEol(value).replace(/[ \t]+$/, "");
  return beforeFinalEol.length < value.length && hasLineEndingAtEnd(beforeFinalEol);
}

function hasLineEndingAtEnd(value: string): boolean {
  return value.endsWith("\r") || value.endsWith("\n");
}

function normalizePayload(payload: string, eol: string): string {
  return payload
    .replace(/^(?:\r\n|\r|\n)+/, "")
    .replace(/(?:\r\n|\r|\n)+$/, "")
    .replace(/\r\n|\r|\n/g, eol);
}

function insertBlock(
  prefix: string,
  suffix: string,
  block: string,
  eol: string,
  keepTerminalEol: boolean,
): BlockInsertion {
  let before = "";
  if (prefix.length > 0) {
    if (hasBlankLineAtEnd(prefix)) before = "";
    else if (hasLineEndingAtEnd(prefix)) before = eol;
    else before = eol + eol;
  }

  const after = suffix.length > 0
    ? eol + eol
    : keepTerminalEol ? eol : "";
  const blockStart = prefix.length + before.length;
  return {
    markdown: prefix + before + block + after + suffix,
    blockStart,
  };
}

function lineAtOffset(markdown: string, offset: number): number {
  let line = 0;
  for (let index = 0; index < offset;) {
    if (markdown[index] === "\r" && markdown[index + 1] === "\n") {
      line += 1;
      index += 2;
    } else if (markdown[index] === "\r" || markdown[index] === "\n") {
      line += 1;
      index += 1;
    } else {
      index += 1;
    }
  }
  return line;
}

function refused(
  markdown: string,
  reason: ManagedSectionRefusalReason,
): AppendToManagedSectionResult {
  return { status: "refused", markdown, line: null, reason };
}

function assertOptions(options: AppendToManagedSectionOptions): void {
  if (!options || (options.section !== "notes-from-highlights" && options.section !== "quotes")) {
    throw new RangeError("Unsupported managed section");
  }
  if (typeof options.buildAppend !== "function") {
    throw new TypeError("buildAppend must be a function");
  }
  if (options.heading !== undefined) {
    if (typeof options.heading !== "string"
      || /\r|\n/.test(options.heading)
      || !/^##(?:[ \t]+|$)/.test(options.heading)) {
      throw new RangeError("Managed section heading must be one exact H2 line");
    }
  }
}

function markerHeadingIsValid(scan: MarkdownScan, section: ManagedSectionId, markerLine: number): boolean {
  const headingLine = markerLine + 1;
  if (headingLine >= scan.lines.length
    || !scan.structural[headingLine]
    || !isH2(scan.lines[headingLine].text)) {
    return false;
  }

  const otherSection: ManagedSectionId = section === "quotes" ? "notes-from-highlights" : "quotes";
  return MANAGED_SECTIONS[otherSection].legacyHeadings.indexOf(scan.lines[headingLine].text) === -1;
}

function sectionBoundary(scan: MarkdownScan, headingLine: number, markdownLength: number): number {
  for (let index = headingLine + 1; index < scan.lines.length; index += 1) {
    if (scan.structural[index] && isH1OrH2(scan.lines[index].text)) {
      return scan.lines[index].start;
    }
  }
  return markdownLength;
}

export function appendToManagedSection(
  markdown: string,
  options: AppendToManagedSectionOptions,
): AppendToManagedSectionResult {
  if (typeof markdown !== "string") throw new TypeError("markdown must be a string");
  assertOptions(options);

  const scan = scanMarkdown(markdown);
  if (scan.unclosedFence) return refused(markdown, "unclosed-fence");
  if (scan.malformedMarker) return refused(markdown, "malformed-marker");

  for (const section of ["notes-from-highlights", "quotes"] as const) {
    if (scan.markerLines[section].length > 1) return refused(markdown, "duplicate-marker");
    if (scan.markerLines[section].length === 1
      && !markerHeadingIsValid(scan, section, scan.markerLines[section][0])) {
      return refused(markdown, "malformed-marker");
    }
  }

  const definition = MANAGED_SECTIONS[options.section];
  const legacyHeadingLines: number[] = [];
  for (let index = 0; index < scan.lines.length; index += 1) {
    if (scan.structural[index]
      && definition.legacyHeadings.indexOf(scan.lines[index].text) !== -1) {
      legacyHeadingLines.push(index);
    }
  }
  if (legacyHeadingLines.length > 1) {
    return refused(markdown, "ambiguous-legacy-heading");
  }

  const markerLine = scan.markerLines[options.section][0];
  let headingLine: number | null = null;
  let boundary = markdown.length;
  let sectionText = "";
  let legacyNeedsMarker = false;

  if (markerLine !== undefined) {
    headingLine = markerLine + 1;
    if (legacyHeadingLines.length === 1 && legacyHeadingLines[0] !== headingLine) {
      return refused(markdown, "ambiguous-legacy-heading");
    }
    boundary = sectionBoundary(scan, headingLine, markdown.length);
    sectionText = markdown.slice(scan.lines[headingLine].start, boundary);
  } else if (legacyHeadingLines.length === 1) {
    headingLine = legacyHeadingLines[0];
    boundary = sectionBoundary(scan, headingLine, markdown.length);
    sectionText = markdown.slice(scan.lines[headingLine].start, boundary);
    legacyNeedsMarker = true;
  }

  const built = options.buildAppend({ fullText: markdown, sectionText });
  if (built === null || built === "") {
    return { status: "unchanged", markdown, line: null };
  }
  if (typeof built !== "string") {
    throw new TypeError("buildAppend must return a string or null");
  }

  const eol = detectEol(markdown);
  const payload = normalizePayload(built, eol);
  if (payload === "") return { status: "unchanged", markdown, line: null };

  const marker = MANAGED_SECTION_MARKERS[options.section];
  const keepTerminalEol = hasTerminalEol(markdown);
  let insertion: BlockInsertion;
  let payloadOffsetInBlock = 0;

  if (headingLine === null) {
    const heading = options.heading || definition.defaultHeading;
    const blockPrefix = marker + eol + heading + eol + eol;
    insertion = insertBlock(markdown, "", blockPrefix + payload, eol, keepTerminalEol);
    payloadOffsetInBlock = blockPrefix.length;
  } else {
    let prefix = markdown.slice(0, boundary);
    if (legacyNeedsMarker) {
      const headingStart = scan.lines[headingLine].start;
      prefix = markdown.slice(0, headingStart)
        + marker + eol
        + markdown.slice(headingStart, boundary);
    }
    insertion = insertBlock(prefix, markdown.slice(boundary), payload, eol, keepTerminalEol);
  }

  const payloadOffset = insertion.blockStart + payloadOffsetInBlock;
  return {
    status: "changed",
    markdown: insertion.markdown,
    line: lineAtOffset(insertion.markdown, payloadOffset),
  };
}

export function hasExactLineOutsideFences(markdown: string, exactLine: string): boolean {
  if (typeof markdown !== "string" || typeof exactLine !== "string" || /\r|\n/.test(exactLine)) {
    return false;
  }

  const scan = scanMarkdown(markdown);
  return scan.lines.some((line, index) => scan.structural[index] && line.text === exactLine);
}

const SAFE_VERSION_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

export function whatsNewSentinel(version: string): string {
  if (typeof version !== "string"
    || !SAFE_VERSION_TOKEN.test(version)
    || version.indexOf("-->") !== -1) {
    throw new RangeError("What's New version must be a safe single-line token");
  }
  return `<!-- obebook:whats-new ${version} -->`;
}

export function hasWhatsNewSentinel(markdown: string, version: string): boolean {
  return hasExactLineOutsideFences(markdown, whatsNewSentinel(version));
}

export type UniqueSentinelSearchResult<T> =
  | { readonly status: "none"; readonly matches: readonly T[] }
  | { readonly status: "found"; readonly file: T; readonly matches: readonly T[] }
  | { readonly status: "ambiguous"; readonly matches: readonly T[] };

export async function findUniqueWhatsNewSentinel<T>(
  files: readonly T[],
  version: string,
  read: (file: T) => Promise<string>,
): Promise<UniqueSentinelSearchResult<T>>;
export async function findUniqueWhatsNewSentinel<T>(
  files: readonly T[],
  read: (file: T) => Promise<string>,
  version: string,
): Promise<UniqueSentinelSearchResult<T>>;
export async function findUniqueWhatsNewSentinel<T>(
  files: readonly T[],
  versionOrRead: string | ((file: T) => Promise<string>),
  readOrVersion: ((file: T) => Promise<string>) | string,
): Promise<UniqueSentinelSearchResult<T>> {
  const version = typeof versionOrRead === "string" ? versionOrRead : readOrVersion;
  const read = typeof versionOrRead === "function" ? versionOrRead : readOrVersion;
  if (typeof version !== "string" || typeof read !== "function") {
    throw new TypeError("A version and asynchronous read callback are required");
  }

  // Validate before reading files so an unsafe version cannot become a search token.
  whatsNewSentinel(version);
  const matches: T[] = [];
  for (const file of files) {
    const markdown = await read(file);
    if (typeof markdown !== "string") {
      throw new TypeError("The read callback must resolve to a string");
    }
    if (hasWhatsNewSentinel(markdown, version)) matches.push(file);
  }

  if (matches.length === 0) return { status: "none", matches };
  if (matches.length === 1) return { status: "found", file: matches[0], matches };
  return { status: "ambiguous", matches };
}
