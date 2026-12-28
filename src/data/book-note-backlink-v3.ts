import { isJsonObject, isStableId } from "./contracts";
import { invalidNote, NOTE_UUID, type NoteOutcome } from "./book-notes-v3-markdown";

export interface BookNoteBacklinkIdentityV3 {
  workspaceId: string;
  bookId: string;
  annotationId: string;
}

type BacklinkBook = Pick<BookNoteBacklinkIdentityV3, "workspaceId" | "bookId">;

function validBook(identity: { workspaceId: unknown; bookId: unknown }): identity is BacklinkBook {
  return isStableId(identity.workspaceId) && typeof identity.bookId === "string" && NOTE_UUID.test(identity.bookId);
}

interface QuotePosition {
  sha256: string;
  section: number;
  start: number;
  end: number;
}
type QuoteBacklink = { workspaceId: string; bookId: string; position: QuotePosition };
type ReaderBacklink = BookNoteBacklinkIdentityV3 | QuoteBacklink;

// A copied selection has no annotation. Bind its UTF-16 range to one edition.
const POSITION = /^([a-f0-9]{64})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;

function decodePosition(encoded: unknown): QuotePosition | null {
  const match = typeof encoded === "string" && POSITION.exec(encoded);
  if (!match) return null;
  const [, sha256, section, start, end] = match;
  return +start < +end ? { sha256, section: +section, start: +start, end: +end } : null;
}

function createBacklink(
  identity: BacklinkBook,
  key: "annotation" | "position",
  value: string,
  validDestination: boolean,
): NoteOutcome<string> {
  if (!validBook(identity) || !validDestination) return invalidNote("invalid backlink identity");
  const { workspaceId, bookId } = identity;
  // Stable IDs, UUIDs and positions have only URI-unreserved characters.
  return { ok: true, value: `obsidian://ob-ebook-open?workspace=${workspaceId}&book=${bookId}&${key}=${value}` };
}

export function createQuoteBacklinkV3(identity: QuoteBacklink): NoteOutcome<string> {
  const { sha256, section, start, end } = identity.position;
  const position = `${sha256}.${section}.${start}.${end}`;
  return createBacklink(identity, "position", position, Boolean(decodePosition(position)));
}

export function createBookNoteBacklinkV3(identity: BookNoteBacklinkIdentityV3): NoteOutcome<string> {
  return createBacklink(identity, "annotation", identity.annotationId, NOTE_UUID.test(identity.annotationId));
}

/** Validate the already-decoded public Obsidian callback; never decode identities a second time. */
export function parseBookNoteBacklinkParamsV3(params: unknown, expectedWorkspaceId?: string): NoteOutcome<ReaderBacklink> {
  const badParams = () => invalidNote("invalid same-workspace backlink parameters");
  if (!isJsonObject(params)) return badParams();
  const { action, workspace, book, annotation, position } = params;
  const identity = { workspaceId: workspace, bookId: book };
  if (action !== "ob-ebook-open" || !validBook(identity)
    || identity.workspaceId !== (expectedWorkspaceId ?? identity.workspaceId)) return badParams();
  const destination = Object.hasOwn(params, "position") ? "position" : "annotation";
  const allowed = new Set(["action", "workspace", "book", destination]);
  if (Object.keys(params).some(key => !allowed.has(key))) return badParams();
  if (destination === "position") {
    const decoded = decodePosition(position);
    return decoded ? { ok: true, value: { ...identity, position: decoded } } : badParams();
  }
  return typeof annotation === "string" && NOTE_UUID.test(annotation)
    ? { ok: true, value: { ...identity, annotationId: annotation } } : badParams();
}

/** Recovery evidence only: a validated literal URI and its exact encoded workspace value span. */
export function inspectBookNoteBacklinkV3(uri: string): NoteOutcome<BookNoteBacklinkIdentityV3 & { workspaceStart: number; workspaceEnd: number }> {
  // Check the literal grammar before decoding to avoid normalizing paths,
  // authority fields, fragments, and userinfo.
  const match = /^obsidian:\/\/ob-ebook-open\?([^\s#]+)$/.exec(uri);
  if (!match) return invalidNote("invalid recovery backlink URI");
  const fields = match[1].split("&");
  const values = new Map<string, string>();
  let offset = uri.length - match[1].length;
  let workspaceStart = -1;
  let workspaceEnd = -1;
  try {
    for (const field of fields) {
      const fieldMatch = /^(workspace|book|annotation)=([^=]*)$/.exec(field);
      if (!fieldMatch) return invalidNote("malformed recovery backlink");
      const [, key, encoded] = fieldMatch;
      if (values.has(key)) return invalidNote("duplicate recovery backlink parameter");
      values.set(key, decodeURIComponent(encoded));
      if (key === "workspace") {
        workspaceStart = offset + key.length + 1;
        workspaceEnd = offset + field.length;
      }
      offset += field.length + 1;
    }
  } catch {
    return invalidNote("invalid recovery backlink encoding");
  }
  const identity: BookNoteBacklinkIdentityV3 = {
    workspaceId: values.get("workspace")!,
    bookId: values.get("book")!,
    annotationId: values.get("annotation")!,
  };
  if (!validBook(identity) || !NOTE_UUID.test(identity.annotationId)) return invalidNote("invalid recovery backlink identity");
  return { ok: true, value: { ...identity, workspaceStart, workspaceEnd } };
}

export function parseBookNoteBacklinkV3(uri: string, expected: BookNoteBacklinkIdentityV3): NoteOutcome<BookNoteBacklinkIdentityV3> {
  const parsed = inspectBookNoteBacklinkV3(uri);
  if (!parsed.ok) return parsed;
  const { workspaceId, bookId, annotationId } = parsed.value;
  if (workspaceId !== expected.workspaceId || bookId !== expected.bookId || annotationId !== expected.annotationId) {
    return invalidNote("backlink identity does not match the active workspace and unit");
  }
  return { ok: true, value: { workspaceId, bookId, annotationId } };
}
