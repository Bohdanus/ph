/**
 * Below `md` the footer shows only the reason a command was refused, and only while there is one (PEWORK-1347).
 * jsdom evaluates no media query and does no layout, so a class-name check alone would pass for any typo. These tests
 * run the app's own Tailwind pipeline over Footer.tsx (the `md` boundary pinned in px as `src/index.scss` pins it),
 * read back the stylesheet it emits, and work out, for a viewport width and for light or dark, which declaration wins
 * for the footer and the reason: display, position, pointer-events, z-index, wrapping, border, padding, background.
 * That is a small model of the cascade for those properties, not a browser. Sizes, overlap with the tool sheet, safe
 * areas and the stacking of unrelated elements are not looked at here.
 */
import { execFileSync } from 'node:child_process';
import { render, screen } from '@testing-library/react';
import postcss from 'postcss';
import { act } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import Footer from '../Footer.tsx';
import {
  clearCommandStatus,
  commandStatusScope,
  reportCommandRefusal,
  setCommittedCommandScope,
} from '../../../hooks/command-status-store.ts';
import { MOBILE_MEDIA_QUERY } from '../../../hooks/useMediaQuery.ts';
import { rasterCommandFailure, type RasterCommandRefusal } from '../../../hooks/raster-command-refusal.ts';
import { RasterCommandNotice } from '../../ToolbarsRight/RasterCommandNotice.tsx';

const store = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [store.state, vi.fn()],
}));

const baseState = {
  hasImage: true,
  totalSize: { width: 800, height: 600 },
  documentId: 'doc-1',
  documentRevision: 1,
  branchRevision: 0,
  historyIndex: 2,
  activeLayerId: 'layer-1',
};
type State = typeof baseState;
const scopeOf = (state: State) => commandStatusScope(state);

/** The mobile header is `h-12` (12 spacing units), the tool sheet `z-40` and the drawers and dialogs `z-50`. */
const HEADER_UNITS = 12;
const TOOL_SHEET_Z = 40;
const DRAWER_Z = 50;

// ---- A small model of the stylesheet Tailwind emits for Footer.tsx -----------------------------------------------

type Rule = {
  selector: string;
  query: string | null;
  layer: number;
  specificity: readonly [number, number];
  order: number;
  declarations: Readonly<Record<string, string>>;
};

const cwd = process.cwd();

/** The app's own Tailwind pipeline, run in a separate Node process: its loader cannot be imported under the runner. */
const COMPILE = `
import postcss from 'postcss';
import tailwindcss from '@tailwindcss/postcss';
const cwd = process.argv[1];
const input = [
  "@import 'tailwindcss' source(none);",
  "@source './src/components/Footer/Footer.tsx';",
  '@theme { --breakpoint-md: 768px; --breakpoint-lg: 1024px; }',
  '@custom-variant dark (&:where(.dark, .dark *));',
].join('\\n');
const result = await postcss([tailwindcss({ base: cwd })]).process(input, { from: cwd + '/footer-model.css' });
process.stdout.write(result.css);
`;

function emitStylesheet(): Rule[] {
  const css = execFileSync(process.execPath, ['--input-type=module', '-e', COMPILE, cwd], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 20_000,
  });
  const root = postcss.parse(css);
  let layers: string[] = [];
  root.walkAtRules('layer', (atRule) => {
    if (layers.length === 0 && atRule.nodes === undefined) layers = atRule.params.split(',').map((name) => name.trim());
  });
  const rules: Rule[] = [];
  root.walkRules((rule) => {
    const ancestors: { name: string; params: string }[] = [];
    for (let parent = rule.parent; parent && parent.type !== 'root'; parent = parent.parent) {
      if (parent.type === 'atrule') {
        const atRule = parent as postcss.AtRule;
        ancestors.push({ name: atRule.name, params: atRule.params });
      }
    }
    if (ancestors.some(({ name }) => name === 'supports' || name === 'keyframes' || name === 'property')) return;
    const media = ancestors.filter(({ name }) => name === 'media');
    if (media.length > 1) throw new Error('nested media queries are not modelled');
    const layerName = ancestors.find(({ name }) => name === 'layer')?.params;
    const declarations: Record<string, string> = {};
    for (const node of rule.nodes) if (node.type === 'decl') declarations[node.prop] = node.value;
    for (const selector of splitSelectors(rule.selector)) {
      rules.push({
        selector,
        query: media[0]?.params ?? null,
        layer: layerName === undefined ? layers.length : layers.indexOf(layerName),
        specificity: specificity(selector),
        order: rules.length,
        declarations,
      });
    }
  });
  return rules;
}

