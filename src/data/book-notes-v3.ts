/* The V3 note wire is byte-oriented: do not normalize line endings before hashing or patching. */
import { equalBytes } from "./source-bytes";
import {
  NOTE_UUID as UUID, NOTE_ENTRY_HASH as ENTRY_HASH, invalidNote as invalid,
  notePhysicalLines as linesOf, noteFenceMask, noteUtf8Decoder, spliceNoteBytes,
  type NotePhysicalLine as Line, type NoteOutcome as Outcome,
} from "./book-notes-v3-markdown";

const MARKER = /^<!-- ob-ebook:annotation:(start|end) annotationId="([0-9a-f-]+)" -->$/;
const MARKER_PREFIX = /^\s*<!--\s*ob-ebook:annotation\b/;

export interface NoteUnitV3 {
  annotationId: string;
  /** Byte offsets; end is exclusive and includes the end marker's actual EOL, if any. */
  start: number;
  end: number;
  entryHash: string;
}

export interface ParsedBookNoteV3 {
  bookId: string;
  units: readonly NoteUnitV3[];
}

function frontmatter(lines: readonly { text: string }[], expectedBookId?: string): Outcome<{ bookId: string; bodyStart: number }> {
  if ((expectedBookId !== undefined && !UUID.test(expectedBookId)) || lines[0]?.text !== "---") {
    return invalid("missing frontmatter or invalid expected bookId");
  }
  const fields = Object.create(null) as Record<string, string>;
  let closing = -1;
  for (let index = 1; index < lines.length; index++) {
    const text = lines[index].text;
    if (text === "---") {
      closing = index;
      break;
    }
    const match = /^(kind|schemaVersion|bookId): (.+)$/.exec(text);
    if (!match || Object.prototype.hasOwnProperty.call(fields, match[1])) {
      return invalid("malformed or duplicate frontmatter field");
    }
    fields[match[1]] = match[2];
  }
  const bookId = fields.bookId;
  if (closing < 0 || fields.kind !== "ob-ebook-markdown-book-note" || fields.schemaVersion !== "1" ||
      !bookId || !UUID.test(bookId)) {
    return invalid("invalid V3 frontmatter");
  }
  if (expectedBookId !== undefined && bookId !== expectedBookId) return invalid("bookId mismatch");
  return { ok: true, value: { bookId, bodyStart: closing + 1 } };
}

/** Read only header lines while still rejecting invalid UTF-8 anywhere in the byte snapshot. */
function identityHeaderLines(source: string): { text: string }[] {
  const lines: { text: string }[] = [];
  let start = 0;
  for (let index = 0; index < source.length; index++) {
    const code = source.charCodeAt(index);
    if (code !== 10 && code !== 13) continue;
    const text = source.slice(start, index);
    lines.push({ text });
    if (lines.length > 1 && text === "---") return lines;
    if (code === 13 && source.charCodeAt(index + 1) === 10) index++;
    start = index + 1;
  }
  if (start < source.length) lines.push({ text: source.slice(start) });
  return lines;
}

/** Read the existing strict header, never infer orphan-note ownership from its filename. */
export function inspectBookNoteIdentityV3(bytes: Uint8Array): Outcome<{ bookId: string }> {
  let source: string;
  try { source = noteUtf8Decoder.decode(bytes); }
  catch { return invalid("document is not valid UTF-8"); }
  const header = frontmatter(identityHeaderLines(source));
  return header.ok ? { ok: true, value: { bookId: header.value.bookId } } : header;
}

interface Boundary { annotationId: string; start: number; end: number }

