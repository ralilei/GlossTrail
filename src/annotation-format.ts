export type BookId = string;
export type AnnotationId = string;
export type AnnotationColor = "yellow" | "green" | "blue" | "pink";
export type AnnotationState = "active" | "archived";

export interface EpubAnchorV1 {
  version: 1;
  format: "epub";
  spineHref: string;
  elementId?: string;
  start: number;
  end: number;
  exact: string;
  prefix: string;
  suffix: string;
  normalization: "text-v1";
  contentFingerprint: string;
  fallbackProgress?: number;
}

export interface AnnotationMetadataV1 {
  schemaVersion: 1;
  annotationId: AnnotationId;
  bookId: BookId;
  anchor: EpubAnchorV1;
  color: AnnotationColor;
  highlightEnabled: boolean;
  state: AnnotationState;
  createdAt: string;
  updatedAt: string;
}

export interface AnnotationInput {
  metadata: AnnotationMetadataV1;
  heading?: string;
  quote: string;
  noteMarkdown?: string;
  backlink?: string;
}

export interface AnnotationBlock {
  annotationId: AnnotationId;
  metadata: AnnotationMetadataV1;
  heading?: string;
  backlink?: string;
  quote: string;
  noteMarkdown: string;
  startOffset: number;
  endOffset: number;
  raw: string;
}

export type AnnotationIssueCode =
  | "duplicate-id"
  | "invalid-metadata"
  | "missing-end"
  | "mismatched-end";

export interface AnnotationIssue {
  code: AnnotationIssueCode;
  annotationId?: string;
  offset: number;
  message: string;
}

export interface ParsedAnnotations {
  annotations: AnnotationBlock[];
  issues: AnnotationIssue[];
}

export type SaveResult =
  | { status: "saved"; annotationId: AnnotationId; revision: string }
  | { status: "conflict"; annotationId: AnnotationId; base: string; current: string; draft: string }
  | { status: "failed"; annotationId: AnnotationId; retryable: boolean; message: string };

export type PatchResult =
  | { ok: true; action: "created" | "updated"; markdown: string }
  | { ok: false; code: AnnotationIssueCode | "invalid-input"; message: string };

const START_RE = /^<!--\s*obebook:annotation\s+([^\s]+)\s+begin\s*-->\s*$/;
const END_RE = /^<!--\s*obebook:annotation\s+([^\s]+)\s+end\s*-->\s*$/;
const METADATA_RE = /^<!--\s*obebook:metadata\s+([^\s]+)\s*-->\s*$/;
const NOTE_BEGIN = "<!-- obebook:note begin -->";
const NOTE_END = "<!-- obebook:note end -->";
const MARKER_LINE_RE = /^<!--\s*obebook:/;

interface SourceLine {
  text: string;
  start: number;
  end: number;
  eol: string;
}

function splitLines(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let offset = 0;
  while (offset < source.length) {
    let cursor = offset;
    while (cursor < source.length && source[cursor] !== "\n" && source[cursor] !== "\r") cursor += 1;
    const text = source.slice(offset, cursor);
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
    lines.push({ text, start: offset, end: cursor, eol });
    offset = cursor;
  }
  if (source.length === 0) lines.push({ text: "", start: 0, end: 0, eol: "" });
  return lines;
}

function detectEol(source: string): string {
  return source.includes("\r\n") ? "\r\n" : "\n";
}

function isFenceLine(text: string): boolean {
  return /^\s*(`{3,}|~{3,})/.test(text);
}

function escapeMarkerLikeLines(value: string, eol: string): string {
  let inFence = false;
  return value
    .split(/\r\n|\n|\r/)
    .map((line) => {
      if (isFenceLine(line)) {
        inFence = !inFence;
        return line;
      }
      if (!inFence && MARKER_LINE_RE.test(line.trim())) return `\\${line}`;
      return line;
    })
    .join(eol);
}

function unescapeMarkerLikeLines(value: string): string {
  return value
    .split(/\r\n|\n|\r/)
    .map((line) => line.startsWith("\\<!-- obebook:") ? line.slice(1) : line)
    .join("\n");
}

function isMetadata(value: unknown): value is AnnotationMetadataV1 {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<AnnotationMetadataV1>;
  const anchor = item.anchor as Partial<EpubAnchorV1> | undefined;
  return item.schemaVersion === 1
    && typeof item.annotationId === "string"
    && typeof item.bookId === "string"
    && (item.color === "yellow" || item.color === "green" || item.color === "blue" || item.color === "pink")
    && typeof item.highlightEnabled === "boolean"
    && (item.state === "active" || item.state === "archived")
    && typeof item.createdAt === "string"
    && typeof item.updatedAt === "string"
    && !!anchor
    && anchor.version === 1
    && anchor.format === "epub"
    && typeof anchor.spineHref === "string"
    && typeof anchor.start === "number"
    && typeof anchor.end === "number"
    && typeof anchor.exact === "string"
    && typeof anchor.prefix === "string"
    && typeof anchor.suffix === "string"
    && anchor.normalization === "text-v1"
    && typeof anchor.contentFingerprint === "string";
}

export function encodeMetadata(metadata: AnnotationMetadataV1): string {
  if (!isMetadata(metadata)) throw new Error("Invalid annotation metadata");
  const bytes = new TextEncoder().encode(JSON.stringify(metadata));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeMetadata(encoded: string): AnnotationMetadataV1 {
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - encoded.length % 4) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!isMetadata(parsed)) throw new Error("Invalid annotation metadata");
  return parsed;
}

export function renderAnnotation(input: AnnotationInput, eol = "\n"): string {
  if (!isMetadata(input.metadata) || input.metadata.annotationId === "") {
    throw new Error("Invalid annotation input");
  }
  const heading = input.heading?.trim() ? `### ${input.heading.trim()}${eol}${eol}` : "";
  const quote = escapeMarkerLikeLines(input.quote.trim(), eol)
    .split(/\r\n|\n|\r/)
    .map((line) => line ? `> ${line}` : ">")
    .join(eol);
  const note = escapeMarkerLikeLines(input.noteMarkdown?.trim() ?? "", eol);
  const backlink = input.backlink?.trim() ? `${eol}${eol}${input.backlink.trim()}` : "";
  const encoded = encodeMetadata(input.metadata);
  return [
    `<!-- obebook:annotation ${input.metadata.annotationId} begin -->`,
    `<!-- obebook:metadata ${encoded} -->`,
    heading + quote,
    backlink,
    NOTE_BEGIN,
    note,
    NOTE_END,
    `<!-- obebook:annotation ${input.metadata.annotationId} end -->`,
  ].filter((part) => part !== "").join(eol) + eol;
}

function parseBlock(raw: string, startOffset: number, endOffset: number, id: string, metadataEncoded: string | undefined): AnnotationBlock | AnnotationIssue {
  if (!metadataEncoded) {
    return { code: "invalid-metadata", annotationId: id, offset: startOffset, message: "Annotation metadata marker is missing" };
  }
  let metadata: AnnotationMetadataV1;
  try {
    metadata = decodeMetadata(metadataEncoded);
  } catch {
    return { code: "invalid-metadata", annotationId: id, offset: startOffset, message: "Annotation metadata is invalid" };
  }
  if (metadata.annotationId !== id) {
    return { code: "invalid-metadata", annotationId: id, offset: startOffset, message: "Metadata annotation ID does not match marker" };
  }

  const lines = raw.split(/\r\n|\n|\r/).slice(1, -1);
  const content = lines.filter((line) => !METADATA_RE.test(line.trim()));
  const noteStart = content.findIndex((line) => line.trim() === NOTE_BEGIN);
  const noteEnd = content.findIndex((line, index) => index > noteStart && line.trim() === NOTE_END);
  const quoteLines = noteStart >= 0 ? content.slice(0, noteStart) : content;
  const headingLine = quoteLines.find((line) => /^###\s+/.test(line.trim()));
  const backlinkLine = quoteLines.find((line) => /^\[[^\]]+\]\([^)]+\)$/.test(line.trim()));
  const quote = quoteLines
    .filter((line) => line.trim() && !line.trim().startsWith("[返回原文]") && !/^\[[^\]]+\]\([^)]+\)$/.test(line.trim()) && !/^###\s/.test(line.trim()))
    .map((line) => line.startsWith("> ") ? line.slice(2) : line === ">" ? "" : line)
    .join("\n")
    .trim();
  const note = noteStart >= 0 && noteEnd >= 0
    ? unescapeMarkerLikeLines(content.slice(noteStart + 1, noteEnd).join("\n")).trim()
    : "";

  return {
    annotationId: id,
    metadata,
    heading: headingLine ? headingLine.trim().replace(/^###\s+/, "") : undefined,
    backlink: backlinkLine?.trim(),
    quote: unescapeMarkerLikeLines(quote),
    noteMarkdown: note,
    startOffset,
    endOffset,
    raw,
  };
}

