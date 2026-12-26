import { isJsonObject, isSafeRelativePath, isStableId } from "./contracts";

export interface BookNoteOwnershipFile { path: string; bytes: Uint8Array }

export function isBookNoteOwnershipLeaf(name: string): boolean {
  return /^(?:[a-z0-9_-]{1,128}\.note-book|[0-9a-f]{64}\.note-owner)$/.test(name);
}

/** The folded key reserves a collision slot; the wire claim keeps the exact path. */
export function bookNoteOwnershipKey(notePath: string): string {
  if (isSafeRelativePath(notePath) && notePath.startsWith("notes/")) {
    const basename = notePath.slice("notes/".length);
    if (basename.length > 3 && !basename.includes("/") && !basename.includes(":") && basename.endsWith(".md")) {
      return notePath.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
    }
  }
  throw new Error("invalid BookNotes ownership path");
}

export async function bookNoteOwnershipFiles(
  workspaceId: string,
  bookId: string,
  notePath: string,
): Promise<readonly [BookNoteOwnershipFile, BookNoteOwnershipFile]> {
  if (!isStableId(workspaceId) || !isStableId(bookId)) {
    throw new Error("invalid BookNotes ownership identity");
  }
  const key = bookNoteOwnershipKey(notePath);
  const encoder = new TextEncoder();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(key)));
  const hash = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  const bytes = encoder.encode(JSON.stringify({
    kind: "ob-ebook-book-note-ownership",
    version: 1,
    workspaceId,
    bookId,
    notePath,
  }) + "\n");
  // The shared collision slot must be reserved before the owning book's slot.
  return [
    { path: `workspace/books/${hash}.note-owner`, bytes },
    { path: `workspace/books/${bookId.toLowerCase()}.note-book`, bytes },
  ] as const;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export async function decodeBookNoteOwnershipClaim(
  path: string,
  bytes: Uint8Array,
): Promise<{ workspaceId: string; bookId: string; notePath: string } | undefined> {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!isJsonObject(value)) return undefined;
    const { workspaceId, bookId, notePath } = value;
    if (!isStableId(workspaceId) || !isStableId(bookId) || typeof notePath !== "string") return undefined;
    const files = await bookNoteOwnershipFiles(workspaceId, bookId, notePath);
    for (const file of files) {
      if (file.path === path && sameBytes(file.bytes, bytes)) return { workspaceId, bookId, notePath };
    }
  } catch { /* A malformed claim is not ownership evidence. */ }
  return undefined;
}
