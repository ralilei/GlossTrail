#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { checkoutHead, verificationDigest } from "./verification-source.mjs";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readArtifactTrio } from "./package-identity.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = resolve(repoRoot, "scripts/verify-ui-artifact.vitest.config.mjs");
const testPath = resolve(repoRoot, "tests/g3-p0-plugin-flow.test.ts");
const fixtureBuilder = resolve(repoRoot, "scripts/build-synthetic-epub-fixtures.mjs");
const vitestCli = resolve(repoRoot, "node_modules/vitest/vitest.mjs");
const usage = `Usage:\n  node scripts/verify-ui-artifact.mjs --source [--full | --focus reader-latency] --evidence <new-directory>\n  node scripts/verify-ui-artifact.mjs --artifact <absolute-main.js> [--focus reader-latency] --evidence <new-directory>\nArtifact mode reads manifest.json and styles.css beside the JS unless OB_EBOOK_G3_MANIFEST_PATH or OB_EBOOK_G3_STYLES_PATH overrides them.\n--full runs the complete P0 UI suite, not the repository-wide test suite.\n--focus reader-latency runs only the 29 registered latency/opening controls, not the full artifact gate.`;

const readerLatencyControls = [
  ...[false, true].flatMap((mobile) => [
    `G4 latency opens verified Note synchronously without another query and keeps Save fresh (mobile=${mobile})`,
    ...["hash", "selector", "deleted", "read-error"].map((change) =>
      `G4 latency rejects ${change} at Save without adopting a new baseline (mobile=${mobile})`),
    `G4 latency keeps the verified entry and projection paired across mutable UI refreshes (mobile=${mobile})`,
    ...["owner", "host", "session", "controls", "workspace"].map((change) =>
      `G4 latency refuses obsolete controls when ${change} changes before Note click (mobile=${mobile})`),
    `G4 latency records actual controls query and Note input readiness (mobile=${mobile})`,
    `G4 latest held paint retains loading after stale query and restore (mobile=${mobile})`,
    `G4 a superseded old paint cannot hold opening after the latest paint completes (mobile=${mobile})`,
  ]),
  "G4 concurrent note changes supersede only this Reader's projection queries and use the latest bytes",
];

// A source run has neither an installed manifest nor a fresh, GC-enabled installed worker.
const manifestCase = "installs the selected package manifest and injects its exact CSS bytes in the SDK model";
const installedManifest = "manifest-backed product display name " + manifestCase;
const installedColdOpen = "measures large EPUB card-to-ready and memory on the first open";
const integrationControls = [
  "G5 mobile backup opens system share from the first click with the same independently read-back ZIP File",
  ...["unchanged", "other source", "source missing", "source renamed", "source changed", "missing then returned"].map(change =>
    `G5 rechecks the open removed-book backup card before handing off a prepared ZIP (${change})`),
  ...[false, true].flatMap(mobile => [
    `S3B missing source locks the registered single-book backup before task dispatch (mobile=${mobile})`,
    `G4 Library releases the old file chooser across rebuild and close (mobile=${mobile})`,
    `G5 historical ZIP rejects a changed manifest at the selected path before the first write (mobile=${mobile})`,
    `G5 selected historical backup exposes Save ZIP in its details and exports it externally (mobile=${mobile})`,
    `G5 backup UX creates and verifies all profiles through the system share staging file (mobile=${mobile})`,
    `G5 backup UX selects stable single-book identities and distinguishes duplicate titles (mobile=${mobile})`,
    ...["hide", "redraw", "locale"].map(action => `G5 backup UX keeps external save alive (mobile=${mobile}) across ${action} and recovers its result`),
    `G5 backup UX retains non-default contents and one-book identity during background external save (mobile=${mobile})`,
    `G5 backup UX warns about actual Reader drafts without saving, closing or including their text (mobile=${mobile})`,
    `G5 backup UX Stop aborts the dispatched external write only after it settles and preserves earlier Vault assets (mobile=${mobile})`,
    `G5 backup UX aborts the host writer on plugin unload without late UI resurrection or replay (mobile=${mobile})`,
    `G5 backup UX does not mark an external output saved when Stop races pending close/readback (mobile=${mobile})`,
    `G5 backup UX discovers new and legacy roots as metadata only, without reading active assets (mobile=${mobile})`,
    `G5 backup UX reports a tampered package without repair or stale success (mobile=${mobile})`,
    `G5 backup UX preserves read-only diagnostics and renders hostile findings as text (mobile=${mobile})`,
  ]),
  ...[false, true].map(mobile =>
    "V09 a newer diagnostic copy retires an outstanding text fallback (mobile=" + mobile + ")"),
  ...[false, true].map(mobile =>
    `does not adopt a foreign unit hash during committed Note UI recovery and keeps the owned input Copyable (mobile=${mobile})`),
  ...["Copy text", "Copy as quote"].map(label => `V09 detached Reader uses its own clipboard and fallback for ${label}`),
  ...[false, true].map(mobile =>
    `closes the complete original highlight/note edit note-only removal re-add and combined-removal chain (mobile=${mobile})`),
  ...["complete", "newer-page", "superseded-page"].map(outcome =>
    `keeps an accepted offscreen image-link target visible when an older image layout finishes later (outcome=${outcome})`),
  ...["en", "zh-CN", "ru"].map(language => `opens the same manual guide from the legacy command and settings (${language})`),
  "keeps the open guide localized on settings changes and retires it when its owner is replaced",
  ...[false, true].flatMap(mobile => [
    `indexes localized settings before mounting and retires only the owning page (mobile=${mobile})`,
    `hides legacy controls while unrelated translation changes preserve stored settings (mobile=${mobile})`,
    `guide, default reading and clipboard diagnostics send no excerpt or network request (mobile=${mobile})`,
    `keeps translation available without V3 interpretation when stored aiEnabled is true (mobile=${mobile})`,
    `S3C registered reader clears its resume marker on close (mobile=${mobile})`,
    `saves only Reader theme changes and refuses a freshly disabled configuration (mobile=${mobile})`,
  ]),
  "INIT W3 manual sample process stays local while the existing Reader remains usable and never auto-opens",
  "INIT AC24.b Home create/sample and real Settings manual add join one original import without background navigation",
  "closing unbound Settings setup before submission restores its invoker with zero writes",
  ...["pages", "projection", "finish"].flatMap(phase => ["state", "application"].map(scope =>
    `V04 V3 saved Reader rejects a replaced runtime during ${phase} (${scope})`)),
  ...["pages", "projection"].map(phase =>
    `V3 EPUB public openFile retires a replaced file during ${phase} and retries on the same leaf`),
  "V3 EPUB public openFile keeps its opening on an SDK replay of its own saved state",
  "V3 EPUB public openFile drops an unresolved different file when the SDK restores the displayed book",
  "R09 Android file navigation protects a native selection and accepts the next real edge tap",
  "R09 mobile file leaf clears only its own overlapping header and the floating navbar",
  "V3 Android changes managed file history in the SDK hook and can restore the previous book state",
  ...[false, true].flatMap(mobile => [
    ...["open", "dismissed", "menu", "menu-closed"].map(mode =>
      `U2 direct Note preserves a later Settings decision (${mode}, mobile=${mobile})`),
    ...["before", "after"].map(when =>
      `V01 registered page turn refuses a replaced workspace (${when} SDK write, mobile=${mobile})`),
    `U2 registered Note keeps newer recovery for a reused annotation ID (mobile=${mobile})`,
    `Reader prefix review refuses an undrawn page without replacing saved progress (mobile=${mobile})`,
    `Reader prefix review retains valid earlier progress when its glyphs are absent on reopen (mobile=${mobile})`,
    `V04 current contents makes invalid targets inert and can activate a nested illustration with the keyboard (mobile=${mobile})`,
    `V02 a dropped EPUB keeps its identity and singular count across Library leaves without local storage (mobile=${mobile})`,
    `resets scroll only on explicit Home after reveal (mobile=${mobile})`,
    ...[false, true].map(popout =>
      `opens a second Library in a ${!mobile && popout ? "window" : "tab"} (mobile=${mobile}, popout=${popout})`),
  ]),
  ...[false, true].map(closed => `publishes the delayed pre-layout listing only to the surviving tab (closed=${closed})`),
  "joins an unfinished open and releases it after the original SDK failure",
  "refreshes only the current peer after a committed removal returns to a closed tab",
  ...[false, true].flatMap(mobile => [
    ...["source-read", "source-result", "marker", "book", "other-owner", "ancestor-rename", "portable-alias",
      "same-size-sibling", "replaced-manager", "replaced-method", "unrelated"].map(change =>
      `rechecks the original deletion before native dispatch (mobile=${mobile}, change=${change})`),
    ...["app", "vault", "adapter", "manager", "prompt", "lookup", "read", "events", "watch", "lost-event", "stable"].map(change =>
      `rechecks candidate deletion after the selected file is read (mobile=${mobile}, change=${change})`),
    ...["local", "system", "none"].map(preference =>
      `delegates once to FileManager after confirmation (mobile=${mobile}, preference=${preference})`),
    `deletes only the selected duplicate through one native prompt and preserves cancelled and sibling copies plus records (mobile=${mobile})`,
  ]),
  "relocalizes the mounted Home and its drop hint without reopening or reading folders",
  ...[0, 35].map(delay => `retains the confirmed minute and enabled state after ${delay} seconds before exit`),
  ...["en", "ru", "zh-CN"].flatMap(language => [
    `V10 preserves previous automatic-update notes and saved version in ${language}`,
    `V09 explicit translation localizes connection, limit and HTTP failures (${language})`,
    `V09 registered Library and short Reader queries use the current locale (${language})`,
  ]),
  "INIT W2 Russian recovery preserves the saved location and the unrelated default library",
  ...["single", "whole"].map(scope => `V07 active Book card replaces only its records from an exported ${scope} full ZIP`),
  "U4 ignores Book and page fields in a registered legacy URI without workspace identity",
  "V05 BookNotes keeps fenced bytes and refuses foreign or deleted registered backlink targets",
  ...[false, true].map(mobile => `P0 Reader UI translation sends a split selection without losing a glyph (mobile=${mobile})`),
  ...["caught-up", "changed-marker", "changed-binding", "setup", "recovery", "disabled", "disabled-during-check",
    "unreadable", "new-adapter", "unloaded"].map(outcome =>
    `CR-06 rechecks an empty library when the host still lists a previous book (${outcome})`),
  "U1 cold Notes URI rejects a cancelled SDK hook before it can start a Session",
  "U1 cold Notes URI rejects a superseded SDK hook before it can start a Session",
  ...["legacy", "scoped", "replaced", "closed"].map(mode =>
    "V04 V3 saved Reader waits for its concrete view before a delayed layout restore (" + mode + ")"),
  "V04 V3 saved Reader keeps a bare ID on explicit disablement without opening the workspace",
  "V04 V3 saved Reader can confirm after a failed file open on its leaf (unmanaged)",
  "V04 V3 saved Reader can confirm after a failed file open on its leaf (absent)",
  "V04 V3 saved Reader can confirm after a failed file open on its leaf (unmatched)",
  "V04 V3 saved Reader rejects a stale library confirmation after replaced runtime",
  "V04 V3 saved Reader rejects a stale library confirmation after closed tab",
  "V04 V3 saved Reader rejects a stale library confirmation after confirmed new book",
  "V04 V3 saved Reader keeps a legacy book ID while its original EPUB is missing",
  "V04 V3 saved Reader keeps a verified pair on close and reopen failure, and binds an explicit file switch",
  "V04 V3 saved Reader loading retry keeps the received workspace constraint",
  "V04 V3 saved Reader persists the approved library only after a successful retry",
  "U1 cold Notes URI revoked while a previous host closes cannot start a late Session",
  "U1 cold Notes URI echoed then revoked while a previous host closes cannot start a late Session",
  "U1 cold Notes URI echoed while a previous host closes still reveals the requested annotation once",
  "V04 V3 saved Reader rejects malformed and mixed scoped states on an existing leaf",
  "V04 V3 saved Reader with duplicate IDs fences the qualified scope (qualified)",
  "V04 V3 saved Reader with duplicate IDs fences the qualified scope (legacy)",
  "V04 V3 saved Reader with duplicate IDs fences the qualified scope (stale route)",
  "V04 V3 saved Reader with duplicate IDs fences the qualified scope (null file)",
  "V04 V3 saved Reader with duplicate IDs fences the qualified scope (bare id)",
  "leaves the old tab untouched and resumes the selected book from Library after startup (retained state)",
  "leaves the old tab untouched and resumes the selected book from Library after startup (discarded state)",
  "leaves the old tab untouched and resumes the selected book from Library after startup (invalid state)",
  "L01 applies reader palettes and inherits them in the real Library picker",
  "L01 ink override reaches the actual Library source recovery and retained records dialogs",
  "L02 saves the selected device profile, preserves other keys and restores the phone profile after restart",
  "L03 search shortcut only autofocuses on desktop (mobile=false)",
  "L03 search shortcut only autofocuses on desktop (mobile=true)",
  "L04/L05 the Reader selects a visible fragment and owns custom paint only in mobile pages (false/pages)",
  "L04/L05 the Reader selects a visible fragment and owns custom paint only in mobile pages (true/scroll)",
  "L04/L05 the Reader selects a visible fragment and owns custom paint only in mobile pages (true/pages)",
  "A02 selection copy falls back after a rejected clipboard, restores unrelated focus and removes the temporary field",
  "A04 reader search rejects a single character, folds case and caps a real large result set",
  "A06/L06 the open book clamps typed page numbers and cannot turn beyond either endpoint (mobile=false)",
  "A06/L06 the open book clamps typed page numbers and cannot turn beyond either endpoint (mobile=true)",
  "B01 responsive Home grid keeps usable columns in compact and wide library panes",
  "B02 registered Library imports a real file, skips a directory named like an EPUB and settles nested drag state (text item=false)",
  "B02 registered Library imports a real file, skips a directory named like an EPUB and settles nested drag state (text item=true)",
  "A01 an actual desktop palette exposes four labeled colors and the default action writes yellow",
  "A03 translation surfaces distinct errors using a single GET with the selected text (HTTP 429)",
  "A03 translation surfaces distinct errors using a single GET with the selected text (HTTP 502)",
  "A05 a real Reader image closes by backdrop and the retired close action leaves the replacement open",
  "A06 a cancelled real highlight confirmation remains cancelled after a repeated close and retained confirm click",
  "H03 registered desktop Reader exposes its own metadata, then releases its DOM and Session",
  "H04 no book is opened from a well-formed missing-book URI on mobile",
  "B03 accessible empty state opens its own picker and closing the leaf retires that action",
  "P02 registers every stable command and routes the ribbon through the current Library",
  "P03 registered Library command detaches a stale owner once and reuses its current leaf",
  "P04 public settings saves serialize without discarding unrelated configuration or workspace identity",
  "A07 a mobile selection menu keeps the same range and yields to identical text at a different location",
  "clears the closed Reader's book payload and paginator (mobile=false)",
  "clears the closed Reader's book payload and paginator (mobile=true)",
  "stops intercepting drag-and-drop on the detached Library and binds the reopened Library",
];

