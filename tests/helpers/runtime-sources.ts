import ts from "typescript";
import mainRaw from "../../src/main.ts?raw";
import v3LibraryViewRaw from "../../src/library-view/v3-library-view.ts?raw";
import layoutPaginatorRaw from "../../src/reader-layout/paginator.ts?raw";
import layoutPreferencesRaw from "../../src/reader-layout/preferences.ts?raw";
import layoutViewportRaw from "../../src/reader-layout/viewport.ts?raw";
import actionsIndexRaw from "../../src/reader-actions/index.ts?raw";
import actionsDialogsRaw from "../../src/reader-actions/dialogs.ts?raw";
import actionsPanelsRaw from "../../src/reader-actions/panels.ts?raw";
import actionsPrimitivesRaw from "../../src/reader-actions/primitives.ts?raw";
import actionsV3BridgeRaw from "../../src/reader-actions/v3-bridge.ts?raw";
import hostV3Raw from "../../src/reader-host/v3-hosts.ts?raw";
import v3PluginRaw from "../../src/v3-plugin-orchestration.js?raw";
import v3LibraryRaw from "../../src/v3-library-orchestration.js?raw";
import v3ReaderRaw from "../../src/v3-reader-orchestration.js?raw";
import v3ReaderViewRaw from "../../src/v3-reader-view.js?raw";

export interface RuntimeSourceEntry {
  readonly path: string;
  readonly source: string;
}

const EXPORT_DECL_PREFIX = /^export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm;
const EXPORT_ONLY_LINE = /^export\s*(?:\{[^}]*\}|\*\s+from\s+["'][^"']+["']|default\s+[^;]+;?)\s*$/gm;

/** Transpile clean-room TS source into plain ES2022 JS so legacy AST sandboxes can parse and evaluate fragments. */
function transpileRuntimeTs(raw: string): string {
  return ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
}

/** Strip module export wrappers so AST-extracted declarations can be evaluated via `Function()`. */
export function stripRuntimeExports(source: string): string {
  return source
    .replace(EXPORT_DECL_PREFIX, "")
    .replace(EXPORT_ONLY_LINE, "");
}

export const mainSource = stripRuntimeExports(transpileRuntimeTs(mainRaw));
export const v3LibraryViewSource = stripRuntimeExports(transpileRuntimeTs(v3LibraryViewRaw));
export const cleanroomLayoutSource = [
  transpileRuntimeTs(layoutPreferencesRaw),
  transpileRuntimeTs(layoutViewportRaw),
  transpileRuntimeTs(layoutPaginatorRaw),
].map(stripRuntimeExports).join("\n");
export const cleanroomActionsSource = [
  transpileRuntimeTs(actionsPrimitivesRaw),
  transpileRuntimeTs(actionsDialogsRaw),
  transpileRuntimeTs(actionsPanelsRaw),
  transpileRuntimeTs(actionsIndexRaw),
  transpileRuntimeTs(actionsV3BridgeRaw),
].map(stripRuntimeExports).join("\n");
export const cleanroomHostSource = stripRuntimeExports(transpileRuntimeTs(hostV3Raw));
export const v3PluginSource = stripRuntimeExports(v3PluginRaw);
export const v3LibrarySource = stripRuntimeExports(v3LibraryRaw);
export const v3ReaderSource = stripRuntimeExports(v3ReaderRaw);
export const v3ReaderViewSource = stripRuntimeExports(v3ReaderViewRaw);

export const RUNTIME_SOURCE_FILES: ReadonlyArray<RuntimeSourceEntry> = Object.freeze([
  { path: "src/main.ts", source: mainRaw },
  { path: "src/library-view/v3-library-view.ts", source: v3LibraryViewRaw },
  { path: "src/reader-layout/preferences.ts", source: layoutPreferencesRaw },
  { path: "src/reader-layout/viewport.ts", source: layoutViewportRaw },
  { path: "src/reader-layout/paginator.ts", source: layoutPaginatorRaw },
  { path: "src/reader-actions/primitives.ts", source: actionsPrimitivesRaw },
  { path: "src/reader-actions/dialogs.ts", source: actionsDialogsRaw },
  { path: "src/reader-actions/panels.ts", source: actionsPanelsRaw },
  { path: "src/reader-actions/index.ts", source: actionsIndexRaw },
  { path: "src/reader-actions/v3-bridge.ts", source: actionsV3BridgeRaw },
  { path: "src/reader-host/v3-hosts.ts", source: hostV3Raw },
  { path: "src/v3-plugin-orchestration.js", source: v3PluginRaw },
  { path: "src/v3-library-orchestration.js", source: v3LibraryRaw },
  { path: "src/v3-reader-orchestration.js", source: v3ReaderRaw },
  { path: "src/v3-reader-view.js", source: v3ReaderViewRaw },
]);

export const v3OrchestrationSource = [
  v3PluginSource,
  v3LibrarySource,
  v3ReaderSource,
  v3ReaderViewSource,
].join("\n");

