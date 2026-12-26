// The jacket and illustration are drawn from project-authored rectangles, polygons and
// strokes. No image, font, random generator, system renderer or codec is used.
const width = 384;
const height = 576;
const ink = {
  paper: 0, fibre: 1, cream: 2, edge: 3, warm: 4, sun: 5, haze: 6, sage: 7,
  pine: 8, forest: 9, dark: 10, black: 11, seal: 12, sealShade: 13, water: 14,
};
const palette = Buffer.from([
  240, 224, 192, 228, 209, 175, 250, 235, 204, 172, 146, 108,
  221, 181, 122, 189, 111, 79, 172, 177, 156, 144, 157, 138,
  100, 126, 110, 70, 101, 90, 46, 75, 68, 29, 53, 49,
  154, 60, 41, 111, 42, 31, 205, 195, 157,
]);

function drawScene() {
  const pixels = new Uint8Array(width * height).fill(ink.paper);
  function box(x, y, w, h, color) {
    for (let row = Math.max(0, y); row < Math.min(height, y + h); row++) {
      pixels.fill(color, row * width + Math.max(0, x), row * width + Math.min(width, x + w));
    }
  }
  function disc(x, y, radius, color) {
    for (let dy = -radius; dy <= radius; dy++) {
      const dx = Math.floor(Math.sqrt(radius * radius - dy * dy));
      box(x - dx, y + dy, 2 * dx + 1, 1, color);
    }
  }
  function stroke(points, color, size = 1) {
    for (let i = 1; i < points.length; i++) {
      const [x, y] = points[i - 1], [u, v] = points[i];
      const steps = Math.max(Math.abs(u - x), Math.abs(v - y), 1);
      for (let j = 0; j <= steps; j++) disc(
        Math.round(x + (u - x) * j / steps), Math.round(y + (v - y) * j / steps), size, color,
      );
    }
  }
  function polygon(points, color) {
    const ys = points.map(([, y]) => y);
    for (let y = Math.max(0, Math.min(...ys)); y < Math.min(height, Math.max(...ys)); y++) {
      const crossings = [];
      for (let i = 0; i < points.length; i++) {
        const [x, top] = points[i], [u, bottom] = points[(i + 1) % points.length];
        if ((top <= y && bottom > y) || (bottom <= y && top > y)) {
          crossings.push(Math.round(x + (u - x) * (y - top) / (bottom - top)));
        }
      }
      crossings.sort((a, b) => a - b);
      for (let i = 0; i < crossings.length; i += 2) box(crossings[i], y, crossings[i + 1] - crossings[i], 1, color);
    }
  }
  function outline(x, y, w, h, color) {
    box(x, y, w, 1, color); box(x, y + h - 1, w, 1, color);
    box(x, y, 1, h, color); box(x + w - 1, y, 1, h, color);
  }

  // Warm paper, a dry vermilion sun and receding ridges around a river bend.
  for (let y = 25; y < 546; y += 3) {
    for (let x = 23 + (y * 7) % 9; x < 365; x += 11) {
      if ((x * 3 + y * 5) % 19 < 6) box(x, y, 2, 1, ink.fibre);
    }
  }
  disc(264, 172, 47, ink.warm);
  disc(264, 171, 39, ink.sun);
  for (let y = 157; y <= 205; y += 12) box(232 + y % 10, y, 54 - y % 10, 1, ink.warm);
  polygon([[17, 274], [67, 254], [116, 263], [163, 235], [189, 242], [225, 215],
    [259, 235], [278, 233], [313, 253], [335, 242], [366, 248], [366, 359], [17, 359]], ink.haze);
  polygon([[17, 321], [47, 285], [70, 284], [105, 259], [132, 269], [150, 292],
    [174, 280], [204, 300], [230, 304], [275, 270], [296, 274], [310, 260],
    [341, 271], [366, 292], [366, 393], [17, 390]], ink.sage);
  polygon([[18, 357], [40, 322], [72, 311], [102, 291], [121, 313], [152, 330],
    [180, 332], [210, 366], [248, 358], [287, 323], [311, 320], [340, 298],
    [366, 311], [366, 428], [18, 437]], ink.pine);
  polygon([[18, 421], [56, 373], [89, 346], [125, 356], [160, 388], [198, 389],
    [235, 357], [268, 371], [301, 349], [340, 330], [366, 342], [366, 465],
    [317, 451], [276, 462], [232, 450], [182, 462], [139, 457], [82, 470], [18, 460]], ink.forest);
  polygon([[18, 460], [82, 470], [139, 457], [182, 462], [232, 450], [276, 462],
    [317, 451], [366, 465], [366, 559], [18, 559]], ink.water);
  polygon([[17, 457], [54, 416], [78, 412], [106, 403], [132, 420], [160, 432],
    [173, 451], [124, 460], [84, 485], [47, 492], [17, 509]], ink.dark);
  polygon([[366, 400], [340, 414], [325, 428], [289, 436], [264, 451], [254, 462],
    [292, 468], [334, 464], [366, 481]], ink.dark);
  for (const [x, y, w] of [[51, 518, 107], [118, 493, 84], [166, 475, 102], [205, 516, 132],
    [83, 533, 39], [259, 499, 52], [270, 482, 60], [172, 542, 71]]) box(x, y, w, 1, ink.cream);

  // A small roof and two pines provide distinct silhouettes at thumbnail size.
  polygon([[220, 435], [232, 429], [241, 433], [253, 435], [242, 438], [224, 438]], ink.black);
  box(225, 438, 2, 8, ink.black); box(244, 438, 2, 8, ink.black);
  box(223, 446, 26, 2, ink.black);
  for (const [x, y] of [[69, 441], [96, 433], [316, 439], [338, 431]]) {
    stroke([[x, y], [x + 2, y - 24]], ink.black, 1);
    polygon([[x + 1, y - 26], [x + 12, y - 18], [x + 6, y - 19], [x + 15, y - 12],
      [x - 12, y - 12], [x - 5, y - 17], [x - 9, y - 17]], ink.black);
  }

  const illustration = pixels.slice(128 * width, 560 * width);

  // Hand-plotted title strokes, composed specifically for this jacket.
  box(44, 51, 75, 201, ink.cream);
  outline(44, 51, 75, 201, ink.edge);
  outline(48, 56, 67, 191, ink.fibre);
  const glyphs = [
    [ // 河
      [[1, 3], [5, 6]], [[0, 10], [4, 11]], [[1, 21], [5, 16]],
      [[8, 4], [24, 4]], [[21, 4], [21, 21], [18, 22]],
      [[10, 9], [17, 9], [17, 16], [10, 16], [10, 9]],
    ],
    [ // 湾
      [[1, 3], [5, 6]], [[0, 10], [4, 11]], [[1, 21], [5, 16]],
      [[15, 1], [17, 3]], [[8, 5], [24, 5]], [[14, 5], [13, 11]], [[18, 5], [19, 10]],
      [[10, 7], [8, 10]], [[21, 7], [24, 10]],
      [[9, 13], [21, 13], [21, 16], [11, 16], [10, 18], [22, 18], [21, 22], [17, 22]],
    ],
    [ // 小
      [[12, 3], [12, 21], [9, 22]], [[7, 10], [5, 15], [2, 18]], [[17, 10], [22, 17]],
    ],
    [ // 记
      [[4, 2], [7, 5]], [[1, 9], [7, 9], [7, 21], [11, 17]],
      [[13, 4], [23, 4], [23, 11], [14, 11], [14, 19], [16, 21], [24, 21], [24, 17]],
    ],
  ];
  glyphs.forEach((glyph, row) => {
    for (const s of glyph) stroke(s.map(([x, y]) => [56 + x * 2, 63 + row * 45 + Math.round(y * 1.65)]), ink.black);
  });
  box(82, 265, 31, 31, ink.seal); outline(85, 268, 25, 25, ink.cream);
  stroke([[90, 273], [104, 273], [104, 288], [91, 288], [91, 277], [99, 277], [99, 284]], ink.cream, 0);
  stroke([[92, 274], [92, 282], [103, 282]], ink.cream, 0);
  box(83, 295, 30, 1, ink.sealShade);
  outline(12, 12, 360, 552, ink.edge);
  outline(17, 17, 350, 542, ink.edge);
  return { pixels, illustration };
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const size = Buffer.alloc(4), crc = Buffer.alloc(4);
  size.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([size, body, crc]);
}

