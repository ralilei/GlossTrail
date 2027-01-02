import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';
import { chromium, webkit } from 'playwright-core';

const root = new URL('../../', import.meta.url);
const rootPath = fileURLToPath(root);
const readerSource = ts.createSourceFile('v3-reader-orchestration.js',
  await readFile(new URL('src/v3-reader-orchestration.js', root), 'utf8'), ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
const viewport = readerSource.statements.find(node => ts.isFunctionDeclaration(node)
  && node.name?.text === 'v3ReaderTextViewport');
assert.ok(viewport);
const styles = await readFile(new URL('styles.css', root), 'utf8');
const { outputFiles: [{ text: harness }] } = await build({ bundle: true, write: false, stdin: {
  resolveDir: rootPath,
  contents: `import { renderG2Content, captureV3Selection } from './src/data/g2-content-renderer';
    import { applyEpubPresentation, projectEpubPresentation } from './src/epub-presentation';
    import { visibleEpubImagePoint } from './src/reader-image-position';
    import { measureEpubTargetSpreads } from './src/reader-viewport';
    import { observeVisibleEpubPlates } from './src/reader-plate-paint';
    window.observePlates = observeVisibleEpubPlates;
    window.measureToc = measureEpubTargetSpreads;
    window.projectFieldNode = projectEpubPresentation; window.captureFieldImage = visibleEpubImagePoint;
    import { createReaderUi, visibleReaderTextPoint } from './src/reader-ui';
    window.fieldText = visibleReaderTextPoint;
    window.fieldViewport = ${viewport.getText(readerSource).replace(/^export\s+/, "")};
    window.fieldSelection = captureV3Selection;
    window.createFieldUi = createReaderUi;
    import { Paginator } from './src/reader-layout/paginator';
    window.createPager = () => new Paginator();`,
}, plugins: [{
  name: 'stub-obsidian',
  setup(b) {
    b.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const Platform = { isMobile: false, isPhone: false, isTablet: false }; export function setIcon() {}', loader: 'js' }));
  },
}] });

const text = value => ({ kind: 'text', text: value });
const tag = (tag, ...children) => ({ kind: 'element', tag, children });
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jcn8AAAAASUVORK5CYII=';
const illustration = { kind: 'image', src: png, alt: 'Illustration', epubPresentation: { image: 'illustration' } };
const sections = Array.from({ length: 2847 }, (_, i) => ({
  sourceHref: `${i}.xhtml`, epubPresentation: { primary: true },
  nodes: i === 3 ? [tag('div', tag('div', text('Title leaf'), tag('br'), text('Second line')))]
    : i === 84 ? [tag('blockquote', tag('p', text('A short quotation at the end of the chapter.')))]
      : i === 85 ? [tag('h1', text('New part')), tag('div', illustration)]
        : [tag('p', text('Text of chapter ' + (i + 1)))],
}));
const preferences = { fontFamily: 'serif', fontSize: 18, lineHeight: 1.6, pageTurnAnimation: true,
  textAlign: 'left', firstLineIndent: 'none', readMode: 'pages' };

async function fixture(browser, width, isMobile, fixedImageBoxes = true) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, deviceScaleFactor: isMobile ? 3 : 1,
    isMobile, hasTouch: isMobile });
  await page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1">
    <style>body{margin:0} #area{display:flex;width:100%;height:640px} :root{--obe-bg:white;--obe-text:black}</style>
    <main class="obe-reader-v2 ${isMobile ? 'obe-v3-reader-modal' : ''}"><div id="area"></div></main>`);
  await page.addStyleTag({ content: styles });
  if (isMobile && fixedImageBoxes) await page.addStyleTag({ content: 'img[data-obe-epub-image="illustration"] { width:100% !important; height:80px !important; }' });
  await page.addScriptTag({ content: harness });
  return page;
}

test('eight rapid turns after the title capture the accepted chapter inside the mobile gutters', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await fixture(browser, 390, true);
    const result = await page.evaluate(async ({ sections, preferences }) => {
      const pager = window.createPager();
      await pager.build(document.querySelector('#area'), sections, { ...preferences, columns: '1' }, 0);
      const section = i => pager.flow.querySelector('[data-section-index="' + i + '"]');
      pager.jumpTo(3);
      const turns = [];
      for (let i = 0; i < 8; i++) {
        pager.next();
        const logical = window.fieldViewport(pager);
        const point = window.fieldText(pager.flow, logical);
        const snapshot = point && window.fieldSelection(pager.flow, sections, point, {
          sourceId: '11111111-1111-4111-8111-111111111111', generation: 1, purpose: 'resume',
        });
        const origin = logical.getBoundingClientRect().left;
        const current = section(pager.spread).getBoundingClientRect();
        turns.push({ spread: pager.spread, href: snapshot?.payload.href,
          boxes: [section(pager.spread - 1).getBoundingClientRect().right, current.left, current.right]
            .map(x => Math.round(x - origin)) });
      }
      return turns;
    }, { sections: sections.slice(0, 84), preferences });
    assert.deepEqual(result, Array.from({ length: 8 }, (_, i) => ({
      spread: i + 4, href: sections[i + 4].sourceHref, boxes: [-26, 26, 364],
    })));
    await page.close();
  } finally { await browser.close(); }
});

test('TOC section and fragment pages are independent of the current transform', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    for (const [width, mobile, cols] of [[390,true,1], [1200,false,2]]) {
      const page = await fixture(browser, width, mobile);
      const readings = await page.evaluate(async ({ preferences, cols, illustration }) => {
        const label = {kind:'element',tag:'h1',children:[],epubPresentation:{hiddenEmptyHeading:true}};
        const sections = Array.from({length:12}, (_, i) => ({sourceHref:`${i}.xhtml`, epubPresentation:{primary:true},
          nodes:i === 0 || i === 11 ? [label,illustration] : [{kind:'element',tag:'p',children:[{kind:'text',text:'Text'}]}]}));
        const pager = window.createPager(); await pager.build(document.querySelector('#area'), sections, {...preferences,columns:String(cols)}, 0);
        const section = i => pager.flow.querySelector(`[data-section-index="${i}"]`);
        const targets = [section(0),section(5).querySelector('p'),section(11), section(11).querySelector('h1')];
        return [0,3,5,1].map(at => { pager.jumpTo(at); return targets.map(window.measureToc(pager)); });
      }, {preferences,cols,illustration});
      for (const pages of readings) assert.deepEqual(pages, [0,Math.floor(5/cols),Math.floor(11/cols),null]);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('mobile title leaf, indented quote and next heading/image stay in their own columns', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await fixture(browser, 390, true);
    // The old content-box fallback was entered whenever the marker did not match
    // declared pitch. Make that branch deterministic without moving any content.
    await page.addStyleTag({ content: '.obe-end { transform: translateX(2px); }' });
    const state = await page.evaluate(async ({ sections, preferences }) => {
      const pager = window.createPager();
      const area = document.querySelector('#area');
      await pager.build(area, sections, { ...preferences, columns: '1' }, 3);
      const section = i => pager.flow.querySelector(`[data-section-index="${i}"]`);
      const clip = pager.clip.getBoundingClientRect();
      const glyphRect = el => { const range = new Range(); range.selectNodeContents(el); return range.getClientRects()[0]; };
      const title = glyphRect(section(3).querySelector('div div')).left - clip.left;
      pager.jumpTo(84);
      const quote = glyphRect(section(84).querySelector('blockquote p')).left - clip.left;
      const next = section(85);
      const nextOnQuote = [glyphRect(next.querySelector('h1')).left, next.querySelector('img').getBoundingClientRect().left]
        .map(left => left - clip.right);
      const mountedQuote = section(84).querySelector('blockquote');
      const nativeMargins = parseFloat(getComputedStyle(mountedQuote).marginLeft);
      // Turning immediately after a jump must still slide, and jumping to
      // that same target must finish an in-flight slide without another frame.
      pager.next();
      const sliding = pager.flow.getAnimations().some(animation => animation.transitionProperty === 'transform');
      pager.jumpTo(85);
      const jumped = !pager.flow.getAnimations().some(animation => animation.transitionProperty === 'transform');
      const idleStyle = getComputedStyle(pager.flow);
      const idleTransform = idleStyle.transform;
      const clippedStrip = idleStyle.overflowX === 'clip' &&
        Math.abs(pager.flow.getBoundingClientRect().width - (sections.length * pager.sw - 52)) <= 1;
      const heading = glyphRect(next.querySelector('h1')).left - clip.left;
      const image = next.querySelector('img').getBoundingClientRect();
      const imageMargins = [image.left - clip.left, clip.right - image.right];
      pager.jumpTo(sections.length - 2);
      const deep = [sections.length - 2, sections.length - 1]
        .map(i => glyphRect(section(i).querySelector('p')).left - clip.left);
      const sameClip = pager.clip;
      await pager.build(area, sections, { ...preferences, readMode: 'scroll' }, 0);
      const switchedToScroll = pager.clip === sameClip && getComputedStyle(sameClip).overflowY === 'auto';
      await pager.build(area, sections, preferences, 84);
      const switchedBack = pager.clip === sameClip && getComputedStyle(sameClip).overflowY === 'hidden';
      return { title, quote, nativeMargins, nextOnQuote, heading, imageMargins, deep, total: pager.total,
        pitch: pager.sw, switchedToScroll, switchedBack, sliding, jumped, idleTransform, clippedStrip };
    }, { sections, preferences });
    assert.equal(state.total, sections.length);
    assert.equal(state.pitch, 390);
    assert.ok(state.sliding && state.jumped, 'page turn should slide; a jump must land immediately');
    assert.match(state.idleTransform, /^matrix(?:3d)?\(/);
    assert.ok(state.clippedStrip, 'mobile chapters must paint inside the measured strip, not as visible overflow');
    assert.ok(Math.abs(state.title - 26) <= 1, `title margin: ${state.title}`);
    assert.ok(Math.abs(state.quote - (26 + state.nativeMargins)) <= 1, `quoted text margin: ${state.quote}`);
    assert.ok(state.nextOnQuote.every(left => left >= 25), `neighbor crossed clip: ${state.nextOnQuote}`);
    assert.ok(Math.abs(state.heading - 26) <= 1, `heading margin after slide: ${state.heading}`);
    assert.ok(state.imageMargins.every(margin => margin >= 25), `illustration margins: ${state.imageMargins}`);
    assert.ok(state.deep.every((inset, i) => Math.abs(inset - (26 + i * 390)) <= 1), `deep page insets: ${state.deep}`);
    assert.ok(state.switchedToScroll && state.switchedBack, 'reused clip must change overflow ownership with mode');
  } finally { await browser.close(); }
});

test('touch can still hit the menu, a far page and close on the mobile book surface', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await fixture(browser, 390, true);
    await page.evaluate(async ({ sections, preferences }) => {
      const area = document.querySelector('#area'), root = area.parentElement;
      root.style.cssText = 'position:relative;width:100vw;height:100vh'; area.classList.add('obe-area');
      const pager = window.createPager();
      await pager.build(area, sections, { ...preferences, columns: '1' }, 0);
      const display = () => root.appendChild(document.createElement('span'));
      const move = direction => { pager[direction](); root.dataset.at = String(pager.spread); };
      const ui = window.createFieldUi({ root, area, title:display(), page:display(), percent:display(),
        uiText:key => key, icon:() => {}, getPosition:() => ({ current:pager.spread, total:pager.total, scrollMode:false, navMode:'click', ready:true }),
        actions:[{ id:'toc', label:'Jump to leaf', group:'primary', run:() => { pager.jumpTo(2000); root.dataset.at = String(pager.spread); } }],
        navigate:move, navigateFromEdge:move, onObjectClick:() => false, clearSelection:() => {}, onSelectionGesture:() => {},
        requestClose:() => { root.dataset.exited = 'true'; }, isCurrent:() => true, isProgrammaticScroll:() => false });
      ui.bindClip(pager.clip);
    }, { sections, preferences });
    // Browser-generated touch + hit-testing, not HTMLElement.click() or a direct callback.
    await page.locator('.obe-reader-menu-button').tap();
    await page.locator('[data-reader-action="toc"]').tap();
    await page.waitForSelector('[data-at="2000"]');
    const clip = await page.locator('.obe-clip').boundingBox();
    for (let i = 1; i <= 8; i++) {
      await page.touchscreen.tap(clip.x + clip.width - 3, clip.y + clip.height / 2);
      await page.waitForSelector(`[data-at="${2000+i}"]`);
    }
    // An accepted index alone is not sufficient: wait for the target text to land.
    await page.waitForFunction(() => {
      const clip = document.querySelector('.obe-clip').getBoundingClientRect(), range = new Range();
      range.selectNodeContents(document.querySelector('[data-section-index="2008"] p'));
      const box = range.getBoundingClientRect(); return box.width > 0 && box.left >= clip.left && box.right <= clip.right;
    });
    await page.locator('.obe-reader-close-button').tap();
    await page.waitForSelector('[data-exited="true"]');
  } finally { await browser.close(); }
});

test('mobile two-column strip paints the correct leaves across 4000 and at book end', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await fixture(browser, 820, true);
    await page.addStyleTag({ content: `.obe-flow section > p { height:32px; margin:0; background:#fff; }
      [data-section-index="3998"] > p { background:#ff0000 !important; }
      [data-section-index="3999"] > p { background:#00ff00 !important; }
      [data-section-index="4000"] > p { background:#0000ff !important; }
      [data-section-index="4300"] > p { background:#ff00ff !important; }` });
    await page.evaluate(async prefs => {
      const pages = Array.from({ length:4301 }, (_, i) => ({ sourceHref:`${i}.xhtml`, epubPresentation:{primary:true},
        nodes:[{kind:'element',tag:'p',children:[{kind:'text',text:'Leaf'}]}] }));
      const pager = window.testPager = window.createPager();
      await pager.build(document.querySelector('#area'), pages, {...prefs, columns:'2'}, 0);
      if (pager.total !== 2151 || pager.cols !== 2) throw Error(`Wrong spread count: ${pager.total}/${pager.cols}`);
    }, preferences);
    const clip = await page.locator('.obe-clip').boundingBox();
    // Sample the browser screenshot at a fixed point on each visible leaf, NOT
    // computed style/Range coordinates. A transparent or culled flow must fail.
    for (const [spread, probes] of [[1999,[[0,'255,0,0'],[1,'0,255,0']]], [2000,[[0,'0,0,255']]], [2150,[[0,'255,0,255']]]]) {
      await page.evaluate(n => window.testPager.jumpTo(n), spread);
      for (const [col, color] of probes) {
        const pixel = await page.screenshot({ clip:{ x:Math.round(clip.x+(col+.5)*clip.width/2), y:Math.round(clip.y+12), width:1, height:1 } });
        const rgb = await page.evaluate(async bytes => {
          const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes)], {type:'image/png'}));
          const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d'); ctx.drawImage(bitmap,0,0); bitmap.close();
          return [...ctx.getImageData(0,0,1,1).data].slice(0,3).join(',');
        }, [...pixel]);
        assert.equal(rgb, color, `wrong painted leaf at spread ${spread}, slot ${col}`);
      }
    }
  } finally { await browser.close(); }
});

