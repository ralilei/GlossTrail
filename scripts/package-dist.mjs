import { mkdir, readFile, readdir, rm, lstat, writeFile } from "node:fs/promises";
import { verifyBuildTag } from "./package-identity.mjs";
import { verifyDistributionInputs } from "./distribution-notices.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, "..");
const distDir = path.join(rootDir, "dist");
const sourceFiles = ["main.js", "manifest.json", "styles.css"];

async function existingStat(filePath) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
}

async function assertRegularFile(filePath) {
  const stat = await existingStat(filePath);
  if (!stat || !stat.isFile()) {
    throw new Error(`Expected a regular file: ${path.relative(rootDir, filePath)}`);
  }
}

async function main() {
  const distStat = await existingStat(distDir);
  if (distStat && (distStat.isSymbolicLink() || !distStat.isDirectory())) {
    throw new Error("dist must be a real directory, not a symlink or file");
  }

  await Promise.all(sourceFiles.map((file) => assertRegularFile(path.join(rootDir, file))));
  // Validate and install the same captured bytes, before clearing a previous dist.
  const trio = await Promise.all(sourceFiles.map(file => readFile(path.join(rootDir, file))));
  const [bundle, metadata, styles] = trio;
  // Check the actual attachment size before replacing an existing installation.
  const syncLimit = 5_000_000;
  if (bundle.byteLength >= syncLimit) {
    throw new Error(`main.js must be smaller than ${syncLimit} bytes for Sync Standard (got ${bundle.byteLength})`);
  }
  const manifest = JSON.parse(metadata.toString("utf8"));
  if (manifest.id !== "glosstrail" || manifest.isDesktopOnly !== false) {
    throw new Error("Expected the glosstrail manifest with mobile support");
  }

  const js = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bundle);
  verifyBuildTag(js, metadata, styles);
  verifyDistributionInputs(rootDir, js, metadata, styles);
  await rm(distDir, { recursive: true, force: true });
  await mkdir(distDir, { recursive: true });

  for (const [index, file] of sourceFiles.entries()) {
    await writeFile(path.join(distDir, file), trio[index], { flag: "wx" });
  }

  const entries = (await readdir(distDir)).sort();
  const expected = [...sourceFiles].sort();
  if (entries.length !== expected.length || entries.some((entry, index) => entry !== expected[index])) {
    throw new Error(`Unexpected dist contents: ${entries.join(", ")}`);
  }

  process.stdout.write(`dist ready: ${entries.join(", ")}\n`);
}

main().catch((error) => {
  console.error(`package-dist failed: ${error.message}`);
  process.exitCode = 1;
});