const requiredArtifactControls = [
  installedManifest,
  ...integrationControls,
  ...[false, true].flatMap(mobile => [
    `V3 workspace binding remembers an entire payload and missing A requires an explicit new identity (mobile=${mobile})`,
    ...["different", "invalid", "future"].map(kind => `V3 workspace binding explicitly reassociates verified B without knowledge writes (mobile=${mobile}; kind=${kind})`),
    ...["different", "future"].map(kind => `V3 workspace binding explicitly repairs an original marker and association together (mobile=${mobile}; kind=${kind})`),
    ...["same", "different", "cancel"].map(identity => `V3 workspace binding restores the selected backup with host identity confirmation (mobile=${mobile}; identity=${identity})`),
    `V3 workspace binding selects and continues partial C after restart without clearing A first (mobile=${mobile})`,
    ...[false, true].map(supported => `V3 workspace visibility uses original Data toggle and public window events without data mutations (mobile=${mobile}; supported=${supported})`),
    `V3 workspace binding keeps completed C after association failure and settles its original setup after restart without creating again (mobile=${mobile})`,
  ]),
  ...[false, true].map(mobile => `G5 pending restore preserves the previous association before original UI settlement (mobile=${mobile})`),
  "awaits a deferred desktop reader load without a late reveal before returning its real original host",
  ...[false, true].map(mobile => `loads the original Library before checking its owner when the SDK defers a new leaf (mobile=${mobile})`),
  ...[false, true].map(mobile => `G5 P1 plugin UI imports one selected book into the existing library, preserves it across redraw, and adds no duplicate on recheck (mobile=${mobile})`),
  ...[false, true].flatMap(mobile => ["full", "workspace"].map(profile =>
    `G5 missing-book recovery restores saved positions through original UI and restart (mobile=${mobile}; profile=${profile})`)),
  ...[false, true].flatMap(mobile => ["continue", "settle"].map(action =>
    `G5 missing-book original operation is explicitly completed after restart without its backup (mobile=${mobile}; action=${action})`)),
  ...[false, true].flatMap(mobile => ["retire", "replaced"].map(scenario =>
    `G5 P1 completed process cleanup requires an exact selected preview (mobile=${mobile}; scenario=${scenario})`)),
  ...[false, true].map(mobile => `V3 EPUB public openFile routes a raw-import book into the exact SDK leaf (mobile=${mobile})`),
  "V3 EPUB public openFile routes a backup-imported book without a new reader tab",
  "V3 EPUB public registration conflict preserves plugin onload and the existing extension owner",
  "V3 EPUB public openFile rejects an unmanaged source without import or a Session",
  ...["file-object", "close", "unload", "workspace", "runtime"].map(change => `V3 EPUB public openFile fences a late ownership result after ${change}`),
  ...["duplicate", "invalid"].map(kind => `V3 EPUB public openFile refuses ${kind} Book ownership without a Session`),
  "V3 EPUB public rapid openFile keeps the latest book on the original reader",
  "V3 EPUB public same-leaf switch retains an unsaved note draft",
  "V3 EPUB public same-leaf switch refuses a failed reading-state draft flush",
  "V3 EPUB public pre-layout openFile releases the SDK hook before startup settles",
  "V3 EPUB public loaded Book source mismatch never presents another EPUB",
  ...["file-object", "workspace", "runtime"].map(change => `V3 EPUB public pagination cannot publish after ${change} changes`),
  "opens original Reader Session pages visible body and saves through UI (mobile=false)",
  "opens original Reader Session pages visible body and saves through UI (mobile=true)",
  "P0 Reader UI awaits formal ready after rendered text while the opening query is delayed (mobile=false)",
  "P0 Reader UI awaits formal ready after rendered text while the opening query is delayed (mobile=true)",
  "copies a controlled original-UI first exception before owned close and recovers cleanly (mobile=false)",
  "copies a controlled original-UI first exception before owned close and recovers cleanly (mobile=true)",
  "preserves identity matrix data and excludes Node-specific globals",
  "models Component lifecycle and DOM helper return/callback contracts without changing hook order",
  "copies bounded diagnostics from the registered command and original Settings UI without a Reader or data access",
  "diagnostic UI cleanup keeps the V3 page free of the removed general copy control (mobile=false)",
  "diagnostic UI cleanup keeps the V3 page free of the removed general copy control (mobile=true)",
  "does not construct the removed diagnostic status controls while opening (mobile=false)",
  "does not construct the removed diagnostic status controls while opening (mobile=true)",
  "reports real stale paint after a deliberately closed source without mistaking it for the whole mobile cascade",
  "imports via Library and saves a selected passage through visible UI (mobile=false)",
  "imports via Library and saves a selected passage through visible UI (mobile=true)",
  ...[false, true].flatMap((mobile) => [
    ...["modify", "delete"].map((kind) => `G4 external files source ${kind} reports a visible diagnostic without navigation or recovery (mobile=${mobile})`),
    `G4 external files source read failure is visible and is not source absence (mobile=${mobile})`,
    `G4 external files Markdown edit delete and restore preserve knowledge without recovery (mobile=${mobile})`,
    ...["source", "note"].map((field) => `G4 external files ${field} rename keeps the original Reader and stable identities (mobile=${mobile})`),
    `G4 external files plugin unload detaches event ownership before later Vault edits (mobile=${mobile})`,
    ...["continue", "close"].map(choice =>
      `G4 unavailable position requires an explicit choice without guessing or rewriting state (mobile=${mobile}; choice=${choice})`),
    ...["continue", "cancel"].map(choice =>
      `G4 workspace initialization explicitly continues the original partial operation (mobile=${mobile}; choice=${choice})`),
    ...["pending-import", "formal-file"].map(blocker =>
      `G4 workspace startup does not classify unresolved or nonempty targets as a new library (mobile=${mobile}; blocker=${blocker})`),
    ...["continue", "cancel"].map(choice =>
      `G5 restore continuation previews and confirms the original role prefix without source replay (mobile=${mobile}; choice=${choice})`),
  ]),
  "G4 external files unload during initialize cannot attach a late application watch",
  ...[false, true].flatMap((mobile) => [
    `G4 workspace retry delayed marker recovers from visible Library without rewriting files (mobile=${mobile})`,
    `G4 workspace retry failure refreshes primary state after unknown member rejection (mobile=${mobile})`,
    `G4 workspace retry command restores the currently owned Library (mobile=${mobile})`,
    `G4 workspace retry Settings action restores the currently owned Library (mobile=${mobile})`,
    `G4 workspace retry reloads repaired checkpoint metadata and restores the existing Library (mobile=${mobile})`,
    `G4 workspace diagnostics copies structured failure facts without Vault I O (mobile=${mobile})`,
    `G4 workspace recovery command and Library action share one owned inspection modal (mobile=${mobile})`,
    `G4 workspace recovery original marker restores the exact original marker without rewriting UI data (mobile=${mobile})`,
    `G4 workspace recovery original marker inspection is read-only and shows the frozen identity (mobile=${mobile})`,
    `G4 workspace recovery unknown member blocker identifies the exact path and cannot be overridden (mobile=${mobile})`,
    `G4 workspace recovery checkpoint persistence failure leaves the active root unmoved (mobile=${mobile})`,
    `G4 workspace recovery does not activate after SDK owner unload during checkpoint persistence (mobile=${mobile})`,
    `G4 workspace recovery restart blocks empty initialization and explicitly resumes the same target identity (mobile=${mobile})`,
    ...["marker", "layout"].map((change) => `G4 workspace recovery rejects a changed ${change} after preview without overwriting it (mobile=${mobile})`),
    `G4 workspace recovery new identity preserves UI-created data and rebinds only owned backlink URIs (mobile=${mobile})`,
    ...[
      "queued B cannot implicitly rebase after an in-flight A conflict",
      "keeps shared bytes and exits only after explicit abandonment",
      "explicitly saves latest B rather than older retained A",
      "copy and continue preserve the unresolved obligation",
      "restores a map-only draft after SDK close and reopen",
      "permits warned local abandonment when shared state is unreadable",
      "fences an old confirmation after forced host replacement",
      "commits SDK position without cleanup or a self-conflicting retry",
    ].map((scenario) => `G4 position conflict ${scenario} (mobile=${mobile})`),
    ...["revision", "same-revision"].map((change) => `G4 position conflict rejects a changed displayed snapshot (${change}; mobile=${mobile})`),
  ]),
  ...["missing", "empty"].map((kind) => `G4 workspace retry never creates a ${kind} root during revalidation`),
  "G4 workspace retry is single flight and cannot publish after unload",
  "G4 workspace retry flag off makes no V3 I O",
  ...[false, true].flatMap((mobile) => (mobile ? ["typed", "range"] : ["typed", "range", "layout"])
    .map((failure) => `U4 URI owns one sanitized ${failure} failure notice (mobile=${mobile})`)),
  ...[{ mobile: false, kind: "library" }, { mobile: true, kind: "library" }, { mobile: false, kind: "reader" }]
    .map(({ mobile, kind }) => `G4 workspace restore ${kind} releases the SDK hook before layout-ready (mobile=${mobile})`),
  "G4 workspace restore keeps the ordinary route fail-closed until startup and awaits real readiness",
  "G4 workspace restore reader keeps the latest restored book before layout-ready",
  ...["library", "reader"].flatMap((kind) => [
    `G4 workspace restore ${kind} closed before layout-ready stays closed`,
    `G4 workspace restore ${kind} cannot publish after plugin unload before layout-ready`,
  ]),
  "G4 feedback old plugin unload preserves the replacement owner's feedback receipt",
  ...[false, true].flatMap((mobile) => [
    ...["epub3", "epub2"].map((mode) => `G4 Library cover declared image reaches the original card (mobile=${mobile} mode=${mode})`),
    ...["none", "bad"].map((mode) => `G4 Library cover absent or invalid image retains its placeholder (mobile=${mobile} mode=${mode})`),
    ...["identical metadata remains visibly distinguishable", "decoder failure does not hide the placeholder",
      "pending read never blocks an ordinary Reader open", "close and reopen rejects a late decode callback",
      "refresh discards a late source image", "search and locale redraw reuse the current image",
      "viewport requests are lazy and decoding stays serial"].map((scenario) => `G4 Library cover ${scenario} (mobile=${mobile})`),
  ]),
  ...[false, true].flatMap((mobile) => [
    ...["highlight returns to the semantic origin and persists return", "failed return preserves its entry and state bytes",
      "successful TOC and search targets expose semantic return", "same-book backlink keeps the Reader and offers return",
      "late origin capture cannot replace the latest return entry", "failed destination preserves the previous return entry",
      "reflow restores the semantic return without writing position", "return waits for detached-flow reflow before committing R",
      "close invalidates the old return callback",
      "close during origin capture cannot revive a return entry", "footnote return persists the origin with the supported reason", "missing TOC targets stay visible without changing state"]
      .map((scenario) => `G4 navigation ${scenario} (mobile=${mobile})`),
    ...["approximate", "ambiguous", "missing", "source-changed", "source-missing"]
      .map((status) => `G4 navigation typed ${status} does not guess a target (mobile=${mobile})`),
  ]),
  ...[false, true].flatMap((mobile) => [
    "controls stay reachable outside ordinary chrome and name their target page",
    "A B C returns directly to first A then right to actual C and keeps A",
    "left captures the actual departure after ordinary page turns",
    "waits for user paging then renews ten seconds and expiry never saves or navigates",
    "same-page highlights neither replace first A nor arm a budget",
    "reflow remaps the first A page label without navigation persistence or arming",
    "page-number positioning records the real origin without arming",
    "failed left preserves A and exposes no right until successful retry",
    "preserves pending balances and rejects old timer or request cleanup after new paging",
    "same-book backlink freezes its balance before query and restores failed verification",
    "capture failure keeps the actual page and A without navigating or exposing R",
    "pending success alone commits R and detached A buttons cannot activate again",
    "cannot activate through panel external modal or close request",
    "natural scroll arms only the formal accepted cross-page stable record",
    "queued stable scroll cannot steal pending return intent or recharge its balance",
    "queued stable scroll cannot steal pending backlink intent or recharge its balance",
  ].map((scenario) => `G4 return window ${scenario} (mobile=${mobile})`)),
  ...[false, true].map((mobile) =>
    `G4 contents sheet spans reader edges on phone Pad and desktop leaves without geometry or state changes (mobile=${mobile})`),
  ...[false, true].flatMap((mobile) => [
    ...["pending-create-missing", "pending-create-present", "pending-delete-present", "pending-delete-absent"]
      .map((variant) => `G4 persisted fixture ${variant} Cancel restart Confirm remains book-scoped (mobile=${mobile})`),
    `G4 persisted fixture offline saves and resumes across ordinary reopen and plugin restart (mobile=${mobile})`,
    `G4 memory lifecycle Library close cancels owned layout tasks (mobile=${mobile})`,
    `G4 memory lifecycle Library unload releases its retained workspace view (mobile=${mobile})`,
    `G4 memory lifecycle Library rerender keeps a bounded current task batch (mobile=${mobile})`,
    `G4 memory lifecycle Library owns repeated autofocus until close (mobile=${mobile})`,
    `G4 feedback highlight success is visible without a notification (mobile=${mobile})`,
    `G4 feedback highlight commit does not await a redundant masked refresh (mobile=${mobile})`,
    `G4 feedback highlight refresh retains a later external note edit (mobile=${mobile})`,
    ...["apply", "capture"].map((fault) => `G4 feedback ${fault} failure publishes only one system Notice (mobile=${mobile})`),
    `G4 feedback keeps newer receipts without page timers or close-time notices (mobile=${mobile})`,
    `G4 feedback plugin unload does not republish ordinary feedback (mobile=${mobile})`,
    `G4 feedback selection collapse retains trusted marks while verification is held (mobile=${mobile})`,
    ...["delete", "move"].map((kind) => `G4 feedback note ${kind} explains missing projection without losing technical records (mobile=${mobile})`),
    ...["highlight", "note"].map((kind) => `G4 feedback ${kind} action retains trusted marks while fresh paint is held (mobile=${mobile})`),
  ]),
  ...[false, true].flatMap((mobile) => [
    "consumes a same-paragraph outside-selection click before native collapse",
    "never pages a long-press horizontal text selection",
    "keeps chrome toggles out of layout and state",
    "isolates panel keyboard and restores its entry",
    "retains the reader after failed close flush and retries",
    "does not hide capture failure behind an empty close flush",
    "restores a live opening source only after successful exit",
    "saves the latest frozen position after an older failed draft",
  ].map((scenario) => `G4 reader shell ${scenario} (mobile=${mobile})`)),
  ...[false, true].flatMap((mobile) => [
    "groups real actions without inventing unsupported features",
    "keeps one owner through More and rejects old page actions",
    "enforces real first and last page boundaries",
    "keeps recovery panels reachable when mutation actions are unavailable",
    "closes from the top control through the original save-before-exit path",
    "ignores non-layout and subthreshold height changes",
    "height-only resize rebuilds once without a new position",
  ].map((scenario) => `G4 reader menu and layout ${scenario} (mobile=${mobile})`)),
  ...[false, true].flatMap((mobile) => [
    "removes navigation and close from every menu view",
    "switches page progress and chapter text without layout or writes",
    "keeps the central page control separate and opens one owned dialog",
    "keeps real edge navigation and excludes Scroll without changing preferences",
    "rebuilds chapter boundaries before refreshed position text",
    "does not present generated section navigation as chapters",
    "hides unknown chapter counts and reserves complete control clearance",
  ].map((scenario) => `G4 reader feedback ${scenario} (mobile=${mobile})`)),
  ...[false, true].flatMap((mobile) => [
    "accepted footnote shows chrome from immersion",
    "same-page target shows chrome without inventing a return",
    "wider edges page once while the centre only toggles",
  ].map((scenario) => `G4 reader overlay ${scenario} (mobile=${mobile})`)),
  ...[false, true].flatMap((mobile) => [
    `G4 contents deleting two of four highlights preserves survivor IDs, Markdown receipts and scroll (mobile=${mobile})`,
    `G4 reader shell toggles real outer-root blank taps without navigation or state writes (mobile=${mobile})`,
    `G4 reader shell consumes collapsed-selection popup on first outer-root tap (mobile=${mobile})`,
  ]),
  "G4 reader overlay desktop paper follows its theme and releases even without shared UI",
  "G4 reader clearance mobile owns its content box without hiding nested or other headers",
  "G4 reader clearance mobile releases its scope without shared UI and reopens cleanly",
  ...[false, true].flatMap((mobile) => [260, 375, 393, 420, 430, 1200]
    .map((width) => `G4 reader clearance keeps fixed nonoverlapping control budgets (mobile=${mobile} width=${width})`)),
  ...[false, true].flatMap((mobile) => [
    `G4 first bookmark writes directly and preserves position, settings, and knowledge bytes (mobile=${mobile})`,
    `G4 first bookmark uses the normal panel and Escape closes it without undoing the write (mobile=${mobile})`,
    `G4 existing bookmarks remain editable after plugin restart with saved settings intact (mobile=${mobile})`,
    ...[
      "same page management removes only the explicitly chosen stable ID",
      "unavailable exact target stays visible and cannot navigate",
      "uncertain committed result confirms the frozen operation without another write",
      "SDK close and reopen exposes settled pending confirmation on the replacement host",
      "unreadable list retains explicit pending cancellation without deleting committed data",
      "navigation alone records bookmark reason and semantic return after success",
    ].map((scenario) => `G4 bookmarks ${scenario} (mobile=${mobile})`),
    `G4 contents leaves color and note editing in the body; mixed selected deletion uses one confirmation (mobile=${mobile})`,
  ]),
  ...[false, true].flatMap((mobile) => [
    `G4 contents late host button chrome preserves bookmark and tab controls (mobile=${mobile})`,
    `G4 reader menu rows align with leading More icon and dispatch one action (mobile=${mobile})`,
    `G4 contents highlight list orders metadata and selection plus disabled sharing never navigate or write (mobile=${mobile})`,
    `G4 bookmarks selection and cancellation follow the configured Chinese locale (mobile=${mobile})`,
  ]),
  ...[false, true].flatMap((mobile) => [
    `G4 selected bookmark deletion keeps destructive confirmation without a version gate (mobile=${mobile})`,
    ...[
      "record dates use local calendar days across DST and full year weekdays",
      "chapters ignore a retained legacy filter beyond twelve entries",
      "Escape cancels selection before closing, tabs retain scroll, and metadata is read only",
      "loaded style revision copies bounded evidence without navigation or writes",
      "selected highlight keeps the frozen hash when the rebuilt next row was edited externally",
      "committed deletion is not cancellation when the final list refresh fails",
      "confirmed highlight deletion finishes after switching tabs without replay or focus loss",
      "selected highlight partial tombstone stops later IDs and retains explicit recovery",
    ].map((scenario) => `G4 contents ${scenario} (mobile=${mobile})`),
    ...["success", "external", "uncertain"].map((mode) => `G4 bookmarks selected serial deletion owns every successor snapshot (${mobile}/${mode})`),
    ...["close", "switch", "switch-close"].map((exit) =>
      `G4 contents bookmark batch continues across tabs and stops on close without overwriting the new UI (${mobile}/${exit})`),
    ...[false, true].map((confirmed) =>
      `G4 contents tab switch only keeps a batch explicitly confirmed in the same turn (${mobile}/${confirmed})`),
    ...["pages", "scroll"].map((mode) => `G4 contents focus prevents ancestor scrolling without navigation or state saves (${mobile}/${mode})`),
    ...["bookmarks", "highlights"].map((tab) => `G4 contents open record metadata follows reflow without losing selection or scroll (${mobile}/${tab})`),
  ]),
  ...[false, true].map((mobile) =>
    `P0 reading-state-copy startup uses canonical state and leaves malformed copies untouched (mobile=${mobile})`),
  ...[false, true].flatMap((mobile) => ["missing", "corrupt"].map((canonical) =>
    `P0 reading-state-copy protection pauses only the affected book and preserves first-create (mobile=${mobile} canonical=${canonical})`)),
  ...[false, true].map((mobile) =>
    `P0 reading-state-copy explicit resolution observes canonical loss and preserves draft actions (mobile=${mobile})`),
  ...[false, true].map((mobile) =>
    `P0 reading-state-copy newer explicit canonical proof does not cancel in-flight typed save (mobile=${mobile})`),
  ...[false, true].map((mobile) =>
    `P0 reading-state-copy later flush protection follows an earlier queued canonical read (mobile=${mobile})`),
  ...[false, true].flatMap((mobile) => [
    "formal hosts render ordered back and forward Lucide controls with a 44px outline",
    "title stays at root center through return and visibility changes",
    "pointer first-open menu focuses its first local action without root heading",
    "keyboard first-open menu keeps focus-visible ring and More naming",
    "bookmark query keeps stable nodes then fails closed and permits real add and remove",
  ].map((scenario) => `P0 Reader UI ${scenario} (mobile=${mobile})`)),
  ...[false, true].flatMap((mobile) => [
    `P0 Reader UI popup actions render finite Lucide icons for selection and existing highlights (mobile=${mobile})`,
    `P0 Reader sheet header drag closes contents and search without closing from body (mobile=${mobile})`,
    `P0 Reader UI keyboard search header handoff closes committed and composed input without mutations (mobile=${mobile})`,
    `P0 Reader UI keyboard note handoff saves only the final composed raw draft once (mobile=${mobile})`,
    `P0 Reader note sheet drag saves once and retries the same raw draft after failure (mobile=${mobile})`,
    `P0 Reader UI immersive title retains close-region bounds without return controls or layout changes (mobile=${mobile})`,
    `P0 Reader UI search input clear X respects IME and invalidates its pending query without mutations (mobile=${mobile})`,
    `P0 Reader UI search results preserve summaries, show EPUB chapter and current page, and retain return navigation (mobile=${mobile})`,
    `P0 Reader UI suppresses owned content context menus without suppressing editor or non-content targets (mobile=${mobile})`,
  ]),
  ...[false, true].map((mobile) =>
    `P0 Reader UI system bars follow only effective mobile Modal chrome (mobile=${mobile})`),
  "P0 Reader UI system bars preserve mobile reading when a paired capability is missing",
  "P0 Reader UI system bars keep their live owner after a refused close",
  "P0 Reader UI system bars restore between mobile owners and reject old UI callbacks",
  ...["close", "unload"].map((exit) =>
    `P0 Reader UI system bars drain pending hide after independent ${exit} without blocking Reader cleanup`),
  ...[false, true].flatMap((mobile) => [
    `P0 Reader opening shields visible original text while projection is delayed, without a cover read (mobile=${mobile})`,
    `P0 cold backlink keeps its loading owner through preflight, actual host load, and target reveal (mobile=${mobile})`,
    `P0 Reader Retry waits for the failed opening task and Session drain before reopening the same book (mobile=${mobile})`,
    `P0 failed cold backlink preflight removes route-only loading UI and reports once without Reader or source I/O (mobile=${mobile})`,
    `P0 Reader soft timeout reports once and Continue waits for the original opening to succeed (mobile=${mobile})`,
  ]),
  "P0 pre-host Close cancels a deferred desktop route before reveal or source work",
  ...["empty", "setText", "detach", "leaf", "modal"].map((operation) =>
    `P0 SDK stylesheet lifecycle releases nested sheets without replacing live theme sheets (${operation})`),
  ...[
    { mobile: false, resizeBeforeRestore: false },
    { mobile: true, resizeBeforeRestore: false },
    { mobile: false, resizeBeforeRestore: true },
  ].map(({ mobile, resizeBeforeRestore }) =>
    `P0 continuous opening coverage includes restored non-home position and final initialization reflow (mobile=${mobile}, resizeBeforeRestore=${resizeBeforeRestore})`),
  ...[false, true].flatMap((mobile) => ["close", "new-route", "failure"].map((outcome) =>
    `P0 accepted initialization reflow keeps owner fencing and safe settlement through ${outcome} (mobile=${mobile})`)),
  ...[false, true].map((mobile) =>
    `P0 opening paint observer detects a yielded mask gap but accepts synchronous handoff (mobile=${mobile})`),
  ...[false, true].flatMap((mobile) => ["scroll", "pages"].map((mode) =>
    `P0 commits mobile programmatic positions before animation is restored without changing data (mode=${mode}, mobile=${mobile})`)),
  ...[false, true].flatMap((mobile) => ["pages", "scroll"].map((mode) =>
    `P0 post-ready observer relayout never exposes an unpositioned mobile flow (mobile=${mobile}, mode=${mode})`)),
  ...["overlap", "close", "failure"].map((outcome) =>
    `P0 mobile relayout veil settles only its own presentation without data changes (outcome=${outcome})`),
  ...[false, true].flatMap((mobile) => ["pages", "scroll"].map((mode) =>
    `P0 ordinary opening and closed-reader copy never access retired trace data (mobile=${mobile}, mode=${mode})`)),
  "P0 cold backlink settles its target and reuses the ready Reader without another load",
  "P0 accepted resize notifications coalesce after loader removal without changing data",
  "P0 failed backlink preflight removes its connected loading surface without opening a Reader",
  "P0 safe Retry advances the host token and restores non-home content without trace data",
  ...[{ mobile: true, mode: "pages" }, { mobile: false, mode: "pages" }, { mobile: true, mode: "scroll" }].map(({ mobile, mode }) =>
    `P0 saved-position restoration keeps non-home content and side-effect-free copy (mobile=${mobile}, mode=${mode})`),
  ...[false, true].flatMap((mobile) => ["pages", "scroll"].map((mode) =>
    `P0 loading paper stays measurable but unpainted until real restoration settles (mobile=${mobile}, mode=${mode})`)),
  ...[false, true].flatMap((mobile) => ["en", "ru", "zh-CN"].map((language) =>
    `P0 BookNotes writes chapter backlink localized note and owned separator through real UI (mobile=${mobile}, language=${language})`)),
  ...[false, true].flatMap((mobile) => [
    `P0 BookNotes inserts reverse-created highlights by spine and UTF16 source order without rewriting survivors (mobile=${mobile})`,
    `P0 BookNotes reports safe append and preserves user framing instead of claiming source order (mobile=${mobile})`,
    `P0 BookNotes note-only and confirmed whole-unit deletion preserve free text and leave no owned separator (mobile=${mobile})`,
  ]),
  ...[0, 1, 2].map((index) =>
    `P0 SDK realm lifecycle initializes a fresh module/window and closes parsed-document selector owners between cases (${index})`),
  ...[false, true].flatMap((mobile) => [
    `G4 late same-hash note receipt cannot reinstall recovery consumed by explicit removal (mobile=${mobile})`,
    `G4 accepted removal keeps its pending receipt consumed across real Reader close (mobile=${mobile})`,
    `G4 removal does not suppress an independent earlier receipt with a different hash (mobile=${mobile})`,
    `G4 consumed late receipt stays retired while a newer raw editor owns the same target (mobile=${mobile})`,
    ...["failed", "partial", "cancel"].map((outcome) =>
      `G4 unsuccessful removal never consumes its already-pending note receipt (${outcome} mobile=${mobile})`),
    `G4 note recovery retires only the consumed committed draft and retry after explicit removal (mobile=${mobile})`,
    ...["popup", "empty-editor"].map((route) =>
      `G4 remove-note consumes recovery before held refresh without depending on old controls (${route} mobile=${mobile})`),
    ...["popup", "empty-editor"].flatMap((route) => ["failed", "partial", "conflict"].map((fault) =>
      `G4 rejected remove-note preserves recovery without hash adoption (${fault} ${route} mobile=${mobile})`)),
    ...["raw-draft", "same-record-editor", "new-receipt", "new-same-hash-receipt", "owner", "session", "generation", "workspace"].map((replacement) =>
      `G4 held removal preserves newer recovery ownership (${replacement} mobile=${mobile})`),
    `G4 removal consumes exact recovery published after its dispatch but before its held receipt (mobile=${mobile})`,
    `G4 failed same-book creation fences note removal and retains both recovery obligations (mobile=${mobile})`,
  ]),
  ...[false, true].flatMap((mobile) => [
    `G4 coverage acknowledges the real late finalize notification without a second masked refresh (mobile=${mobile})`,
    `G4 coverage acknowledges the same real notification received after query during held paint (mobile=${mobile})`,
    ...["query", "paint"].map((phase) =>
      `G4 coverage replays a real later external note body during ${phase} (mobile=${mobile})`),
    ...["free", "eol", "order", "book-color", "A-B-A"].map((change) =>
      `G4 coverage does not confuse real ${change} input changes with an already covered snapshot (mobile=${mobile})`),
  ]),
  ...[false, true].map((mobile) =>
    `P0 settled working-copy cleanup persists Reader edits, reopen and backup without temporary roots (mobile=${mobile})`),
  "P0 desktop empty-directory compatibility settles Reader saves after host ERR_FS_EISDIR",
  ...[false, true].flatMap((mobile) => [
    `G5 restore settlement completes without process-file dependencies across edits and restart (mobile=${mobile})`,
    `G5 restore UX explicitly activates a verified full backup and opens its restored Library (mobile=${mobile})`,
    `G5 completed restore process cleanup explicitly retires a selected old root without changing library data (mobile=${mobile})`,
  ]),
  ...readerLatencyControls,
];

