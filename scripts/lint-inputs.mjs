import { readdir } from "node:fs/promises";
import { join, sep } from "node:path";

export async function productionLintInputs(root) {
  const sourceFile = /\.(?:[cm]?[jt]sx?)$/i;
  const trees = new Set(["src", "scripts", "preview"]);
  const files = [];
  async function collect(directory) {
    const entries = await readdir(join(root, directory), { withFileTypes: true });
    for (const entry of entries) {
      const path = join(directory, entry.name).split(sep).join("/");
      const included = directory || trees.has(entry.name) || sourceFile.test(path) || path === "manifest.json" || path === "LICENSE";
      if (!included) continue;
      if (entry.isSymbolicLink()) throw new Error("Unexpected link in lint scope " + path);
      if (entry.isDirectory()) {
        if (directory || trees.has(entry.name)) await collect(path);
      } else if (entry.isFile() && (sourceFile.test(path) || path === "manifest.json" || path === "LICENSE") && path !== "main.js") {
        files.push(path);
      }
    }
  }
  await collect("");
  for (const required of ["manifest.json", "LICENSE", "src/main.ts", "esbuild.config.mjs", "eslint.config.mjs", "vitest.config.mjs",
    "scripts/package-dist.mjs", "scripts/lint-inputs.mjs", "scripts/lint-production.mjs", "scripts/distribution-notices.mjs",
    "scripts/package-identity.mjs", "scripts/verification-source.mjs", "preview/server.mjs"]) {
    if (!files.includes(required)) throw new Error("Missing lint input " + required);
  }
  return files.sort();
}
