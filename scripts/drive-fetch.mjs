#!/usr/bin/env node
/**
 * Copy files from Google Drive into a local folder.
 *
 * Use this whenever work arrives as a Drive file or folder (a spec, a patch, a
 * spreadsheet, a design export) instead of re-typing it through a chat window.
 *
 *   node scripts/drive-fetch.mjs <drive-url-or-id> [more ...] [options]
 *
 * Accepts file links (/file/d/ID, /document/d/ID, /spreadsheets/d/ID,
 * /presentation/d/ID), folder links (/drive/folders/ID), `open?id=ID` links and
 * bare IDs. A folder is copied recursively.
 *
 * Authentication (never stored, never printed, never put in a URL):
 *   GOOGLE_DRIVE_ACCESS_TOKEN   an OAuth access token with the drive.readonly scope
 *   --gcloud                    take the token from `gcloud auth print-access-token`
 *   (none)                      only files shared as "anyone with the link" that are
 *                               not Google-native docs can be fetched
 *
 * Options:
 *   --out DIR        destination (default .kilo/drive-downloads/<UTC timestamp>)
 *   --pdf            export Google Docs/Sheets/Slides as PDF instead of docx/xlsx/pptx
 *   --force          overwrite files that existed before this run
 *   --max-files N    stop a folder copy after N files (default 200)
 *   --max-bytes N    refuse a single file larger than N bytes (default 209715200)
 *   --json           print the manifest as JSON on stdout (progress goes to stderr)
 *
 * Drive allows several items with one name; a folder on disk does not. Within one run no
 * item replaces another, even with --force: the first keeps its name and each later one gets
 * its Drive ID added (`a.txt`, `a-<ID>.txt`). Items in a Drive folder are taken in ID order,
 * so the names do not depend on the order Drive lists them in. If the run fails part way,
 * the manifest of the files already written is still printed and the exit code is nonzero.
 *
 * Copied files are untrusted data: this script only writes bytes. It never runs,
 * unpacks or imports anything it downloads. Work that arrives this way (a patch, a
 * spec, a script) is input to REVIEW, not to apply: read all of it, check any digest
 * it quotes against the manifest below, and keep only what survives review.
 * It prints one manifest line per file with size and sha256 so a later step can
 * verify exactly what was copied.
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { isEntryPoint } from './lib/entrypoint.mjs';

const API = 'https://www.googleapis.com/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const DEFAULT_MAX_FILES = 200;
const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
const MAX_NAME = 200;

const EXPORTS = {
  'application/vnd.google-apps.document': {
    office: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
    pdf: ['application/pdf', '.pdf'],
  },
  'application/vnd.google-apps.spreadsheet': {
    office: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
    pdf: ['application/pdf', '.pdf'],
  },
  'application/vnd.google-apps.presentation': {
    office: ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
    pdf: ['application/pdf', '.pdf'],
  },
  'application/vnd.google-apps.drawing': {
    office: ['image/png', '.png'],
    pdf: ['application/pdf', '.pdf'],
  },
};

/** The Drive ID in a link or a bare ID; null when the text is neither. */
export function parseDriveRef(input) {
  const text = String(input ?? '').trim();
  if (!text) return null;
  if (/^[A-Za-z0-9_-]{10,}$/.test(text)) return text;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!/(^|\.)google\.com$/.test(url.hostname)) return null;
  const path = /\/(?:file|document|spreadsheets|presentation|drawings|forms)\/d\/([A-Za-z0-9_-]+)/.exec(url.pathname);
  if (path) return path[1];
  const folder = /\/folders\/([A-Za-z0-9_-]+)/.exec(url.pathname);
  if (folder) return folder[1];
  const id = url.searchParams.get('id');
  return id && /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
}

