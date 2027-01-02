// Manual PEWORK-1380 capture kit. Keep CPU outputs separate from the inputs sent for native measurement.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { corpus, scaleBothWays } from '../src/util/__tests__/seam-carving.corpus.ts';
import { carveSeams, enlargeSeams } from '../src/util/seam-carving.ts';

async function exportCorpus(directory) {
  // Refuse existing directories, including prior captures.
  await mkdir(directory);
  const inputs = join(directory, 'inputs');
  const cpu = join(directory, 'cpu');
  await mkdir(inputs);
  await mkdir(cpu);

  const save = (folder, name, { width, height, data }) =>
    sharp(data, { raw: { width, height, channels: 4 } })
      .png()
      .toFile(join(folder, name + '.png'));

  for (const [name, { source, count, options }] of Object.entries(corpus)) {
    await save(inputs, name, source);
    if (options.protect) {
      const raw = { width: source.width, height: source.height, channels: 1 };
      await sharp(options.protect, { raw })
        .toColourspace('b-w')
        .png()
        .toFile(join(inputs, name + '-mask.png'));
    }
    await save(cpu, name + '-shrink', carveSeams(source, count, options).image);
    await save(cpu, name + '-grow', enlargeSeams(source, count, options));
  }

  const { widthFirst, heightFirst } = scaleBothWays();
  await save(cpu, 'skin-width-first', widthFirst);
  await save(cpu, 'skin-height-first', heightFirst);
}

if (isEntryPoint(import.meta.url)) {
  if (process.argv.length !== 3 || !process.argv[2])
    throw new Error('Usage: node scripts/export-seam-corpus.mjs NEW_DIRECTORY');
  await exportCorpus(process.argv[2]);
}
