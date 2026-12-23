# e2e fixtures

Two different things live here, and the split is worth keeping in mind.

- **Committed binary fixtures** — files the specs open through the app's real
  `File > Open` path. Fixtures are generated locally or committed with their
  source and license recorded below; tests do not download them at run time.
- **`extended-test.ts`** — the `test` object every spec imports, which carries the
  suite-wide E2E fixtures described below.

## `extended-test.ts`

Every spec imports `test` (and `expect`, and the types) from here rather than from
`@playwright/test`. The module re-exports everything Playwright exports and adds five `auto`
fixtures. `analyticsNetworkStub` fulfills Google Tag Manager requests locally so an offline runner
can still enforce the strict console check without depending on analytics availability.
`workspaceStartup` seeds a clean default-document startup; `consolePolice` attaches before the test
body and asserts after it, so a console error or page error not covered by `ACCEPTED_CONSOLE_ERRORS`
fails the test. `pinnedTheme` seeds `localStorage.theme` so pixel oracles keep the light backdrop
they are calibrated for under the app's dark default. `firstUseTourSuppressed` keeps the onboarding
tour out of unrelated scenarios; the dedicated tour test releases that fixture explicitly.

They exist because the alternative was one opt-in point per spec per check. A helper each spec calls
by hand is opt-in, and every one of those points is a chance to forget; an `auto` fixture is
opt-out, which is
the property that matters for a check whose whole value is that nobody can forget it. Playwright
has no global listener hook — `globalSetup` runs in another process with no `page` — so a fixture
is the only mechanism that can be universal.

The file is named `extended-test.ts`, not `extended.test.ts`, on purpose. Playwright's default
`testMatch` requires a literal `.test.ts` suffix, and a file matching it is collected as a suite
of its own and fails the run with "no tests found".

## `split-half-red-blue.png`

64x64 RGBA, 181 bytes, two solid halves and no anti-aliased edge, so a spec can
assert exact RGB values instead of sampling a colour and hoping:

| columns           | rgba             | hex       |
| ----------------- | ---------------- | --------- |
| `x` in `[0, 31]`  | `255, 0, 0, 255` | `#ff0000` |
| `x` in `[32, 63]` | `0, 0, 255, 255` | `#0000ff` |

`sha256 9d9971fa54d212310f547f20454ea2642fcd341241924a9eaa468e196c6b809a`

The split is at column 32 of 64, so the colour change sits at exactly 0.5 of the
document's width. `e2e/file-roundtrip.spec.ts` measures it there
(`measureFixtureSplit`).

### Regenerate

```bash
node e2e/fixtures/generate-split-half-png.js
```

The generator writes the 16,384 raw RGBA bytes itself — no input image — and
encodes them with `sharp`, which the e2e helpers already depend on. It is
deterministic: `png({ compressionLevel: 9, palette: false })` on a fixed pixel
buffer, so a rerun reproduces the same file and the sha256 above.

### Verify without running anything

The generator's own comment records the pixel rule, and it is two lines of
arithmetic: 64 rows of 64 pixels, red for `x < 32` and blue for `x >= 32`, alpha
255 everywhere. To confirm the committed file actually matches that rule:

```bash
node -e "
const sharp=require('sharp');
sharp('e2e/fixtures/split-half-red-blue.png').ensureAlpha().raw().toBuffer({resolveWithObject:true})
 .then(({data,info})=>{
   let bad=0;
   for(let y=0;y<info.height;y++)for(let x=0;x<info.width;x++){
     const i=(y*info.width+x)*4;
     const want=x<32?[255,0,0,255]:[0,0,255,255];
     if(data[i]!==want[0]||data[i+1]!==want[1]||data[i+2]!==want[2]||data[i+3]!==want[3])bad++;
   }
   console.log(info.width+'x'+info.height, 'mismatching pixels:', bad);
 });
"
```

It must print `64x64 mismatching pixels: 0`.

## `transparent-two-frame.gif`

745 bytes, generated locally with the existing `gifenc` dependency at 64x64. Frame one has
four solid-color quadrants with four asymmetric transparent pixels; frame two
has a green-and-magenta checker pattern. Its long first-frame delay keeps the
browser's initial decoded frame deterministic while the importer snapshots it.
`e2e/file-roundtrip.spec.ts` compares the imported pixels with the old data-URL
decode path, then checks that the imported raster remains intact after its Blob
URL has been revoked.

The first-frame quadrant colors are red, blue, green, and yellow from
top-left to bottom-right. Transparent pixels are at `(5,7)`, `(42,11)`,
`(23,51)`, and `(55,38)`. The generator and E2E test independently encode
these exact pixels. Its SHA-256 is
`6ece5e240b5f4f4ec7c6783177c9c79d024bb016a70634f7e5b87f8096735112`.

### Regenerate

```bash
node e2e/fixtures/generate-transparent-two-frame-gif.mjs
```

The generator writes both indexed frames and the transparent palette entry
directly. It downloads no input and does not rely on an external image editor.
The signature, dimensions and two frame blocks are pinned by
`image-load-save-utils.signatures.test.ts`; browser import pixels are checked by
`e2e/file-roundtrip.spec.ts`.

## `landscape-photo.jpg`

960 × 640 JPEG photograph by Wendelin Jacober, sourced from [Wikimedia
Commons](<https://commons.wikimedia.org/wiki/File:Landscape_Portrait_(Creative_Commons_).jpg>)
and released under [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).
It is used by `photoshop-photo-workflow.spec.ts` for import, crop, Spot Healing,
history, and PNG export coverage. The fixture is checked into the repository so
the E2E run is deterministic and does not depend on network access.

`sha256 b22b6cdeb8425f0c2f2f19b54e521361638c6a0093c9ee7948f3cc165cae7ca4`

## Staged photo lifecycle qualification (PEWORK-1250)

The lifecycle spec resizes the licensed landscape photograph above with Sharp,
checks its source checksum, and records the generated JPEG checksum and decoded
dimensions. The enlargement provides photographic variation for a deterministic
lifecycle test. It does not reproduce the detail of a native 24 MP photograph.

Run the independent stages through the normal browser wrapper.

    PH_PHOTO_LIFECYCLE_STAGE=poc npm run test:e2e -- e2e/photo-lifecycle.spec.ts --project="Google Chrome"
    PH_PHOTO_LIFECYCLE_STAGE=initial npm run test:e2e -- e2e/photo-lifecycle.spec.ts --project="Google Chrome"

The POC uses 4000 x 3000 pixels. Initial uses 6000 x 4000 pixels and five
edit, history, layer and export cycles. Both reopen the export and then open a
different document. Small controls exercise the same paths with low resource
cost. The spec writes a JSON receipt alongside the test artifacts. It records
the actual source revision, dirty state, browser, platform, sample coordinates,
generated image checksum and history depth.

These runs are uncapped until the aggregate browser memory enforcement is
connected. They provide no aggregate peak measurement or capped qualification.
Use the separate small failure-injection tests in layer-materialization-peak
and merge-raster-peak for allocation and cleanup behavior. Capped Linux and
Windows qualification requires the corresponding supervisor's effective-limit,
peak and event receipts for the exact revision. macOS remains exempt.
