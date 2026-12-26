import contractsSource from "../src/data/contracts.ts?raw";
import publicationContractsSource from "../src/data/publication-contracts.ts?raw";
import readerDataContractsSource from "../src/data/reader-data-contracts.ts?raw";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const DATA_MODULES = [
  { path: "src/data/contracts.ts", source: contractsSource },
  { path: "src/data/publication-contracts.ts", source: publicationContractsSource },
  { path: "src/data/reader-data-contracts.ts", source: readerDataContractsSource },
] as const;

const FORBIDDEN_MODULES = [
  "obsidian",
  "epubjs",
  "pdfjs-dist",
  "jszip",
  "localforage",
  "fs",
  "path",
  "node:fs",
  "node:path",
];

const FORBIDDEN_TYPE_NAMES = new Set([
  "TFile",
  "Vault",
  "App",
  "DOMParser",
  "HTMLElement",
  "MutationObserver",
  "Document",
  "Range",
]);

interface ParsedModule {
  path: string;
  sourceFile: ts.SourceFile;
}

function parsedModules(): ParsedModule[] {
  return DATA_MODULES.map(({ path, source }) => ({
    path,
    sourceFile: ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
  }));
}

function moduleSpecifier(node: ts.Node): string | null {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
      ? node.moduleSpecifier.text
      : null;
  }
  if (ts.isImportTypeNode(node)) {
    return ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)
      ? node.argument.literal.text
      : null;
  }
  return null;
}

function isForbiddenModule(specifier: string): boolean {
  return FORBIDDEN_MODULES.some((name) => specifier === name || specifier.startsWith(`${name}/`));
}

function collectForbiddenImports(sourceFile: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const specifier = moduleSpecifier(node);
    if (specifier && isForbiddenModule(specifier)) found.push(specifier);

    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const first = node.arguments[0];
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isDynamicImport || isRequire) && ts.isStringLiteral(first) && isForbiddenModule(first.text)) {
        found.push(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function collectForbiddenTypes(sourceFile: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && FORBIDDEN_TYPE_NAMES.has(node.text)) found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function collectUpwardImports(sourceFile: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.moduleSpecifier.text.startsWith("../")) found.push(node.moduleSpecifier.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

describe("G1 dependency boundaries", () => {
  it("keeps data contracts free of host, parser and filesystem imports", () => {
    const violations = parsedModules().flatMap(({ path, sourceFile }) =>
      collectForbiddenImports(sourceFile).map((specifier) => `${path}: ${specifier}`));
    expect(violations).toEqual([]);
  });

  it("keeps data contracts free of host-private types", () => {
    const violations = parsedModules().flatMap(({ path, sourceFile }) =>
      collectForbiddenTypes(sourceFile).map((typeName) => `${path}: ${typeName}`));
    expect(violations).toEqual([]);
  });

  it("prevents data contracts from reaching upward into application or presentation layers", () => {
    const violations = parsedModules().flatMap(({ path, sourceFile }) =>
      collectUpwardImports(sourceFile).map((specifier) => `${path}: ${specifier}`));
    expect(violations).toEqual([]);
  });
});
