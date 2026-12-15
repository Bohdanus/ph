# Export format decisions: TIFF 32-bit float, BigTIFF, alpha, CMYK, JPEG XL

- Work item: PEWORK-160 (PH-31-S04), parent PEWORK-115 (PH-31). Related: PEWORK-96 (PNG16 then TIFF16 export), PEWORK-126 (PNG16/TIFF16 decode), PEWORK-121 (ICC soft-proofing), PEWORK-122 (AVIF), PEWORK-128 (HDR or gain-map format).
- Status: Decision document, written 2026-12-13. Nothing here changes the app, and no format is added to the Save dialog.
- Not in this checkout: text13 (the spec the ticket cites, `ExportFormatSpec`), so the format list below is the ticket's own.
- Method: the TIFF 6.0 text was read from the ITU PDF; reader behaviour was measured on 14 generated files on one Mac (appendix). Anything not read or measured is labelled **not verified** and is listed again in the last section.

## Verdicts

| Format                           | Verdict              | Why, in one line                                                                                                                                                                                          | Licence                                                                            | Owner or blocker                                                                                                                                            |
| -------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PNG16                            | Build now            | Not decided here; the ticket assigns it to PEWORK-96.                                                                                                                                                     | n/a                                                                                | PEWORK-96                                                                                                                                                   |
| TIFF16 (RGB or RGBA)             | Build now            | Four readers decode the same 16-bit Deflate + Predictor 2 file identically (below).                                                                                                                       | `utif` 3.1.0 is MIT; `pako` is (MIT AND Zlib) per npm for 3.0.3, 2.1.0 not checked | PEWORK-96, with the settings in decision 1                                                                                                                  |
| TIFF 32-bit float                | Defer                | Two readers decode it exactly, but UTIF 3.1.0, the library behind the app's TIFF opening, cannot, Adobe's behaviour is unverified, and whole-buffer Deflate costs 1.6 to 1.7 times the raster again.      | no encoder chosen                                                                  | Blocker: a human test in Photoshop and Lightroom, and a product decision that a scene-referred float document exists (PEWORK-126 covers 16-bit decode only) |
| BigTIFF                          | Reject for now       | No document the app can create reaches the classic 4 GiB limit when flattened, and UTIF 3.1.0, the library behind the app's TIFF opening, cannot read BigTIFF (the app's own wrapper was not run on one). | libtiff licence not read here                                                      | Revisit if the document limit passes 268 million pixels at 16 bytes per pixel, or layered TIFF is wanted                                                    |
| Associated (premultiplied) alpha | Do not default to it | Write unassociated alpha, `ExtraSamples` 2, which is what the app already does. Offer 1 only on request, never for float.                                                                                 | n/a                                                                                | Existing behaviour; no card                                                                                                                                 |
| CMYK TIFF                        | Defer                | Separated TIFF is for prepress, needs a colour-management engine that has not been measured, and the ICC work belongs to PEWORK-121.                                                                      | Little CMS is MIT; `lcms-wasm` 1.0.5 is MIT                                        | Blocker: PEWORK-121, then a measured prototype of `lcms-wasm`                                                                                               |
| JPEG XL                          | Defer                | No 16-bit or float encode is documented for the browser package; the rule in the ticket is to defer unless a 16-bit encode from tiles is proven.                                                          | libjxl is BSD-3-Clause with a patent grant; `@jsquash/jxl` 1.3.0 is Apache-2.0     | Blocker: a proven 16-bit encode inside the memory budget                                                                                                    |
| AVIF                             | Not decided here     | Owned by PEWORK-122.                                                                                                                                                                                      | not read here                                                                      | PEWORK-122                                                                                                                                                  |
| JPEG Ultra HDR                   | Not decided here     | Owned by PEWORK-128.                                                                                                                                                                                      | not read here                                                                      | PEWORK-128                                                                                                                                                  |

## Decisions