test('dense mobile album paints the top, middle and bottom of the current photo without opening the viewer', async () => {
  const browser = process.env.OB_EBOOK_QA_RENDERER === 'webkit' ? await webkit.launch() : await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await fixture(browser, 390, true, false);
    await page.evaluate(async prefs => {
      const canvas = document.createElement('canvas'); canvas.width = 500; canvas.height = 960;
      const ctx = canvas.getContext('2d');
      const nodes = Array.from({length:45}, (_, i) => {
        for (let band=0; band<3; band++) {
          const rgb = [0,0,0]; rgb[band] = 120+i; ctx.fillStyle = `rgb(${rgb.join(',')})`; ctx.fillRect(0,320*band,500,320);
        }
        return {kind:'element',tag:'div',epubPresentation:{kind:'figure'},children:[{kind:'image',src:canvas.toDataURL(),alt:String(i),
          width:500,height:960,epubPresentation:{image:'illustration'}}, {kind:'element',tag:'p',epubPresentation:{kind:'caption'},
          children:[{kind:'text',text:i % 3 === 0 ? '较长的图说。'.repeat(24) : `Photo ${i}`}]}]};
      });
      const pager = window.albumPager = window.createPager();
      // Delay only the generated photo data, not the production layout. Measure
      // whether the first pagination already reserved the right boxes/columns.
      const proto = HTMLImageElement.prototype, setter = Object.getOwnPropertyDescriptor(proto,'src'), pending = [];
      Object.defineProperty(proto,'src',{...setter,set(value) { pending.push([this,value]); }});
      try { await pager.build(document.querySelector('#area'), [{sourceHref:'album.xhtml',epubPresentation:{primary:true},nodes}], prefs, 0); }
      finally { Object.defineProperty(proto,'src',setter); }
      if (pending.length !== 45) throw Error('album source gate did not cover all plates');
      window.priorBoxes = pending.map(([image]) => {
        const box = image.getBoundingClientRect(); if (image.naturalWidth || box.height < 300 || box.width < 100) throw Error('no reserved photo box');
        return [box.width, box.height, window.measureToc(pager)(image)];
      });
      for (const [image,src] of pending) image.src=src;
      window.observePlates(pager.clip,pager.flow,() => true);
    }, preferences);
    for (const index of [23,24,44,23]) {
      await page.evaluate(i => {
        const p = window.albumPager, target = p.flow.querySelector(`img[alt="${i}"]`);
        const spread = window.measureToc(p)(target); if (!(spread > 0)) throw Error('unmeasurable photo');
        p.jumpTo(spread-1); p.next();
      }, index);
      // No test-side img.decode(), forced repaint or viewer transition. Wait only
      // for the actual page turn and display owner, then sample a browser screenshot.
      await page.waitForFunction(i => {
        const p = window.albumPager, image = p.flow.querySelector(`img[alt="${i}"]`), c=p.clip.getBoundingClientRect(), r=image.getBoundingClientRect();
        return image.classList.contains('obe-epub-visible-raster') && r.height>0 && r.top>=c.top-1 && r.bottom<=c.bottom+1 &&
          r.left>=c.left && r.right<=c.right && !p.flow.getAnimations().length;
      }, index);
      const box = await page.locator(`.obe-flow img[alt="${index}"]`).boundingBox();
      const [w,h,start] = await page.evaluate(i => window.priorBoxes[i], index);
      assert.ok(Math.abs(box.width-w)<1 && Math.abs(box.height-h)<1, 'decode changed the measured photo box');
      assert.equal(await page.evaluate(() => window.albumPager.spread),start,'decode moved the photo to a different spread');
      const shot = await page.screenshot({clip:box,scale:'css'});
      const bands = await page.evaluate(async bytes => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes)],{type:'image/png'}));
        const canvas=document.createElement('canvas'); canvas.width=bitmap.width; canvas.height=bitmap.height;
        const ctx=canvas.getContext('2d'); ctx.drawImage(bitmap,0,0); bitmap.close();
        return [.05,.5,.95].map(y => [...ctx.getImageData(Math.floor(canvas.width/2),Math.floor(y*canvas.height),1,1).data].slice(0,3));
      }, [...shot]);
      assert.deepEqual(bands, [[120+index,0,0],[0,120+index,0],[0,0,120+index]]);
    }
  } finally { await browser.close(); }
});

