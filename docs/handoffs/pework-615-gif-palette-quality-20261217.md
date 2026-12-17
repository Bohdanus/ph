# PEWORK-615 GIF palette quality proof

The source at `90cd8e1330a4a2b5c7de73619d478a794a272408` retains the GIF encoder from `d04d23f35102c5194ad58c468377b6b302cd4ada` unchanged. The reserved transparent index remains correct in this experiment. Below-cutoff RGB nevertheless affects visible colors when included in palette training.

## Reproduce

Run `node scripts/proofs/gif-palette-quality.mjs` after installing project dependencies and Playwright Chromium. The script launches a headless browser, writes three deterministic 32×32 canvases, and reads their pixels back. The two transparent inputs have identical first 512 visible pixels and identical alpha maps. Their remaining 512 pixels have alpha 64 and either one RGB value or varied RGB values. The third input is fully opaque. The script checks the actual readback and decodes each output with the existing GIF test reader.

The production encoder receives the browser's readback through a canvas adapter. The comparison trains a separate 255-color palette on visible pixels only, with the same reserved slot and mapping correction as production. The opaque control uses the production 256-color RGB565 path. The experiment is confined to the proof script and makes no production changes.

## Measured result

Chromium 158.0.8127.18 produced the following results. The table uses the same 512-pixel region in every input. Error is the mean absolute RGB channel difference from the post-canvas input in that region. The over-16 count is descriptive and is not a product acceptance threshold.

| Input               | Production mean error | Maximum channel error | Pixels with any channel error over 16 | Visible-only mean error |
| ------------------- | --------------------: | --------------------: | ------------------------------------: | ----------------------: |
| Flat below cutoff   |                5.5391 |                    19 |                                    11 |                  5.5137 |
| Varied below cutoff |                7.6009 |                    32 |                                   113 |                  5.5137 |
| All opaque control  |                5.4323 |                    19 |                                     1 |                 Not run |

Across the full 1,024-pixel opaque control, mean channel error was 2.7161, maximum error was 19, and one pixel exceeded 16.

All 512 visible output pixels differed between the two production encodings. The largest channel difference between their outputs was 34. At pixel 40 the source RGB was 123,89,230 and the varied output was 130,121,234. Every decoded transparency map matched its input. The two visible-only outputs had identical decoded visible RGB and transparency maps.

## Disposition

This synthetic case establishes that below-cutoff colors can influence quantization and change visible output. The result supports a codec-owner review of a visible-only training strategy. It does not establish a general quality guarantee or a threshold for real photographs. A production proposal needs time and peak-memory measurements on large documents, including all-transparent and mostly transparent inputs. A compact visible-pixel buffer adds allocation and copying, so evaluate alternatives before changing the encoder. No production fix or new dependency is included.
