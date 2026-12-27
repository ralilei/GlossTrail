# GlossTrail distribution notices

## Distribution

GlossTrail is distributed under the MIT [project license](LICENSE). The
production build includes the project license and applicable third-party
notices in `main.js`. Install it with the matching `manifest.json` and
`styles.css`.

## Components

[The checked component inventory](third-party/components.json) records the
reviewed browser inputs, npm lock references, license sources, and conversions.

| Content in `main.js` | Notice and source |
| --- | --- |
| JSZip 3.10.1 browser build | Upstream dual-license offer and full MIT option from the locked npm package. [JSZip source](https://github.com/Stuk/jszip/tree/v3.10.1) |
| JSZip browser helpers | `lie` 3.3.0, `immediate` 3.0.6 and `setimmediate` 1.0.5, with the MIT texts from their matching package sources. The Obsidian build neutralizes two legacy script probes and their two associated script constructions. The embedded setImmediate fallback accepts function callbacks only and rejects strings without compiling them. |
| JSZip compression implementation | Pako 1.0.5, with the [MIT notice](third-party/pako-1.0.5.LICENSE) and the [embedded Zlib notice](third-party/jszip-embedded-zlib.LICENSE). The module comparison is against [pako 1.0.5 source](https://github.com/nodeca/pako/tree/588a4376d24f24b3bae4167b4a5c8cd43761a5cd). |
| JSZip module-loading prelude | The Browserify prelude matches the published browser-pack 6.0.1 prelude. [MIT notice](third-party/browser-pack-6.0.1.LICENSE) |
| markdown-it 15.1.1 browser build | Markdown-it and its five embedded components: `entities` (BSD-2-Clause) and `linkify-it`, `mdurl`, `punycode.js`, `uc.micro` (MIT). Names and package bytes are matched against the upstream browser source map. [markdown-it source](https://github.com/markdown-it/markdown-it) |
| Lucide `list-sort-descending` fallback | The three Lucide paths are scaled from the 24-unit SVG to Obsidian's 100-unit icon view box. [Source SVG](third-party/lucide-list-sort-descending.svg) and [upstream license file](third-party/lucide.LICENSE). The shipped icon is covered by the ISC section. |
| Lucide reader fallbacks | [list-checks](third-party/lucide-list-checks.svg) uses a different path order, with the top and bottom horizontal lines moved one unit inward. [share](third-party/lucide-share.svg) reverses the path order. The full [Lucide license](third-party/lucide.LICENSE), including the MIT notice for the Feather-derived share icon, is embedded in the plugin. |

Obsidian supplies the host runtime and registered host icons. The browser module
graph and the component inventory distinguish code in the installation from npm
CLI and Node dependencies present only in the development lock. The bundled
sample 《河湾小记》 is a Simplified Chinese EPUB created for GlossTrail.
The [edition 4 record](assets/initialization-sample/provenance-v4.json) describes
the text and original programmatic artwork. Only the sizes and digests of the
three earlier editions are retained for compatibility.

The input receipt in `main.js` and the build tag are reproducible content
identifiers used to detect drift and mismatched artifacts. Release verification
records the SHA-256 of the three complete packaged files.
