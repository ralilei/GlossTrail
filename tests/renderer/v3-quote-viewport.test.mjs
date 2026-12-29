// Real component and plugin CSS in Chromium; the Modal shell and keyboard viewport are modeled.
import assert from 'node:assert/strict';
import { before, after, it } from 'node:test';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

let browser, unavailable, bundle, css;
before(async () => {
  css = await readFile(new URL('../../styles.css', import.meta.url), 'utf8');
  const result = await build({ stdin: { resolveDir: process.cwd(), contents: `
    export { mountV3PluginSettingsUi } from './src/v3-plugin-settings-ui';
    export { mountInitializationUi } from './src/initialization-ui';
    export { applyLibraryDialogChrome } from './src/library-dialog-chrome';
    export { mountLocalReadingStatsSettings } from './src/local-reading-stats-settings';
    export { setUiLocale, uiText } from './src/i18n';
  ` }, bundle: true, write: false,
    format: 'iife', globalName: 'settingsUi', plugins: [{ name: 'modal-host', setup(b) {
      b.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'host' }));
      b.onLoad({ filter: /.*/, namespace: 'host' }, () => ({ contents: `export class Modal {
        constructor() {
          this.containerEl = document.createElement('div'); this.containerEl.className = 'modal-container';
          this.containerEl.innerHTML = '<div class="modal-bg"></div><section class="modal"><header class="modal-header"><div class="modal-title"></div><button class="modal-close-button">×</button></header><div class="modal-content"></div></section>';
          this.modalEl = this.containerEl.querySelector('.modal'); this.contentEl = this.modalEl.querySelector('.modal-content');
          this.modalEl.querySelector('button').onclick = () => this.close();
        }
        setTitle(title) { this.modalEl.querySelector('.modal-title').textContent = title; }
        open() { document.body.append(this.containerEl); this.onOpen?.(); }
        close() { this.containerEl.remove(); this.onClose?.(); }
      }` }));
    } }] });
  bundle = result.outputFiles[0].text;
  try { browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" }); }
  catch (err) {
    // Skip only an identifiable environment limitation, not arbitrary renderer failures.
    unavailable = String(err).match(/error while loading shared libraries: ([^:\n]+)/)?.[1];
    if (!unavailable) throw err;
  }
});
after(async () => { await browser?.close(); });

