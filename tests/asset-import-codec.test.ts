import { describe, expect, it } from "vitest";
import {
  captureAssetImportRequest, captureAssetImportCommitRequest, decodeAssetImportIntent, decodeAssetImportResult,
  encodeAssetImportIntent, encodeAssetImportResult, type AssetImportIntent, type AssetImportResult,
} from "../src/data/asset-import";
const encoder = new TextEncoder(), decoder = new TextDecoder();
const operationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", bookId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const root = "ob-ebook-backup-cccccccc-cccc-4ccc-8ccc-cccccccccccc", sha = "1".repeat(64);
const encode = (value: unknown) => encoder.encode(JSON.stringify(value));
function intent(): AssetImportIntent {
  return { kind: "ob-ebook-asset-import-intent", schemaVersion: 1, operationId, bookId,
    source: { workspaceId: "source", backupId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", profile: "workspace", bookRevision: 12, manifestSha256: sha, packagePath: root,
      members: [
        { role: "marker", path: "workspace/workspace.json", bytes: 100, sha256: sha },
        { role: "book", path: `workspace/books/${bookId}.json`, bytes: 1000, sha256: sha },
        { role: "state", path: `workspace/states/${bookId}.json`, bytes: 90, sha256: sha },
      ] },
    target: { workspaceId: "target", markerSha256: sha, sourceMode: "missing", noteMode: "absent", outputs: [
      { role: "state", targetPath: `ob-ebook/workspace/states/${bookId}.json`, bytes: 90, sha256: sha },
      { role: "book", targetPath: `ob-ebook/workspace/books/${bookId}.json`, bytes: 1000, sha256: sha },
    ] } };
}
function result(): AssetImportResult {
  return { kind: "ob-ebook-asset-import-result", schemaVersion: 1, operationId, bookId, intentSha256: sha, outcome: "published", observedAt: "2026-10-30T00:00:00.000Z" };
}

describe("P1 bounded records and request capture", () => {
  it("round-trips two independent new kinds and both persistent outcomes", () => {
    expect(decodeAssetImportIntent(encodeAssetImportIntent(intent()))).toEqual(intent());
    for (const outcome of ["published", "not-published"] as const) {
      const r = { ...result(), outcome };
      expect(decodeAssetImportResult(encodeAssetImportResult(r))).toEqual(r);
    }
  });
  it.each([
    ["unknown field", (v: any) => { v.authority = true; }],
    ["old kind", (v: any) => { v.kind = "ob-ebook-import"; }],
    ["future version", (v: any) => { v.schemaVersion = 2; }],
    ["uppercase operation", (v: any) => { v.operationId = operationId.toUpperCase(); }],
    ["duplicate role", (v: any) => { v.source.members.push(v.source.members[0]); }],
    ["role ordering", (v: any) => { v.source.members.reverse(); }],
    ["legacy manifest kind as role", (v: any) => { v.source.members[1].role = "workspace"; }],
    ["another book path", (v: any) => { v.target.outputs[1].targetPath = `ob-ebook/workspace/books/${operationId}.json`; }],
    ["escape path", (v: any) => { v.source.members[1].path = "../workspace/books/x.json"; }],
    ["wrong profile mode", (v: any) => { v.target.sourceMode = "included"; }],
    ["absent note with output", (v: any) => { v.target.outputs.splice(0, 0, { role: "note", targetPath: "ob-ebook/notes/a.md", bytes: 1, sha256: sha }); }],
    ["unsafe integer", (v: any) => { v.source.bookRevision = Number.MAX_SAFE_INTEGER + 1; }],
    ["negative byte size", (v: any) => { v.target.outputs[1].bytes = -1; }],
    ["uppercase hash", (v: any) => { v.source.manifestSha256 = "A".repeat(64); }],
    ["nested extra field", (v: any) => { v.source.members[0].body = "not permitted"; }],
  ] as const)("rejects %s", (_name, mutate) => {
    const dto = intent(); mutate(dto);
    expect(decodeAssetImportIntent(encode(dto))).toBeUndefined();
  });
  it("rejects duplicate JSON keys, whitespace, non-fixed ordering, BOM, invalid UTF-8 and oversized records", () => {
    const bytes = encodeAssetImportIntent(intent()), text = decoder.decode(bytes);
    const reordered = Object.fromEntries(Object.entries(intent()).reverse());
    for (const input of [
      encoder.encode(text.replace('{"kind":', '{"bookId":"ignored-duplicate","kind":')),
      encoder.encode(`${text}\n`), encode(reordered), new Uint8Array([239, 187, 191, ...bytes]),
      new Uint8Array([0xff, 0xfe]), new Uint8Array(64 * 1024 + 1),
    ]) expect(decodeAssetImportIntent(input)).toBeUndefined();
  });
  it("never accepts unknown as a persisted result, unbound hash syntax or extra error body", () => {
    expect(decodeAssetImportResult(encode({ ...result(), outcome: "unknown" }))).toBeUndefined();
    expect(decodeAssetImportResult(encode({ ...result(), intentSha256: `sha256:${sha}` }))).toBeUndefined();
    expect(decodeAssetImportResult(encode({ ...result(), error: "unbounded" }))).toBeUndefined();
  });
  it("captures independent DTOs and rejects untrusted request shape without evaluating getters", () => {
    const request = { root, bookId }, captured = captureAssetImportRequest(request);
    request.root = "changed";
    expect(captured).toEqual({ root, bookId });
    const commit = { root, bookId, token: sha };
    expect(captureAssetImportCommitRequest(commit)).toEqual(commit);
    let accessed = false;
    const getter = { root, get bookId() { accessed = true; return bookId; } };
    for (const input of [getter, Object.create({ root, bookId }), { root, bookId, scope: "all" },
      { root: "ob-ebook", bookId }, { root, bookId, [Symbol("extra")]: true }]) expect(captureAssetImportRequest(input)).toBeUndefined();
    expect(accessed).toBe(false);
    expect(captureAssetImportCommitRequest({ ...commit, token: "A".repeat(64) })).toBeUndefined();
  });
  it("copies null-prototype confirmation data but rejects hidden authority fields", () => {
    const commit = Object.assign(Object.create(null), { root, bookId, token: sha, readingStatePolicy: "from-backup" });
    const captured = captureAssetImportCommitRequest(commit);
    expect(captured).toEqual({ root, bookId, token: sha, readingStatePolicy: "from-backup" });
    commit.token = "2".repeat(64);
    expect(captured?.token).toBe(sha);
    Object.defineProperty(commit, "token", { enumerable: false });
    expect(captureAssetImportCommitRequest(commit)).toBeUndefined();
  });
});