function boundaries(lines: readonly Line[], bodyStart: number, fenced: ReadonlySet<number>): Outcome<Boundary[]> {
  const found: Boundary[] = [];
  const seen = new Set<string>();
  let open: { annotationId: string; start: number } | null = null;
  for (let index = bodyStart; index < lines.length; index++) {
    const line = lines[index];
    if (fenced.has(index)) continue;
    // A second V3 header outside a fence makes document ownership ambiguous.
    if (line.text === "---" && lines[index + 4]?.text === "---") {
      const fields = lines.slice(index + 1, index + 4).map((item) => item.text);
      if (fields.includes("kind: ob-ebook-markdown-book-note") &&
          fields.some((field) => field.startsWith("schemaVersion:")) &&
          fields.some((field) => field.startsWith("bookId:"))) return invalid("duplicate V3 frontmatter");
    }
    const marker = MARKER.exec(line.text);
    if (!marker) {
      if (MARKER_PREFIX.test(line.text)) return invalid("malformed annotation marker");
      continue;
    }
    const [, kind, annotationId] = marker;
    if (!UUID.test(annotationId)) return invalid("noncanonical annotationId");
    if (kind === "start") {
      if (open || seen.has(annotationId)) return invalid("nested or duplicate annotation marker");
      open = { annotationId, start: line.start };
      seen.add(annotationId);
      continue;
    }
    if (!open || open.annotationId !== annotationId) return invalid("unpaired or mismatched end marker");
    found.push({ annotationId, start: open.start, end: line.end });
    open = null;
  }
  if (open) return invalid("missing end marker");
  return { ok: true, value: found };
}

const entryHashConcurrency = 16;
const hexBytes = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));

async function entryHash(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let text = "sha256:";
  for (const byte of new Uint8Array(digest)) text += hexBytes[byte];
  return text;
}

/** Shared wire and physical-Markdown context for semantic parsing of the same snapshot. */
export interface ParsedBookNoteV3Document {
  parsed: ParsedBookNoteV3;
  snapshot: Uint8Array;
  lines: readonly Line[];
  bodyStart: number;
  fenced: ReadonlySet<number>;
  byteIdenticalUnits?: ReadonlySet<string>;
}

type EntryDigest = { bytes: Uint8Array; entryHash: string };
const maxDigestCacheBytes = 2 * 1024 * 1024;

/** Scope digest reuse to one plan. Each parse still validates the complete document. */
export function createBookNoteV3PatchParser(): typeof parseBookNoteV3Document {
  let previous = new Map<string, EntryDigest>();
  return async (bytes, expectedBookId, environment) => {
    const current = new Map<string, EntryDigest>();
    const cache = bytes.byteLength <= maxDigestCacheBytes ? { previous, current } : undefined;
    const result = await parseBookNoteWire(bytes, expectedBookId, environment, cache);
    if (result.ok) previous = current;
    return result;
  };
}

/** Parse only the frozen V3 identity/boundary wire, against an explicit BookDocument bookId. */
export function parseBookNoteV3Document(
  bytes: Uint8Array, expectedBookId: string, environment: Record<string, unknown>,
): Promise<Outcome<ParsedBookNoteV3Document>> {
  return parseBookNoteWire(bytes, expectedBookId, environment);
}

async function parseBookNoteWire(
  bytes: Uint8Array, expectedBookId: string, environment: Record<string, unknown>,
  cache?: { previous: ReadonlyMap<string, EntryDigest>; current: Map<string, EntryDigest> },
): Promise<Outcome<ParsedBookNoteV3Document>> {
  if (!UUID.test(expectedBookId)) return invalid("invalid expected bookId");
  // Snapshot mutable caller memory before asynchronous hashing to keep offsets and hashes coherent.
  const snapshot = new Uint8Array(bytes);
  const physical = linesOf(snapshot);
  if (!physical.ok) return physical;
  const lines = physical.value;
  const heading = frontmatter(lines, expectedBookId);
  if (!heading.ok) return heading;
  const { bodyStart } = heading.value;
  // Pass this same fence parse and reference environment to semantic inspection.
  const fenced = noteFenceMask(lines, bodyStart, environment);
  const parsedBoundaries = boundaries(lines, bodyStart, fenced);
  if (!parsedBoundaries.ok) return parsedBoundaries;
  const units: NoteUnitV3[] = [];
  const boundariesToHash = parsedBoundaries.value;
  const byteIdenticalUnits = cache ? new Set<string>() : undefined;
  for (let offset = 0; offset < boundariesToHash.length; offset += entryHashConcurrency) {
    const chunk = boundariesToHash.slice(offset, offset + entryHashConcurrency);
    const ranges = chunk.map(boundary => snapshot.subarray(boundary.start, boundary.end));
    const reused = chunk.map((boundary, index) => {
      const saved = cache?.previous.get(boundary.annotationId);
      return saved && equalBytes(saved.bytes, ranges[index]) ? saved : undefined;
    });
    // Hash only changed bytes. Observe asynchronous errors and append results
    // in document order, even when some entries reuse the prior digest.
    const pending = ranges.flatMap((range, index) => reused[index] ? [] : [entryHash(range)]);
    const hashes = pending.length ? await Promise.allSettled(pending) : [];
    let nextHash = 0;
    for (let index = 0; index < chunk.length; index++) {
      const boundary = chunk[index];
      const saved = reused[index];
      if (saved) {
        cache!.current.set(boundary.annotationId, saved);
        byteIdenticalUnits!.add(boundary.annotationId);
        units.push({ ...boundary, entryHash: saved.entryHash });
        continue;
      }
      const hash = hashes[nextHash++];
      if (hash.status === "rejected") throw hash.reason;
      // Copy just this unit so a cache hit never retains a prior document.
      cache?.current.set(boundary.annotationId, { bytes: ranges[index].slice(), entryHash: hash.value });
      units.push({ ...boundary, entryHash: hash.value });
    }
  }
  return {
    ok: true,
    value: { parsed: { bookId: expectedBookId, units }, snapshot, lines, bodyStart, fenced, byteIdenticalUnits },
  };
}

