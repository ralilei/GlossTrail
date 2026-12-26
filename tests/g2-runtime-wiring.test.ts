import { combinedRuntimeSource as mainSource, v3LibraryViewSource, v3LibrarySource } from "./helpers/runtime-sources";
import { describe, expect, it } from "vitest";
import type { VaultAdapter, PlatformAdapter } from "../src/data/adapter-contracts";
import { createG2CompositionInput } from "../src/data/g2-runtime";
import { createV3Runtime } from "../src/data/v3-runtime";

const vault = {} as VaultAdapter;
const platform = { kind: "desktop", subscribeLifecycle: () => () => undefined } as PlatformAdapter;

describe("G2 runtime composition", () => {
  it("wires only EPUB, with inert notes and unsupported writes", async () => {
    const input = createG2CompositionInput(vault, platform);
    expect(input.publicationAdapters.map((adapter) => adapter.format)).toEqual(["epub"]);
    const result = createV3Runtime("g2-test", { v3DataEnabled: true }, input);
    expect(result.ok).toBe(true);
    if (!result.ok || !result.value.enabled) return;
    const app = result.value.application;
    expect(app.platformAdapter).toBe(platform);
    expect((await app.bookNotes.load("book-1", { operationId: "g2-test", generation: 0, signal: new AbortController().signal })))
      .toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(result.value.application.publicationService).toBeDefined();
  });

  it("branches before legacy library scanning when enabled", () => {
    expect(mainSource).toContain("const startup = this._v3Startup = startG2AfterLayoutReady(app.workspace, async () => {");
    expect(mainSource).toContain("await this._initializeV3RuntimeBoundary();");
    expect(mainSource).toContain("if (plugin._v3Startup) await plugin._v3Startup;");
    expect(mainSource).toContain("isSupportedBookFilePath(fileName.trim())");
    expect(mainSource).toContain("const controller = this._g2Controller, service = this._g2Service;");
    expect(mainSource).toContain('const result = await service.listBooks(g2Context("g2-list", controller.signal));');
    expect(mainSource).toContain("searchSortG2LibraryBooks(books, ui.input.value, getIntlLocale())");
    expect(mainSource).toMatch(/if \(this\.settings\.v3DataEnabled === true\) \{\s*const startup = this\._v3Startup = startG2AfterLayoutReady/);
    const capturedRoot = mainSource.search(/const targetRoot = bindingAuthorization\?\.targetRoot \|\| \(recoveryCompletion \? artifactWorkspaceRoot\(recoveryCompletion.stageRoot\) : null\)\s*\|\| binding.root \|\| \(enabled && binding.kind === "unbound" \? unboundLibraryRoot\(this.app.vault\) : DEFAULT_WORKSPACE_ROOT\);/);
    expect(mainSource).toContain("createV3CompositionInput(runtimeWorkspaceVault(plugin.app, targetRoot)");
    expect(mainSource).toMatch(/function runtimeWorkspaceVault\(app, root\) \{\s*return new ObsidianVaultAdapter\(app\.vault,[^;]+root,\s*\{ desktopApp: Platform.isDesktopApp, FileSystemAdapter, CapacitorAdapter \}, file => app\.fileManager\.promptForDeletion\(file\)\)/);
    const adapterWithCapturedRoot = mainSource.indexOf("createV3CompositionInput(runtimeWorkspaceVault(this.app, targetRoot), {");
    expect(capturedRoot).toBeGreaterThanOrEqual(0);
    expect(adapterWithCapturedRoot).toBeGreaterThan(capturedRoot);
    const libraryView = `${v3LibraryViewSource}\n${v3LibrarySource}`;
    expect(libraryView).toContain("openG2Library?.()");
    expect(libraryView).not.toContain("LibraryModal");
    expect(mainSource).not.toContain("createG2CompositionInput(new ObsidianVaultAdapter(");
  });

  it("uses stable book identities for V3 Library cards", () => {
    expect(mainSource).toContain('card.setAttribute("data-obe-book-id", book.bookId)');
    expect(mainSource).toContain("this.plugin.openReaderForBook(book.bookId)");
  });

  it("aborts and propagates the G2 Library lifetime signal", () => {
    expect(mainSource).toMatch(/this\._g2Controller\?\.abort\(\);\s*this\._g2Controller = null;/);
    expect(mainSource).toContain('importG2LibraryFile(file, service, g2Context("g2-import", signal), verifyCandidateSource ? authorizeDispatch : scope.current, fromCandidate)');
    expect(mainSource).toContain('resumeG2LibraryImport(choice, fileName, bytes, service, g2Context("g2-import-resume", signal), fromCandidate)');
    expect(mainSource).toContain("g2Context(\"g2-duplicate-choices\", signal)");
    expect(mainSource).toContain("retryG2LibrarySeparateCopy(");
    expect(mainSource).toContain("if (signal.aborted || this._g2Closed) return;");
  });
});
