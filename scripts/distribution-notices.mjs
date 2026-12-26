import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { isBuildInputPath, sha256, verifyBuildInputReceipt } from "./package-identity.mjs";

const inventoryFile = "third-party/components.json";
const sampleMaterials = [
  "river-bend-notes.txt", "provenance-v4.json", "catalog-v4.json", "cover-v4.png",
  "thumbnail-v4.png", "illustration-v4.png", "river-bend-notes-v4.epub",
].map(name => "assets/initialization-sample/" + name).concat("src/initialization-sample-resource.ts");
const fixedFiles = [
  ...sampleMaterials,
  "scripts/build-initialization-sample.mjs", "scripts/draw-initialization-sample-cover.mjs",
  "LICENSE", "NOTICE.md", "manifest.json", "styles.css", "versions.json",
  "package.json", "package-lock.json", "esbuild.config.mjs", "tsconfig.json", inventoryFile,
  "scripts/distribution-notices.mjs", "scripts/package-identity.mjs", "scripts/package-dist.mjs",
  "node_modules/esbuild/package.json", "node_modules/esbuild/lib/main.js",
];
const summary = records => sha256(JSON.stringify([...records].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
const sourceText = bytes => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

function readInput(root, file) {
  if (!isBuildInputPath(file)) throw new Error(`Invalid distribution input path: ${file}`);
  return readFileSync(join(root, file));
}

function licenseText(bytes, name) {
  const text = sourceText(bytes);
  if (!text.trim() || text.includes("*/")) throw new Error(`Empty or unsafe license text: ${name}`);
  return text;
}

export function productionToolInputs(root, esbuildVersion) {
  const lock = JSON.parse(readInput(root, "package-lock.json")).packages;
  const esbuild = JSON.parse(readInput(root, "node_modules/esbuild/package.json"));
  if (esbuild.name !== "esbuild" || esbuild.version !== esbuildVersion || lock["node_modules/esbuild"]?.version !== esbuildVersion) {
    throw new Error("Installed esbuild differs from lock");
  }
  const basename = process.platform === "win32" ? "esbuild.exe" : "bin/esbuild";
  const name = `@esbuild/${process.platform}-${process.arch}`;
  const binary = `node_modules/${name}/${basename}`;
  const binarySha256 = sha256(readInput(root, binary));
  if (lock[`node_modules/${name}`]?.version !== esbuildVersion
    || esbuild["esbuild.binaryHashes"]?.[`${name}/${basename}`] !== binarySha256) {
    throw new Error("Installed esbuild executable differs from its package integrity metadata");
  }
  const override = process.env.ESBUILD_BINARY_PATH;
  if (override && realpathSync(resolve(override)) !== realpathSync(join(root, binary))) {
    throw new Error("ESBUILD_BINARY_PATH does not select the locked production executable");
  }
  const config = readInput(root, "tsconfig.json");
  if (JSON.parse(config).extends) throw new Error("Production tsconfig extends an untracked build configuration");
  return new Map([[binary, binarySha256], ["tsconfig.json", sha256(config)]]);
}

function verifyMarkdownInputs(map, packages, read) {
  const contents = new Set();
  for (const [index, source] of map.sources.entries()) {
    const file = source.match(/^\.\.\/\.\.\/(node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (!file) continue;
    const name = file[1].slice("node_modules/".length);
    if (packages[name]?.location !== "markdown" || typeof map.sourcesContent[index] !== "string"
      || !read(source.slice(6)).equals(Buffer.from(map.sourcesContent[index]))) {
      throw new Error(`Changed markdown-it browser source: ${source}`);
    }
    contents.add(name);
  }
  if (contents.size !== Object.values(packages).filter(pin => pin.location === "markdown").length) {
    throw new Error("markdown-it browser component inventory does not match its source map");
  }
}

function verifyZipInputs(zip, source, zlib, read) {
  // The npm minified browser file bears the same JSZip release header. Its
  // readable companion exposes module boundaries and the original notices.
  const modules = new Map(Array.from(source.matchAll(/(?:\{|,)(\d+):\[function\(require,module,exports\)\{\n([\s\S]+?)\n\},\{[^\n]*?\}\]/g),
    match => [Number(match[1]), match[2]]));
  for (const helper of zip.helpers) {
    const contents = sourceText(read(helper.file)).trim();
    if (!modules.get(helper.module)?.includes(contents)) throw new Error(`Changed JSZip embedded source: ${helper.package}`);
  }
  const { pako, browserPack } = zip;
  for (const [index, [file, expected]] of Object.entries(pako.modules).entries()) {
    const body = modules.get(pako.firstModule + index);
    if (!body || sha256(body) !== expected) throw new Error(`Changed JSZip embedded pako source: ${file}`);
  }
  const prelude = source.match(/(\(function e\(t,n,r\)\{[^\n]+?\}\))\(\{1:\[function\(require,module,exports\)\{/);
  if (!prelude || sha256(prelude[1]) !== browserPack.preludeSha256) throw new Error("Changed JSZip Browserify prelude");
  if (!source.includes(zlib) || !source.includes('{"stream":undefined}')) {
    throw new Error("Changed JSZip embedded zlib notice or browser stream mapping");
  }
}

function verifyLucideInput(icon, original, consumer) {
  const paths = text => Array.from(text.matchAll(/<path d="([^"]+)"\s*\/>/g), match => match[1]);
  const iconGroup = consumer.match(/HOME_LIBRARY_DISPLAY_ICON_FALLBACK = `([^\x60]+)`/);
  const originalPaths = paths(original);
  if (!iconGroup || originalPaths.length !== 3 || !original.includes('viewBox="0 0 24 24"')
    || !iconGroup[1].includes('transform="scale(4.1666666667)"')
    || JSON.stringify(paths(iconGroup[1])) !== JSON.stringify(originalPaths)) {
    throw new Error(`Changed Lucide fallback geometry: ${icon.icon}`);
  }
  for (const attr of ['fill="none"', 'stroke="currentColor"', 'stroke-width="2"', 'stroke-linecap="round"', 'stroke-linejoin="round"']) {
    if (!original.includes(attr) || !iconGroup[1].includes(attr)) throw new Error(`Changed Lucide fallback attribute: ${attr}`);
  }
}

function verifyReaderIcons(lucide, read, pinned) {
  const { reader } = lucide;
  const consumer = sourceText(read("src/reader-actions/index.ts"));
  const literal = consumer.match(/const FALLBACK_ICONS:[^\n]+?Object\.freeze\((\{[\s\S]+?\n\})\);/);
  if (!literal || reader?.consumer !== "src/reader-actions/index.ts" || reader.icons?.length !== 2) {
    throw new Error("Incomplete Lucide reader icon inventory");
  }
  const icons = JSON.parse(literal[1]);
  const names = ["list-checks", "share"];
  if (JSON.stringify(Object.keys(icons).sort()) !== JSON.stringify(names)) {
    throw new Error("Unexpected Lucide reader fallback");
  }
  const references = [];
  for (const name of names) {
    const pin = reader.icons.find(item => item.icon === name + ".svg");
    const source = "https://github.com/lucide-icons/lucide/blob/" + lucide.commit + "/icons/" + name + ".svg";
    if (!pin || pin.source !== source || pin.svg.path !== "third-party/lucide-" + name + ".svg"
      || pin.license !== (name === "share" ? "ISC and Feather MIT" : "ISC")) {
      throw new Error("Unrecognized Lucide reader icon source " + name);
    }
    const original = sourceText(pinned(pin.svg));
    const paths = Array.from(original.matchAll(/<path d="([^"]+)"\s*\/>/g), match => match[1]);
    const expected = name === "share" ? paths.reverse()
      : [paths[3], paths[4], paths[0].replace(" 5h", " 6h"), paths[1], paths[2].replace(" 19h", " 18h")];
    if (paths.length !== (name === "share" ? 3 : 5) || JSON.stringify(expected) !== JSON.stringify(icons[name])) {
      throw new Error("Changed Lucide reader icon geometry " + name);
    }
    for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
      "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" })) {
      if (!original.includes(key + '="' + value + '"')
        || !consumer.includes('fallbackSvg.setAttribute("' + key + '", "' + value + '")')) {
        throw new Error("Changed Lucide reader fallback attribute " + key);
      }
    }
    references.push("Lucide " + pin.icon + " — " + pin.license + "\n" + source);
  }
  return references;
}

export function distributionEvidence(root, graph, loaded, toolInputs) {
  const inputHashes = new Map();
  const read = file => {
    const bytes = readInput(root, file);
    const hash = sha256(bytes);
    if ((inputHashes.has(file) && inputHashes.get(file) !== hash) || (loaded.has(file) && loaded.get(file).sha256 !== hash)
      || (toolInputs.has(file) && toolInputs.get(file) !== hash)) {
      throw new Error(`Input changed while building: ${file}`);
    }
    inputHashes.set(file, hash);
    return bytes;
  };
  const pinned = pin => {
    const bytes = read(pin.path);
    if (sha256(bytes) !== pin.sha256) throw new Error(`Review changed distribution material: ${pin.path}`);
    return bytes;
  };
  for (const file of fixedFiles) read(file);
  for (const file of toolInputs.keys()) read(file);
  const inventory = JSON.parse(read(inventoryFile));
  if (inventory.schema !== 1) throw new Error("Unsupported distribution component inventory");
  const files = Object.keys(graph.inputs);
  if (files.length !== loaded.size || !files.every(file => loaded.has(file))) {
    throw new Error("Production esbuild graph does not match the captured input files");
  }
  for (const file of files) read(file);
  const external = new Set(Object.values(graph.outputs).flatMap(output =>
    output.imports.filter(entry => entry.external).map(entry => entry.path)));
  const output = graph.outputs["main.js"];
  if (Object.keys(graph.outputs).length !== 1 || !output || external.size !== inventory.hostExternals.length
    || !inventory.hostExternals.every(name => external.has(name))) throw new Error("Production bundle external or output set changed");

  const bundledPackages = files.filter(file => file.startsWith("node_modules/")).sort();
  if (JSON.stringify(bundledPackages) !== JSON.stringify(inventory.bundles.map(pin => pin.path).sort())) {
    throw new Error("Production npm browser inputs changed; review the distribution inventory");
  }
  for (const pin of inventory.bundles) {
    pinned(pin);
    if (inventory.packages[pin.component]?.location !== "direct"
      || !pin.path.startsWith("node_modules/" + pin.component + "/")
      || !output.inputs[pin.path]?.bytesInOutput
      || loaded.get(pin.path).compiledSha256 !== (pin.transformedSha256 ?? pin.sha256)) {
      throw new Error(`Changed production browser input or conversion: ${pin.path}`);
    }
  }
  const notices = distributionNotices(inventory, read, pinned);
  return {
    notices,
    files: [...inputHashes.keys()].sort(),
    inputsSha256: summary(inputHashes),
    manifest: read("manifest.json"),
    styles: read("styles.css"),
  };
}

function distributionNotices(inventory, read, pinned) {
  const lock = JSON.parse(read("package-lock.json")).packages;
  const sections = [`Project license\n${licenseText(read("LICENSE"), "LICENSE")}`];
  const sample = inventory.sample;
  if (sample?.contentVersion !== 4 || !Array.isArray(sample.materials) || sample.materials.length !== sampleMaterials.length
    || !sampleMaterials.every((file, index) => sample.materials[index]?.path === file)) {
    throw new Error("Incomplete sample distribution inventory");
  }
  for (const material of sample.materials) pinned(material);
  sections.push(`Bundled sample, edition ${sample.contentVersion}\n${sample.source}\n${sample.location}`);
  for (const [name, pin] of Object.entries(inventory.packages)) {
    const dir = "node_modules/" + name;
    const installed = JSON.parse(read(dir + "/package.json"));
    const locked = lock[dir];
    if (installed.name !== name || installed.version !== pin.version || installed.license !== pin.license
      || !locked || ["version", "resolved", "integrity", "license"].some(key => locked[key] !== pin[key])) {
      throw new Error(`Review changed distribution dependency: ${name}`);
    }
    let text = licenseText(pinned(pin.notice), name);
    let license = pin.license;
    if (name === "jszip") {
      const gpl = text.indexOf("\nGPL version 3\n");
      if (gpl < 0) throw new Error("Missing JSZip MIT and GPL license boundary");
      text = text.slice(0, gpl);
      license = "MIT option of the upstream dual license";
    }
    sections.push(`${name}@${pin.version} — ${license}\n${text}`);
  }
  verifyMarkdownInputs(JSON.parse(pinned(inventory.markdown.sourceMap)), inventory.packages, read);
  const { zip, lucide } = inventory;
  if (Object.keys(zip.pako.modules).length !== 16 || zip.helpers.length !== 3
    || new Set(zip.helpers.map(helper => helper.module)).size !== 3
    || !zip.helpers.every(helper => inventory.packages[helper.package]?.location === "zip")) {
    throw new Error("Incomplete JSZip browser component inventory");
  }
  const zlib = licenseText(pinned(zip.pako.zlibNotice), "embedded zlib");
  verifyZipInputs(zip, sourceText(pinned(zip.reference)), zlib, read);
  verifyLucideInput(lucide, sourceText(pinned(lucide.svg)), sourceText(read(lucide.consumer)));
  sections.push(
    `pako@${zip.pako.version} in JSZip — MIT and Zlib\n${licenseText(pinned(zip.pako.notice), "embedded pako")}`,
    `Zlib notice from the JSZip browser input witness\n${zlib}`,
    `browser-pack prelude, matching ${zip.browserPack.version} — MIT\n${licenseText(pinned(zip.browserPack.notice), "browser-pack")}`,
    ...verifyReaderIcons(lucide, read, pinned),
    `Lucide ${lucide.icon} — ${lucide.license}\n${lucide.source}\n${licenseText(pinned(lucide.notice), "Lucide")}`,
  );
  return `/*! @license GlossTrail distribution notices\n${sections.join("\n\n")}\n*/\n`;
}

export function verifyDistributionInputs(root, js, manifest, styles) {
  const receipt = verifyBuildInputReceipt(js, manifest, styles, { required: true });
  if (!js.startsWith("/*! @license GlossTrail distribution notices\n")) throw new Error("Missing production distribution notices");
  if (![...fixedFiles, "src/main.ts"].every(file => receipt.files.includes(file))) {
    throw new Error("Production build input receipt is missing required material");
  }
  const hashes = new Map(receipt.files.map(file => [file, sha256(readInput(root, file))]));
  if (summary(hashes) !== receipt.inputsSha256) throw new Error("Production build inputs changed since this artifact was built");
  // Rebuild the license section from the checked files. Recomputing the two
  // public content hashes must not make a truncated notice packable.
  const read = file => {
    const bytes = readInput(root, file);
    if (hashes.get(file) !== sha256(bytes)) throw new Error("Missing or stale production notice input: " + file);
    return bytes;
  };
  const pinned = pin => {
    const bytes = read(pin.path);
    if (sha256(bytes) !== pin.sha256) throw new Error("Review changed distribution material: " + pin.path);
    return bytes;
  };
  const expected = distributionNotices(JSON.parse(read(inventoryFile)), read, pinned);
  if (!js.startsWith(expected)) throw new Error("Production distribution notices do not match the reviewed inputs");
}
