# GlossTrail

GlossTrail is an EPUB reader for Obsidian. Highlight a sentence and write a note. GlossTrail saves both in Markdown so you can follow **↩︎** back to the passage.

<a id="en"></a><a id="zh-cn"></a><a id="ru"></a>
[English](README.md) · [简体中文](README.zh-CN.md) · [Русский](README.ru.md)

[Install](#install-and-set-up) · [Library](#pick-up-where-you-left-off) · [Read and annotate](#read-and-annotate)

## From a note back to the book

“I skimmed this line about reading slowly.” As you turn the pages of *Walden* on the left, your note stays open on the right. Click **↩︎** beside the quote to bring the highlighted sentence back into view.

![In Obsidian, Walden turns from page 333 to 334. A click on ↩︎ in the Markdown note returns to the highlighted sentence on page 333.](./product-showcase/videos/glosstrail-revisit.gif)

[Full-size split view](./product-showcase/screenshots/hero.png) · [Highlights in book order](./product-showcase/screenshots/highlights.png)

To try the split view above, drag the Markdown note’s tab to the right edge of the reader, then switch the note to **Reading view**.

**[GlossTrail 0.2.1](https://github.com/ralilei/GlossTrail/releases/tag/0.2.1)** · This [desktop build from `main`](https://github.com/ralilei/GlossTrail/commit/b14f7b8734e81a0f81b99ea6ad368d61e53685fc) reduces repeated layout work when turning pages in long books and opening the highlights list.

## Install and set up

**Updating from 0.1.2?** Back up your library and vault first. If you use the same library on several devices, update GlossTrail on all of them before adding highlights or notes. Once a book’s Markdown note contains a new inline return link, 0.1.2 can no longer read that note.

If you used an earlier test build, [check the migration steps](MIGRATION.md#en) before enabling GlossTrail.

1. Open **Settings → Community plugins**. If Restricted mode is on, choose **Exit Restricted mode**. Select **Browse**, search for **GlossTrail**, then choose **Install** and **Enable**.
2. Click the book icon or run **Open library** from the command palette. For a new library, confirm `GlossTrail/` or choose another folder in your vault. Select **Create an empty library** or try 《河湾小记》, a short story in Simplified Chinese, if offered. For an existing library, select its original folder and check the path. Existing sample books and reading records stay in place.
3. In Library, choose **+ → Import books** and select an unprotected EPUB. Click the book card to start reading. This also works when another plugin handles EPUBs in the file explorer.
4. Select a sentence, choose **Note**, write a thought and click the check mark (**Save**).
5. Back in Library, choose **… → Notes and exports** on the book card. Open the Markdown note in **Reading view**. Click **↩︎** at the end of the quote or **返回原文** (“Return to text”) below it, depending on your version and note. Keep the original library active and the book available.

**Quoting a book in your own note?** On desktop or mobile, select the passage and choose **More → Copy as quote** in the selection toolbar. Paste into any Markdown note. With the default settings, GlossTrail adds a return link when it can locate the passage, even if you haven’t saved a highlight.

Run **Open the guide** from the command palette or plugin settings for help. You can switch libraries without moving books and verify a backup before restoring it to an empty folder.

GlossTrail supports unprotected EPUB 2 and EPUB 3 books in a desktop tab or the mobile reader. It requires Obsidian 1.13.4 or later. Check the requirements for the [release you install](https://github.com/ralilei/GlossTrail/releases). File selection, backup delivery and other host features vary by device and Obsidian version.

## Pick up where you left off

On iPhone, swipe across the **Continue reading** row and tap a book to resume. On desktop, click its cover. Open **My library** to see all your books.

<p align="center">
  <a href="./product-showcase/screenshots/library-home-ios.png"><img src="./product-showcase/screenshots/library-home-ios.png" width="264" align="middle" alt="iPhone library with Walden first under Continue reading and two books on the reading wishlist"></a>
  <a href="./product-showcase/screenshots/library-home.png"><img src="./product-showcase/screenshots/library-home.png" width="650" align="middle" alt="Desktop library showing Walden, The Adventures of Sherlock Holmes, and Pride and Prejudice with their reading progress"></a>
</p>

## Read and annotate

- Use the reader menu for contents, search, bookmarks, and **Theme and settings**. Choose paged or scrolling layout and adjust the theme and typography. On touch devices, tap the sides of the text to turn pages in paged mode.
- To review passages in book order, open **Bookmarks and highlights → Notes and exports** in the reader. To open the Markdown file, choose **Notes and exports** from the book card in Library. Edit linked highlights and notes in the reader. Keep personal text outside managed annotation blocks.
- A new library uses `GlossTrail/` by default on desktop and mobile in every language. An existing library stays at its current location, including custom folders. It holds EPUBs in `library/`, book records and reading state in `workspace/`, and managed Markdown in `notes/`. The plugin identifies a library using `workspace/workspace.json`. Plugin preferences and the active library association are stored separately in the plugin’s `data.json`.

## Back up, move, and recover

Finish any recovery in progress before upgrading. Keep a separate snapshot of the original library, including unregistered EPUBs and files retained during recovery. A full backup covers registered books and can omit those other files. If an older recovery cannot resume, keep all the folders and inspect the recovery again before making changes.

1. Before upgrading or moving your library, save and close your editing drafts. Run **Backup and restore**, choose **Entire reading library**, and select **Full backup**. It includes original EPUBs, saved reading records, and managed book notes. **Reading data and notes** omits original books. **Knowledge notes only** exports Markdown for reading.
2. New backup folders and suggested ZIP names start with `GlossTrail-backup-`. GlossTrail can still open compatible folders and ZIPs created by earlier versions. Keep a verified copy outside the current Vault. ZIP backups are unencrypted. If you use a system share panel, verify the file at the destination. If saving a ZIP is unavailable, use **Create backup folder in this Vault (advanced)** and copy the folder to your backup location. Keep a separate copy of plugin settings if you need to preserve them.
3. After upgrading, check that Library points to the original workspace. If an old tab asks you to confirm a library, check the folder and book ID. Choose **Open in this library** only if you recognize both. If you are unsure or the tab does not reopen, open the same book from its card in the original Library. Check the saved position, bookmarks, and notes before closing the old tab. Keep the existing book record. To use a library already present in the Vault, choose **Switch reading library** in plugin settings and verify the selected folder. This changes the association and leaves its files in place.
4. To restore a reading library, select and inspect a compatible backup in **Backup and restore**, check the books and destination, then confirm restoration to an empty target. Restoration preserves the original library identity. Keep the original backup until you have checked the restored books and records, and avoid syncing two writable copies of the same library. For validation problems use **Retry workspace validation** or **Recover workspace** when available.
5. If a book’s EPUB is missing or changed, use **Restore original EPUB** from the book’s Library actions. Choose a matching original EPUB or a verified full backup that contains it. **Import reading records** on the book card has a separate replacement action. Read its preview carefully, since replacement overwrites the saved position, bookmarks, highlights, and the free-form text in that book’s note.

In an older library (schema 2), you can still read, make backups and restore missing records after verification. Replacing all reading records for a book requires schema 3. Do not edit the library marker by hand or overwrite your original library.

**Inspect identity rebuild** is for a damaged library marker. Prefer the original marker if you can verify it. Rebuilding creates a new library identity and can break old external links. Close the library on other devices, pause sync and review the proposed identity, retained files and any change of association before confirming. Keep the retained files separately. After success, let sync finish and reload each device before reading.

## Settings and privacy

GlossTrail checks paths in the Vault index to find existing reading libraries and EPUB candidates for import or recovery. Copy actions write the text you choose to the clipboard. The plugin does not read your clipboard. Device preferences and reading statistics use Obsidian’s local storage APIs. If Obsidian returns no statistics, GlossTrail checks whether the corresponding entry still exists before writing, so it can preserve unreadable data.

Plugin settings include the interface language, copied quote template, library controls, and translation. Reading layout is available under **Theme and settings** in the reader. Reading statistics have device-local storage and can write data into the Vault when **Multi-device sync** is enabled. Vault sync and sharing are handled by your host or sync setup.

The plugin uses local data for library operations, reading, notes, and backups. Translation is off by default. To use it, go to **Settings → GlossTrail → Selection tools**, enable **Translation**, and pick a target language. Select text and choose **More → Translate**. This sends the selected text and language parameters to Google at `translate.googleapis.com`. Long selections can be sent in multiple requests.

- The system picker can read an EPUB or backup you select outside the Vault. On desktop the plugin can use Electron and Node.js to create a new ZIP at your chosen location and read it back for verification. It also uses desktop file system APIs to check file identities, compare the Vault index with the disk and remove empty working folders it manages. On mobile the plugin never loads these desktop modules. If your device offers neither ZIP saving nor sharing, create a backup folder in the Vault and copy it elsewhere.
- For system sharing, the plugin may temporarily store an unencrypted ZIP on this device in the app’s private file system (OPFS), outside the Vault. It keeps the file available for the receiving app and tries to remove it at the next export or when the plugin unloads. The file may remain after a crash or if the plugin cannot verify it still owns the file. Opening the share panel does not confirm delivery.
- Device-local reading statistics require Obsidian 1.8.7 or later. If local storage is unavailable, Library view preferences last only for the session. Restoring a missing EPUB on mobile depends on host support for CapacitorAdapter, a public API since Obsidian 1.7.2.

**Copy diagnostics** and **Copy workspace diagnostics**, when available, put a report on your clipboard. Reports can include book identifiers, layout details, or Vault-relative paths. Review them before sharing.

## Build and license

To build the installation files, use Node.js 24 and npm in the project root.

```bash
npm ci
npm run build
```

### Manual installation

Get `main.js`, `manifest.json` and `styles.css` from [one release](https://github.com/ralilei/GlossTrail/releases) or from the same local `dist/` build. Copy all three to your vault’s plugin folder, normally `.obsidian/plugins/glosstrail/`. Reload Obsidian and enable **GlossTrail** under **Settings → Community plugins**. For a manual check, use a separate test Vault and an EPUB you are authorized to use.

For development, `npm run check` runs type checking, tests, linting, and the build in order. It stops at the first failed step.

[Development guide](docs/DEVELOPMENT.md) · [Testing guide](docs/TESTING.md)

GlossTrail is distributed under the MIT license.

License texts, component attributions, and sample EPUB credits are included with the source. [LICENSE](LICENSE) · [NOTICE](NOTICE.md)
