import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256, toHex } from '../../util/sha256';
import { filterBudgetDigest } from '../filter-budget-profile';

/**
 * Independent checks of the budget profile input bound: the canonical JSON length is accounted exactly for every
 * kind of token (not only strings and keys), the digest of ordinary plain JSON is unchanged, the plain-data
 * boundaries that the first test file leaves open are pinned, and the envelope refuses before the full canonical
 * string is built. Expectations come from the engine's own JSON serializer and from digests recorded before the
 * bound existed, never from the validator's accounting.
 */

const LIMIT = 16 * 1024 * 1024;
const NUL = '\u0000'.repeat(512); // 3074 canonical characters once escaped

/** Fill pieces `'x'*k` (3 + k canonical characters each, comma included) until `remaining` is exactly used up. */
function fillers(remaining: number): string[] {
  const pieces = Math.ceil(remaining / 515);
  const out: string[] = [];
  let left = remaining;
  for (let i = 0; i < pieces; i += 1) {
    const share = Math.floor(left / (pieces - i));
    out.push('x'.repeat(share - 3));
    left -= share;
  }
  return out;
}

/** A root array whose canonical JSON is exactly `LIMIT + delta` characters, ending with the given tail tokens. */
function exactly(delta: number, tail: unknown[]): unknown[] {
  const tailLength = JSON.stringify(tail).length - 2; // brackets are counted once, below
  let n = Math.floor((LIMIT - tailLength) / 3075);
  for (;;) {
    const head = Array<string>(n).fill(NUL);
    const length = JSON.stringify([...head, ...tail]).length;
    const remaining = LIMIT + delta - length;
    if (remaining === 0) return [...head, ...tail];
    if (remaining >= 3) {
      const tree = [...head, ...tail, ...fillers(remaining)];
      expect(JSON.stringify(tree).length).toBe(LIMIT + delta);
      return tree;
    }
    n -= 1; // one or two characters cannot be filled by a string element; step back one whole element
  }
}

const SCALARS: unknown[] = [null, true, false, 0, 1, -1, 0.5, -1.5e-7, 1e21, 123456789.125, 5e-324, 2 ** 53];
const CONTAINERS: unknown[] = [
  [],
  {},
  [[]],
  [{}],
  { '': [] },
  { a: 1, b: [2, 3], c: { d: [], e: {} } },
  [[[1, 2], [3]], []],
];
const KEYS_AND_TEXT: unknown[] = [
  { ['\u0000'.repeat(512)]: 1, 'a"b\\c': 2, '\ud800': 3, '\ud83d\ude00': 4, '': 5, 'tab\t': 6 },
  JSON.parse('{"__proto__": 1, "constructor": [], "10": 2, "2": 3}') as unknown,
  'tab\there',
  '\ud800',
  '\u2028\u2029',
  '"\\',
];

describe('the metadata envelope counts every canonical token exactly', () => {
  it.each([
    ['null, booleans and numbers', SCALARS],
    ['empty and nested arrays and objects, commas and colons', CONTAINERS],
    ['escaped keys, unusual keys and lone surrogates', KEYS_AND_TEXT],
  ])('%s: 16 Mi passes and one more character refuses', (_name, tail) => {
    expect(filterBudgetDigest(exactly(0, tail))).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(filterBudgetDigest(exactly(1, tail))).toBeNull();
  });
});

describe('plain array and depth boundaries', () => {
  const nestedArrays = (containers: number): unknown => {
    let value: unknown = 1;
    for (let i = 0; i < containers; i += 1) value = [value];
    return value;
  };
  const nestedObjects = (containers: number): unknown => {
    let value: unknown = 1;
    for (let i = 0; i < containers; i += 1) value = { a: value };
    return value;
  };

  it('accepts exactly 10,000 array elements and refuses one more', () => {
    expect(filterBudgetDigest(Array<number>(10_000).fill(0))).not.toBeNull();
    expect(filterBudgetDigest(Array<number>(10_001).fill(0))).toBeNull();
    expect(filterBudgetDigest([])).not.toBeNull();
  });

  it('accepts a leaf at depth 8 and refuses one at depth 9, through arrays and through objects', () => {
    expect(filterBudgetDigest(nestedArrays(8))).not.toBeNull();
    expect(filterBudgetDigest(nestedArrays(9))).toBeNull();
    expect(filterBudgetDigest(nestedObjects(8))).not.toBeNull();
    expect(filterBudgetDigest(nestedObjects(9))).toBeNull();
  });

  it('refuses a non-enumerable data property of an object, and a cross-realm array', () => {
    expect(filterBudgetDigest(Object.defineProperty({ a: 1 }, 'hidden', { value: 2 }))).toBeNull();
    expect(filterBudgetDigest(runInNewContext('[1, 2, 3]'))).toBeNull();
    expect(filterBudgetDigest(Object.assign(Object.create(null) as object, { a: 1 }))).not.toBeNull();
  });
});

