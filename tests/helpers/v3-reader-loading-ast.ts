import ts from "typescript";
import { combinedRuntimeSource as mainSource } from "./runtime-sources";
import { createReaderLoadingUi, READER_LOADING_SLOW_MESSAGE } from "../../src/reader-loading";
import { veil } from "../../src/reader-layout/viewport";
import { isStableId } from "../../src/data/contracts";

const mainFile = ts.createSourceFile("main.js", mainSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const names = [
  "publishV3ReaderRoute",
  "beginV3OrdinaryLeafRoute",
  "settleV3OrdinaryLeafRoute",
  "retireV3ReaderRoute",
  "v3ReaderSources",
  "captureV3ReaderSourceRetirement",
  "retireV3ReaderSources",
  "v3OrdinaryOpeningIsCancelled",
  "v3IntentIsCurrent",
  "releaseV3ReaderHostSurface",
  "disposeV3ReaderUi",
  "disposeV3ReaderReflowVeil",
  "beginV3ReaderReflowVeil",
  "disposeV3ReaderLoading",
  "v3ReaderLoadingIsCurrent",
  "trackV3ReaderLoadingLayout",
  "beginV3ReaderLoading",
  "adoptV3ReaderLoading",
  "showV3ReaderLoadingCover",
  "failV3ReaderLoading",
  "settleV3ReaderLoadingTask",
  "retryV3ReaderLoading",
  "finishV3ReaderLoading",
  "confirmV3SavedReaderLibrary",
  "verifiedV3ReaderWorkspaceId",
  "canResumeV3Backlink",
  "startV3ReaderHost",
  "cancelV3ProjectionRefresh",
] as const;

function functionSource(name: string): string {
  const declaration = mainFile.statements.find((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === name);
  if (!declaration) throw new Error(`missing source function ${name}`);
  return declaration.getText(mainFile);
}

function variableSource(name: string): string {
  for (const statement of mainFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const declaration = statement.declarationList.declarations.find((item) => item.name.getText(mainFile) === name);
    if (declaration) return `const ${declaration.getText(mainFile)};`;
  }
  throw new Error(`missing source variable ${name}`);
}

/** Real AST source for the loading lifecycle and its production intent fence. */
export function v3ReaderLoadingAstSources(existingFunctions: readonly string[] = []): string {
  const existing = new Set(existingFunctions);
  const variables = ["V3_READER_HOST_SURFACES", "SAVED_READER_WORKSPACE_UNAVAILABLE"];
  return [...variables.filter((name) => !existing.has(name)).map(variableSource),
    ...names.filter((name) => !existing.has(name)).map(functionSource)].join("\n");
}

/** Production dependencies used by the extracted lifecycle; tests control only host/runtime boundaries. */
export const realV3ReaderLoadingBindings = {
  createReaderLoadingUi,
  READER_LOADING_SLOW_MESSAGE,
  isStableId,
  veil,
};

/** Obsidian's document window DOM factories used by the real loading presentation. */
export function readerLoadingSdkDom(document: Document) {
  return {
    createDiv(className = "") {
      const element = document.createElement("div");
      if (className) element.className = className;
      return element;
    },
    createSpan() { return document.createElement("span"); },
    createEl(tag: string) { return document.createElement(tag); },
  };
}
