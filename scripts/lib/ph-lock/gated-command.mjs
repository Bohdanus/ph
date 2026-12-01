import { spawn } from 'node:child_process';
import { constants } from 'node:os';

const commandLine = process.argv.slice(2);
if (commandLine[0] === '--') commandLine.shift();
const [command, ...args] = commandLine;

if (!command) {
  process.stderr.write('gated-command: expected a command after --\n');
  process.exitCode = 2;
} else {
  let buffer = '';
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    const child = spawn(command, args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    });
    child.once('error', (error) => {
      process.stderr.write('gated-command: ' + error.message + '\n');
      process.exitCode = 127;
    });
    child.once('close', (code, signal) => {
      process.exitCode = signal ? 128 + (constants.signals[signal] ?? 1) : (code ?? 1);
    });
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line === 'START') start();
      else if (line === 'START UNPROTECTED') {
        process.env.PH_E2E_LOCK_HELD = '0';
        process.env.PH_HEAVY_HELD = '0';
        start();
      } else if (line) {
        process.stderr.write('gated-command: invalid start token\n');
        process.exitCode = 2;
        process.stdin.destroy();
        return;
      }
    }
  });
  process.stdin.on('end', () => {
    if (!started) process.exitCode = 125;
  });
}
