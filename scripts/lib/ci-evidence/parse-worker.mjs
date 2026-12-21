import { readSync } from 'node:fs';
import { EVIDENCE_LIMITS, parseArtifactInWorker } from './collector.mjs';

const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_INPUT_BYTES = EVIDENCE_LIMITS.jsonBytes + MAX_SOURCE_BYTES + 4;

function readBoundedStdin() {
  const chunks = [];
  const buffer = Buffer.alloc(64 * 1024);
  let total = 0;
  while (true) {
    const bytesRead = readSync(0, buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > MAX_INPUT_BYTES) throw new Error('parser input exceeds its fixed byte limit');
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, total);
}

try {
  const frame = readBoundedStdin();
  if (frame.length < 4) throw new Error('parser input frame is incomplete');
  const sourceBytes = frame.readUInt32BE(0);
  if (sourceBytes === 0 || sourceBytes > MAX_SOURCE_BYTES || 4 + sourceBytes > frame.length) {
    throw new Error('parser source metadata exceeds its fixed byte limit');
  }
  const source = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame.subarray(4, 4 + sourceBytes)));
  const reportBytes = frame.subarray(4 + sourceBytes);
  if (reportBytes.length > EVIDENCE_LIMITS.jsonBytes) throw new Error('artifact exceeds the 16 MiB per-report limit');
  process.stdout.write(JSON.stringify(parseArtifactInWorker(reportBytes, source)));
} catch (error) {
  process.stdout.write(JSON.stringify({ parserError: String(error?.message ?? 'parser failed').slice(0, 512) }));
  process.exitCode = 1;
}