test('desktop title glyphs and the illustration itself are centered in their own column', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    for (const cols of [1, 2]) {
      const page = await fixture(browser, 1200, false);
      // Full-book tests bind these finite roles to the source XHTML. Here measure
      // actual glyph and raster boxes, not the parent's text-align or margins.
      const state = await page.evaluate(async ({ cols, prefs }) => {
        const text = text => ({ kind: 'text', text });
        const block = (tag, presentation, ...children) => ({ kind:'element', tag, epubPresentation:presentation, children });
        const canvas = document.createElement('canvas'); canvas.width = 90; canvas.height = 25;
        const image = { kind:'image', alt:'plate', src:canvas.toDataURL(), epubPresentation:{ image:'illustration' } };
        const section = (sourceHref, ...nodes) => ({ sourceHref, text:'', epubPresentation:{primary:true}, nodes });
        const pager = window.createPager(), area = document.querySelector('#area');
        const sections = [section('title.xhtml', block('div', {alignment:'center'}, block('div', {}, text('Title')))),
          section('plate.xhtml', block('div',{alignment:'center',kind:'figure'}, image, block('h5',{kind:'caption'},text('Caption')),
            block('p',{kind:'caption'},text('Source'))))];
        await pager.build(area, sections, {...prefs, columns:String(cols)}, 0);
        const slot = pager.clip.getBoundingClientRect().width / cols, left = pager.clip.getBoundingClientRect().left;
        const glyph = el => { const range = new Range(); range.selectNodeContents(el); return range.getBoundingClientRect(); };
        const center = box => box.left + box.width / 2 - left;
        const title = center(glyph(pager.flow.querySelector('[data-section-index="0"] div div')));
        if (cols === 1) pager.jumpTo(1);
        const picture = pager.flow.querySelector('img'); await picture.decode();
        const box = picture.getBoundingClientRect();
        return {title, plate:center(box), rasterWidth:box.width, caption:center(glyph(pager.flow.querySelector('h5'))),
          source:center(glyph(pager.flow.querySelector('p'))), target:(cols === 1 ? 0.5 : 1.5)*slot, slot};
      }, {cols, prefs:preferences});
      assert.ok(Math.abs(state.title - state.slot/2) <= 1, `title glyph center: ${JSON.stringify(state)}`);
      assert.ok(state.rasterWidth === 90 && Math.abs(state.plate-state.target) <= 1, `plate center: ${JSON.stringify(state)}`);
      assert.ok(Math.abs(state.caption-state.target) <= 1 && state.source < state.target-20, `caption/source: ${JSON.stringify(state)}`);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('desktop cover following a hidden title occupies its own leaf and is capturable', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    for (const cols of [1, 2]) {
      const page = await fixture(browser, 1200, false);
      const seen = await page.evaluate(async ({ cols, prefs }) => {
        const source = new DOMParser().parseFromString('<html><body><h1 hidden="hidden" title="Cover"/></body></html>', 'application/xhtml+xml');
        const label = {kind:'element', tag:'h1', children:[]}; window.projectFieldNode(source.querySelector('h1'), label);
        const canvas = document.createElement('canvas'); canvas.width = 1536; canvas.height = 2048;
        canvas.getContext('2d').fillRect(0,0,1536,2048); const src = canvas.toDataURL();
        const sections = Array.from({length:4}, (_, i) => ({ sourceHref:`front-${i}.xhtml`, epubPresentation:{primary:true},
          nodes:i%2 === 1 ? [{kind:'text',text:'Title'}] : [label, {kind:'element',tag:'div',children:[{kind:'image',src, alt:'',
            epubPresentation:{image:'illustration'},imageCfiPath:`/6/${2*i+2}!/4/4/2` }]}] }));
        const pager = window.createPager(); await pager.build(document.querySelector('#area'), sections, {...prefs,columns:String(cols)}, 0);
        await Promise.all([...pager.flow.querySelectorAll('img')].map(img => img.decode()));
        return [0,2].map(i => {
          pager.jumpTo(i/cols);
          const section = pager.flow.querySelector(`[data-section-index="${i}"]`), img = section.querySelector('img');
          const clip = pager.clip.getBoundingClientRect(), box = img.getBoundingClientRect(), css = getComputedStyle(img);
          const source = 'a'.repeat(64);
          const position = () => window.captureFieldImage(pager, sections, clip, source, null);
          const plate = () => window.captureFieldImage(pager, sections, clip, source, null, {singleChapterPlate:true});
          const index = position()?.sectionIndex, singlePlate = plate()?.sectionIndex ?? null;
          img.style.visibility = 'hidden';
          const hidden = position() !== null;
          img.style.removeProperty('visibility');
          img.style.opacity = '0';
          const transparent = position() !== null;
          img.style.removeProperty('opacity');
          return {index, singlePlate, hidden, transparent, labelBoxes:section.querySelector('h1').getClientRects().length,
            fits:box.height > 0 && box.height+parseFloat(css.marginTop)+parseFloat(css.marginBottom) <= clip.height+1 &&
              box.top >= clip.top-1 && box.bottom <= clip.bottom+1 && box.left >= clip.left && box.right <= clip.left+clip.width/cols+1};
        });
      }, {cols, prefs:preferences});
      assert.deepEqual(seen, [0,2].map(index => ({index, singlePlate:cols===1 ? index : null,
        hidden:false, transparent:false, labelBoxes:0, fits:true})));
      await page.close();
    }
  } finally { await browser.close(); }
});

