# Artifact file previews

**Status:** Implemented (#4562): every step of §10, from the publish guidance to the table viewer. The owner
settled the decisions on 2026-11-30 and revised them on 2026-12-01 (§2, §12). Measurements taken 2026-11-30
(§13).

**Builds on:** [artifacts.md](artifacts.md) (revisions, the content domain of §5.5, the types of §9) and
[source-cache-file-transfer.md](source-cache-file-transfer.md) (how the console reads bytes).

## 1. Background and goals

An artifact's entry decides how a revision opens ([artifacts.md](artifacts.md) §9). Four common deliverables
open badly or not at all:

- **DOCX, PPTX and XLSX** show a file name, a size and a Download button. The documented alternative, a PDF
  entry with the original beside it, depends on the agent knowing to do it.
- **PDF** opens in the browser's own viewer, which a browser without one cannot do. artifacts.md §9 already
  records that some mobile browsers do not embed PDFs.
- **CSV** opens as highlighted source, not as a table.

**Goals**

1. A person can read a PDF, DOCX, PPTX, XLSX or CSV entry in the console, on a desktop and on a phone,
   everywhere an artifact body renders: the dock, the left pane, the standalone page and the share page.
2. Bytes the console did not author are never parsed on the console's origin.
3. Nobody pays for a viewer they do not open: each one loads on demand.
4. Download always gives the original file, which stays the only fidelity guarantee.

**Non-goals**

- Editing. Previews are read-only; changes go through the agent, which publishes a new revision.
- A layout promise. A DOCX or PPTX preview is an approximation of the file and is labelled as one. Fonts the
  viewer's machine lacks, pagination by content, charts inside spreadsheets, macros and formula recalculation
  are out of scope.
- Conversion. Nothing converts a file to another format, on the daemon, in a sandbox image or on the Control
  Plane (§6).
- Previews for session files and for `shareFile` attachment cards. Only artifact entries preview.
- Legacy binary formats (DOC, PPT), OpenDocument text and slides (ODT, ODP), and password-protected files:
  name, size and Download, as today.

## 2. Decisions

The owner decided every row. §12 records when, and what each replaced.

| #   | Decision                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F1  | Every preview is read-only, and every one keeps Download beside it                                                                                                                                     |
| F2  | Only artifact entries preview. Session files and `shareFile` cards are unchanged                                                                                                                       |
| F3  | Office and CSV bytes are parsed only on the revision's own content origin, in the frame an HTML entry already uses; the console's origin never parses them (§7)                                        |
| F4  | Viewer code reaches a revision origin over the revision's existing port, under `/__ac/viewer/`. The web service still answers only the shim and the worker on the content domain, so D26 stands (§7.2) |
| F5  | A viewer page carries a restrictive Content Security Policy: it loads from its own origin only (§7.3)                                                                                                  |
| F6  | PDF keeps the browser's own viewer on a desktop that has one, and opens with pdf.js everywhere else, the phone layout included (§4.1)                                                                  |
| F7  | DOCX opens with docx-preview, under the "approximate preview" notice (§4.2)                                                                                                                            |
| F8  | PPTX opens with `@jvmr/pptx-to-html`, its only preview, under the same notice (§4.4)                                                                                                                   |
| F9  | XLSX, XLS, ODS, CSV and TSV open as a read-only table from one SheetJS parse. Charts, fonts, text colors and borders are not shown, which is accepted (§4.3)                                           |
| F10 | Nothing is converted. No LibreOffice in any image, no PDF made from a document, and no change to the manifest, the publish protocol or the Control Plane's checks (§6)                                 |
| F11 | Existing artifacts need nothing. A preview is computed in the browser from the stored entry, so a revision published before a viewer shipped previews the day it ships                                 |
| F12 | The publish tool's guidance says to publish the original file. It does not steer an agent toward PDF (§5.4)                                                                                            |
| F13 | A preview is attempted only under a size limit per type; past it the console says so and offers Download (§5.2)                                                                                        |
| F14 | A preview that fails, or a browser that cannot route the content frame, leaves today's body: name, size and Download. PDF falls back to the browser's viewer when there is one (§5.3)                  |
| F15 | Viewers are built as static bundles of their own, outside the console's application bundle (§8)                                                                                                        |
| F16 | No feature switch. Each step merges, deploys to the test environment and is checked there in a browser before the next starts (§10)                                                                    |

## 3. What was measured

Each candidate rendered the same files: a report, a deck and a workbook written with the libraries agents
commonly use (docx-js, pptxgenjs, exceljs), the Apache POI samples `SampleDoc.docx`, `SampleShow.pptx`,
`FormulaEvalTestData.xlsx` and `charts.xlsx`, and PDFs printed from Chromium, one of 40 pages. They ran in
Chromium 159, Firefox 159 and WebKit 27.2 (Playwright 1.65.1 builds), at a desktop viewport and under Pixel 7
and iPhone 14 emulation. Sizes are minified and gzip-compressed. §13 lists what this does not cover.

## 4. Formats

### 4.1 PDF

| Candidate                         | License    | Size (gzip)                  | Result                                                                                          |
| --------------------------------- | ---------- | ---------------------------- | ----------------------------------------------------------------------------------------------- |
| The browser's viewer (`object`)   | none       | 0                            | Search, print and zoom for free on a desktop; nothing but the fallback in a browser without one |
| **pdf.js 6.5.438** (`pdfjs-dist`) | Apache-2.0 | 136 KB, plus a 379 KB worker | Correct in every engine; 40 pages drawn in 1.1 s (Chromium), 1.5 s (WebKit, phone emulation)    |
| PDFium (`@embedpdf/pdfium` 2.15)  | MIT        | 82 KB, plus 2.1 MB of WASM   | The same pixels; 40 pages in 2.6 s (Chromium) and 8.8 s (WebKit, phone emulation)               |
| `react-pdf` 11.1                  | MIT        | pdf.js plus React            | A React wrapper over pdf.js; the viewer page needs no framework                                 |

The timings come from a harness that drew every page at once; its PDFium path also encoded each page as an
image, which the pdf.js path did not.

pdf.js is chosen: four times smaller than PDFium for the same output, the most widely used (57.8 million
weekly downloads; the repository was pushed to on 2026-11-29), and `npm audit` reports nothing against 6.5.438.

![The browser's PDF viewer against pdf.js under iPhone emulation](artifact-file-preview-pdf-mobile.png)

The console keeps the browser's viewer on a desktop that has one (`navigator.pdfViewerEnabled`), because it
brings text search and printing that a canvas viewer must rebuild. It uses pdf.js when the browser reports no
viewer and always on the phone layout (`useIsMobile()`), where an embedded PDF is unreliable even in browsers
that report one (F6).

The pdf.js viewer draws pages to canvases as they scroll into view, caps the canvas scale at device pixel ratio
2, and fits the page to the frame's width. Character maps and standard fonts (2.5 MB on disk) are shipped as
viewer files and fetched only when a document needs them. It never uses a system font in place of a standard
one, so every device draws the same glyphs. The page scrolls inside an element of its own, which the viewer
observes: a cross-origin frame's own viewport ignores an observer's margin, and pages would be drawn only once
they were already on screen.

### 4.2 DOCX

| Candidate                      | License      | Size (gzip)      | Result                                                                                                    |
| ------------------------------ | ------------ | ---------------- | --------------------------------------------------------------------------------------------------------- |
| **docx-preview 0.4.1**         | Apache-2.0   | 51 KB with JSZip | Page size and margins, header and footer, table borders and shading, colors, images, explicit page breaks |
| mammoth 1.13.0                 | BSD-2-Clause | 104 KB           | Semantic HTML: headings, lists, images. Colors, table borders, header and pages are gone                  |
| SuperDoc 1.46                  | AGPL-3.0     | not measured     | Ruled out by its license                                                                                  |
| `@eigenpal/docx-js-editor` 0.5 | MIT          | not measured     | An editor; out of scope                                                                                   |

![docx-preview against mammoth on the same report](artifact-file-preview-docx.png)

docx-preview is chosen (F7). It is the only candidate that keeps the document looking like a document, at half
mammoth's size, with 3.9 million weekly downloads and a repository pushed to on 2026-11-24. mammoth is built
to extract clean HTML, which is a different job.

Observed limits, accepted under the non-goals and the reason for the notice: a `PAGE` field renders as its
label without the number; a font the machine lacks falls back (Calibri to a serif face in the test container);
pages break only where the file says so, not where content overflows. Pages have a fixed width, so the viewer
scales them to the frame on a phone.

As built, the viewer zooms the whole document out until its widest page fits the frame. A link that leaves the
document does not navigate: the frame can open nothing, so the link keeps its text and shows its address as a
tooltip, while a link to a bookmark in the document still scrolls there. An embedded HTML part (`altChunk`),
comments and tracked changes are not drawn. Embedded fonts and images are inlined as `data:` URLs, which is all
§7.3 lets a page load.

### 4.3 XLSX and CSV

| Candidate                          | License    | Size (gzip)  | Result                                                                                               |
| ---------------------------------- | ---------- | ------------ | ---------------------------------------------------------------------------------------------------- |
| **SheetJS CE 0.20.3 into a table** | Apache-2.0 | 161 KB       | Every value with its number format, merged cells, column widths, solid fills, sheet tabs             |
| fortune-sheet 1.0.4, read-only     | MIT        | 798 KB       | A canvas grid; it has no file import, so it shows the same SheetJS parse                             |
| Univer 1.6.2 sheets preset         | Apache-2.0 | 2.68 MB      | Not rendered: sixteen times the size, and the packages installed for the check expose no XLSX import |
| exceljs 4.4.0                      | MIT        | not measured | Reads fonts and borders too, but its last release was 2023-10-19                                     |

![A plain table from SheetJS against fortune-sheet](artifact-file-preview-xlsx.png)

SheetJS with a table the console owns is chosen (F9). A grid component adds an editing surface to switch off
and five times the bytes, and shows nothing more, because the parse is the same. The table is built with
`textContent` only, so no cell can inject markup. It has sticky row and column headers, scrolls both ways,
and renders at most 5,000 rows and 200 columns of a sheet, saying so when it truncates.

What the table does not show, by decision: fonts, text colors and borders (the community edition does not read
them), charts, images and conditional formats. Formulas show their cached result, with no recalculation; one
saved with no result, as openpyxl writes every formula, shows its own text, such as `=SUM(A1:A3)`, in a gray
monospace face so it does not read as a value.
Because the text color is unknown, the table picks a readable one against each fill.

XLS and ODS go through the same parse at no extra cost. CSV and TSV do too, share the table, and keep a switch
to today's source view.

As built: a workbook is read only from a ZIP or a compound-file container, since the parser would otherwise
guess at HTML and a dozen text formats, and its ZIP is measured first (§5.2). A delimited file does not go
through SheetJS after all: the library guesses a format from how a text begins, so a CSV whose first field is
`<table>` or `ID` would be read as HTML or SYLK and lose fields. The viewer decodes it as UTF-8 and splits it
itself, quoted fields and all, into the same table; a CSV's separator is the one of comma, semicolon, tab and
bar that splits its first line most often. Every field stays the text it is, so no number, date or formula is
read into a cell and a field such as `=1+1` shows as written. Hidden sheets are left out unless every sheet is hidden. The first hundred
rows of a sheet are drawn at once and the rest as the reader scrolls toward them, up to the row limit. The line
that says a sheet was cut is the one piece of text a viewer writes itself, so the console passes its language
to the table viewer. For a delimited file the console shows a Table and Source switch above the frame, and the
source also stands in when the table cannot be drawn or no content domain is configured.

**Supply.** The `xlsx` package on the npm registry stopped at 0.18.5, which carries two published advisories
(prototype pollution, GHSA-4r6h-8v6p-xvw6; a regular-expression denial of service, GHSA-5pgg-2g8v-p4x9).
Fixed versions are published only as tarballs on the vendor's own host; 0.20.3 is the newest there. The
dependency is therefore that tarball, pinned by its integrity hash in the lockfile. No license scan covers web's
dependencies today; the tarball's license ships with the viewer build like every bundled package's (§9).
Three things follow from a URL tarball, and none is solved here: every install that is not filtered to another
package needs the vendor's host to be reachable; Dependabot does not follow it; and the workspace's minimum
release age does not apply to it. Until someone owns watching the vendor's releases and advisories, the check
is part of any change to the viewer packages (§11).

### 4.4 PPTX

| Candidate                      | License                          | Size (gzip)          | Result                                                                                                                                  |
| ------------------------------ | -------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **`@jvmr/pptx-to-html` 1.1.2** | MIT                              | 58 KB with DOMPurify | The same in every engine and at every pixel ratio; an arrow shape is distorted, chart labels are rounded, bold table text is lost       |
| pptxviewjs 1.1.9 (canvas)      | MIT                              | 326 KB with Chart.js | The agent-written deck is right on a desktop. At device pixel ratio 2.6 and 3 its chart collapses. Inherited placeholders are misplaced |
| pptx-viewer 0.2.2              | MIT                              | 29 KB                | Wrong fonts and chart axis; the Apache POI deck renders as blank slides                                                                 |
| pptx-preview 1.0.7             | ISC on npm, source not published | 424 KB with ECharts  | Reads zero slides from the pptxgenjs deck without an error; drops a text run on the Apache POI deck                                     |
| A PDF made by LibreOffice      | not in the browser               | none in the browser  | Both decks correct. Not taken (§6)                                                                                                      |

![Four ways to show the same deck on a desktop](artifact-file-preview-pptx.png)

No browser library reproduces a deck exactly, and each is a small project: 8 to 138 stars and one main author
each. pptx-preview's repository holds a README and examples but no source, which rules out auditing a parser
of untrusted files. The owner accepts an approximate preview for decks, so the question is which library is
the least bad, and that is `@jvmr/pptx-to-html` (F8):

- It is the only one whose output did not change with the engine or the pixel ratio. It emits HTML and SVG,
  which the browser scales, where pptxviewjs paints canvases and sizes them itself.
- Its faults are inaccuracies, not absences. Every slide and every text run of both decks is there; what is
  wrong is a shape's proportions, rounded chart labels, a lost bold, a title bolder than the file says.
- It is the smallest renderer that works, 58 KB with its sanitizer, and it has no other dependency than JSZip.
- Its text is real text, so a person can select and search it.

pptxviewjs draws the agent-written deck better on a desktop, but its charts collapse on a phone. That was
checked three ways: several slides on separate canvases, one slide on one canvas, and Chart.js pinned to pixel
ratio 1. The chart collapsed each time, in WebKit and in Chromium.

![The chosen renderer on two decks, and pptxviewjs on a phone](artifact-file-preview-pptx-fallback.png)

The library is young (first published 2025-08-15, 15 stars, one main author, last release 2026-09-03). It is
pinned to an exact version, runs only inside the viewer frame, and sits behind the viewer's own interface, so
replacing it later touches one file. The HTML it returns is sanitized before it is inserted, and the frame's
policy would stop a script in it regardless. Slides are inserted as they scroll into view.

As built, the viewer asks the library for no target size, so every slide comes back at the size the deck
declares, 4:3 decks included, and the page zooms the deck out to the frame. Each slide's HTML goes through DOMPurify and
then through the viewers' own filter, which unlinks every link (HTML or SVG, by `href` or `xlink:href`), removes
what loads or submits by itself (frames, objects, forms, image maps, media) and drops every picture address that
is not an inlined `data:` image. The library escapes the text and names it reads today; the filter is there for
the day it does not. A deck is counted and measured before it is parsed, as §5.2 says.

## 5. In the console

### 5.1 The approximate-preview notice

A DOCX or PPTX preview carries a bar above the frame, in the console's own page and not inside the frame:
"Approximate preview. Layout, fonts and charts may differ from the file.", with Download for the original
beside it. The share page shows the same bar, since it renders the same body.

PDF has no notice: it is the file. A table has none either: it does not claim to look like the workbook, and
it says so itself when it truncates.

### 5.2 Limits

| Entry           | Preview attempted up to                                   |
| --------------- | --------------------------------------------------------- |
| PDF with pdf.js | 50 MB                                                     |
| DOCX            | 20 MB                                                     |
| PPTX            | 30 MB and 300 slides                                      |
| XLSX, XLS, ODS  | 20 MB; 5,000 rows and 200 columns of each sheet are shown |
| CSV, TSV        | 10 MB; the same rows and columns                          |

Past a size limit the body says which limit and offers Download, and no parse starts. The PDF limit is what
the port's byte cache holds: a larger file would be fetched again for every range the viewer asks for.

A DOCX is a ZIP container, and a small one can inflate to gigabytes. Before any parse the viewer inflates
every entry through the browser's own stream and counts the bytes, trusting no size the container declares.
Past 200 MB, ten times the size limit, or 5,000 entries, it stops and reports a failed preview (§5.3). A browser
without `DecompressionStream` (before Safari 16.4 and Firefox 113) fails the same way and shows Download.

An XLSX or ODS workbook is measured the same way, to 200 MB and 20,000 entries; an XLS file is not a ZIP and
is bounded by its size alone.

A PPTX is measured to 300 MB and 20,000 entries, and that measurement is what bounds the parse. The 300-slide
limit is applied twice. Before the parse the viewer counts the parts named `ppt/slides/slideN.xml`, which stops
an ordinary oversized deck early; it is a shortcut, since a deck may name its slide parts anything and the
library follows `ppt/presentation.xml`. After the parse it counts the slides the library returned. These limits
spare a reader a heavy file. They are not a security boundary: the same origin already runs a publisher's own
HTML.

The count holds only if the parser reads the entries that were counted, and parsers are lenient, each in its
own way. JSZip walks directory records by their signatures and reads ones the end record's count leaves out.
SheetJS takes an entry's method from its local header where JSZip takes it from the directory, looks for the
end record from the last byte back, so an archive comment can hold a second one, takes sizes from a ZIP64
field wherever it finds one, and sizes a buffer from the size an entry states. Matching every parser rule by
rule does not end, so the viewer does not try. It reads the container its own strict way: one disk, no ZIP64,
a directory that runs from its declared offset exactly to the end record, as many records as that record
counts, and local headers that agree with the directory on the method and the compressed size. A container
that does not read that way is a failed preview. It inflates and counts the entries it read, and then writes
them again as a container of its own, with one directory, no extra fields, no comment and the sizes it
measured, and that container is what the parser is given. It refuses to write one larger than the file, which
only records that share one entry's bytes could cause. The parser never sees the file as it came, so it
can read nothing that was not counted. Documents written by Word, LibreOffice, Apache POI, docx and pptxgenjs
all pass the strict reading.

### 5.3 When a preview cannot be shown

| Case                                                                       | The body shows                                                   |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| The viewer reports a parse error, or a deck with zero slides               | Name, size and Download, with "This file could not be previewed" |
| The frame does not answer within 15 seconds                                | The same                                                         |
| The browser cannot route the content frame (no third-party service worker) | The same; a PDF opens in the browser's viewer when there is one  |
| The entry is over its limit                                                | Name, size and Download, with the limit                          |
| A format outside §4 (DOC, PPT, ODT, ODP, archives)                         | Name, size and Download, as today                                |

### 5.4 Tool guidance

The guide for `publishArtifact` says, and says no more than:

- Publish the original file: the DOCX, the PPTX, the XLSX, the CSV, the PDF.
- The console previews it. An Office file's preview is approximate.
- Download always gives the original.

It does not tell an agent to convert a document to PDF, and it does not offer PDF as the way to make a
document open (F12). This change ships first and alone (§10), so its wording is true before the viewers exist
and after: it says the console previews what it can.

### 5.5 Existing artifacts

Nothing is migrated, backfilled or republished (F11). A revision's stored entry is all a viewer reads, so every
retained revision, old or new, opens in the viewer for its type from the release that ships it.

## 6. Considered and not taken: PDF renditions

An earlier version of this design, accepted on 2026-11-30 and withdrawn on 2026-12-01, converted decks and
documents to PDF. It is recorded here so that it can be restored without being redesigned.

**What it was.** When the daemon published a PPTX or DOCX entry it ran LibreOffice headless in the session's
own environment (a child process on a self-hosted machine, a closed shim request inside a sandbox pod), with a
time limit, and added the PDF to the revision as one more file. An optional manifest field, `preview`, named
it, under a Control Plane feature of its own. The console opened that PDF in preference to the entry, with the
viewers of §4 as the fallback. Fetch and download left the PDF out. The managed sandbox image gained Impress,
Writer and fonts.

**What was measured.** LibreOffice 25.2 and Debian 12's 7.4.7 both converted the test decks and documents
correctly, placeholders inherited from a layout included, in 1.6 to 1.9 seconds each from a cold start. The
packages measured about 426 MB installed over what the sandbox base image has today: 331 MB for
`libreoffice-impress-nogui` and `libreoffice-writer-nogui`, 6 MB for `fonts-crosextra-carlito`,
`fonts-crosextra-caladea` and `fonts-dejavu-core`, and 89 MB for `fonts-noto-cjk`.

**Why not.** The owner accepts an approximate preview and does not want about 426 MB added to the image for an
exact one. Dropping it also removes a converter seam in the daemon, a new shim request, a manifest field, a
Control Plane check and an image dependency, and leaves artifacts published before the feature exactly as
well served as new ones.

**Restoring it** would add the manifest field and its feature, the converter, and one rule in the console: a
rendition, when a revision has one, is what opens. The PDF viewer of §4.1 would show it unchanged.

## 7. Security model

### 7.1 The threat

A document is untrusted: an agent steered by content it read may publish one, and so may a person who was sent
one. Its parser runs in the viewer's browser. The console keeps its sign-in state in `localStorage`
(artifacts.md §5.1), so a script injected through a parser bug on the console's origin could act as the signed-in
person. A public share page renders the same body for anyone holding the link.

Today the console avoids this by showing non-HTML entries only in inert forms (`img`, `object`, text) and
running everything else on the content domain. The viewers follow the second rule.

### 7.2 The viewer as a site on the revision's origin

A previewable entry opens in the frame an HTML entry opens in (artifacts.md §5.5): the shim on the revision's
own origin, its service worker, and a port to the console. Three things change.

1. **The port server also answers viewer files.** Beside the revision's manifest it holds a second, fixed
   table: the viewer bundle, under `/__ac/viewer/<build>/`. The console fetches those files from its own
   static assets and answers them over the port, as it answers manifest files from signed URLs.
2. **The worker asks the port for `/__ac/viewer/` paths.** It still leaves `/__ac/shim` and `/__ac/sw.js` to the
   network.
3. **The nested frame opens the viewer page**, `/__ac/viewer/<build>/index.html`, with the entry's path and
   kind. The viewer reads the file with a same-origin `fetch`, which the worker routes through the port like
   any other request, `Range` included.

Two details the browser check of §7.4 settled:

- **Every tab answers viewer files.** The worker asks whichever tab's port it holds, so a tab showing the
  revision as a site, or running an older build of the console, may be asked for a viewer file another tab
  needs. Every port server therefore answers them, reading the console's viewer manifest on demand, and looks
  again, at most once in 30 seconds, for a build newer than the one it knows.
- **The shim relays a viewer's state by what its frame shows.** The viewer page tells its shim `ready` or
  `failed`, and the shim passes that to the console only while its nested frame shows a viewer page. It cannot
  go by the message's `source`: WebKit names the shim's own window there. Only documents of the revision's
  origin can post with that origin, and a revision's own page is not a viewer page, so it cannot report one.

Consequences:

- The web service still answers only the shim and the worker on the content domain. A content address opened in
  its own tab is still its 404, viewer paths included, because the worker never answers a top-level navigation.
- Manifest paths under `__ac/` are already refused (artifacts.md §5.4), so a viewer path cannot collide with a
  file, and no path rule, Control Plane check or daemon check changes.
- One cached copy serves every artifact. The console fetches the bundle from its own origin, where the browser
  caches it; each revision origin receives it over the port. Serving the bundle from the web service on each
  revision origin would download it again for every revision, since each origin is a separate cache.
- A compromised viewer holds what a hostile HTML entry in the same revision would hold: that revision's files,
  and an origin with nothing else on it. A revision's own pages share the origin, but whoever wrote them wrote
  the document too.

### 7.3 The viewer's policy

HTML entries may load anything (D20). A viewer page has no reason to, so the worker adds this to every
response under `/__ac/viewer/`:

```
default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline';
img-src 'self' blob: data:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:;
base-uri 'none'; form-action 'none'; frame-ancestors 'self' <console origin>
```

Every response, not only the page: a worker takes its policy from its own script's response, and the pdf.js
worker is where a PDF is parsed.

A document that references a remote image, or a script that got past a parser or a sanitizer, cannot fetch
from anywhere but the revision's own origin. `wasm-unsafe-eval` is for pdf.js's image decoders;
`style-src 'unsafe-inline'` is for docx-preview and the slide renderer, which write the document's styles into
the page.

What remains: the nested frame may still navigate itself to another site and carry data in the address, as an
HTML entry can. The data within reach is the artifact's own content. The frame's sandbox keeps withholding top
navigation, popups and forms.

### 7.4 Checked in a browser

`scripts/artifact-content-domain-check/` runs web's own shim, worker and port server against a hostile
revision (artifacts.md §13.1). Step 1 added six viewer checks to it, V1 to V6, which open a PDF of that revision
in the pdf.js viewer; step 2 added V7 to V9 for DOCX, step 3 V10 to V13 for PPTX and step 4 V14 to V17 for
tables. In Chromium 159, Firefox 159 and WebKit 27.2, with the prototype worker and with web's own:

| Check                                                                                            | Result                   |
| ------------------------------------------------------------------------------------------------ | ------------------------ |
| V1 The viewer draws every page of the PDF on the revision origin                                 | Pass                     |
| V2 The page and its worker script carry the policy; a fetch and an image to another site         | Blocked                  |
| V2 A fetch to the console's origin, and reads of the console's address and its `localStorage`    | Blocked                  |
| V3 A viewer address opened in its own tab                                                        | 404                      |
| V4 A manifest path under `/__ac/viewer/`, and a viewer path of an unknown build                  | 404                      |
| V5 A revision's own page reporting a viewer state                                                | Ignored                  |
| V6 A file the viewer cannot read                                                                 | Failed                   |
| V7 The DOCX viewer lays the document out as pages, no wider than the frame                       | Pass                     |
| V8 A DOCX with a `javascript:` link, a link elsewhere, an HTML part, a remote image and VML      | Inert                    |
| V9 A DOCX of a few hundred kilobytes that inflates to 256 MB                                     | Failed                   |
| V10 The slide viewer draws a 12-slide deck to the frame's width, later slides as they near       | Pass                     |
| V11 A deck with markup in its text, a shape name and a font, a `javascript:` link, a picture     | Inert                    |
| V12 A deck with no slides                                                                        | Failed                   |
| V13 The slide filter on markup no renderer emits today: scripts, handlers, links, loaders        | Inert                    |
| V14 The table viewer draws a workbook's sheets, a merged cell, and says a 6,000-row sheet is cut | Pass                     |
| V15 A workbook and a CSV with markup, formula strings, a `javascript:` link, a whole-sheet range | Text                     |
| V16 A TSV splits on tabs alone; a CSV that begins `<table>` or `ID` stays the fields it is       | Pass                     |
| V17 A workbook that inflates to 256 MB, and one whose header and directory disagree              | Failed                   |
| V17 A workbook with a second directory in its comment, holding a 256 MB sheet                    | Shows the measured sheet |

In V8 every link is clicked: no script runs, no request leaves the revision origin and the frame stays on the
viewer page. With the viewer's own handling of links switched off, the same check fails, because the frame
follows the link.

V11 passes with the sanitizer bypassed too, because the library escapes everything that deck carries. V13 is
the check that holds the filter to account: it runs the viewer's own filter, bundled from source, on markup the
library does not emit today (inline handlers, scripts in HTML, SVG and MathML, `javascript:` and SVG `xlink:href`
links, an image map, a form, a frame, remote pictures by `src`, `srcset`, `poster` and `background`), clicks every
node that is left, and requires that nothing runs, the page stays where it is and no request reaches the other
host. Its first run failed on the SVG link and the image map, which the filter now removes.

Before step 1, a stand-in for the shim, worker and port ran pdf.js, docx-preview, a table and a slide renderer
on a revision origin under the same policy, in the same three engines, with the same results for V2. The slide
renderer in it was pptxviewjs, not the one chosen in §4.4, which step 3 adds to the checks.

### 7.5 Alternatives not taken

| Alternative                                             | Why not                                                                                                                                                                                     |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Parse on the console's origin                           | §7.1                                                                                                                                                                                        |
| A sandboxed `srcdoc` frame with an opaque origin        | No worker script, module import or ranged read without workarounds; the whole bundle and the whole file would be posted into the frame; a second isolation mechanism to maintain and attack |
| Serve viewer files from the web service on every origin | Widens D26, and no cache is shared between revision origins                                                                                                                                 |

### 7.6 Existing decisions this changes

Each step amends artifacts.md for what it ships.

| Where in artifacts.md | Today                                                                                | With this design                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| §1 non-goals          | "Faithful rendering of office documents (see §9 for the alternative)"                | Still a non-goal. Reworded: previews are offered; a DOCX or PPTX preview is approximate and says so                                             |
| D15                   | "The first version adds no rendering library (§9)"                                   | Superseded: previews use the libraries named here, loaded only inside the content frame                                                         |
| D26                   | The web service "answers only the shim and its service worker" on the content domain | Unchanged. Added: viewer files reach a revision origin over its port                                                                            |
| §5.4                  | "Paths under `__ac/` are reserved for the shim"                                      | Reserved for the shim and the console's viewers                                                                                                 |
| §5.5, first paragraph | Non-HTML entries render in the console from bytes it fetched                         | Images, Markdown, source, and PDF where the browser has a viewer still do; office files, tables, and PDF elsewhere render on the content domain |
| §5.5 step 3           | "The worker leaves `/__ac/` paths to the network"                                    | It leaves the shim and its own script to the network, and asks the port for `/__ac/viewer/`                                                     |
| §5.5 step 4           | The console "answers only paths in that revision's manifest"                         | The manifest's paths, and the viewer files the console ships                                                                                    |
| §5.5, policy          | "`frame-ancestors` is the only policy the worker adds"                               | True of the revision's own pages; viewer navigations also carry §7.3's policy                                                                   |
| §9 table              | PDF: the browser's viewer. CSV: source. DOCX, PPTX, XLSX: download                   | §4 of this document                                                                                                                             |
| §9, office documents  | "The agent sets a PDF as the entry and includes the DOCX original"                   | Replaced: the original is the entry and previews approximately                                                                                  |
| §9, mobile            | "PDF.js can replace the native viewer later"                                         | Done by F6                                                                                                                                      |
| §11.6 card icons      | Page, document, image, PDF, code, other                                              | Adds spreadsheet and slides; DOCX joins document                                                                                                |
| §13.1 hostile checks  | H1 to H11                                                                            | Adds the viewer checks of §11                                                                                                                   |

The manifest, the publish, fetch and download rules, and §12 of artifacts.md do not change: artifacts already
require a content domain, so the viewers add no deployment requirement.

## 8. Size, loading and phones

| Loaded when a person opens   | Bytes (gzip)                                                  |
| ---------------------------- | ------------------------------------------------------------- |
| Any previewable entry        | The viewer page and its loader: a few kilobytes               |
| A PDF, where pdf.js shows it | 136 KB, and a 379 KB worker                                   |
| A DOCX                       | 51 KB                                                         |
| A PPTX                       | 58 KB                                                         |
| A workbook or a CSV          | 161 KB                                                        |
| Anything else                | Nothing new: the viewers are not part of the console's bundle |

- **Build.** The viewers are a small source tree in the web package with a bundler step of its own that writes
  hashed files into the console's static assets, with a list the port server reads. They never pass through
  the console's application build. A check in Next 16.4.6 with Turbopack showed that pdf.js with its worker,
  docx-preview, SheetJS and `@jvmr/pptx-to-html` also build and run as dynamically imported client code, so
  that route stays open, but the frame needs standalone files either way.
- **Phones.** The viewer page fits its content to the frame: PDF pages to the width, DOCX pages and slides
  scaled down, tables scrolling under sticky headers. Canvases are drawn only near the viewport.
- **Text.** The few strings a viewer shows ("Showing the first 5,000 rows") come from the console's messages,
  passed in when the frame opens, in English and Chinese. The approximate-preview notice is the console's own.

## 9. Changes by module

| Module                                   | Change                                                                                                                                                                                                                                        |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web`: `lib/artifact.ts`                 | Kinds for spreadsheet and slides; DOCX as a document; CSV and TSV as spreadsheets                                                                                                                                                             |
| `web`: `components/console/artifact/`    | `ArtifactBody` routes previewable kinds to the content frame; the frame logic of `ArtifactSite` is shared; card icons; the approximate, over-limit and failed-preview notices                                                                 |
| `web`: `lib/artifact-content/`           | `port-server.ts` answers the viewer table; `worker.ts` routes `/__ac/viewer/` to the port and adds §7.3's policy; `shim.ts` opens a viewer page and relays its state; `content-host.ts` is untouched                                          |
| `web`: a new viewer source tree          | The page, its loader, and the PDF, DOCX, slide and table viewers; the build step, which ships each bundled package's license beside the bundle; dependencies `pdfjs-dist`, `docx-preview`, `jszip`, `@jvmr/pptx-to-html`, `dompurify`, `xlsx` |
| `web`: messages                          | `en.json` and `zh-CN.json`                                                                                                                                                                                                                    |
| `control-plane`: `artifacts/kind.ts`     | The mirror of the console's kinds, which the Artifacts page's type filter uses                                                                                                                                                                |
| `daemon`: `mcp/ops/tool-guide.ts`        | The guidance of §5.4                                                                                                                                                                                                                          |
| `scripts/artifact-content-domain-check/` | The viewer checks of §11                                                                                                                                                                                                                      |
| `.oss-scanner/threat_model.md`           | The viewer origin and its invariants                                                                                                                                                                                                          |
| `docs/designs/artifacts.md`              | The amendments of §7.6                                                                                                                                                                                                                        |

The protocol, the relay, the publish path and every image are untouched. No message body, update stream or
file byte reaches the Control Plane.

## 10. Rollout

Each step is one pull request that ships on its own. There is no feature switch (F16): a step merges, deploys
to the test environment, and is checked there in a browser against its acceptance before the next one starts.

| Step | Scope                                                                                                                                                                                         | Unlocks                | Estimate    |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ----------- |
| 0    | The publish tool's guidance (§5.4)                                                                                                                                                            | Agents stop converting | Half a day  |
| 1    | The viewer frame: the port server's viewer table, the worker's route and policy, the viewer build, the hostile checks, the threat-model entry, the failure path. First viewer: pdf.js, per F6 | PDF on phones          | 5 to 6 days |
| 2    | DOCX with docx-preview; DOCX as a document kind; the approximate notice; its limit                                                                                                            | DOCX previews          | 2 days      |
| 3    | PPTX with `@jvmr/pptx-to-html`: the slide viewer, sanitizing, lazy slides, the slides kind in web and the Control Plane, its limits                                                           | PPTX previews          | 3 days      |
| 4    | The table viewer for XLSX, XLS and ODS; the spreadsheet kind in web and the Control Plane; CSV and TSV with the source switch; the pinned SheetJS tarball                                     | XLSX and CSV previews  | 3 to 4 days |

The steps come to 13.5 to 15.5 working days, about three weeks for one person. Steps 2, 3 and 4 need only step 1
and are taken in that order.

## 11. Test plan

- **Unit.** Kind classification in web and its Control Plane mirror; the port server's viewer table and its
  precedence over the manifest; the worker's routing of `/__ac/` paths and the policy on viewer navigations;
  the choice between the browser's PDF viewer and pdf.js; each limit.
- **Rendering fixtures.** The corpus of §3, kept in the repository: for each file, the viewer finishes, draws
  the expected number of pages, slides or sheets, and shows marker text and values.
- **Hostile fixtures,** each of which must leave the frame's network silent and the console untouched: a DOCX
  with a remote image and a `javascript:` hyperlink; a deck whose text and shape names carry markup; a workbook
  with markup in shared strings and an oversized declared range; a CSV with formula-injection strings; a
  compressed-size bomb in each container format; a PDF with JavaScript actions and an embedded file.
- **Frame checks,** added to H1 to H11 in both modes of the content-domain check: a viewer page cannot fetch
  another site or the console; a viewer address in its own tab is a 404; a revision file cannot shadow a viewer
  path; a revision's own page cannot replace a viewer file.
- **Failure.** A file the viewer cannot read shows Download; a frame that never answers shows Download within
  its time limit; an over-limit entry shows its notice and never starts a parse.
- **Engines.** Chromium, Firefox and WebKit, by hand: no workflow runs `scripts/artifact-content-domain-check/`,
  and the unit tests stand in for DOMPurify, which needs a browser's parser. A version bump of a viewer package
  (`pdfjs-dist`, `docx-preview`, `jszip`, `@jvmr/pptx-to-html`, `dompurify`, `xlsx`) therefore carries a run of
  the check in the three engines, recorded on the pull request, until a workflow runs it.
- **On the test environment, after each step merges** (F16): an agent publishes an entry of the step's type,
  and the entry is opened in a browser in the dock, on the standalone page, on a share page and at phone
  width, with a screenshot of each kept on the tracking issue. An artifact published before the step is opened
  too (F11).
- **Real devices.** One manual pass on Safari for macOS and iOS and on Chrome for Android, since the emulated
  engines differ from them (§13).

## 12. Settled decisions

Nothing is open.

**2026-12-01,** the owner's review of the whole design. These replace what 2026-11-30 said where the two
differ:

| Subject            | Decision                                                                                                                      |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Scope              | Read-only previews of artifact entries only; session files and `shareFile` cards stay out (F2)                                |
| Conversion         | None. No LibreOffice, no renditions, no manifest field, no converter in the daemon or the shim, no image change (F10, §6)     |
| PPTX               | `@jvmr/pptx-to-html` is the only preview, labelled approximate, with no further comparison of libraries (F8)                  |
| DOCX               | docx-preview, labelled approximate (F7)                                                                                       |
| PDF                | The browser's viewer on a desktop that has one; pdf.js otherwise, the phone layout included (F6)                              |
| Tables             | SheetJS into a read-only table for XLSX, XLS, ODS, CSV and TSV; no charts, font colors or borders, accepted (F9)              |
| Existing artifacts | Nothing is backfilled (F11)                                                                                                   |
| Tool guidance      | Publish the original; the console previews it, Office files approximately; Download gives the original; no steer to PDF (F12) |
| Release            | No feature switch; each step is checked on the test environment in a browser after it merges (F16)                            |
| Order              | Tool guidance, then the viewer frame with pdf.js, then DOCX, then PPTX, then tables (§10)                                     |

**2026-11-30,** still standing:

| Subject                 | Decision                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- |
| Where a document parses | On the revision's content origin, with viewer files over the port and a policy on viewer pages (F3, F4, F5) |
| SheetJS supply          | The vendor's tarball pinned by integrity; its license ships with the viewer build (§4.3)                    |
| Limits                  | As written in §5.2 (F13)                                                                                    |
| Kinds                   | Spreadsheet and slides added, DOCX a document, CSV a spreadsheet, which changes the list filter (§9)        |
| Other formats           | XLS and ODS preview as tables. DOC, PPT, ODT and ODP are not in this version                                |
| The approximate notice  | On docx-preview as well as on the slide renderer (§5.1)                                                     |

**2026-11-30, withdrawn on 2026-12-01:** the daemon converting PPTX and DOCX to PDF when it publishes;
LibreOffice and fonts in the managed sandbox image; a rendition opening in preference to the entry; the
optional `preview` argument of the publish tool. §6 keeps what was learned.

## 13. What the measurements do not cover

- **Real phones.** The emulated mobile browsers were desktop engines with a phone's viewport, pixel ratio and
  touch input. Neither has a PDF plugin, so the left panel of the PDF figure shows a browser without one, not
  a measurement of Safari on iOS or Chrome on Android. Playwright's WebKit is the Linux port, not Safari.
- **Safari itself.** §7.4 ran web's own shim and worker in Playwright's WebKit, which is not Safari.
- **Large and unusual files.** The biggest inputs were a 40-page PDF, a 3-slide deck and a 2,000-row sheet.
  The limits were decided without files at the limit, which the tests of each step add.
- **Decks at the limit, measured in step 3.** The slide library reads the layout and master again for every
  slide, renders every slide before the first is shown, and inlines each picture into every slide that shows
  it. Decks written by pptxgenjs, each with a 200 KB picture on the master, in Chromium 159 at a phone's
  viewport on a desktop machine, to the moment the viewer reports ready:

  | Deck                                  | Full speed   | CPU slowed four times | Heap when ready |
  | ------------------------------------- | ------------ | --------------------- | --------------- |
  | 300 slides, 2.1 MB                    | 3.5 s        | 14.5 to 14.9 s        | 90 to 190 MB    |
  | 100 slides, 9.7 MB, one picture each  | 2.3 s        | 8.3 to 8.6 s          | 55 to 170 MB    |
  | 300 slides, 28.7 MB, one picture each | 5.6 to 5.9 s | 21.5 to 22.4 s        | 330 to 470 MB   |

  The times repeat between runs; the heap is one reading at the moment the viewer reports ready and moves with
  garbage collection, so it is given as the range seen over the runs of steps 3 and 4. Since step 4 the guard
  hands the library a container it rewrote, which is a second copy of the file in memory. A 300-slide, 27 MB
  deck written by python-pptx, opened on the test environment's share page at a phone's viewport, was ready in
  6.9 to 7.4 seconds holding 330 to 440 MB, and with the CPU slowed four times fell back to Download at 17
  seconds.

  On a slow phone a deck near the limit therefore passes the 15 second deadline of §5.3 and shows Download,
  which is the intended failure. The heap is the open risk: nothing in the viewer can bound what the library
  holds while it parses, and a phone may close the tab before the deadline. Whether to lower the limits of §5.2
  (100 slides and 10 MB stays under 9 seconds and 170 MB here) is the owner's call; no real phone was measured.

- **Tables at the limit, measured in step 4.** In the same setup, a 19.5 MB workbook of 135,000 rows and eight
  columns is ready in 2.5 seconds, 7.9 to 8.2 with the CPU slowed four times, and holds 78 MB afterwards; a
  9.8 MB CSV of 107,000 rows in 0.9 and 2.1 seconds, holding 43 MB. Reading stops one row past the limit, so
  the cost is inflating the sheet, not building it.

- **The files agents will really publish.** python-docx, python-pptx and openpyxl output was not in the corpus;
  it joins the fixtures in the step that adds each viewer.
- **The slide renderer's range.** It was tried on two decks. Animations, embedded video, SmartArt and grouped
  shapes were not in them, and by decision no further comparison of libraries is made.