// PNG's zlib stream uses stored DEFLATE blocks. This makes the bytes independent
// of compressor versions and lets the deterministic EPUB ZIP compress the art.
function storeImageData(bytes) {
  let a = 1, b = 0;
  for (const byte of bytes) { a = (a + byte) % 65521; b = (b + a) % 65521; }
  const chunks = [Buffer.from([0x78, 0x01])];
  for (let offset = 0; offset < bytes.length; offset += 65535) {
    const block = bytes.subarray(offset, offset + 65535), header = Buffer.alloc(5);
    header[0] = offset + block.length === bytes.length ? 1 : 0;
    header.writeUInt16LE(block.length, 1); header.writeUInt16LE(65535 - block.length, 3);
    chunks.push(header, block);
  }
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((b * 65536 + a) >>> 0);
  return Buffer.concat([...chunks, checksum]);
}

function encodePng(pixels, w, h, scale) {
  const ihdr = Buffer.alloc(13), stride = 1 + w / 2;
  ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 4; ihdr[9] = 3;
  const rows = Buffer.alloc(stride * h);
  // Take the centre of the same scene at either pixel scale.
  const centre = Math.floor(scale / 2);
  for (let y = 0; y < h; y++) {
    const row = (y * scale + centre) * width;
    for (let x = 0; x < w; x += 2) {
      const offset = row + x * scale + centre;
      rows[y * stride + 1 + x / 2] = 16 * pixels[offset] + pixels[offset + scale];
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr), pngChunk("PLTE", palette),
    pngChunk("IDAT", storeImageData(rows)), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function drawSampleJacket() {
  const { pixels, illustration } = drawScene(), thumbnailScale = 4;
  const illustrationHeight = illustration.length / width;
  return {
    cover: { bytes: encodePng(pixels, width, height, 1), width, height },
    thumbnail: {
      bytes: encodePng(pixels, width / thumbnailScale, height / thumbnailScale, thumbnailScale),
      width: width / thumbnailScale, height: height / thumbnailScale,
    },
    illustration: { bytes: encodePng(illustration, width, illustrationHeight, 1), width, height: illustrationHeight },
  };
}
