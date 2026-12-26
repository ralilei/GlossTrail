import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import JSZip from "jszip";

// Fixed structure for the original reader regressions. All pictures and prose
// are generated here. A few names and short labels are required by the tests.
const timestamp = new Date("2000-01-01T00:00:00Z");
const container = '<?xml version="1.0"?>'
  + '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
  + '<rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>';
const heading = '<h1 hidden="hidden"></h1>';

function escapeXml(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, 8 + data.length)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
  return chunk;
}

function gridPng(width, height, variant) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = 1 + 3 * width;
  const scanlines = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * stride + 1 + x * 3;
      const tile = ((Math.floor(x / 8) + Math.floor(y / 8)) % 2) * 72;
      scanlines[offset] = 16 + tile + variant;
      scanlines[offset + 1] = 130 + tile;
      scanlines[offset + 2] = (13 * variant + tile) % 256;
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanlines)), pngChunk("IEND", Buffer.alloc(0))]);
}

function makeBook(key, title) {
  const sections = [];
  const images = [];
  const addSection = (name, label, body, nav = true) => {
    sections.push({ name, label, body, nav });
  };
  const addImage = (name, variant, width = 96, height = 64) => {
    images.push({ name, bytes: gridPng(width, height, variant) });
    return '<img src="' + name + '.png" alt="合成方格 ' + variant + '"/>';
  };
  const write = async path => {
    const id = "urn:ob-ebook:synthetic:" + key;
    const zip = new JSZip();
    const writeEntry = (name, bytes) => zip.file(name, bytes, { date: timestamp, createFolders: false, compression: "STORE" });
    const manifest = [];
    const spine = [];
    writeEntry("mimetype", "application/epub+zip");
    writeEntry("META-INF/container.xml", container);

    for (const [index, item] of sections.entries()) {
      const file = item.name + ".xhtml";
      manifest.push('<item id="section-' + index + '" href="' + file + '" media-type="application/xhtml+xml"/>');
      spine.push('<itemref idref="section-' + index + '"/>');
      // The historical case exercises an NCX-only EPUB with a hidden heading
      // before its measurable content. Keep that compatibility input shape.
      const doc = '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" '
        + 'xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">'
        + '<head><title>' + escapeXml(item.label) + '</title></head><body>' + item.body + '</body></html>';
      writeEntry("OPS/" + file, doc);
    }
    for (const [index, image] of images.entries()) {
      const file = image.name + ".png";
      manifest.push('<item id="image-' + index + '" href="' + file + '" media-type="image/png"/>');
      writeEntry("OPS/" + file, image.bytes);
    }
    manifest.push('<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>');
    const titleXml = escapeXml(title);
    const nav = sections.filter(item => item.nav).map((item, index) => {
      const rank = index + 1;
      return '<navPoint id="nav-' + rank + '" playOrder="' + rank + '"><navLabel><text>'
        + escapeXml(item.label) + '</text></navLabel><content src="' + item.name + '.xhtml"/></navPoint>';
    });
    writeEntry("OPS/toc.ncx", '<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" '
      + 'version="2005-1"><head><meta name="dtb:uid" content="' + id + '"/></head>'
      + '<docTitle><text>' + titleXml + '</text></docTitle><navMap>' + nav.join("") + '</navMap></ncx>');
    writeEntry("OPS/content.opf", '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" '
      + 'version="2.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
      + '<dc:identifier id="id">' + id + '</dc:identifier><dc:title>' + titleXml + '</dc:title>'
      + '<dc:language>zh-CN</dc:language><meta name="cover" content="image-0"/></metadata>'
      + '<manifest>' + manifest.join("") + '</manifest><spine toc="ncx">' + spine.join("") + '</spine></package>');
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    await writeFile(path, bytes, { flag: "wx" });
    return { bytes: bytes.length, sections: sections.length, navigationEntries: nav.length,
      images: images.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  };
  return { addSection, addImage, write };
}

function notes() {
  const book = makeBook("notes-v1", "格纹标注与图示");
  const cover = book.addImage("cover-grid", 1);
  const marker = book.addImage("note-grid", 2, 16, 16);
  const diagram = book.addImage("diagram-grid", 3);
  book.addSection("cover", "封面", "<p>" + cover + "</p>");
  for (let section = 1; section <= 4; section++) {
    const figures = [];
    const notes = [];
    for (let number = 1; number <= 12; number++) {
      const order = (section - 1) * 12 + number;
      figures.push('<div style="text-align:center"><h5>分区网格 ' + order + '</h5>' + diagram
        + '<p class="tushuo">横向色块交替排列。</p><p class="tushuo">纵向每八格改变一次。</p></div>');
    }
    const refs = section <= 2 ? 24 : 23;
    for (let number = 1; number <= refs; number++) {
      const id = "note-" + number;
      const ref = number % 2 === 0 ? '<a epub:type="noteref" href="#' + id + '">' + marker + '</a>'
        : '<sup><a href="#' + id + '">' + marker + '</a></sup>';
      notes.push("<p>核对光源与坐标 " + number + " " + ref + '</p><aside epub:type="footnote" id="' + id + '">'
        + "<p>网格原点固定在这一章。</p></aside>");
    }
    book.addSection("diagram-" + section, "图示 " + section, "<h2>图格记录 " + section + "</h2>" + figures.join("") + notes.join(""));
  }
  return book;
}

function album() {
  const book = makeBook("album-v1", "纸上方格实验");
  const cover = book.addImage("cover-grid", 1);
  const title = (name, label) => book.addSection(name, label, heading
    + '<div class="shuming" style="text-align:center"><div>滚雪球是这个测试的定位词。</div></div>'
    + '<div class="chubanshe" style="text-align:center"><div>方格实验原始合成样张</div></div>');
  const volume = (prefix, last, absent, photoSection, photoCount, firstVariant) => {
    for (let index = 1; index <= last; index++) {
      if (index === absent) continue;
      const name = prefix + "_" + String(index).padStart(2, "0");
      if (index === 1 || index === 2) {
        title(name, prefix === "s" && index === 2 ? "扉页" : "分册 " + prefix + " 第 " + index + " 叶");
      } else if (index === last) {
        book.addSection(name, "分册 " + prefix + " 末叶", heading + "<div><p>此处标记合成册的末叶。</p></div>");
      } else if (index === photoSection) {
        const plates = [];
        for (let ordinal = 1; ordinal <= photoCount; ordinal++) {
          const plate = book.addImage("plate-" + prefix + "-" + ordinal, firstVariant + ordinal);
          plates.push("<p>" + plate + "</p>");
        }
        book.addSection(name, "分册 " + prefix + " 图组", plates.join(""));
      } else {
        const nav = !(prefix === "s" && (index === 4 || index === 5) || prefix === "x" && index === 5);
        book.addSection(name, "分册 " + prefix + " 第 " + index + " 叶",
          "<p>窗前的纸片按坐标排成一行。第 " + index + " 叶记录一次合成测量。</p>", nav);
      }
    }
  };
  book.addSection("cover", "封面", heading + "<p>" + cover + "</p>");
  title("titlepage", "扉页");
  volume("s", 53, 52, 51, 47, 2);
  volume("x", 31, 29, 30, 45, 50);
  return book;
}

const [output] = process.argv.slice(2);
if (!output || process.argv.length !== 3) throw new Error("Usage: node scripts/build-synthetic-epub-fixtures.mjs <new-directory>");
const directory = resolve(output);
await mkdir(directory, { mode: 0o700 });
const records = {};
for (const [name, generate] of [["notes", notes], ["album", album]]) {
  records[name] = await generate().write(join(directory, name + ".epub"));
}
await writeFile(join(directory, "fixtures.json"), JSON.stringify(records, null, 2) + "\n", { flag: "wx" });
process.stdout.write(JSON.stringify(records) + "\n");