const sourceFocusedTerms = [
  ...integrationControls, "V3 workspace binding rechecks a complete same-path replacement through Settings ",
  "P0 desktop empty-directory compatibility ",
  "G4 latency ", "G4 opening projection completion",
  "U3 ", "U4 ", "D1 ", "U5 ", "U6 ", "U7 ", "N-NOTE-IDENTITY ", "G4 position conflict ", "G4 workspace retry ", "G4 bookmarks ", "G4 contents ", "G4 reader menu rows ",
  "G4 committed note recovery retirement ", "G4 projection coverage through original UI ",
  "original desktop V3 resize lifecycle", "N-D1-COLD business ", "P0 first-exception evidence (not a Native root-cause reproduction)", "G4 workspace diagnostics ", "G4 workspace recovery ",
  "imports via Library and saves a selected passage through visible UI", "G4 external files ", "G4 feedback ", "G4 persisted fixture ", "G4 workspace restore ", "G4 memory lifecycle ", "G4 Library cover ", "G4 navigation ", "G4 return window ", "G4 reader shell ", "G4 reader menu and layout ", "G4 reader feedback ", "G4 reader overlay ", "G4 reader clearance ", "P0 Reader UI ", "P0 reading-state-copy ", "P0 Reader loading through ", "P0 SDK stylesheet lifecycle ", "P0 mobile non-animated positioning ", "P0 post-ready mobile relayout presentation ", "P0 opening lifecycle and diagnostic privacy ", "P0 mobile loading paper paint suppression ", "P0 BookNotes new Markdown format ", "P0 SDK realm lifecycle ", "P0 settled working-copy cleanup ",
];
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const sourceFocusedPattern = `(?:${sourceFocusedTerms.map(escapeRegex).join("|")}|U2 (?!receipt-key))`;
// Vitest separates a suite and test with " > " during filtering, then uses a
// space in JSON. Select by the leaf and still require the full reported title.
// The source pattern already includes the shared integration controls.
const artifactTerms = requiredArtifactControls.filter(title => !sourceFocusedTerms.includes(title))
  .map(title => title === installedManifest ? manifestCase : title);