export function parseAnnotations(markdown: string): ParsedAnnotations {
  const lines = splitLines(markdown);
  const annotations: AnnotationBlock[] = [];
  const issues: AnnotationIssue[] = [];
  const seen = new Set<string>();
  let inFence = false;
  let active: { id: string; start: SourceLine; metadata?: string } | null = null;

  for (const line of lines) {
    const trimmed = line.text.trim();
    if (isFenceLine(line.text)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const start = trimmed.match(START_RE);
    if (!active && start) {
      active = { id: start[1], start: line };
      continue;
    }
    if (!active) continue;

    const metadata = trimmed.match(METADATA_RE);
    if (metadata) {
      active.metadata = metadata[1];
      continue;
    }
    const end = trimmed.match(END_RE);
    if (!end) continue;

    if (end[1] !== active.id) {
      issues.push({ code: "mismatched-end", annotationId: active.id, offset: line.start, message: "Annotation end marker does not match start marker" });
      active = null;
      continue;
    }

    const raw = markdown.slice(active.start.start, line.end);
    const parsed = parseBlock(raw, active.start.start, line.end, active.id, active.metadata);
    if ("code" in parsed) {
      issues.push(parsed);
    } else if (seen.has(parsed.annotationId)) {
      issues.push({ code: "duplicate-id", annotationId: parsed.annotationId, offset: parsed.startOffset, message: "Annotation ID appears more than once" });
    } else {
      seen.add(parsed.annotationId);
      annotations.push(parsed);
    }
    active = null;
  }

  if (active) {
    issues.push({ code: "missing-end", annotationId: active.id, offset: active.start.start, message: "Annotation end marker is missing" });
  }
  return { annotations, issues };
}

export function upsertAnnotation(markdown: string, input: AnnotationInput): PatchResult {
  let rendered: string;
  try {
    rendered = renderAnnotation(input, detectEol(markdown));
  } catch (error) {
    return { ok: false, code: "invalid-input", message: error instanceof Error ? error.message : "Invalid annotation input" };
  }

  const parsed = parseAnnotations(markdown);
  const matchingIssues = parsed.issues.filter((issue) => issue.annotationId === input.metadata.annotationId);
  if (matchingIssues.length > 0) return { ok: false, code: matchingIssues[0].code, message: matchingIssues[0].message };

  const existing = parsed.annotations.find((item) => item.annotationId === input.metadata.annotationId);
  if (existing) {
    return { ok: true, action: "updated", markdown: markdown.slice(0, existing.startOffset) + rendered + markdown.slice(existing.endOffset) };
  }

  const separator = markdown.length === 0 ? "" : (markdown.endsWith("\n") || markdown.endsWith("\r") ? detectEol(markdown) : detectEol(markdown).repeat(2));
  return { ok: true, action: "created", markdown: markdown + separator + rendered };
}

function replaceExistingAnnotation(
  markdown: string,
  annotationId: string,
  transform: (block: AnnotationBlock) => AnnotationInput,
): PatchResult {
  const parsed = parseAnnotations(markdown);
  const issue = parsed.issues.find((item) => item.annotationId === annotationId);
  if (issue) return { ok: false, code: issue.code, message: issue.message };
  const block = parsed.annotations.find((item) => item.annotationId === annotationId);
  if (!block) return { ok: false, code: "invalid-input", message: "Annotation does not exist" };
  const rendered = renderAnnotation(transform(block), detectEol(markdown));
  return { ok: true, action: "updated", markdown: markdown.slice(0, block.startOffset) + rendered + markdown.slice(block.endOffset) };
}

export function patchAnnotationNote(markdown: string, annotationId: string, noteMarkdown: string): PatchResult {
  return replaceExistingAnnotation(markdown, annotationId, (block) => ({
    metadata: block.metadata,
    heading: block.heading,
    quote: block.quote,
    noteMarkdown,
    backlink: block.backlink,
  }));
}

export function patchAnnotationMetadata(
  markdown: string,
  annotationId: string,
  update: Partial<Pick<AnnotationMetadataV1, "color" | "highlightEnabled" | "state" | "updatedAt">>,
): PatchResult {
  return replaceExistingAnnotation(markdown, annotationId, (block) => ({
    metadata: { ...block.metadata, ...update },
    heading: block.heading,
    quote: block.quote,
    noteMarkdown: block.noteMarkdown,
    backlink: block.backlink,
  }));
}

// Schema 2 is deliberately kept below the legacy codec. The v1 functions above
// retain their original wire format and behavior; callers must opt into the v2
// names when they want the readable book-note format.

export type HighlightColor = AnnotationColor;
export type HighlightProjectionState = "pending" | "consistent" | "detached";
export type Revision = string;

export const MAX_STABLE_ID_LENGTH = 128;
export const MAX_ANCHOR_CONTEXT_LENGTH = 64;
export const MAX_SPINE_HREF_LENGTH = 512;

export interface TextAnchorV1 {
  [key: string]: unknown;
  kind: "text";
  version: 1;
  format: "epub";
  spineHref: string;
  elementId?: string;
  start: number;
  end: number;
  exact: string;
  prefix: string;
  suffix: string;
  normalization: "text-v1";
  contentFingerprint: string;
  fallbackProgress?: number;
}

export interface UnresolvedAnchorV1 {
  [key: string]: unknown;
  kind: "unresolved";
  version: 1;
  format: "epub";
  reason: "legacy-location-missing";
  exact: string;
  spineHref?: string;
  fallbackProgress?: number;
}

export type HighlightAnchorV2 = TextAnchorV1 | UnresolvedAnchorV1;
export type HighlightAnchor = HighlightAnchorV2;

export interface HighlightRecordV2 {
  [key: string]: unknown;
  schemaVersion: 2;
  annotationId: AnnotationId;
  bookId: BookId;
  anchor: HighlightAnchorV2;
  color: HighlightColor;
  projectionState: HighlightProjectionState;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

export interface MarkdownRangeV2 {
  start: number;
  end: number;
}

export interface MarkdownHighlightEntryV2 {
  [key: string]: unknown;
  annotationId: AnnotationId;
  bookId: BookId;
  chapterLabel: string;
  excerptMarkdown: string;
  noteMarkdown?: string;
  revision: Revision;
  sourceLink: string;
  /** UTF-8 byte offsets in the source file. */
  sourceRange: MarkdownRangeV2;
  /** UTF-8 byte offsets in the source file when a note section exists. */
  noteRange?: MarkdownRangeV2;
  /** JavaScript UTF-16 offsets for DOM/string consumers. Present on parser output. */
  sourceRangeUtf16?: MarkdownRangeV2;
  noteRangeUtf16?: MarkdownRangeV2;
  /** Internal targeted-patch offsets, present on parser output. */
  entryRangeUtf16?: MarkdownRangeV2;
  noteHeadingRangeUtf16?: MarkdownRangeV2;
}

export type V2ValidationCode =
  | "invalid-type"
  | "invalid-id"
  | "invalid-schema"
  | "higher-schema"
  | "invalid-anchor"
  | "invalid-field"
  | "invalid-range"
  | "invalid-timestamp"
  | "invalid-link"
  | "unsupported-anchor";

export interface V2ValidationIssue {
  code: V2ValidationCode;
  path: string;
  message: string;
  readOnly?: boolean;
}

export interface V2ValidationSuccess<T> {
  ok: true;
  value: T;
  issues: [];
  readOnly: false;
}

export interface V2ValidationFailure {
  ok: false;
  issues: V2ValidationIssue[];
  readOnly: boolean;
}

export type V2ValidationResult<T> = V2ValidationSuccess<T> | V2ValidationFailure;
export type V2ParseResult<T> = V2ValidationResult<T> & { source?: string };

const STABLE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const V2_COLORS = new Set<HighlightColor>(["yellow", "green", "blue", "pink"]);
const V2_PROJECTION_STATES = new Set<HighlightProjectionState>(["pending", "consistent", "detached"]);

function v2Issue(
  code: V2ValidationCode,
  path: string,
  message: string,
  readOnly = false,
): V2ValidationIssue {
  return { code, path, message, ...(readOnly ? { readOnly: true } : {}) };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function isBoundedText(value: unknown, maxLength?: number): value is string {
  return typeof value === "string"
    && isWellFormedUtf16(value)
    && (maxLength === undefined || value.length <= maxLength);
}

function isSafeSpineHref(value: unknown): value is string {
  if (!isBoundedText(value, MAX_SPINE_HREF_LENGTH) || value.trim() === "" || value !== value.trim()) return false;
  if (value.startsWith("/") || value.includes("\\") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return false;
  return !value.split(/[/?#]/).includes("..");
}

function isValidIsoUtc(value: unknown): value is string {
  return typeof value === "string" && ISO_UTC_RE.test(value) && Number.isFinite(Date.parse(value));
}

export function isValidStableId(value: unknown): value is string {
  return typeof value === "string" && STABLE_ID_RE.test(value);
}

export function isValidBookId(value: unknown): value is BookId {
  return isValidStableId(value);
}

export function isValidAnnotationId(value: unknown): value is AnnotationId {
  return isValidStableId(value);
}

export function validateBookId(value: unknown): V2ValidationResult<BookId> {
  return isValidBookId(value)
    ? { ok: true, value, issues: [], readOnly: false }
    : { ok: false, issues: [v2Issue("invalid-id", "bookId", "bookId must be 1-128 ASCII letters, digits, underscores, or hyphens")], readOnly: false };
}

export function validateAnnotationId(value: unknown): V2ValidationResult<AnnotationId> {
  return isValidAnnotationId(value)
    ? { ok: true, value, issues: [], readOnly: false }
    : { ok: false, issues: [v2Issue("invalid-id", "annotationId", "annotationId must be 1-128 ASCII letters, digits, underscores, or hyphens")], readOnly: false };
}

function validateProgress(value: unknown, path: string): V2ValidationIssue | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    return v2Issue("invalid-field", path, "fallbackProgress must be a finite number between 0 and 1");
  }
  return undefined;
}

export function validateTextAnchorV1(value: unknown): V2ValidationResult<TextAnchorV1> {
  const issues: V2ValidationIssue[] = [];
  if (!isObjectRecord(value)) {
    return { ok: false, issues: [v2Issue("invalid-type", "anchor", "text anchor must be an object")], readOnly: false };
  }
  if (value.kind !== "text") issues.push(v2Issue("invalid-anchor", "anchor.kind", "text anchor kind must be text"));
  if (value.version !== 1) issues.push(v2Issue("invalid-anchor", "anchor.version", "text anchor version must be 1"));
  if (value.format !== "epub") issues.push(v2Issue("invalid-anchor", "anchor.format", "text anchor format must be epub"));
  if (!isSafeSpineHref(value.spineHref)) {
    issues.push(v2Issue("invalid-field", "anchor.spineHref", `spineHref must be a safe non-empty EPUB-relative path of at most ${MAX_SPINE_HREF_LENGTH} UTF-16 units`));
  }
  if (value.elementId !== undefined && (!isBoundedText(value.elementId, 256) || value.elementId === "")) {
    issues.push(v2Issue("invalid-field", "anchor.elementId", "elementId must be a non-empty well-formed string when present"));
  }
  if (typeof value.start !== "number" || !Number.isInteger(value.start) || value.start < 0) {
    issues.push(v2Issue("invalid-range", "anchor.start", "anchor.start must be a non-negative integer"));
  }
  if (typeof value.end !== "number" || !Number.isInteger(value.end) || value.end < 0) {
    issues.push(v2Issue("invalid-range", "anchor.end", "anchor.end must be a non-negative integer"));
  }
  if (Number.isInteger(value.start) && Number.isInteger(value.end) && (value.start as number) >= (value.end as number)) {
    issues.push(v2Issue("invalid-range", "anchor", "anchor.start must be less than anchor.end"));
  }
  if (Number.isInteger(value.start) && Number.isInteger(value.end) && typeof value.exact === "string" && value.exact.length !== (value.end as number) - (value.start as number)) {
    issues.push(v2Issue("invalid-range", "anchor", "anchor range length must equal exact UTF-16 length"));
  }
  if (!isBoundedText(value.exact) || value.exact.length === 0) {
    issues.push(v2Issue("invalid-field", "anchor.exact", "anchor.exact must be a non-empty well-formed string"));
  }
  for (const field of ["prefix", "suffix"] as const) {
    const fieldValue = value[field];
    if (!isBoundedText(fieldValue, MAX_ANCHOR_CONTEXT_LENGTH)) {
      issues.push(v2Issue("invalid-field", `anchor.${field}`, `${field} must be a well-formed string of at most ${MAX_ANCHOR_CONTEXT_LENGTH} UTF-16 units`));
    }
  }
  if (value.normalization !== "text-v1") issues.push(v2Issue("invalid-anchor", "anchor.normalization", "anchor.normalization must be text-v1"));
  if (!isBoundedText(value.contentFingerprint, 512) || value.contentFingerprint.trim() === "") {
    issues.push(v2Issue("invalid-field", "anchor.contentFingerprint", "contentFingerprint must be a non-empty string"));
  }
  if (value.fallbackProgress !== undefined) {
    const issue = validateProgress(value.fallbackProgress, "anchor.fallbackProgress");
    if (issue) issues.push(issue);
  }
  return issues.length === 0
    ? { ok: true, value: value as TextAnchorV1, issues: [], readOnly: false }
    : { ok: false, issues, readOnly: false };
}

export function validateUnresolvedAnchorV1(value: unknown): V2ValidationResult<UnresolvedAnchorV1> {
  const issues: V2ValidationIssue[] = [];
  if (!isObjectRecord(value)) {
    return { ok: false, issues: [v2Issue("invalid-type", "anchor", "unresolved anchor must be an object")], readOnly: false };
  }
  if (value.kind !== "unresolved") issues.push(v2Issue("invalid-anchor", "anchor.kind", "unresolved anchor kind must be unresolved"));
  if (value.version !== 1) issues.push(v2Issue("invalid-anchor", "anchor.version", "unresolved anchor version must be 1"));
  if (value.format !== "epub") issues.push(v2Issue("invalid-anchor", "anchor.format", "unresolved anchor format must be epub"));
  if (value.reason !== "legacy-location-missing") issues.push(v2Issue("invalid-anchor", "anchor.reason", "unresolved anchor is reserved for legacy-location-missing migration records"));
  if (!isBoundedText(value.exact) || value.exact.length === 0) {
    issues.push(v2Issue("invalid-field", "anchor.exact", "unresolved anchor exact must be a non-empty string"));
  }
  if (value.spineHref !== undefined && !isSafeSpineHref(value.spineHref)) {
    issues.push(v2Issue("invalid-field", "anchor.spineHref", `spineHref must be a safe EPUB-relative path of at most ${MAX_SPINE_HREF_LENGTH} UTF-16 units when present`));
  }
  if (value.fallbackProgress !== undefined) {
    const issue = validateProgress(value.fallbackProgress, "anchor.fallbackProgress");
    if (issue) issues.push(issue);
  }
  return issues.length === 0
    ? { ok: true, value: value as UnresolvedAnchorV1, issues: [], readOnly: false }
    : { ok: false, issues, readOnly: false };
}

function validateHighlightAnchorV2(value: unknown, allowUnresolved: boolean): V2ValidationResult<HighlightAnchorV2> {
  if (!isObjectRecord(value)) {
    return { ok: false, issues: [v2Issue("invalid-type", "anchor", "anchor must be an object")], readOnly: false };
  }
  if (value.kind === "text") return validateTextAnchorV1(value);
  if (value.kind === "unresolved") {
    if (!allowUnresolved) {
      return { ok: false, issues: [v2Issue("unsupported-anchor", "anchor", "unresolved anchors are accepted only in migration mode")], readOnly: false };
    }
    return validateUnresolvedAnchorV1(value);
  }
  return { ok: false, issues: [v2Issue("invalid-anchor", "anchor.kind", "anchor.kind must be text")], readOnly: false };
}

export interface HighlightRecordValidationOptionsV2 {
  allowUnresolved?: boolean;
}

export function validateHighlightRecordV2(
  value: unknown,
  options: HighlightRecordValidationOptionsV2 = {},
): V2ValidationResult<HighlightRecordV2> {
  if (!isObjectRecord(value)) {
    return { ok: false, issues: [v2Issue("invalid-type", "record", "highlight record must be an object")], readOnly: false };
  }
  if (typeof value.schemaVersion === "number" && value.schemaVersion > 2) {
    return {
      ok: false,
      issues: [v2Issue("higher-schema", "schemaVersion", "higher schema versions are read-only", true)],
      readOnly: true,
    };
  }
  const issues: V2ValidationIssue[] = [];
  if (value.schemaVersion !== 2) issues.push(v2Issue("invalid-schema", "schemaVersion", "highlight record schemaVersion must be 2"));
  if (!isValidAnnotationId(value.annotationId)) issues.push(v2Issue("invalid-id", "annotationId", "annotationId must be a non-empty bounded ASCII ID"));
  if (!isValidBookId(value.bookId)) issues.push(v2Issue("invalid-id", "bookId", "bookId must be a non-empty bounded ASCII ID"));
  const anchorResult = validateHighlightAnchorV2(value.anchor, options.allowUnresolved === true);
  if (!anchorResult.ok) issues.push(...anchorResult.issues);
  if (!V2_COLORS.has(value.color as HighlightColor)) issues.push(v2Issue("invalid-field", "color", "color must be yellow, green, blue, or pink"));
  if (!V2_PROJECTION_STATES.has(value.projectionState as HighlightProjectionState)) {
    issues.push(v2Issue("invalid-field", "projectionState", "projectionState must be pending, consistent, or detached"));
  }
  if (!isValidIsoUtc(value.createdAt)) issues.push(v2Issue("invalid-timestamp", "createdAt", "createdAt must be a valid UTC ISO 8601 timestamp"));
  if (!isValidIsoUtc(value.updatedAt)) issues.push(v2Issue("invalid-timestamp", "updatedAt", "updatedAt must be a valid UTC ISO 8601 timestamp"));
  if (value.deletedAt !== undefined && !isValidIsoUtc(value.deletedAt)) {
    issues.push(v2Issue("invalid-timestamp", "deletedAt", "deletedAt must be a valid UTC ISO 8601 timestamp when present"));
  }
  return issues.length === 0
    ? { ok: true, value: value as HighlightRecordV2, issues: [], readOnly: false }
    : { ok: false, issues, readOnly: false };
}

export function parseHighlightRecordV2(
  source: unknown,
  options: HighlightRecordValidationOptionsV2 = {},
): V2ParseResult<HighlightRecordV2> {
  let value: unknown = source;
  if (typeof source === "string") {
    try {
      value = JSON.parse(source) as unknown;
    } catch {
      return { ok: false, issues: [v2Issue("invalid-type", "record", "highlight record JSON is invalid")], readOnly: false, source };
    }
  }
  const result = validateHighlightRecordV2(value, options);
  return { ...result, ...(typeof source === "string" ? { source } : {}) };
}

export function serializeHighlightRecordV2(
  record: HighlightRecordV2,
  options: HighlightRecordValidationOptionsV2 = {},
): string {
  const result = validateHighlightRecordV2(record, options);
  if (!result.ok) {
    const first = result.issues[0];
    throw new Error(`${result.readOnly ? "Read-only highlight record" : "Invalid highlight record"}: ${first.message}`);
  }
  return JSON.stringify(record);
}

export function encodeHighlightRecordV2(
  record: HighlightRecordV2,
  options: HighlightRecordValidationOptionsV2 = {},
): string {
  return serializeHighlightRecordV2(record, options);
}

export function decodeHighlightRecordV2(
  source: string,
  options: HighlightRecordValidationOptionsV2 = {},
): HighlightRecordV2 {
  const result = parseHighlightRecordV2(source, options);
  if (!result.ok) {
    const first = result.issues[0];
    throw new Error(`${result.readOnly ? "Read-only highlight record" : "Invalid highlight record"}: ${first.message}`);
  }
  return result.value;
}

export interface HighlightRecordPatchV2 extends Partial<HighlightRecordV2> {
  anchor?: HighlightAnchorV2;
}

export type V2RecordPatchResult =
  | { ok: true; record: HighlightRecordV2; json: string }
  | { ok: false; code: V2ValidationCode; message: string; readOnly: boolean };

export function patchHighlightRecordV2(
  record: HighlightRecordV2,
  update: HighlightRecordPatchV2,
  options: HighlightRecordValidationOptionsV2 = {},
): V2RecordPatchResult {
  const current = validateHighlightRecordV2(record, options);
  if (!current.ok) {
    const first = current.issues[0];
    return { ok: false, code: first.code, message: first.message, readOnly: current.readOnly };
  }
  const next = { ...record, ...update } as HighlightRecordV2;
  const validated = validateHighlightRecordV2(next, options);
  if (!validated.ok) {
    const first = validated.issues[0];
    return { ok: false, code: first.code, message: first.message, readOnly: validated.readOnly };
  }
  return { ok: true, record: validated.value, json: JSON.stringify(validated.value) };
}

export function patchSerializedHighlightRecordV2(
  source: string,
  update: HighlightRecordPatchV2,
  options: HighlightRecordValidationOptionsV2 = {},
): V2RecordPatchResult {
  const parsed = parseHighlightRecordV2(source, options);
  if (!parsed.ok) {
    const first = parsed.issues[0];
    return { ok: false, code: first.code, message: first.message, readOnly: parsed.readOnly };
  }
  return patchHighlightRecordV2(parsed.value, update, options);
}

export const parseHighlightRecord = parseHighlightRecordV2;
export const validateHighlightRecord = validateHighlightRecordV2;
export const serializeHighlightRecord = serializeHighlightRecordV2;

function fnv1a64Hex(value: string): string {
  const bytes = new TextEncoder().encode(value);
  // Keep the 64-bit FNV-1a calculation compatible with the ES2018 runtime
  // embedded by older Obsidian versions; BigInt literals would not be safe here.
  let high = 0xcbf29ce4;
  let low = 0x84222325;
  for (const byte of bytes) {
    low = (low ^ byte) >>> 0;
    const product = low * 0x1b3;
    const carry = Math.floor(product / 0x100000000);
    const nextLow = product >>> 0;
    const nextHigh = ((high * 0x1b3) + (low * 0x100) + carry) >>> 0;
    high = nextHigh;
    low = nextLow;
  }
  return high.toString(16).padStart(8, "0") + low.toString(16).padStart(8, "0");
}

export function stableRevision(value: string): Revision {
  return `fnv1a64-${fnv1a64Hex(value)}`;
}

export function shortBookId(bookId: BookId): string {
  if (!isValidBookId(bookId)) throw new Error("Invalid bookId");
  return fnv1a64Hex(bookId).slice(-12);
}

export function sanitizeBookTitle(title: string): string {
  if (typeof title !== "string" || title.trim() === "") throw new Error("Book title must be a non-empty string");
  let safe = Array.from(title, (char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127 || /[<>:"/\\|?*]/.test(char) ? "-" : char;
  }).join("")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  if (safe === "" || safe === "." || safe === "..") safe = "book";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe)) safe = `book-${safe}`;
  safe = Array.from(safe).slice(0, 96).join("").replace(/[. ]+$/g, "");
  return safe || "book";
}

export function bookNoteFilename(title: string, bookId: BookId): string {
  if (!isValidBookId(bookId)) throw new Error("Invalid bookId");
  return `${sanitizeBookTitle(title)}--${shortBookId(bookId)}.md`;
}

export const safeBookNoteFilename = bookNoteFilename;
export const createBookNoteFilename = bookNoteFilename;

export type BookStorageModeV2 = "legacy-json" | "markdown-v1" | "schema2";
export type LinkedBookNoteModeV2 = "none" | "markdown-v1" | "schema2" | "repair";

export interface BookStorageModeInputV2 {
  extension: string;
  hasLegacyJson?: boolean;
  linkedNoteMode?: LinkedBookNoteModeV2;
  explicitMode?: BookStorageModeV2;
}

/** Resolve only the mode for a new record; existing records remain authoritative. */
export function resolveBookStorageMode(input: BookStorageModeInputV2): BookStorageModeV2 {
  if (input.explicitMode) return input.explicitMode;
  if (String(input.extension || "").toLowerCase() !== "epub") return "legacy-json";
  if (input.hasLegacyJson === true) return "legacy-json";
  return input.linkedNoteMode === "markdown-v1" ? "markdown-v1" : "schema2";
}

export interface BookNoteBindingCandidateV2 {
  path: string;
  bookId?: string;
}

export interface BookBindingResolutionInputV2 {
  bookId: string;
  currentBookPath: string;
  boundNotePath?: string;
  expectedNotePath?: string;
  candidates: readonly (BookNoteBindingCandidateV2 | string)[];
}

export type BookBindingResolutionV2 =
  | {
      status: "bound";
      bookId: BookId;
      bookPath: string;
      notePath: string;
      previousNotePath?: string;
      pathChanged: boolean;
    }
  | {
      status: "missing";
      bookId: BookId;
      bookPath: string;
      expectedNotePath?: string;
      reason: "note-missing";
    }
  | {
      status: "duplicate";
      bookId: BookId;
      bookPath: string;
      candidates: string[];
      reason: "duplicate-book-id";
    }
  | {
      status: "repair";
      bookId?: string;
      bookPath: string;
      candidates: string[];
      reason: "invalid-book-id" | "invalid-book-path" | "invalid-candidate" | "book-id-mismatch";
    };

function normalizeBindingCandidate(value: BookNoteBindingCandidateV2 | string): BookNoteBindingCandidateV2 {
  return typeof value === "string" ? { path: value } : isObjectRecord(value) ? value : { path: "" };
}

export function resolveBookBinding(input: BookBindingResolutionInputV2): BookBindingResolutionV2;
export function resolveBookBinding(
  bookId: string,
  currentBookPath: string,
  candidates: readonly (BookNoteBindingCandidateV2 | string)[],
  boundNotePath?: string,
): BookBindingResolutionV2;
export function resolveBookBinding(
  inputOrBookId: BookBindingResolutionInputV2 | string,
  currentBookPath?: string,
  candidates: readonly (BookNoteBindingCandidateV2 | string)[] = [],
  boundNotePath?: string,
): BookBindingResolutionV2 {
  const input: BookBindingResolutionInputV2 = typeof inputOrBookId === "string"
    ? { bookId: inputOrBookId, currentBookPath: currentBookPath ?? "", candidates, boundNotePath }
    : inputOrBookId;
  const bookPath = input.currentBookPath;
  const candidateValues = input.candidates.map(normalizeBindingCandidate);
  const candidatePaths = candidateValues.map((candidate) => candidate.path);
  if (!isValidBookId(input.bookId)) {
    return { status: "repair", bookId: input.bookId, bookPath, candidates: candidatePaths, reason: "invalid-book-id" };
  }
  if (typeof bookPath !== "string" || bookPath.trim() === "") {
    return { status: "repair", bookId: input.bookId, bookPath, candidates: candidatePaths, reason: "invalid-book-path" };
  }
  if (candidateValues.some((candidate) => typeof candidate.path !== "string" || candidate.path.trim() === "")) {
    return { status: "repair", bookId: input.bookId, bookPath, candidates: candidatePaths, reason: "invalid-candidate" };
  }
  const matches = candidateValues.filter((candidate) => candidate.bookId === input.bookId);
  if (matches.length > 1) {
    return { status: "duplicate", bookId: input.bookId, bookPath, candidates: matches.map((candidate) => candidate.path), reason: "duplicate-book-id" };
  }
  if (matches.length === 1) {
    const notePath = matches[0].path;
    return {
      status: "bound",
      bookId: input.bookId,
      bookPath,
      notePath,
      ...(input.boundNotePath && input.boundNotePath !== notePath ? { previousNotePath: input.boundNotePath } : {}),
      pathChanged: input.boundNotePath !== undefined && input.boundNotePath !== notePath,
    };
  }
  if (candidateValues.length === 0) {
    return {
      status: "missing",
      bookId: input.bookId,
      bookPath,
      ...(input.expectedNotePath || input.boundNotePath ? { expectedNotePath: input.expectedNotePath ?? input.boundNotePath } : {}),
      reason: "note-missing",
    };
  }
  return { status: "repair", bookId: input.bookId, bookPath, candidates: candidatePaths, reason: "book-id-mismatch" };
}

export const resolveBookNoteBinding = resolveBookBinding;

export type MarkdownV2IssueCode =
  | "missing-frontmatter"
  | "invalid-frontmatter"
  | "duplicate-frontmatter"
  | "higher-schema"
  | "unsupported-schema"
  | "book-id-mismatch"
  | "missing-managed-region"
  | "duplicate-managed-region"
  | "invalid-managed-region"
  | "invalid-entry"
  | "duplicate-id"
  | "missing-link"
  | "multiple-links"
  | "invalid-link"
  | "missing-excerpt"
  | "duplicate-note"
  | "ambiguous-structure"
  | "legacy-marker"
  | "missing-entry"
  | "missing-bound-note"
  | "revision-mismatch"
  | "note-present";

export interface MarkdownV2Issue {
  code: MarkdownV2IssueCode;
  offset: number;
  message: string;
  annotationId?: string;
  readOnly: boolean;
}

export interface ParsedMarkdownV2 {
  ok: boolean;
  readOnly: boolean;
  source: string;
  bookId?: BookId;
  schemaVersion?: number;
  frontmatter: Record<string, string>;
  entries: MarkdownHighlightEntryV2[];
  issues: MarkdownV2Issue[];
  managedRegion?: MarkdownRangeV2;
  managedRegionUtf16?: MarkdownRangeV2;
  frontmatterRangeUtf16?: MarkdownRangeV2;
  eol: string;
}

export interface ParseMarkdownV2Options {
  bookId?: string;
  boundBookId?: string;
}

interface FenceState {
  character: "`" | "~";
  length: number;
}

interface MarkdownHeading {
  level: number;
  title: string;
}

interface InternalFrontmatter {
  values: Record<string, string>;
  start: number;
  end: number;
  closeLineIndex: number;
  issues: MarkdownV2Issue[];
}

interface InternalEntryLocation {
  headingIndex: number;
  endIndex: number;
  start: number;
  end: number;
  contentEnd: number;
  noteHeadingStart?: number;
  sourceRangeUtf16?: MarkdownRangeV2;
  noteRangeUtf16?: MarkdownRangeV2;
}

interface SourceLinkInfo {
  lineIndex: number;
  rawUrl: string;
  markdownStart: number;
  markdownEnd: number;
  bookId?: BookId;
  annotationId?: AnnotationId;
}

function markdownIssue(
  code: MarkdownV2IssueCode,
  offset: number,
  message: string,
  annotationId?: string,
): MarkdownV2Issue {
  return { code, offset, message, ...(annotationId ? { annotationId } : {}), readOnly: true };
}

function parseFenceStart(text: string): FenceState | undefined {
  const match = text.match(/^ {0,3}([`~]{3,})(?:[^`].*)?$/);
  if (!match) return undefined;
  return { character: match[1][0] as "`" | "~", length: match[1].length };
}

function isFenceClose(text: string, state: FenceState): boolean {
  const pattern = new RegExp(`^ {0,3}\\${state.character}{${state.length},}\\s*$`);
  return pattern.test(text);
}

function fenceFlags(lines: SourceLine[]): boolean[] {
  const flags = new Array<boolean>(lines.length).fill(false);
  let state: FenceState | undefined;
  lines.forEach((line, index) => {
    if (state) {
      flags[index] = true;
      if (isFenceClose(line.text, state)) state = undefined;
      return;
    }
    const opening = parseFenceStart(line.text);
    if (opening) {
      flags[index] = true;
      state = opening;
    }
  });
  return flags;
}

function hasUnclosedFence(lines: SourceLine[]): boolean {
  let state: FenceState | undefined;
  for (const line of lines) {
    if (state) {
      if (isFenceClose(line.text, state)) state = undefined;
      continue;
    }
    state = parseFenceStart(line.text);
  }
  return state !== undefined;
}

function parseMarkdownHeading(text: string): MarkdownHeading | undefined {
  const match = text.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*?)\s*|[ \t]*)$/);
  if (!match) return undefined;
  let title = (match[2] ?? "").trim();
  title = title.replace(/[ \t]+#+[ \t]*$/, "").trim();
  return { level: match[1].length, title };
}

function parseSimpleFrontmatterValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed[0] === "\"" && trimmed[trimmed.length - 1] === "\"") {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : trimmed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'") {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseFrontmatter(markdown: string, lines: SourceLine[]): InternalFrontmatter {
  const issues: MarkdownV2Issue[] = [];
  const firstText = lines[0]?.text.replace(/^\uFEFF/, "") ?? "";
  if (firstText.trim() !== "---") {
    issues.push(markdownIssue("missing-frontmatter", 0, "schema 2 book notes must begin with frontmatter"));
    return { values: {}, start: 0, end: 0, closeLineIndex: -1, issues };
  }
  let closeLineIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].text.trim() === "---") {
      closeLineIndex = index;
      break;
    }
  }
  if (closeLineIndex < 0) {
    issues.push(markdownIssue("invalid-frontmatter", lines[0].start, "frontmatter closing delimiter is missing"));
    return { values: {}, start: lines[0].start, end: markdown.length, closeLineIndex: -1, issues };
  }
  const values: Record<string, string> = {};
  for (let index = 1; index < closeLineIndex; index += 1) {
    const line = lines[index];
    const trimmed = line.text.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = line.text.match(/^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*?)\s*$/);
    if (!match) {
      issues.push(markdownIssue("invalid-frontmatter", line.start, "frontmatter fields must use key: value syntax"));
      continue;
    }
    const key = match[1];
    if (Object.prototype.hasOwnProperty.call(values, key)) {
      issues.push(markdownIssue("invalid-frontmatter", line.start, `frontmatter field ${key} is duplicated`));
      continue;
    }
    values[key] = parseSimpleFrontmatterValue(match[2]);
  }
  const end = lines[closeLineIndex].end;
  for (let index = closeLineIndex + 1; index < lines.length; index += 1) {
    if (lines[index].text.trim() !== "---") continue;
    const nearby = lines.slice(index + 1, Math.min(lines.length, index + 8)).some((line) => /^\s*(type|schema_version|book_id)\s*:/.test(line.text));
    if (nearby) issues.push(markdownIssue("duplicate-frontmatter", lines[index].start, "a second frontmatter block is ambiguous"));
  }
  return { values, start: lines[0].start, end, closeLineIndex, issues };
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function byteRange(markdown: string, range: MarkdownRangeV2): MarkdownRangeV2 {
  return { start: utf8ByteLength(markdown.slice(0, range.start)), end: utf8ByteLength(markdown.slice(0, range.end)) };
}

