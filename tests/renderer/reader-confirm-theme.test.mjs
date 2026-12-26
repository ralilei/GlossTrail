import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

const css = await readFile(new URL('../../styles.css', import.meta.url), 'utf8');

test('confirmation actions and workspace details remain readable under opposing reader and host themes', async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== '1' });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true });
    await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>${css}
        body.is-mobile button:not(.clickable-icon) { background:var(--background-secondary) !important; }
      </style><body class="is-mobile is-android">
      <div class="modal obe-confirm-modal">
        <div class="obe-confirm-modal__content">
          <h2 class="obe-confirm-modal__title">Delete 2 selected records?</h2>
          <p class="obe-confirm-modal__body">Attached notes will also be deleted.</p>
          <details class="obe-confirm-modal__associations"><summary>Workspace associations</summary></details>
          <div class="obe-confirm-modal__actions">
            <button class="obe-confirm-modal__cancel">Cancel</button>
            <button class="obe-confirm-modal__confirm">Delete</button>
          </div>
        </div>
      </div></body>`);

    const darkHost = {
      '--text-normal': '#eeeeee', '--background-secondary': '#353535',
      '--background-modifier-border': '#444444', '--interactive-accent': '#5a428a', '--text-on-accent': '#ffffff',
    };
    const lightHost = {
      '--text-normal': '#222222', '--background-secondary': '#eeeeee',
      '--background-modifier-border': '#dddddd', '--interactive-accent': '#453168', '--text-on-accent': '#ffffff',
    };
    const einkReader = { bg: '#ffffff', ui: '#ffffff', text: '#000000', border: '#000000' };
    const darkReader = { bg: '#142025', ui: '#1e2c31', text: '#e1eae9', border: '#40565b' };

    for (const { host, reader, expected } of [
      {
        host: darkHost, reader: einkReader,
        expected: [
          ['rgb(0, 0, 0)', 'rgb(255, 255, 255)'], ['rgb(0, 0, 0)', 'rgb(255, 255, 255)'],
          ['rgb(255, 255, 255)', 'rgb(0, 0, 0)'],
        ],
      },
      {
        host: lightHost, reader: darkReader,
        expected: [
          ['rgb(225, 234, 233)', 'rgb(30, 44, 49)'], ['rgb(225, 234, 233)', 'rgb(30, 44, 49)'],
          ['rgb(20, 32, 37)', 'rgb(225, 234, 233)'],
        ],
      },
      {
        host: darkHost, reader: null,
        expected: [
          ['rgb(238, 238, 238)', 'rgb(53, 53, 53)'], ['rgb(238, 238, 238)', 'rgb(53, 53, 53)'],
          ['rgb(255, 255, 255)', 'rgb(90, 66, 138)'],
        ],
      },
    ]) {
      const actual = await page.evaluate(({ host, reader }) => {
        for (const [name, value] of Object.entries(host)) document.body.style.setProperty(name, value);
        const modal = document.querySelector('.obe-confirm-modal');
        modal.removeAttribute('style');
        if (reader) {
          // Inline tokens written by ConfirmModal's setDialogTheme.
          for (const [name, value] of Object.entries({
            '--obe-reader-background': reader.bg, '--obe-reader-text': reader.text,
            '--obe-reader-border': reader.border, '--obe-ui': reader.ui,
            '--obe-text': reader.text, 'background-color': reader.bg,
          })) modal.style.setProperty(name, value);
        }
        return [...modal.querySelectorAll('details,button')].map(element => {
          const style = getComputedStyle(element);
          return [style.color, style.backgroundColor];
        });
      }, { host, reader });
      assert.deepEqual(actual, expected);
    }
  } finally {
    await browser.close();
  }
});