**1. TIFF16 settings, for PEWORK-96.** Write `Compression` 8 (Deflate), `Predictor` 2, `SampleFormat` 1, `BitsPerSample` 16 for every sample, `ExtraSamples` 2 when there is alpha, and many strips, not one. The spec asks for strips of about 8 KB of uncompressed data and says one strip "is not recommended"; the same spec says each strip has a location independent of the others, which is what lets an encoder compress and write one strip at a time. The 16-bit files in the matrix read back to the same pixels in libtiff 4.7.0, libtiff 4.7.2, macOS ImageIO and UTIF 3.1.0. TIFF 6.0 itself defines only `Predictor` 1 and 2 and says the field was then used only with LZW, and it does not define `Compression` 8 at all; the readers above accept the combination anyway, but that is measured behaviour, not a promise of the 1992 text.

**2. Unassociated alpha is the default.** TIFF 6.0 defines `ExtraSamples` 0 (unspecified), 1 (associated, colour premultiplied) and 2 (unassociated), says associated alpha has exactly one extra sample, and says extra samples are stored last. The app's encoder already writes 2 (`encodeTiff` in `src/contexts/tiff-utils.ts` passes `t338: [2]`, with a comment explaining the dark halo that value 1 caused), and its decoder already un-premultiplies tag 1 for 8-bit and for 16-bit RGBA. The matrix adds one thing the code does not show: with 16-bit RGBA, libtiff 4.7.0, libtiff 4.7.2 and ImageIO all un-premultiply a tag 1 file, so a writer that stores straight colour and says 1 produces a lighter image in each of them (blue 101 to 103 against 51 in the test pixel). With 32-bit float RGBA, libtiff 4.7.2 un-premultiplies tag 1 (0.667 against 0.333), but ImageIO produced the same pixel for tag 1 and tag 2. Two readers disagreeing is the reason float must not offer tag 1.

**3. TIFF 32-bit float is deferred, with the exact file shape recorded.** If it is built: `SampleFormat` 3, `BitsPerSample` 32, `Compression` 8, `Predictor` 3, `ExtraSamples` 2. The matrix shows libtiff 4.7.2 returning the stored values exactly (4.0, 2.5, 0.0 in the test pixel, so values above 1.0 survive) and identical rasters for uncompressed, Deflate, Deflate + Predictor 3 and BigTIFF + Predictor 3; ImageIO decodes all of them. Against that: UTIF 3.1.0, the library behind the app's TIFF opening, undoes only `Predictor` 2 (its source tests `img["t317"][0]==2`) and has no float conversion, so its `toRGBA8` returned wrong pixels for float files (its source never reads the `SampleFormat` tag). Pillow 11.3.0 refused every three- and four-sample float file; its TIFF plugin's mode table has float entries only for single-sample 32-bit images, so that is a Pillow limit. Photoshop and Lightroom were not tested (see the last section). The spec requires a baseline reader that cannot handle a `SampleFormat` other than 1 to stop gracefully, so older tools may refuse these files rather than misread them.

