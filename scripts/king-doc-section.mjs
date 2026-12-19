#!/usr/bin/env node
import { constants } from 'node:fs';
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MAX_BYTES = 3072;

export const EXIT_CODES = Object.freeze({
  OK: 0,
  USAGE: 2,
  AMBIGUOUS: 3,
  NOT_FOUND: 4,
  READ_ERROR: 5,
});

export class DocSectionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DocSectionError';
    this.code = code;
    this.details = details;
  }
}

const isInside = (root, target) => {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
};

function safeFilePath(repoRoot, relativePath) {
  if (
    typeof relativePath !== 'string' ||
    relativePath.length === 0 ||
    relativePath.includes('\0') ||
    relativePath.includes('\\') ||
    path.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath)
  ) {
    throw new DocSectionError('READ_ERROR', 'file path must be a repository-relative Markdown path');
  }
  const segments = relativePath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new DocSectionError('READ_ERROR', 'file path must not contain empty, current, or parent segments');
  }
  if (path.extname(relativePath).toLowerCase() !== '.md') {
    throw new DocSectionError('READ_ERROR', 'only .md files can be read');
  }

  let root;
  try {
    root = realpathSync(repoRoot);
  } catch (error) {
    throw new DocSectionError('READ_ERROR', `repository root cannot be resolved: ${error.message}`);
  }
  const target = path.resolve(root, ...segments);
  if (!isInside(root, target) || target === root) {
    throw new DocSectionError('READ_ERROR', 'file path resolves outside the repository');
  }
  return { root, target, segments };
}

/** Read a regular in-repository Markdown file without accepting symlinked path components. */
export function readMarkdownFile(repoRoot, relativePath) {
  const { root, target, segments } = safeFilePath(repoRoot, relativePath);
  let current = root;
  try {
    for (let index = 0; index < segments.length; index += 1) {
      current = path.join(current, segments[index]);
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) throw new DocSectionError('READ_ERROR', 'symlinked Markdown paths are not allowed');
      if (index < segments.length - 1 && !stat.isDirectory()) {
        throw new DocSectionError('READ_ERROR', 'every parent path component must be a directory');
      }
      if (index === segments.length - 1 && !stat.isFile()) {
        throw new DocSectionError('READ_ERROR', 'requested Markdown path is not a regular file');
      }
    }

    const resolved = realpathSync(target);
    if (!isInside(root, resolved)) throw new DocSectionError('READ_ERROR', 'file resolves outside the repository');
    const expected = statSync(resolved);
    if (!expected.isFile()) throw new DocSectionError('READ_ERROR', 'requested Markdown path is not a regular file');
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    const descriptor = openSync(target, constants.O_RDONLY | noFollow);
    try {
      const opened = fstatSync(descriptor);
      const openedPath = realpathSync(target);
      const afterOpen = statSync(openedPath);
      if (
        !isInside(root, openedPath) ||
        openedPath !== resolved ||
        !opened.isFile() ||
        opened.dev !== expected.dev ||
        opened.ino !== expected.ino ||
        opened.dev !== afterOpen.dev ||
        opened.ino !== afterOpen.ino
      ) {
        throw new DocSectionError('READ_ERROR', 'Markdown path changed while it was being opened');
      }
      return readFileSync(descriptor, 'utf8');
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    if (error instanceof DocSectionError) throw error;
    throw new DocSectionError('READ_ERROR', `cannot read ${relativePath}: ${error.message}`);
  }
}

