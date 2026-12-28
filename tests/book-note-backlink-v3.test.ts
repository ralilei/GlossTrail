import { describe, expect, it } from "vitest";
import { createBookNoteBacklinkV3, parseBookNoteBacklinkParamsV3, parseBookNoteBacklinkV3 } from "../src/data/book-note-backlink-v3";

const identity = { workspaceId: "workspace_A-1", bookId: "123e4567-e89b-12d3-a456-426614174000",
  annotationId: "123e4567-e89b-12d3-a456-426614174001" };
const uri = `obsidian://ob-ebook-open?workspace=${encodeURIComponent(identity.workspaceId)}` +
  `&book=${encodeURIComponent(identity.bookId)}&annotation=${encodeURIComponent(identity.annotationId)}`;

const params = { action: "ob-ebook-open", workspace: identity.workspaceId, book: identity.bookId, annotation: identity.annotationId };

describe("V3 protocol callback identity", () => {
  it("keeps selection positions scoped, unambiguous and separate from managed Note links", () => {
    const hash = "a".repeat(64), position = hash + ".0.6.10";
    const target = { action: params.action, workspace: params.workspace, book: params.book, position };
    const parse = (value: unknown) => parseBookNoteBacklinkParamsV3(value, identity.workspaceId);
    expect(parse(target)).toMatchObject({ ok: true, value: { position: { sha256: hash, section: 0, start: 6, end: 10 } } });
    for (const suffix of [".-1.6.10", ".01.6.10", ".1.10.10", ".1.11.10", ".0.1.2/3", ".0.1.2000000000"]) {
      expect(parse({ ...target, position: hash + suffix }).ok).toBe(false);
    }
    expect(parse({ ...params, position }).ok).toBe(false);
    expect(parse({ ...target, workspace: "other" }).ok).toBe(false);
    expect(parseBookNoteBacklinkV3(uri.replace(/annotation=.*/, "position=" + position), identity).ok).toBe(false);
  });

  it("accepts exactly the decoded callback identities in the active workspace", () => {
    expect(parseBookNoteBacklinkParamsV3(params, identity.workspaceId)).toEqual({ ok: true, value: identity });
    const result = parseBookNoteBacklinkParamsV3(params, identity.workspaceId);
    if (!result.ok) throw new Error(result.reason);
    result.value.bookId = "caller-mutation";
    expect(params.book).toBe(identity.bookId);
  });

  it.each([
    null, [], {}, { ...params, action: "other-reader" }, { ...params, action: undefined },
    { ...params, workspace: "foreign-workspace" }, { ...params, book: "../file.epub" },
    { ...params, book: identity.bookId.toUpperCase() }, { ...params, annotation: "annotation-1" },
    { ...params, annotation: "" }, { ...params, book: `%31${identity.bookId.slice(1)}` },
    { ...params, workspace: "%77orkspace_A-1" }, { ...params, annotation: [identity.annotationId] },
    { ...params, vault: "foreign" }, { ...params, path: "notes/file.md" },
    { ...params, command: "run" }, { ...params, unknown: "value" },
    Object.assign(Object.create({ inherited: true }), params),
  ])("rejects incomplete, foreign or ambiguous callback %j", (invalid) => {
    expect(parseBookNoteBacklinkParamsV3(invalid, identity.workspaceId)).toMatchObject({ ok: false, code: "invalid" });
  });

  it("rejects getters without invoking them and rejects invalid marker identity", () => {
    let reads = 0;
    const invalid = { ...params };
    Object.defineProperty(invalid, "workspace", { enumerable: true, get: () => { reads++; return identity.workspaceId; } });
    expect(parseBookNoteBacklinkParamsV3(invalid, identity.workspaceId)).toMatchObject({ ok: false });
    expect(reads).toBe(0);
    expect(parseBookNoteBacklinkParamsV3(params, "../workspace")).toMatchObject({ ok: false });
  });
});

describe("V3 same-workspace backlink codec", () => {
  it("generates only the three encoded identities and checks the active scope", () => {
    expect(createBookNoteBacklinkV3(identity)).toEqual({ ok: true, value: uri });
    expect(parseBookNoteBacklinkV3(uri, identity)).toEqual({ ok: true, value: identity });
    const encoded = (text: string) => Array.from(text, (character) => `%${character.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
    const allEncoded = `obsidian://ob-ebook-open?workspace=${encoded(identity.workspaceId)}&book=${encoded(identity.bookId)}&annotation=${encoded(identity.annotationId)}`;
    expect(parseBookNoteBacklinkV3(allEncoded, identity)).toEqual({ ok: true, value: identity });
    expect(parseBookNoteBacklinkV3(`obsidian://ob-ebook-open?annotation=${identity.annotationId}&workspace=${identity.workspaceId}&book=${identity.bookId}`, identity).ok).toBe(true);
  });

  it.each([
    uri.replace(identity.workspaceId, "foreign-workspace"),
    uri.replace(identity.bookId, identity.annotationId),
    uri.replace(identity.annotationId, identity.bookId),
    `${uri}&workspace=${identity.workspaceId}`,
    `${uri}&book=${identity.bookId}`,
    `${uri}&annotation=${identity.annotationId}`,
    `${uri}&vault=other`, `${uri}&path=notes.md`, `${uri}&command=run`, `${uri}&unknown=1`,
    `${uri}&`, `${uri}#fragment`, `${uri}#`,
    uri.replace("ob-ebook-open?", "ob-ebook-open/?"),
    uri.replace("ob-ebook-open?", "user@ob-ebook-open?"),
    uri.replace("ob-ebook-open?", "ob-ebook-open:80?"),
    uri.replace("obsidian:", "https:"),
    uri.replace("workspace=", "%77orkspace="),
    uri.replace(identity.workspaceId, "%"),
    uri.replace(identity.workspaceId, "%FF"),
    uri.replace(identity.workspaceId, "workspace+A-1"),
    uri.replace(identity.workspaceId, `${identity.workspaceId}%26vault%3Dother`),
    uri.replace("&annotation=" + identity.annotationId, ""),
    uri.replace(identity.workspaceId, `${identity.workspaceId}\n`),
  ])("rejects unsafe or ambiguous URI %j", (invalid) => {
    expect(parseBookNoteBacklinkV3(invalid, identity)).toMatchObject({ ok: false, code: "invalid" });
  });

  it.each([
    { ...identity, workspaceId: "../workspace" }, { ...identity, workspaceId: "" },
    { ...identity, workspaceId: "a".repeat(129) }, { ...identity, workspaceId: "工作区" },
    { ...identity, bookId: "book-1" }, { ...identity, annotationId: "annotation-1" },
    { ...identity, bookId: identity.bookId.toUpperCase() },
  ])("rejects invalid expected/generator identity %j", (invalid) => {
    expect(createBookNoteBacklinkV3(invalid)).toMatchObject({ ok: false });
    expect(parseBookNoteBacklinkV3(uri, invalid)).toMatchObject({ ok: false });
  });
});
