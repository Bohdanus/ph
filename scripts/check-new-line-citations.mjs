import { execFileSync } from 'node:child_process';
import { writeSync } from 'node:fs';

import {
  citationsInAddedComments,
  citationsInAddedCssComments,
  citationsInAddedHashComments,
  citationsInAddedShellAndTomlComments,
  citationsInAddedMarkupComments,
  citationsInAddedMarkdown,
  addedLinesByFile,
  isHashCommentFile,
  isMarkupCommentFile,
  isYamlCommentFile,
} from './lib/citations/added-comments.mjs';
import { classifyCitationRange } from './lib/citations/range.mjs';

const git = (args, options = {}) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });

const baseIndex = process.argv.indexOf('--base');
let diff;
if (baseIndex === -1) {
  diff = git(['diff', '--cached', '--unified=0', '--no-color', '--diff-filter=ACMR']);
} else {
  const base = process.argv[baseIndex + 1];
  if (!base || base.startsWith('--')) throw new Error('Expected a commit or ref after --base.');
  // `base...HEAD` is empty when HEAD does not follow the base (a pinned dispatch checkout against a moving
  // origin/main that has caught up). That shows no citation because it shows no range, so say so; with
  // `--strict-range` refuse it rather than pass.
  const range = classifyCitationRange((args) => git(args), base);
  if (range.status === 'unverified') {
    const message =
      `UNVERIFIED citation comparison: ${range.reason}. ` +
      'Pass the attributed batch base that precedes HEAD; a moving origin/main is not one.\n';
    try {
      writeSync(2, message);
    } catch {
      console.error(message);
    }
    if (process.argv.includes('--strict-range')) process.exit(3);
  }
  diff = git(['diff', '--unified=0', '--no-color', '--diff-filter=ACMR', `${base}...HEAD`, '--']);
}
const additions = addedLinesByFile(diff);
const findings = [];

for (const [fileName, lines] of additions) {
  let source;
  try {
    source = git(['show', `:${fileName}`]);
  } catch {
    continue;
  }
  if (fileName.endsWith('.md') || fileName.endsWith('.mdx')) {
    if (fileName !== 'docs/TOOLS.md') findings.push(...citationsInAddedMarkdown(source, fileName, lines));
  } else if (fileName.endsWith('.css') || fileName.endsWith('.scss')) {
    findings.push(...citationsInAddedCssComments(source, fileName, lines));
  } else if (isHashCommentFile(fileName) && isYamlCommentFile(fileName)) {
    findings.push(...citationsInAddedHashComments(source, fileName, lines, { yamlBlockScalars: true }));
  } else if (isHashCommentFile(fileName)) {
    findings.push(...citationsInAddedShellAndTomlComments(source, fileName, lines));
  } else if (isMarkupCommentFile(fileName)) {
    findings.push(...citationsInAddedMarkupComments(source, fileName, lines));
  } else {
    findings.push(...citationsInAddedComments(source, fileName, lines));
  }
}

if (findings.length) {
  console.error(
    (process.argv.includes('--warn') ? 'Warning: line-number citations' : 'Line-number citations are prohibited') +
      ' in Markdown prose and source/config/markup comments. Use a symbol, title, or heading:'
  );
  for (const { fileName, line, citation } of findings) console.error(`  ${fileName}:${line} adds ${citation}`);
  if (!process.argv.includes('--warn')) process.exitCode = 1;
}