test('desktop page turns keep adjacent columns contiguous without moving text, images or anchors', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    for (const [width, columns, inset] of [[365, 1, 26], [362, 1, 26], [1201, 2, 24]]) {
      const page = await fixture(browser, width, false);
      const book = [
        { sourceHref: 'long.xhtml', epubPresentation: { primary: true }, nodes: [
          tag('p', text('Read near the end of a long passage. '.repeat(300))),
          tag('blockquote', tag('p', text('Indented passage'))), tag('ul', tag('li', text('List entry'))),
          tag('table', tag('tbody', tag('tr', tag('td', text('Cell'))))), illustration,
        ] },
        { sourceHref: 'last.xhtml', epubPresentation: { primary: true }, nodes: [tag('h1', text('Last chapter'))] },
      ];
      const result = await page.evaluate(async ({ preferences, book, columns, inset }) => {
        const pager = window.createPager();
        await pager.build(document.querySelector('#area'), book, { ...preferences, columns: String(columns) }, 0);
        const { flow, clip, total, sw } = pager;
        await flow.querySelector('img').decode();
        const gap = getComputedStyle(flow).columnGap;
        const origin = clip.getBoundingClientRect().left;
        const snapshot = () => {
          const range = new Range();
          const lines = [...flow.querySelectorAll('p,li,td,img,h1')].flatMap(node => {
            range.selectNodeContents(node);
            return [...(node.tagName === 'IMG' ? node : range).getClientRects()]
              .map(r => [r.left - origin, r.top, r.width, r.height]);
          });
          const last = window.measureToc(pager)(flow.querySelector('h1'));
          const end = Math.round((flow.lastElementChild.getBoundingClientRect().left - flow.getBoundingClientRect().left) / sw);
          return { lines, last, end };
        };
        const current = snapshot();
        pager.jumpTo(total - 2);
        pager.next();
        await Promise.all(flow.getAnimations().map(animation => animation.finished));
        const title = flow.querySelector('h1');
        const glyph = new Range();
        glyph.selectNodeContents(title);
        const box = glyph.getClientRects()[0];
        const hit = document.elementFromPoint(box.left + 3, box.top + box.height / 2) === title;
        pager.jumpTo(0);
        // Compare against the previous layout on the very same fonts and content.
        flow.style.setProperty('--obe-flow-section-pad', '0px');
        Object.assign(flow.style, { width: (sw - 2 * inset) + 'px', left: inset + 'px',
          columnWidth: (sw / columns - 2 * inset) + 'px', columnGap: (2 * inset) + 'px' });
        return { current, previous: snapshot(), total, gap, sw, hit };
      }, { preferences, book, columns, inset });
      assert.equal(result.gap, '0px');
      assert.ok(result.hit, 'the last chapter must be hittable after the animated turn');
      assert.equal(result.sw, width);
      assert.ok(result.total > 4);
      assert.equal(result.current.last, result.total - 1);
      assert.deepEqual(result.current, result.previous);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('desktop two-column spreads retain their width and horizontal margins', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await fixture(browser, 1201, false);
    const state = await page.evaluate(async ({ sections, preferences }) => {
      const pager = window.createPager();
      await pager.build(document.querySelector('#area'), sections, { ...preferences, columns: '2' }, 6);
      const clip = pager.clip.getBoundingClientRect();
      const insets = [12, 13, 14].map(index => {
        const range = new Range(); range.selectNodeContents(pager.flow.querySelector(`[data-section-index="${index}"] p`));
        return range.getBoundingClientRect().left - clip.left;
      });
      return { columns: pager.cols, pitch: pager.sw, insets };
    }, { sections, preferences });
    assert.deepEqual([state.columns, state.pitch], [2, 1201]);
    [72, 672.5, 1273].forEach((expected, index) => assert.ok(Math.abs(state.insets[index] - expected) <= 1, `desktop insets: ${state.insets}`));
  } finally { await browser.close(); }
});