function decodeEntity(entity) {
  if (entity.startsWith('#x') || entity.startsWith('#X')) {
    const value = Number.parseInt(entity.slice(2), 16);
    return Number.isInteger(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : `&${entity};`;
  }
  if (entity.startsWith('#')) {
    const value = Number.parseInt(entity.slice(1), 10);
    return Number.isInteger(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : `&${entity};`;
  }
  return { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"' }[entity] ?? `&${entity};`;
}

function visibleHeadingText(raw) {
  let value = raw
    .trim()
    .replace(/\s+#+\s*$/, '')
    .trim();
  const codeSpans = [];
  value = value.replace(/(`+)([\s\S]*?)\1/g, (_, delimiter, content) => {
    const index = codeSpans.push(content) - 1;
    return `\uE000${index}\uE001`;
  });
  value = value
    .replace(/!\[([\s\S]*?)\]\([^)]*\)/g, '$1')
    .replace(/!\[([\s\S]*?)\]\[[^\]]*\]/g, '$1')
    .replace(/\[([\s\S]*?)\]\([^)]*\)/g, '$1')
    .replace(/\[([\s\S]*?)\]\[[^\]]*\]/g, '$1')
    .replace(/<!--([\s\S]*?)-->/g, '')
    .replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/gi, '$1')
    .replace(/<([A-Za-z0-9.+_-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})>/g, '$1')
    .replace(/<\/?[A-Za-z][A-Za-z0-9:-]*(?:\s[^<>]*?)?\s*\/?>/g, '')
    .replace(/&([A-Za-z][A-Za-z0-9]+|#x[0-9A-Fa-f]+|#X[0-9A-Fa-f]+|#\d+);/g, (_, entity) => decodeEntity(entity));
  for (let pass = 0; pass < 4; pass += 1) {
    const previous = value;
    value = value
      .replace(/(?<![\p{L}\p{N}_\\])(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1(?![\p{L}\p{N}_\\])/gu, '$2')
      .replace(/(^|[^\p{L}\p{N}_\\])([*_])(?=\S)([\s\S]*?\S)\2(?![\p{L}\p{N}_\\])/gu, '$1$3');
    if (value === previous) break;
  }
  value = value.replace(/\\([\\`*_{}\[\]()#+\-.!])/g, '$1');
  value = value
    .replace(/\uE000(\d+)\uE001/g, (_, index) => codeSpans[Number(index)])
    .replace(/\s+/g, ' ')
    .trim();
  return value;
}

function slugBase(text) {
  let slug = '';
  for (const character of text.toLowerCase()) {
    if (/\s/u.test(character)) slug += '-';
    else if (/[\p{L}\p{N}\p{M}_-]/u.test(character)) slug += character;
  }
  return slug;
}

function assignAnchors(headings) {
  const used = new Set();
  const counts = new Map();
  return headings.map((heading) => {
    const base = slugBase(heading.text);
    let anchor = base;
    let suffix = counts.get(base) ?? 0;
    while (used.has(anchor)) {
      suffix += 1;
      anchor = `${base}-${suffix}`;
    }
    counts.set(base, suffix);
    used.add(anchor);
    return { ...heading, anchor };
  });
}

const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
function htmlBlockStart(line) {
  const content = /^ {0,3}(.*)$/.exec(line)?.[1] ?? '';
  if (content.startsWith('<!--')) return { end: '-->' };
  if (content.startsWith('<?')) return { end: '?>' };
  if (content.startsWith('<![CDATA[')) return { end: ']]>' };
  if (/^<![A-Z]/.test(content)) return { end: '>' };

  const rawTag = /^<(script|pre|style|textarea)(?:[ \t][^<>]*?)?\s*>/i.exec(content);
  if (rawTag && !/\/\s*>$/.test(rawTag[0])) return { tag: rawTag[1].toLowerCase() };

  const blockTag = /^<\/?([A-Za-z][A-Za-z0-9-]*)(?:[ \t][^<>]*?)?\s*\/?>/.exec(content);
  if (blockTag) return { blankLine: true };
  return null;
}

function htmlBlockEnds(line, block) {
  if (block.blankLine) return line.trim() === '';
  if (block.tag) return new RegExp(`<\\/${block.tag}\\s*>`, 'i').test(line);
  return line.includes(block.end);
}

function fenceStart(line) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  if (match[1][0] === '`' && match[2].includes('`')) return null;
  return { marker: match[1][0], length: match[1].length };
}

function isFenceEnd(line, fence) {
  const expression = fence.marker === '`' ? /^ {0,3}(`+)[ \t]*$/ : /^ {0,3}(~+)[ \t]*$/;
  const match = expression.exec(line);
  return Boolean(match && match[1].length >= fence.length);
}

/** Find ATX and Setext headings outside fenced code blocks. Lines are one-based in the result. */
export function parseMarkdownHeadings(markdown) {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const starts = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }

  const headings = [];
  let fence = null;
  let htmlBlock = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (htmlBlock) {
      if (htmlBlockEnds(line, htmlBlock)) htmlBlock = null;
      continue;
    }
    if (fence) {
      if (isFenceEnd(line, fence)) fence = null;
      continue;
    }
    const opening = fenceStart(line);
    if (opening) {
      fence = opening;
      continue;
    }

    const openingHtmlBlock = htmlBlockStart(line);
    if (openingHtmlBlock) {
      if (!htmlBlockEnds(line, openingHtmlBlock)) htmlBlock = openingHtmlBlock;
      continue;
    }

    const atx = ATX.exec(line);
    if (atx) {
      headings.push({
        level: atx[1].length,
        text: visibleHeadingText(atx[2] ?? ''),
        line: index + 1,
        startOffset: starts[index],
      });
      continue;
    }

    const underline = lines[index + 1] ? SETEXT.exec(lines[index + 1]) : null;
    if (underline && line.trim().length > 0 && !THEMATIC_BREAK.test(line)) {
      headings.push({
        level: underline[1][0] === '=' ? 1 : 2,
        text: visibleHeadingText(line),
        line: index + 1,
        startOffset: starts[index],
      });
      index += 1;
    }
  }
  return assignAnchors(headings);
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

function truncatedOutput(section, maxBytes, firstLine) {
  const sectionBytes = utf8Bytes(section);
  let line = firstLine;
  let prefixBytes = 0;
  let offset = 0;
  let bestBoundary = null;
  for (const character of section) {
    prefixBytes += utf8Bytes(character);
    offset += character.length;
    if (character === '\n') {
      line += 1;
      if (prefixBytes >= sectionBytes) continue;
      const marker = `[TRUNCATED: next source line ${line}]\n`;
      const bytes = prefixBytes + utf8Bytes(marker);
      if (bytes <= maxBytes) bestBoundary = { offset, marker, bytes };
      else break;
    }
  }
  if (bestBoundary) {
    return {
      output: section.slice(0, bestBoundary.offset) + bestBoundary.marker,
      bytes: bestBoundary.bytes,
      truncated: true,
    };
  }

  prefixBytes = 0;
  let currentLine = firstLine;
  let currentLineBytes = 0;
  let bestPartial = null;
  offset = 0;
  for (const character of section) {
    const characterBytes = utf8Bytes(character);
    prefixBytes += characterBytes;
    offset += character.length;
    if (character === '\n') {
      currentLine += 1;
      currentLineBytes = 0;
      continue;
    }
    currentLineBytes += characterBytes;
    if (prefixBytes >= sectionBytes) break;
    const marker = `[TRUNCATED: source line ${currentLine} continues after ${currentLineBytes} UTF-8 bytes]\n`;
    const bytes = prefixBytes + 1 + utf8Bytes(marker);
    if (bytes <= maxBytes) bestPartial = { offset, marker, bytes };
    else break;
  }
  if (!bestPartial) {
    throw new DocSectionError(
      'READ_ERROR',
      `maximum output size is too small to include a truncation marker (minimum 64 bytes)`
    );
  }
  return {
    output: `${section.slice(0, bestPartial.offset)}\n${bestPartial.marker}`,
    bytes: bestPartial.bytes,
    truncated: true,
  };
}

export function extractMarkdownSection(markdown, selector, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 64) {
    throw new DocSectionError('USAGE', 'max bytes must be a safe integer of at least 64');
  }
  if (typeof selector !== 'string' || selector.length === 0) {
    throw new DocSectionError('USAGE', 'heading text or #anchor is required');
  }
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const headings = parseMarkdownHeadings(normalized);
  const byAnchor = selector.startsWith('#');
  const requested = byAnchor ? selector.slice(1) : selector;
  const matches = headings.filter((heading) => (byAnchor ? heading.anchor === requested : heading.text === requested));
  if (matches.length === 0) {
    throw new DocSectionError('NOT_FOUND', `heading ${JSON.stringify(selector)} was not found`, {
      selector,
    });
  }
  if (matches.length > 1) {
    throw new DocSectionError('AMBIGUOUS', `heading ${JSON.stringify(selector)} matches multiple sections`, {
      candidates: matches.map(({ line, anchor, text }) => ({ line, anchor, text })),
    });
  }

  const heading = matches[0];
  const position = headings.indexOf(heading);
  const next = headings.slice(position + 1).find((candidate) => candidate.level <= heading.level);
  const endOffset = next ? next.startOffset : normalized.length;
  const section = normalized.slice(heading.startOffset, endOffset);
  if (utf8Bytes(section) <= maxBytes) {
    return { text: section, heading, truncated: false, bytes: utf8Bytes(section) };
  }
  const truncated = truncatedOutput(section, maxBytes, heading.line);
  return { text: truncated.output, heading, truncated: true, bytes: truncated.bytes };
}

export function usage() {
  return (
    'Usage: node scripts/king-doc-section.mjs <repo-relative-file.md> <exact-heading|#anchor> [--max-bytes N]\n' +
    `Default output limit: ${DEFAULT_MAX_BYTES} UTF-8 bytes. Use --max-bytes N to raise it. Truncated output includes a continuation line or byte position.\n` +
    'Exit codes: 2 usage or invalid limit, 3 ambiguous heading, 4 heading not found, 5 path/read error.\n'
  );
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return { help: true };
  if (argv[0] === '--help' || argv[0] === '-h' || argv[0] === '--max-bytes') {
    throw new DocSectionError('USAGE', 'options must follow the file and heading selector');
  }
  if (argv.length < 2) throw new DocSectionError('USAGE', 'file path and heading selector are required');
  const [file, selector, ...rest] = argv;
  if (selector === '--help' || selector === '-h') {
    throw new DocSectionError('USAGE', 'help must be used alone');
  }
  let maxBytes = DEFAULT_MAX_BYTES;
  if (rest.length) {
    if (rest.length !== 2 || rest[0] !== '--max-bytes' || !/^\d+$/.test(rest[1])) {
      throw new DocSectionError('USAGE', 'optional limit must use --max-bytes N');
    }
    maxBytes = Number(rest[1]);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 64) {
      throw new DocSectionError('USAGE', 'max bytes must be a safe integer of at least 64');
    }
  }
  return { file, selector, maxBytes };
}

export function run(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }, repoRoot) {
  try {
    const args = parseArguments(argv);
    if (args.help) {
      io.stdout.write(usage());
      return EXIT_CODES.OK;
    }
    const root = repoRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const markdown = readMarkdownFile(root, args.file);
    const result = extractMarkdownSection(markdown, args.selector, { maxBytes: args.maxBytes });
    io.stdout.write(result.text);
    return EXIT_CODES.OK;
  } catch (error) {
    const code = error instanceof DocSectionError ? error.code : 'READ_ERROR';
    if (error.details?.candidates) {
      const options = error.details.candidates
        .map((candidate) => `  line ${candidate.line}: #${candidate.anchor}`)
        .join('\n');
      io.stderr.write(`${error.message}. Use one exact anchor:\n${options}\n`);
    } else {
      io.stderr.write(`${error.message}\n`);
    }
    return EXIT_CODES[code] ?? EXIT_CODES.READ_ERROR;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run();
}