function isBlankLine(text: string): boolean {
  return text.trim() === "";
}

function contentEndForLines(lines: SourceLine[], startIndex: number, endIndex: number): number {
  let lastContentEnd = lines[startIndex]?.end ?? 0;
  for (let index = startIndex; index < endIndex; index += 1) {
    if (!isBlankLine(lines[index].text)) lastContentEnd = lines[index].end;
  }
  return lastContentEnd;
}

function quoteLine(text: string): boolean {
  return /^ {0,3}> ?/.test(text);
}

function normalizeMarkdownLines(value: string): string[] {
  return value.split(/\r\n|\n|\r/);
}

function trimStructuralBlankLines(value: string): string {
  const lines = normalizeMarkdownLines(value);
  while (lines.length > 0 && isBlankLine(lines[0])) lines.shift();
  while (lines.length > 0 && isBlankLine(lines[lines.length - 1])) lines.pop();
  return lines.join("\n");
}

function parseSourceLinkUrl(url: string): { bookId: BookId; annotationId: AnnotationId } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "obsidian:" || parsed.hostname !== "ob-ebook-open") return undefined;
  if (parsed.pathname !== "" || parsed.hash || parsed.username || parsed.password || parsed.port) return undefined;
  const vaults = parsed.searchParams.getAll("vault");
  const books = parsed.searchParams.getAll("book");
  const annotations = parsed.searchParams.getAll("annotation");
  if (vaults.length !== 1 || books.length !== 1 || annotations.length !== 1) return undefined;
  if (!isValidBookId(books[0]) || !isValidAnnotationId(annotations[0])) return undefined;
  return { bookId: books[0], annotationId: annotations[0] };
}