for (const mobile of [false, true]) it(`aligns Settings switches, descriptions and the target selector (mobile=${mobile})`, async t => {
  if (unavailable) return t.skip(`Missing Chromium runtime library: ${unavailable}`);
  const page = await browser.newPage({ viewport: { width: mobile ? 360 : 900, height: 640 }, hasTouch: mobile });
  try {
    await page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1"><style>
      body{font:16px system-ui}.setting-item{display:flex}.setting-item-control{display:flex}
      .is-mobile .mod-settings input{width:100%!important;min-width:80px!important}
      .is-mobile .modal-container{position:absolute;top:24%;width:max-content;display:grid;justify-items:center}
      .is-mobile .modal{height:auto;width:100%;min-width:0;transform:translateY(12px)}
    </style><body class="${mobile ? 'is-mobile is-phone' : ''}"><main class="mod-settings"></main></body>`);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: bundle });
    await page.evaluate(mobile => {
      const ui = window.settingsUi;
      ui.setUiLocale('zh-CN');
      const pref = { language: 'zh-CN', languagePicked: true, quoteTemplate: '', quoteBacklinks: true, quoteBacklinkLabel: '', translateEnabled: false, translateTo: 'en' };
      ui.mountV3PluginSettingsUi({ root: document.querySelector('main'), mobile, app: {}, version: 'test', blocked: false,
        isCurrent: () => true, getPreferences: () => pref, savePreferences: async patch => Object.assign(pref, patch), previewQuote: () => '',
        mountLibrary: root => ui.mountLocalReadingStatsSettings({ root, mobile, isCurrent: () => true, uiText: ui.uiText, confirmClear: () => {},
          host: { subscribe: () => () => {}, ready: Promise.resolve(), snapshot: () => ({ status: 'ready', enabled: true }) } }) });
    }, mobile);
    for (const label of ['记录阅读时长', '启用翻译']) {
      const aligned = await page.getByRole('switch', { name: label }).evaluate(el => {
        const slot = el.parentElement.getBoundingClientRect();
        const y = slot.top + slot.height / 2;
        const hits = x => document.elementFromPoint(x, y) === el;
        if (slot.width !== 48 || slot.height < 44 || !hits(slot.left + 1) || !hits(slot.right - 1)
          || hits(slot.left - 1) || hits(slot.right + 1)) return false;
        const track = el.nextElementSibling.getBoundingClientRect();
        const name = el.closest('.setting-item').querySelector('.setting-item-name').getBoundingClientRect();
        return track.width === 42 && track.height === 24 && Math.abs((track.top + track.bottom - name.top - name.bottom) / 2) <= 1;
      });
      assert.ok(aligned, `native switch hit area and visible track are aligned for ${label}`);
    }
    await page.getByRole('switch', { name: '启用翻译' }).check();
    const target = page.locator('.obe-v3-mobile-translation-card').getByRole('combobox');
    await target.selectOption('zh-CN');
    assert.equal(await target.inputValue(), 'zh-CN');
    const rhythms = await page.locator('.obe-v3-stats-card, .obe-v3-translation-card').evaluateAll(cards => cards.map(card => {
      const header = card.querySelector('label'), desc = card.querySelector('.setting-item-description');
      return [getComputedStyle(desc).lineHeight, desc.getBoundingClientRect().top - header.getBoundingClientRect().bottom];
    }));
    assert.equal(rhythms.length, 2);
    assert.deepEqual(rhythms[0], rhythms[1], 'the cards share description line height and spacing below the switch row');
    if (!mobile) return;
    await page.evaluate(() => {
      const ui = window.settingsUi;
      const containerEl = document.createElement('div'); containerEl.className = 'modal-container';
      containerEl.innerHTML = '<div class="modal-bg"></div><section class="modal obe-initialization-modal"><header class="modal-header"><div class="modal-title"></div><button class="modal-close-button">×</button></header><div class="modal-content"></div></section>';
      document.body.append(containerEl);
      const modalEl = containerEl.querySelector('.modal');
      ui.applyLibraryDialogChrome({ containerEl, modalEl, close: () => containerEl.remove() }, 'initialization', true);
      ui.mountInitializationUi(modalEl.querySelector('.modal-content'), {
        isCurrent: () => true, vaultName: 'Test', inspect: async () => null,
      }, { switchLibrary: true });
    });
    const modal = page.locator('.obe-g2-initialization-modal');
    const size = await modal.boundingBox();
    assert.ok(size && size.width >= 359 && size.y >= 0 && size.y + size.height <= 641, JSON.stringify(size));
    assert.equal(await modal.locator('h2').evaluate(el => getComputedStyle(el).textAlign), 'center');
    await modal.getByRole('button', { name: '切换到另一个已有库' }).click({ trial: true });
    await modal.getByRole('button', { name: '新建空库并切换', exact: true }).click();
    await modal.locator('.obe-initialization-path').fill('Books/Test target');
    await modal.getByRole('button', { name: '返回', exact: true }).click();
    await modal.getByRole('button', { name: '切换到另一个已有库' }).click({ trial: true });
  } finally { await page.close(); }
});

it('mobile quote title and action row remain centered and tappable on a narrow screen', async t => {
  if (unavailable) return t.skip(`Missing Chromium runtime library: ${unavailable}`);
  const page = await browser.newPage({ viewport: { width: 320, height: 640 }, hasTouch: true });
  try {
    await page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1"><style>
      *{box-sizing:border-box}html,body{margin:0;height:100%;overflow:hidden}.modal-container{position:fixed;inset:0;display:flex;align-items:center;justify-content:center}.modal-bg{position:absolute;inset:0}.modal{position:relative;display:flex;flex-direction:column;background:white}.modal-header{flex:none}.modal-close-button{position:absolute}button{display:inline-flex}
    </style><body class="is-mobile is-phone"><main id="settings"></main></body>`);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: bundle });
    await page.evaluate(() => {
      const ui = window.settingsUi;
      ui.setUiLocale('en');
      const pref = { language: 'en', languagePicked: true, quoteTemplate: '', quoteBacklinks: true, quoteBacklinkLabel: '', translateEnabled: false, translateTo: 'en' };
      window.savedQuotePatch = null;
      ui.mountV3PluginSettingsUi({ root: document.querySelector('main'), mobile: true, app: {}, version: 'test', blocked: false,
        isCurrent: () => true, getPreferences: () => pref, savePreferences: async patch => {
          window.savedQuotePatch = { ...patch }; Object.assign(pref, patch);
        }, previewQuote: () => 'Synthetic quote preview', mountLibrary: () => {} });
    });

    const trigger = page.locator('.obe-v3-plugin-settings-reading button');
    await trigger.click();
    let modal = page.locator('.obe-g2-v3-quote-settings-modal');
    await modal.waitFor({ state: 'visible' });
    const title = modal.locator('.modal-title');
    assert.equal(await title.count(), 1, 'the native modal title is not duplicated');
    await title.evaluate(el => { el.textContent = 'Edit quote — a deliberately long title used to check centering on narrow mobile screens'; });

    const measureToolbar = () => modal.evaluate(node => {
      const toolbar = node.querySelector('.obe-v3-quote-editor-toolbar');
      const title = node.querySelector('.modal-title');
      const cancel = [...node.querySelectorAll('button')].find(el => el.textContent.trim() === 'Cancel');
      const save = [...node.querySelectorAll('button')].find(el => el.textContent.trim() === 'Save');
      const rect = el => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      const row = [...(toolbar?.querySelectorAll('.obe-g2-dialog-actions') ?? [])]
        .find(candidate => [cancel, title, save].every(el => el && candidate.contains(el)));
      const range = document.createRange();
      if (title) range.selectNodeContents(title);
      const textRects = [...range.getClientRects()].map(r => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom }));
      const modalRect = rect(node), titleRect = title && rect(title);
      const center = (r) => (r.left + r.right) / 2;
      const visible = el => {
        if (!el) return false;
        const s = getComputedStyle(el), r = el.getBoundingClientRect();
        return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      };
      const closes = [...node.querySelectorAll('button.modal-close-button,button.modal-header-button,button.obe-g2-sheet-close')].filter(visible);
      return {
        inToolbar: !!toolbar?.contains(title), rowFound: !!row,
        inOrder: !!row && !!(cancel.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING)
          && !!(title.compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING),
        modalRect, titleRect, cancelRect: cancel && rect(cancel), saveRect: save && rect(save), textRects,
        textCenters: textRects.map(r => Math.abs(center(r) - center(modalRect))),
        closeCount: closes.length, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth,
      };
    });

    const initial = await measureToolbar();
    assert.ok(initial.inToolbar && initial.rowFound && initial.inOrder, 'Cancel, .modal-title, and Save share the action row in that order');
    assert.ok(Math.abs((initial.titleRect.left + initial.titleRect.right - initial.modalRect.left - initial.modalRect.right) / 2) <= 4,
      `title box is geometrically centered in the sheet: ${JSON.stringify(initial)}`);
    assert.ok(initial.textRects.length > 0 && initial.textCenters.every(error => error <= 5),
      `each wrapped title line is centered in the sheet: ${JSON.stringify(initial)}`);
    assert.ok(initial.textRects.every(r => r.left >= initial.cancelRect.right - 1 && r.right <= initial.saveRect.left + 1),
      'the centered title text stays between Cancel and Save without overlap');
    assert.ok(initial.cancelRect.width >= 44 && initial.cancelRect.height >= 44 && initial.saveRect.width >= 44 && initial.saveRect.height >= 44,
      `the first-row actions retain 44px hit targets: ${JSON.stringify(initial)}`);
    assert.ok(initial.modalRect.left >= -1 && initial.modalRect.right <= 321 && initial.scrollWidth <= initial.clientWidth + 1,
      `the sheet fits 320px without horizontal overflow: ${JSON.stringify(initial)}`);
    assert.equal(initial.closeCount, 0, 'the redundant header X is not visible beside Cancel');

    const editor = modal.locator('.obe-v3-quote-editor');
    await editor.locator('textarea').focus();
    assert.equal(await editor.locator('.obe-v3-quote-hide-keyboard').count(), 0);
    const withKeyboardAction = await measureToolbar();
    for (const key of ['titleRect', 'cancelRect', 'saveRect']) {
      for (const edge of ['left', 'right', 'top', 'bottom']) {
        assert.ok(Math.abs(withKeyboardAction[key][edge] - initial[key][edge]) <= 1,
          `showing Hide keyboard does not move ${key}.${edge}`);
      }
    }
    await title.tap();
    const templateField = editor.locator('textarea');
    assert.equal(await templateField.evaluate(el => el === document.activeElement), false);

    async function tapCenter(target, label) {
      const point = await target.evaluate(el => {
        const r = el.getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2;
        const hit = document.elementFromPoint(x, y);
        return { x, y, width: r.width, height: r.height, hit: hit === el || el.contains(hit), inViewport: x >= 0 && y >= 0 && x < innerWidth && y < innerHeight };
      });
      assert.ok(point.width >= 44 && point.height >= 44 && point.inViewport && point.hit, `${label} has an unobscured in-viewport touch target: ${JSON.stringify(point)}`);
      await page.touchscreen.tap(point.x, point.y);
    }

    await templateField.focus();
    await editor.locator('.obe-v3-quote-editor-fields > label').first().locator('span').first().tap();
    assert.equal(await templateField.evaluate(el => el === document.activeElement), false, 'a label tap does not refocus its textarea');
    await templateField.focus();
    await editor.locator('.obe-v3-quote-editor-hint').first().tap();
    assert.equal(await templateField.evaluate(el => el === document.activeElement), false, 'a description tap dismisses the keyboard');
    await templateField.focus();
    await editor.locator('pre').tap();
    assert.equal(await templateField.evaluate(el => el === document.activeElement), false, 'a real touch on preview content dismisses the keyboard');

    const gutter = await modal.evaluate(el => {
      const r = el.getBoundingClientRect(), x = r.left + 4, y = (r.top + r.bottom) / 2;
      return { x, y, inModal: el.contains(document.elementFromPoint(x, y)) };
    });
    assert.ok(gutter.inModal, 'the blank modal gutter is inside the local dismissal surface');
    await templateField.focus();
    await page.touchscreen.tap(gutter.x, gutter.y);
    assert.equal(await templateField.evaluate(el => el === document.activeElement), false, 'a real touch in the modal gutter dismisses the keyboard');

    await templateField.focus();
    await editor.locator('pre').click();
    assert.equal(await templateField.evaluate(el => el === document.activeElement), false, 'click-only mobile hosts also dismiss the keyboard');

    await tapCenter(modal.getByRole('button', { name: 'Cancel', exact: true }), 'Cancel');
    await modal.waitFor({ state: 'detached' });
    assert.equal(await trigger.evaluate(el => document.activeElement === el), true, 'Cancel restores focus to its trigger');

    await trigger.click();
    modal = page.locator('.obe-g2-v3-quote-settings-modal');
    await modal.waitFor({ state: 'visible' });
    await modal.locator('.modal-title').evaluate(el => { el.textContent = 'Edit quote — a deliberately long title used to check centering on narrow mobile screens'; });
    const template = modal.locator('.obe-v3-quote-editor textarea');
    await template.fill('narrow-screen draft {text}');
    const save = modal.getByRole('button', { name: 'Save', exact: true });
    await save.waitFor({ state: 'visible' });
    await tapCenter(save, 'Save');
    await modal.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.savedQuotePatch?.quoteTemplate), 'narrow-screen draft {text}', 'the real touch click saves the edited draft');
  } finally { await page.close(); }
});

