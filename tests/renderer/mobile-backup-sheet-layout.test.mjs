import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

let browser, styles, browserLaunchError;
before(async () => {
  styles = await readFile(new URL('../../styles.css', import.meta.url), 'utf8');
  try { browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" }); }
  catch (error) { browserLaunchError = error; }
});
after(async () => { await browser?.close(); });
function skipIfBrowserUnavailable(testContext) {
  if (!browserLaunchError) return false;
  const missingLibrary = String(browserLaunchError).match(/error while loading shared libraries: ([^\n]+)/)?.[1];
  testContext.skip(`Chromium runtime unavailable${missingLibrary ? `; missing ${missingLibrary}` : ''}`);
  return true;
}

function shell(screen, rowCount = 1, mobile = true, busy = false, noteInSecondRow = false) {
  const rows = Array.from({ length: rowCount }, (_, index) => `<p>Review item ${index + 1}: a long enough detail to exercise the bounded panel body.</p>`).join('');
  const catalogRows = Array.from({ length: rowCount }, (_, index) => `<div class="obe-v3-asset-import-book${noteInSecondRow && index === 1 ? "" : " obe-v3-asset-import-book-without-note"}"><label class="obe-v3-preserve-choice obe-v3-asset-import-book-label"><input type="checkbox"><span>Book ${index + 1}</span></label><div class="obe-v3-asset-import-book-status">Available to restore</div>${noteInSecondRow && index === 1 ? '<button class="obe-v3-asset-import-note-action">Open note</button>' : ''}</div>`).join('');
  const confirmRows = ['Source', 'Backup contents', 'Target folder', 'Workspace association'].map(label => `<div class="obe-v3-restore-confirm-row"><dt>${label}</dt><dd>Verified restore information</dd></div>`).join('');
  const catalog = `<section class="obe-v3-restore-card"><details class="obe-v3-backup-source-picker"><summary>Selected backup source</summary></details>
    <div class="obe-v3-backup-catalog-summary"><div class="obe-v3-restore-selection"><div class="obe-v3-backup-catalog-line"><strong>test-library.zip</strong><span>Full backup · ${rowCount} books</span></div><details class="obe-v3-backup-technical-details"><summary>Technical details</summary></details></div></div>
    <section class="obe-v3-asset-import-panel">
      <div class="obe-v3-asset-import-controls"><label class="obe-v3-backup-field">Filter books by title<input class="obe-v3-asset-import-search" type="search"></label><div class="obe-v3-asset-import-selection-summary">Selected: 0</div>
        <div class="obe-v3-asset-import-tools"><button>Select all eligible</button><button>Recheck availability</button></div></div>
      <div class="obe-v3-asset-import-selection">${catalogRows}</div>
    </section></section>`;
  const confirm = screen === 'record-review' || screen === 'workspace-confirm';
  const hostClasses = mobile ? ' obe-g2-library-sheet-host obe-v3-backup-sheet-host' : '';
  const modalClasses = mobile ? ' obe-g2-lifecycle-modal obe-v3-backup-modal-mobile' : '';
  const content = screen === 'catalog' ? catalog
    : screen === 'record-review'
      ? `<section class="obe-v3-backup-record-review"><div class="obe-v3-backup-record-review obe-g2-dialog obe-g2-record-import">
          <div class="obe-g2-dialog-body obe-v3-backup-record-review-body">${rows}</div>
          <footer class="obe-v3-backup-record-footer"><button class="obe-v3-backup-record-cancel">Cancel</button><button class="obe-v3-backup-record-replace">Replace records</button></footer>
        </div></section>`
      : screen === 'source' ? '<details class="obe-v3-backup-source-picker obe-v3-backup-source-initial" open><summary>Choose a backup</summary><button class="obe-v3-backup-import">Choose ZIP</button></details>'
        : screen === 'workspace-confirm' ? `${rows}<dl class="obe-v3-restore-confirm-fields">${confirmRows}</dl><details class="obe-v3-backup-technical-details"><summary>Technical details</summary></details>`
          : confirm ? rows : '<section class="obe-v3-backup-start"><div class="obe-v3-backup-summary">Entire reading library, including originals and saved reading records.</div><button class="obe-v3-backup-create">Save backup</button></section>';
  const statebar = `<div class="obe-v3-backup-statebar"${busy ? '' : ' hidden'}><div class="obe-v3-backup-statebar-text">Restoring selected books</div>${busy ? '<button class="obe-v3-backup-stop">Stop task</button><button class="obe-v3-backup-task-details">View details</button>' : ''}</div>`;
  const footerHidden = screen === 'record-review' || (!busy && (screen === 'backup' || screen === 'source'));
  const outerFooter = `<footer class="obe-v3-backup-footer"${footerHidden ? ' hidden' : ''}><div class="obe-v3-backup-footer-summary">${confirm ? 'Review the selected operation.' : ''}</div><button class="obe-v3-backup-cancel"${busy ? ' hidden' : ''}>Cancel</button><button class="obe-v3-backup-primary"${busy ? ' disabled aria-busy="true"' : ''}>${screen === 'record-review' ? 'Replace records' : 'Restore to this directory'}</button></footer>`;
  return `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>${styles}</style><style>
    html,body{margin:0;width:100%;height:100%;overflow:hidden}
    body{font:15px/1.5 system-ui,sans-serif;--background-primary:#fff;--background-secondary:#eee;--text-normal:#222;--text-muted:#666;--interactive-accent:#6046bf;--background-modifier-border:#ccc}
    #toolbar{position:fixed;z-index:10;inset:auto 0 0;height:52px;background:#ddd}
    .modal-container{position:fixed;inset:0;z-index:100;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:24px;background:rgba(0,0,0,.28)}
    .modal-bg{position:absolute;inset:0}
    .modal{position:relative;display:flex;flex-direction:column;box-sizing:border-box;min-width:0;max-width:100%;max-height:100%;background:var(--background-primary)}
    .modal-header{position:relative;flex:none;min-width:0;height:52px}
    .modal-content{display:flex;flex:1 1 auto;flex-direction:column;min-width:0;min-height:0;max-height:none;overflow:hidden}
    .modal-close-button{position:absolute}
    @media(max-width:390px){.modal-container{padding:0}}
  </style><button id="toolbar">Host toolbar action</button>
    <div class="modal-container${hostClasses}"><div class="modal-bg"></div>
      <section class="modal${modalClasses} obe-v3-backup-modal"${mobile ? ` data-obe-backup-screen="${screen}"` : ''}>
        <header class="modal-header"><div class="modal-title">${confirm ? 'Confirm restore' : 'Backup and restore'}</div><button class="modal-close-button" aria-label="Close"></button></header>
        <div class="modal-content"><section class="obe-v3-backup-restore" data-obe-backup-screen="${screen}" data-obe-backup-busy="${busy}"${footerHidden ? ' data-backup-footer-hidden' : ''}>
          <header class="obe-v3-backup-header"><button class="obe-v3-backup-back">Back</button><h2 class="obe-v3-backup-heading">${confirm ? 'Confirm restore' : 'Backup and restore'}</h2></header>
          ${statebar}
          <nav class="obe-v3-backup-workflows"><button>Backup</button><button>Restore</button></nav>
          <div class="obe-v3-backup-body">${content}</div>
          ${outerFooter}
        </section></div>
      </section>
    </div>`;
}

async function open(width, height, screen, rows = 1, busy = false, noteInSecondRow = false) {
  const page = await browser.newPage({ viewport: { width, height }, isMobile: width <= 430, hasTouch: width <= 430 });
  await page.setContent(shell(screen, rows, width <= 430, busy, noteInSecondRow));
  await page.evaluate(() => { window.__toolbarClicks = 0; document.querySelector('#toolbar').addEventListener('click', () => window.__toolbarClicks++); });
  return page;
}

it('only puts the catalog status beside the title when there is room and no note action', async t => {
  if (skipIfBrowserUnavailable(t)) return;
  for (const [width, expectedColumns] of [[900, ['2', '1']], [390, ['1', '1']]]) {
    const page = await open(width, 800, 'catalog', 2, false, true);
    try {
      const columns = await page.locator('.obe-v3-asset-import-book-status').evaluateAll(statuses =>
        statuses.map(status => getComputedStyle(status).gridColumn));
      assert.deepEqual(columns, expectedColumns, `viewport width ${width}`);
    } finally { await page.close(); }
  }
});

it('keeps the native mobile sheet short for the backup start and blocks the host toolbar', async t => {
  if (skipIfBrowserUnavailable(t)) return;
  const page = await open(390, 844, 'backup');
  try {
    await page.mouse.click(12, 824);
    const geometry = await page.evaluate(() => {
      const modal = document.querySelector('.modal'), container = document.querySelector('.modal-container');
      const box = modal.getBoundingClientRect(), point = { x: 12, y: innerHeight - 20 };
      const hit = document.elementFromPoint(point.x, point.y);
      return { width: box.width, height: box.height, left: box.left, bottom: box.bottom,
        container: container.getBoundingClientRect().toJSON(), toolbarTarget: hit?.id || hit?.className,
        targetInsideNativeOverlay: !!hit?.closest('.modal-container'),
        overlayPointerEvents: getComputedStyle(container).pointerEvents,
        footerDisplay: getComputedStyle(document.querySelector('.obe-v3-backup-footer')).display,
        createBackground:getComputedStyle(document.querySelector('.obe-v3-backup-create')).backgroundColor,
        createColor:getComputedStyle(document.querySelector('.obe-v3-backup-create')).color,
        toolbarClicks: window.__toolbarClicks };
    });
    assert.ok(Math.abs(geometry.width - 390) <= 1, JSON.stringify(geometry));
    assert.ok(geometry.height < 844 * 0.78, `short first state must size to its content: ${JSON.stringify(geometry)}`);
    assert.ok(Math.abs(geometry.bottom - 844) <= 1, JSON.stringify(geometry));
    assert.equal(geometry.footerDisplay, 'none', 'the backup start has no fixed action footer');
    assert.equal(geometry.createBackground, 'rgb(34, 34, 34)'); assert.equal(geometry.createColor, 'rgb(255, 255, 255)');
    assert.equal(geometry.targetInsideNativeOverlay, true, 'the drawer/backdrop receives touches over the host toolbar');
    assert.equal(geometry.toolbarClicks, 0, 'the host toolbar cannot receive a covered touch');
    assert.equal(geometry.overlayPointerEvents, 'auto');
  } finally { await page.close(); }
});

it('keeps the desktop launch point off the backdrop when the verified catalog collapses to a short result', async t => {
  if (skipIfBrowserUnavailable(t)) return;
  for (const preserveHeight of [false, true]) {
    const page = await open(1024, 800, 'catalog', 20, false);
    try {
      const point = await page.evaluate(preserve => {
        const modal = document.querySelector('.obe-v3-backup-modal');
        const primary = modal.querySelector('.obe-v3-backup-primary');
        const position = primary.getBoundingClientRect();
        window.__backupStarts = window.__dismissals = 0;
        document.querySelector('.modal-bg').addEventListener('click', () => window.__dismissals++);
        primary.addEventListener('click', () => {
          window.__backupStarts++;
          if (preserve) modal.style.setProperty('--obe-v3-backup-launch-height', `${modal.getBoundingClientRect().height}px`);
          modal.querySelector('.obe-v3-backup-body').textContent = 'Selected-book task finished';
          modal.querySelector('.obe-v3-backup-footer').hidden = true;
        });
        return { x: position.left + position.width / 2, y: position.top + position.height / 2 };
      }, preserveHeight);
      await page.mouse.click(point.x, point.y);
      await page.mouse.click(point.x, point.y);
      const counts = await page.evaluate(() => ({ starts: window.__backupStarts, closes: window.__dismissals }));
      assert.deepEqual(counts, { starts: 1, closes: preserveHeight ? 0 : 1 });
    } finally { await page.close(); }
  }
});

it('keeps the disabled primary in the footer and separates Stop in the fixed statebar while busy', async t => {
  if (skipIfBrowserUnavailable(t)) return;
  const page = await open(390, 844, 'catalog', 20, true);
  try {
    const geometry = await page.evaluate(() => {
      const footer = document.querySelector('.obe-v3-backup-footer'), statebar = document.querySelector('.obe-v3-backup-statebar');
      const body = document.querySelector('.obe-v3-backup-body');
      const primary = footer.querySelector('.obe-v3-backup-primary'), stop = statebar.querySelector('.obe-v3-backup-stop');
      const primaryBox = primary.getBoundingClientRect(), stopBox = stop.getBoundingClientRect();
      const statebarTop = statebar.getBoundingClientRect().top;
      body.scrollTop = body.scrollHeight;
      return { footerDisplay:getComputedStyle(footer).display, primaryDisplay:getComputedStyle(primary).display,
        primaryDisabled:primary.disabled, primaryBusy:primary.getAttribute('aria-busy'), stopDisplay:getComputedStyle(stop).display,
        stopInFooter:footer.contains(stop), stopInStatebar:statebar.contains(stop), stopTop:stopBox.top, stopBottom:stopBox.bottom,
        primaryTop:primaryBox.top, footerBottom:footer.getBoundingClientRect().bottom, viewportHeight:innerHeight,
        bodyScroll:body.scrollTop, statebarTop, statebarTopAfter:statebar.getBoundingClientRect().top };
    });
    assert.equal(geometry.footerDisplay, 'flex');
    assert.notEqual(geometry.primaryDisplay, 'none');
    assert.equal(geometry.primaryDisabled, true);
    assert.equal(geometry.primaryBusy, 'true');
    assert.notEqual(geometry.stopDisplay, 'none');
    assert.equal(geometry.stopInFooter, false);
    assert.equal(geometry.stopInStatebar, true);
    assert.ok(geometry.stopBottom < geometry.primaryTop, `Stop has a separate hit region above the primary: ${JSON.stringify(geometry)}`);
    assert.ok(geometry.bodyScroll > 0, JSON.stringify(geometry));
    assert.equal(geometry.statebarTopAfter, geometry.statebarTop, 'the top statebar does not move with the scrolling catalog body');
    assert.ok(Math.abs(geometry.footerBottom - geometry.viewportHeight) <= 1, JSON.stringify(geometry));
  } finally { await page.close(); }
});

it('hides the source disclosure summary only in the open initial-source state', async t => {
  if (skipIfBrowserUnavailable(t)) return;
  const page = await open(390, 844, 'source');
  try {
    const summary = page.locator('.obe-v3-backup-source-picker > summary');
    assert.equal(await summary.evaluate(element => getComputedStyle(element).display), 'none');
    const zipButton = page.locator('.obe-v3-backup-import');
    assert.deepEqual(await zipButton.evaluate(element => [getComputedStyle(element).backgroundColor, getComputedStyle(element).color]), ['rgb(34, 34, 34)', 'rgb(255, 255, 255)']);
    await page.locator('.obe-v3-backup-source-picker').evaluate(element => element.classList.remove('obe-v3-backup-source-initial'));
    assert.notEqual(await summary.evaluate(element => getComputedStyle(element).display), 'none');
  } finally { await page.close(); }
});

for (const screen of ['record-review', 'workspace-confirm']) {
  it(`keeps ${screen} actions side by side while only the bounded body scrolls`, async t => {
    if (skipIfBrowserUnavailable(t)) return;
    const page = await open(390, 844, screen, 60);
    try {
      const geometry = await page.evaluate(() => {
        const root = document.querySelector('.obe-v3-backup-restore'), modal = document.querySelector('.modal');
        const recordReview = root.dataset.obeBackupScreen === 'record-review';
        const body = root.querySelector(recordReview ? '.obe-v3-backup-record-review-body' : '.obe-v3-backup-body');
        const footer = root.querySelector(recordReview ? '.obe-v3-backup-record-footer' : '.obe-v3-backup-footer');
        const buttons = [...footer.querySelectorAll('button')].map(button => {
          const rect = button.getBoundingClientRect(); return { text:button.textContent.trim(), x:rect.x, right:rect.right, width:rect.width, height:rect.height };
        });
        const before = { bodyTop:body.getBoundingClientRect().top, footerTop:footer.getBoundingClientRect().top };
        body.scrollTop = body.scrollHeight;
        return { modal:modal.getBoundingClientRect().toJSON(), viewportHeight:innerHeight,
          bodyClient:body.clientHeight, bodyScroll:body.scrollHeight, bodyTop:before.bodyTop,
          footerTop:before.footerTop, footerTopAfter:footer.getBoundingClientRect().top, buttons,
          tabsDisplay:getComputedStyle(root.querySelector('.obe-v3-backup-workflows')).display,
          backDisplay:getComputedStyle(root.querySelector('.obe-v3-backup-back')).display,
          footerGrid:getComputedStyle(footer).gridTemplateColumns,
          contentBottomPadding:getComputedStyle(modal.querySelector('.modal-content')).paddingBottom,
          footerBottomPadding:getComputedStyle(footer).paddingBottom,
          confirmRows:recordReview ? [] : [...root.querySelectorAll('.obe-v3-restore-confirm-row')].map(row => ({ display:getComputedStyle(row).display, width:row.getBoundingClientRect().width })),
          technicalDetailsOpen:recordReview ? null : root.querySelector('.obe-v3-backup-technical-details').open };
      });
      assert.ok(geometry.modal.height <= geometry.viewportHeight, JSON.stringify(geometry));
      assert.ok(geometry.bodyScroll > geometry.bodyClient && geometry.bodyClient > 0, JSON.stringify(geometry));
      assert.equal(geometry.footerTopAfter, geometry.footerTop, 'scrolling body content does not move the footer');
      assert.equal(geometry.tabsDisplay, 'none'); assert.equal(geometry.backDisplay, 'none');
      assert.equal(geometry.buttons.length, 2);
      assert.ok(geometry.buttons[0].x < geometry.buttons[1].x, `cancel is left of commit: ${JSON.stringify(geometry.buttons)}`);
      assert.ok(geometry.buttons.every(button => button.width >= 44 && button.height >= 44), JSON.stringify(geometry.buttons));
      assert.equal(geometry.contentBottomPadding, '0px', 'the native content adds no second bottom safe-area inset');
      assert.equal(geometry.footerBottomPadding, '12px', 'the footer owns the single minimum bottom inset');
      if (screen === 'workspace-confirm') {
        assert.equal(geometry.confirmRows.length, 4);
        assert.ok(geometry.confirmRows.every(row => row.display === 'grid' && row.width > 0), JSON.stringify(geometry.confirmRows));
        assert.equal(geometry.technicalDetailsOpen, false, 'technical details stay folded in the confirmation view');
      }
    } finally { await page.close(); }
  });
}

it('uses a centered, approximately 650px natural-height desktop Modal', async t => {
  if (skipIfBrowserUnavailable(t)) return;
  const page = await open(1280, 900, 'backup');
  try {
    const geometry = await page.evaluate(() => {
      const modal = document.querySelector('.modal').getBoundingClientRect();
      return { left:modal.left, right:modal.right, top:modal.top, bottom:modal.bottom, width:modal.width, height:modal.height };
    });
    assert.ok(Math.abs(geometry.width - 650) <= 1, JSON.stringify(geometry));
    assert.ok(Math.abs((geometry.left + geometry.right) / 2 - 640) <= 1, JSON.stringify(geometry));
    assert.ok(Math.abs((geometry.top + geometry.bottom) / 2 - 450) <= 1, JSON.stringify(geometry));
    assert.ok(geometry.height < 500, `short desktop state must not fill the modal max-height: ${JSON.stringify(geometry)}`);
  } finally { await page.close(); }
});

it('keeps the source summary and four selectable catalog rows in the first 1024x800 desktop view', async t => {
  if (skipIfBrowserUnavailable(t)) return;
  const page = await open(1024, 800, 'catalog', 4);
  try {
    const geometry = await page.evaluate(() => {
      const modal = document.querySelector('.modal').getBoundingClientRect();
      const body = document.querySelector('.obe-v3-backup-body'), bodyBox = body.getBoundingClientRect();
      const source = document.querySelector('.obe-v3-backup-source-picker');
      const summary = document.querySelector('.obe-v3-backup-catalog-summary');
      const tools = document.querySelector('.obe-v3-asset-import-tools');
      const toolButtons = [...tools.querySelectorAll('button')].map(button => button.getBoundingClientRect());
      const rows = [...document.querySelectorAll('.obe-v3-asset-import-book')].map(row => {
        const rect = row.getBoundingClientRect(), checkbox = row.querySelector('input[type="checkbox"]');
        return { top:rect.top, bottom:rect.bottom, height:rect.height, checkboxVisible:checkbox.getBoundingClientRect().height > 0 };
      });
      return { modalWidth:modal.width, bodyClient:body.clientHeight, bodyScroll:body.scrollHeight, bodyTop:bodyBox.top, bodyBottom:bodyBox.bottom,
        sourceBeforeSummary:!!(source.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING),
        toolCount:toolButtons.length, toolsShareLine:toolButtons.length === 2 && Math.abs(toolButtons[0].top - toolButtons[1].top) <= 1, rows };
    });
    assert.ok(Math.abs(geometry.modalWidth - 650) <= 1, JSON.stringify(geometry));
    assert.equal(geometry.sourceBeforeSummary, true, 'the compact source/count summary follows source selection');
    assert.equal(geometry.toolCount, 2);
    assert.equal(geometry.toolsShareLine, true, 'selection utilities share one compact control line');
    assert.equal(geometry.rows.length, 4);
    assert.ok(geometry.bodyClient > 0 && geometry.bodyScroll <= geometry.bodyClient + 1, `catalog fits without scrolling: ${JSON.stringify(geometry)}`);
    assert.ok(geometry.rows.every(row => row.top >= geometry.bodyTop && row.bottom <= geometry.bodyBottom && row.checkboxVisible && row.height >= 44), JSON.stringify(geometry));
    for (const checkbox of await page.locator('.obe-v3-asset-import-book input[type="checkbox"]').all()) {
      await checkbox.check();
      assert.equal(await checkbox.isChecked(), true, "each of the four initial options is pointer-selectable");
    }
  } finally { await page.close(); }
});

it('keeps restore actions above mobile system navigation and uses the visible viewport inset only once', async t => {
  if (skipIfBrowserUnavailable(t)) return;

  for (const { width, height, platform, safe, covered, system, screen } of [
    { width: 360, height: 640, platform: 'android', safe: 0, covered: 0, system: 48, screen: 'workspace-confirm' },
    { width: 640, height: 360, platform: 'android', safe: 60, covered: 0, system: 60, screen: 'workspace-confirm' },
    { width: 288, height: 592, platform: 'android', safe: 0, covered: 160, system: 160, screen: 'workspace-confirm' },
    { width: 360, height: 640, platform: 'android', safe: 0, covered: 0, system: 48, screen: 'record-review' },
    { width: 390, height: 844, platform: 'ios', safe: 34, covered: 0, system: 34, screen: 'workspace-confirm' },
  ]) {
    const page = await browser.newPage({ viewport: { width, height }, isMobile: true, hasTouch: true });
    try {
      await page.setContent(shell(screen, 40, true));
      const geometry = await page.evaluate(({ platform, safe, covered, system, screen }) => {
        document.body.classList.add('is-mobile', `is-${platform}`);
        document.body.style.setProperty('--safe-area-inset-bottom', `${safe}px`);
        const shadow = document.createElement('div');
        shadow.style.cssText = `position:fixed;z-index:1000;inset:auto 0 0;height:${system}px`;
        document.body.append(shadow);

        const modal = document.querySelector('.obe-v3-backup-modal');
        if (covered) {
          modal.toggleAttribute('data-viewport-visual-clipped', true);
          modal.style.setProperty('--obe-home-library-overlay-bottom', `${covered}px`);
        }
        const recordReview = screen === 'record-review';
        const footer = modal.querySelector(recordReview ? '.obe-v3-backup-record-footer' : '.obe-v3-backup-footer');
        const body = modal.querySelector(recordReview ? '.obe-v3-backup-record-review-body' : '.obe-v3-backup-body');
        const buttons = [...footer.querySelectorAll('button')].map(button => {
          const rect = button.getBoundingClientRect();
          return {
            height: rect.height, bottom: rect.bottom,
            reachable: document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 2) === button,
          };
        });
        return {
          limit: innerHeight - system, padding: parseFloat(getComputedStyle(footer).paddingBottom),
          bodyHeight: body.clientHeight, scrollable: body.scrollHeight > body.clientHeight, buttons,
        };
      }, { platform, safe, covered, system, screen });
      const input = JSON.stringify({ width, height, platform, safe, covered, system, screen, geometry });
      assert.ok(geometry.bodyHeight > 0 && geometry.scrollable, input);
      assert.equal(geometry.padding, Math.max(height <= 500 && screen === 'workspace-confirm' ? 8 : 12, system - covered), input);
      assert.equal(geometry.buttons.length, 2, input);
      assert.ok(geometry.buttons.every(button => button.height >= 44 && button.bottom <= geometry.limit && button.reachable), input);
    } finally {
      await page.close();
    }
  }
});