const artifactPattern = `(?:${sourceFocusedPattern}|${artifactTerms.map(escapeRegex).join("|")})`;

function parseArgs(argv) {
  const options = { mode: undefined, artifact: undefined, evidence: undefined, full: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--source") {
      if (options.mode) throw new Error("Choose exactly one of --source or --artifact");
      options.mode = "source";
    } else if (arg === "--artifact") {
      if (options.mode) throw new Error("Choose exactly one of --source or --artifact");
      options.mode = "artifact";
      options.artifact = argv[++index];
      if (!options.artifact || options.artifact.startsWith("--") || !isAbsolute(options.artifact)) {
        throw new Error("--artifact requires an absolute JavaScript path");
      }
    } else if (arg === "--evidence") options.evidence = argv[++index];
    else if (arg === "--focus") {
      if (options.focus) throw new Error("Choose --focus only once");
      options.focus = argv[++index];
      if (options.focus !== "reader-latency") throw new Error("--focus requires reader-latency");
    } else if (arg === "--full") options.full = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.mode || !options.evidence) throw new Error("Both a run mode and --evidence are required");
  if (options.mode === "artifact" && !options.artifact) throw new Error("--artifact requires a path");
  if (options.mode === "artifact" && options.full) throw new Error("--full is available only with --source");
  if (options.full && options.focus) throw new Error("--full and --focus cannot be combined");
  return options;
}

