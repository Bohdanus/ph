import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FilterGpuUnavailableError } from '../webgl2-filter-runner.ts';
import { getFilterDefinition, registeredFilterTypes, type FilterParams } from '../filter-registry.ts';
import { runFilterAlgorithm } from '../gpu-filter-dispatch.ts';

/**
 * PEWORK-1027 (audit A1): no production path calls a GPU-form filter's CPU function. The CPU
 * functions are test oracles (ADR 0011's owner direction). Two proofs:
 *
 * 1. A source scan: outside test files, an algorithm's `cpu` is called in exactly two places, the
 *    stack oracle `runFilterCpu` (`filter-contract.ts`, used by `applyFilterStackV2Cpu`, which only
 *    tests call) and `runCpuOnlyFilter` (`gpu-filter-dispatch.ts`, for the filters with no GPU form:
 *    Box Blur and the three sliced studio filters on replay), and the CPU stack oracles and the old
 *    Gaussian helper with its fallback are referenced nowhere else.
 * 2. Behaviour: every registered algorithm with a GPU form, run through the processor's dispatch with
 *    no GPU, is refused, and its `cpu` is not called.
 */

vi.mock('../webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../webgl2-filter-runner.ts')>();
  return { ...actual, getWebGL2FilterRunner: () => null };
});

const repositoryRoot = resolve(import.meta.dirname, '../../..');
const sourceRoot = join(repositoryRoot, 'src');

function productionFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolutePath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...productionFiles(absolutePath));
      continue;
    }
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
    const relativePath = relative(repositoryRoot, absolutePath).replaceAll('\\', '/');
    if (
      relativePath.includes('/__tests__/') ||
      relativePath.startsWith('src/test/') ||
      /\.(?:test|spec)\.tsx?$/.test(relativePath)
    ) {
      continue;
    }
    files.push(relativePath);
  }
  return files.sort();
}

/** The source with comments blanked, so a mention in prose is not a call. */
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');

/** Every match of `pattern` in production code, as `file: line`. */
function occurrences(pattern: RegExp): string[] {
  const found: string[] = [];
  for (const file of productionFiles(sourceRoot)) {
    const lines = code(readFileSync(join(repositoryRoot, file), 'utf8')).split('\n');
    lines.forEach((line) => {
      if (pattern.test(line)) found.push(`${file}: ${line.trim()}`);
    });
  }
  return found;
}

/**
 * Production files where `cpu` is a field of their own that has nothing to do with filter algorithms,
 * left out of the algorithm scan. Each with its reason; another test checks they touch no filter.
 */
const CPU_FIELD_ELSEWHERE: Readonly<Record<string, string>> = {
  'src/engine/memory/workspace-domain-charge.ts': 'a memory charge vector with a cpu and a gpu byte count',
  'src/engine/verification/gpu-qualification-receipt.ts':
    "a GPU qualification receipt's machine description, whose `cpu` is the processor model string (PEWORK-1029)",
};

/** The index of the bracket that opens the one enclosing `index`, scanning back; -1 if none. */
function enclosingOpen(text: string, index: number, open: string, close: string): number {
  let depth = 0;
  for (let at = index - 1; at >= 0; at--) {
    if (text[at] === close) depth++;
    else if (text[at] === open) {
      if (depth === 0) return at;
      depth--;
    }
  }
  return -1;
}

/** The index of the bracket that closes the one opening at `index`; -1 if none. */
function matchingClose(text: string, index: number, open: string, close: string): number {
  let depth = 0;
  for (let at = index; at < text.length; at++) {
    if (text[at] === open) depth++;
    else if (text[at] === close && --depth === 0) return at;
  }
  return -1;
}

/** The last non-space character before `index`. */
const before = (text: string, index: number) => text.slice(0, index).trimEnd().at(-1) ?? '';

/**
 * Whether the `cpu` at `index` is bound by a destructuring: an object pattern (nested at any depth,
 * as in `{ cpu, sliced: { plan } }`) that is assigned (`} =`, not `==` or `=>`) or is a parameter
 * (`(` … `{ cpu }` … `)` then `=>`, `{` or a return type, whatever parentheses its type holds). A
 * key in an object literal or a type is neither.
 */
