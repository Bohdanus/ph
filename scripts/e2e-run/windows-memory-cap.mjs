import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startWindowsJob } from './windows-job.mjs';

// The writer emits every field, so an absent one means a damaged receipt.
export function validWindowsJobReceipt(native, limitBytes) {
  return (
    native?.backend === 'windows-job-object' &&
    native.metric === 'job-committed-bytes' &&
    native.requestedBytes === limitBytes &&
    Number.isSafeInteger(native.configuredBytes) &&
    native.configuredBytes > 0 &&
    native.configuredBytes <= limitBytes &&
    Number.isSafeInteger(native.peakBytes) &&
    native.peakBytes > 0 &&
    Number.isSafeInteger(native.memoryLimitNotifications) &&
    native.memoryLimitNotifications >= 0 &&
    native.completed === true &&
    Number.isInteger(native.rootExitCode) &&
    typeof native.lingeringDescendants === 'boolean' &&
    native.error === null
  );
}

// The caller owns publication of the common receipt. Keep the native receipt
// private and require a completed, verified job before reporting success.
export async function superviseWindowsMemory(command, limitBytes) {
  const receipt = {
    version: 1,
    backend: 'windows-job-object',
    metric: 'job-committed-bytes',
    classification: 'unsupported',
    limitBytes,
    memoryMaxBytes: null,
    swapMaxBytes: null,
    peakBytes: null,
    eventsDelta: null,
    memoryLimitNotifications: null,
    limitSignal: 'unavailable',
    exitCode: 1,
  };
  let directory;
  let cancelled = 0;
  let child;
  const cancel = (code) => {
    cancelled = code;
    child?.kill();
  };
  const onInt = () => cancel(130);
  const onTerm = () => cancel(143);
  const onHup = () => cancel(129);
  const onExit = () => child?.kill();
  try {
    directory = mkdtempSync(path.join(tmpdir(), 'ph-windows-memory-'));
    const receiptPath = path.join(directory, 'job.json');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onHup);
    process.on('exit', onExit);
    let status = null;
    // Windows can transiently refuse to start a newly compiled executable.
    // Retry only when spawn never created a process; never replay a command.
    for (let attempt = 0; attempt < 5 && !cancelled; attempt++) {
      let result;
      try {
        child = startWindowsJob({ executable: command[0], args: command.slice(1), limitBytes, receiptPath });
        result = await new Promise((resolve) => {
          let error;
          child.once('error', (cause) => {
            error = cause;
          });
          child.once('close', (code) => resolve({ code, error }));
        });
      } catch (error) {
        // spawn can also throw synchronously on Windows. Only retry a
        // documented spawn failure, before a supervisor process exists.
        if (error.syscall !== 'spawn' || !['UNKNOWN', 'EBUSY', 'EACCES', 'EPERM'].includes(error.code)) throw error;
        result = { error };
      }
      if (!result.error) {
        status = result.code;
        break;
      }
      console.error('Windows job supervisor could not start:', result.error.message);
      if (child?.pid !== undefined || attempt === 4) break;
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
    let native;
    try {
      native = JSON.parse(readFileSync(receiptPath, 'utf8'));
    } catch (error) {
      console.error('Windows job receipt unavailable:', error.message);
      return Object.assign(receipt, cancelled ? { classification: 'cancelled', exitCode: cancelled } : {});
    }
    const valid = validWindowsJobReceipt(native, limitBytes);
    if (!valid) console.error('Windows job receipt invalid:', JSON.stringify(native));
    if (valid) {
      receipt.memoryMaxBytes = native.configuredBytes;
      receipt.peakBytes = native.peakBytes;
      receipt.enforcement = 'verified';
      receipt.childExitCode = native.rootExitCode;
      receipt.memoryLimitNotifications = native.memoryLimitNotifications;
      // Windows job messages are best effort. An absent message cannot prove
      // that an allocation was never refused.
      receipt.limitSignal = native.memoryLimitNotifications > 0 ? 'observed' : 'not-observed';
    }
    if (cancelled) {
      receipt.classification = 'cancelled';
      receipt.exitCode = cancelled;
    } else if (valid && native.lingeringDescendants) {
      receipt.classification = 'lingering-descendants';
    } else if (valid && native.memoryLimitNotifications > 0) {
      receipt.classification = 'memory-limit';
    } else if (valid && status === native.rootExitCode) {
      receipt.exitCode = status;
      receipt.classification = status === 0 ? 'success' : 'failure';
    }
    receipt.complete = valid && receipt.classification !== 'unsupported';
    receipt.causes = [
      cancelled && 'cancelled',
      valid && native.memoryLimitNotifications > 0 && 'memory-limit',
      valid && native.lingeringDescendants && 'lingering-descendants',
      valid && native.rootExitCode !== 0 && 'child-failure',
      !receipt.complete && 'evidence-incomplete',
    ].filter(Boolean);
    return receipt;
  } catch (error) {
    console.error('Windows memory cap unavailable:', error.message);
    return cancelled ? Object.assign(receipt, { classification: 'cancelled', exitCode: cancelled }) : receipt;
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    process.off('SIGHUP', onHup);
    process.off('exit', onExit);
    if (directory) {
      try {
        rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch (error) {
        console.error('Windows memory cap cleanup failed:', error.message);
      }
    }
  }
}
