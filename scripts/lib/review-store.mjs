/**
 * Packet files: `packet.json` holds the newest material for a packet id, and material it replaces is kept beside it as
 * `<digest>.json`, so a crash before the journal append never loses the version the journal still names. Every read is
 * checked against its key and digest.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { digestOf, sha256 } from './review-packet.mjs';

const SHA256 = /^[0-9a-f]{64}$/;

const sync = (path, flags) => {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

function writeDurably(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    sync(tmp, 'r+');
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  // Windows cannot open a directory for fsync.
  if (process.platform !== 'win32') sync(dirname(file), 'r');
}

function readVerified(file, id, expectedDigest) {
  const packet = JSON.parse(readFileSync(file, 'utf8'));
  if (sha256(packet.key) !== id) throw new Error(`packet ${id} does not match its key`);
  if (digestOf(packet) !== packet.digest) {
    throw new Error(`packet ${id} changed on disk (digest mismatch)`);
  }
  if (expectedDigest !== null && packet.digest !== expectedDigest) {
    throw new Error(`packet ${id} does not match the digest the journal recorded (digest mismatch)`);
  }
  return packet;
}

/** Copy the file about to be replaced, unless it already holds the incoming digest. A bad file is kept as evidence. */
function preserve(file, packet) {
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  let name;
  try {
    const old = readVerified(file, packet.id, null);
    if (old.digest === packet.digest) return;
    name = `${old.digest}.json`;
  } catch {
    name = `corrupt-${sha256(bytes.toString('utf8'))}.json`;
  }
  writeDurably(join(dirname(file), name), bytes);
}

export function savePacket(dir, packet) {
  const folder = join(dir, 'packets', packet.id);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, 'packet.json');
  preserve(file, packet);
  writeDurably(file, JSON.stringify(packet));
  return file;
}

export function loadPacket(dir, id, expectedDigest = null) {
  if (!SHA256.test(String(id))) throw new Error(`packet id ${String(id).slice(0, 20)} is not a sha256`);
  const folder = join(dir, 'packets', id);
  try {
    return readVerified(join(folder, 'packet.json'), id, expectedDigest);
  } catch (error) {
    if (!SHA256.test(String(expectedDigest))) throw error;
    const kept = join(folder, `${expectedDigest}.json`);
    if (!existsSync(kept)) throw error;
    return readVerified(kept, id, expectedDigest);
  }
}
