# Content-Aware Fill reference corpus

PEWORK-1378 compares the existing [PEWORK-102 translation reference](../src/engine/retouch/patchmatch/patchmatch.ts)
with the [PEWORK-192 reference](./CONTENT-AWARE-FILL.md) with transforms off and with rotation, scale and mirror
on together. The inputs are original synthetic textures. The [fixture generator](../src/util/__tests__/fixtures/content-aware-fill-corpus.ts)
is shared by the tests and the capture recipe below.

## Recorded baseline

Node 24.24.0 on public `97c27d0a15b613d4b56a5a593cbbceb10901e184`, using each reference's default
search depth and patch radius, the same hard selection and donor exclusion, and seeds 7, 23 and 71
for each texture. RGB mean absolute error is calculated across the three straight-colour channels
of the selected pixels. Alpha mean absolute error is calculated separately over those pixels.

| 48 × 40 texture             | Selection | PE102 RGB / alpha   | PE192 translation RGB / alpha | PE192 transforms RGB / alpha                        |
| --------------------------- | --------- | ------------------- | ----------------------------- | --------------------------------------------------- |
| Diagonal coloured ridges    | 7 × 5     | 0 / 0 for all seeds | 0 / 0 for all seeds           | 0 / 0 for seeds 7 and 71, 10.905 / 0 for seed 23    |
| Translucent stepped texture | 6 × 5     | 0 / 0 for all seeds | 0 / 0 for all seeds           | 0 / 0 for seeds 7 and 23, 1.311 / 2.200 for seed 71 |

Every unselected channel stayed byte-exact. Changing the obscured bytes inside the hole left the fill
unchanged in the targeted control. Excluding the entire source yielded the reference-specific refusal.
The test caps allow small variation in floating-point operations across engines. These results cover
two textures and three seeds. Neither the quality ordering on larger holes nor a runtime, native
backing memory, or latency limit follows from these samples.

## Reproduce the input files

Run from the checkout with the pinned dependencies installed. Set the destination to a fresh folder.
Keep the printed SHA-256 digests with the native capture receipt.

```sh
node --input-type=module - ./caf-reference-corpus <<'JS'
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  contentAwareFillCorpus,
  makeContentAwareFillFixture,
} from './src/util/__tests__/fixtures/content-aware-fill-corpus.ts';

const directory = process.argv[2];
mkdirSync(directory);
for (const fixture of contentAwareFillCorpus) {
  const { image, clean, defect, excluded } = makeContentAwareFillFixture(fixture);
  const name = fixture.name.replaceAll(' ', '-');
  const write = async (kind, bytes) => {
    const path = join(directory, name + '-' + kind + '.png');
    const raw = { width: image.width, height: image.height, channels: 4 };
    const png = await sharp(Buffer.from(bytes), { raw }).png().toBuffer();
    writeFileSync(path, png);
    console.log(createHash('sha256').update(png).digest('hex') + '  ' + path);
  };
  const mask = (values) => {
    const data = Buffer.alloc(image.width * image.height * 4);
    for (const [i, selected] of values.entries()) {
      const value = selected ? 255 : 0;
      data.set([value, value, value, 255], i * 4);
    }
    return data;
  };
  await write('clean', clean);
  await write('damaged', image.data);
  await write('selection', mask(defect));
  await write('exclude-donors', mask(excluded));
}
JS
```

## Native reference capture

1. Record the Photoshop build, OS, document profile, and any input colour conversion. Open the damaged
   PNG at its original dimensions and use the exact hard selection from the selection mask. The donor
   exclusion is the top-right 8 × 8 rectangle. Inspect the sampling overlay before applying each run.
2. First capture colour adaptation None, rotation None, scale off and mirror off. On fresh copies of the
   same input repeat with just rotation, just scale and just mirror enabled, then with all three enabled.
   Record the exact rotation preset and any sampling areas Photoshop adds or excludes. See
   [Adobe's setting reference](https://helpx.adobe.com/photoshop/desktop/repair-retouch/remove-objects-fill-space/adjust-content-aware-fill-settings.html).
3. Preserve the applied result and original separately. Export the composed result in the document's
   colour space without scaling. Compare all unselected bytes, selected RGB mean absolute error and
   selected alpha mean absolute error against the clean input. Record if native export premultiplies,
   flattens or changes the profile. Do not compare RGB from differently converted images as solver error.
4. Save the original selection, settings, output and refusal evidence for each run. Keep feathered
   selection, arbitrary transformed donors, and 12/25 MP admission as separate qualifications. Only
   raise the cap after measuring actual overlapping allocation and the full operation on a target device.