it('applies short-viewport sheet geometry only to the catalog and preserves the body inset when the footer hides', async t => {
  if (skipIfBrowserUnavailable(t)) return;
  const bundle = await build({ entryPoints: ['src/library-overlay-viewport.ts'], bundle: true, write: false,
    format: 'iife', globalName: 'viewport' });
  const page = await open(390, 400, 'catalog', 16);
  try {
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(() => {
      const host = document.querySelector('.modal-container');
      window.viewport.mountBackupOverlayViewport(host, host.querySelector('.modal'), host.querySelector('.modal-content'));
    });
    const measure = () => page.evaluate(() => {
      const modal = document.querySelector('.modal'), root = modal.querySelector('.obe-v3-backup-restore');
      const body = getComputedStyle(root.querySelector('.obe-v3-backup-body'));
      return { top: modal.getBoundingClientRect().top, bottom: modal.getBoundingClientRect().bottom,
        compact: modal.hasAttribute('data-backup-short-catalog'),
        clipped: modal.hasAttribute('data-viewport-visual-clipped'), padding: body.paddingBlockEnd };
    });
    assert.deepEqual(await measure(), { top: 0, bottom: 400, compact: true, clipped: false, padding: '12px' });

    await page.evaluate(() => {
      const root = document.querySelector('.obe-v3-backup-restore');
      root.querySelector('.obe-v3-backup-footer').hidden = true;
      root.setAttribute('data-backup-footer-hidden', '');
    });
    assert.equal((await measure()).padding, '20px');

    await page.evaluate(() => {
      const modal = document.querySelector('.modal'), root = modal.querySelector('.obe-v3-backup-restore');
      root.dataset.obeBackupScreen = modal.dataset.obeBackupScreen = 'source';
    });
    const source = await measure();
    assert.equal(source.compact, true);
    assert.equal(source.bottom, 400);
    assert.ok(source.top >= 400 * 0.22, JSON.stringify(source));
  } finally { await page.close(); }
});