test('deep reading positions follow the first spanning paragraph after host reflow', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage();
    await page.setContent(`<style>
      *{margin:0} main{width:400px;height:100px;overflow:hidden;overflow-anchor:none}
      section{width:400px} p{height:10px;font:9px/10px serif}
      .paged{height:100px;column-width:400px;column-gap:0;column-fill:auto;transform:translateX(-200000px)}
    </style><main><section></section></main>`);
    await page.addScriptTag({ content: harness });
    const result = await page.evaluate(() => {
      const flow = document.querySelector('section'), clip = flow.parentElement;
      const blocks = Array.from({length:10000}, (_, i) => {
        const p = document.createElement('p'); p.textContent = 'paragraph ' + i; flow.append(p); return p;
      });
      const pager = Object.assign(window.createPager(), { flow, clip, total:1000, cols:1, sw:400, scrollMode:true });
      const at = () => pager.currentBlockIndex();
      clip.scrollTop = 50000;
      const scroll = [at()];
      blocks[1].style.cssText = 'position:relative;top:49990px';
      scroll.push(at());
      blocks[1].removeAttribute('style');
      blocks[4999].style.height = '20px';
      scroll.push(at());
      blocks[4999].removeAttribute('style');
      blocks[5000].hidden = true;
      scroll.push(at());
      blocks[5000].hidden = false;
      clip.scrollTop = 0; flow.className = 'paged';
      pager.scrollMode = false; pager.spread = 500;
      const pages = [at()];
      blocks[4999].style.height = '30px';
      pages.push(at(), blocks[4999].getClientRects().length);
      blocks[1].style.cssText = 'position:relative;left:200000px';
      pages.push(at());
      blocks[1].removeAttribute('style');
      blocks[4999].removeAttribute('style');
      pages.push(at());
      pager.dispose();
      return {scroll, pages};
    });
    assert.deepEqual(result, { scroll:[5000,1,4999,5001], pages:[5000,4999,2,1,5000] });
  } finally { await browser.close(); }
});

