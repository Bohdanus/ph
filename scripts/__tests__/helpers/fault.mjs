import { spawn } from 'node:child_process';

export function killAtFault(
  command,
  args,
  { cwd, env = process.env, point, timeoutMs = 30_000, killGroup = true } = {}
) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      detached: true,
      env: { ...process.env, ...env, PH_FAULT: point },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let lineBuffer = '';
    let markerSeen = false;
    let timedOut = false;
    const terminate = () => {
      try {
        if (killGroup) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {}
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      lineBuffer += text;
      let newline;
      while ((newline = lineBuffer.indexOf('\n')) >= 0) {
        const line = lineBuffer.slice(0, newline).trim();
        lineBuffer = lineBuffer.slice(newline + 1);
        if (!markerSeen && line === 'PH_FAULT_READY ' + point) {
          markerSeen = true;
          terminate();
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      if (timedOut) {
        reject(
          new Error(
            'fault point ' +
              point +
              ' was not reached within ' +
              timeoutMs +
              'ms\nstdout:\n' +
              stdout +
              '\nstderr:\n' +
              stderr
          )
        );
      } else if (!markerSeen) {
        reject(
          new Error(
            'child exited before fault point ' +
              point +
              ' (code=' +
              code +
              ', signal=' +
              signal +
              ')\nstdout:\n' +
              stdout +
              '\nstderr:\n' +
              stderr
          )
        );
      } else {
        resolve({ code, signal, point, stdout, stderr });
      }
    });
  });
}
