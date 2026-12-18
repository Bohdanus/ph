// OpenCode runs in a detached process group on POSIX. Keep the parent alive long enough to stop it
// on a terminal signal, then restore the signal's normal behavior.
const activeCleanups = new Set();
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
let handlingSignal = false;

const handlers = new Map(signals.map((signal) => [signal, () => handleSignal(signal)]));

function removeHandlers() {
  for (const [signal, handler] of handlers) process.off(signal, handler);
}

function handleSignal(signal) {
  if (handlingSignal) return;
  const hadOtherListeners = process.listeners(signal).some((listener) => listener !== handlers.get(signal));
  handlingSignal = true;
  void (async () => {
    const handled = new Set();
    while (true) {
      const pending = [...activeCleanups].filter((cleanup) => !handled.has(cleanup));
      if (!pending.length) break;
      for (const cleanup of pending) handled.add(cleanup);
      await Promise.allSettled(pending.map((cleanup) => Promise.resolve().then(cleanup)));
    }
    removeHandlers();
    handlingSignal = false;
    // Other listeners present at delivery already received the original signal, including once listeners.
    if (!hadOtherListeners) process.kill(process.pid, signal);
  })();
}

export function registerOpenCodeSignalCleanup(cleanup) {
  if (activeCleanups.size === 0 && !handlingSignal) {
    for (const [signal, handler] of handlers) process.prependListener(signal, handler);
  }
  activeCleanups.add(cleanup);
  return () => {
    activeCleanups.delete(cleanup);
    if (activeCleanups.size === 0 && !handlingSignal) removeHandlers();
  };
}