describe('the envelope refuses before the full canonical string exists', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds no large joined string and never encodes it when the envelope is exceeded', () => {
    const original = Array.prototype.join;
    const longest: number[] = [];
    vi.spyOn(Array.prototype, 'join').mockImplementation(function (this: unknown[], separator?: string) {
      const joined = original.call(this, separator);
      longest.push(joined.length);
      return joined;
    });
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const input = [Array<string>(5500).fill(NUL)]; // 16,912,503 canonical characters
    expect(filterBudgetDigest(input)).toBeNull();
    expect(Math.max(0, ...longest)).toBeLessThan(100_000);
    expect(encode).not.toHaveBeenCalled();
  });
});

describe('the digest of ordinary plain JSON is unchanged', () => {
  const nested = (containers: number): unknown => {
    let value: unknown = 1;
    for (let i = 0; i < containers; i += 1) value = i % 2 ? [value] : { a: value };
    return value;
  };
  // Digests recorded from the code before the bound existed.
  const RECORDED: ReadonlyArray<readonly [string, unknown, string]> = [
    [
      'mixed tokens',
      { b: [1, 'x', null, true, false], a: { z: 1e21, y: -1.5e-7, '': 0 } },
      'sha256:6d2a0943d43ab582e9e87011986574bba4a047427aad67fef9abdeb89f698498',
    ],
    [
      'escapes and surrogates',
      ['\u0000\u001f"\\\n\ud800\udc00 \ud83d\ude00 \u2028', '/', 'é中'],
      'sha256:7d23069e8e8364246a21e052bcdbd61886760e6e3ac483eb749e21ac4c6bdd31',
    ],
    [
      'own __proto__ and numeric-looking keys',
      JSON.parse('{"__proto__":{"a":1},"constructor":2,"10":1,"2":2,"01":3}') as unknown,
      'sha256:3e11c2a5ccead9c232e9d2373273c7279ae82df011cad69659b009b588e4e65e',
    ],
    [
      'empty containers and the empty key',
      [[], {}, [[]], { '': [] }],
      'sha256:1e511e51ff5916693615112eb54753bc50ac75a8683d502f87d3c51ae47a0d67',
    ],
    [
      'key and string at the 512 limit',
      { ['k'.repeat(512)]: 'v'.repeat(512) },
      'sha256:e23214a6cb17fe652a7c55b64f1aee5283d554e41843981b2e7042707a102acb',
    ],
    [
      'numbers',
      [0, 1, -1, 0.5, 1e300, 5e-324, 2 ** 53, 123456789.125],
      'sha256:d5913cd45f90bbb167d7b84da50dffb1b300c593c1805e1653529a8c18cb9e61',
    ],
    ['deepest allowed nesting', nested(8), 'sha256:61bd02f0f6403ed58dc0540298454e56b64dd8bd99e94e6bae8db86ea30c0c57'],
    [
      'null-prototype object',
      Object.assign(Object.create(null) as object, { a: 1 }),
      'sha256:015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862',
    ],
  ];

  it.each(RECORDED)('%s', (_name, value, digest) => {
    expect(filterBudgetDigest(value)).toBe(digest);
  });

  /** A small seeded generator (mulberry32) and a canonical form written independently of the validator. */
  const generator = (seed: number) => {
    let state = seed >>> 0;
    return (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const PIECES = ['"', '\\', '\n', '\t', '\u0000', '\u001f', '\ud800', '\udc00', '\ud83d\ude00', 'é', '中', 'a', ' '];
  const KEY_NAMES = ['__proto__', 'constructor', '', '0', '10', '2', '01', 'a', 'B', 'ä'];
  const NUMBERS = [0, 1, -1, 0.5, 1e21, 1e-7, 123456789.125, 5e-324, 2 ** 53, -1e300];
  const text = (random: () => number): string => {
    let out = '';
    for (let i = Math.floor(random() * 10); i > 0; i -= 1) out += PIECES[Math.floor(random() * PIECES.length)];
    return out;
  };
  const tree = (random: () => number, depth: number): unknown => {
    const kind = random();
    if (depth >= 5 || kind < 0.35) {
      const leaf = random();
      if (leaf < 0.2) return null;
      if (leaf < 0.35) return random() < 0.5;
      if (leaf < 0.7) return text(random);
      return NUMBERS[Math.floor(random() * NUMBERS.length)];
    }
    if (kind < 0.65) return Array.from({ length: Math.floor(random() * 5) }, () => tree(random, depth + 1));
    const object: Record<string, unknown> = {};
    for (let i = Math.floor(random() * 5); i > 0; i -= 1) {
      const key = random() < 0.5 ? KEY_NAMES[Math.floor(random() * KEY_NAMES.length)] : text(random);
      Object.defineProperty(object, key, {
        value: tree(random, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return object;
  };
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (typeof value === 'object' && value !== null) {
      const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
  };

  it('matches an independent canonical form and digest on 300 seeded trees', () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const value = tree(generator(seed), 0);
      const expected = `sha256:${toHex(sha256(new TextEncoder().encode(canonical(value))))}`;
      expect(filterBudgetDigest(value), `seed ${seed}`).toBe(expected);
    }
  });
});
