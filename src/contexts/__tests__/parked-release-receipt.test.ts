import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  isLiveParkedReleaseReceipt,
  issueParkedReleaseReceipt,
  spendParkedReleaseReceipt,
} from '../parked-release-receipt.ts';

describe('the receipt of an accepted parked-photo close', () => {
  it('is spent once, for the photo it names, and only the object the workspace issued is spendable', () => {
    const receipt = issueParkedReleaseReceipt('doc-1');
    expect(spendParkedReleaseReceipt(receipt, 'doc-1')).toBe(true);
    expect(spendParkedReleaseReceipt(receipt, 'doc-1')).toBe(false);
  });

  it('is asked without being spent, so a refusal for another reason leaves it for the accepted action', () => {
    const receipt = issueParkedReleaseReceipt('doc-1');
    expect(isLiveParkedReleaseReceipt(receipt, 'doc-1')).toBe(true);
    expect(isLiveParkedReleaseReceipt(receipt, 'doc-1')).toBe(true);
    expect(isLiveParkedReleaseReceipt(receipt, 'doc-2')).toBe(false);
    expect(isLiveParkedReleaseReceipt({ documentId: 'doc-1' }, 'doc-1')).toBe(false);
    expect(spendParkedReleaseReceipt(receipt, 'doc-1')).toBe(true);
    expect(isLiveParkedReleaseReceipt(receipt, 'doc-1')).toBe(false);
  });

  it('is not spent by a presentation for another photo, which leaves it spendable for its own', () => {
    const receipt = issueParkedReleaseReceipt('doc-1');
    expect(spendParkedReleaseReceipt(receipt, 'doc-2')).toBe(false);
    expect(spendParkedReleaseReceipt(receipt, 'doc-1')).toBe(true);
  });

  it('is not spendable as a plain copy, a clone, a prototype child, or anything that is not an object', () => {
    const receipt = issueParkedReleaseReceipt('doc-1');
    for (const candidate of [
      { documentId: 'doc-1' },
      { ...receipt },
      JSON.parse(JSON.stringify(receipt)) as unknown,
      Object.create(receipt) as unknown,
      null,
      undefined,
      'doc-1',
      7,
    ]) {
      expect(spendParkedReleaseReceipt(candidate, 'doc-1')).toBe(false);
    }
    expect(spendParkedReleaseReceipt(receipt, 'doc-1')).toBe(true);
  });

  it('is frozen, and each call issues a distinct receipt', () => {
    const first = issueParkedReleaseReceipt('doc-1');
    const second = issueParkedReleaseReceipt('doc-1');
    expect(Object.isFrozen(first)).toBe(true);
    expect(first).not.toBe(second);
    expect(spendParkedReleaseReceipt(first, 'doc-1')).toBe(true);
    expect(spendParkedReleaseReceipt(second, 'doc-1')).toBe(true);
  });
});

describe('who may issue a receipt', () => {
  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sources(path);
      return /\.(?:ts|tsx)$/.test(entry.name) ? [path] : [];
    });
  }

  it('is the workspace close alone among the production sources', () => {
    const root = join(process.cwd(), 'src');
    const importers = sources(root)
      .filter((file) => /\bissueParkedReleaseReceipt\b/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file).split(sep).join('/'))
      .sort();
    // The module that defines it, and the one close that issues one when the registry has accepted the removal.
    expect(importers).toEqual(['contexts/parked-release-receipt.ts', 'contexts/store-workspace.ts']);
  });
});