function isDestructured(text: string, index: number): boolean {
  let open = enclosingOpen(text, index, '{', '}');
  if (open < 0) return false;
  // Climb out of nested patterns (`sliced: { … }`, `{ { … } }` never occurs, `, { … }` in an array).
  for (;;) {
    const outer = enclosingOpen(text, open, '{', '}');
    if (outer < 0 || !':,{'.includes(before(text, open))) break;
    open = outer;
  }
  const preceding = before(text, open);
  // `const x: { cpu: number } = …`: a type annotation, not a pattern.
  if (preceding === ':') return false;
  const close = matchingClose(text, open, '{', '}');
  if (close < 0) return false;
  if (/^\s*=(?![=>])/.test(text.slice(close + 1))) return true;
  if (preceding !== '(' && preceding !== ',') return false;
  const paren = enclosingOpen(text, open, '(', ')');
  const parenClose = paren < 0 ? -1 : matchingClose(text, paren, '(', ')');
  return parenClose > 0 && /^\s*(?:=>|\{|:)/.test(text.slice(parenClose + 1));
}

/**
 * Every way production code could reach an algorithm's `cpu` without calling it as `algorithm.cpu(`:
 * a member (`.cpu`, `?.cpu`, which covers `?.(`, `.call`, `.apply` and an alias), a bracket
 * (`['cpu']`), or a destructuring that binds it (`{ cpu } =`, `{ cpu: run } =`, nested patterns,
 * `({ cpu }: T) =>`, `function f({ cpu })`). A property definition (`cpu: …` in an object or a type)
 * is not a reach. Returns the matching lines, trimmed.
 */
function cpuReaches(source: string): string[] {
  const text = code(source);
  const lines = text.split('\n');
  const lineOf = (index: number) => lines[text.slice(0, index).split('\n').length - 1]!.trim();
  const hits = new Set<string>();
  for (const pattern of [/(?:\?\.|\.)\s*cpu\b/g, /\[\s*['"`]cpu['"`]\s*\]/g]) {
    for (const match of text.matchAll(pattern)) hits.add(lineOf(match.index));
  }
  // A `cpu` that is not a member, followed by what follows a name in a pattern: `,` `}` `:` or `=`.
  for (const match of text.matchAll(/(?<![.\w$])cpu\b(?=\s*[,}:=])/g)) {
    if (isDestructured(text, match.index)) hits.add(lineOf(match.index));
  }
  return [...hits];
}

/**
 * The oracle kernels behind the GPU-form filters, and every production file allowed to reference
 * them (their definition files aside), each with its reason. A new importer turns the test red.
 */
const ORACLE_KERNELS: Readonly<
  Record<string, Readonly<{ definedIn: string; allowed: Readonly<Record<string, string>> }>>
> = {
  gaussianBlurRgba8: {
    definedIn: 'src/filters/gaussian.ts',
    allowed: {
      'src/filters/filter-registry.ts': "Gaussian Blur's oracle definition (its `cpu`)",
      'src/filters/unsharp-mask.ts': 'the Unsharp Mask and High Pass oracles are defined from it',
      'src/tools/blur.ts': 'the Blur brush, on its own small region: not a filter (brief, known exceptions)',
    },
  },
  unsharpMask: {
    definedIn: 'src/filters/unsharp-mask.ts',
    allowed: {
      'src/filters/filter-registry.ts': "Unsharp Mask's oracle definition (its `cpu`)",
      'src/tools/sharpen.ts': 'the Sharpen brush, on its own small region: not a filter (brief, known exceptions)',
    },
  },
  highPass: {
    definedIn: 'src/filters/unsharp-mask.ts',
    allowed: { 'src/filters/filter-registry.ts': "High Pass's oracle definition (its `cpu`)" },
  },
  // PEWORK-1039: Reduce Color Fringing's byte oracle, and its float quality oracle, which nothing in production runs.
  reduceColorFringingInt: {
    definedIn: 'src/filters/defringe-int.ts',
    allowed: { 'src/filters/filter-registry.ts': "Reduce Color Fringing's oracle definition (its `cpu`)" },
  },
  reduceColorFringing: { definedIn: 'src/filters/reduce-color-fringing.ts', allowed: {} },
  defringeRgba8: {
    definedIn: 'src/util/defringe.ts',
    allowed: { 'src/filters/reduce-color-fringing.ts': 'the float quality oracle is defined from it' },
  },
  invertPixels: {
    definedIn: 'src/tools/invert.ts',
    // Its own file (`tools/invert.ts`) also runs it in production: Image ▸ Adjustments ▸ Invert, a
    // CPU command that is not a filter (brief, known exceptions).
    allowed: {
      'src/filters/filter-registry.ts': "Invert's oracle definition (its `cpu`)",
      'src/filters/filter-stack.ts': 'the version 1 stack oracle (`applyFilterStackCpu`)',
    },
  },
};

describe('source scan: the CPU functions are oracles', () => {
  it('scans a real tree (a broken walk would pass every rule below)', () => {
    const files = productionFiles(sourceRoot);
    expect(files).toContain('src/tools/filter.ts');
    expect(files).toContain('src/filters/gpu-filter-dispatch.ts');
    expect(files.some((file) => file.includes('__tests__'))).toBe(false);
  });

  it("an algorithm's cpu is reached only by the stack oracle and the no-GPU-form path, in any form", () => {
    const found = productionFiles(sourceRoot)
      .filter((file) => !(file in CPU_FIELD_ELSEWHERE))
      .flatMap((file) => cpuReaches(readFileSync(join(repositoryRoot, file), 'utf8')).map((hit) => `${file}: ${hit}`));
    expect(found).toEqual([
      'src/filters/filter-contract.ts: algorithm.cpu(raster, params, edge);',
      'src/filters/gpu-filter-dispatch.ts: return algorithm.cpu(raster, params, edge);',
    ]);
  });

  it('the files exempt from that scan still name cpu only as their own field', () => {
    for (const file of Object.keys(CPU_FIELD_ELSEWHERE)) {
      const source = code(readFileSync(join(repositoryRoot, file), 'utf8'));
      expect(source, file).not.toMatch(/filter-registry|filter-contract|FilterAlgorithm/);
    }
  });

  it.each([
    ['a call', 'algorithm.cpu(raster, params, edge);'],
    ['an optional call', 'algorithm.cpu?.(raster, params, edge);'],
    ['call', 'algorithm.cpu.call(null, raster, params, edge);'],
    ['apply', 'algorithm.cpu.apply(null, [raster, params, edge]);'],
    ['an optional member', 'const run = algorithm?.cpu;'],
    ['an alias', 'const run = algorithm.cpu;\nrun(raster, params, edge);'],
    ['a bracket', "algorithm['cpu'](raster, params, edge);"],
    ['a template bracket', 'algorithm[`cpu`](raster, params, edge);'],
    ['destructuring', 'const { cpu } = algorithm;\ncpu(raster, params, edge);'],
    ['a renamed destructuring', 'const { gpu, cpu: run } = algorithm;'],
    ['a multi-line destructuring', 'const {\n  gpu,\n  cpu,\n} = algorithm;'],
    ['a parameter', 'const go = ({ cpu }: FilterAlgorithm) => cpu(raster, params, edge);'],
    ['a function parameter', 'function go({ cpu, gpu }) {\n  return cpu(raster);\n}'],
    ['a nested destructuring', 'const { cpu, sliced: { plan } } = algorithm;'],
    ['a destructuring nested inside', 'const { gpu, inner: { cpu } } = wrapper;'],
    [
      'a parameter whose type holds parentheses',
      'const go = ({ cpu }: Readonly<{ cpu: (r: FilterRaster) => Uint8ClampedArray }>) => cpu(raster);',
    ],
    ['a parameter with a return type', 'const go = ({ cpu }: FilterAlgorithm): Uint8ClampedArray => cpu(raster);'],
  ])('the scan finds %s', (_label, source) => {
    expect(cpuReaches(source)).not.toEqual([]);
  });

  it.each([
    ['a definition', 'const algorithm = { cpu: (raster) => raster.data };'],
    ['a method type', '  cpu: (raster: FilterRaster) => Uint8ClampedArray;'],
    ['a backend name', "return { pixels, backend: 'cpu' };"],
    ['a literal type', "type Backend = 'webgl2' | 'cpu';"],
    ['a comment', '// algorithm.cpu(raster) is the oracle'],
    ['an object literal argument', 'register({ cpu: run, gpu: undefined });'],
    ['a typed variable', 'const vector: { cpu: number; gpu: number } = totals;'],
    ['a nested definition', 'const definition = { algorithms: { 1: { cpu: (raster) => raster.data } } };'],
    ['an object literal returned', 'return { cpu, gpu };'],
  ])('the scan passes %s', (_label, source) => {
    expect(cpuReaches(source)).toEqual([]);
  });

  it('the no-GPU-form path refuses an algorithm with a GPU form before its one cpu call', () => {
    const source = code(readFileSync(join(sourceRoot, 'filters/gpu-filter-dispatch.ts'), 'utf8'));
    const body = source.slice(source.indexOf('export const runCpuOnlyFilter'));
    const guard = body.indexOf('if (algorithm.gpu !== undefined)');
    const call = body.indexOf('algorithm.cpu(');
    expect(guard).toBeGreaterThan(0);
    expect(call).toBeGreaterThan(guard);
    expect(body.slice(guard, call)).toContain('throw new FilterGpuUnavailableError');
  });

  it.each(Object.entries(ORACLE_KERNELS))(
    'the oracle kernel %s is referenced only by its allow-list',
    (name, kernel) => {
      const pattern = new RegExp(`\\b${name}\\b`);
      const referencing = productionFiles(sourceRoot).filter(
        (file) => file !== kernel.definedIn && pattern.test(code(readFileSync(join(repositoryRoot, file), 'utf8')))
      );
      expect(referencing).toEqual(Object.keys(kernel.allowed).sort());
    }
  );

  it('applyFilterStackV2 has no default run: leaving it out cannot reach the CPU reference', () => {
    const source = code(readFileSync(join(sourceRoot, 'filters/filter-contract.ts'), 'utf8'));
    const signature = source.slice(source.indexOf('export function applyFilterStackV2('));
    const parameters = signature.slice(0, signature.indexOf('): Uint8ClampedArray'));
    expect(parameters).toMatch(/\brun: FilterAlgorithmRun\s*$/);
  });

  it('the CPU stack oracles are referenced only where they are defined', () => {
    const hits = occurrences(/\b(applyFilterStackCpu|applyFilterStackV2Cpu|runFilterCpu)\b/);
    expect(hits.length).toBeGreaterThan(0);
    for (const hit of hits) {
      expect(['src/filters/filter-stack.ts', 'src/filters/filter-contract.ts'], hit).toContain(hit.split(':')[0]);
    }
  });

  it('the filter processor and the dialog hold no CPU fallback', () => {
    for (const file of ['src/tools/filter.ts', 'src/hooks/useFilterDialog.ts', 'src/hooks/raster-command-refusal.ts']) {
      const source = code(readFileSync(join(repositoryRoot, file), 'utf8'));
      expect(source, file).not.toMatch(
        /applyFilterStackCpu|runFilterOnGpuOrCpu|FILTER_DIALOG_CPU_MAX_PIXELS|cpuMaxPixels/
      );
      expect(source, file).not.toMatch(/\.cpu\s*\(/);
    }
  });

  it('the runner no longer imports the Gaussian oracle, and nothing calls its old fallback helper', () => {
    const runner = code(readFileSync(join(sourceRoot, 'filters/webgl2-filter-runner.ts'), 'utf8'));
    expect(runner).not.toMatch(/\bgaussianBlurRgba8\b(?!Accelerated)/);
    for (const hit of occurrences(/\bgaussianBlurRgba8Accelerated\b/)) {
      expect(hit.split(':')[0], hit).toBe('src/filters/webgl2-filter-runner.ts');
    }
  });
});

describe('behaviour: every GPU-form algorithm is refused without a GPU, its cpu never called', () => {
  const spies: ReturnType<typeof vi.spyOn>[] = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  const withGpuForm = registeredFilterTypes().flatMap((type) => {
    const definition = getFilterDefinition(type);
    return Object.entries(definition.algorithms)
      .filter(([, algorithm]) => algorithm.gpu !== undefined)
      .map(([algo]) => [type, Number(algo)] as const);
  });

  it('there is something to check: Invert, Gaussian Blur, Unsharp Mask, High Pass and Reduce Color Fringing', () => {
    expect(withGpuForm.map(([type]) => type).sort()).toEqual(
      ['adjustment.invert', 'blur.gaussian', 'other.fringe-reduction', 'other.high-pass', 'sharpen.unsharp-mask'].sort()
    );
  });

  it.each(withGpuForm)('%s algo %i', (type, algo) => {
    const definition = getFilterDefinition(type);
    const algorithm = definition.algorithms[algo]!;
    const params: FilterParams = Object.fromEntries(definition.params.map((schema) => [schema.key, schema.default]));
    const cpu = vi.spyOn(algorithm, 'cpu');
    spies.push(cpu);
    const raster = { width: 2, height: 2, data: new Uint8ClampedArray(16).fill(90) };
    let thrown: unknown;
    try {
      runFilterAlgorithm(algorithm, raster, params, 'clamp');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(FilterGpuUnavailableError);
    expect((thrown as FilterGpuUnavailableError).reason).toBe('no-webgl2');
    expect(cpu).not.toHaveBeenCalled();
  });
});