function collectSourceLinks(line: SourceLine, lineIndex: number, links: SourceLinkInfo[]): void {
  const linkPattern = /\[[^\]\r\n]*\]\((<[^>\r\n]+>|[^)\r\n]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = linkPattern.exec(line.text)) !== null) {
    let rawUrl = match[1].trim();
    if (rawUrl.startsWith("<") && rawUrl.endsWith(">")) rawUrl = rawUrl.slice(1, -1);
    if (!/^obsidian:\/\/ob-ebook-open(?:[/?#]|$)/i.test(rawUrl)) continue;
    const start = line.start + match.index;
    const end = line.start + match.index + match[0].length;
    const identity = parseSourceLinkUrl(rawUrl);
    links.push({ lineIndex, rawUrl, markdownStart: start, markdownEnd: end, bookId: identity?.bookId, annotationId: identity?.annotationId });
  }
}

function validateFrontmatter(values: Record<string, string>, offset: number): { issues: MarkdownV2Issue[]; bookId?: BookId; schemaVersion?: number } {
  const issues: MarkdownV2Issue[] = [];
  if (values.type !== "obebook-book-note") issues.push(markdownIssue("invalid-frontmatter", offset, "frontmatter type must be obebook-book-note"));
  const schemaVersion = values.schema_version === undefined ? undefined : Number(values.schema_version);
  if (schemaVersion === undefined || !Number.isInteger(schemaVersion)) {
    issues.push(markdownIssue("invalid-frontmatter", offset, "frontmatter schema_version must be an integer"));
  } else if (schemaVersion > 2) {
    issues.push(markdownIssue("higher-schema", offset, "higher schema versions are read-only"));
  } else if (schemaVersion !== 2) {
    issues.push(markdownIssue("unsupported-schema", offset, "only Markdown schema 2 is writable by this codec"));
  }
  if (!isValidBookId(values.book_id)) issues.push(markdownIssue("invalid-frontmatter", offset, "frontmatter book_id must be a valid non-empty ASCII ID"));
  return { issues, ...(isValidBookId(values.book_id) ? { bookId: values.book_id } : {}), ...(Number.isInteger(schemaVersion) ? { schemaVersion } : {}) };
}

function hasLegacyMarkerOutsideFences(lines: SourceLine[], flags: boolean[]): SourceLine | undefined {
  for (let index = 0; index < lines.length; index += 1) {
    if (!flags[index] && /<!--\s*obebook:/.test(lines[index].text)) return lines[index];
  }
  return undefined;
}

function makeEntryFromLocation(
  markdown: string,
  lines: SourceLine[],
  flags: boolean[],
  location: InternalEntryLocation,
  bookId: BookId,
  issues: MarkdownV2Issue[],
  seenIds: Set<string>,
): MarkdownHighlightEntryV2 | undefined {
  const heading = parseMarkdownHeading(lines[location.headingIndex].text);
  if (!heading || heading.level !== 3 || heading.title === "") {
    issues.push(markdownIssue("invalid-entry", location.start, "each managed entry needs a non-empty outside-fence ### chapter heading"));
    return undefined;
  }
  const links: SourceLinkInfo[] = [];
  for (let index = location.headingIndex + 1; index < location.endIndex; index += 1) {
    if (flags[index]) continue;
    collectSourceLinks(lines[index], index, links);
  }
  if (links.length === 0) {
    issues.push(markdownIssue("missing-link", location.start, "each managed entry must contain exactly one ob-ebook-open link"));
    return undefined;
  }
  if (links.length > 1) {
    issues.push(markdownIssue("multiple-links", links[1].markdownStart, "each managed entry must contain exactly one ob-ebook-open link"));
    return undefined;
  }
  const link = links[0];
  if (!link.bookId || !link.annotationId) {
    issues.push(markdownIssue("invalid-link", link.markdownStart, "ob-ebook-open link must contain valid book and annotation IDs"));
    return undefined;
  }
  if (link.bookId !== bookId) {
    issues.push(markdownIssue("book-id-mismatch", link.markdownStart, "entry link book ID does not match note frontmatter", link.annotationId));
  }
  if (seenIds.has(link.annotationId)) {
    issues.push(markdownIssue("duplicate-id", link.markdownStart, "annotation ID appears more than once in the managed region", link.annotationId));
  }
  seenIds.add(link.annotationId);

  const linkLineIndex = link.lineIndex;
  const linkLine = lines[linkLineIndex];
  const quoteLines: SourceLine[] = [];
  for (let index = location.headingIndex + 1; index < linkLineIndex; index += 1) {
    if (flags[index]) continue;
    const row = lines[index];
    if (quoteLine(row.text)) quoteLines.push(row);
    else if (!isBlankLine(row.text)) quoteLines.length = 0;
  }
  if (quoteLine(linkLine.text)) {
    const offset = link.markdownStart - linkLine.start;
    const tail = linkLine.text.slice(offset - 1);
    if (!/^[ \t]/.test(tail) || linkLine.text.slice(link.markdownEnd - linkLine.start).trim() !== "") {
      issues.push(markdownIssue("ambiguous-structure", link.markdownStart, "an inline return link must end the quotation row", link.annotationId));
      return undefined;
    }
    // Strip the separator only. Whitespace in the excerpt is persisted verbatim.
    const text = linkLine.text.slice(0, offset - 1);
    if (quoteLines.length > 0 || !/^ {0,3}>[ \t]*$/.test(text)) {
      quoteLines.push({ ...linkLine, text, end: link.markdownStart - 1 });
    }
  }
  if (quoteLines.length === 0) {
    issues.push(markdownIssue("missing-excerpt", link.markdownStart, "each managed entry must contain a blockquote excerpt before its source link", link.annotationId));
    return undefined;
  }
  const sourceRangeUtf16: MarkdownRangeV2 = { start: quoteLines[0].start, end: quoteLines[quoteLines.length - 1].end };
  location.sourceRangeUtf16 = sourceRangeUtf16;
  const excerptMarkdown = quoteLines.map((row) => row.text).join("\n");

  const noteHeadings: number[] = [];
  for (let index = location.headingIndex + 1; index < location.endIndex; index += 1) {
    if (flags[index]) continue;
    const headingAtLine = parseMarkdownHeading(lines[index].text);
    if (headingAtLine?.level === 4 && headingAtLine.title === "笔记") noteHeadings.push(index);
  }
  if (noteHeadings.length > 1) {
    issues.push(markdownIssue("duplicate-note", lines[noteHeadings[1]].start, "an entry may contain at most one outside-fence #### 笔记 section", link.annotationId));
    return undefined;
  }
  const noteHeadingIndex = noteHeadings[0];
  if (noteHeadingIndex !== undefined && noteHeadingIndex <= linkLineIndex) {
    issues.push(markdownIssue("ambiguous-structure", lines[noteHeadingIndex].start, "the note section must follow the source link", link.annotationId));
    return undefined;
  }

  const noteMarkdown = noteHeadingIndex === undefined
    ? undefined
    : trimStructuralBlankLines(markdown.slice(lines[noteHeadingIndex].end, location.contentEnd));
  if (noteHeadingIndex !== undefined) {
    location.noteHeadingStart = lines[noteHeadingIndex].start;
    location.noteRangeUtf16 = { start: lines[noteHeadingIndex].end, end: location.contentEnd };
  }
  const entryRaw = markdown.slice(location.start, location.end);
  const entry: MarkdownHighlightEntryV2 = {
    annotationId: link.annotationId,
    bookId: link.bookId,
    chapterLabel: heading.title,
    excerptMarkdown,
    ...(noteMarkdown !== undefined ? { noteMarkdown } : {}),
    revision: stableRevision(entryRaw),
    sourceLink: link.rawUrl,
    sourceRange: byteRange(markdown, sourceRangeUtf16),
    ...(location.noteRangeUtf16 ? { noteRange: byteRange(markdown, location.noteRangeUtf16) } : {}),
    sourceRangeUtf16,
    ...(location.noteRangeUtf16 ? { noteRangeUtf16: location.noteRangeUtf16 } : {}),
    entryRangeUtf16: { start: location.start, end: location.end },
    ...(location.noteHeadingStart !== undefined ? { noteHeadingRangeUtf16: { start: location.noteHeadingStart, end: lines[noteHeadingIndex].end } } : {}),
  };
  return entry;
}

export function parseMarkdownV2(markdown: string, expected?: string | ParseMarkdownV2Options): ParsedMarkdownV2 {
  const options: ParseMarkdownV2Options = typeof expected === "string" ? { bookId: expected } : (expected ?? {});
  const lines = splitLines(markdown);
  const flags = fenceFlags(lines);
  const frontmatter = parseFrontmatter(markdown, lines);
  const frontmatterValidation = validateFrontmatter(frontmatter.values, frontmatter.start);
  const issues: MarkdownV2Issue[] = [...frontmatter.issues, ...frontmatterValidation.issues];
  if (hasUnclosedFence(lines)) issues.push(markdownIssue("ambiguous-structure", markdown.length, "a fenced code block is not closed"));
  const bookId = frontmatterValidation.bookId;
  const requestedBookId = options.bookId ?? options.boundBookId;
  if (bookId && requestedBookId !== undefined && requestedBookId !== bookId) {
    issues.push(markdownIssue("book-id-mismatch", frontmatter.start, "note frontmatter book_id does not match the bound book"));
  }
  const legacyMarker = hasLegacyMarkerOutsideFences(lines, flags);
  if (legacyMarker) issues.push(markdownIssue("legacy-marker", legacyMarker.start, "schema 2 Markdown must not contain legacy HTML annotation markers"));

  let managedRegionStart = -1;
  let managedRegionEnd = -1;
  let managedRegionHeadingIndex = -1;
  const managedRegionHeadings: number[] = [];
  for (let index = frontmatter.closeLineIndex + 1; index < lines.length; index += 1) {
    if (flags[index]) continue;
    const heading = parseMarkdownHeading(lines[index].text);
    if ((heading?.level === 1 || heading?.level === 2) && heading.title === "高亮与笔记") managedRegionHeadings.push(index);
  }
  if (managedRegionHeadings.length === 0) {
    issues.push(markdownIssue("missing-managed-region", frontmatter.end || 0, "schema 2 book notes must contain one outside-fence # or ## 高亮与笔记 region"));
  } else {
    managedRegionHeadingIndex = managedRegionHeadings[0];
    managedRegionStart = lines[managedRegionHeadingIndex].start;
    // The temporary level-one managed heading still treats the next level-one
    // or level-two heading as user content outside the managed region. This
    // keeps the existing `## 我的整理` free area compatible during the
    // transition from the old titled template.
    const nextManagedBoundary = lines.findIndex((line, index) => {
      if (index <= managedRegionHeadingIndex || flags[index]) return false;
      const heading = parseMarkdownHeading(line.text);
      return !!heading && heading.level <= 2;
    });
    managedRegionEnd = nextManagedBoundary >= 0 ? lines[nextManagedBoundary].start : markdown.length;
    if (managedRegionHeadings.length > 1) {
      issues.push(markdownIssue("duplicate-managed-region", lines[managedRegionHeadings[1]].start, "only one outside-fence # or ## 高亮与笔记 region is writable"));
    }
  }

  const entries: MarkdownHighlightEntryV2[] = [];
  const seenIds = new Set<string>();
  if (managedRegionHeadingIndex >= 0 && bookId) {
    const regionEndIndex = managedRegionEnd === markdown.length ? lines.length : lines.findIndex((line) => line.start === managedRegionEnd);
    const endIndex = regionEndIndex < 0 ? lines.length : regionEndIndex;
    const entryHeadingIndexes: number[] = [];
    for (let index = managedRegionHeadingIndex + 1; index < endIndex; index += 1) {
      if (flags[index]) continue;
      const heading = parseMarkdownHeading(lines[index].text);
      if (heading?.level === 3) entryHeadingIndexes.push(index);
    }
    for (let position = 0; position < entryHeadingIndexes.length; position += 1) {
      const headingIndex = entryHeadingIndexes[position];
      const nextHeadingIndex = position + 1 < entryHeadingIndexes.length ? entryHeadingIndexes[position + 1] : endIndex;
      const location: InternalEntryLocation = {
        headingIndex,
        endIndex: nextHeadingIndex,
        start: lines[headingIndex].start,
        end: nextHeadingIndex < lines.length ? lines[nextHeadingIndex].start : markdown.length,
        contentEnd: contentEndForLines(lines, headingIndex, nextHeadingIndex),
      };
      const entry = makeEntryFromLocation(markdown, lines, flags, location, bookId, issues, seenIds);
      if (entry) entries.push(entry);
    }
  }

  const managedRegionUtf16 = managedRegionStart >= 0 ? { start: managedRegionStart, end: managedRegionEnd } : undefined;
  const parseResult: ParsedMarkdownV2 = {
    ok: issues.length === 0,
    readOnly: issues.length > 0,
    source: markdown,
    ...(bookId ? { bookId } : {}),
    ...(frontmatterValidation.schemaVersion !== undefined ? { schemaVersion: frontmatterValidation.schemaVersion } : {}),
    frontmatter: frontmatter.values,
    entries,
    issues,
    ...(managedRegionUtf16 ? { managedRegion: byteRange(markdown, managedRegionUtf16), managedRegionUtf16 } : {}),
    ...(frontmatter.end > frontmatter.start ? { frontmatterRangeUtf16: { start: frontmatter.start, end: frontmatter.end } } : {}),
    eol: detectEol(markdown),
  };
  return parseResult;
}

export const parseBookNoteV2 = parseMarkdownV2;
export const parseMarkdownBookNoteV2 = parseMarkdownV2;

export interface MarkdownHighlightEntryInputV2 {
  annotationId: AnnotationId;
  bookId: BookId;
  chapterLabel: string;
  excerptMarkdown: string;
  noteMarkdown?: string;
  sourceLink: string;
}

export function validateMarkdownHighlightEntryV2(value: unknown): V2ValidationResult<MarkdownHighlightEntryV2> {
  const issues: V2ValidationIssue[] = [];
  if (!isObjectRecord(value)) return { ok: false, issues: [v2Issue("invalid-type", "entry", "Markdown highlight entry must be an object")], readOnly: false };
  if (!isValidAnnotationId(value.annotationId)) issues.push(v2Issue("invalid-id", "entry.annotationId", "annotationId must be a valid ASCII ID"));
  if (!isValidBookId(value.bookId)) issues.push(v2Issue("invalid-id", "entry.bookId", "bookId must be a valid ASCII ID"));
  if (!isBoundedText(value.chapterLabel) || value.chapterLabel.trim() === "") issues.push(v2Issue("invalid-field", "entry.chapterLabel", "chapterLabel must be non-empty"));
  if (!isBoundedText(value.excerptMarkdown) || value.excerptMarkdown.trim() === "") issues.push(v2Issue("invalid-field", "entry.excerptMarkdown", "excerptMarkdown must be non-empty"));
  if (value.noteMarkdown !== undefined && typeof value.noteMarkdown !== "string") issues.push(v2Issue("invalid-field", "entry.noteMarkdown", "noteMarkdown must be a string when present"));
  if (!isBoundedText(value.revision, 256) || value.revision.trim() === "") issues.push(v2Issue("invalid-field", "entry.revision", "revision must be a non-empty string"));
  const identity = typeof value.sourceLink === "string" ? parseSourceLinkUrl(value.sourceLink) : undefined;
  if (!identity || identity.bookId !== value.bookId || identity.annotationId !== value.annotationId) {
    issues.push(v2Issue("invalid-link", "entry.sourceLink", "sourceLink must be an ob-ebook-open URI matching bookId and annotationId"));
  }
  for (const field of ["sourceRange", "noteRange"] as const) {
    const range = value[field];
    if (range === undefined && field === "noteRange") continue;
    const start = isObjectRecord(range) ? range.start : undefined;
    const end = isObjectRecord(range) ? range.end : undefined;
    const numericRange = typeof start === "number"
      && Number.isInteger(start)
      && typeof end === "number"
      && Number.isInteger(end);
    const invalidOrder = numericRange && (field === "sourceRange"
      ? end <= start
      : end < start);
    if (!numericRange || start < 0 || invalidOrder) {
      issues.push(v2Issue("invalid-range", `entry.${field}`, `${field} must contain non-negative integer start/end values`));
    }
  }
  return issues.length === 0
    ? { ok: true, value: value as MarkdownHighlightEntryV2, issues: [], readOnly: false }
    : { ok: false, issues, readOnly: false };
}

function sourceUriForEntry(entry: MarkdownHighlightEntryInputV2 | MarkdownHighlightEntryV2): string {
  const sourceLink = typeof entry.sourceLink === "string" ? entry.sourceLink.trim() : "";
  let uri = sourceLink;
  const markdownLink = sourceLink.match(/^\[[^\]]*\]\((<[^>]+>|[^)]+)\)$/);
  if (markdownLink) {
    uri = markdownLink[1];
    if (uri.startsWith("<") && uri.endsWith(">")) uri = uri.slice(1, -1);
  }
  const identity = parseSourceLinkUrl(uri);
  if (!identity || identity.bookId !== entry.bookId || identity.annotationId !== entry.annotationId) {
    throw new Error("sourceLink must be an ob-ebook-open URI matching bookId and annotationId");
  }
  return uri;
}