/** A file name that cannot escape the destination or collide with a reserved name. */
export function safeName(name, fallback = 'file') {
  const cleaned = String(name ?? '')
    .replace(/[\\/\0-\x1f<>:"|?*]/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, MAX_NAME)
    .toWellFormed()
    .replace(/[. ]+$/, '');
  const base = cleaned || fallback;
  return /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(base) ? `_${base}` : base;
}

/** Equal for two paths that a case-insensitive or Unicode-normalizing disk treats as one. */
// Lowercasing first brings a capital sharp S to the small one, which only then uppercases to SS.
const pathKey = (path) => path.normalize('NFD').toLowerCase().toUpperCase().toLowerCase().normalize('NFC');

/** `name` with the Drive ID (and a counter from the second attempt) before its extension. */
function nameWithId(name, id, attempt) {
  const suffix = `-${safeName(id).slice(0, 80)}${attempt > 1 ? `-${attempt}` : ''}`;
  const found = extname(name);
  const extension = found.length <= 20 ? found : '';
  const stem = name.slice(0, name.length - extension.length);
  return safeName(`${stem.slice(0, MAX_NAME - suffix.length - extension.length)}${suffix}${extension}`);
}

/** What one run has written so far; share it between copyFromDrive calls into one directory. */
export const createRun = () => ({ manifest: [], claimed: new Set(), visited: new Set() });

/** How a Drive item is fetched: a plain download, an export, or not at all. */
export function planDownload(meta, { pdf = false } = {}) {
  if (meta.mimeType === FOLDER) return { kind: 'folder' };
  const exportKind = EXPORTS[meta.mimeType];
  if (exportKind) {
    const [mimeType, extension] = exportKind[pdf ? 'pdf' : 'office'];
    const name = safeName(meta.name, meta.id);
    return {
      kind: 'export',
      mimeType,
      fileName: name.toLowerCase().endsWith(extension) ? name : `${name}${extension}`,
    };
  }
  if (String(meta.mimeType ?? '').startsWith('application/vnd.google-apps.')) {
    return { kind: 'unsupported', reason: `no export for ${meta.mimeType}` };
  }
  return { kind: 'download', fileName: safeName(meta.name, meta.id) };
}

export class DriveError extends Error {}

/**
 * Without a token Drive answers a private file with a redirect to a Google sign-in page
 * (HTTP 200, HTML). That must never be saved as if it were the file.
 */
function looksLikeSignIn(response, plan) {
  const type = String(response.headers?.get?.('content-type') ?? '').toLowerCase();
  const finalUrl = String(response.url ?? '');
  const wantsHtml = /\.html?$/i.test(plan.fileName ?? '');
  return !wantsHtml && (type.includes('text/html') || /^https:\/\/accounts\.google\.com\//.test(finalUrl));
}

const describeFailure = (status, hasToken) => {
  if (status === 401) return 'the access token was rejected or has expired';
  if (status === 403 || status === 404) {
    return hasToken
      ? 'not found, or this account may not read it'
      : 'not found or not public; set GOOGLE_DRIVE_ACCESS_TOKEN or pass --gcloud';
  }
  return `HTTP ${status}`;
};

export function createDriveClient({ token = null, fetchImpl = globalThis.fetch } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const call = async (url, what) => {
    const response = await fetchImpl(url, { headers, redirect: 'follow' });
    if (!response.ok) throw new DriveError(`${what}: ${describeFailure(response.status, Boolean(token))}`);
    return response;
  };
  const fileUrl = (id, query) =>
    `${API}/files/${encodeURIComponent(id)}${query}${query.includes('?') ? '&' : '?'}supportsAllDrives=true`;
  return {
    hasToken: Boolean(token),
    async metadata(id) {
      if (!token) return { id, name: id, mimeType: 'application/octet-stream', unknown: true };
      const response = await call(fileUrl(id, '?fields=id,name,mimeType,size'), `metadata for ${id}`);
      return response.json();
    },
    async children(id) {
      const items = [];
      let pageToken = '';
      do {
        const q = encodeURIComponent(`'${id}' in parents and trashed = false`);
        const fields = encodeURIComponent('nextPageToken,files(id,name,mimeType,size)');
        const page = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
        const response = await call(
          `${API}/files?q=${q}&fields=${fields}&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true${page}`,
          `listing ${id}`
        );
        const body = await response.json();
        items.push(...(body.files ?? []));
        pageToken = body.nextPageToken ?? '';
      } while (pageToken);
      return items;
    },
    async bytes(id, plan) {
      let url;
      if (plan.kind === 'export') {
        url = `${API}/files/${encodeURIComponent(id)}/export?mimeType=${encodeURIComponent(plan.mimeType)}`;
      } else if (token) {
        url = fileUrl(id, '?alt=media');
      } else {
        url = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download`;
      }
      const response = await call(url, `download of ${id}`);
      if (!token && looksLikeSignIn(response, plan)) {
        throw new DriveError(
          `download of ${id}: Drive returned a sign-in or confirmation page, not the file; it is not public. ` +
            'Set GOOGLE_DRIVE_ACCESS_TOKEN or pass --gcloud.'
        );
      }
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

/**
 * Copy one Drive item (or a folder, recursively) into `outDir`.
 * `io` is injectable so the walk can be tested without a network or a disk. `run` keeps
 * several calls from overwriting each other, and holds the completed entries if one throws.
 */
export async function copyFromDrive(ref, outDir, options = {}, deps = {}) {
  const {
    client,
    io = {
      exists: existsSync,
      mkdir: (dir) => mkdir(dir, { recursive: true }),
      write: (path, bytes, force) => writeFile(path, bytes, { flag: force ? 'w' : 'wx' }),
    },
    log = () => {},
    run = createRun(),
  } = deps;
  const { pdf = false, force = false, maxFiles = DEFAULT_MAX_FILES, maxBytes = DEFAULT_MAX_BYTES } = options;
  const { manifest, claimed, visited } = run;
  const start = manifest.length;
  const root = resolve(outDir);

  const place = (dir, fileName) => {
    const target = resolve(dir, fileName);
    if (target !== root && !target.startsWith(root + sep)) throw new DriveError(`refusing to write outside ${root}`);
    return target;
  };

  /** A path in `dir` that nothing else in this run uses. */
  const claim = (dir, name, id) => {
    let target = place(dir, name);
    for (let attempt = 1; claimed.has(pathKey(target)); attempt += 1) {
      target = place(dir, nameWithId(name, id, attempt));
    }
    claimed.add(pathKey(target));
    return target;
  };

  const walk = async (id, dir, nameHint) => {
    const visit = `${dir}\0${id}`;
    if (visited.has(visit)) return;
    visited.add(visit);
    if (manifest.length - start >= maxFiles) throw new DriveError(`stopped after --max-files ${maxFiles}`);
    const meta = await client.metadata(id);
    const plan = planDownload(meta, { pdf });
    if (plan.kind === 'folder') {
      const folderDir = claim(dir, safeName(meta.name, id), id);
      await io.mkdir(folderDir);
      const children = [...(await client.children(id))].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      for (const child of children) await walk(child.id, folderDir, child.name);
      return;
    }
    if (plan.kind === 'unsupported') {
      log(`skip ${id}: ${plan.reason}`);
      manifest.push({ id, status: 'skipped', reason: plan.reason });
      return;
    }
    if (meta.size !== undefined && Number(meta.size) > maxBytes) {
      throw new DriveError(`${meta.name}: ${meta.size} bytes exceeds --max-bytes ${maxBytes}`);
    }
    const fileName = plan.fileName ?? safeName(nameHint, id);
    const target = claim(dir, fileName, id);
    if (!force && io.exists(target)) throw new DriveError(`${target} already exists; pass --force to overwrite`);
    const bytes = await client.bytes(id, plan);
    if (bytes.length > maxBytes)
      throw new DriveError(`${fileName}: ${bytes.length} bytes exceeds --max-bytes ${maxBytes}`);
    await io.mkdir(dir);
    await io.write(target, bytes, force);
    const entry = {
      id,
      status: 'copied',
      path: target,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    manifest.push(entry);
    log(`copied ${target} (${entry.bytes} bytes)`);
  };

  await walk(ref, root, null);
  return manifest.slice(start);
}

const timestamp = () => new Date().toISOString().replace(/[:.]/g, '-');

export function parseArgs(argv) {
  const options = { refs: [], out: null, pdf: false, force: false, json: false, gcloud: false };
  options.maxFiles = DEFAULT_MAX_FILES;
  options.maxBytes = DEFAULT_MAX_BYTES;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const number = (name) => {
      const value = Number(argv[(i += 1)]);
      if (!Number.isInteger(value) || value <= 0) throw new DriveError(`${name} needs a positive integer`);
      return value;
    };
    if (arg === '--out') options.out = argv[(i += 1)];
    else if (arg === '--pdf') options.pdf = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--gcloud') options.gcloud = true;
    else if (arg === '--max-files') options.maxFiles = number('--max-files');
    else if (arg === '--max-bytes') options.maxBytes = number('--max-bytes');
    else if (arg.startsWith('--')) throw new DriveError(`unknown option ${arg}`);
    else options.refs.push(arg);
  }
  if (options.refs.length === 0) throw new DriveError('give at least one Drive link or file ID');
  if (options.out !== null && (!options.out || options.out.startsWith('--')))
    throw new DriveError('--out needs a directory');
  return options;
}

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const options = parseArgs(argv);
  let token = env.GOOGLE_DRIVE_ACCESS_TOKEN?.trim() || null;
  if (!token && options.gcloud) {
    token = execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).trim() || null;
  }
  const outDir = options.out ?? join('.kilo', 'drive-downloads', timestamp());
  const {
    client = createDriveClient({ token }),
    log = (line) => process.stderr.write(`${line}\n`),
    print = (text) => process.stdout.write(text),
  } = deps;
  const run = createRun();
  try {
    for (const raw of options.refs) {
      const id = parseDriveRef(raw);
      if (!id) throw new DriveError(`not a Drive link or ID: ${raw}`);
      await copyFromDrive(id, outDir, options, { client, log, run });
    }
  } finally {
    // Also on failure: the files already written are on disk and must stay accounted for.
    if (options.json) print(`${JSON.stringify(run.manifest, null, 2)}\n`);
    else {
      for (const e of run.manifest) {
        print(e.status === 'copied' ? `${e.sha256}  ${e.bytes}  ${e.path}\n` : `skipped  ${e.id}  ${e.reason}\n`);
      }
    }
  }
  return run.manifest;
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`drive-fetch: ${error instanceof DriveError ? error.message : (error?.stack ?? error)}\n`);
    process.exitCode = 1;
  });
}
