/** Packet files: one immutable `packet.json` per packet id, checked against its key and digest every time it is read. */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { digestOf, sha256 } from './review-packet.mjs';

const PACKET_ID = /^[0-9a-f]{64}$/;

export function savePacket(dir, packet) {
  const folder = join(dir, 'packets', packet.id);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, 'packet.json');
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(packet), { mode: 0o600 });
  renameSync(tmp, file);
  return file;
}

export function loadPacket(dir, id, expectedDigest = null) {
  if (!PACKET_ID.test(String(id))) throw new Error(`packet id ${String(id).slice(0, 20)} is not a sha256`);
  const packet = JSON.parse(readFileSync(join(dir, 'packets', id, 'packet.json'), 'utf8'));
  if (sha256(packet.key) !== id) throw new Error(`packet ${id} does not match its key`);
  if (digestOf(packet) !== packet.digest) {
    throw new Error(`packet ${id} changed on disk (digest mismatch)`);
  }
  if (expectedDigest !== null && packet.digest !== expectedDigest) {
    throw new Error(`packet ${id} does not match the digest the journal recorded (digest mismatch)`);
  }
  return packet;
}