function splitSelectors(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < list.length; index += 1) {
    const char = list[index];
    if (char === '\\') index += 1;
    else if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push(list.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(list.slice(start).trim());
  return parts;
}

/** Enough of CSS specificity for this stylesheet: `:where()` counts for nothing, `:is/:not/:has` for their argument. */
function specificity(selector: string): readonly [number, number] {
  let rest = selector;
  for (let at = rest.indexOf(':where('); at !== -1; at = rest.indexOf(':where(')) {
    let depth = 0;
    let end = at + ':where'.length;
    for (; end < rest.length; end += 1) {
      if (rest[end] === '(') depth += 1;
      if (rest[end] === ')' && --depth === 0) break;
    }
    rest = rest.slice(0, at) + rest.slice(end + 1);
  }
  rest = rest.replace(/:(is|not|has)\(/g, '(');
  let classes = 0;
  rest = rest.replace(/\.(?:\\.|[\w-])+/g, () => {
    classes += 1;
    return '';
  });
  const attributes = (rest.match(/\[[^\]]*\]/g) ?? []).length;
  rest = rest.replace(/\[[^\]]*\]/g, '');
  const pseudoClasses = (rest.match(/(?<!:):[\w-]+/g) ?? []).length;
  const types = (rest.match(/(^|[\s>+~(])[a-z][\w-]*/g) ?? []).length;
  return [classes + attributes + pseudoClasses, types];
}

function applies(query: string | null, width: number): boolean {
  if (query === null) return true;
  const parsed = /^\(width\s*<\s*(\d+)px\)$/.exec(query.trim());
  if (!parsed) throw new Error(`media query not modelled: ${query}`);
  return width < Number(parsed[1]);
}

const outranks = (a: Rule, b: Rule) =>
  a.layer !== b.layer
    ? a.layer > b.layer
    : a.specificity[0] !== b.specificity[0]
      ? a.specificity[0] > b.specificity[0]
      : a.specificity[1] !== b.specificity[1]
        ? a.specificity[1] > b.specificity[1]
        : a.order > b.order;

/** Browser-only pseudo-classes in the base layer (`:-moz-ui-invalid`) are not selectable here, and match nothing. */
const matches = (element: Element, selector: string) => {
  try {
    return element.matches(selector);
  } catch {
    return false;
  }
};

/** The declaration that wins for `element` at `width` among those that set any of `properties` (a shorthand and its longhands compete). */
const winning = (
  rules: readonly Rule[],
  element: Element,
  width: number,
  ...properties: string[]
): { property: string; value: string } | undefined => {
  let winner: { rule: Rule; property: string } | undefined;
  for (const rule of rules) {
    const property = properties.find((name) => name in rule.declarations);
    if (property === undefined || !applies(rule.query, width) || !matches(element, rule.selector)) continue;
    if (!winner || outranks(rule, winner.rule)) winner = { rule, property };
  }
  return winner && { property: winner.property, value: winner.rule.declarations[winner.property]! };
};
const styleOf = (rules: readonly Rule[], element: Element, width: number, property: string) =>
  winning(rules, element, width, property)?.value;

/** Not `display: none`, itself or on any ancestor up to the container the test rendered into. */
const isDisplayed = (rules: readonly Rule[], element: Element, width: number, container: Element): boolean => {
  for (let node: Element | null = element; node && node !== container.parentElement; node = node.parentElement) {
    if (styleOf(rules, node, width, 'display') === 'none') return false;
  }
  return true;
};

let rules: readonly Rule[] = [];
beforeAll(() => {
  rules = emitStylesheet();
});

// ---- Rendering ---------------------------------------------------------------------------------------------------

const WIDTHS = [320, 375, 767, 768, 1024] as const;
const isNarrow = (width: number) => width < 768;

const refusalA = rasterCommandFailure('invert', 'commit-refused');
const refusalB = rasterCommandFailure('invert', 'stage-failed');
const lockedRefusal: RasterCommandRefusal = {
  code: 'locked',
  message: 'Invert cannot change a locked layer. Unlock it in the Layers panel first.',
};

const footerOf = (container: HTMLElement) => container.querySelector('footer[data-chrome="footer"]')!;
const noticeOf = (container: HTMLElement) => container.querySelector('[data-testid="footer-command-status"]');
const dimensionsOf = (container: HTMLElement) => container.querySelector('[data-testid="footer-dimensions"]');
const copyrightOf = (container: HTMLElement) =>
  [...container.querySelectorAll('span')].find((span) => span.textContent === '© 2025 Photo App')!;

beforeEach(() => {
  store.state = { ...baseState, totalSize: { ...baseState.totalSize } };
});
afterEach(() => {
  document.documentElement.classList.remove('dark');
  act(() => clearCommandStatus());
  setCommittedCommandScope(null);
});

describe('Footer below and at the md boundary', () => {
  it('emits every mobile rule inside the very query the app mounts its mobile shell on', () => {
    const queries = new Set(rules.filter(({ query }) => query !== null).map(({ query }) => query));
    expect([...queries]).toEqual([MOBILE_MEDIA_QUERY]);
    // Without a rule for the reason's own selector the rest of this file would be checking nothing.
    expect(rules.some(({ selector }) => selector.includes('footer-command-status'))).toBe(true);
  });

  it.each(WIDTHS)('at %ipx: with nothing to say the footer is hidden only below md', (width) => {
    const { container } = render(<Footer />);

    expect(noticeOf(container)).toBeNull();
    expect(isDisplayed(rules, footerOf(container), width, container)).toBe(!isNarrow(width));
    if (!isNarrow(width)) {
      expect(isDisplayed(rules, dimensionsOf(container)!, width, container)).toBe(true);
      expect(isDisplayed(rules, copyrightOf(container), width, container)).toBe(true);
    }
  });

  it.each(WIDTHS)('at %ipx: a reason is announced once, and the rest of the footer follows the viewport', (width) => {
    const { container } = render(<Footer />);
    act(() => reportCommandRefusal(lockedRefusal, scopeOf(baseState)));

    const notice = noticeOf(container)!;
    const footer = footerOf(container);
    expect(container.querySelectorAll('[data-testid="footer-command-status"]')).toHaveLength(1);
    expect(screen.getAllByRole('status')).toEqual([notice]);
    expect(screen.getAllByText(lockedRefusal.message)).toHaveLength(1);
    expect(notice).toHaveAttribute('aria-live', 'polite');
    expect(notice).toHaveAttribute('data-code', 'locked');
    expect(isDisplayed(rules, footer, width, container)).toBe(true);
    expect(isDisplayed(rules, notice, width, container)).toBe(true);

    if (isNarrow(width)) {
      expect(isDisplayed(rules, dimensionsOf(container)!, width, container)).toBe(false);
      expect(isDisplayed(rules, copyrightOf(container), width, container)).toBe(false);
      expect(styleOf(rules, footer, width, 'position')).toBe('fixed');
      expect(styleOf(rules, footer, width, 'pointer-events')).toBe('none');
      expect(styleOf(rules, footer, width, 'inset-inline')).toBe('0px');
      const top = /^calc\(var\(--spacing\) \* (\d+)\)$/.exec(styleOf(rules, footer, width, 'top') ?? '');
      expect(Number(top?.[1])).toBeGreaterThanOrEqual(HEADER_UNITS);
      const layer = Number(styleOf(rules, footer, width, 'z-index'));
      expect(layer).toBeGreaterThan(TOOL_SHEET_Z);
      expect(layer).toBeLessThan(DRAWER_Z);
      expect(styleOf(rules, notice, width, 'white-space')).toBe('normal');
      expect(styleOf(rules, notice, width, 'overflow')).toBe('visible');
    } else {
      expect(isDisplayed(rules, dimensionsOf(container)!, width, container)).toBe(true);
      expect(isDisplayed(rules, copyrightOf(container), width, container)).toBe(true);
      expect(styleOf(rules, footer, width, 'position')).toBeUndefined();
      expect(styleOf(rules, footer, width, 'pointer-events')).toBeUndefined();
      expect(styleOf(rules, notice, width, 'white-space')).toBe('nowrap');
      expect(styleOf(rules, notice, width, 'overflow')).toBe('hidden');
    }
  });

  it.each([false, true])(
    'draws the reason as a floating chip below md and as the old footer strip from md up (dark: %s)',
    (dark) => {
      if (dark) document.documentElement.classList.add('dark');
      const { container } = render(<Footer />);
      act(() => reportCommandRefusal(refusalA, scopeOf(baseState)));
      const footer = footerOf(container);
      const notice = noticeOf(container)!;
      const surface = (element: Element, width: number) => styleOf(rules, element, width, 'background-color') ?? '';

      // Below md the bar around the reason has no box of its own: no border, no padding, no fill.
      expect(winning(rules, footer, 375, 'border-width', 'border-top-width')).toEqual({
        property: 'border-width',
        value: '0px',
      });
      expect(styleOf(rules, footer, 375, 'padding-block')).toBe('0px');
      expect(surface(footer, 375)).toBe('transparent');
      // The reason is a solid chip there (nothing translucent over the canvas) and keeps its one-line height from md up.
      expect(surface(notice, 375)).not.toBe('');
      expect(surface(notice, 375)).not.toContain('color-mix');
      expect(styleOf(rules, notice, 375, 'box-shadow')).toBeDefined();
      expect(styleOf(rules, notice, 375, 'padding-block')).toBeDefined();

      expect(winning(rules, footer, 768, 'border-width', 'border-top-width')).toEqual({
        property: 'border-top-width',
        value: '1px',
      });
      expect(styleOf(rules, footer, 768, 'padding-block')).not.toBe('0px');
      expect(surface(footer, 768)).not.toBe('transparent');
      expect(styleOf(rules, notice, 768, 'line-height')).toBe('18px');
      expect(styleOf(rules, notice, 768, 'border-width')).toBe('1px');
      expect(styleOf(rules, notice, 768, 'box-shadow')).toBeUndefined();
      expect(styleOf(rules, notice, 768, 'padding-block')).toBeUndefined();
      if (dark) expect(surface(notice, 768)).toContain('color-mix');
    }
  );

  it('keeps the reason in the footer on narrow screens even with no image dimensions to show', () => {
    store.state = { ...store.state, totalSize: { width: 0, height: 0 } };
    const { container } = render(<Footer />);
    act(() => reportCommandRefusal(refusalA, scopeOf(baseState)));

    expect(isDisplayed(rules, noticeOf(container)!, 375, container)).toBe(true);
    expect(dimensionsOf(container)).toBeNull();
  });

  it('shows no reason, and a hidden footer on a phone, without a document', () => {
    store.state = { ...store.state, hasImage: false };
    const { container } = render(<Footer />);
    act(() => reportCommandRefusal(refusalA, scopeOf(baseState)));

    expect(noticeOf(container)).toBeNull();
    expect(isDisplayed(rules, footerOf(container), 375, container)).toBe(false);
  });

  it('does not repeat a reason the panel of a panel-bearing command shows for itself', () => {
    const curves = rasterCommandFailure('curves', 'commit-refused');
    const { container } = render(
      <>
        <RasterCommandNotice id="curves-status" refusal={curves} />
        <Footer />
      </>
    );
    act(() => reportCommandRefusal(refusalA, scopeOf(baseState)));

    const announcers = screen.getAllByRole('status');
    expect(announcers.map((node) => node.textContent)).toEqual([curves.message, refusalA.message]);
    expect(screen.getAllByText(refusalA.message)).toHaveLength(1);
    expect(isDisplayed(rules, noticeOf(container)!, 375, container)).toBe(true);
  });
});

// ---- A seeded walk through the states of the status, against a reference of the documented rules ------------------

function mulberry32(seed: number) {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(value ^ (value >>> 15), value | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Footer status states, walked from a seed', () => {
  const SEEDS = [20261226, 7, 1347];
  const STEPS = 90;
  const scopes: readonly State[] = [
    baseState,
    { ...baseState, activeLayerId: 'layer-2' },
    { ...baseState, historyIndex: 3 },
    { ...baseState, activeLayerId: 'layer-2', historyIndex: 3 },
  ];
  const reasons = [refusalA, refusalB, lockedRefusal, rasterCommandFailure('invert', 'cancelled')];

  it.each(SEEDS)('seed %i: one visible reason, or none, exactly as the scope rules say, at every width', (seed) => {
    const random = mulberry32(seed);
    const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
    let view = render(<Footer />);

    // The reference: a reason is kept for the scope it was reported in, dropped when that scope is left, on a clear
    // and when the footer goes away, refused when it arrives for a scope already left while the footer is there, and
    // shown only in the scope the footer has committed.
    let committed: string | null = scopeOf(baseState);
    let stored: { scope: string; text: string } | null = null;
    const trail: string[] = [];

    for (let step = 0; step < STEPS; step += 1) {
      const roll = random();
      if (roll < 0.28) {
        const reason = pick(reasons);
        trail.push(`report ${reason.code}`);
        act(() => reportCommandRefusal(reason, committed!));
        stored = { scope: committed!, text: reason.message };
      } else if (roll < 0.36) {
        const reason = pick(reasons);
        const elsewhere = scopeOf(pick(scopes.filter((state) => scopeOf(state) !== committed)));
        trail.push(`late report ${reason.code}`);
        act(() => reportCommandRefusal(reason, elsewhere));
      } else if (roll < 0.5) {
        trail.push('clear');
        act(() => clearCommandStatus());
        stored = null;
      } else if (roll < 0.6) {
        // The footer goes away, a command is refused meanwhile (nothing is committed, so it is kept), and the footer
        // comes back in some scope: the reason is shown only if that is the scope it was reported in.
        const reason = pick(reasons);
        const reportedIn = pick(scopes);
        const back = pick(scopes);
        trail.push(`remount ${reason.code}`);
        view.unmount();
        act(() => reportCommandRefusal(reason, scopeOf(reportedIn)));
        store.state = { ...store.state, ...back };
        view = render(<Footer />);
        committed = scopeOf(back);
        stored = { scope: scopeOf(reportedIn), text: reason.message };
      } else {
        const next = pick(scopes);
        trail.push('move');
        if (stored?.scope === committed && scopeOf(next) !== committed) stored = null;
        committed = scopeOf(next);
        store.state = { ...store.state, ...next };
        view.rerender(<Footer />);
      }

      const container = view.container;
      const expected = stored && stored.scope === committed ? stored.text : null;
      const message = `seed ${seed} step ${step}: ${trail.slice(-6).join(' > ')}`;
      const notices = container.querySelectorAll('[data-testid="footer-command-status"]');
      expect(notices.length, message).toBe(expected === null ? 0 : 1);
      expect(screen.queryAllByRole('status').length, message).toBe(expected === null ? 0 : 1);
      if (expected !== null) expect(notices[0]!.textContent, message).toBe(expected);
      for (const width of [WIDTHS[1], WIDTHS[3]]) {
        expect(isDisplayed(rules, footerOf(container), width, container), `${message} @${width}`).toBe(
          expected !== null || !isNarrow(width)
        );
        if (expected !== null) {
          expect(isDisplayed(rules, notices[0]!, width, container), `${message} @${width}`).toBe(true);
        }
      }
    }
  });
});