**4. BigTIFF is not needed yet.** Classic TIFF uses 32-bit offsets and is limited to 4 gigabytes, that is 2^32 bytes (libtiff's BigTIFF page). The app's largest creatable document is 100 million pixels (`MAX_CREATABLE_DOCUMENT_PIXELS`), and its TIFF budget `MAX_TIFF_BYTES` is exactly 16 bytes per pixel at that size, which is RGBA 32-bit float: 1.6 GB, 37% of the classic limit. The first raster that overflows is 268,435,456 pixels at 16 bytes per pixel (RGBA float) or 536,870,912 at 8 bytes (RGBA 16-bit). The BigTIFF header uses version 43, an 8-byte offset size, and new field types LONG8 (16), SLONG8 (17) and IFD8 (18). In the matrix, libtiff 4.7.0, libtiff 4.7.2 and ImageIO read the 16-bit BigTIFF files, and libtiff 4.7.2 and ImageIO also read the BigTIFF + Predictor 3 float file; UTIF 3.1.0 does not (it reported no dimensions for the uncompressed file and threw `Invalid typed array length: 65537` for the Deflate one), so an app that opens TIFF through UTIF would very likely not open a BigTIFF file it had exported; its own wrapper was not run on one.

**5. CMYK TIFF is deferred.** TIFF 6.0 section 16 uses `PhotometricInterpretation` 5, one sample per ink, `InkSet` 1 for CMYK, `NumberOfInks`, and recommends 8-bit components "for now"; it also says separated images "should not be used for general image data interchange" and are for prepress where the press and paper are known. The ICC profile tag (34675) is not in TIFF 6.0 (the Library of Congress format page says it came from TIFF/IT and TIFF/EP). In the matrix, libtiff read the 8-bit CMYK files and libvips applied the embedded ICC profile (the converted pixel changed from 17,40,89 to 26,43,79 when the profile was present). ImageIO gave the same pixel with and without it, but the profile I embedded was macOS's own Generic CMYK profile, so that result does not show whether ImageIO honours embedded profiles. A browser export needs a CMS in WebAssembly: `lcms-wasm` 1.0.5 is MIT and 578,677 bytes unpacked (npm metadata), while `@imagemagick/magick-wasm` 0.0.47 is 32.8 MB unpacked, which rules it out. Whether `lcms-wasm` transforms CMYK ICC profiles, and at what speed and memory, is **not verified**: I did not install it.

**6. JPEG XL is deferred.** `@jsquash/jxl` 1.3.0 (Apache-2.0, 5,848,914 bytes unpacked, last published 2025-07-12) encodes from `ImageData`, which is 8-bit RGBA; its README documents only the `lossless` option; threads need the cross-origin isolation headers `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. libjxl is BSD-3-Clause with an extra patent grant, and has a documented Emscripten build (`doc/building_wasm.md`), but that page does not say which artifacts include the encoder or whether 16-bit or float input is supported. For decoding, caniuse and MDN (as read by a research agent) give Chrome 155, Firefox 158 and Safari 17 (partial); I found no source for a browser encoding JPEG XL natively. The ticket's rule applies: defer until a 16-bit encode from tiles is proven within the memory budget.

## Memory and time

The numbers below are for the encoder step only: `pako` 2.1.0 (the Deflate the app already ships), Node v24.15.0, level 6, whole buffer, on a 4000 by 3000 RGBA image of a smooth gradient with a little noise. Each case ran in its own process. The machine was loaded (load average about 20, a full test suite running), so the times are an order of magnitude only; the memory figures are the useful column.

| Raster      | Predictor | Raster size | Deflated      | Filter | Deflate | Peak RSS | RSS before filter |
| ----------- | --------- | ----------- | ------------- | ------ | ------- | -------- | ----------------- |
| RGBA 16-bit | none      | 92 MiB      | 86 MiB (94%)  | 0 ms   | 4.2 s   | 323 MiB  | 144 MiB           |
| RGBA 16-bit | 2         | 92 MiB      | 50 MiB (55%)  | 52 ms  | 10.7 s  | 249 MiB  | 144 MiB           |
| RGBA float  | none      | 183 MiB     | 154 MiB (84%) | 0 ms   | 9.2 s   | 554 MiB  | 235 MiB           |
| RGBA float  | 3         | 183 MiB     | 93 MiB (51%)  | 393 ms | 5.6 s   | 521 MiB  | 235 MiB           |

Peak memory above the pre-filter level was 1.1 to 2.0 times the raster size. Scaled linearly to the 100-million-pixel limit (an estimate, not a measurement), RGBA 16-bit is 763 MiB of raster and RGBA float is 1.49 GiB, so a whole-buffer float encode would hold about 4 GiB in one tab. That is the reason decision 3 stops at "defer", and the reason PEWORK-96 must compress strip by strip: the ticket's own warning is not to promise strip streaming where the encoder allocates a full frame, and `UTIF.encodeImage` does allocate one (it writes the whole uncompressed file with the raster at offset 1000). Chunked use of `pako.Deflate` was not tested. The compression ratios come from synthetic data and say nothing about photographs; they only show that both predictors help on smooth data.

## Reader matrix (14 files, 4 by 3 pixels)

Readers, each by name and version: **libtiff 4.7.0** through Pillow 11.3.0; **libtiff 4.7.2** through sharp 0.35.5 (libvips 8.18.7); **macOS ImageIO** through `sips` 316 on macOS 27.2.1; **UTIF 3.1.0** called directly (`UTIF.decode`, `decodeImage`, `toRGBA8`), without the app's `tiff-utils.ts` checks.

| Variant                                                        | libtiff 4.7.0                                    | libtiff 4.7.2                                   | ImageIO                         | UTIF 3.1.0                                   |
| -------------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------- | ------------------------------- | -------------------------------------------- |
| 16-bit RGB, uncompressed                                       | reads                                            | reads                                           | reads                           | reads, same pixels                           |
| 16-bit RGB, Deflate + Predictor 2                              | reads                                            | reads                                           | reads                           | reads, same pixels                           |
| 16-bit RGBA, `ExtraSamples` 1                                  | reads, un-premultiplies                          | reads, un-premultiplies                         | reads, un-premultiplies         | reads, ignores the tag                       |
| 16-bit RGBA, `ExtraSamples` 2                                  | reads                                            | reads                                           | reads                           | reads                                        |
| BigTIFF 16-bit RGB, uncompressed and Deflate + Predictor 2     | reads                                            | reads                                           | reads                           | fails or returns no dimensions               |
| 32-bit float RGB, uncompressed, Deflate, Deflate + Predictor 3 | cannot open (Pillow has no 3-channel float mode) | reads, exact values, identical across the three | reads                           | parses, wrong pixels; Predictor 3 not undone |
| BigTIFF float RGB, Deflate + Predictor 3                       | cannot open                                      | reads, identical to classic                     | reads                           | no dimensions                                |
| 32-bit float RGBA, `ExtraSamples` 1 and 2                      | cannot open                                      | reads; tag 1 un-premultiplied                   | reads; same pixel for both tags | parses, wrong pixels                         |
| 8-bit CMYK, with and without ICC                               | reads, mode CMYK                                 | reads; applies the embedded profile             | reads                           | converts to a wrong pixel with alpha 0       |

The raw numbers behind each cell are produced by the scripts in the appendix.

## Review

A free model (Solar Mini 4.5) checked the text against the raw evidence in three slices: the verdicts with decisions 1 and 2, decisions 3 and 4 with the matrix, and decisions 5 and 6 with the memory table. Two copies carried a planted error (BigTIFF version 42 instead of 43, and a deflated size of 15% instead of 51%); both were found. On the real text it reported 12 findings. Four changed the document: "the app's decoder cannot read BigTIFF" became a statement about UTIF, with the app's own wrapper marked as not run; "both libtiff versions read BigTIFF + Predictor 3" was narrowed to the version that can open float files; Pillow's refusal of float files now names its cause (checked in Pillow's mode table); and the 4 GB limit is stated as 2^32 bytes. The other eight were passages of the TIFF 6.0 text or agent reports that the reviewer was not shown, or misreadings of the memory ratio (it divided peak memory by the raster; the document divides the growth over the pre-filter level).

## What is not known

- **Photoshop, Lightroom, Affinity and any reader other than the four above were not tested.** No claim about them is made. Adobe's help pages returned HTTP 403 to the fetch tool in every attempt. A web-search summary of Adobe's pages (not the pages) says Photoshop's TIFF limit is 4 GB with PSB recommended beyond it, an older Photoshop page mentions a BigTIFF option, and Lightroom Classic imports 8, 16 and 32-bit TIFF but exports only 8 and 16-bit. Treat those as leads to confirm on a real install; they are not evidence.
- **The Predictor 3 layout has no primary source in this card.** Adobe's TIFF Technical Note 3 could not be fetched (the `chriscox.org` host failed TLS, the Aware Systems copy returned 404, the archive copy was refused). The generator writes the layout as I remember libtiff's implementation (bytes of each row split into planes, most significant plane first, then byte-wise differencing with a stride of one pixel). The measured fact is only that libtiff 4.7.2 and ImageIO decode that stream to the same values as the uncompressed file.
- **The Aware Systems tag pages returned 404**, and the libtiff `TIFFSetField` page does not describe Predictor 3; the tag facts above come from the TIFF 6.0 PDF and the libtiff BigTIFF and coverage pages.
- **BigTIFF support in Photoshop and Lightroom** is unverified, as above. Photoshop's own large-file format is PSB, which is a different format.
- **CMS in WebAssembly**: CMYK support, speed and peak memory of `lcms-wasm` were not measured.
- **JPEG XL**: the bit depth `@jsquash/jxl` encodes at, whether libjxl's WebAssembly build includes the encoder, and whether any browser encodes JPEG XL natively were not found in the pages read.
- **Browser memory ceilings**: the 4 GiB figure above is a scaled estimate; no browser was run, per the repository rule.
- **Encoder memory in a browser** was not measured, only `pako` in Node.

## Acceptance

- Every format has a verdict, a source, a licence note and an owner or a stated blocker: the table at the top.
- Reader claims name the reader and version: the matrix and the note under it.
- No format is advertised in the Save dialog by this card: no source file changed.
- Accepted formats become separate cards: the two accepted formats already have PEWORK-96; no new card is opened, because the deferred formats have blockers that need a person with Adobe software or a product decision first.

## Appendix: how to reproduce

The generator writes little-endian classic TIFF or BigTIFF, one strip per image (acceptable for a 4 by 3 test file; decision 1 says why real files must not). Run it with the output directory as its only argument. `Generic CMYK Profile.icc` is read from `/System/Library/ColorSync/Profiles`, so it needs macOS.

```python
#!/usr/bin/env python3
"""Hand-written TIFF generator for the PEWORK-160 reader matrix.

Writes little-endian classic TIFF or BigTIFF, uncompressed or Deflate (Compression 8),
with Predictor 1/2/3, SampleFormat, ExtraSamples, CMYK + InkSet + embedded ICC.
One strip per image. Not wired to the app.
"""
import struct, zlib, sys, os

W, H = 4, 3
OUT = sys.argv[1]

# tag types: 1 BYTE, 2 ASCII, 3 SHORT, 4 LONG, 16 LONG8
def build(path, *, spp, bps, fmt, photometric, rows, compression=1, predictor=1,
          extra=None, big=False, icc=None, inkset=None, planar=1):
    """rows: list of H byte strings, each W*spp*(bps/8) bytes, already in file (LE) order."""
    bytes_per_sample = bps // 8
    strip_rows = []
    for row in rows:
        r = bytes(row)
        if predictor == 2:
            a = bytearray(r)
            if bps == 8:
                for i in range(len(a) - 1, spp - 1, -1):
                    a[i] = (a[i] - a[i - spp]) & 0xFF
            elif bps == 16:
                v = list(struct.unpack('<%dH' % (W * spp), r))
                for i in range(len(v) - 1, spp - 1, -1):
                    v[i] = (v[i] - v[i - spp]) & 0xFFFF
                a = bytearray(struct.pack('<%dH' % (W * spp), *v))
            r = bytes(a)
        elif predictor == 3:
            n = W * spp                      # samples in the row
            planes = bytearray(len(r))
            for c in range(n):               # MSB plane first
                for b in range(bytes_per_sample):
                    planes[(bytes_per_sample - 1 - b) * n + c] = r[bytes_per_sample * c + b]
            a = planes
            for i in range(len(a) - 1, spp - 1, -1):
                a[i] = (a[i] - a[i - spp]) & 0xFF
            r = bytes(a)
        strip_rows.append(r)
    raw = b''.join(strip_rows) if compression == 1 else None
    if compression == 8:
        # TIFF compresses each strip as a whole; predictor was applied per row above.
        raw = zlib.compress(b''.join(strip_rows))
    strip = raw

    entries = []  # (tag, type, count, value_bytes)
    def short(vals): return (3, len(vals), struct.pack('<%dH' % len(vals), *vals))
    def long_(vals): return (4, len(vals), struct.pack('<%dI' % len(vals), *vals))
    def long8(vals): return (16, len(vals), struct.pack('<%dQ' % len(vals), *vals))
    def ascii_(s): return (2, len(s) + 1, s.encode() + b'\0')
    def undef(b): return (7, len(b), b)

    off_t = long8 if big else long_
    # tags (offset-bearing ones patched after layout)
    entries.append((256, long_([W])))
    entries.append((257, long_([H])))
    entries.append((258, short([bps] * spp)))
    entries.append((259, short([compression])))
    entries.append((262, short([photometric])))
    entries.append((273, off_t([0])))        # StripOffsets, patched
    entries.append((277, short([spp])))
    entries.append((278, long_([H])))
    entries.append((279, off_t([len(strip)])))
    entries.append((284, short([planar])))
    if predictor != 1:
        entries.append((317, short([predictor])))
    if extra is not None:
        entries.append((338, short(extra)))
    if inkset is not None:
        entries.append((332, short([inkset])))
        entries.append((334, short([spp])))
    entries.append((339, short([fmt] * spp)))
    if icc is not None:
        entries.append((34675, undef(icc)))
    entries.sort(key=lambda e: e[0])

    hdr_len = 16 if big else 8
    ent_size = 20 if big else 12
    cnt_size = 8 if big else 2
    inline_cap = 8 if big else 4
    ifd_len = cnt_size + ent_size * len(entries) + inline_cap
    # layout: header | strip data | out-of-line values | IFD
    pos = hdr_len
    strip_off = pos
    pos += len(strip)
    if pos % 2: pos += 1
    ool = {}
    blobs = bytearray()
    base = pos
    for tag, (typ, cnt, val) in entries:
        if len(val) > inline_cap:
            ool[tag] = base + len(blobs)
            blobs += val
            if len(blobs) % 2: blobs += b'\0'
    ifd_off = base + len(blobs)

    out = bytearray()
    if big:
        out += b'II' + struct.pack('<HHHQ', 43, 8, 0, ifd_off)
    else:
        out += b'II' + struct.pack('<HI', 42, ifd_off)
    out += strip
    if len(out) % 2: out += b'\0'
    out += blobs
    assert len(out) == ifd_off, (len(out), ifd_off)
    # IFD
    if big: out += struct.pack('<Q', len(entries))
    else: out += struct.pack('<H', len(entries))
    for tag, (typ, cnt, val) in entries:
        if tag == 273: val = (struct.pack('<Q', strip_off) if big else struct.pack('<I', strip_off))
        if big:
            e = struct.pack('<HHQ', tag, typ, cnt)
        else:
            e = struct.pack('<HHI', tag, typ, cnt)
        if len(val) > inline_cap:
            e += struct.pack('<Q' if big else '<I', ool[tag])
        else:
            e += val.ljust(inline_cap, b'\0')
        out += e
    out += struct.pack('<Q' if big else '<I', 0)
    open(path, 'wb').write(bytes(out))


def f32_rows(spp):
    rows = []
    for y in range(H):
        row = b''
        for x in range(W):
            px = [x / (W - 1), y / (H - 1), 0.25]
            if x == 3 and y == 2:
                px = [4.0, 2.5, 0.0]           # scene-referred values above 1.0
            if spp == 4: px.append(1.0 if (x + y) % 2 == 0 else 0.5)
            row += struct.pack('<%df' % spp, *px)
        rows.append(row)
    return rows


def u16_rows(spp):
    rows = []
    for y in range(H):
        row = b''
        for x in range(W):
            px = [x * 21845, y * 32767, 1000 + 4097 * x]
            if spp == 4: px.append(65535 if (x + y) % 2 == 0 else 32768)
            row += struct.pack('<%dH' % spp, *[min(v, 65535) for v in px])
        rows.append(row)
    return rows


def cmyk_rows():
    rows = []
    for y in range(H):
        row = b''
        for x in range(W):
            row += bytes([x * 80, y * 100, 40, 10 + 30 * x])
        rows.append(row)
    return rows

icc = open('/System/Library/ColorSync/Profiles/Generic CMYK Profile.icc', 'rb').read()
P = lambda n: os.path.join(OUT, n)
build(P('f32_rgb_none.tif'), spp=3, bps=32, fmt=3, photometric=2, rows=f32_rows(3))
build(P('f32_rgb_deflate.tif'), spp=3, bps=32, fmt=3, photometric=2, rows=f32_rows(3), compression=8)
build(P('f32_rgb_deflate_p3.tif'), spp=3, bps=32, fmt=3, photometric=2, rows=f32_rows(3), compression=8, predictor=3)
build(P('f32_rgba_unassoc.tif'), spp=4, bps=32, fmt=3, photometric=2, rows=f32_rows(4), compression=8, predictor=3, extra=[2])
build(P('f32_rgba_assoc.tif'), spp=4, bps=32, fmt=3, photometric=2, rows=f32_rows(4), compression=8, predictor=3, extra=[1])
build(P('u16_rgb_none.tif'), spp=3, bps=16, fmt=1, photometric=2, rows=u16_rows(3))
build(P('u16_rgb_deflate_p2.tif'), spp=3, bps=16, fmt=1, photometric=2, rows=u16_rows(3), compression=8, predictor=2)
build(P('u16_rgba_unassoc.tif'), spp=4, bps=16, fmt=1, photometric=2, rows=u16_rows(4), compression=8, predictor=2, extra=[2])
build(P('u16_rgba_assoc.tif'), spp=4, bps=16, fmt=1, photometric=2, rows=u16_rows(4), compression=8, predictor=2, extra=[1])
build(P('big_u16_rgb_none.tif'), spp=3, bps=16, fmt=1, photometric=2, rows=u16_rows(3), big=True)
build(P('big_u16_rgb_deflate_p2.tif'), spp=3, bps=16, fmt=1, photometric=2, rows=u16_rows(3), compression=8, predictor=2, big=True)
build(P('big_f32_rgb_deflate_p3.tif'), spp=3, bps=32, fmt=3, photometric=2, rows=f32_rows(3), compression=8, predictor=3, big=True)
build(P('cmyk8_none.tif'), spp=4, bps=8, fmt=1, photometric=5, rows=cmyk_rows(), inkset=1)
build(P('cmyk8_icc.tif'), spp=4, bps=8, fmt=1, photometric=5, rows=cmyk_rows(), inkset=1, icc=icc)
print(sorted(os.listdir(OUT)))
```

Read with libtiff through Pillow (`python3 read_pil.py out`), with `sips -g` and `sips -s format png` for ImageIO, and with sharp and UTIF:

```js
const W = process.env.NODE_MODULES_DIR + '/'; // a checkout's node_modules
const sharp = require(W + 'sharp');
const UTIF = require(W + 'utif');
const fs = require('fs');
const path = require('path');
const dir = process.argv[2];
(async () => {
  console.log('sharp', JSON.stringify(sharp.versions));
  console.log('utif', JSON.parse(fs.readFileSync(W + 'utif/package.json')).version);
  for (const n of fs.readdirSync(dir).sort()) {
    const f = path.join(dir, n);
    let s = '';
    try {
      const m = await sharp(f).metadata();
      const { data, info } = await sharp(f).raw().toBuffer({ resolveWithObject: true });
      const ch = info.channels,
        bpc = data.length / (info.width * info.height * ch);
      const at = (x, y, c) => {
        const i = (y * info.width + x) * ch + c;
        return bpc === 4 ? data.readFloatLE(i * 4) : bpc === 2 ? data.readUInt16LE(i * 2) : data[i];
      };
      s = `sharp depth=${m.depth} ch=${ch} space=${m.space} bpc=${bpc} (3,2)=[${Array.from({ length: ch }, (_, c) => at(3, 2, c)).map((v) => +v.toFixed(3))}] icc=${!!m.icc}`;
    } catch (e) {
      s = 'sharp ERROR ' + String(e.message).slice(0, 70);
    }
    let u = '';
    try {
      const buf = fs.readFileSync(f);
      const ifds = UTIF.decode(buf);
      UTIF.decodeImage(buf, ifds[0], ifds);
      const p = ifds[0];
      u = `UTIF ${p.width}x${p.height} t258=${p.t258} t339=${p.t339 && p.t339[0]} datalen=${p.data && p.data.length}`;
      const rgba = UTIF.toRGBA8(p);
      u += ` rgba(3,2)=[${Array.from(rgba.slice((2 * p.width + 3) * 4, (2 * p.width + 3) * 4 + 4))}]`;
    } catch (e) {
      u = 'UTIF ERROR ' + String(e.message).slice(0, 70);
    }
    console.log(n.padEnd(30), '\n   ', s, '\n   ', u);
  }
})();
```

Exact float values and a hash of each decoded raster, to compare variants (libtiff 4.7.2 through sharp):

```js
const W = process.env.NODE_MODULES_DIR + '/'; // a checkout's node_modules
const sharp = require(W + 'sharp');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
(async () => {
  const dir = process.argv[2];
  const hashes = {};
  for (const n of fs
    .readdirSync(dir)
    .sort()
    .filter((n) => /^(big_)?f32_rgb/.test(n))) {
    const f = path.join(dir, n);
    const { data, info } = await sharp(f).raw({ depth: 'float' }).toBuffer({ resolveWithObject: true });
    const h = crypto.createHash('sha1').update(data).digest('hex').slice(0, 12);
    console.log(n.padEnd(26), h, info.width + 'x' + info.height + 'x' + info.channels);
  }
  // try to keep >1.0 scene values: float output without sRGB conversion
  for (const cs of ['scrgb', 'b-w', 'rgb']) {
    try {
      const { data, info } = await sharp(path.join(dir, 'f32_rgb_none.tif'))
        .pipelineColourspace('scrgb')
        .toColourspace(cs)
        .raw({ depth: 'float' })
        .toBuffer({ resolveWithObject: true });
      const f32 = new Float32Array(data.buffer, data.byteOffset, data.length / 4);
      const i = (2 * info.width + 3) * info.channels;
      console.log(
        'toColourspace',
        cs,
        'ch',
        info.channels,
        '(3,2)=',
        Array.from(f32.slice(i, i + info.channels)).map((v) => +v.toFixed(4))
      );
    } catch (e) {
      console.log('toColourspace', cs, 'ERR', String(e.message).slice(0, 80));
    }
  }
})();
```

Pillow (libtiff 4.7.0) and ImageIO (`sips`, then read the PNG back with Pillow):

```python
import sys, os, struct
from PIL import Image
d = sys.argv[1]
for n in sorted(os.listdir(d)):
    try:
        im = Image.open(os.path.join(d, n)); im.load()
        px = im.getpixel((3, 2)); p0 = im.getpixel((1, 1))
        print(f'{n:30s} mode={im.mode:5s} (3,2)={px} (1,1)={p0}')
    except Exception as e:
        print(f'{n:30s} ERROR {type(e).__name__}: {str(e)[:80]}')
```

```sh
mkdir -p conv
for f in out/*.tif; do n=$(basename "$f" .tif); sips -s format png "$f" --out "conv/$n.png"; done
```

Memory and time, one process per case, arguments `width height samples bitsPerSample predictor`:

```js
const W = process.env.NODE_MODULES_DIR + '/'; // a checkout's node_modules
const pako = require(W + 'pako');
const [w, h, spp, bps, pred] = process.argv.slice(2).map(Number);
const n = w * h * spp;
// smooth gradient + low noise so predictors matter (photo-like, not random)
let seed = 12345;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
let raw;
if (bps === 16) {
  const a = new Uint16Array(n);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < spp; c++)
        a[(y * w + x) * spp + c] = ((x * 7 + y * 3 + c * 5000) % 60000) + ((rnd() * 64) | 0);
  raw = a;
} else {
  const a = new Float32Array(n);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < spp; c++) a[(y * w + x) * spp + c] = (x / w) * 2 + y / h + c * 0.1 + rnd() * 0.002;
  raw = a;
}
const base = process.resourceUsage().maxRSS;
const t0 = performance.now();
let bytes;
if (pred === 2 && bps === 16) {
  const a = raw;
  for (let y = 0; y < h; y++) {
    const o = y * w * spp;
    for (let i = w * spp - 1; i >= spp; i--) a[o + i] = (a[o + i] - a[o + i - spp]) & 0xffff;
  }
  bytes = new Uint8Array(a.buffer);
} else if (pred === 3) {
  const src = new Uint8Array(raw.buffer);
  const out = new Uint8Array(src.length);
  const row = w * spp;
  for (let y = 0; y < h; y++) {
    const o = y * row * 4;
    for (let c = 0; c < row; c++) for (let b = 0; b < 4; b++) out[o + (3 - b) * row + c] = src[o + c * 4 + b];
    for (let i = row * 4 - 1; i >= spp; i--) out[o + i] = (out[o + i] - out[o + i - spp]) & 255;
  }
  bytes = out;
} else bytes = new Uint8Array(raw.buffer);
const t1 = performance.now();
const z = pako.deflate(bytes, { level: 6 });
const t2 = performance.now();
const mb = (x) => (x / 1048576).toFixed(0);
console.log(
  `${w}x${h} spp${spp} bps${bps} pred${pred}: raster ${mb(bytes.length)} MiB -> ${mb(z.length)} MiB (${((z.length / bytes.length) * 100).toFixed(0)}%), predictor ${(t1 - t0).toFixed(0)} ms, deflate ${(t2 - t1).toFixed(0)} ms, maxRSS ${mb(process.resourceUsage().maxRSS * 1024)} MiB (before filter ${mb(base * 1024)} MiB)`
);
```