for (const mobile of [false, true]) it(mobile ? 'quote actions and draft survive a reduced visual viewport' : '900×700 desktop editor keeps the live preview and save action at the top', async t => {
  if (unavailable) return t.skip(`Missing Chromium runtime library: ${unavailable}`);
  const viewport = mobile ? { width: 390, height: 844 } : { width: 900, height: 700 };
  const page = await browser.newPage({ viewport, hasTouch: mobile });
  try {
    await page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1"><style>
      *{box-sizing:border-box}html,body{margin:0;height:100%;overflow:hidden}.modal-container{position:fixed;inset:0;display:flex;align-items:center;justify-content:center}.modal-bg{position:absolute;inset:0}.modal{position:relative;display:flex;flex-direction:column;background:white}.modal-header{flex:none}.modal-close-button{position:absolute}button{display:inline-flex}
    </style><main id="settings"></main>`);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: bundle });
    await page.evaluate(mobile => {
      if (mobile) {
        document.body.classList.add('is-mobile', 'is-phone');
        const viewport = Object.assign(new EventTarget(), { width: innerWidth, height: innerHeight, offsetLeft: 0, offsetTop: 0, scale: 1 });
        Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
      }
      const pref = { language: 'en', languagePicked: true, quoteTemplate: '', quoteBacklinks: true, quoteBacklinkLabel: '', translateEnabled: false, translateTo: 'en' };
      const fullPreview = '> Sample excerpt. [↩︎](...)\n\nNote:\nExample note\n\n— “Example book”';
      let failSave = !mobile;
      window.settingsUi.mountV3PluginSettingsUi({ root: document.querySelector('main'), mobile, app: {}, version: 'test', blocked: false,
        isCurrent: () => true, getPreferences: () => pref, savePreferences: async patch => {
          if (failSave) { failSave = false; throw new Error('Device write refused'); }
          Object.assign(pref, patch);
        },
        previewQuote: q => q.quoteTemplate ? 'Example quote: ' + q.quoteTemplate : fullPreview, mountLibrary: () => {} });
    }, mobile);
    const trigger = page.locator('.obe-v3-plugin-settings-reading button');
    await trigger.click();
    const editor = page.locator('.obe-v3-quote-editor'), template = editor.locator('textarea');
    {
      // Model a theme that paints an arrow via a repeated select background. Only our one marker should remain.
      await page.addStyleTag({ content: `select{background-image:linear-gradient(45deg,black,transparent);background-repeat:repeat}` });
      const layout = await editor.evaluate(el => {
        const node = s => el.querySelector(s), rect = s => node(s).getBoundingClientRect();
        const pre = node('pre'), scroll = node('.obe-v3-quote-editor-body'), picker = node('select').parentElement;
        return {
          image: getComputedStyle(node('select')).backgroundImage, appearance: getComputedStyle(node('select')).appearance,
          marker: getComputedStyle(picker, '::after').borderRightStyle, font: getComputedStyle(node('textarea')).fontSize,
          noInnerScroll: pre.scrollHeight <= pre.clientHeight + 1 && pre.scrollWidth <= pre.clientWidth + 1,
          allVisible: rect('pre').top >= rect('.obe-v3-quote-editor-body').top && rect('pre').bottom <= rect('.obe-v3-quote-editor-body').bottom + 1,
          fits: scroll.scrollHeight <= scroll.clientHeight + 1,
          twoColumns: rect('textarea').right < rect('.obe-v3-quote-editor-tools').left,
        };
      });
      const { fits, ...shared } = layout;
      if (!mobile) assert.ok(fits, 'the full desktop form fits');
      if (mobile) assert.ok((await editor.locator('select').boundingBox()).height >= 44, 'native picker retains its touch target');
      assert.deepEqual(shared, { image:'none', appearance:'none', marker:'solid', font:mobile ? '14px' : '13px', noInnerScroll:true, allVisible:true, twoColumns:!mobile });
      await template.fill('Long synthetic line\n'.repeat(80));
      assert.ok(await editor.locator('pre').evaluate(pre => pre.scrollHeight <= pre.clientHeight + 1 && pre.clientHeight > 700), 'long output expands instead of creating a preview scrollbar');
    }
    await template.fill('visible draft {text}');
    const changeHeight = height => page.evaluate(h => { visualViewport.height = h; visualViewport.dispatchEvent(new Event('resize')); }, height);
    if (mobile) {
      await editor.locator('input[type=text]').fill('source'); // Focus before the keyboard appears.
      await changeHeight(434);
      await page.waitForFunction(() => {
        const input = document.activeElement, box = input.getBoundingClientRect();
        const toolbar = document.querySelector('.obe-v3-quote-editor-toolbar').getBoundingClientRect();
        const body = document.querySelector('.obe-v3-quote-editor-body').getBoundingClientRect();
        return input.matches('input[type=text]') && box.top >= toolbar.bottom && box.bottom <= Math.min(435, body.bottom)
          && document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === input;
      });
    }
    const body = editor.locator('.obe-v3-quote-editor-body');
    await body.evaluate((el, atTop) => { el.scrollTop = atTop ? 0 : el.scrollHeight; }, mobile);
    assert.equal(await editor.locator('pre').textContent(), 'Example quote: visible draft {text}');
    const geometry = await editor.evaluate(el => {
      const bounds = s => el.querySelector(s).getBoundingClientRect();
      const body = bounds('.obe-v3-quote-editor-body'), preview = bounds('pre');
      const bar = bounds('.obe-v3-quote-editor-toolbar');
      const hit = document.elementFromPoint(preview.left + preview.width / 2, preview.bottom - 2);
      return { bodyTop: body.top, bodyBottom: body.bottom, previewBottom: preview.bottom, barTop: bar.top, barBottom: bar.bottom,
        visiblePreview: !!hit?.closest('pre') };
    });
    assert.ok(geometry.visiblePreview && geometry.previewBottom <= geometry.bodyBottom + 1, JSON.stringify(geometry));
    assert.ok(geometry.barBottom <= geometry.bodyTop + 1, JSON.stringify(geometry));
    const buttons = await editor.locator('.obe-v3-quote-editor-variables button').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
    assert.ok(buttons[0] === buttons[1] && buttons[2] === buttons[3] && buttons[0] < buttons[2]);
    assert.equal(await page.locator('.obe-g2-v3-quote-settings-modal .modal-title').evaluate(el => getComputedStyle(el).textAlign), 'center');
    if (mobile) {
      await editor.locator('.modal-title').tap();
      assert.equal(await editor.locator('input[type=text]').evaluate(el => document.activeElement === el), false);
      await changeHeight(viewport.height);
      await page.waitForFunction(() => !document.querySelector('.obe-g2-v3-quote-settings-modal').hasAttribute('data-viewport-visual-clipped'));
      const link = editor.locator('input[type=text]');
      await link.fill('source edited');
      // iOS host event without a visualViewport resize.
      await page.evaluate(() => dispatchEvent(new CustomEvent('keyboardWillShow', { detail: { keyboardHeight: 410 } })));
      await page.waitForFunction(() => document.querySelector('.obe-g2-v3-quote-settings-modal').getBoundingClientRect().bottom <= 435);
      await editor.locator('.modal-title').tap();
      assert.equal(await editor.locator('input[type=text]').evaluate(el => document.activeElement === el), false);
      await page.evaluate(() => dispatchEvent(new Event('keyboardDidHide')));
      await page.waitForFunction(() => document.querySelector('.obe-g2-v3-quote-settings-modal').getBoundingClientRect().bottom >= 843);
      assert.equal(await link.inputValue(), 'source edited');
    }
    assert.equal(await template.inputValue(), 'visible draft {text}');
    await editor.locator('.obe-g2-dialog-primary').click();
    if (!mobile) {
      const footer = editor.locator('.obe-v3-quote-editor-toolbar');
      await footer.getByRole('button', { name: 'Retry' }).waitFor();
      assert.deepEqual(await footer.getByRole('button').allTextContents(), ['Cancel', 'Retry']);
      assert.equal(await template.inputValue(), 'visible draft {text}');
      const readable = await footer.getByRole('status').evaluate(node => {
        const text = document.createRange(); text.selectNodeContents(node);
        const bounds = text.getBoundingClientRect(), p = node.getBoundingClientRect();
        const actions = node.parentElement.querySelector('.obe-g2-dialog-actions').getBoundingClientRect();
        return bounds.height > 0 && bounds.bottom <= p.bottom + 1 && actions.bottom <= p.top + 1 && node.clientHeight >= node.scrollHeight;
      });
      assert.ok(readable, 'the entire error fits below Cancel and Retry');
      await footer.getByRole('button', { name: 'Retry' }).click();
    }
    await trigger.click();
    assert.equal(await template.inputValue(), 'visible draft {text}');
  } finally { await page.close(); }
});
