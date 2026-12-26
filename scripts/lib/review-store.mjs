/**
 * Packet files: `packet.json` holds the newest material for a packet id, and material it replaces is kept beside it as
 * `<digest>.json`, so a crash before the journal append never loses the version the journal still names. A digest names
 * the reviewed material, not the file's bytes: saving the same digest again replaces `packet.json`. Every read is
 * checked against its key and digest.
 *
 * Each file is synced before its rename, so an interrupted process leaves the old file or the new one. The directory is
 * synced too, except on Windows, which cannot open one: there a power loss can still undo a rename.
 */

import { createHash } from 'node:crypto';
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

function verify(packet, id, expectedDigest) {
  if (sha256(packet.key) !== id) throw new Error(`packet ${id} does not match its key`);
  if (digestOf(packet) !== packet.digest) {
    throw new Error(`packet ${id} changed on disk (digest mismatch)`);
  }
  if (expectedDigest !== null && packet.digest !== expectedDigest) {
    throw new Error(`packet ${id} does not match the digest the journal recorded (digest mismatch)`);
  }
  return packet;
}

const readVerified = (file, id, expectedDigest) => verify(JSON.parse(readFileSync(file, 'utf8')), id, expectedDigest);

/** The packet these bytes hold for `id`, or null when they do not verify. */
function verifiedOrNull(bytes, id) {
  try {
    return verify(JSON.parse(bytes.toString('utf8')), id, null);
  } catch {
    return null;
  }
}

function bytesIfPresent(file) {
  try {
    return readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** A file that does not verify is evidence: kept under a name made from its bytes, not from a decoding of them. */
const keepAsEvidence = (folder, bytes) =>
  writeDurably(join(folder, `corrupt-${createHash('sha256').update(bytes).digest('hex')}.json`), bytes);

/** Before `packet.json` is replaced, keep what it holds. A version already kept stays as it was written. */
function preserve(file, packet) {
  const bytes = bytesIfPresent(file);
  if (bytes === null) return;
  const folder = dirname(file);
  const old = verifiedOrNull(bytes, packet.id);
  if (!old) return keepAsEvidence(folder, bytes);
  if (old.digest === packet.digest) return;
  const kept = join(folder, `${old.digest}.json`);
  const earlier = bytesIfPresent(kept);
  if (earlier !== null) {
    if (verifiedOrNull(earlier, packet.id)?.digest === old.digest) return;
    keepAsEvidence(folder, earlier);
  }
  writeDurably(kept, bytes);
}

export function savePacket(dir, packet) {
  // Nothing is created on disk for a packet that would not read back.
  if (!SHA256.test(String(packet.id))) throw new Error(`packet id ${String(packet.id).slice(0, 20)} is not a sha256`);
  verify(packet, packet.id, null);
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
