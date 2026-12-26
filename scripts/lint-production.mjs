import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { productionLintInputs } from "./lint-inputs.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const normalize = (path) => relative(root, resolve(root, path)).split(sep).join("/");
const files = await productionLintInputs(root);
const eslint = new ESLint({ cwd: root, globInputPaths: false });
const digest = createHash("sha256");
for (const name of files) {
  if (await eslint.isPathIgnored(name)) throw new Error("Ignored lint input " + name);
  digest.update(name).update("\0").update(createHash("sha256").update(await readFile(resolve(root, name))).digest());
}
const results = await eslint.lintFiles(files);
const actual = results.map((item) => normalize(item.filePath)).sort();
if (JSON.stringify(files) !== JSON.stringify(actual)) throw new Error("Incomplete ESLint file set");

const json = process.argv.includes("--json");
const report = {
  files,
  inputsSha256: digest.digest("hex"),
  errors: results.reduce((total, result) => total + result.errorCount, 0),
  warnings: results.reduce((total, result) => total + result.warningCount, 0),
  diagnostics: results.flatMap(({ filePath, messages }) => messages.map(({ line, column, ruleId, severity, message }) =>
    ({ file: normalize(filePath), line, column, ruleId, severity, message }))),
};
if (json) {
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} else {
  const formatter = await eslint.loadFormatter("stylish");
  process.stdout.write((await formatter.format(results)) + "\n");
  process.stdout.write("ESLint checked " + files.length + " inputs, SHA-256 " + report.inputsSha256 + "\n");
}
if (report.errors) process.exitCode = 1;