function validateNoteMarkdownForRender(noteMarkdown: string): void {
  if (noteMarkdown.trim() === "") throw new Error("noteMarkdown must be non-empty; use remove-note for an empty note");
  const lines = splitLines(noteMarkdown);
  if (hasUnclosedFence(lines)) throw new Error("noteMarkdown contains an unclosed fenced code block");
  const flags = fenceFlags(lines);
  for (let index = 0; index < lines.length; index += 1) {
    if (flags[index]) continue;
    const heading = parseMarkdownHeading(lines[index].text);
    if (heading && heading.level <= 3) throw new Error("noteMarkdown cannot contain outside-fence level 2 or 3 headings");
    if (heading?.level === 4 && heading.title === "笔记") throw new Error("noteMarkdown cannot contain the reserved outside-fence #### 笔记 heading");
  }
}

function renderExcerptMarkdown(excerptMarkdown: string): string[] {
  const inputLines = normalizeMarkdownLines(excerptMarkdown);
  const alreadyQuoted = inputLines.some((line) => line.trim() !== "") && inputLines.every((line) => isBlankLine(line) || quoteLine(line));
  if (alreadyQuoted) return inputLines.map((line) => line.replace(/\r$/, ""));
  return inputLines.map((line) => line === "" ? ">" : `> ${line}`);
}