export async function parseBookNoteV3(bytes: Uint8Array, expectedBookId: string): Promise<Outcome<ParsedBookNoteV3>> {
  const document = await parseBookNoteV3Document(bytes, expectedBookId, {});
  return document.ok ? { ok: true, value: document.value.parsed } : document;
}

/** Replace precisely one previously hashed unit; the caller owns read/write revision protection. */
export async function patchBookNoteUnitV3(
  bytes: Uint8Array,
  bookId: string,
  annotationId: string,
  expectedEntryHash: string,
  replacement: Uint8Array,
): Promise<Outcome<Uint8Array>> {
  if (!UUID.test(annotationId) || !ENTRY_HASH.test(expectedEntryHash)) return invalid("invalid target identity or hash");
  const snapshot = new Uint8Array(bytes);
  const replacementSnapshot = new Uint8Array(replacement);
  const parsed = await parseBookNoteV3(snapshot, bookId);
  if (!parsed.ok) return parsed;
  const unit = parsed.value.units.find((item) => item.annotationId === annotationId);
  if (!unit) return { ok: false, code: "conflict", reason: "target unit missing" };
  if (unit.entryHash !== expectedEntryHash) return { ok: false, code: "conflict", reason: "target unit changed" };

  const replacementLines = linesOf(replacementSnapshot);
  if (!replacementLines.ok) return replacementLines;
  const replacementFenced = noteFenceMask(replacementLines.value, 0);
  const replacementMarkers = boundaries(replacementLines.value, 0, replacementFenced);
  if (!replacementMarkers.ok || replacementMarkers.value.length !== 1 ||
      replacementMarkers.value[0].annotationId !== annotationId || replacementMarkers.value[0].start !== 0 ||
      replacementMarkers.value[0].end !== replacementSnapshot.length) return invalid("replacement is not exactly the target unit");

  const patched = spliceNoteBytes(snapshot, unit.start, unit.end, replacementSnapshot);
  // A missing replacement EOL can join a non-target line or absorb its EOL into the target.
  const checked = await parseBookNoteV3(patched, bookId);
  if (!checked.ok) return invalid("patch produces an invalid note");
  const target = checked.value.units.find((item) => item.annotationId === annotationId);
  if (!target || target.start !== unit.start || target.end !== unit.start + replacementSnapshot.length ||
      checked.value.units.length !== parsed.value.units.length) {
    return invalid("patch changes unit boundaries or non-target entries");
  }
  const delta = replacementSnapshot.length - (unit.end - unit.start);
  const checkedById = new Map(checked.value.units.map(candidate => [candidate.annotationId, candidate]));
  for (const previous of parsed.value.units) {
    if (previous.annotationId === annotationId) continue;
    const next = checkedById.get(previous.annotationId);
    const shift = previous.start >= unit.end ? delta : 0;
    if (!next || next.entryHash !== previous.entryHash || next.start !== previous.start + shift ||
        next.end !== previous.end + shift) {
      return invalid("patch changes unit boundaries or non-target entries");
    }
  }
  return { ok: true, value: patched };
}
