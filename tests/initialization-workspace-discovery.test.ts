import { describe, expect, it, vi } from "vitest";
import {
  foreignWorkspaceLibraryPath, indexedWorkspaceEvidenceRoots, workspaceEvidenceRoots,
} from "../src/initialization-workspace-discovery";

describe("INIT RF-04 read-only workspace evidence policy", () => {
  it("recognizes canonical marker and publication roles, but not a loose file, a technical copy or the empty default envelope", () => {
    const roots = workspaceEvidenceRoots([
      "Books/QA/workspace/workspace.json",
      "Books/Between Sync/workspace/books/00000000-1111-4222-8333-444444444444.json",
      "Books/Shell Only/workspace/books", "Books/Shell Only/workspace/states",
      "Partial/workspace/books", "Partial/library/Old.epub",
      "Research/workspace/books", "Research/workspace/books/catalog.json", "Research/library/Ordinary.epub",
      "People/Old/workspace/artifacts/ob-ebook-empty-00000000-1111-4222-8333-444444444444/bootstrap.json",
      "ob-ebook/workspace/books", "ob-ebook/workspace/states",
      "GlossTrail/workspace/books", "GlossTrail/workspace/states",
      "Other/library/same-layout.epub", "Other/workspace/books/personal.md",
      "Config/subdir/workspace/workspace.json", "Other/.git/workspace/workspace.json", ".trash/workspace/workspace.json",
      "Books/QA/workspace/artifacts/ob-ebook-empty-staged/workspace/workspace.json",
      "Books/../unsafe/workspace/workspace.json",
    ], "Config");
    expect(roots).toEqual(["Books/Between Sync", "Books/QA", "Books/Shell Only", "Partial", "People/Old"]);
    expect(foreignWorkspaceLibraryPath("Books/QA/library/old.epub", "Books/Active", roots)).toBe(true);
    expect(foreignWorkspaceLibraryPath("BOOKS/qa/LIBRARY/old.epub", "Books/Active", roots)).toBe(true);
    expect(foreignWorkspaceLibraryPath("Books/QA/library/current.epub", "Books/QA", roots)).toBe(false);
    expect(foreignWorkspaceLibraryPath("Books/QA/inbox/new.epub", "Books/Active", roots)).toBe(false);
    expect(foreignWorkspaceLibraryPath("Other/library/same-layout.epub", "Books/Active", roots)).toBe(false);
    expect(foreignWorkspaceLibraryPath("Books/qa/library/twin.epub", "Books/QA", [...roots, "Books/qa"])).toBe(true);
    expect(foreignWorkspaceLibraryPath("Books/QA/library/current.epub", "Books/QA", [...roots, "Books/qa"])).toBe(false);
  });

  it("requires an indexed empty workspace folder and sibling originals under one root", () => {
    expect(indexedWorkspaceEvidenceRoots({ getAllLoadedFiles: () => [
      { path: "Books/QA/workspace", children: [] }, { path: "Books/QA/library/Old.epub" }, { path: "Inbox/Loose.epub" },
      { path: "Project/workspace", children: [{ path: "Project/workspace/design.md" }] }, { path: "Project/library/Ordinary.epub" },
      { path: "FolderOnly/workspace", children: [] }, { path: "EpubOnly/library/Other.epub" },
      { path: "WorkspaceFile/workspace" }, { path: "WorkspaceFile/library/Ordinary.epub" },
    ] })).toEqual(["Books/QA"]);
  });

  it("distinguishes an unreadable index from no evidence, using the public loaded index when available", () => {
    const getFiles = vi.fn(() => []);
    expect(indexedWorkspaceEvidenceRoots({ getAllLoadedFiles: () => [], getFiles })).toEqual([]);
    expect(getFiles).not.toHaveBeenCalled();
    expect(() => indexedWorkspaceEvidenceRoots({ getAllLoadedFiles: () => { throw new Error("index offline"); }, getFiles })).toThrow("index offline");
    expect(getFiles).not.toHaveBeenCalled();
    expect(indexedWorkspaceEvidenceRoots({ getRoot: () => ({ children: [{ path: "QA", children: [
      { path: "QA/workspace", children: [{ path: "QA/workspace/books" }, { path: "QA/workspace/states" }] },
    ] }] }) })).toEqual(["QA"]);
  });

  it("rejects a repeated SDK tree object instead of trusting a partially traversed index", () => {
    const repeated = { path: "Books/QA/workspace", children: [] };
    const root = { children: [repeated, repeated, { path: "Books/QA/library/Present.epub" }] };
    const getFiles = vi.fn(() => []);
    expect(() => indexedWorkspaceEvidenceRoots({ getRoot: () => root, getFiles })).toThrow("workspace-index-incomplete");
    expect(getFiles).not.toHaveBeenCalled();
  });
});