function renderNoteSection(noteMarkdown: string, eol: string): string {
  validateNoteMarkdownForRender(noteMarkdown);
  const noteLines = normalizeMarkdownLines(noteMarkdown);
  return ["#### 笔记", "", ...noteLines].join(eol);
}

export function renderMarkdownHighlightEntryV2(
  entry: MarkdownHighlightEntryInputV2 | MarkdownHighlightEntryV2,
  eol = "\n",
): string {
  if (!isValidAnnotationId(entry.annotationId)) throw new Error("Invalid annotationId");
  if (!isValidBookId(entry.bookId)) throw new Error("Invalid bookId");
  if (typeof entry.chapterLabel !== "string" || entry.chapterLabel.trim() === "") throw new Error("Invalid chapterLabel");
  if (typeof entry.excerptMarkdown !== "string" || entry.excerptMarkdown.trim() === "") throw new Error("Invalid excerptMarkdown");
  const uri = sourceUriForEntry(entry);
  const excerpt = renderExcerptMarkdown(entry.excerptMarkdown);
  const link = `[↩︎](${uri})`;
  // Keep a standalone link when a retained excerpt may contain Markdown
  // block syntax. Inserting text into such a row can change its meaning.
  const blockSyntax = /^ {0,3}> ?(?: {4}|\t|[ \t]*(?:[^\p{L}\p{M}\p{N}\p{Extended_Pictographic}\s]|[0-9]{1,9}[.)](?:[ \t]|$)))/u;
  if (excerpt.some(row => blockSyntax.test(row))) {
    excerpt.push("", link);
  } else {
    excerpt[excerpt.map(quoteLine).lastIndexOf(true)] += " " + link;
  }
  const lines = [`### ${entry.chapterLabel.trim()}`, "", ...excerpt];
  if (entry.noteMarkdown !== undefined) lines.push("", ...renderNoteSection(entry.noteMarkdown, eol).split(eol));
  return lines.join(eol);
}

