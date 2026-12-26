import ts from "typescript";
import { expect, it } from "vitest";
import store from "../src/data/workspace-store.ts?raw";
import notes from "../src/data/book-notes-adapter-v3.ts?raw";
import highlights from "../src/data/ordinary-highlight-execution.ts?raw";
import epub from "../src/data/import-checkpoint.ts?raw";
import assets from "../src/data/asset-import.ts?raw";
import recordImport from "../src/data/library-record-import.ts?raw";
import rename from "../src/data/book-note-rename.ts?raw";
import restore from "../src/data/desktop-book-source-restore.ts?raw";
import backupRestore from "../src/data/backup-restore.ts?raw";

// Complement the disk tests: these migrated producers may still verify canonical data and
// perform domain-specific conditional writes, but not quietly reintroduce a raw staging writer.
const scopes = [
  { name: "State first publication", source: store, method: "putStateJson" },
  { name: "single EPUB", source: store, method: "stageSource" },
  { name: "BookNotes", source: notes }, { name: "ordinary highlight", source: highlights },
  { name: "checkpointed EPUB import", source: epub }, { name: "P1 asset import", source: assets },
  { name: "reading-record import", source: recordImport },
  ...["validateOrInitialize", "publishWorkspaceInitialization", "continueWorkspaceInitialization", "finishWorkspaceInitialization",
    "prepareWorkspaceRecovery", "stageWorkspaceRecovery", "activateWorkspaceRecovery", "finishWorkspaceRecovery"].map(method => ({ name: method, source: store, method })),
  { name: "restore copy, activation, continuation and selected process retirement", source: backupRestore },
];
const rawOperations = new Set(["mkdir", "create", "write", "delete", "rename", "retireWorkingCopy", "removeSettledWorkingCopy",
  "cleanupTemporaryRoot", "removeEmptyTemporaryDirectory", "prepareCompletedAssetImportArtifacts", "captureBootstrapPublicationWitness",
  "removeCompletedRestoreArtifacts", "captureRestoreCleanupSelection"]);
it.each(scopes)("$name keeps raw artifact mutations inside the managed role interface", scope => {
  const ast = ts.createSourceFile("producer.ts", scope.source, ts.ScriptTarget.Latest, true);
  const violations: string[] = []; let found = false;
  function walk(node: ts.Node, within: boolean) {
    if (ts.isMethodDeclaration(node) && node.name.getText(ast) === scope.method) within = true;
    if (within) {
      found = true;
      if (ts.isPropertyAccessExpression(node) && !ts.isTypeOfExpression(node.parent) && rawOperations.has(node.name.text) && /(?:^|\.)vault$/.test(node.expression.getText(ast))) {
        violations.push(node.getText(ast));
      }
      if (ts.isCallExpression(node) && ["describeArtifacts", "retireSettledWorkingCopy"].includes(node.expression.getText(ast))) violations.push(node.expression.getText(ast));
    }
    ts.forEachChild(node, child => walk(child, within));
  }
  walk(ast, !scope.method);
  expect(found).toBe(true); expect(violations).toEqual([]);
});

// The rename producer still creates the new *canonical* claim; desktop restoration still
// creates the formal target on mobile. Only the private slot names belong to these managers.
it.each([
  { name: "old Note path claim", source: rename, privateLayout: /ob-ebook-staging-|\.internalArtifactRoot\(|vault\.mkdir\(/ },
  { name: "source restore copy", source: restore, privateLayout: /ob-ebook-source-recovery-|-probe\.bin|\.cleanupTemporaryRoot\(/ },
])("$name does not allocate its own technical paths", ({ source, privateLayout }) => {
  expect(source).not.toMatch(privateLayout);
});