function sha256(bytes) { return createHash("sha256").update(bytes).digest("hex"); }
function hashFile(path) {
  const bytes = readFileSync(path);
  const stat = statSync(path);
  return { path, bytes: bytes.length, sha256: sha256(bytes), mtimeMs: stat.mtimeMs };
}
function hashBytes(path, bytes) {
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error(`Artifact component is not a regular file: ${path}`);
  return { path, bytes: bytes.length, sha256: sha256(bytes), mtimeMs: stat.mtimeMs };
}
function snapshotArtifactTrio(jsPath, overrides) {
  const trio = readArtifactTrio(jsPath, overrides);
  const paths = { jsPath: trio.jsPath, manifestPath: trio.manifestPath, stylesPath: trio.stylesPath };
  return {
    paths,
    tag: trio.tag,
    files: {
      js: hashBytes(paths.jsPath, trio.js),
      manifest: hashBytes(paths.manifestPath, trio.manifest),
      styles: hashBytes(paths.stylesPath, trio.styles),
    },
  };
}
function hashArtifactTrioPaths(paths) {
  const hashComponent = (path) => {
    try { return hashFile(path); }
    catch (error) { return { path, bytes: null, sha256: null, error: String(error?.message || error) }; }
  };
  return {
    js: hashComponent(paths.jsPath),
    manifest: hashComponent(paths.manifestPath),
    styles: hashComponent(paths.stylesPath),
  };
}
function artifactTrioStable(before, after) {
  return !!before && !!after && ["js", "manifest", "styles"].every((name) => {
    const first = before.files[name];
    const last = after[name];
    return first.path === last.path && first.bytes === last.bytes && first.sha256 === last.sha256;
  });
}
function artifactTrioBinding(snapshot) {
  if (!snapshot) return undefined;
  const fileBinding = ({ path, bytes, sha256: digest }) => ({ path, bytes, sha256: digest });
  return {
    tag: snapshot.tag,
    js: fileBinding(snapshot.files.js),
    manifest: fileBinding(snapshot.files.manifest),
    styles: fileBinding(snapshot.files.styles),
  };
}
function inputFiles(directory) {
  if (!lstatSync(directory).isDirectory()) throw new Error(`UI input directory must not be a symlink: ${directory}`);
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`UI input cannot be a symlink: ${path}`);
    if (entry.isDirectory()) return inputFiles(path);
    if (!entry.isFile()) throw new Error(`UI input is not a regular file: ${path}`);
    return [path];
  });
}
function snapshotInputs() {
  // Hash the actual service/adapter/helper tree, not only the entrypoint. HEAD does not detect uncommitted edits.
  const files = [...inputFiles(resolve(repoRoot, "src")),
    ...inputFiles(resolve(repoRoot, "tests/helpers")), ...inputFiles(resolve(repoRoot, "tests/fixtures")),
    testPath, configPath, fixtureBuilder,
    resolve(repoRoot, "manifest.json"), resolve(repoRoot, "scripts/package-identity.mjs"),
    resolve(repoRoot, "scripts/verification-source.mjs"),
    resolve(repoRoot, "styles.css"), resolve(repoRoot, "package.json"), resolve(repoRoot, "package-lock.json"),
    resolve(repoRoot, "tsconfig.json"), resolve(repoRoot, "esbuild.config.mjs"), resolve(repoRoot, "scripts/verify-ui-artifact.mjs")];
  return [...new Set(files)].sort().map((path) => {
    if (!lstatSync(path).isFile()) throw new Error(`UI input is not a regular file: ${path}`);
    return hashFile(path);
  });
}
function flattenCases(testReport) {
  return (testReport?.testResults || []).flatMap((suite) => (suite.assertionResults || []).map((test) => ({
    title: test.fullName || test.title || "<untitled>",
    status: test.status || "unknown",
    failureMessages: test.failureMessages || [],
  })));
}
function readArtifactInitialization(traceRoot) {
  const traceDirs = readdirSync(traceRoot).filter((name) => name.startsWith("p0-traces-"));
  if (traceDirs.length !== 1) return { path: null, report: null, error: `Expected one P0 trace directory; found ${traceDirs.length}` };
  const path = resolve(traceRoot, traceDirs[0], "artifact-initialization.json");
  if (!existsSync(path)) return { path, report: null, error: "Artifact initialization report was not written" };
  return { path, report: JSON.parse(readFileSync(path, "utf8")), error: null };
}

