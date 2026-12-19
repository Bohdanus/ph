#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectEvidence, EVIDENCE_LIMITS } from './lib/ci-evidence/collector.mjs';
import { getVerifiedInvocationManifest, verifyInvocationManifest } from './lib/ci-evidence/identity.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { validateFreeModel } from './free-model-validator.mjs';
import {
  createFileAttemptJournal,
  createKiloFreeAdapter,
  interpretUnresolvedQuestion,
  NEMOTRON_FREE_MODEL,
} from './lib/ci-evidence/model-extraction.mjs';

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_QUESTION_BYTES = 8 * 1024;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const USAGE =
  'Usage: node scripts/ci-evidence.mjs --manifest <manifest.json> --manifest-sha256 <controller-pinned-sha256> --artifact-root <directory> [--question-file <public-sanitized-question.json> --journal-dir <private-persistent-directory>] (journal mode requires directory fsync; use WSL on Windows)';

const PARSER_WORKER_PATH = (() => {
  try {
    return fileURLToPath(new URL('./lib/ci-evidence/parse-worker.mjs', import.meta.url));
  } catch {
    return resolve(process.cwd(), 'scripts/lib/ci-evidence/parse-worker.mjs');
  }
})();

export function parseInIsolatedProcess(bytes, source) {
  const sourceBytes = Buffer.from(JSON.stringify(source));
  if (sourceBytes.length === 0 || sourceBytes.length > MAX_MANIFEST_BYTES) {
    throw new Error('Parser source metadata exceeds the 1 MiB limit');
  }
  const header = Buffer.alloc(4);
  header.writeUInt32BE(sourceBytes.length);
  const input = Buffer.concat([header, sourceBytes, bytes]);
  const result = spawnSync(process.execPath, ['--max-old-space-size=128', PARSER_WORKER_PATH], {
    input,
    timeout: EVIDENCE_LIMITS.parseMs + 1000,
    maxBuffer: EVIDENCE_LIMITS.packetBytes + 64 * 1024,
    windowsHide: true,
    encoding: 'utf8',
  });
  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') throw new Error('report parser exceeded its 5-second processing deadline');
    if (result.error.code === 'ENOBUFS') throw new Error('normalized report exceeded the bounded parser output limit');
    throw new Error('isolated parser process failed: ' + String(result.error.message ?? result.error).slice(0, 256));
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout ?? '');
  } catch {
    throw new Error('isolated parser returned invalid output');
  }
  if (result.status !== 0 || parsed?.parserError) {
    throw new Error(String(parsed?.parserError ?? 'isolated parser process failed').slice(0, 512));
  }
  return parsed;
}

export function parseArgs(argv) {
  const values = {};
  const allowed = ['--manifest', '--manifest-sha256', '--artifact-root', '--question-file', '--journal-dir'];
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!allowed.includes(key) || !argv[index + 1] || values[key]) {
      throw new Error(USAGE);
    }
    values[key] = argv[++index];
  }
  const hasQuestion = Boolean(values['--question-file']);
  const hasJournal = Boolean(values['--journal-dir']);
  if (
    !values['--manifest'] ||
    !values['--manifest-sha256'] ||
    !values['--artifact-root'] ||
    !/^[a-f0-9]{64}$/i.test(values['--manifest-sha256']) ||
    hasQuestion !== hasJournal
  ) {
    throw new Error(USAGE);
  }
  return values;
}

export async function readBoundedFile(
  path,
  maxBytes,
  label,
  { openFile = open, onBytesRead = null, verifyOpen = null } = {}
) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await openFile(path, flags);
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) throw new Error(label + ' must be a regular file');
    if (typeof verifyOpen === 'function') await verifyOpen(handle, metadata);
    if (metadata.size > maxBytes) {
      const error = new Error(label + ' exceeds the configured byte limit');
      error.code = 'EVIDENCE_SIZE_LIMIT';
      error.size = metadata.size;
      error.bytesRead = 0;
      throw error;
    }
    const chunks = [];
    let total = 0;
    while (total < maxBytes) {
      const buffer = Buffer.alloc(Math.min(64 * 1024, maxBytes - total));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      onBytesRead?.(bytesRead);
      chunks.push(buffer.subarray(0, bytesRead));
    }
    const finalMetadata = await handle.stat();
    if (finalMetadata.size > total) {
      const error = new Error(label + ' grew beyond the configured byte limit while reading');
      error.code = 'EVIDENCE_SIZE_LIMIT';
      error.size = finalMetadata.size;
      error.bytesRead = total;
      throw error;
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

async function readContainedArtifact(root, relativePath, maxBytes = EVIDENCE_LIMITS.jsonBytes, onBytesRead = null) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '' || isAbsolute(relativePath)) {
    throw new Error('Artifact paths must be non-empty relative paths');
  }
  const realRoot = await realpath(root);
  const candidate = resolve(realRoot, relativePath);
  const realCandidate = await realpath(candidate);
  const rel = relative(realRoot, realCandidate);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))
    throw new Error('Artifact path escapes the supplied root');
  return readBoundedFile(
    realCandidate,
    maxBytes,
    maxBytes < EVIDENCE_LIMITS.jsonBytes
      ? 'Artifact exceeds the remaining 128 MiB total input limit'
      : 'Artifact exceeds the 16 MiB per-report limit',
    {
      onBytesRead,
      verifyOpen: async (handle, openedMetadata) => {
        const resolvedAgain = await realpath(candidate);
        if (resolvedAgain !== realCandidate) throw new Error('Artifact path changed after containment validation');
        const pathMetadata = await stat(realCandidate);
        if (
          !pathMetadata.isFile() ||
          pathMetadata.dev !== openedMetadata.dev ||
          pathMetadata.ino !== openedMetadata.ino
        ) {
          throw new Error('Artifact file changed after containment validation');
        }
      },
    }
  );
}