export interface CreateBookNoteV2Input {
  bookId: BookId;
  title: string;
  author?: string;
  frontmatter?: Record<string, string | number | boolean>;
  entries?: readonly (MarkdownHighlightEntryInputV2 | MarkdownHighlightEntryV2)[];
  freeMarkdown?: string;
}

function renderYamlValue(value: string | number | boolean): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

export function renderBookNoteV2(input: CreateBookNoteV2Input): string {
  if (!isValidBookId(input.bookId)) throw new Error("Invalid bookId");
  if (typeof input.title !== "string" || input.title.trim() === "") throw new Error("Book title must be a non-empty string");
  const lines: string[] = ["---", "type: obebook-book-note", "schema_version: 2", `book_id: ${renderYamlValue(input.bookId)}`, `title: ${renderYamlValue(input.title)}`];
  if (input.author !== undefined) {
    if (typeof input.author !== "string") throw new Error("author must be a string");
    lines.push(`author: ${renderYamlValue(input.author)}`);
  }
  for (const [key, value] of Object.entries(input.frontmatter ?? {})) {
    if (!["type", "schema_version", "book_id", "title", "author"].includes(key)) {
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) throw new Error(`Invalid frontmatter field: ${key}`);
      lines.push(`${key}: ${renderYamlValue(value)}`);
    }
  }
  // The book title is already present in the filename and frontmatter. Keep the
  // managed prompt as a temporary top-level heading until the note structure is
  // redesigned as a whole.
  lines.push("---", "", "# 高亮与笔记");
  const entries = input.entries ?? [];
  const annotationIds = new Set<string>();
  if (entries.length > 0) {
    for (const entry of entries) {
      if (entry.bookId !== input.bookId) throw new Error("every Markdown entry must use the book note bookId");
      if (annotationIds.has(entry.annotationId)) throw new Error("annotationId must be unique within a book note");
      annotationIds.add(entry.annotationId);
      lines.push("", renderMarkdownHighlightEntryV2(entry, "\n"));
    }
  }
  if (input.freeMarkdown !== undefined && input.freeMarkdown !== "") {
    lines.push("", "", input.freeMarkdown.replace(/\r\n|\r/g, "\n").replace(/^\n+/, ""));
  }
  return `${lines.join("\n")}\n`;
}

export const renderMarkdownBookNoteV2 = renderBookNoteV2;

export type MarkdownV2MutationResult =
  | { ok: true; action: "created" | "updated" | "removed" | "unchanged"; markdown: string; revision?: string }
  | { ok: false; code: MarkdownV2IssueCode; message: string; readOnly: boolean; expectedRevision?: string; currentRevision?: string };

function firstMarkdownFailure(parsed: ParsedMarkdownV2): MarkdownV2MutationResult {
  const issue = parsed.issues[0];
  return {
    ok: false,
    code: issue?.code ?? "invalid-managed-region",
    message: issue?.message ?? "Markdown schema 2 structure is not writable",
    readOnly: true,
  };
}

function findEntry(parsed: ParsedMarkdownV2, annotationId: string): MarkdownHighlightEntryV2 | undefined {
  return parsed.entries.find((entry) => entry.annotationId === annotationId);
}

function validatePatchedBookNote(
  markdown: string,
  bookId: string,
  annotationId?: string,
): { parsed: ParsedMarkdownV2; failure?: MarkdownV2MutationResult } {
  const parsed = parseMarkdownV2(markdown, { bookId });
  if (!parsed.ok) return { parsed, failure: firstMarkdownFailure(parsed) };
  if (annotationId !== undefined && !findEntry(parsed, annotationId)) {
    return {
      parsed,
      failure: { ok: false, code: "missing-entry", message: "patched annotation entry could not be parsed", readOnly: true },
    };
  }
  return { parsed };
}

function findEntryContentEnd(markdown: string, range: MarkdownRangeV2): number {
  const lines = splitLines(markdown);
  const startIndex = lines.findIndex((line) => line.start === range.start);
  const endIndex = lines.findIndex((line) => line.start >= range.end);
  if (startIndex < 0) return range.end;
  return contentEndForLines(lines, startIndex, endIndex < 0 ? lines.length : endIndex);
}

function mutationWithRevision(
  entry: MarkdownHighlightEntryV2,
  expectedRevision: string | undefined,
): MarkdownV2MutationResult | undefined {
  if (expectedRevision !== undefined && expectedRevision !== entry.revision) {
    return {
      ok: false,
      code: "revision-mismatch",
      message: "target Markdown entry revision does not match expectedRevision",
      readOnly: false,
      expectedRevision,
      currentRevision: entry.revision,
    };
  }
  return undefined;
}

function notePatchSection(markdown: string, noteMarkdown: string, insertAt: number, eol: string): string {
  const prefix = markdown.slice(0, insertAt);
  const separator = prefix.endsWith(eol) ? eol : eol.repeat(2);
  return `${separator}${renderNoteSection(noteMarkdown, eol)}`;
}

export function createBookNoteV2(input: CreateBookNoteV2Input): MarkdownV2MutationResult {
  try {
    const markdown = renderBookNoteV2(input);
    const checked = validatePatchedBookNote(markdown, input.bookId);
    if (checked.failure) return checked.failure;
    return { ok: true, action: "created", markdown };
  } catch (error) {
    return { ok: false, code: "invalid-frontmatter", message: error instanceof Error ? error.message : String(error), readOnly: false };
  }
}

export function appendMarkdownHighlightV2(
  markdown: string,
  entry: MarkdownHighlightEntryInputV2 | MarkdownHighlightEntryV2,
): MarkdownV2MutationResult {
  if (markdown === "") return { ok: false, code: "missing-bound-note", message: "an existing bound schema 2 book note is required; use createBookNoteV2 explicitly for a new file", readOnly: true };
  const parsed = parseMarkdownV2(markdown, { bookId: entry.bookId });
  if (!parsed.ok || !parsed.managedRegionUtf16 || !parsed.bookId) return firstMarkdownFailure(parsed);
  if (findEntry(parsed, entry.annotationId)) {
    return { ok: false, code: "duplicate-id", message: "annotation ID already exists in the managed region", readOnly: true };
  }
  let rendered: string;
  try {
    rendered = renderMarkdownHighlightEntryV2(entry, parsed.eol);
  } catch (error) {
    return { ok: false, code: "invalid-entry", message: error instanceof Error ? error.message : String(error), readOnly: false };
  }
  const insertionRange = { start: parsed.managedRegionUtf16.start, end: parsed.managedRegionUtf16.end };
  const insertAt = findEntryContentEnd(markdown, insertionRange);
  const prefix = markdown.slice(0, insertAt);
  const suffix = markdown.slice(insertAt);
  const leading = prefix.endsWith(parsed.eol) ? parsed.eol : parsed.eol.repeat(2);
  const trailing = suffix === "" || suffix.startsWith(parsed.eol) ? parsed.eol : parsed.eol.repeat(2);
  const next = `${prefix}${leading}${rendered}${trailing}${suffix}`;
  const checked = validatePatchedBookNote(next, entry.bookId, entry.annotationId);
  if (checked.failure) return checked.failure;
  return { ok: true, action: "created", markdown: next, revision: findEntry(checked.parsed, entry.annotationId)?.revision };
}

export const createMarkdownHighlightEntryV2 = appendMarkdownHighlightV2;