let options;
try { options = parseArgs(process.argv.slice(2)); }
catch (error) { console.error(`${error.message}\n${usage}`); process.exit(2); }
if (options.help) { process.stdout.write(usage + "\n"); process.exit(0); }

const evidenceDir = resolve(options.evidence);
if (existsSync(evidenceDir)) {
  console.error(`Evidence path already exists; refusing to overwrite it: ${evidenceDir}`);
  process.exit(2);
}
mkdirSync(evidenceDir);
const traceRoot = resolve(evidenceDir, "traces");
const cacheDir = resolve(evidenceDir, "cache/vite");
const fsCacheDir = resolve(evidenceDir, "cache/modules");
mkdirSync(traceRoot);
mkdirSync(dirname(cacheDir), { recursive: true });
mkdirSync(fsCacheDir, { recursive: true });
const progressLogPath = resolve(evidenceDir, "progress.jsonl");
const progressReporterPath = resolve(evidenceDir, "progress-reporter.mjs");
writeFileSync(progressReporterPath, `import { appendFileSync } from "node:fs";
const logPath = process.env.OB_EBOOK_G3_PROGRESS_PATH;
const MAX_MESSAGE_LENGTH = 1000;
const MAX_TYPE_LENGTH = 100;
const MAX_FRAME_TEXT_LENGTH = 500;
function boundedText(value, limit) {
  const text = typeof value === "string" ? value : "";
  return text.length <= limit ? text : text.slice(0, limit - 1) + "…";
}
function errorSummary(result) {
  if (result.state !== "failed") return undefined;
  const firstError = result.errors?.[0];
  if (!firstError) return undefined;
  const summary = {
    type: boundedText(typeof firstError.name === "string" && firstError.name ? firstError.name : "Error", MAX_TYPE_LENGTH),
    message: boundedText(firstError.message, MAX_MESSAGE_LENGTH),
  };
  const firstFrame = Array.isArray(firstError.stacks) ? firstError.stacks[0] : undefined;
  if (firstFrame && typeof firstFrame === "object") {
    summary.firstFrame = {
      method: boundedText(firstFrame.method, MAX_FRAME_TEXT_LENGTH),
      file: boundedText(firstFrame.file, MAX_FRAME_TEXT_LENGTH),
      line: Number.isFinite(firstFrame.line) ? firstFrame.line : null,
      column: Number.isFinite(firstFrame.column) ? firstFrame.column : null,
    };
  }
  return summary;
}
function write(event, testCase, status, result) {
  const entry = { at: new Date().toISOString(), event, fullName: testCase.fullName, status };
  const error = event === "end" && result ? errorSummary(result) : undefined;
  if (error) entry.error = error;
  appendFileSync(logPath, JSON.stringify(entry) + "\\n");
}
export default class ProgressReporter {
  onTestCaseReady(testCase) { write("start", testCase, "running"); }
  onTestCaseResult(testCase) {
    const result = testCase.result();
    write("end", testCase, result.state, result);
  }
}
`);