export async function collectFromFiles({ manifestPath, manifestSha256, artifactRoot, parseArtifact = null }) {
  if (typeof manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(manifestSha256)) {
    throw new Error('A controller-supplied manifest SHA-256 pin is required');
  }
  const manifestBytes = await readBoundedFile(manifestPath, MAX_MANIFEST_BYTES, 'Manifest');
  const verifiedManifest = verifyInvocationManifest(manifestBytes, manifestSha256);
  const manifest = getVerifiedInvocationManifest(verifiedManifest).manifest;
  if (
    !Array.isArray(manifest.artifacts) ||
    manifest.artifacts.length === 0 ||
    manifest.artifacts.length > EVIDENCE_LIMITS.deliveries
  ) {
    throw new Error('Manifest must contain 1-64 artifact records');
  }
  const root = resolve(artifactRoot);
  const deliveries = [];
  let totalBytes = 0;
  for (const artifact of manifest.artifacts) {
    if (!artifact || typeof artifact !== 'object')
      throw new Error('Each manifest artifact requires a relative artifactPath');
    const delivery = {
      deliveryId: artifact.deliveryId,
      controllerSource: Object.fromEntries(
        [
          'taskId',
          'attempt',
          'repository',
          'workflow',
          'runId',
          'runAttempt',
          'job',
          'platform',
          'shard',
          'commitSha',
          'channel',
          'artifactId',
          'reportSha256',
          'reportBytes',
          'format',
          'artifactPath',
        ].map((key) => [key, artifact[key] ?? manifest[key]])
      ),
    };
    const remainingBytes = Math.max(0, EVIDENCE_LIMITS.totalBytes - totalBytes);
    try {
      const bytes = await readContainedArtifact(
        root,
        artifact.artifactPath,
        Math.min(EVIDENCE_LIMITS.jsonBytes, remainingBytes),
        (bytesRead) => {
          totalBytes += bytesRead;
        }
      );
      deliveries.push({ ...delivery, bytes });
    } catch (error) {
      deliveries.push({ ...delivery, readError: String(error?.message ?? error) });
    }
  }
  return collectEvidence({ manifest: verifiedManifest, deliveries, parseArtifact });
}

export async function runCiEvidence({
  manifestPath,
  manifestSha256,
  artifactRoot,
  questionPath = null,
  journalDir = null,
  parseArtifact = null,
  validateRoute = validateFreeModel,
  adapter = createKiloFreeAdapter(),
} = {}) {
  const evidence = await collectFromFiles({ manifestPath, manifestSha256, artifactRoot, parseArtifact });
  if (!questionPath && !journalDir) return evidence;
  if (!questionPath || !journalDir)
    throw new Error('Question interpretation requires both a question file and a persistent journal directory');
  const questionBytes = await readBoundedFile(questionPath, MAX_QUESTION_BYTES, 'Question');
  let question;
  try {
    question = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(questionBytes));
  } catch {
    throw new Error('Question must be valid UTF-8 JSON');
  }
  const allowedQuestionFields = new Set(['id', 'type', 'text', 'failureIds', 'public', 'sanitized']);
  if (
    !question ||
    typeof question !== 'object' ||
    Array.isArray(question) ||
    Object.keys(question).some((key) => !allowedQuestionFields.has(key))
  ) {
    throw new Error('Question must contain only the supported public, sanitized question fields');
  }
  const interpretation = await interpretUnresolvedQuestion({
    packet: evidence.packet,
    question,
    route: { provider: 'kilo', model: NEMOTRON_FREE_MODEL },
    validateRoute,
    adapter,
    journal: createFileAttemptJournal(journalDir),
    policy: { maximumCalls: 1 },
    environment: {
      hostPlatform: process.platform,
      nodeMajor: process.versions.node.split('.')[0],
      repository: evidence.packet?.sources?.[0]?.repository ?? 'unknown',
      sourceChannel: evidence.packet?.sources?.map((source) => source.channel).join(',') ?? 'unknown',
    },
  });
  return { ...evidence, interpretation };
}

async function main(argv) {
  try {
    const args = parseArgs(argv);
    const result = await runCiEvidence({
      manifestPath: args['--manifest'],
      manifestSha256: args['--manifest-sha256'],
      artifactRoot: args['--artifact-root'],
      questionPath: args['--question-file'] ?? null,
      journalDir: args['--journal-dir'] ?? null,
      parseArtifact: parseInIsolatedProcess,
    });
    process.stdout.write(JSON.stringify(result) + '\n');
    return result.state === 'rejected' || result.packet?.state === 'rejected' ? 1 : 0;
  } catch (error) {
    process.stderr.write('CI evidence collection refused: ' + String(error?.message ?? error) + '\n');
    return 2;
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