it('keeps the restore filter above native and visual keyboards without moving the document', async t => {
  if (skipIfBrowserUnavailable(t)) return;
  const bundle = await build({ entryPoints: ['src/library-overlay-viewport.ts'], bundle: true, write: false,
    format: 'iife', globalName: 'viewport' });
  const page = await open(360, 640, 'catalog', 16, true);
  try {
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(() => {
      document.body.classList.add('is-android');
      const find = selector => document.querySelector(selector);
      find('.modal-header').style.height = '92px';
      const visual = Object.assign(new EventTarget(), { width: 360, height: 640, offsetLeft: 0, offsetTop: 0 });
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: visual });
      window.release = window.viewport.mountBackupOverlayViewport(find('.modal-container'), find('.modal'), find('.modal-content'));
      find('input[type=search]').focus();
      window.key = (name, height) => window.dispatchEvent(new CustomEvent(name, { detail: { keyboardHeight: height } }));
      window.key('keyboardWillShow', 287);
    });
    const check = async (bottom, value) => {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const state = await page.evaluate(() => {
        const field = document.querySelector('input[type=search]'), box = field.getBoundingClientRect();
        const sheet = document.querySelector('.modal').getBoundingClientRect();
        const inside = [box.top + 2, box.bottom - 2].every(y => document.elementFromPoint(box.x + 12, y) === field);
        return { top: box.top, bottom: box.bottom, sheet: sheet.bottom, focused: document.activeElement === field,
          value: field.value, inside, pageY: window.scrollY };
      });
      assert.ok(state.inside && state.focused && state.top >= 0 && state.bottom <= bottom, JSON.stringify(state));
      assert.ok(Math.abs(state.sheet - bottom) <= 1, JSON.stringify(state));
      assert.equal(state.value, value);
      assert.equal(state.pageY, 0);
    };
    await page.keyboard.type('Orbit');
    await check(353, 'Orbit');
    await page.evaluate(() => {
      visualViewport.height = 353; visualViewport.dispatchEvent(new Event('resize'));
      window.key('keyboardDidShow', 287);
    });
    await check(353, 'Orbit');
    await page.setViewportSize({ width: 360, height: 353 });
    await check(353, 'Orbit');
    await page.evaluate(() => {
      window.key('keyboardDidHide');
      visualViewport.height = 640; visualViewport.dispatchEvent(new Event('resize'));
    });
    await page.setViewportSize({ width: 360, height: 640 });
    await check(640, 'Orbit');
    assert.equal(await page.locator('[data-backup-short-catalog]').count(), 0);
    await page.evaluate(() => document.body.style.setProperty('--keyboard-height', '287px'));
    await check(353, 'Orbit');
    await page.locator('.obe-v3-asset-import-tools button').first().focus();
    const bottomOnBlur = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      return document.querySelector('.modal').getBoundingClientRect().bottom;
    });
    assert.equal(bottomOnBlur, 353);
    await page.locator('input[type=search]').focus();
    await page.evaluate(() => document.body.style.removeProperty('--keyboard-height'));
    await check(640, 'Orbit');
    await page.setViewportSize({ width: 640, height: 176 });
    await page.evaluate(() => {
      document.body.style.setProperty('--keyboard-height', '160px');
      visualViewport.width = 640; visualViewport.height = 176; visualViewport.dispatchEvent(new Event('resize'));
    });
    await page.keyboard.press('Control+a'); await page.keyboard.insertText('测试');
    await check(176, '测试');
    await page.evaluate(() => window.key('keyboardDidShow', 160));
    await check(176, '测试');
    await page.setViewportSize({ width: 640, height: 360 });
    await check(176, '测试');
    await page.evaluate(() => {
      window.key('keyboardDidHide');
      document.body.style.removeProperty('--keyboard-height');
      Object.assign(visualViewport, { width: 360, height: 640 });
    });
    await page.setViewportSize({ width: 360, height: 640 });
    await check(640, '测试');
    await page.setViewportSize({ width: 632, height: 360 });
    await page.evaluate(() => {
      Object.assign(visualViewport, { width: 632, height: 360 });
      document.body.style.setProperty('--keyboard-height', '160px');
    });
    await check(200, '测试');
    await page.evaluate(() => { window.release(); window.key('keyboardWillShow', 150); });
    assert.equal(await page.locator('[data-backup-short-catalog],[data-viewport-visual-clipped]').count(), 0);
  } finally { await page.close(); }
});