const artifactPath = options.mode === "artifact" ? resolve(options.artifact) : undefined;
const artifactOverrides = options.mode === "artifact" ? {
  ...(process.env.OB_EBOOK_G3_MANIFEST_PATH ? { manifestPath: process.env.OB_EBOOK_G3_MANIFEST_PATH } : {}),
  ...(process.env.OB_EBOOK_G3_STYLES_PATH ? { stylesPath: process.env.OB_EBOOK_G3_STYLES_PATH } : {}),
} : undefined;
const startedAt = new Date().toISOString();
const requiredControls = options.focus ? readerLatencyControls : requiredArtifactControls;
const controlsRequired = options.mode === "artifact" || !!options.focus;
const filter = options.focus ? `(?:${requiredControls.map(escapeRegex).join("|")})`
  : options.mode === "artifact" ? artifactPattern : options.full ? undefined : sourceFocusedPattern;
const command = [
  process.execPath, vitestCli, "run", "--config", configPath, "--configLoader", "native",
  "--no-cache", "--no-fsModuleCache", "--fsModuleCachePath", fsCacheDir,
  "--reporter=json", "--reporter", progressReporterPath,
  "--outputFile.json", resolve(evidenceDir, "vitest.json"),
  ...(filter ? ["-t", filter] : []),
];
let artifactBefore;
let artifactAfter;
let artifactTrioBefore;
let artifactTrioAfter;
let artifactTrioAfterTag;
let artifactTrioAfterError;
let artifactPaths;
let inputBefore = [];
let inputAfter = [];
let albumFile;
let albumAfter;
function fieldBook() {
  const supplied = process.env.OB_EBOOK_QA_ALBUM_BOOK;
  const folder = resolve(evidenceDir, "fixtures");
  if (!supplied) execFileSync(process.execPath, [fixtureBuilder, folder], { cwd: repoRoot, timeout: 60000 });
  albumFile = supplied ? resolve(supplied) : resolve(folder, "album.epub");
  const { bytes, sha256 } = hashFile(albumFile);
  return { kind: supplied ? "supplied" : "synthetic", bytes, sha256 };
}

let gitHeadBefore;
let gitHeadAfter;
let boundInputBinding;
let spawnResult;
let testReport;
let reportReadError;
let artifactInitialization = { path: null, report: null, error: "Not applicable in source mode" };
const selectedCases = [];
const notSelectedCases = [];
const missingControls = [];
const failedSelectedCases = [];

try {
  if (!existsSync(vitestCli)) throw new Error(`Vitest CLI is missing: ${vitestCli}`);
  if (artifactPath) {
    artifactTrioBefore = snapshotArtifactTrio(artifactPath, artifactOverrides);
    artifactPaths = artifactTrioBefore.paths;
    artifactBefore = artifactTrioBefore.files.js;
  }
  inputBefore = snapshotInputs();
  gitHeadBefore = checkoutHead(repoRoot);
  boundInputBinding = {
    gitHead: gitHeadBefore,
    ...(options.full ? { album: fieldBook() } : {}),
    sourceInputsSha256: verificationDigest(repoRoot, inputBefore),
    artifact: artifactBefore && { path: artifactBefore.path, bytes: artifactBefore.bytes, sha256: artifactBefore.sha256 },
    artifactTrio: artifactTrioBinding(artifactTrioBefore),
    files: inputBefore.map(({ path, bytes, sha256: digest }) => ({ path, bytes, sha256: digest })),
    testFilter: filter || null,
    requiredArtifactControls: controlsRequired ? requiredControls : [],
  };

  const env = { ...process.env,
    OB_EBOOK_G3_P0_TRACE_DIR: traceRoot,
    OB_EBOOK_G3_PROGRESS_PATH: progressLogPath,
    OB_EBOOK_G3_VITEST_CACHE_DIR: cacheDir,
    OB_EBOOK_G3_VITEST_FS_CACHE_DIR: fsCacheDir,
  };
  // Historical samples and diagnostic profiles belong to separate workers.
  // Inherit no alternative book, seed or profile outside this run's binding.
  for (const name of [
    "OB_EBOOK_INTERNAL_SAMPLE_HISTORY_DIR", "OB_EBOOK_QA_ALBUM_BOOK",
    "OB_EBOOK_COLD_OPEN", "OB_EBOOK_COLD_PROFILE", "OB_EBOOK_RESIDENT_SEED", "OB_EBOOK_WRITE_RESIDENT_SEED",
    "OB_EBOOK_G4_PERF_CONFIG", "OB_EBOOK_G4_OPEN_ONLY", "OB_EBOOK_G4_HEAP_DIAG_CONFIG",
  ]) delete env[name];
  if (albumFile) env.OB_EBOOK_QA_ALBUM_BOOK = albumFile;
  if (artifactPaths) {
    env.OB_EBOOK_G3_ARTIFACT_PATH = artifactPaths.jsPath;
    env.OB_EBOOK_G3_MANIFEST_PATH = artifactPaths.manifestPath;
    env.OB_EBOOK_G3_STYLES_PATH = artifactPaths.stylesPath;
  } else {
    delete env.OB_EBOOK_G3_ARTIFACT_PATH;
    delete env.OB_EBOOK_G3_MANIFEST_PATH;
    delete env.OB_EBOOK_G3_STYLES_PATH;
  }
  spawnResult = spawnSync(process.execPath, command.slice(1), {
    // A 1,705-case source run took 1,763 s before the new host checks. Keep a finite
    // process deadline for that larger run. Per-test and hook deadlines stay fixed.
    cwd: repoRoot, env, encoding: "utf8", timeout: options.full ? 3600000 : 1800000, maxBuffer: 32 * 1024 * 1024,
  });
  writeFileSync(resolve(evidenceDir, "stdout.log"), spawnResult.stdout || "");
  writeFileSync(resolve(evidenceDir, "stderr.log"), spawnResult.stderr || "");
  const vitestReportPath = resolve(evidenceDir, "vitest.json");
  if (existsSync(vitestReportPath)) testReport = JSON.parse(readFileSync(vitestReportPath, "utf8"));
  else reportReadError = "Vitest did not produce a JSON report";
  if (artifactPath) {
    artifactTrioAfter = hashArtifactTrioPaths(artifactPaths);
    artifactAfter = artifactTrioAfter.js;
    try {
      artifactTrioAfterTag = readArtifactTrio(artifactPaths.jsPath, {
        manifestPath: artifactPaths.manifestPath, stylesPath: artifactPaths.stylesPath,
      }).tag;
    } catch (error) {
      artifactTrioAfterError = String(error?.message || error);
    }
    artifactInitialization = readArtifactInitialization(traceRoot);
  }
  inputAfter = snapshotInputs();
  if (albumFile) albumAfter = hashFile(albumFile);
} catch (error) {
  reportReadError = String(error?.stack || error);
  if (artifactPaths) {
    try {
      artifactTrioAfter = hashArtifactTrioPaths(artifactPaths);
      artifactAfter = artifactTrioAfter.js;
    } catch { /* Keep any partial after-run report when an artifact component is unavailable. */ }
  }
  if (!artifactAfter && artifactPath && existsSync(artifactPath)) artifactAfter = hashFile(artifactPath);
}
try { gitHeadAfter = checkoutHead(repoRoot); } catch { gitHeadAfter = undefined; }