export const cleanroomRuntimeSource = [
  cleanroomLayoutSource,
  cleanroomActionsSource,
  cleanroomHostSource,
  v3LibraryViewSource,
  mainSource,
].join("\n");

export const combinedRuntimeSource = [
  cleanroomLayoutSource,
  cleanroomActionsSource,
  v3ReaderSource,
  cleanroomHostSource,
  v3ReaderViewSource,
  v3LibrarySource,
  v3LibraryViewSource,
  v3PluginSource,
  mainSource,
].join("\n");

export function parseRuntimeSourceFile(
  source: string = combinedRuntimeSource,
  fileName = "runtime.js",
): ts.SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

const CLASS_NAME_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ReadingLibraryPlugin: ["GlossTrailPlugin", "ReadingLibraryPlugin"],
  GlossTrailPlugin: ["GlossTrailPlugin", "ReadingLibraryPlugin"],
  LibraryView: ["V3LibraryView", "LibraryView"],
  V3LibraryView: ["V3LibraryView", "LibraryView"],
  ReaderView: ["V3DesktopReaderBase", "ReaderView"],
  V3DesktopReaderBase: ["V3DesktopReaderBase", "ReaderView"],
  ReaderModal: ["V3MobileReaderModal", "ReaderModal"],
  V3MobileReaderModal: ["V3MobileReaderModal", "ReaderModal"],
  ReaderNoteEditor: ["V3NoteEditor", "ReaderNoteEditor"],
  V3NoteEditor: ["V3NoteEditor", "ReaderNoteEditor"],
  HighlightCommentModal: ["V3HighlightCommentModal", "HighlightCommentModal"],
  V3HighlightCommentModal: ["V3HighlightCommentModal", "HighlightCommentModal"],
});

const DELEGATED_METHOD_OBJECTS: Readonly<Record<string, string>> = Object.freeze({
  ReadingLibraryPlugin: "v3PluginMethods",
  GlossTrailPlugin: "v3PluginMethods",
  LibraryView: "v3LibraryMethods",
  V3LibraryView: "v3LibraryMethods",
});

/** Find either a class declaration or class expression by name (with clean-room class aliases). */
export function findRuntimeClass(
  file: ts.SourceFile,
  className: string,
): ts.ClassDeclaration | ts.ClassExpression {
  const candidates = new Set(CLASS_NAME_ALIASES[className] ?? [className]);
  let found: ts.ClassDeclaration | ts.ClassExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isClassDeclaration(node) && node.name && candidates.has(node.name.text)) {
      found = node;
      return;
    }
    if (
      ts.isClassExpression(node)
      && ((node.name && candidates.has(node.name.text))
        || (ts.isVariableDeclaration(node.parent) && candidates.has(node.parent.name.getText(file))))
    ) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!found) throw new Error(`Missing runtime class ${className}`);
  return found;
}

/** Find a method on a class declaration/expression, falling back to its V3 method map if split. */
export function findRuntimeClassMethod(
  file: ts.SourceFile,
  className: string,
  methodName: string,
): ts.MethodDeclaration | undefined {
  const candidates = new Set(CLASS_NAME_ALIASES[className] ?? [className]);
  let found: ts.MethodDeclaration | undefined;
  const delegatedObjectName = DELEGATED_METHOD_OBJECTS[className];
  let delegatedFound: ts.MethodDeclaration | undefined;

  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      (ts.isClassDeclaration(node) || ts.isClassExpression(node))
      && ((node.name && candidates.has(node.name.text))
        || (ts.isVariableDeclaration(node.parent) && candidates.has(node.parent.name.getText(file))))
    ) {
      const match = node.members.find(
        (item): item is ts.MethodDeclaration => ts.isMethodDeclaration(item) && item.name.getText(file) === methodName,
      );
      if (match) {
        found = match;
        return;
      }
    }
    if (
      !delegatedFound
      && delegatedObjectName
      && ts.isVariableDeclaration(node)
      && node.name.getText(file) === delegatedObjectName
      && node.initializer
      && ts.isObjectLiteralExpression(node.initializer)
    ) {
      const match = node.initializer.properties.find(
        (prop): prop is ts.MethodDeclaration => ts.isMethodDeclaration(prop) && prop.name.getText(file) === methodName,
      );
      if (match) delegatedFound = match;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found ?? delegatedFound;
}

export function extractRuntimeClassMethod(
  file: ts.SourceFile,
  className: string,
  methodName: string,
): string {
  const method = findRuntimeClassMethod(file, className, methodName);
  if (!method) throw new Error(`Missing runtime method ${className}.${methodName}`);
  return method.getText(file);
}

export function extractRuntimeFunction(file: ts.SourceFile, name: string): string {
  for (const statement of file.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) {
      return statement.getText(file);
    }
  }
  throw new Error(`Missing runtime function ${name}`);
}
