# Community Gallery

Status: `accepted`

Primary owners: `worker/gallery.ts` with its route modules,
`worker/gallery-do.ts` with the `worker/gallery-store*.ts` modules,
`worker/auth.ts`, `worker/auth-do.ts`, `apps/editor` landing feed

## Trust boundary

The only input is Project JSON passing `parseProject`. Stored canonical text and
preview SVG are derived server-side; client markup is never stored or served.
Previews come from `@icm/render-svg` (top document) as `image/svg+xml` with a
restrictive CSP.

## Reader access

- Public Gallery reads are open to anyone, signed in or not, with no count of
  who reads and no daily limit: list, search, tags, sources, authors, entry,
  Project, preview, the version history of public entries, statistics,
  reference images, `maintenance/netlists`, the review queues and an
  entry's public [Review conversations](#reviews). Writes (publish, update, likes, reviews,
  reference images, moderation) need a session. Bundled editor examples are
  not Gallery content. A page that knows its reader is signed out
  (`/api/auth/me` says no user) sends no read that needs an account (My
  shelf's Projects, dataset bookmarks) and shows its sign-in prompt at once.
- "Public" means on the wall; admin, owner-only and write routes keep
  stricter checks. Previews are `private`; the edge cache holds immutable
  bytes; sessions are cached one minute per isolate.
- A browser counts one view of a public circuit a day, wherever it opens it:
  its card over the wall, its `/g/<id>` page or its Project opened in the
  editor (not placed as a Cell) sends same-origin `POST /api/gallery/<id>/view`. The store adds one to the UTC
  day's count (`gallery_entry_opens`: entry, day, count; never who). Its
  owner's view, a bearer token's and reads of any kind never count. Another
  origin, or a request naming none (neither `Origin` nor `Sec-Fetch-Site`),
  gets 403; a circuit that is not public 404.
- The wall list, `summary=1`, `publicCard=1` and a public entry carry
  `views`, the total since `VIEWS_SINCE` (`apps/editor/src/gallery-views.ts`).
  A card shows a nonzero total; [Profile Insights](#directory-and-insights)
  shows periods. Earlier days counted every Project read and appear only in
  the private `owner-data` report, which keeps its own authorization and scope.

## Crawlers, AI and floods

- `robots.txt` and `llms.txt` (`worker/usage-policy.ts`) state the usage
  revision policy. Check rights before mirroring or AI training. Honor earlier
  grants and dataset licenses. Community entries without receipts return
  legacy status with no inferred license. Dataset detail and version reads
  retain their registry credit, source and license. Neither a public read
  nor an Agent action grants new rights. Live submissions and updates reject
  trial terms. Private Testbench folders cannot hide stimulus on a sheet.
  Public reads have no request-rate cap or daily download quota.
  `robots.txt` allows search with `Content-Signal: search=yes`
  and `Disallow: /g/`. Twitterbot and Discordbot may fetch entry links and their social PNGs under `/g/`. `llms.txt` names the download script and
  the list and entry API and no other resource while public Gallery
  documents are off; `sitemap.xml` stays 404. The page shell's `<noscript>`
  note and the signed-in Gallery's footnote show the one-line note
  (`apps/editor/src/usage-policy-note.ts`, its one source); the Agent's MCP
  Gallery tool and the HTTP Agent operation point to `llms.txt`.
- `scripts/gallery-download.mjs` (Node 18 or newer, no account or install)
  downloads every public circuit, oldest first, or those its filters select:
  `--source`, `--q`, `--tags`, `--author`, `--parts`, `--netlistable`,
  `--subcomponents`, `--sim 1`, `--verified 1`, and
  `--url` with a wall link's filters (the link's `netlist` is the list's
  `netlistable`; `verified=1` and `tier=verified|netlist|all` carry over; a link needing a signed-in reader is refused). It writes
  `index.json` (the list's entries) and `entries/<id>.json`
  (`{entry, projectText, simulationCheck?, rights?, supplements?}`).
  Only successfully downloaded entries in the current index form a snapshot.
  Unfiltered, unlimited reruns move unchanged managed delistings to separate
  retired folders. Prior unmanaged and edited files may remain on disk.
  Never build a corpus by globbing directories. The tool carries provenance. CC0 requires no credit.
  Downloads start without fixed pacing, 32 in parallel by default;
  `--concurrency N` accepts any positive safe integer. There is no total-count
  or runtime cap; `--max N` is an optional reader-selected subset.
  A rerun keeps a file only if it parses with its
  id, current `entry.publicationRevision` and a non-empty `projectText`. It ends with downloaded, kept and failed
  counts and exits 1 when the list or any circuit failed; a `--source` that
  `GET /api/gallery/sources` does not list is refused, and an `--author` that
  selects nothing is reported with the bylines containing it.
- `pnpm gallery:dataset [DIR]` (`scripts/gallery-dataset.mjs`, in a
  checkout) keeps a figure-and-netlist dataset of every public circuit in DIR,
  default `$ANALOG_CANVAS_DATA/gallery`, else
  `~/Documents/analog-canvas-data/gallery`, never inside the repository:
  `circuits/<id>/` holds `meta.json`, `schematic.svg`, `reference.*`,
  `figure.*` and `source.sp` (a dataset's own netlist, verbatim), and
  `netlists/<variant>.sp` beside `.scs` for `saved` and each open Process,
  exported by this checkout's headless engine (`saved` equals the site's
  export); a blocked export writes no file and is named with every warning in
  `netlists/diagnostics.json`. Reruns follow the change feed and export every
  netlist again when the engine changed or with `--full`. Preserve revision
  rights in meta.json. Retire previously indexed delistings outside circuits/.
  Keep unrelated data outside generated directories.

- **Publish as Open Circuit** dedicates the reviewed community revision to
  [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/). Private saves,
  opening a dialog and Agent permissions grant nothing. Web authors must
  leave the authority box checked and publish. Agent changes require explicit
  approval in the Editor. The authenticated request binds account, target,
  action, terms version, selected scope and request digest within five minutes.
  A dataset correction retains the source terms. A community drawing fix
  dedicates only the contributor's correction (`drawing-fix`). Preserve the
  prior terms of the underlying drawing, details and Testbenches.
  Metadata edits cover only changed details. Exclude third-party rights,
  separate attachments and models. Retain original byline, contributors,
  scope and source revision across transfers and restores. Withdrawal cannot
  revoke CC0. Citation is appreciated, but not required under CC0.
- Review historical public revisions by source and scope. Keep earlier rights
  and require evidence of authority for each additional dedication. Never
  infer consent from visibility. Leave private, deleted and withdrawn work
  offline. Preserve dataset terms even inside mixed works.

- Bulk download is available through the public HTTP API and download script;
  the Gallery wall has no bulk-download button or menu.
- No account is blocked for how it reads or writes; the account blocks and
  trap circuits of before 2026-11-09 are retired with their records.
- Gallery `GET` and `HEAD` requests (`/api/gallery` and `/api/gallery/…`)
  bypass the API flood limiter, including Projects, previews, reference
  images and bulk netlists. Private and owner-only routes still authenticate.
  Other `/api/*` requests keep a flood limit of 1200 requests a minute per
  client network (an IPv4 address or an IPv6 /64; Workers rate limiting,
  `API_RATE_LIMITER`). Past it:
  `429 {"error":"too-many-requests","retryAfterSeconds":60,"usage":…}` with
  `Retry-After: 60`. It is neither a download quota nor a daily allowance.
  Also uncounted: the
  Owner's backup and smoke credentials, requests with no client address, and
  `/api/arena/…`, which is forwarded unchanged. A failing limiter lets
  requests through.

## Public surface

### Web navigation

- Analog Canvas opens resources. Gallery and Editor stay visible. Leaving the
  Editor through Gallery uses the unsaved-work guard. Keep presenter credit,
  Analytics and the circuit count's contributor controls outside the menu.
- The Gallery and Editor headers share one order. Left: Analog Canvas,
  Gallery and Editor, then the Editor's menus. Middle: presenter credit, with
  Analytics in the Gallery. Right, aligned to the edge: Simulate (Editor),
  Agent, Share to Gallery, the site links, then the account's initial.
  Controls shared by both pages keep the same place.
- On the Gallery homepage, **What's new** (**New** at 1100px and narrower)
  follows Editor and opens `/changelog`, which leads with the skippable
  [quick tour](../user/getting-started.md) at `/new` and, with an invite,
  [Discord](#discord), then the day-by-day log. Analog Canvas lists What's
  new with its newest day, then the tour.
- A browser that last read What's new before its newest day sees one dot a
  page, on the homepage's What's new or else on Analog Canvas, and one on
  What's new in its menu; never on the wall or its cards. Reading What's new
  clears it. First visits and browsers without usable local storage see none.
- At rest, Share to Gallery is the header's only filled button. The current
  page is marked by colour and an underline.
- The presenter credit fills the room between the header's sides and shows
  what fits there on one line: in the Gallery the whole credit with visitor
  counts, then without them, which is always so once the brand folds to its
  logo, then the Z mark; in the Editor the whole credit, then the mark with the
  name, then the mark.
  Hidden words stay the links' accessible names and tooltips.
- Too narrow for the mark, both headers hide the presenter credit (and Gallery
  visitor stats) instead of wrapping it onto a second row: the Gallery keeps its
  controls on one row down to phone widths, and the Editor puts its actions on
  the second row under its menus. Labels give way before controls. Report bug
  keeps its words at half a screen and wider unless a Sign in or switch-back
  button needs the room.
- Gallery **Share to Gallery** offers contribution routes. Gallery **Agent** copies the
  [start message](web-agent-session.md#pairing). Neither grants access or
  publishes.
- Editor **Share to Gallery** opens the publication dialog. **Publish to Gallery** and
  **Update in Gallery** confirm the Open Circuit action above. Preserve the
  separate correction flows. A public entry need not appear in Verified.

### Discord

- With an invite code in the `canvas-discord-invite` meta tag, the Web header
  shows Discord alongside GitHub and the issue and email report links,
  Analog Canvas lists **Discord · ask in #circuits**, and What's new leads
  with a card into it. Each opens a new tab.
- A Discord link opens the invite until the browser has opened it once, then
  the channel in the `canvas-discord-channel` meta tag
  (`<server>/<channel>`). Canvas cannot tell who joined, so the quick tour's
  **Join Discord** always opens the invite, as does every link on a host
  without that tag or in a browser without usable local storage.
- With an invite, a desktop browser's first visit on which a dismissible
  question fits between the tabs and order controls also shows it, without its
  quote when the room is short. It is judged once, when the wall's counts are
  in and its tab is shown; a visit with no room for it then leaves the question
  for a later visit. It scrolls away with the tabs and is a Discord link too.
  Phones, visits after it was shown and browsers without usable local storage
  get no question.

### List

`GET /api/gallery` → `{entries, nextCursor}`, matching public entries in
`order`, keyset cursor, limit ≤60.

- The first page adds `total`, `effectiveTier` (`"verified" | "netlist" | "all"`), `filterCounts`, `authors` and, on the merged
  wall, `sources`. Cursor pages omit these statistics and run no wall-wide
  aggregate queries; callers retain the first page's statistics until a
  refresh or filter change.
- Filters, all applied before the first page's statistics:
  `author` (byline, ignoring ASCII letter case) or `owner` (account),
  `tags=a,b` (ANY, exact stored text; `*custom` is any tag that names no
  concept), `functions=`, `implementations=` and
  `attributes=` (comma-separated [concept](#classification-and-attention)
  ids: ANY within one, every one given must match; at most 64 each; an id
  the taxonomy lacks narrows to nothing),
  `netlistable=0|1`, `verified=1`,
  `tier=verified|netlist|all|auto` (omitted or `all`: every public entry;
  `verified`: `verified = 1`; `netlist`: `verified = 1 OR netlistable = 1`;
  `auto`: resolves across all stores in the active wall scope to `"verified"`
  when any store has a public verified entry, else `"all"`),
  `ai=1|0|dataset` (the AI mark; community circuits without it; reference
  datasets' circuits), `subcomponents=1|0` (only subcomponents extracted from
  drawn blocks, or hide them to show top-level circuits only), `reference=0` (no reference image from its author; not
  offered on a dataset's wall), `sim=1` (entries with a Sim mark visible to this reader), `liked=1` (signed
  out selects none),
  `parts=0-10,…` (ANY taxonomy size; a key the taxonomy no longer has reads
  as the size holding its lower bound, `41-` as `31-`; one no size holds
  narrows nothing), `q`, authorized
  `attention`/`reason`.
- `order`: `newest` (default without `q`), `oldest`, `parts`/`fewest`
  (unknown counts last), `likes` (most first, then newest), or `random` with
  `seed=[a-z0-9]{1,16}`, applied across stores before pagination; a pin
  changes no order. With `q` and no other order (a `seed` included) the list
  ranks by [relevance](#search-tags-and-authors): tier first, then newest,
  its cursor `t<tier>|<created_at>|<id>`. The Gallery sends the reader's
  chosen order, Newest included, with every search. A page's ids are sorted
  off the covering metadata index and its tiles read off the card index,
  never the rows behind their Projects and previews.
- `pinned=1` answers only the pinned entries the same search and filters
  keep, the latest pin first, at most 6, unpaged and without statistics. The
  wall asks for them beside its first page. It shows that head, the linked
  circuit if any, then the ordinary pages, once per ID. A head change keeps
  ordinary pages and their positions. A changed first ordinary page's ID
  order or cursor restarts paging from its new cursor. Further pins keep
  their ordinary place. Downloads, exports and the Agent never ask.
- `filterCounts` gives each side (`netlistable`/`withoutNetlist`,
  `ai`/`human`/`datasets`, `subcomponents`/`topLevel`), quality tier
  (`verified`, `netlistTier`, `allTiers`, each counted with the tier/netlist
  filter left out, plus unfiltered `totalVerified` across the active store
  scope), size (`componentRanges`) and reason
  (`attentionKinds`) with every other filter applied and its own left out, and
  `liked`, `attention`, `withoutReference` and `sim` (only where `sim=1` is
  honored) over the wall as filtered; the
  `authors` aggregate counts before pagination. Rejected and recycled entries
  never appear.
- Entry fields: `previewRevision`, `previewWidth`/`previewHeight` (may be absent;
  clients keep a fallback; they size the box, not a raster: cards show the
  stored SVG, which each screen draws at its own pixel density, so no raster
  preview is stored or scaled), `netlistable`, `aiGenerated: true` (publisher's word;
  else omitted), `simVerified: true` (allowed viewers only), `componentCount`
  (top-Cell parts, a subcircuit once; not Ports, markers, drafting or undrawn
  Instances), `parentEntryId` and `parentEntry` (`{id, name}`, when the entry
  is a public subcomponent of a drawn block), `subcomponents` (`[{id, name}]`)
  and `subcomponentCount` (on wall reads, when non-empty), `likes`,
  `likedByViewer`, `feedback` (`{issues, comments}`: the current version's
  public open issues and comments as the [review queue](#reviews) counts
  them, on wall reads and a public entry's own `GET /api/gallery/<id>`,
  omitted when both are 0), and the card presentation: `pinnedAt` (when a maintainer
  pinned it), `highlighted: true`, `verified: true` (human maintainer-verified
  clean schematic) and `hiddenReadings` (`"all"` or the
  names of the card readings a maintainer hid), each omitted when cleared,
  `classification` (the [effective classification](#classification-and-attention);
  details carry it too), `tagGroups` (each tag spelled as an alias, with its
  concept group), `tagConcepts` (each tag naming a concept the
  classification holds, with that concept's `{id, tag}`), each omitted when
  none, and under `q`, on a tier 2 row, `matchReason`
  (`{field: "tag", tag}` or `{field: "description" | "author" | "details"}`). Wall tiles
  show `Subcomponent` beside the other marks
  and link bidirectionally with their parent and
  subcomponents (and in Project Info and the phone view, keeping the dataset
  license where applicable).
- `netlistable` is `designExtractsNetlist` at the editor's export standard:
  missing models leave it; an empty top Cell or reachable empty local child
  Cell (no extracted devices), a missing MOS body, unresolved required pin or
  `DEAD_END_NET` ([netlist export](netlist-export.md#unfinished-drawings))
  clears it. It and `componentCount` are recomputed on every write and, by
  stored rule version, by the scheduled pass.

### Search, tags and authors

- A verified circuit wears a top-left 45° diagonal **Verified** corner ribbon
  on wall tiles, opened reading cards and the phone circuit preview. A pinned tile hangs a narrow accent bookmark from its top-left edge (sliding right of the **Verified** ribbon when both apply), named
  **Pinned** only on hover, and is a pale-blue mount around its drawing's
  white paper. A highlighted tile has a foil edge outside it: an accent
  gradient ring with a soft glow. None moves the drawing or changes the
  tile's size, title or ink. A `/?entry=` link rings its circuit wherever it
  appears in the wall's opening order.

- A tile shows up to three metrics for the published circuit. Each puts its
  short name, value and unit on one line. Shared conditions apply to every
  reading. A condition specific to a reading appears beside its label.
  Unclear subjects and conditions are omitted. A stated design feature may follow.
  **Design target** preserves the bounds and unit of a reachable TB annotation.
  **Simulated** shows current saved measurements for this Project and TB,
  including values outside their bounds, to three significant figures and
  never more than written; the hover gives it in full. V, A, s, Hz, F, H, Ω,
  W and S take an SI prefix from f to T (`0.0000158771 A` reads `15.9 µA`),
  and under a femto reads `0`. Other units keep whole digits (`1234.5 V/V`
  reads `1235 V/V`); the unit `1` is left out. **From description** uses
  explicit figures from the public description with their stated conditions. A
  supply, load, device size or process is never a figure, nor is a number whose
  unit its name cannot have (`Gain 1.8 V`).
- The opened card shows the tile's readings, and its Sim mark until it has read
  `GET /api/gallery/<id>?publicCard=1`. It reads with public permissions even
  for the Owner. The optional `measurement` follows the tile's readings: its
  summary names up to two readings of one analysis that the tile does not show,
  a failed one always. Prefer applicable Owner values
  (**Simulated**), a matching **Author report**, **Design target**, then
  **From description**. Only the [whole check](#simulation-checks) earns Sim.
  Expand for the named test, known conditions, methods, full values and
  original and revised Spec judgments. A failure stays visible.
  **Open this test** checks the public revision, folder ID and SHA-256 of
  public Project Code again. A change or missing identity prevents opening.
  Simulation selects the folder in an independent copy without running it.
- The card writer asks a model to select readings from the current public
  description and shared structured simulation records. It checks the cited
  evidence, numbers and units before saving. Publishing, evidence changes
  and historical backfill update the saved card. Gallery reads and search
  use the saved result. Earlier summaries stay hidden until replaced. The
  list and detail return `cardSummaryReady: true` for evaluated evidence,
  including when it yields no card. Sharing off removes the TB and saved
  measurements from the model's input and the card.
- A maintainer hides a wrong reading by its name, or every reading
  ([Administration](#administration)); text is never edited. Reads leave
  hidden readings out of the saved card, so a rewrite does not bring them
  back. A hidden reading takes its own conditions; with none left, the shared
  conditions go too and a stated feature stays.
- Up to two whole clickable tags fit on one line; a first tag wider than the
  line shows alone, cut short. Prefer the circuit family and named
  implementation. A tag naming a concept its classification holds shows
  that concept's canonical tag, once, and chooses the concept; any other
  tag shows as written and filters by that exact text.
  During a search a `matchReason` comes first in that line (`Tag · op amp`,
  `In the description`, `By the author`, `In the technical details`); the card keeps
  its size. An opened card whose function came from the platform says so
  (`Classified by the platform: DAC · Current Steering`, `…, reviewed:`).
  Search and filters use all published tags.
- A dataset tile titled `<Dataset> #<n> · <name>` shows `<name>`; its byline
  carries the number (`Image2Net #746 (redrawn) · Nov 11`). A like count of 0
  shows only the hollow ♡; a counted ♡ is pink, and a signed-in like pops
  it. A 20 px feedback bubble with a 24 px minimum target straddles the preview's bottom border,
  12 px from the right. An empty bubble has a translucent outline and no
  number. It appears on tile hover or keyboard focus, including with a mouse
  on a touchscreen. It stays visible on touch-only devices. Counts stay visible, red for open issues or grey for
  comments alone. Tapping it opens Feedback on the card or at
  `/g/<id>#feedback` on a phone. Where a pointer hovers, a tile's ⋯ (and the
  Owner's reject ×) shows while the pointer or keyboard focus is on the tile;
  a touch screen always shows it. Signed-in readers can **Copy SPICE netlist**
  there on a tile marked Netlist (the netlist alone, as
  [Entry and preview](#entry-and-preview) reads it).
- Every public tile has one **Share circuit** button, shown when its ⋯ is; the
  opened card and the phone page keep it visible. One press, without opening
  the tile, copies the public title, credit, description and the latest HTTPS
  `/g/<id>` on the current public site as text and HTML, with the preview as
  PNG; without the image if it cannot load. Confirm success briefly, or offer
  the selectable link where the browser cannot write it. Only **Cite** pins a
  revision.
- A click opens a tile into itself over the dimmed wall: the same card with
  its drawing large, its text in full, its description, every tag and
  **Open in editor** (`/g/<id>`). It fits the window: the drawing gives way,
  and a description too long for what is left scrolls in place, in no fewer
  than four lines; past that the words scroll between the name and the
  buttons. ♡ and ⋯ stay
  where the card has them; its Reference mark turns the drawing to the
  reference image and back. A new
  tab (⌘/Ctrl or middle click) still opens `/g/<id>`, and a phone's tap the
  circuit's page ([On a phone](#on-a-phone)).
- A tile opened from its bubble or with feedback shows **Feedback**
  at its right (below it at 900 px or narrower); a bubble beside ♡ shows or
  hides it. An empty thread starts as **Add feedback** in the footer on
  desktop and phone. Opening from a bubble skips this step. Feedback lists the [current version's](#reviews) open issues first,
  then by number, each with its reasons, replies and the device it points
  at (a link into Review), and links earlier versions' feedback and
  **Open in Review**. A signed-in reader comments, raises an issue (not on
  their own circuit) or replies there with Review's requests and message
  actions; Esc in written words keeps the card open. The words share
  Review's draft of the drawing, with any device or box picked there,
  which the card sends unless it was picked on an earlier version. A post
  refused for a newer version moves the list to that version and keeps the
  words to send again. A visitor gets **Sign in to comment**. Pointing at
  a part, boxing, passing and the reference stay in Review.
- The wheel over an opened tile's drawing zooms it about the pointer, from
  fit to 8×, and a drag moves it once zoomed; `+`, `-` and `0` zoom from the
  keyboard. A double-click, the Reference mark or closing returns it to fit.
- Esc, a click beside the opened tile or Back shrinks it into its place, the
  wall's scroll kept. What changes or leaves the wall (a tag, the author,
  Open in editor, a signed-out ♡) closes it first; Back then returns to the
  wall.
- Every date the site shows reads in English whatever the browser's
  language: `Nov 11` this year, `Nov 11, 2025` other years, `Nov 11, 14:32`
  with a time, `14:32` where the day goes without saying.
- Under search, one row of chips says what is chosen, in the sidebar's order,
  each removable with ×, then **Clear all**, which keeps the search; it hides
  when nothing is chosen and is the only place that says what is. Below, every
  filter is a row of uncounted chips, all above the counted **Tags** tree:
  **Source** (AI, Human, Datasets, origin marks), **Level** (Top level,
  Subcomponents), **Size** (the taxonomy's sizes), **With** (Netlist, Sim),
  **Without** (Netlist, Reference) and **You** (Liked, Needs attention, then
  its reason), each under its access rules. On narrow screens **Search &
  filters** opens the filters; the chosen row stays beside the search.
- The **Tags** tree is group → function → implementation, then **Design
  Attributes**, then **Custom & legacy**: only tags that name no concept,
  each an exact `tags` filter. A group counts its functions' circuits and
  opens by itself while one of them is chosen; its checkbox chooses or lets
  go all of them, and that of **Custom & legacy** is one choice with one chip. Choosing a function opens its implementations beneath it;
  letting it go lets go the implementations no chosen function still
  offers. Choosing a concept's tag on a card chooses the concept. Gallery
  Review's Filter shows the same tree over its queue, with the same rule.
- When `totalVerified > 0` (or a non-`auto` `tier` is selected) and no
  explicit `With`/`Without -> Netlist` filter overrides it, the wall opens on
  `tier=auto` (`Verified`) with a top 3-tier bar (**Verified**,
  **+ Netlist-ready**, **All circuits**) and a progressive footer prompt below
  exhausted pages to reveal `+N netlist-ready circuits` and `+K drafts &
diagrams`.
- A wall that cannot be read says why and offers **Retry** above the circuits
  it showed before, dimmed. A part of the page whose code cannot be fetched is
  missing alone, with a notice that offers to reload; a tile then stays closed
  while the browser is offline.
- An empty wall says one sentence: what a lone choice left nothing of
  (`You have not liked any circuits yet.`), else that nothing matches the
  search or these filters. When a narrower quality tier is empty while broader
  tiers hold matching circuits, a one-click prompt offers to expand to
  **+ Netlist-ready** or **All circuits**. Under it, a wall the filters emptied names up to
  three chosen filters whose removal brings circuits back, most first, each
  removed in one click
  (`Remove Liked for 12 circuits or the 2 tags for 4.`). Several tags or
  sizes go as one, since a circuit with any of them matches.
- Search uses the first 200 UTF-16 code units of `q`, with surrounding whitespace trimmed;
  a `q` of symbols alone asks nothing.
  Without `fields`, the [concept rule](#classification-and-attention) reads
  the longest runs of words naming a concept as that concept, so `运放`,
  `op-amp`, `OPA` and `Operational Amplifier` answer the same. Each concept
  and each leftover word must match; the row's tier is its worst term's:
  **0** the effective function or an implementation is the concept, **1**
  the name mentions it (or holds the word), **2** a tag, the description, the
  author or, for a word, any other field (the `matchReason`). A concept
  matches text as a whole word through its tag, label or aliases.
  With `fields`, or without a concept,
  every word must match across `name,author,description,tags,process,devices,analyses,measurements`.
  Restrict both list and tag searches with comma-separated `fields` (unknown or empty fields return 400).
  Human text keeps case-insensitive containment and one Latin-letter edit for
  words of at least four letters. Technical names match case-insensitively at
  identifier boundaries within one value, so `ugf` finds `measure_ac_ugf`.
  Search narrows before counts and cursor and echoes as `search`. The browser
  uses the same rule on loaded rows until the answer arrives.
- List entries carry four deduplicated arrays when indexed. `devices` follows
  the drawing's top Cell to leaf bindings. `process` combines recognized
  drawing processes and shared Profiles. `analyses` and `measurements` use
  shared test directives and visible measurement names from applicable
  checks. Ambiguous branches and hidden readings supply no names. These
  fields establish neither execution nor a passing result. Even for a
  privileged reader only public inputs enter this projection. Changes
  invalidate it atomically. Scheduled batches fill historical rows.
- `GET /api/gallery/tags`: `tags` and `groups` with counts under every filter (including `tier` / `verified`) except tags.
  Family groups are presentation only; unknown tags stay under Custom & legacy.
  `tagGroups` maps each listed tag spelled as an alias to its concept group.
  `functions`, `implementations` and `attributes` (`[{id, count}]`, most
  first) count effective classifications from each store's index under every
  filter, tags included, each leaving out its own selection; `attributed`
  counts circuits with any attribute.
  `GET /api/gallery/authors`: the unfiltered ranking.
- Filter preference (`view`, `tier`, `author`, `tags`, `functions`,
  `implementations`, `attributes`, `liked`) lives in the URL (`tier` omitted when `auto`; `?verified=1` maps to `tier=verified`) and
  `icm.gallery-filters.v1`; a link naming any narrowing replaces it. `q` and
  `netlist` live only in the URL and any reload clears them, returning to the
  stored `tier`. Returning from another page or My
  shelf restores the tab’s last matching wall and reading position after
  confirming the reader, while fresh ordinary and pinned pages load. The list
  supplies its opaque reader scope in `X-Gallery-Reader`; a response without
  it can be displayed but cannot supply a saved wall. A
  changed reader or query starts a fresh wall. Collapsed groups show their
  selection and counts; expanding a group mounts its options.

### Entry and preview

- On both public hosts the initial HTML of `/g/<id>` names the current
  public drawing, credits its authors or dataset and gives a clean same-host
  HTTPS canonical link. Open Graph and X use a 1200 x 630 PNG rendered on
  demand from the stored preview (up to 1,500,000 bytes). Missing previews
  give text only. Slow or unavailable metadata leaves the interactive shell.
- The image URL changes with the drawing, title or credit. Recheck publication
  and version before serving cached bytes. `/g/<id>/social.png` leads to the
  current one, which Share circuit copies. Neither read records a View.
  Withdrawal prevents new reads but cannot recall third-party copies.

- `GET /api/gallery/<id>` returns canonical `projectText`; `?summary=1`
  the entry alone (with `&netlist=spice`, its netlist alone). `?netlist=spice` adds
  `netlist: {format: "spice", text, instances: [{instanceId, line}], diagnostics: [{severity, code, message}]}`
  (`instances`: each top-level device's first line, from 0, as the editor's
  Project Code locates it; `diagnostics`: every finding but info notes), or `{format: "spice", blocked}` with the error messages when the
  drawing does not extract. Folders only for testbench
  readers
  ([Testbench privacy](#testbench-privacy)).
- `GET /api/gallery/<id>/preview.svg?v=<previewRevision>&render=formula-label-v5`
  is immutable when the revision matches; unversioned, stale, hidden and missing
  are `no-store`. Old formula artwork re-renders from the stored Project on read
  without rewriting data. Review adds `exact=1` to public evidence reads.
  The Canvas preview and SPICE require `v` to match the entry's
  `previewRevision`. A reference or dataset figure requires its own image
  revision. Missing or stale revisions return `404 revision-unavailable`
  with `no-store`.

### Editor routes

- `/` is the feed; `/g/<id>` opens an entry through the protocol boundary;
  `/editor?example=<id>` is loopback-only. Insert (G) reads the same list.
- `/g/<id>` for an entry the reader cannot read (withdrawn, rejected or
  never there; `?summary=1` answers 404) shows "This circuit is not in the
  Gallery." with Back to the Gallery (and, on a computer, Open the editor
  for the window's own tabs), on a computer as on a phone, and opens no
  blank editor. The pages the app serves are listed in
  `apps/editor/src/page-routes.ts`; the Worker answers any other path (not
  `/api/*`, a file or a Worker page) with 404 and a small page home.
- Hosted Production/preview always uses Gallery, never bundled examples
  (except a simulation example opened by its `/editor?example=` address);
  loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) use Examples and request no
  Gallery data; `dev:replica` uses its mirror.
- Every drawing shows Project Info floating over the canvas's bottom-right
  corner, left of the docks, from the start: its name, a Gallery entry's
  contributor, its description and its reference picture. Without a picture
  (or a review's details) it starts folded to its title bar and unfolds when
  one arrives; a fold or unfold by hand, or opening it from the status bar or
  the File menu (which unfolds it), holds from then on. A dock opening under
  it moves it aside, a maximized Simulation panel hides it, and Fit View keeps the drawing clear of it while it is
  open beside the docks. Closing it is
  remembered in this browser; Project Info in the status bar or the File menu
  opens it again. At phone widths (640 px and less) it starts closed and
  opens as a full-width sheet along the bottom, which neither moves nor
  resizes. The picture is a
  pasted screenshot (⌘V / Ctrl+V, unless a text field or a circuit takes the
  paste), a dropped image or a chosen file, kept per tab for the page's life;
  a drawing opened from the Gallery starts from its entry's figure (a
  dataset's original or the reference image). The window moves by its title
  bar, resizes from any edge or corner, folds onto its bottom edge (its title
  bar rests where the window's foot was, and it opens upward again), keeps
  its place across tabs,
  and selects nothing on the page while it moves; the image zooms with the
  wheel and pans with a drag.
- Save keeps an unpublished drawing's name and description with it (Publish
  starts from them). For a community entry its owner, an admin or a moderator
  may change, Save writes them to the entry at once, and the image as its
  reference image when its owner or the Owner saves; a dataset's entry, or
  another's, is read-only and an image there stays on the page.

## On a phone

A phone (`(max-width: 700px) and (pointer: coarse)`,
`apps/editor/src/phone-viewing.ts`) browses the Gallery and views circuits;
drawing needs a computer or a tablet. `/g/<id>` shows the circuit's preview,
Feedback with the same reading and posting rules as the opened tile,
facts, marks and readings, description, tags, its SPICE netlist on request
and the card’s sharing and download actions.
`/editor` says to draw on a computer or a tablet and links the Gallery.
Neither loads the editor or preloads it. "Open the editor anyway" opens it for that tab
(`icm.phone-editor` in sessionStorage).

## Classification and attention

- [The taxonomy](../../config/gallery-taxonomy.json) defines concepts: a
  stable `id`, a `kind` (`function`, `implementation` or `attribute`), a
  group, the canonical `tag`, a `label` and `aliases`. An implementation
  lists the functions it `appliesTo` (suggestion order and sidebar nesting
  only) and may name one of them it `implies`. Every concept change bumps the
  integer `version`. ≤12 tags per circuit; a tag naming no concept stays
  browsable under Custom & legacy.
- Every tag write (publish, update, the API, MCP, curation and dataset
  imports) stores `canonicalGalleryTags`: each tag normalized (NFKC,
  lowercase, inner whitespace collapsed; letters, marks and digits of any
  script plus space, `+`, `/` and `-`; ≤32 code points), a concept's name or
  alias as its canonical tag, other text as typed; empty ones, repeats and
  any past 12 dropped. No tag is required and none is refused. Filters match
  stored text normalized the same way. Publish and update answer
  `tagResolutions`, input by input: `{input, tag, resolution}` with
  `canonicalized` or `custom`, or `{input, resolution: "dropped", reason}`
  with `empty`, `duplicate` or `limit`. A fix of someone else's drawing keeps
  the tags and answers none.
- The publish dialog keeps its one tag field. Its suggestions come from the
  name and description, or while typing from every name and alias, the chosen
  function's implementations first. Enter, and a draft left at submit, store
  a concept name as its canonical tag and other text as typed.
- [`gallery-concepts.ts`](../../apps/editor/src/gallery-concepts.ts) is the
  only rule set: it resolves a tag by name, label or alias (ignoring case,
  spaces, `-` and `_`), classifies an entry and expands a query. The
  Gallery's first paint groups canonical tags from a view generated from the
  same file, which carries no aliases; `/tags` and rows carry `tagGroups` for
  alias spellings, and surfaces that group raw tags themselves (Review) load
  a generated alias chunk.
- An entry's effective classification holds its `group`, `function`,
  `implementations`, `attributes` and `provenance`. Precedence: a reviewed
  platform classification (`platform-reviewed`); the first function its tags
  name, else the function the first implying implementation tag implies
  (`tags`); an unreviewed platform classification (`platform`).
  Implementations the tags name are kept; attributes come only from tags.
  Statistics types are its group; boards default an item's type from it.
- The platform classification is one replicated entry field, written only at
  the owning region through curation. It records `function`,
  `implementations`, `source` (`agent` or `curator`), `reviewed`, `by`, `at`,
  `taxonomyVersion` and `receipt`. `by` is public, so it names no person:
  `agent:<model>@<prompt version>` (lowercase; the version starts with a
  digit, optionally after `v`) or the role `curator`; who curated stays in the
  private curation record. Details return it as
  `platformClassification`. Writing it never changes author tags. Senders omit
  it while unset, so a release that predates it still reads their changes.
- Each store derives effective classifications locally, and its concept
  filters and counts read them. A change to tags, the platform classification
  or status, or a new taxonomy `version`, reclassifies an entry in that store
  only: the derivation is never replicated or watched for copies, so a
  taxonomy change sends nothing to the other region.
- Attention is independent of status. Each finding has one `issueKinds` reason
  and location: netlist (global VDD, undefined component, component without
  netlist), drawing (wiring break, diagonal, overlap, clipping, unreadable label,
  incomplete), or `other`. Textbook abstractions, open ports and missing models
  are not defects; review never certifies correctness.
- `attention=1` needs a session: authors see their own pending entries,
  administrators all. Details are hidden from everyone else. Review actions
  never unpublish or change Project, name, owner, likes, preview or statistics.
- `PATCH /api/gallery/<id>/curation` (author or administrator same-origin
  session, or `Authorization: Bearer <Owner token>` without the same-origin
  check; applies to reference dataset entries too for administrators and the
  Owner token; a request at the other region is forwarded to the owning one):
  optional `tags`, optional `attention` (`null` or
  `{status: "needs-attention" | "resolved", issues: [{kind, detail}]}`),
  optional `classification` (a platform classification naming a function and
  implementations of the current taxonomy, made under it or an earlier
  version, or `null` to remove it), `expectedPreviewRevision`,
  `expectedCurationRevision`. At least one of the optional fields; an omitted
  one keeps its stored value (an attention finding keeps its
  `assessedPreviewRevision`). Empty pending findings are invalid; stale
  revisions answer 409. Curation saves no
  [version](#version-history); backups and receipts reverse it.
- [`curate-gallery.mjs`](../../scripts/curate-gallery.mjs) validates bulk audits
  without writing; applying needs an origin, a before/after receipt, and either
  a session cookie file or an Owner API token (`--token` / `--token-file` /
  `ANALOG_CANVAS_TOKEN`), and skips changed entries. Entries may supply
  either replacement `tags` or additive `addTags` (with `preserveAttention: true`
  for tag-only updates that preserve existing tag order and server-side
  attention). A classification-only entry supplies `classification` and the
  `curationRevision` it was proposed at, and writes nothing else.
  `--revert <receipt.jsonl>` in place of `--report` restores each applied
  classification's before state, skipping entries changed since.

## Publishing

- `POST /api/gallery/submissions` (same-origin session, or the Owner's
  `Authorization: Bearer <Owner token>` without the same-origin check; 403
  `owner-only` for non-Owner tokens) publishes immediately as
  `public`: `name` (trimmed, ≤120), `description` (≤1000), `tags`
  ([canonicalized](#classification-and-attention)), `projectText` (≤2 MiB), optional boolean `aiGenerated` (else
  `invalid-fields`), optional community `parentEntryId` (public, top-level
  community parent; requires owning the parent or curator/Owner privileges,
  else 403 `forbidden`, and inherits the parent's `author`, `owner_user_id`
  and default `aiGenerated`; unknown, non-community or nested parent answers
  400 `invalid-parent`). Answers 201 with `id`, `status`, `previewRevision`
  and `tagResolutions`.
- A session is the whole gate; quality advice never vetoes. `author` is the
  session display name; updates never re-attribute except AI take-over.
- One veto: drafting in the white sheet's own color (stroke or fill, every
  channel ≥ 0xF8; a pale tint shows and is allowed) only covers the drawing, as hand-made wire hops masked the
  wires they crossed. A submission or update holding one answers 400
  `drafting-cover` with a `message`; the edit engine refuses creating one or
  turning an object that color (an older one keeps its color and still moves).
- AI mark: the dialog pre-ticks it only for a Project from a marked entry and
  notes Agent work in that tab (remembered per tab, not in the Project); the
  publisher decides. Agent API `publish-gallery-entry`/`update-gallery-entry`
  (MCP `gallery_circuits`, scope `gallery.publish`) always sets it.
- Quota: 100 per UTC day (500 for AI seats), counting the day's entries outside
  the bin (withdraw/delete frees, restore spends, rejected keeps). Admins and
  moderators are exempt. `GET /api/gallery/quota` → `{limit, used, remaining,
resetsAt, exempt}`. Updates spend nothing.
- Entries record `owner_user_id`, `submitter_email`, `submitter_provider`; email
  and provider go only to moderators and admins.

### Publication binding

- After first publication Publish defaults to `PUT /api/gallery/<id>`. Shelf
  drafts persist the link as private metadata `gallery_entry_id` (never replacing
  private content); a lookup failure blocks with Retry instead of creating a new
  entry.
- Bound requests send `cloudProjectId` and `expectedGalleryEntryId`; the Durable
  Object scopes the draft to the account, answers 409 on a changed link, and
  commits publication and link atomically without saving the draft.
- **Use an existing Gallery publication…** retargets an unlinked saved draft,
  keeping id, byline, likes and history and retiring the old link; nothing
  matches automatically. **Publish as a new entry** leaves the old entry.

## Submission quality advice

`evaluateSubmissionGates` (`@icm/derived`) is informational only; the Worker
enforces no ERC veto. Failures carry `message`, `count` and ≤5 example labels;
`erc-warnings` and `label-clearance` also carry ≤50 `findings`
`{code, message, documentId, objectIds, subject?}`. The Editor evaluates it on
the open Project when Publish opens; the Worker does not.

- `erc-errors`: any ERC error.
- `erc-warnings`: any ERC warning outside `floating-endpoints`
  ([ERC table](connectivity-and-routing.md#shared-read-and-diagnostic-boundary)).
- `floating-endpoints`: `ERC_UNCONNECTED_PIN`, `ERC_BULK_UNRESOLVED`,
  `ERC_FLOATING_GATE`.
- `empty-project`: fewer than 2 instances and fewer than 3 drafting objects
  including a text.
- `label-clearance`: every `VISUAL_LABEL_*` visual finding above `info`
  (`isLabelClearanceAdvice`: today `VISUAL_LABEL_CLEARANCE`,
  `VISUAL_LABEL_CROWDED`, `VISUAL_LABEL_OVERLAP`; a new label code joins by
  severity) in any Cell;
  `subject` is the part the label names.
- The Publish dialog lists each failure with its count and up to 8 findings
  ("… and N more"). **Arrange labels** runs `arrange-labels` with
  `includeManual` on the parts whose labels `label-clearance` names (free text
  and Net labels stay; only reported parts move, by the repair rules of
  names-and-labels.md), as one undoable transaction, then evaluates the
  advice again and says what is left. Publish stays enabled throughout.
- An Agent's `publish-gallery-entry`/`update-gallery-entry` answers the same
  failures as `advice`, only to an adapter that reads it (MCP 0.17.128 and
  later); it never refuses.

## Moderation

- Statuses `public | rejected | recycled`; curation is post-publication. Hidden
  entries answer only moderators, the owner and, for seat entries, every AI seat.
  Leftover `pending` rows become `public`. `rejected` is the Owner's decision
  with a reason shown to the submitter.
- `GET /api/gallery/mine`: own entries with `status`, `rejectReason`,
  `recycledAt`, `likes`, `withdrawnByCurator`; `scope=ai-seats` for AI seats
  (others 403 `ai-accounts-only`; unknown 400 `invalid-scope`). With `limit` (1–60), the AI list returns `entries`, `total` and an opaque `nextCursor` scoped to its optional `status`. Continue newest first after the last creation time and ID. The unpaged request retains its original response.
- The account page's Statistics tab shows the Gallery's (`source=community|datasets`
  picks its stores, all by default); an account's own are in its
  [Profile Insights](#directory-and-insights). Both read:
  - `GET /api/gallery/stats?source=all|community|datasets` (anyone):
    the chosen stores' merged `summary`, their 10 `topAuthors` and `sources`
    (`{key, name, circuits}` per store; a dataset that fails adds nothing).
    A dataset's circuits count in `datasets` and its weeks as `dataset`,
    neither people's nor AI's. A read never counts: each store answers the
    figures it keeps (`computedAt`, the oldest store's), which the scheduled
    pass counts again when an hour old or once a new or edited circuit is
    counted, and a store's Recount when it ends.
  - `GET /api/gallery/mine/stats` (401 signed out): the account's public
    circuits, newest first (`{id,name,createdAt,components,transistors,
aiGenerated,netlistable,simulatable}`; `simulatable`: it carries a
    testbench, the Sim badge after Netlist), its `summary`, and `rank`
    `{position, authors}` by public circuits (null with none); the account's
    view compares it with the community's.
  - `summary` counts public circuits: totals, `counted`, `ai`, `netlist`,
    likes received; `types` (each circuit's first tag of a circuit-function
    group, the boards' rule; null untagged), the 12 most used `tags`,
    `devices` by kind, `sizes` (the component ranges), `transistorBins`
    (0, 1–5, 6–10, 11–20, 21–50, 51+) and `weeks` (the last 16, Monday UTC,
    people and AI).
  - Devices are the drawn parts of the top Cell and of each called Cell, once
    per call: NMOS, PMOS, BJT, JFET, resistor, capacitor, inductor, diode, source,
    switch, block (a behavioral body), other; Ports, markers and undrawn parts
    are not counted. Transistors are its MOS, BJT and JFET parts. Kept beside their
    rule version, not backed up, counted by the scheduled pass (100 per
    store a tick), again after an edit, and on an account's own read of its
    still uncounted circuits; null while unreadable.
- Moderators: `users.role` (`user`/`moderator`), listed by the super-admin via
  `GET /api/auth/users/moderators` and appointed or revoked via
  `POST /api/auth/users/role` `{email, role}` (exposed in the super-admin's
  Moderation panel) for every account with that verified email. Bin and
  maintenance stay admin-only. No bulk model fill.
- `POST /api/gallery/<id>/like` (same-origin) toggles one like per account.
  The Owner's accounts instead add a heart each press and take one back with
  `?take=1` (⌥-click), the last taking the like away; `likes` counts hearts.
  A signed-out like or Publish opens the header's sign-in choices (every
  method the site offers, regional login included), never one provider.
  When a like or unlike fails, the Gallery shows the failure and keeps its
  displayed count until a confirmed result or a refreshed entry arrives.
- Withdraw is immediate and restorable; Reject takes preset reasons plus a note
  and, ticked by default, emails the author that reason (the account's address,
  else the one it published with; replies to the Owner; never an AI account);
  a failed email leaves the rejection standing and says so. Delete is one click (rejected entries are recycled first, since the server
  deletes only from the bin).

## Owner editing

- Agents call these routes with the Owner's token; on a machine the Owner's
  account remembers, the MCP launcher's `--run` supplies one
  ([device tokens](web-agent-session.md#device-tokens)).
- `PUT /api/gallery/<id>` (same-origin, or an Owner token with no origin
  check; another account's token is 403 `owner-only`) updates content and
  metadata under submission rules: the Owner, admins and moderators any entry,
  others their own; the Owner's update carries the testbench. Anyone
  else fixes a public entry's drawing in place (404 for a withdrawn or
  rejected one) under the dataset rule (403 `fix-locked`
  `{contributions, needed}` below 10 public circuits): only the drawing
  changes, the fixer's Shelf draft stays unlinked, and anyone but the owner
  changing the drawing is an `edit` fix shown as "fixed by" ([Fixes](#fixes)).
  Byline and status are kept; the preview and marks are recomputed; 200
  `{id, status, previewRevision}`, with `tagResolutions` unless it was a
  fix. `aiGenerated` sets the mark, omission keeps it (seat entries always keep it); the mark belongs to the entry, not a
  version. Optional `parentEntryId` (`null` to detach, or a public top-level
  community parent id) is accepted from the entry's owner (who must also own
  the target parent) or a curator/Owner, preserving the stored parent when
  omitted and answering 403 `forbidden` or 400 `invalid-parent` (including
  self-parenting, nested parents, or parenting an entry that already has
  subcomponents). `ownerUserId` in the detail tells the editor who may update.
- `PATCH /api/gallery/<id>` (same-origin) `{name, description}` changes them
  alone under the same rules for its owner, admins and moderators (others 403,
  a dataset's entry 403 `dataset-read-only`): the drawing, preview and marks
  stay and the version before is kept. 200 `{id, name, description}`.
- Take-over: an AI seat updating another seat's entry with `takeOver: true` moves
  owner and byline (200 adds `{ownerUserId, author}`), keeping id, likes, tags,
  mark and status; earlier versions keep their account. Involving a person is
  403 `take-over-forbidden`.
- AI seats read each other's hidden entries like owners, but recycle, restore,
  delete, version restore and review keep owner/admin rules. Seat identity is the
  server's answer (provider `ai` and a listed seat).
- Owners may recycle and restore voluntary withdrawals, but not Owner-rejected
  entries or ones the Owner withdrew (`withdrawnByCurator`, 409
  `invalid-status`). Owners may `DELETE` directly (entry, versions, likes,
  reference image).
- The bin keeps each account's 25 newest recycled entries (older ones go when the
  account next publishes or recycles); ownerless legacy entries and Owner
  rejections or withdrawals are exempt.
- An Owner token pins, highlights and verifies cards and hides their readings through
  `PATCH /api/gallery/<id>/presentation` ([Administration](#administration));
  content updates, version restores, dataset re-imports, metadata edits and
  maintenance passes preserve `verified` until presentation clears it.

## Version history

- Every content-replacing update (`PUT`, restore) snapshots name, author,
  description, tags, Project text, testbench and preview into
  `gallery_entry_versions`, keeping only the newest one beside the live state;
  curation (tags, attention, platform classification) and maintenance
  re-serialization do not. Reading a public entry's history is
  open to anyone; a private one's, and restoring, to moderators and the
  owner.
- `GET …/versions` (newest first), `…/versions/<versionId>/preview.svg`,
  `…/versions/<versionId>/project` (`no-store`, folders only for testbench
  readers), `POST …/versions/<versionId>/restore` (snapshots first; keeps status
  and byline).
- Compare matches by stable Cell and Instance ids (delete/recreate is
  add/remove), comparing parameters, placement, labels, definitions and
  membership but not generated Net ids or provenance. Branch opens an
  independent Project with no binding. Private history:
  [save history](persistence-and-recovery.md#private-save-history).

### Cite

- **Cite** on a Gallery card uses its confirmed public entry and full
  [drawing revision](#direct-sources). Copy plain text, BibTeX or the link
  `/g/<entryId>/r/<revisionId>`. Credit the drawing contributors separately
  from the paper linked by Reference. A citation identifies the drawing.
  It certifies no run and changes no rights. Save a package separately for
  long-term access. The ordinary `/g/<entryId>` link follows the latest version.
- `GET /api/gallery/<entryId>/revisions/<revisionId>` rechecks public access
  on every read (`no-store`). It returns both IDs and a status. Only
  `current` and `previous` include `citation` (text, bibtex, url), rights and
  exact Project text. Only the current revision can include shared Testbenches.
  There is no fallback to another revision.
- `pruned` confirms identity from the grant history without retaining files.
  A details or correction grant can record that it covered an entry with a
  confirmed drawing. Missing proof gives `unconfirmed`. Hidden, withdrawn
  and missing entries all give `restricted` without confirming a revision.

## Public downloads

- On the expanded card choose Download → Project (.json) or Reproduction package (.zip).
  Files are named by the circuit's title and id.
  Agents use the same anonymous GET at `/api/gallery/<entryId>?artifact=project&revisionId=<revisionId>`
  or `artifact=zip`. Use the complete identifiers from a Gallery read.
  MCP gallery_circuits read exposes relative downloads paths for confirmed revisions.
  Clients without those paths can construct them from the same read.
- Only current public inputs qualify, even for owners. Hidden or changed revisions fail.
  When MCP omits paths, anonymously read `GET /api/gallery/<entryId>?summary=1`.
  Check public status and the requested ID. For an unconfirmed revision only, use
  `revisionId=unknown&publication=<entry.publicationRevision>` on the same origin.
  Reject a mismatch or missing sequence. The sequence confers no credit.
- Keep the ZIP for offline use. Verify SHA-256 for each file listed in manifest.json.
  It separates revision rights, saved Testbench sources and Specs, applicable public
  evidence and exported bytes, and carries the effective `classification`. Review untrusted inputs before running them.
  README.md documents the SKY130 OTA TT AC experiment. Other tests may have
  source only. Supply ngspice and licensed models locally. No archive is retained.

## Direct sources

- On an expanded Gallery card, **Branch a copy** or **Branch with Testbenches**
  opens an independent Project with the available shared folders. Sign in
  before copying for confirmed source credit. File → Project Info → Branch
  opens a public Open Circuit revision. Project Info and Agent Gallery reads show direct
  sources and public derivatives. Links open current entries. A revision
  identifies the copy even after version pruning. It promises no download.
- `GET /api/gallery/<id>` returns `entry.revisionId` (the active grant UUID for a dedicated drawing,
  independent of regional change sequences), `sources` and `derivatives`.
  Each edge names its kind, linked entry and source revision. Source credit
  uses the recorded contributor. A hidden or deleted source returns only
  kind and `unavailable: true`. Hidden derivatives are omitted.
- Signed-in `POST /api/gallery/<id>/copy` takes `kind` (`branch` or `cell`),
  `revisionId` and optional retained `versionId`. It returns public
  `projectText`, public `entry` metadata for shared test credit, and a private account-bound receipt valid for 30 days in
  the issuing region. Saving a Cloud Project also caches its receipts in
  this browser for the matching Cloud save. Reopening that save can restore
  credit within the original lifetime. Clearing site data, changing browsers
  or importing Project Code cannot restore receipts. The server rechecks
  each receipt at publication. A successful placement attaches Cell credit. Retained
  version copies exclude Testbench folders. Publish shows when confirmation
  is absent and lets the publisher omit new links.
- Submit up to 64 `sourceReceipts` with a new publication or add Cell
  receipts on update. Invalid receipts return 403. Copying records no public
  relationship until publication. A link confirms a copy operation only.
  Missing links establish no originality. Imported claims, legacy content
  and dataset terms confer no confirmed source. CC0 citation stays voluntary.

### Circuit tree

- The wall shows a branch button for nonzero `reuseCount`. An opened card
  and the phone detail fetch `GET /api/gallery/<id>/tree` for one hop.
  Only confirmed sources in the destination's active ledger count. Group
  each public source and public destination in one row inside the expanded
  card. Label each cited revision with its kinds (Branch, Used as a Cell). A hidden source
  contributes only the unavailable indication. Omit hidden destinations.
  Same-author links stay visible. Missing links establish no originality.
- `GET /api/gallery/bylines?ids=<comma-separated ids>` resolves the authors
  and edit fixers of up to 60 public cards. Keep the separate author filter
  and count-based contributor list. Resolve separate Profile links with
  `GET /api/gallery/contributor-profiles?ids=<up to 60 owner ids>` for
  owners with attributable public works. Desktop author and fixer links
  preview on delayed hover or focus. Touch opens the profile directly.
  Dataset bylines retain their registry
  identity. AI seats are separate contributors. AI assistance leaves the
  publishing account and disclosure intact.

### Contributor portfolios

- `/@username` and `GET /api/gallery/portfolio/<username>` resolve current
  and former names to one account. Use lowercase canonical URLs and 3–30
  ASCII letters, digits, hyphens or underscores. Reserve service, official
  and AI seat names. AuthDO serializes case-insensitive claims from both
  regions, retains aliases permanently and removes the profile on account
  deletion. Allocate names on demand from a safe public GitHub display name
  or a random suffix, independently of email.
- The account's `GET` and same-origin `POST /api/auth/portfolio` read and
  replace its public username, bio (240 characters), affiliation (80),
  HTTPS website (250) and GitHub profile URL (100). Reject control characters,
  bidi controls, angle brackets and URLs with credentials. Return 409 on a
  conflicting handle. The display name follows account settings.
- **Show my public profile** defaults on for existing and new human accounts.
  Settings sends the originating `account` and current `version` on every
  save. Reject account mismatches with 403 and stale writes with 409. Offer the stored setting on the first Web Share. Cancel makes
  no change. On explicit Publish, save an edited preference before uploading
  (`share: "prepare"`, account ID, version and visible). It survives upload
  failure. Mark `firstShare` complete after success (`share: "complete"`
  and account ID). Subsequent publications and Agent calls preserve it.
- Hidden profiles and aliases return the same 404 as unknown names except
  to their owner. Apply this to the page, API and `?preview=1` summary.
  Do not cache these responses. Omit hidden handles and profile links from
  all public projections. Keep public works, credit, owner filters, circuit
  totals and relationships. Restoring visibility restores former links.
- Posting `{id, pinned}` to the same endpoint pins or unpins a public circuit
  the contributor authored and still owns. Up to six visible pins precede
  the other works, newest works first. Check eligibility on every read and
  write. Personal pins never change Gallery presentation.
- A public profile has one row of sections: **Overview**, **Circuits**,
  **Contributions**, **Insights** and, to its owner, **Manage** (every
  submission with its History, Withdraw, Restore and Delete). Overview is the
  default and presents pinned circuits, recent circuits and a compact profile
  snapshot. Circuits offers search, group filtering, sort order, pinned-only
  filtering and grid/list layout for the loaded page. Contributions has one
  visible type, **Circuit**, and lists published circuits without exposing
  Fixes, Reviews or Reuses as separate profile categories. The historical
  `#fixes`, `#reviews` and `#reuses` hashes remain accepted and resolve to the
  single Contributions view. The account page opens on **Profile**, the
  signed-in account's own profile in place, with its compact embedded profile
  view starting on Circuits. An owner whose handle the site allocated
  (`maker-` and 8 hex digits) is asked there to choose one.
- Account Settings groups profile/public-page controls, security/access
  controls and session/account-lifecycle actions. Public portfolio fields stay
  on the same versioned save endpoint and are grouped into identity, links and
  visibility sections.
- **Circuits** includes derivatives and keeps
  the inherited author for delegated subcomponents. Record the original
  author account privately at creation, independently of the signer. Before
  the first update of an older creation grant, retain its original owner.
  On AI transfers use this account or an unambiguous original seat grant.
  For older human and seat submissions, preserve the origin's evidenced
  account in private `legacyCredit` on the publication ledger. Until reviewed,
  only the region with the recorded human provider and owner can resolve human
  works, and no region resolves seat works. A recorded credit lapses when
  ownership moves.
  Leave unresolved bylines as text. Never join by name. **Reuses** counts public direct pairs
  from these works to works attributed to other contributors. Exclude private
  copies, imports without confirmation, views, downloads, indirect descendants
  and standalone Testbench use.
- Across the community and reference stores, **Fixes** counts distinct public
  works of someone else the contributor corrected (recorded `edit` fixes).
  **Reviews** counts distinct public targets of active public technical passes
  or issues, including earlier revisions and resolved reports. Show the latest
  qualifying record per target.
  Exclude self-review, withdrawals, blind reviews, comments and replies. Use
  recorded editor and reviewer IDs even when the account has no circuits.

### Historical creator credit

- Owner session or Owner token `GET /api/gallery/maintenance/creator-credit`
  pages this origin's public Community entries by ID (30 per page, pass
  `next` as `after`). Review IDs, evidence and local revisions privately.
  Qualify a human provider with a non-seat owner (`human`), or a seat owner
  whose AI-marked work, byline and kept versions all carry that seat's current
  or former name, with no other seat's fix or grant (`seat`). Anything else,
  or conflicting evidence, is `unresolved`. For an inherited work also require
  the same public parent owner.
  Creation grants and recorded credits are excluded.
- After both readers deploy, verified backups and coordinator review, an Owner
  session may POST same-origin `{id,revision,action:"apply"|"rollback"}` to
  that origin. Retain each returned revision for rollback. Reject changed
  targets with 409 and review again. Replaying an applied proposal writes
  nothing. Rollback requires the unchanged ledger. Replicate the private
  receipt with the publication. Preserve grants, permissions and verification.
  Deployment and scheduled maintenance never apply repairs.
- Older readers accept the existing ledger format but ignore the receipt.
  Keep repairs paused during a mixed rollout. If reverting to an older
  reader, reverse repairs first or retain the compatible reader. A later
  edit invalidates both retry and rollback of that receipt.

### Directory and Insights

- **View all contributors** in the count menu (whose own list, **In this
  view**, follows the wall) opens **All contributors**, an all-time directory
  independent of wall filters. `GET /api/gallery/contributors` accepts
  `group=people|ai|datasets` (default People), `q` (up to 80 characters),
  `sort=circuits|reuses|fixes|reviews` (default Circuits),
  `direction=desc|asc` (default descending), `offset` and `limit` (up to 25).
  Without `q`, people lacking the sorted credit are left out; a search
  lists every match. Return `total`, `rows`, `metrics` (the credits anyone
  in the group has, Circuits always) and, outside Datasets, `groups` (those
  with anyone). The dialog ranks by those credits and offers those groups,
  10 rows a page: a row's number is its sorted credit, with its other nonzero
  credits beneath the name; allocated `maker-` handles are not shown. Only a
  new group changes its height; a sort, search or page never empties or
  resizes it. Counts may lag
  a new fix or review by up to ten minutes. Match current display names and
  handles ignoring
  case. Rank visible, credited accounts across the whole match before paging,
  breaking ties by canonical handle. Use the [portfolio rules](#contributor-portfolios).
  AI seats rank separately. Datasets retain registry terms and link to their
  actual public circuits, with only that count and the registry key for ties.
- `/contributors` opens that directory at `/?contributors=people`.
  `/contributors.svg` shows up to 24 public display credits. Each Monday
  at 00:00 UTC, advance 24 places in stable identity order among contributors
  with public circuits, fixes or reviews. Recheck one directory batch per
  request. Exclude hidden, deleted and AI accounts before rotation when the
  pool fits one batch. Otherwise rotate over credited actors and fill gaps
  from reserves spread across the remaining actors. Dataset works alone confer no
  personal credit. Serve uncached, with a neutral fallback for
  empty or unavailable results. GitHub's image proxy may retain older
  credits or failures. The README always links directly to the directory.
- Every human profile its reader can see includes `insights: true`; views
  are public. `/api/auth/portfolio` ignores the retired `traffic` field.
  Never cache identity responses.
- `GET /api/gallery/portfolio/<username>?insights=30` returns `since` (the
  first counted day), `start` (never before it), `end`, daily and total views
  of currently public works, and 30 circuits with period views from `offset`
  by period views, with cumulative likes and direct public reuses as on the
  wall; `quiet` counts the public works without period views and `reused`
  says whether any public work was reused. Allow 7, 30
  or 90 UTC days including today. Return 404 when unavailable. A missing day
  has no views. Profile, directory and Insights reads add none. Views never
  contribute to credit. The owner's Insights add their circuits' statistics
  (`mine/stats`).
- `?overview=1` on a portfolio returns counts and the card page without
  records. `?records=1` remains a compatibility API that returns only
  `reuses`, `fixes` and `reviews`: the latest 100 of each across stores
  (`profileRecordsShown`), newest first, by destination publication, edit and
  latest qualifying review time. The public profile UI does not request this
  legacy records projection. A returned row names the action, the work, its
  author unless that is the profile's own name, and the date, and links the
  public source revision, work and review record.

## Testbench privacy

- `publicSimulation` on a public Gallery entry shares its current TB, Specs
  and saved simulation check with all readers. New Web publications default to sharing all saved Testbenches. Updates default to the stored choice. Dataset terms and imports stay separate.
  Existing author-private folders and checks require a publisher's choice.
  The publishing region shares a platform-authored first TB when the entry's
  current save matches its batch receipt. The receipt binds either an empty
  predecessor or the recorded TB digest with a current passing check.
  The replica receives the same choice. Explicit opt-outs survive retries.
- With sharing off, the entry's owner, Owner accounts and AI seats reading
  seat entries retain their TB access. Other readers receive empty folders.
  Private Cloud Projects, hidden entries and version history retain their
  existing access rules. Restoring a different withheld TB keeps it private.
- Every write (publish, update, take-over, version restore, dataset import)
  stores `project_text` with folders emptied and the folders in the row's
  `testbench_text`, so the testbench follows the row through history, retention,
  deletion and backups; recombining is byte-identical.
- Only existing TB maintainers can replace its content or change its public
  choice. Other drawing updates preserve the stored TB.
- `POST /api/gallery/maintenance/testbench-privacy` (administrator, same-origin)
  migrates legacy in-text folders, but only after a backup Release
  (`{"backup": "store-<time>Z-<run>-<attempt>"}` from
  `node scripts/gallery-private-snapshot.mjs --store`; >24 h old is 400
  `invalid-backup`; earlier `apply` is 409 `backup-required`). Answers `{backup,
applied, moved, remaining, legacy, failures}`; the scheduled pass moves 25 rows
  a tick and `{"apply": true, "limit": n}` (n ≤ 200) a batch. Rows must
  round-trip byte-identically with only the testbench changed, else stay in
  `failures`; pre-schema-42 `legacy` rows move after `schema-current`.

## Simulation checks

Publication may include one compact `authorReport` for a shared saved
Testbench. **Publish → Share** includes every saved Testbench and the latest
matching author report together. Uncheck to keep both private. Agents request
the same scope with `publicSimulation: true` and confirm in the Editor.
Exit Simulation keeps the latest matching human report available for this
Project session. Raw waveforms stay local. The writer matches the folder and compiled input revision and stores its
measurements under rule zero (`origin: "author"`). A report cannot replace
a current Owner check. Neither kind of evidence transfers on Branch or
confers human Verified or independent reproduction. Raw results stay local.

New records include the stored Project and Testbench SHA-256 digests.
Folder execution evidence includes the prepared input, environment,
simulator binary, process package, models and startup digests where known.
Missing fields mean unknown. Read these through simulation-check or Agent
Gallery reads with simulation included. Older Owner submissions for the
same inputs return 409 `stale-check`.

The Sim mark says the testbench ran again on the Owner's machine, completed,
and every stated Spec passed.

- Every folder must complete and leave no node open at DC (ngspice's
  `singular matrix`, even where it then recovers and the run itself completes
  with a warning), at least one Spec must be stated, and every stated
  Spec (including malformed ones) must pass. Statuses: `error` (unpreparable,
  incomplete or an open node), `fail` (missed or unjudgeable Spec, `no-specs`), `no-testbench`,
  `pass`. Only `pass` under the current rule version earns the mark. Checks
  judge a folder's run and make the verdict with the simulation service's
  `judgeSimulationCheckFolder` and `simulationCheckVerdict`; an erring or failing
  folder ends the check.
- Local check, the Owner's (an Owner token, or the Owner's session, same-origin
  for `POST`; else 401/403 `owner-only`), on entries this region writes (else
  409 `wrong-writer`):
  - `GET /api/gallery/simulation-checks/inputs` → `{entries: [{id, name}]}`,
    every public entry with a testbench;
  - `GET /api/gallery/<id>/simulation-check/input` → `{id, name, projectText,
projectDigest, testbenchDigest}`: the Project Code with its testbench and the
    SHA-256 of the stored Project Code and testbench (null: none);
  - `POST /api/gallery/<id>/simulation-check {projectDigest, testbenchDigest,
status, checkedAt, folders}` → `{recorded: true, check}`. The server makes the
    verdict again from `folders`: they must be the testbench's own, in order,
    passing up to the last (400 `folders-mismatch`), the verdict's status must be
    `status` (400 `inconsistent-verdict`), and `checkedAt` not ahead of the
    server by over 10 minutes (400 `invalid-fields`). Digests not of what is
    stored now are 409 `stale-content`, checked again as the verdict is written;
    an entry without a testbench is 409 `no-testbench`. The verdict replaces the
    entry's, with `origin: "local"`.
- `node scripts/gallery-sim-verify.mjs ID…|--all [--apply]` is that check: the
  headless engine (output/headless) prepares each folder under the Profile its
  experiment names, runs it through `routeNgspiceSimulationRequest` with the
  local ngspice and local model files, and judges it. Dry run without `--apply`.
  `--ngspice` accepts a native executable path or a name on `PATH` (default
  `ngspice`, resolved as `ngspice.exe` on Windows). An unsupported Profile,
  unavailable engine or missing library produces "cannot run" and no verdict.
  Windows qualification exercises path handling and synthetic processes.
  For electrical evidence run the native engine and report its version, Profile,
  model inputs, analysis, expected result and observed verdict. Supported inputs
  depend on the Profile.
  - SKY130: `--models`, default the continuous library unpacked at
    `~/.volare/circuit-bench-2.0.8`; standard cells from
    `containers/ngspice/cells`;
  - SG13G2: `--sg13g2 DIR` (default `$ANALOG_CANVAS_SG13G2`, else
    `~/opt/sg13g2`): `sg13g2.lib.spice`, the IHP `models/` and the OSDI modules
    in `osdi/`; standard cells at `sg13g2-cells/sg13g2_stdcell.spice` beside
    it, using an OSDI-enabled local ngspice;
  - either: `--library ID=FILE` names a Profile library.
- Hosted server-side Gallery checks are retired: `POST /api/gallery/simulation-checks`
  answers `410 hosted-simulation-retired`; `GET /api/gallery/simulation-checks`
  still reports stored `{waiting, current, counts, results}` for the Owner.
- `simulation_check_json` on the entry holds `{status, checkedAt, rule,
simulator, reason?, origin?, folders}` with per-Spec condition, value, unit and
  judgment. Changes clear it unless the same publisher keeps the public
  Testbench bytes and every folder recompiles to its previous input
  revision. Publication digests identify the files initially linked to the report.
  A limit-only
  edit keeps the captured values with their original judgments and adds
  revised judgments under rule zero. For a first report with changed limits,
  the writer checks the original Spec lines against the captured revision.
  A fresh Owner check is required for Sim.
- `GET /api/gallery/<id>/simulation-check` answers `{check, waiting}` to
  authorized readers. A full entry read and bulk download include
  `simulationCheck` for the same readers. The Sim mark, filter and counts
  follow the same access rule. Each judgment applies to its own run and Spec.

## Reference datasets

`config/gallery-sources.json` lists each dataset: `key`, id `prefix`, `name`,
`byline`, `license`, `homepage`, `paper`.

- Each dataset has its own Durable Object `source:<key>` (community: `gallery`).
  Ids are `<prefix>-<id>` (`ag-308`); community ids never contain a hyphen;
  routes dispatch by id; feed and tags take `source=<key>` for one dataset's
  wall. A key the Gallery does not have answers
  `400 {"error":"unknown-source","sources":[…]}`, never the whole wall.
- Without `source`, the feed and tags answer the community wall with every
  dataset in it (#1697): one order across the stores (each row's cursor resumes
  them all), totals, `filterCounts` and tag counts summed, `sources` each
  dataset's share of `total`, `authors` the community's. `source=community`
  answers the community store alone: the duplicate and topology scans, and
  the wall while the reader leaves the datasets out (the contributor list's
  Datasets box unticked; kept with the other filters, in the link as
  `source=community`).
- List entries are requested only from stores included by the AI/human/dataset
  selection. The first page can read other stores' statistics for facets that
  ignore their own selection. Dataset statistics are cached by normalized
  filters, access scope and data revision; imports and netlist-mark
  recomputation invalidate them.
- Every write answers 403 `dataset-read-only` except a like, a review,
  curation, card presentation, a fix of its drawing and the Owner's imports;
  entries have no owner or AI mark (they count under `datasets`, not `human`);
  an opened copy publishes as a new community entry, or saves as a fix.
- Fixing a dataset's drawing: the Owner, admins, moderators and any account
  with at least 10 public circuits of its own may, from the editor's Save fix
  (`PUT /api/gallery/<id>` `{projectText}`, same-origin; 401; 403
  `fix-locked` `{contributions, needed}`). Only the drawing changes:
  name, description, tags and byline stay, a testbench the fixer did not send
  too. The fix is recorded as an `edit` fix ([Fixes](#fixes)); entries name
  their `edit` fixers, first first, as `fixedBy`, shown as "fixed by" beside
  the byline on tiles, the phone page and Review. `GET /api/gallery/quota`
  adds `fixes: {allowed, contributions, needed}`, the right to fix drawings not
  one's own (a dataset's or another account's).
- `GET /api/gallery/sources` → `{sources: [... , count]}`; readers see non-empty
  datasets, Owner accounts all.
- `POST /api/gallery/sources/<key>/entries` (the Owner's same-origin session,
  or `Authorization: Bearer <Owner token>` without the same-origin check; 401
  without either, 403 `owner-only` once the account is no longer an Owner
  account): `{entries: [{id, name, description?, tags?, projectText,
createdAt?, parentEntryId?}]}` (≤10), validated like submissions with the prefix
  (`invalid-id`; optional `parentEntryId` names a public top-level parent in
  the same dataset store and refuses nesting an existing parent, else
  `invalid-parent`; `null` clears an existing link and omitting it preserves
  it on update); existing ids are replaced in place (version kept); per-entry
  `{id, ok, created, previewRevision}` or `{id, ok: false, error}`. Imports
  post from the CLI with `pnpm gallery:import-batches … --post`
  ([Batch drawing](../agent/batch-drawing.md)).
- API tokens (#1769, "Owner tokens" when the Owner's): one labelled token per
  machine or CI. The Owner's opens community submissions/updates, dataset entry
  and comparison imports, gallery curation and the
  [local simulation check](#simulation-checks); any account's edits the
  [selection board](selection-boards.md) as that account; no other route
  accepts one. Scripts read it from `ANALOG_CANVAS_TOKEN`, which the MCP
  launcher's `--run` sets for one command on a machine the account remembers
  ([device tokens](web-agent-session.md#device-tokens)).
  A person's own same-origin session (else 401; 403 for an AI account) mints
  one with `POST /api/auth/owner-tokens {label, term?}` → `{id, label, token,
createdAt, expiresAt}` (`acot_…`, shown once; AuthDO keeps its SHA-256),
  lists that account's with `GET /api/auth/owner-tokens` → `{tokens: [{id,
label, createdAt, lastUsedAt, expiresAt}]}`, and revokes one of them with
  `DELETE /api/auth/owner-tokens/<id>`.
- A token's `term` is `30d`, `90d` (the default), `1y` or `never`; any
  other value answers 400. `expiresAt` is null for `never` and for tokens
  minted before terms, which never expire. Every route that accepts a token
  answers an expired one 401 `token-expired`. `lastUsedAt` is written at most
  once an hour.
- `GET /api/auth/whoami` (a bearer, else a same-origin session; 401
  `bad-token`, `token-expired` or `unauthorized`) →
  `{account: {id, displayName, isOwner}, origin, kind: "api" | "device" |
"session", label, expiresAt}`, never the credential.
- Account → Settings → **Agent access** lists the account's trusted Canvas
  devices and API tokens as it opens, each with its kind, its trust or
  creation day, its last use, a token's expiry (marked within a week) and
  Revoke. When either cannot be read (an
  [unavailable directory](web-agent-session.md#regional-ownership) included)
  it offers a retry and lists neither. The form that makes a token sits below
  the list; an AI account sees neither tokens nor the form.

### Dataset comparisons

`/datasets`, Review's Statistics mode, sets each dataset circuit's original
figure beside our redraw, with the verdict of comparing both netlists; a
dataset's wall also links to it. It opens on its numbers: the totals, then
a board with one line a dataset (its name links its own page and paper; its
verdicts as one bar; circuits large, then errors and accuracy; most circuits
first, every dataset together at the foot) whose lines and verdict legend
narrow the page; then, a row each, why the datasets differ (their errors and
what they write differently, side by side) and circuit size; for the Owner alone, the
reviews; then the circuits, each with both netlists in the netlists view. The
page is English and reads like every other Gallery read (signed in; signed
out it asks to sign in).

- Only datasets whose figures we may show take comparisons: `comparisons:
true` in `config/gallery-sources.json` (AnalogGenie, MIT; CircuitThink,
  Apache-2.0; AMS-Net, GPL-3.0; AnalogRetriever, MIT; Image2Net,
  Apache-2.0). Any other answers 404.
- A comparison belongs to an entry of its dataset's store and is listed only
  while that entry is public. Comparisons are re-importable derived data:
  not in the backups.
- Verdicts: `match` (netlists agree), `notation` (same circuit, written
  differently, such as an ideal source as a port), `error` (the dataset's
  netlist is wrong), `unclear` (the figure is ambiguous), `figure-only` (the
  dataset gives no netlist for the figure, so nothing is compared; its
  `sourceNetlist` is empty). Every verdict except `match` and `figure-only`
  names a `category`; all of them are public. The pages name them Match,
  Written differently, Dataset error, Figure ambiguous and Figure only, in
  that order, with no gloss: the board's legend is one row of name, count
  and share. Accuracy leaves `figure-only` circuits out of its total.
- A reader saves circuits for reference, privately: Save on a row or in the
  viewer, and the toolbar's Saved filter (`saved=1` in the address). `POST
/api/gallery/<id>/bookmark` (same-origin, signed in) toggles one →
  `{saved}`; `GET /api/gallery/sources/<key>/bookmarks` → `{ids}`, newest
  first. Bookmarks are not backed up. The viewer's pictures zoom and pan
  as Review's do.
- `GET /api/gallery/sources` adds `comparisons`, each dataset's listed count.
- `GET /api/gallery/sources/<key>/comparisons` → `{source, comparisons:
[{id, name, verdict, category, detail, reason, families, components,
previewRevision, figureRevision}]}`, every listed one; the page sorts,
  filters and counts them itself.
- `GET …/comparisons/<id>` → `{id, sourceNetlist}`: the dataset's own
  netlist. Our netlist is the entry's netlist alone
  (`GET /api/gallery/<id>?summary=1&netlist=spice`), which spends no open.
- `GET …/comparisons/<id>/figure[?v=<figureRevision>]` → the original figure
  (`image/png`, `image/jpeg` or `image/webp`), immutable when `v` names it.
- `POST …/comparisons` (Owner session or Owner token, as the entry import):
  `{comparisons: [{id, verdict, category?, detail?, reason?, families?,
sourceNetlist?, figure?: {type, data}}]}` (≤10; `data` base64, ≤512 KB
  decoded, its bytes the named type; `families` from MOS, BJT, Op-amp,
  Inductor, Diode, Switch). An existing id is replaced; a figure left out
  keeps the stored one. Per row `{id, ok}` or `{id, ok: false, error}`:
  `invalid-id`, `invalid-fields`, `invalid-figure`, `figure-required` (a new
  comparison without one). Imports post with `pnpm gallery:import-batches
--post-comparisons FILE --source KEY`.

### Reviews

`/review` is the Gallery's Review tab, between Community gallery and My
shelf: anyone reads drawings, netlists and public feedback there; a
signed-in reader adds to it. Its navigation switches between Review
(the default) and Statistics (`/datasets`, look only), and at 400 px or
narrower keeps the three tabs together above the page actions.

- From 901×560 up the works list, feedback and netlists scroll independently
  inside a fixed page. Smaller windows stack the content.
- The left column uses the wall's folding sidebar. It searches names,
  authors and ids. Enter on a pasted link or id opens the drawing. The
  works list shows each thumbnail, name, current open issues, comments,
  passes and author, and marks the selected drawing.
- Search, Source, Sort and filter chips stay above the list. Tags, authors
  and My drawings open over the page without shifting the list. Each
  source shows its count, … while pending or ! on failure. All sources
  includes each available queue. Netlist filters the Gallery extraction mark.
- Original retains queue order. Newest, Most liked and Open issues sort
  by descending creation time, likes and current open issues. Least
  reviewed sorts by ascending counting reviews. Missing values come last,
  ties by numeric-aware entry ID. Random keeps one sequence until
  Shuffle. Original and Random append new batches after known entries.
  R jumps within the current order.
- With a reference figure starts on except in Community. The Without
  row offers to include matching Community drawings hidden by this filter.
  My drawings offers All mine, Current open issues, Passed and No
  reference when the list contains the author's work. Current open issues
  uses the author's current-version outcome from the review queue.
  Review refreshes that outcome when an owned drawing changes version
  or the Owner resolves an issue on it.
- Removing a chip keeps the search and other filters. This browser
  remembers the sort and restores the drawing and scroll anchor per
  source, query and filter combination. A linked drawing can open
  outside the list. Back to browsing restores the reader's place.
  Once the drawing loads, Review can warm its two neighbors' exact
  previews at low priority. Changing drawings cancels obsolete work.
- Previous, list position and Next precede the title and Like count. The
  title reveals the full name, author, fixes, id, source, device count and
  revision. Feedback counts and Pass this version… stay in the toolbar.
- The drawing shares the upper workspace with its reference when available
  and otherwise uses the full width. Each picture zooms in place by wheel.
  Redraw offers Auto check and Open ↗ in a new editor tab. Publishing there
  updates Review at once in the same browser or on focus or return.
- SPICE sits below the pictures. Drawing proportions set the initial split,
  around 60% for a wide pair. Its divider accepts dragging or ↑ and ↓.
- On desktop, Feedback stays on the right across the full height of both
  rows. The comparison result sits above the conversation. Drag its divider
  or press ← or → to change the width. Both dividers remember their settings
  until reset by double-click or Enter. Resizing preserves drafts and zoom.
  Cards lead with the author, time and message.
- Each store loads independently. A linked drawing opens from its entry
  before the list arrives.
- Choosing, stepping (← →), jumping (R), zooming and reading submit no
  feedback. L likes. A signed-in reader writes a sentence and
  uses the icons inside the composer to flag an issue or send a comment
  (the default). Ctrl+Enter sends the selected kind. The posted item is
  selected in the list.
  Pass this version… asks once more, naming the version. A drawing's author comments on it but
  neither submits an issue nor passes it. Visitors get no composer.
- Each picture offers Select, Pan, Fit and enlargement. Signed-in readers
  can Box a region at any zoom. Inspecting a device or SPICE row leaves
  the draft unchanged. **Comment at …** attaches the selected device on
  its side. **Point at … instead** replaces a location. Clearing the chip
  targets the whole drawing.
- Each SPICE view numbers the original lines, colors comments and directives,
  wraps or expands on request and folds subcircuits. Tools appear inside
  the view on hover or focus and stay visible on touch screens. Copy uses
  the entire export. Top circuit jumps to the first identified circuit device.
  Following a device reveals its row and surrounding lines through folds.
- Box markers follow their own picture through zoom and resizing. Device
  feedback has numbered markers on the Canvas device and its SPICE row.
  A source device location links to its uniquely named source SPICE row.
  A marker, numbered SPICE reference, or list item opens the same
  conversation by its feedback ID. The original feedback owns the marker.
  Selection is yellow, issues red, comments gray, and draft locations
  dashed blue. Whole-drawing feedback has no marker.
- Feedback and draft locations are drawn only on their drawing revision.
  Original-side boxes carry an `imageRevision` and appear on that image.
  Feedback with an unavailable or unrecorded image revision stays readable.
  Version history counts older revisions with conversations, passes or fixes.
  It groups them by the original drawing revision and stays hidden when empty.
  Fixes show their destination revision and replies keep their own version links.
- Drafts in this tab follow the account and drawing, including the chosen
  kind, text, location and original revision. Reply uses the same composer
  with a fixed message target. Cancel restores the top-level draft.
- A stale post keeps the draft's text, location and original version and
  opens the newer drawing unless it is already shown. Sending the draft
  again requires confirmation that the reviewer checked the new version.
  A failure before submission leaves the draft editable. If a comment or
  issue loses its connection or the region reports an unconfirmed write,
  pending sync or version check, Review retries once with the same key.
  A confirmed retry identifies the posted version even if refresh fails.
  A pending write keeps the attempted draft and retry identity in the tab,
  including after a reload. Counts use confirmed records, and a retry
  refreshes the current feedback.
- The Canvas export's instance map links devices and SPICE rows in both
  directions. Source and Canvas SPICE pair devices with unique connectivity
  signatures on both sides, as a reading aid. Unmatched selections stay
  on their own row. Missing images have their own status,
  and available evidence stays usable.
- Netlists and feedback show when they are loading, empty or unavailable.
  Retry reads the failed detail while the drawing stays visible and zoomable.
- Auto check, when it finds anything, lists by kind on request what the
  layout checks
  (`apps/editor/src/layout-check.ts`) find in our drawing: a step of at most
  20 in a wire between two runs; neighbours alike and turned alike whose
  pins miss a shared row or column by at most 15; branch dots off level or
  out of line by at most 15; structural twins (alike in all they connect
  to) at most 40 apart in height but not level, or level but not mirrored;
  branch dots of one net at most 10 apart; a net's wires closing a loop;
  wires of one net over each other. Pointing at a kind boxes its findings on
  our picture; a click keeps them.
- The address keeps the list (`?scope=<random|community|key>`, `&refs=0|1`
  when the reference filter differs from its default, `&author=`,
  `&mine=<all|flagged|passed|no-reference>`, `&tags=<tag,…>`). A linked
  drawing can open outside that list. Back to browsing returns to the list
  with its filters. A Gallery tile's feedback opens from its card
  ([Search, tags and authors](#search-tags-and-authors)). Statistics shows the Owner each person's reviews,
  comments and fixes over every store, and the open issues and disputes
  (each a link into Review), exported as JSON.

- A review is a `comment` (a `note`, no flags), an `issue` (a note, flags
  from `wrong`, `netlist`, `loose`, `ugly`, `overlap`, `wiring`,
  `incomplete`, `simple`, `duplicate`, `other`, or both) or a `pass` (no
  flags, no place); `note` ≤1000. Its `anchor` is null, `{kind: box, side:
original|redraw, x, y, w, h, imageRevision?}` in fractions inside that
  picture, or `{kind: device, side, instanceId, name}`. Original boxes use
  the image's 16 lowercase hexadecimal characters as `imageRevision`.
  A source-side device's `instanceId` names its row in the source SPICE
  netlist. Any signed-in account comments on any
  public entry, a dataset's too; issues and passes are for others' entries
  (403 `own-entry`). At most 300 reviews per account per store each UTC day
  (429 `daily-review-limit`).
- A review belongs to the entry's preview revision at that moment (409
  `stale` with `previewRevision` when the poster's is older). An entry's
  public comments and issues are numbered in the order written, on either
  region, so one written on the other region before the sync can move later
  numbers on by one. Deletions leave gaps. A second pass answers the active
  pass. Concurrent regional copies count as one. Withdrawal closes all copies
  of that pass. Passing again requires fresh confirmation of the version.
- In the message menu the writer can edit a public comment (`edited: true`)
  or delete their public comment or reply. Editing keeps the number, target,
  revision and location. Deletion removes the text, quotes, links to evidence
  and markers. A surviving reply keeps its chain of targets as `deleted: true`
  placeholders. Other deletions disappear. Undo restores the same ID.
- Only the reporter can withdraw a public open issue. **Withdrawn**
  (`withdrawn: true`) preserves the discussion on its revision without a marker
  or resolution. Only the reviewer can withdraw their public pass. Deleted and
  withdrawn records leave counts and Statistics, without refunding daily quota.
  Changes append to private history. Reviews are backed up in the `reviews` scope
  ([backups](../gallery-backup.md)).
- Copy link selects a public comment, issue or reply by stable ID
  (`/review?id=<entry>&message=<record>`), keeping the list parameters.
  Opening it reveals the message and revision. An unavailable target
  displays no excerpt or marker.
- Public feedback and its replies are readable signed out. Blind feedback
  (`public: false`) and its replies are readable by the Owner, the drawing's
  author and whoever has an issue or pass counting on the current revision.
- A signed-in reader replies to a visible comment, issue or specific reply
  by record ID. Direct replies sit below the original. Replies to another
  reply name and link to it. Reply counts stay separate. The conversation inherits the original revision
  and location, including whole-drawing feedback. Only Owner resolution
  changes an issue's resolution state. A reply can reference a published
  drawing by revision. Its link serves the matching preview while its bytes
  are retained. Replacing those bytes retires their hash.
- On the current revision every unwithdrawn public issue and active pass counts, and each
  blind reviewer's latest until they review that revision in public;
  comments never count.
- `GET /api/gallery/review/<scope>/queue`, signed in or not (`scope`: a
  dataset with comparisons, or `community`) → `{entries: [{id, name,
author, createdAt, netlistable, previewRevision, components, tags, reviews, issues, comments,
passes, likes, likedByViewer, mine, own?, outcome?, comparison?,
reference?, fixedBy?, classification?}]}`: every entry, unreviewed by the reader first, then
  those with a reference, then fewest counting reviews. `issues`,
  `comments`, `passes` are the current revision's public open issues,
  comments and passes; `reviews` how many count; `mine` the reader's latest
  issue or pass. The reader's own entries carry `own: true` and, once
  reviewed, `outcome`: `flagged` while a counting issue is open, else
  `passed` when a counting review passes it; no one else's.
- `GET /api/gallery/<id>/reviews`, signed in or not → `{revision, items,
fixes}`, oldest first, each `{id, entryId, revision, current, kind,
number, public, reviewer, mine, flags, note, anchor, at, resolved, replies?}`.
  Each reply has `id, entryId, reviewId, targetId, reviewer, mine, note, at,
referenceRevision?`. `POST` accepts `{revision, kind, flags?, note, anchor?}`
  and returns `{review}`. Cached pages can still send `verdict` and `marks`.
  A signed-out write returns 401. When supplied, `X-Canvas-Reviewer` must match
  the authenticated account or the write returns 409 `account-changed`.
  Owner resolves with `PATCH …/reviews/<reviewId>` and `{resolved: true}`.
  The issue's author retags with `{flags}`. Other accounts get 403
  `not-yours` for a tag edit. The region holding the review writes either.
  Use a fresh `Idempotency-Key` for each tag edit and repeat that key when
  retrying the same edit.
- `PATCH …/reviews/<messageId>` with the comment, reply, issue or pass ID,
  its original `revision` and an `action` of `edit` (with `note`), `delete`,
  `undo` (with the deletion key in `deletion`) or `withdraw` goes to that
  message's writer region. Use a fresh `Idempotency-Key` per change and keep
  it on retry. A wrong revision or superseded action returns 409. Undo is
  offered for up to 15 seconds, with 30 seconds from deletion for delivery.
  The tab retains unconfirmed changes for retry under the same account.
- `…/reviews/<reviewId>/replies/intent` prepares a submission key.
  The note is required and ≤1000 characters. A changed session rejects the
  browser's expected reviewer with 409 `reviewer-changed`. The draft keeps
  its target and words on failure.
  Retries use the same [submission receipt](regional-actions.md#command-delivery).
- `GET …/reviews/versions` lists the available public drawing revision hashes.
  `GET …/reviews/versions/<revision>/preview.svg` serves the exact revision
  or returns 404 when it is unavailable.
- `GET /api/gallery/review/<scope>/issues` (Owner) → `{issues, disputed}`:
  open issues counting now, and entries whose counting reviews both pass and
  hold an open issue. `…/people` (signed in): see Fixes.

### Fixes

- Every change of an entry's preview (its author's or the Owner's update, a
  dataset re-import, a dataset fix) adds a fix: who made it (the importing
  Owner for a re-import; `kind: edit` for a dataset fix), the revisions before
  and after, how many devices (instances),
  wires (routes and junctions) and labels (annotations and drafting text)
  were added, removed or changed, and the open issues of the replaced
  revision it answers. Fixes are only added; the `reviews` backup scope holds them.
- `GET /api/gallery/<id>/reviews` gives anyone `fixes` (newest first). `GET /api/gallery/review/<scope>/people` →
  `{people: [{person, reviews, passes, issues, comments, fixes, circuits,
changes, addressed}]}`: remaining contributions on all versions (`reviews`:
  passes and issues), commented and fixed in that store.

### Reference images

- A community entry's owner or the Owner puts a reference image (what the
  drawing was drawn from, such as a textbook figure) from the tile's ⋯ menu:
  a dialog takes a pasted screenshot (⌘V / Ctrl+V or its Paste button), a
  dropped image or a chosen file, shows it, and uploads once they confirm
  they may share it. Review offers the same attachment below the drawing
  for the Owner and the entry's author.
  `PUT /api/gallery/<id>/reference` `{image:
{type, data}, rights: true}` (PNG, JPEG or WebP, ≤512 KB decoded; the page
  redraws a larger file as WebP) → `{revision}`; `DELETE` removes it. Errors:
  403 `forbidden`, 400 `rights-required` or `invalid-image`. Dataset entries
  take none (404): their figures are comparisons.
- Publishing or updating from the editor (not a fix) with an image in the
  reference window offers it, unticked: ticked, saying they may share it,
  it is put the same way after the entry saves; a failure leaves the entry
  published and the notice says how to attach it.
- Anyone reads it: `GET …/reference[?v=<revision>]` (immutable when
  `v` names it). The wall and `GET /api/gallery/<id>`'s `entry` mark such
  entries (`hasReference: true`; a Reference word mark on the tile); the
  editor asks for the picture only when its entry says so. The community review queue names it (`reference:
{revision}`), lists such entries first, and `/review` sets it beside the
  drawing. The `reviews` backup scope holds them.

## Accounts and sessions

`AuthDO` (one SQLite Durable Object) owns users and sessions behind
`/api/auth/*`. Providers appear only with their secrets
(`GET /api/auth/providers` → `{github, google, email}`). No passwords; the token
is in HttpOnly `SameSite=Lax` `icm_session` (30 days); only SHA-256 hashes of
tokens and codes are stored.

- GitHub OAuth (`GH_OAUTH_CLIENT_ID`/`GH_OAUTH_CLIENT_SECRET`, since Actions
  forbids `GITHUB_`) and Google OAuth (`GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`)
  store only verified email: `GET /api/auth/<github|google>/start|callback`,
  callback URL `<origin>/api/auth/<provider>/callback`. OAuth `state` is
  double-submitted via a short-lived cookie; failures redirect to
  `/?auth=failed`. Providers are distinct accounts.
- Email codes via Resend (`RESEND_API_KEY`, optional `AUTH_EMAIL_FROM`):
  `POST /api/auth/email/start` `{email}`, `/verify` `{email, code}`; six digits,
  single use, 10 minutes, 5 wrong guesses, 5 sends per email address and 200
  per client network (an IPv4 address or an IPv6 /64) per UTC day.
- `GET /api/auth/me` → `{user}`: `id`, `displayName`, `email`, `provider`,
  `role`, per-request `isAdmin`, AI `seat`, `switchedFrom`, `isOwner`.
- `POST /api/auth/profile` (1–40 chars) and `/logout` are same-origin.
- `POST /api/auth/account/delete` `{confirm: "delete-account"}` (same-origin):
  an AI seat gets 409 `ai-account`. GalleryDO deletes the account's circuits,
  versions, reference images, likes and Cloud Projects, and in the
  single-region flow its bookmarks and reviews, in every dataset's store too;
  ComponentLibraryDO its components; AnalogArena unlinks its Voter
  ([Account deletion](analog-arena.md#account-deletion)); AuthDO last removes
  sessions, Owner tokens, codes, counters and the row. A failing step answers 503 leaving the
  account signed in; steps are idempotent. Reply
  `{deleted: {circuits, likes, projects, components}}` in the single-region flow.
  [Regional deletion](regional-login.md#account-deletion) tracks cleanup after
  authority revocation.
- Super-admin is computed per request from `ADMIN_EMAILS` ∪ `ADMIN_EMAILS_EXTRA`
  (comma-separated, case-insensitive). The session cookie is the only write
  credential, except the Owner API token routes listed under
  [Reference datasets](#reference-datasets) and the collaborator token on the
  [selection board](selection-boards.md).

### Site Owner access

Account shows the highest applicable badge in order Owner, Admin, Moderator.
Only `isOwner` opens Data, including `/account?tab=data`. Admin controls remain
independent. AI seats have neither permission. Account asks for a current
regional identity with `X-Canvas-Account: refresh` on `GET /api/auth/me`.
Data and creator-credit requests recheck the authority independently.

1. Verify both people privately against their signed-in `/api/auth/me` IDs
   and providers. Confirm the subject controls the intended login and review
   its existing API tokens and devices, which also acquire Owner scope.
   Record approval under a fresh random UUID in the restricted access register.
2. An authorized infrastructure administrator sets the **overseas Production
   Worker** secret `SITE_OWNER_APPROVAL` through the
   [Worker secret channel](../deployment.md#where-the-credentials-live).
   Use a single JSON object with exactly `actor`, `subject` (distinct account
   IDs), `action` (`grant` or `revoke`), `reference` (lowercase UUID) and
   `expiresAt` (Unix milliseconds, within the next 15 minutes). Keep the
   register, request bodies and receipts out of source, public tickets and logs.
3. The named current Owner sends the first four fields as JSON to
   `POST /api/auth/site-owner` from their same-origin browser session at
   either site. No bearer credentials. Without an available Owner, require
   independent emergency infrastructure review and use `recover` with a
   separately authenticated human operator. Recovery can only add another
   human. Revocation always leaves the acting Owner in place. Revoke before
   account deletion (409 `site-owner`).
4. Remove the secret after the attempt. Only a matching submission changes
   access. The authority atomically records actor, subject, action, time,
   outcome and reference. A current Owner retrieves the receipt with
   `POST /api/auth/site-owner/receipt` and `{reference}` under the same
   browser restrictions. A 409 can indicate replay or a rejected decision.
   Check the receipt before retrying. Retain refused attempts without a
   decision in the private register. No email, role or name grants access.
5. Reload Account at both entries with the subject's existing session and
   check Data and read-only `GET /api/gallery/maintenance/creator-credit`
   (200 after grant, 403 after revocation). Verify a remaining Owner.
   Other regional readers follow the [session lease](regional-login.md).
   Access persists until revoked. To roll back, approve the opposite action
   with a new reference. Never roll back to a reader that ignores decisions
   after activation. Reconcile restored Auth storage against the private
   register before reopening traffic, including all revocations.

### AI seats

- Seats are listed in `AI_SEATS` (`worker/auth-do.ts`); a seat has provider `ai`,
  role `user`, no email and no sign-in path. On start AuthDO creates seats or
  converts the account an Agent published under while it keeps its
  `formerName`, and restores seat names; GalleryDO restores seat bylines and
  marks. Seats cannot rename (409) and are never reused.
- A one-time migration moved GPT-6 Astra entries after 2026-10-07 21:50 UTC to
  `ai-designer-3`; restoring an older backup re-applies it.
- `GET /api/auth/ai-accounts` (super-admin); `POST …/switch {userId}`
  (same-origin) gives a 30-day seat session and parks a super-admin session in
  HttpOnly `icm_owner_session` (path `/api/auth`); `POST …/return` restores it
  (signing out if none). Sign-out clears both.
- Seat entries always carry the AI mark; seats publish 500 a day, opens are
  uncounted, and statistics count people only.

## Administration

Admin routes require a super-admin session (`GALLERY_ADMIN_TOKEN` is retired).

- **Gallery presentation** in Account → Settings lists each public pinned,
  highlighted or verified circuit, or one with hidden readings, once, most recently
  pinned first; a hidden-readings line names them and **Show** clears it. It marks the first six
  pins on the unfiltered homepage. Search covers all public circuits. Clearing
  every presentation flag removes the circuit from the default list. The panel reads
  `GET /api/gallery/presentation` → `{entries, homePinnedIds}` on demand with
  an administrator session (401 without a session, 403 for other accounts).
- From Settings or a public card’s **…** menu (**Pin**/**Unpin**,
  **Highlight**/**Unhighlight**, **Verify**/**Unverify**, and **Readings…** on a card with readings or
  hidden ones, which ticks the readings to show), an administrator sets or
  clears each presentation field independently on both community and dataset entries.
  `PATCH /api/gallery/<id>/presentation` takes exactly one key,
  `{"pinned": boolean}`, `{"highlighted": boolean}`, `{"verified": boolean}` or
  `{"hiddenReadings": "all" | [name, …]}` (≤12 names, each ≤80 characters,
  matched ignoring case; `[]` shows every reading again) (else 400
  `invalid-fields`), with an administrator's same-origin session or an Owner
  token (another account's token: 403 `owner-only`). An ordinary author
  receives 403. For a pin, highlight or verify, success returns `{id, status, presentation}`
  with the field that changed, `{pinnedAt: string | null}`, `{highlighted: boolean}` or `{verified: boolean}`.
  Pinning records `pinnedAt` and repeating a pin keeps it. Both controls show a
  pending choice immediately. Browser command keys preserve the latest accepted
  choice per account, browser, circuit and field. A refused choice returns to
  the confirmed state and offers retry. An incomplete post-write pin read
  keeps the confirmed field and offers retry for the pin list.
  Presentation belongs to the publication and follows its
  [regional writer](regional-actions.md#command-delivery).

- `POST /api/gallery/<id>/recycle`, `/reject` (required `{reason}` ≤500, reviewer
  and time recorded; `notify: true` emails the author and answers `emailed`),
  `/restore`; `DELETE /api/gallery/<id>` only from the bin
  (409 otherwise); `GET /api/gallery/recycled`, `/rejected`.
- `GET /api/gallery/maintenance/schema-backup?table=…`: bounded pages of the
  whole store; `table=inventory` for counts and revision; missing `table` is
  `table-required`. `GET …/automated-backup`: the same for read-only credentials
  (`GALLERY_BACKUP_TOKEN`; `scope=store` with `STORE_BACKUP_TOKEN`); see
  [off-site backups](../gallery-backup.md).
- `GET|POST /api/admin/recovery`: point-in-time recovery
  ([deployment](../deployment.md#point-in-time-recovery)).
- `GET /api/gallery/maintenance/netlists` (anyone): public entries in id order (`format=spice|spectre`,
  `limit=1..200`, `after`, or `id`; `source=<key>` pages a reference dataset, a dataset id reads from its own store, unknown key 400 `unknown-source`) with metadata, stored mark, netlist (or
  `null`) and diagnostics; pages end at 8,000,000 characters of Project Code.
  Each entry's `revision` is its stored Project's SHA-256; `revisions=1`
  lists only `{id, revision}` and exports nothing.
- `GET /api/gallery/maintenance/changes` (anyone, one store per call:
  `source=<key>`, unknown key 400 `unknown-source`): each entry's latest
  change after sequence number `after`, oldest first, up to 1,000 a page
  (`limit`; `nextCursor` resumes as `after`). A public entry comes with its
  wall card plus `referenceRevision` when it has a reference image; any
  other is `removed`. `latest` is the store's newest change. Triggers record
  changes as they are written (card, drawing, Project, status, reference
  image; likes and opens are not changes), so a copy that keeps `latest`
  reads only what changed. It re-exports changed entries' netlists by `id=`
  and still re-reads everything now and then, since an export rule can
  change while Projects stay put.
- `POST …/schema-current` (same-origin): `{apply: false}` validates; `{apply: true}` converges
  every Project to `CURRENT_PROJECT_FILE_VERSION` only if all are valid.
- `POST …/netlist-badges` (same-origin; `{limit?: 1..200}` → `{scanned, changed, unreadable,
ruleVersion, remaining}`) re-answers marks behind `NETLIST_MARK_RULE_VERSION`
  (bump it whenever stored answers can go stale); unreadable Projects keep their
  mark and are stamped; it also runs from `triggers.crons`.
- `POST …/label-looks` (same-origin, ≤20 ids; fields below) brings labels to
  [names and labels](names-and-labels.md) standards. Dry runs report labels,
  Project SHA-256 and electrical/netlist invariance; `apply` needs the SHA-256
  (`stale`), refuses electrical change, and compare-and-sets
  only Project Code and preview. `nudges` move standard-look labels ≤16 × 12
  units; `keep` exempts labels; colliding labels keep their look
  (`clearanceKept`); `legacyLooks` applies only to content saved before
  2026-09-24. Non-public rows are `not-public`.
- `POST …/testbench-privacy`: see [Testbench privacy](#testbench-privacy).
- `POST …/schema-restore` (same-origin, emergency) rejects regional Project
  or publication stores with 409. It atomically replaces the Store tables
  from `{backup}`, including likes and their heart counts. An explicit empty
  `galleryLikes` clears likes. A legacy omission requires an empty likes table.
  Reviews and activity require [separate recovery](../gallery-backup.md).
  Restore applies
  [Gallery version retention](#version-history) and
  [private save retention](persistence-and-recovery.md#private-save-history).
  The request limit is 100 MB. Use point-in-time recovery for whole-store rollback.
- `GET /api/gallery/owner-data` (Owner accounts; 401 signed out or credential,
  403 otherwise): public per-author counts, opens, total `components` and
  `transistors` (`transistorsPending`: circuits the scheduled pass has yet to
  count), AI and netlist marks, likes and newest time, and `mostOpened` (the 50
  circuits opened most, datasets' included, with `opens` and `opensLastWeek`);
  `author=<key>` counts that author's circuits, each with its `parts`,
  `transistors`, `simulatable` and the same opens, with their `summary` and
  `rank` as `mine/stats` gives them.
- `POST /api/gallery/owner-data/recount` (same-origin, Owner accounts):
  counts the devices of up to 200 public circuits of `store` (`community`,
  the default, or a dataset's key) after `after`, in ID order, whatever their
  stored count; the community's first, then each dataset holding any circuit.
  `{counted, remaining, store, next}`: `remaining` over every store still to
  come, resumed from `store` and `next` until `next` is null; an unknown
  store is 400. The Data tab's Recount runs it to the end.

`label-looks` fields (body, then each of the reply's `results`):

| Field                                    | Meaning                                                                       |
| ---------------------------------------- | ----------------------------------------------------------------------------- |
| `ids`, `table`                           | entry ids (`galleryEntries`, default) or version ids (`galleryEntryVersions`) |
| `apply`, `expected`                      | `apply: true` writes; `expected` maps each id to its dry-run `sha`            |
| `nudges`, `keep`, `legacyLooks`          | `{id: [{label, dx, dy}]}`, `{id: [label]}`, `true`                            |
| `id`, `status`, `savedAt`, `entryId`     | the row read (`entryId` for versions)                                         |
| `sha`, `labels`, `clearanceKept`, `kept` | Project SHA-256 and the restyled, colliding and kept labels                   |
| `legacyWithheld`                         | `legacyLooks` asked, but the content is not older than the cutoff             |
| `changed`, `applied`, `skipped`          | outcome; `skipped` names why (`stale`, `electrical-change`, …)                |

## Retention and privacy

- Entries are public, published then moderated; the bin is the takedown.
- The submitting account is the only submitter identity: no IP hash or separate
  counter; email and provider only for moderators and admins.
- Account deletion removes its entries; `/privacy` is readable signed out.
- [Off-site backup retention](../gallery-backup.md) applies to snapshots
  containing rows of accounts deleted after capture.

## Current-cell duplicate tasks

- **Check Duplicate** compares the visible Cell with every public entry,
  ignoring names, values, port order and Port vs global rail; device classes,
  polarity, terminal roles and connectivity count. It mutates nothing and is
  broader than the administrator's exact electrical contract, which is
  unchanged.
- Hosted: one private durable task per signed-in account
  ([TopologyTaskDO](../../worker/topology-task.ts)); signed out none starts
  (`401 sign-in-required`). Server alarms advance it; the browser polls
  ([task client](../../apps/editor/src/features/editor-shell/gallery-topology-task.ts)).
  Edits and closing never cancel; results resume within seven days; only Cancel
  stops; a second start is refused; request identity makes retries safe. Results
  for another Cell are not shown; edited-Cell results are marked historical.
- In regional deployments an account's task owner is reserved at the overseas
  coordinator before starting work. Existing tasks are discovered before the
  first reservation; conflicting legacy jobs are reported, not overwritten.
  Both entries read, stop and dismiss at that owner. Confirmed ownership is
  cached durably: local tasks continue through peer outages; unknown or remote
  ownership never falls back to a second local task. Account reservations never
  expire or migrate, even after a result expires; only the task executes in its
  owning region. Dismissal waits for the server acknowledgement; failures keep
  the notice available and report the failed operation.
- Results: ≤20 matches within 8 MiB, omissions explicit, never another owner's
  snapshot. Compare on canvas is an ordinary read (spends an open) of frozen
  Projects and refuses a circuit changed since.
- Without the hosted endpoint a page-session Web Worker runs it (lost on reload).
- Partial matches need a bounded injective device/net mapping (common nets stay
  common; two-pin passives may reverse, transistor and black-box roles not).
  Structure = matched-device Dice coverage × (0.8 + 0.2 × neighborhood); exact
  topology is 1. Parameters: mean of `min(|a|,|b|)/max(|a|,|b|)` over names on
  either side (missing or opposite sign 0; expressions need literal equality),
  80%, plus model/invocation identity 20%. Overall = structure × (0.85 + 0.15 ×
  parameter/model). Only confirmed full netlist equality shows 100%. Every exact
  match plus ≤3 partial matches ≥50% are returned, the rest counted.
- Matching is bounded; exhaustion is visible and only verified pairs show.
  Algorithm tests: `packages/netlist/src/topology-correspondence.test.ts`.
- **Personal duplicate check** (`#2742`) compares netlists across only the
  signed-in account's own circuits — private Cloud Projects on My shelf plus
  unlinked active submissions from `/api/gallery/mine` (a saved Project linked
  via `galleryEntryId` stays one logical circuit) — both as an all-pairs check
  on My shelf / My circuits and against the current Cell from Publish
  (**Check My Circuits**, excluding the edited Project and Gallery entry). It
  runs read-only in the browser Web Worker with `credentials: "same-origin"`.
