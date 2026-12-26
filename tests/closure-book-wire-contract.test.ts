import { expect, it } from "vitest";
import { inspectBookNoteBacklinkV3, parseBookNoteBacklinkParamsV3 } from "../src/data/book-note-backlink-v3";
import { parseBookNoteV3, patchBookNoteUnitV3 } from "../src/data/book-notes-v3";

const bookId = "123e4567-e89b-12d3-a456-426614174000";
const annotationId = "123e4567-e89b-12d3-a456-426614174001";
const utf8 = (text: string) => new TextEncoder().encode(text);

it("keeps the original book-identity and replacement-boundary error distinctions", async () => {
  const header = `---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${bookId}\n---\n`;
  const marker = (kind: "start" | "end") => `<!-- ob-ebook:annotation:${kind} annotationId="${annotationId}" -->\n`;
  const existing = utf8(header + marker("start") + "old\n" + marker("end"));
  const parsed = await parseBookNoteV3(existing, bookId);
  if (!parsed.ok) throw new Error(parsed.reason);
  const hash = parsed.value.units[0].entryHash;
  const replacement = utf8(marker("start") + "new\n");
  expect(await patchBookNoteUnitV3(existing, "wrong-id", annotationId, hash, replacement)).toEqual({
    ok: false, code: "invalid", reason: "invalid expected bookId",
  });
  expect(await patchBookNoteUnitV3(existing, bookId, annotationId, hash, replacement)).toEqual({
    ok: false, code: "invalid", reason: "replacement is not exactly the target unit",
  });
  expect(await patchBookNoteUnitV3(existing, bookId, annotationId, hash, new Uint8Array([0xff]))).toEqual({
    ok: false, code: "invalid", reason: "document is not valid UTF-8",
  });
});

it("reports the raw recovery workspace span without granting decoded callback scope", () => {
  const workspaceId = "workspace_A-1";
  const encoded = "%77orkspace%5fA-1";
  const prefix = `obsidian://ob-ebook-open?annotation=${annotationId}&workspace=`;
  const uri = `${prefix}${encoded}&book=${bookId}`;
  const inspected = inspectBookNoteBacklinkV3(uri);
  expect(inspected).toEqual({ ok: true, value: {
    workspaceId, bookId, annotationId, workspaceStart: prefix.length, workspaceEnd: prefix.length + encoded.length,
  } });
  if (!inspected.ok) throw new Error(inspected.reason);
  expect(uri.slice(inspected.value.workspaceStart, inspected.value.workspaceEnd)).toBe(encoded);
  expect(inspectBookNoteBacklinkV3(uri.replace(encoded, encodeURIComponent(encoded)))).toMatchObject({ ok: false });
  expect(parseBookNoteBacklinkParamsV3({ action: "ob-ebook-open", workspace: encoded, book: bookId, annotation: annotationId }, workspaceId)).toMatchObject({ ok: false });
});
