# Testing GlossTrail

Use Node.js 24 and run `npm ci` from the project root. [Development and build instructions](DEVELOPMENT.md)

## Source and packaging checks

| Command | Coverage |
| --- | --- |
| `npm run typecheck` | TypeScript interfaces, source files, and test types |
| `npm test` | Vitest `tests/**/*.test.ts` suites. The default configuration uses jsdom and an Obsidian API stub |
| `npm run lint` | Production lint inputs, including the plugin source and build tools |
| `npm run build` | Production bundle, dependency notices, and installation files |
| `npm run check` | Type checking, Vitest, linting, and production build in sequence. A failing command stops the sequence |

Pick a focused Vitest suite by passing its path. For example, run `npm test -- tests/f2-position-restore.test.ts` to check reading-position recovery.

Use Node’s test runner for the JavaScript suites outside Vitest’s discovery pattern. The following command runs the brand, package, and lint checks.

```sh
node --test tests/brand-static.test.mjs tests/distribution-notices.test.mjs \
  tests/package-identity.test.mjs tests/lint-production.test.mjs
```

## Chromium smoke test

Install the Chromium build supported by the locked Playwright version with `npx playwright-core install chromium`. The browser also needs the system libraries required by your platform. The smoke test starts a local HTTP server and runs the production installation files in Chromium against a simulated Obsidian API and a synthetic vault.

The following commands use a POSIX shell. The test reads `manifest.json` beside `main.js` and writes results into a new directory under the temporary parent. It requires absolute paths without symlink traversal.

```sh
npm run build
project="$(pwd -P)"
report_parent="$(mktemp -d)"
report_parent="$(cd "$report_parent" && pwd -P)"
G4_ARTIFACT_MAIN="$project/dist/main.js" \
G4_ARTIFACT_STYLES="$project/dist/styles.css" \
G4_UI_EVIDENCE_DIR="$report_parent/renderer" \
  npm run test:ui-renderer
```

The smoke test checks desktop and mobile viewports, including rendering and reopening books. Use a running Obsidian instance or device to verify platform features such as the application’s Back action, system UI, and file pickers.

## Fixtures and manual checks

[`tests/fixtures/`](../tests/fixtures/) contains synthetic EPUBs and fixed data for cases such as mixed text, image layout, spine navigation, and older reading-position records. Some tests match content by byte size and digest. Keep fixture bytes when testing their compatibility. See [the EPUB fixture generator](../scripts/build-synthetic-epub-fixtures.mjs) for the fixtures it produces. The [bundled sample EPUB](../assets/initialization-sample/) has a separate purpose and helps users start a new library.

| Test file or group | Use |
| --- | --- |
| `F1-MixedText.epub`, `F2-Images.epub`, `F4-Spine.epub` | Controlled reading, layout, and reopening tests |
| `reading-state-english.epub` and `reading-state-english.json` | Library refresh with an existing reading position |
| `epub-basic-zh-en.epub` and `epub-legacy-capture-source-v1.json` | Bilingual content and historical capture examples |
| [Renderer tests](../tests/renderer/) | Browser checks that use layout measurements, including [scroll and selection regressions](../tests/renderer/reader-scroll-selection-regressions.test.mjs) |
| [Test helpers](../tests/helpers/) | Shared fixtures and host substitutes |

For checks in Obsidian, install the three files from `dist/` into a separate test vault. Use synthetic books or materials you are authorized to use. Check startup and import, reopening a saved reading position, and persistence of a highlight and note. For historical-data checks, use a copy of a test library and follow the [migration guide](../MIGRATION.md). Record the Obsidian version, platform, device, and installed build with each result. Include the minimum supported version from [`manifest.json`](../manifest.json) when verifying host compatibility.