export function patchMarkdownHighlightNoteV2(
  markdown: string,
  annotationId: string,
  noteMarkdown: string,
  expectedRevision?: string,
  expectedBookId?: string,
): MarkdownV2MutationResult {
  if (!isValidAnnotationId(annotationId)) return { ok: false, code: "invalid-entry", message: "Invalid annotationId", readOnly: false };
  if (typeof noteMarkdown !== "string") return { ok: false, code: "invalid-entry", message: "noteMarkdown must be a string", readOnly: false };
  if (noteMarkdown.trim() === "") return { ok: false, code: "invalid-entry", message: "noteMarkdown must be non-empty; use remove-note for an empty note", readOnly: false };
  const parsed = parseMarkdownV2(markdown, expectedBookId ? { bookId: expectedBookId } : undefined);
  if (!parsed.ok) return firstMarkdownFailure(parsed);
  const entry = findEntry(parsed, annotationId);
  if (!entry) return { ok: false, code: "missing-entry", message: "annotation entry does not exist", readOnly: true };
  const revisionFailure = mutationWithRevision(entry, expectedRevision);
  if (revisionFailure) return revisionFailure;
  try {
    validateNoteMarkdownForRender(noteMarkdown);
  } catch (error) {
    return { ok: false, code: "ambiguous-structure", message: error instanceof Error ? error.message : String(error), readOnly: false };
  }
  const entryRange = entry.entryRangeUtf16;
  if (!entryRange) return { ok: false, code: "invalid-entry", message: "parsed entry is missing targeted patch ranges", readOnly: true };
  const contentEnd = findEntryContentEnd(markdown, entryRange);
  const eol = parsed.eol;
  if (entry.noteHeadingRangeUtf16) {
    const replacement = renderNoteSection(noteMarkdown, eol);
    const next = markdown.slice(0, entry.noteHeadingRangeUtf16.start) + replacement + markdown.slice(contentEnd);
    const checked = validatePatchedBookNote(next, entry.bookId, annotationId);
    if (checked.failure) return checked.failure;
    return { ok: true, action: "updated", markdown: next, revision: findEntry(checked.parsed, annotationId)?.revision };
  }
  const section = notePatchSection(markdown, noteMarkdown, contentEnd, eol);
  const next = markdown.slice(0, contentEnd) + section + markdown.slice(contentEnd);
  const checked = validatePatchedBookNote(next, entry.bookId, annotationId);
  if (checked.failure) return checked.failure;
  return { ok: true, action: "updated", markdown: next, revision: findEntry(checked.parsed, annotationId)?.revision };
}

export const patchMarkdownNoteV2 = patchMarkdownHighlightNoteV2;
export const patchBookNoteEntryNoteV2 = patchMarkdownHighlightNoteV2;

export function removeMarkdownHighlightNoteV2(
  markdown: string,
  annotationId: string,
  expectedRevision?: string,
  expectedBookId?: string,
): MarkdownV2MutationResult {
  const parsed = parseMarkdownV2(markdown, expectedBookId ? { bookId: expectedBookId } : undefined);
  if (!parsed.ok) return firstMarkdownFailure(parsed);
  const entry = findEntry(parsed, annotationId);
  if (!entry) return { ok: false, code: "missing-entry", message: "annotation entry does not exist", readOnly: true };
  const revisionFailure = mutationWithRevision(entry, expectedRevision);
  if (revisionFailure) return revisionFailure;
  if (!entry.noteHeadingRangeUtf16) return { ok: true, action: "unchanged", markdown, revision: entry.revision };
  if (!entry.entryRangeUtf16) return { ok: false, code: "invalid-entry", message: "parsed entry is missing targeted patch ranges", readOnly: true };
  const contentEnd = findEntryContentEnd(markdown, entry.entryRangeUtf16);
  const next = markdown.slice(0, entry.noteHeadingRangeUtf16.start) + markdown.slice(contentEnd);
  const checked = validatePatchedBookNote(next, entry.bookId, annotationId);
  if (checked.failure) return checked.failure;
  return { ok: true, action: "removed", markdown: next, revision: findEntry(checked.parsed, annotationId)?.revision };
}

export const removeMarkdownNoteV2 = removeMarkdownHighlightNoteV2;

export interface RemoveMarkdownEntryOptionsV2 {
  expectedRevision?: string;
  expectedBookId?: string;
  requireNoNote?: boolean;
}

export function removeMarkdownHighlightEntryV2(
  markdown: string,
  annotationId: string,
  options: RemoveMarkdownEntryOptionsV2 = {},
): MarkdownV2MutationResult {
  const parsed = parseMarkdownV2(markdown, options.expectedBookId ? { bookId: options.expectedBookId } : undefined);
  if (!parsed.ok) return firstMarkdownFailure(parsed);
  const entry = findEntry(parsed, annotationId);
  if (!entry) return { ok: true, action: "unchanged", markdown };
  const revisionFailure = mutationWithRevision(entry, options.expectedRevision);
  if (revisionFailure) return revisionFailure;
  if (options.requireNoNote && entry.noteMarkdown !== undefined) {
    return { ok: false, code: "note-present", message: "the entry still has a note", readOnly: false };
  }
  if (!entry.entryRangeUtf16) return { ok: false, code: "invalid-entry", message: "parsed entry is missing targeted patch ranges", readOnly: true };
  const next = markdown.slice(0, entry.entryRangeUtf16.start) + markdown.slice(findEntryContentEnd(markdown, entry.entryRangeUtf16));
  const checked = validatePatchedBookNote(next, entry.bookId);
  if (checked.failure) return checked.failure;
  return { ok: true, action: "removed", markdown: next };
}

export const removeMarkdownEntryV2 = removeMarkdownHighlightEntryV2;
export const removeBookNoteEntryV2 = removeMarkdownHighlightEntryV2;

export type HighlightStoreV2IssueCode = "invalid-store" | "invalid-record" | "higher-schema" | "invalid-record-schema" | "duplicate-id";

export interface HighlightStoreV2Issue {
  code: HighlightStoreV2IssueCode;
  path: string;
  index?: number;
  message: string;
  readOnly: boolean;
}

export interface ParsedHighlightStoreV2 {
  ok: boolean;
  readOnly: boolean;
  store: Record<string, unknown[]>;
  v2: Record<string, HighlightRecordV2[]>;
  legacy: Record<string, Record<string, unknown>[]>;
  issues: HighlightStoreV2Issue[];
}

function storeIssue(
  code: HighlightStoreV2IssueCode,
  path: string,
  message: string,
  index?: number,
  readOnly = true,
): HighlightStoreV2Issue {
  return { code, path, ...(index === undefined ? {} : { index }), message, readOnly };
}

export function parseHighlightStoreV2(source: unknown): ParsedHighlightStoreV2 {
  let value: unknown = source;
  if (typeof source === "string") {
    try {
      value = JSON.parse(source) as unknown;
    } catch {
      return { ok: false, readOnly: true, store: {}, v2: {}, legacy: {}, issues: [storeIssue("invalid-store", "", "highlight store JSON is invalid")] };
    }
  }
  if (!isObjectRecord(value)) {
    return { ok: false, readOnly: true, store: {}, v2: {}, legacy: {}, issues: [storeIssue("invalid-store", "", "highlight store must be an object")] };
  }
  const store: Record<string, unknown[]> = {};
  const v2: Record<string, HighlightRecordV2[]> = {};
  const legacy: Record<string, Record<string, unknown>[]> = {};
  const issues: HighlightStoreV2Issue[] = [];
  const seenV2Ids = new Set<string>();

  for (const [path, bucket] of Object.entries(value)) {
    if (!Array.isArray(bucket)) {
      issues.push(storeIssue("invalid-store", path, "highlight store buckets must be arrays"));
      continue;
    }
    store[path] = bucket;
    for (let index = 0; index < bucket.length; index += 1) {
      const item: unknown = bucket[index];
      if (!isObjectRecord(item)) {
        issues.push(storeIssue("invalid-record", path, "highlight records must be objects", index));
        continue;
      }
      if (item.schemaVersion === 2) {
        const validated = validateHighlightRecordV2(item);
        if (!validated.ok) {
          for (const issue of validated.issues) {
            issues.push(storeIssue("invalid-record-schema", `${path}[${index}].${issue.path}`, issue.message, index));
          }
        } else {
          const identity = JSON.stringify([path, validated.value.annotationId]);
          if (seenV2Ids.has(identity)) {
            issues.push(storeIssue("duplicate-id", `${path}[${index}].annotationId`, "annotationId appears more than once for this book", index));
          } else {
            seenV2Ids.add(identity);
            (v2[path] || (v2[path] = [])).push(validated.value);
          }
        }
        continue;
      }
      if (typeof item.schemaVersion === "number" && item.schemaVersion > 2) {
        issues.push(storeIssue("higher-schema", `${path}[${index}].schemaVersion`, "higher highlight schemas are read-only", index));
        continue;
      }
      if (typeof item.id === "string" && item.id !== "") {
        (legacy[path] || (legacy[path] = [])).push(item);
        continue;
      }
      issues.push(storeIssue("invalid-record", `${path}[${index}]`, "legacy highlight records require a non-empty id", index));
    }
  }
  return { ok: issues.length === 0, readOnly: issues.length > 0, store, v2, legacy, issues };
}

export const parseHighlightStore = parseHighlightStoreV2;

export function serializeHighlightStoreV2(source: Record<string, unknown[]>): string {
  const parsed = parseHighlightStoreV2(source);
  if (!parsed.ok) {
    const issue = parsed.issues[0];
    throw new Error(`Read-only or invalid highlight store: ${issue?.message ?? "invalid store"}`);
  }
  return JSON.stringify(parsed.store, null, 2);
}

export const serializeHighlightStore = serializeHighlightStoreV2;

const ANCHOR_IDENTITY_FIELDS = [
  "kind", "version", "format", "spineHref", "elementId", "start", "end", "exact", "prefix", "suffix", "normalization", "contentFingerprint", "fallbackProgress",
] as const;

export function equivalentHighlightAnchor(left: unknown, right: unknown): boolean {
  if (!isObjectRecord(left) || !isObjectRecord(right)) return false;
  return ANCHOR_IDENTITY_FIELDS.every((field) => JSON.stringify(left[field]) === JSON.stringify(right[field]));
}

export function equivalentHighlightRequest(
  left: Pick<HighlightRecordV2, "bookId" | "anchor">,
  right: Pick<HighlightRecordV2, "bookId" | "anchor">,
): boolean {
  return left.bookId === right.bookId && equivalentHighlightAnchor(left.anchor, right.anchor);
}