const allCases = flattenCases(testReport);
const filterRegex = filter ? new RegExp(filter) : null;
for (const test of allCases) {
  const selected = !filterRegex || filterRegex.test(test.title);
  const item = { title: test.title, status: test.status };
  if (options.full && test.status === "skipped" && (test.title === installedManifest || test.title === installedColdOpen)) {
    notSelectedCases.push({ ...item, reason: test.title === installedManifest
      ? "requires the installed manifest and stylesheet; mandatory in --artifact mode"
      : "requires a separate installed cold-open worker with --expose-gc and OB_EBOOK_COLD_OPEN=1" });
  } else if (selected) selectedCases.push(item);
  else notSelectedCases.push({ ...item,
    reason: options.mode === "artifact" && /U2 receipt-key/.test(test.title)
      ? "source-private shared selection-helper closure is absent from the production artifact; explicitly excluded"
      : "outside the configured public/focused selection; use --source --full for the complete source suite",
  });
}
if (controlsRequired) {
  for (const requiredTitle of requiredControls) {
    const matches = selectedCases.filter((test) => test.title.endsWith(requiredTitle));
    if (matches.length !== 1 || matches[0].status !== "passed") missingControls.push({ title: requiredTitle, matchingCases: matches });
  }
}
for (const test of selectedCases) if (test.status !== "passed") failedSelectedCases.push(test);
const privateSelected = selectedCases.filter((test) => /U2 receipt-key/.test(test.title));
const artifactLoadedHash = artifactInitialization.report?.sha256;
const artifactInitStatus = artifactInitialization.report?.status;
const bridgedExternals = artifactInitialization.report?.bridgedExternals;
const rejectedExternals = artifactInitialization.report?.rejectedExternals;
const initExternalPolicyOk = options.mode !== "artifact" || (Array.isArray(bridgedExternals)
  && bridgedExternals.length > 0 && bridgedExternals.every((name) => name === "obsidian")
  && Array.isArray(rejectedExternals) && !rejectedExternals.includes("obsidian"));
const inputsStable = inputBefore.length > 0 && inputAfter.length === inputBefore.length
  && inputBefore.every((input, index) => input.path === inputAfter[index].path && input.sha256 === inputAfter[index].sha256)
  && (!options.full || !!albumAfter && boundInputBinding?.album?.sha256 === albumAfter.sha256)
  && gitHeadBefore !== undefined && gitHeadBefore === gitHeadAfter
  && boundInputBinding?.sourceInputsSha256 === verificationDigest(repoRoot, inputAfter);
const artifactStable = !artifactPath || artifactTrioStable(artifactTrioBefore, artifactTrioAfter);
const vitestPassed = spawnResult?.status === 0 && testReport?.success === true && selectedCases.length > 0
  && failedSelectedCases.length === 0 && !reportReadError;
const artifactPassed = options.mode !== "artifact" || (artifactInitStatus === "PASS"
  && artifactLoadedHash === artifactBefore?.sha256 && artifactStable && initExternalPolicyOk
  && missingControls.length === 0 && privateSelected.length === 0);
const passed = vitestPassed && artifactPassed && inputsStable && missingControls.length === 0;

const inputBinding = boundInputBinding || {
  gitHead: gitHeadBefore ?? null,
  artifact: artifactBefore && { path: artifactBefore.path, bytes: artifactBefore.bytes, sha256: artifactBefore.sha256 },
  artifactTrio: artifactTrioBinding(artifactTrioBefore),
  files: inputBefore.map(({ path, bytes, sha256: digest }) => ({ path, bytes, sha256: digest })),
  testFilter: filter || null,
  requiredArtifactControls: controlsRequired ? requiredControls : [],
};
const result = {
  schemaVersion: 1,
  status: passed ? "PASS" : "FAIL",
  mode: options.focus ? options.mode === "artifact" ? "production-artifact-targeted" : "source-targeted"
    : options.mode === "artifact" ? "production-artifact-public" : options.full ? "source-full" : "source-focused",
  controlFocus: options.focus || null,
  testScope: options.focus
    ? "29 registered reader-latency/opening controls only; not the full artifact gate or repository-wide tests"
    : "tests/g3-p0-plugin-flow.test.ts only; --full runs source-applicable UI tests with a supplied or synthetic album, not repository-wide tests",
  startedAt, finishedAt: new Date().toISOString(),
  evidenceDirectory: evidenceDir,
  progressLog: progressLogPath,
  command: [process.execPath, ...command.slice(1)],
  process: { exitCode: spawnResult?.status ?? null, signal: spawnResult?.signal ?? null, error: spawnResult?.error?.message ?? null },
  inputBinding,
  inputBindingSha256: sha256(Buffer.from(JSON.stringify(inputBinding))),
  artifactAfter: artifactAfter && { path: artifactAfter.path, bytes: artifactAfter.bytes, sha256: artifactAfter.sha256 },
  artifactTrioAfter: artifactTrioAfter && {
    tag: artifactTrioAfterTag ?? null,
    js: { path: artifactTrioAfter.js.path, bytes: artifactTrioAfter.js.bytes, sha256: artifactTrioAfter.js.sha256, ...(artifactTrioAfter.js.error ? { error: artifactTrioAfter.js.error } : {}) },
    manifest: { path: artifactTrioAfter.manifest.path, bytes: artifactTrioAfter.manifest.bytes, sha256: artifactTrioAfter.manifest.sha256, ...(artifactTrioAfter.manifest.error ? { error: artifactTrioAfter.manifest.error } : {}) },
    styles: { path: artifactTrioAfter.styles.path, bytes: artifactTrioAfter.styles.bytes, sha256: artifactTrioAfter.styles.sha256, ...(artifactTrioAfter.styles.error ? { error: artifactTrioAfter.styles.error } : {}) },
    tagVerificationError: artifactTrioAfterError ?? null,
  },
  artifactInitialization: {
    reportPath: artifactInitialization.path,
    status: artifactInitStatus ?? null,
    loadedSha256: artifactLoadedHash ?? null,
    externals: artifactInitialization.report?.externals ?? null,
    bridgedExternals: bridgedExternals ?? null,
    rejectedExternals: rejectedExternals ?? null,
    cjsPolicy: artifactInitialization.report?.cjsPolicy ?? null,
    modeledWebAPIs: artifactInitialization.report?.modeledWebAPIs ?? null,
    limitations: artifactInitialization.report?.limitations ?? null,
    error: artifactInitialization.error,
  },
  testReport: testReport ? {
    path: resolve(evidenceDir, "vitest.json"),
    total: testReport.numTotalTests,
    passed: testReport.numPassedTests,
    failed: testReport.numFailedTests,
    pendingOrFiltered: testReport.numPendingTests,
    selected: selectedCases.length,
    selectedPassed: selectedCases.filter((test) => test.status === "passed").length,
  } : { path: null, error: reportReadError || "No test report" },
  selection: {
    filter: filter || null,
    requiredArtifactControls: requiredControls.map((title) => ({
      title, status: controlsRequired && !missingControls.some((item) => item.title === title) ? "passed" : controlsRequired ? "missing-or-failed" : "not-applicable",
    })),
    selected: selectedCases,
    notSelected: notSelectedCases,
    missingControls,
    failedSelected: failedSelectedCases,
  },
  verification: {
    vitestPassed, artifactPassed, inputsStable, artifactStable, initExternalPolicyOk,
    noPrivateSourceHelperCasesSelected: privateSelected.length === 0,
  },
};
writeFileSync(resolve(evidenceDir, "run.json"), JSON.stringify(result, null, 2));
process.stdout.write(JSON.stringify({
  status: result.status, mode: result.mode, evidence: evidenceDir,
  artifactSha256: result.inputBinding.artifact?.sha256 ?? null,
  selected: result.testReport.selected ?? 0, passed: result.testReport.selectedPassed ?? 0,
  failed: result.testReport.failed ?? null, controlsPassed: controlsRequired ? requiredControls.length - missingControls.length : null,
  notSelected: notSelectedCases.length, inputBindingSha256: result.inputBindingSha256,
}, null, 2) + "\n");
if (!passed) process.exitCode = spawnResult?.status && spawnResult.status !== 0 ? spawnResult.status : 1;
