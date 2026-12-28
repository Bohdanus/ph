import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

import { issueSaveReceipt, spendSaveReceipt, type SaveReceipt } from '../save-receipt.ts';

const base: SaveReceipt = {
  documentId: 'doc-1',
  fileName: 'out.png',
  cursor: { documentRevision: 3, branchRevision: 1, historyIndex: 4 },
};

describe('the receipt of an accepted Save', () => {
  it('is spent once, and only the object the writer issued is spendable', () => {
    const receipt = issueSaveReceipt(base);
    expect(spendSaveReceipt(receipt)).toBe(true);
    expect(spendSaveReceipt(receipt)).toBe(false);
  });

  it('is not spendable as a plain copy, a clone, the input it was made from, or anything that is not an object', () => {
    const receipt = issueSaveReceipt(base);
    for (const candidate of [
      base,
      { ...receipt },
      JSON.parse(JSON.stringify(receipt)) as unknown,
      Object.create(receipt) as unknown,
      null,
      undefined,
      'doc-1',
      7,
    ]) {
      expect(spendSaveReceipt(candidate)).toBe(false);
    }
    expect(spendSaveReceipt(receipt)).toBe(true);
  });

  it('is frozen, and holds its own copy of the cursor it was given', () => {
    const cursor = { ...base.cursor };
    const receipt = issueSaveReceipt({ ...base, cursor });
    cursor.historyIndex = 99;
    expect(receipt.cursor.historyIndex).toBe(4);
    expect(Object.isFrozen(receipt)).toBe(true);
    expect(Object.isFrozen(receipt.cursor)).toBe(true);
  });

  it('issues a distinct receipt for each call, so spending one leaves the next spendable', () => {
    const first = issueSaveReceipt(base);
    const second = issueSaveReceipt(base);
    expect(first).not.toBe(second);
    expect(spendSaveReceipt(first)).toBe(true);
    expect(spendSaveReceipt(second)).toBe(true);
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

  it('is the Save writer alone among the production sources', () => {
    const root = join(process.cwd(), 'src');
    const importers = sources(root)
      .filter((file) => /\bissueSaveReceipt\b/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file).split(sep).join('/'))
      .sort();
    // The module that defines it, and the one writer that issues one when a file has been written.
    expect(importers).toEqual(['contexts/save-receipt.ts', 'contexts/useFile.tsx']);
  });
});
