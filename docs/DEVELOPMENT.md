# Developing GlossTrail

Use Node.js 24 and npm. From the project root, install the dependencies from the lockfile and build the plugin.

```sh
npm ci
npm run build
```

The build recreates `dist/` with `main.js`, `manifest.json`, and `styles.css`. Keep all three files from the same build. For manual development, copy them into `.obsidian/plugins/glosstrail/` in a separate test vault, then reload or restart Obsidian before checking the change. Use [the migration guide](../MIGRATION.md) to set up tests that involve data from an earlier version.

`npm run dev` watches the source and writes a development bundle to the project root. Run `npm run build` for the verified installation files. Keep other files out of `dist/` because packaging clears that directory.

## Project layout

| Path | Responsibility |
| --- | --- |
| [`src/main.ts`](../src/main.ts) and the orchestration modules in [`src/`](../src/) | Obsidian plugin entry point, view and command registration, and coordination of library, reader, and plugin operations |
| [`src/data/`](../src/data/) | Library files, persisted state, notes, backup and restore, and vault storage adapters |
| [`src/publication/`](../src/publication/) | EPUB content adapter and image metadata |
| [`src/reader-host/`](../src/reader-host/), [`src/reader-layout/`](../src/reader-layout/), and [`src/reader-actions/`](../src/reader-actions/) | Reader views and modals, viewport and pagination behavior, selection and reader commands |
| [`src/library-view/`](../src/library-view/) and [`src/home-library-ui.ts`](../src/home-library-ui.ts) | Library view and its interface |
| [`src/i18n/`](../src/i18n/) | UI text lookup, locale catalogs, and localized bindings |
| [`assets/initialization-sample/`](../assets/initialization-sample/) and [`third-party/`](../third-party/) | The bundled sample EPUB with its source materials, plus component inventory and applicable notices |
| [`scripts/`](../scripts/) and [`tests/`](../tests/) | Build, packaging, and verification tools, along with tests and synthetic fixtures |
| [`preview/`](../preview/) | Static browser preview of the stylesheet and interface |

For reading-position persistence, start with [`src/data/reader-session.ts`](../src/data/reader-session.ts). Its `V3ReaderSession` is used by [`src/v3-reader-orchestration.js`](../src/v3-reader-orchestration.js). The similarly named [`src/reader-session.ts`](../src/reader-session.ts) implements a separate session API built around `BookNotes`. For the active desktop reader view and mobile modal, follow [`src/v3-reader-view.js`](../src/v3-reader-view.js) and [`src/reader-host/v3-hosts.ts`](../src/reader-host/v3-hosts.ts) from the plugin entry point.

Keep project paths separate from vault paths. Project files are build inputs. Vault paths identify users’ libraries, books, and notes. Definitions in [`src/data/v3-paths.ts`](../src/data/v3-paths.ts) and [`src/data/v3-models.ts`](../src/data/v3-models.ts) include names and formats used by existing libraries. For host-specific APIs, follow [`src/desktop-host-modules.ts`](../src/desktop-host-modules.ts). It loads desktop modules on demand through the requesting Obsidian window.

## Build inputs and notices

[`esbuild.config.mjs`](../esbuild.config.mjs) bundles the plugin for Obsidian and leaves the host API external. The production bundle embeds the applicable notices and a receipt tied to input paths and file bytes. [`scripts/package-dist.mjs`](../scripts/package-dist.mjs) verifies that receipt, the notices, and the build identifier before writing the installation files. Moving a production input can change the receipt and bundle even if its contents stay the same. Use [NOTICE.md](../NOTICE.md) to find the component inventory and sample EPUB credits.

## Optional browser preview

Run `HOST=127.0.0.1 npm run preview` from a POSIX shell and open the address printed by the server. The preview serves static HTML and the project stylesheet. Use the [testing guide](TESTING.md) to check an installed plugin, library data, and behavior in Obsidian.

## Release provenance

Pushing a version tag matching the manifest triggers the [attestation workflow](../.github/workflows/attest.yml).
It rebuilds the plugin with the lockfile, checks the installation files and records their SHA-256 hashes. It does not publish a release.
Before publishing, compare all three attachments with the workflow hashes. With GitHub CLI, verify each file in the release directory against the source repository.

```sh
for file in main.js manifest.json styles.css; do
  gh attestation verify "$file" --repo ralilei/GlossTrail
done
```