test('long desktop turns animate a single spread without losing deep glyphs, jumps or reversals', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    for (const [width, cols, total, supported, typed = true] of [
      [365, 1, 1023, true], [365, 1, 1024, false], [365, 1, 1024, true, false], [365, 1, 1024, true], [1201, 2, 1100, true],
    ]) {
      const page = await fixture(browser, width, false);
      await page.addStyleTag({ content: '.obe-flow { border-inline: 1px solid transparent; }' });
      if (!supported) await page.evaluate(() => Object.defineProperty(window, 'CSSPropertyRule', { value: undefined }));
      if (!typed) await page.evaluate(() => {
        const supports = CSS.supports.bind(CSS);
        CSS.supports = (...args) => args[0] === 'opacity' && args[1]?.includes('attr(') ? false : supports(...args);
      });
      const book = Array.from({ length: total * cols }, (_, i) => ({
        sourceHref: i + '.xhtml', epubPresentation: { primary: true }, nodes: [tag('p', text('Leaf ' + i))],
      }));
      const state = await page.evaluate(async ({ preferences, cols, book }) => {
        const area = document.querySelector('#area'), p = window.createPager();
        const opts = { ...preferences, columns: String(cols) };
        await p.build(area, book, opts, 999);
        const x = () => p.flow.getBoundingClientRect().left - p.clip.getBoundingClientRect().left;
        const landed = () => x() === -p.spread * p.sw && !p.flow.getAnimations().length;
        const ready = landed() && !p.flow.classList.contains('obe-flow-long');
        const attr = p.flow.hasAttribute('data-obe-page');
        const initialStyle = p.flow.getAttribute('style');
        p.next();
        const stable = initialStyle === p.flow.getAttribute('style');
        const animations = p.flow.getAnimations();
        const properties = animations.map(a => [a.transitionProperty, a.effect.getTiming().duration, a.effect.getTiming().easing]);
        animations[0].currentTime = 90;
        const midway = x();
        p.prev();
        const reversed = x();
        await Promise.all(p.flow.getAnimations().map(a => a.finished));
        const returned = landed() && p.spread === 999;
        p.next();
        p.jumpTo(p.total - 2);
        const jumped = landed();
        p.next();
        await Promise.all(p.flow.getAnimations().map(a => a.finished));
        const last = p.total - 1;
        const hit = Array.from(p.flow.querySelectorAll('p')).slice(-cols).every(node => {
          const range = new Range();
          range.selectNodeContents(node);
          const box = range.getBoundingClientRect();
          return window.measureToc(p)(node) === last && document.elementFromPoint(box.left + 3, box.top + box.height / 2) === node;
        });
        const end = landed() && p.spread === last;
        await p.build(area, book, { ...opts, readMode: 'scroll' }, 0);
        const scrolled = getComputedStyle(p.flow).transform === 'none' && !p.flow.classList.contains('obe-flow-long');
        await p.build(area, book, { ...opts, pageTurnAnimation: false }, 999);
        p.next();
        return { total:p.total, attr, stable, cleared:!p.flow.hasAttribute('data-obe-page'), ready, properties, midway, reversed, returned, jumped, hit, end, scrolled, instant:landed() };
      }, { preferences, cols, book });
      assert.equal(state.total, total);
      assert.equal(state.attr, supported && typed);
      assert.equal(state.stable, supported && typed);
      assert.ok(state.cleared);
      const property = supported && total >= 1024 ? '--obe-page-x' : 'transform';
      assert.deepEqual(state.properties, [[property, 180, 'ease-out']]);
      assert.ok(state.midway > -1000 * width && state.midway < -999 * width);
      assert.ok(Math.abs(state.reversed - state.midway) < 1, JSON.stringify(state));
      assert.ok(state.ready && state.returned && state.jumped && state.hit && state.end && state.scrolled && state.instant,
        JSON.stringify(state));
      await page.close();
    }
  } finally { await browser.close(); }
});

