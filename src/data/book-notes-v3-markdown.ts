import MarkdownIt from "markdown-it/browser";

export type NoteFailure = { ok: false; code: "invalid" | "conflict"; reason: string };
export type NoteOutcome<T> = { ok: true; value: T } | NoteFailure;
export interface NotePhysicalLine {
  text: string;
  start: number;
  textEnd: number;
  end: number;
  eol: "" | "\n" | "\r" | "\r\n";
}

/** Parse only: HTML participates in CommonMark block grammar, but is never rendered. */
export const noteMarkdownParser = new MarkdownIt('commonmark');
/** Fence masking and reference definitions need block tokens only. */
export const noteMarkdownBlockParser = new MarkdownIt('commonmark').disable(['inline', 'text_join']);
export const noteUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const NOTE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const NOTE_ENTRY_HASH = /^sha256:[0-9a-f]{64}$/;
export function invalidNote(reason: string): NoteFailure {
  return { ok: false, code: 'invalid', reason };
}

/** Offsets refer exclusively to original UTF-8 bytes, not parser-normalized text. */
export function notePhysicalLines(bytes: Uint8Array): NoteOutcome<NotePhysicalLine[]> {
  try {
    const lines: NotePhysicalLine[] = [];
    let start = 0;
    while (start < bytes.length) {
      let textEnd = start;
      while (textEnd < bytes.length && bytes[textEnd] !== 10 && bytes[textEnd] !== 13) textEnd++;
      if (textEnd === bytes.length) {
        lines.push({ text: noteUtf8Decoder.decode(bytes.subarray(start)), start, textEnd, end: bytes.length, eol: '' });
        break;
      }
      const eol = bytes[textEnd] === 10 ? '\n' : bytes[textEnd + 1] === 10 ? '\r\n' : '\r';
      const end = textEnd + eol.length;
      lines.push({
        text: noteUtf8Decoder.decode(bytes.subarray(start, textEnd)),
        start, textEnd, end, eol,
      });
      start = end;
    }
    return { ok: true, value: lines };
  } catch {
    return invalidNote('document is not valid UTF-8');
  }
}

/** Public fence token maps are physical line ranges, including nested containers. */
export function noteFenceMask(
  lines: readonly NotePhysicalLine[],
  bodyStart: number,
  environment: Record<string, unknown> = {},
): ReadonlySet<number> {
  const source = lines.slice(bodyStart).map(line => line.text + line.eol).join('');
  const masked = new Set<number>();
  // Fences require three literal backticks or tildes. Reference definitions
  // require the literal closing label and colon. With neither there is no
  // block information to collect for marker handling or excerpt proof.
  if (!source.includes('```') && !source.includes('~~~') && !source.includes(']:')) return masked;
  for (const token of noteMarkdownBlockParser.parse(source, environment)) {
    if (token.type === 'fence' && token.map) {
      for (let i = token.map[0]; i < token.map[1]; i++) masked.add(bodyStart + i);
    }
  }
  return masked;
}

export function spliceNoteBytes(
  bytes: Uint8Array,
  start: number,
  end: number,
  replacement: Uint8Array,
): Uint8Array {
  const result = new Uint8Array(start + replacement.length + bytes.length - end);
  result.set(bytes.subarray(0, start), 0);
  result.set(replacement, start);
  result.set(bytes.subarray(end), start + replacement.length);
  return result;
}
