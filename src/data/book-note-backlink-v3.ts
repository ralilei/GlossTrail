import { isJsonObject, isStableId } from "./contracts";
import { invalidNote, NOTE_UUID, type NoteOutcome } from "./book-notes-v3-markdown";

export interface BookNoteBacklinkIdentityV3 {
  workspaceId: string;
  bookId: string;
  annotationId: string;
}

function validIdentity(identity: BookNoteBacklinkIdentityV3): boolean {
  return (
    isStableId(identity.workspaceId) &&
    NOTE_UUID.test(identity.bookId) &&
    NOTE_UUID.test(identity.annotationId)
  );
}

/** Same active marker scope only; none of these identities is interpreted as a path or command. */
export function createBookNoteBacklinkV3(identity: BookNoteBacklinkIdentityV3): NoteOutcome<string> {
  if (!validIdentity(identity)) {
    return invalidNote("invalid backlink identity");
  }
  return {
    ok: true,
    value:
      `obsidian://ob-ebook-open?workspace=${encodeURIComponent(identity.workspaceId)}` +
      `&book=${encodeURIComponent(identity.bookId)}` +
      `&annotation=${encodeURIComponent(identity.annotationId)}`,
  };
}

/** Validate the already-decoded public Obsidian callback; never decode identities a second time. */
export function parseBookNoteBacklinkParamsV3(params: unknown, expectedWorkspaceId: string): NoteOutcome<BookNoteBacklinkIdentityV3> {
  const badParams = () => invalidNote("invalid same-workspace backlink parameters");
  if (!isStableId(expectedWorkspaceId) || !isJsonObject(params)) return badParams();
  const allowed = new Set(["action", "workspace", "book", "annotation"]);
  if (Object.keys(params).some(key => !allowed.has(key))) return badParams();
  if (params.action !== "ob-ebook-open" || params.workspace !== expectedWorkspaceId) return badParams();
  if (typeof params.book !== "string" || !NOTE_UUID.test(params.book)) return badParams();
  if (typeof params.annotation !== "string" || !NOTE_UUID.test(params.annotation)) return badParams();
  return {
    ok: true,
    value: { workspaceId: expectedWorkspaceId, bookId: params.book, annotationId: params.annotation },
  };
}

/** Recovery evidence only: a validated literal URI and its exact encoded workspace value span. */
export function inspectBookNoteBacklinkV3(uri: string): NoteOutcome<BookNoteBacklinkIdentityV3 & { workspaceStart: number; workspaceEnd: number }> {
  const prefix = "obsidian://ob-ebook-open?";
  if (!uri.startsWith(prefix)) return invalidNote("invalid recovery backlink URI");
  const fields = uri.slice(prefix.length).split("&");
  const allowed = new Set(["workspace", "book", "annotation"]);
  const values = new Map<string, string>();
  let offset = prefix.length;
  let workspaceStart = -1;
  let workspaceEnd = -1;
  try {
    for (const field of fields) {
      const parts = field.split("=");
      if (parts.length !== 2 || !allowed.has(parts[0]) || values.has(parts[0])) {
        return invalidNote("ambiguous recovery backlink");
      }
      values.set(parts[0], decodeURIComponent(parts[1]));
      if (parts[0] === "workspace") {
        workspaceStart = offset + parts[0].length + 1;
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
  const parsed = parseBookNoteBacklinkV3(uri, identity);
  if (!parsed.ok || workspaceStart < 0) return invalidNote("invalid recovery backlink identity");
  return { ok: true, value: { ...identity, workspaceStart, workspaceEnd } };
}

export function parseBookNoteBacklinkV3(uri: string, expected: BookNoteBacklinkIdentityV3): NoteOutcome<BookNoteBacklinkIdentityV3> {
  if (!validIdentity(expected)) return invalidNote("invalid expected backlink identity");
  // A literal authority/query grammar avoids URL normalization of userinfo, paths, or fragments.
  const match = /^obsidian:\/\/ob-ebook-open\?([^\s#]+)$/.exec(uri);
  if (!match) return invalidNote("invalid same-workspace backlink URI");
  const allowed = new Set(["workspace", "book", "annotation"]);
  const values = new Map<string, string>();
  for (const field of match[1].split("&")) {
    const parts = field.split("=");
    if (parts.length !== 2 || !allowed.has(parts[0]) || values.has(parts[0])) {
      return invalidNote("unknown, duplicate, or malformed backlink parameter");
    }
    try {
      values.set(parts[0], decodeURIComponent(parts[1]));
    } catch {
      return invalidNote("invalid backlink parameter encoding");
    }
  }
  if (
    values.size !== 3 || values.get("workspace") !== expected.workspaceId ||
    values.get("book") !== expected.bookId || values.get("annotation") !== expected.annotationId
  ) {
    return invalidNote("backlink identity does not match the active workspace and unit");
  }
  return { ok: true, value: { ...expected } };
}