test('chapter boundaries follow mode changes on reused content and WebKit break fallbacks', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    for (const legacy of [false, true]) {
      const page = await fixture(browser, 390, true);
      const observed = await page.evaluate(async ({ legacy, preferences, book }) => {
        const original = CSS.supports.bind(CSS);
        if (legacy) CSS.supports = (...args) => !args[0].startsWith("break-") && original(...args);
        const pager = window.createPager(), host = document.querySelector("#area"), results = [];
        for (const readMode of ["scroll", "pages", "scroll", "pages"]) {
          await pager.build(host, book, { ...preferences, readMode, columns: "1" }, 0);
          const [a,b] = pager.flow.querySelectorAll("section.obe-epub-section");
          results.push({ chapter: getComputedStyle(b).breakBefore, quote: getComputedStyle(a.querySelector("blockquote")).breakInside,
            offset: b.getBoundingClientRect().left - a.getBoundingClientRect().left, spreads: pager.totalSpreads });
        }
        pager.dispose();
        return results;
      }, { legacy, preferences, book: sections.slice(84,86) });
      assert.deepEqual(observed[0], observed[2]);
      assert.deepEqual(observed[1], observed[3]);
      assert.equal(observed[0].chapter, "auto");
      assert.equal(observed[0].offset, 0);
      assert.equal(observed[1].chapter, "column");
      assert.match(observed[1].quote, /^avoid/);
      assert.ok(observed[1].offset > 300 && observed[1].spreads >= 2);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('HTML chapter break defaults leave author declarations intact across mode changes', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await fixture(browser, 390, true);
    const modes = await page.evaluate(async preferences => {
      const pager = window.createPager(), host = document.querySelector("#area"), samples = [];
      const html = '<blockquote style="break-inside:auto">A</blockquote><pre style="break-inside:auto!important">B</pre><ul><li>C</li></ul>';
      for (const readMode of ["scroll", "pages", "scroll"]) {
        await pager.build(host, html, { ...preferences, readMode, columns: "1" }, 0);
        samples.push([...pager.flow.querySelectorAll("blockquote,pre,ul")].map(el =>
          [getComputedStyle(el).breakInside, el.style.getPropertyPriority("break-inside")]));
      }
      pager.dispose();
      return samples;
    }, preferences);
    for (const mode of modes) assert.deepEqual(mode, [["auto", ""], ["auto", "important"], ["avoid", ""]]);
  } finally { await browser.close(); }
});
