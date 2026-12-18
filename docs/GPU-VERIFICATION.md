# Real-GPU verification on the Mac

How an agent checks GPU work (the WebGL2 filter runner, the Filter dialog, the Filter Gallery, any shader) on the
operator's real GPU, and the traps that cost the first session that tried it. Measured on 18 December 2026 on the
operator's Mac; the numbers are a record of one machine, not a guarantee.

Most of the coding work for this repository happens on this Mac. The GPU is real, but the agent shell cannot reach it.
Read this before you write "needs a real GPU" on a card or skip one for that reason.

## The rule in one paragraph

The agent **shell** cannot launch Chrome's GPU process: it fails under the sandbox with `error_code=1003`, so Playwright
and `npm run qualify:filters:local` cannot run from it. Do not retry them, and never disable the sandbox. The **built-in
Browser pane** of the Claude desktop app (`mcp__Claude_Browser__*` tools) runs outside that sandbox and has the real GPU:
it reports `ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro)` with WebGL2, `OffscreenCanvas` WebGL2, a 16384 px
`MAX_TEXTURE_SIZE` and `EXT_color_buffer_float`, and it passes `failIfMajorPerformanceCaveat` (so it is not software
GL). Serve the app from a task worktree and drive it there.

This does not contradict [NEVER OPEN A BROWSER WINDOW](TESTING.md#never-open-a-browser-window). That rule is about
headed Playwright runs that take over the operator's screen and input. The pane is an in-app panel the operator
expects an agent to use. It is shared: see the next section.

## Pane etiquette

- **Own tab, explicit `tabId`.** Several agents may use the pane at once. Create your own tab (`tabs_create`) and pass
  its `tabId` on every call. Never navigate or close a tab you did not open. Leave the pane on a harmless page when done.
- **Own ports, own processes.** Pick a port nobody uses (`5191` to `5199` for vite, `8765` to `8769` for helper file
  servers), bind to `127.0.0.1`, remember each pid, and stop only those. Never kill a process you did not start.
- **Nothing from the harness is committed.** Scratch files go in the scratchpad directory, never in the worktree. If
  you touch the worktree, leave it clean (`git status --short` empty) and remove the `node_modules` symlink.
- **The machine has 18 GiB of unified memory shared with every other agent.** A full unit run, the push gate or an e2e
  run must never overlap a ladder above about 100 MP. Check `pgrep -f "publish-main|vitest|playwright"` first, and keep
  steps small and ascending.
- The pane is about 800 by 600 pixels. Prefer `javascript_tool` and `get_page_text` to screenshots.

## Recipe

1. Task worktree: `npm run --silent task:start -- <slug> --chat <your chat id> --deps none --json`, then
   `ln -sfn <main checkout>/node_modules <worktree>/node_modules` (remove it before you finish).
2. Dev server, in the background: `npx vite --host 127.0.0.1 --port 5191 --strictPort`.
3. Open your own tab and navigate it to `http://127.0.0.1:5191/`. The landing page has a Start button
   (`landing-start-button`); the editor appears after it.
4. Run page-side code with `javascript_tool` (top-level `await` works). Import the application's own modules with the
   same URLs the app uses, so you get the app's instances:
   `const r = await import('/src/filters/webgl2-filter-runner.ts')`. The e2e specs use the same URLs inside
   `page.evaluate`, so a spec's page-side body can be pasted and run as it is.
5. Stop your vite and helper servers by pid, remove untracked files, and report what you observed.

### Opening an image

The file picker cannot be driven (`file_upload` reports "0 files", and a synthetic `change` on `file-open-input` opens
nothing). Dispatch a **drop** event on the main element instead:

```js
const blob = await (await fetch('http://127.0.0.1:8766/photo.png')).blob(); // your own CORS file server
const dt = new DataTransfer();
dt.items.add(new File([blob], 'photo.png', { type: 'image/png' }));
const main = document.querySelector('[data-view-zoom]');
main.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
main.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
```

For an empty document use the start screen's "Custom size…" button and the test ids `new-image-width-input`,
`new-image-height-input` and `new-image-dialog-submit-button` (set a controlled input with the native value setter plus
an `input` event). Serve fixture files from a tiny Python server that sends `Access-Control-Allow-Origin: *`, on its own
port, and stop it when done.

## Gotchas

| You will be tempted to                                   | What actually happens                                                                                                                                                                                                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Open a harness as a `file://` page                       | The pane shows it as a static snapshot: no page tools, no scripts you can read. Serve it over `http://127.0.0.1`.                                                                                                                                                  |
| Drop a fixture into the worktree's `public/` later       | Vite lists `public/` at start. A file added afterwards is not served, and the request silently returns `index.html` with status 200. Create files first.                                                                                                           |
| Trust a 200 from vite for a missing file                 | The SPA fallback answers 200 with a few hundred bytes. Compare the size.                                                                                                                                                                                           |
| Use `file_upload` or click "Open image"                  | Nothing opens, or a native picker appears that you cannot see. Use the drop event above.                                                                                                                                                                           |
| Reload and carry on                                      | After any edit the next load shows a "Recovery Available" alert dialog. Click Dismiss first. Storage persists per origin (port).                                                                                                                                   |
| Toggle the Filter menu with a second click               | The second click closes it. Test for `filter-menu-blur-button` before clicking `header-filter-menu-button`.                                                                                                                                                        |
| Read pixels at the canvas size                           | The editor runs at 2x device pixel ratio: a 24 MP document is four 12000x8000 canvases, an 8000x6000 one is four 16000x12000 canvases (about 3 GB).                                                                                                                |
| Make a 48 MP layer and filter it                         | The product caps raster filters at 25,000,000 pixels; the menu item is disabled with "works on layers up to 25,000,000 pixels". It is not a GPU failure.                                                                                                           |
| Wait for GL `OUT_OF_MEMORY`                              | On Apple Metal it never comes: 40 textures of 648 MiB (25 GiB) were allocated and cleared with no GL error and no context loss. Refuse by budget before allocating ([ADR 0011](adr/0011-filters-gpu-contract-and-hardening-programme.md)), not by catching errors. |
| Expect a lost context to come back by itself             | `WEBGL_lose_context.loseContext()` without `restoreContext()` leaves it lost. The lifecycle retries only on demand, after its backoff (2 s first), when something asks for the runner again.                                                                       |
| Reach the runner's context                               | `getWebGL2FilterRunner().gl` is a TypeScript `private` and plain at run time: `gl.getExtension('WEBGL_lose_context').loseContext()` simulates a real loss.                                                                                                         |
| Judge freezes by wall time of your own call              | Use a `PerformanceObserver({ entryTypes: ['longtask'] })` and `performance.memory`; both exist in the pane.                                                                                                                                                        |
| Import `webgl2-filter-runner.ts` from a vite-served file | Vite adds `?import` and loads a second instance. Import from `javascript_tool` (not transformed), or hand the instance over as `e2e/bench/filter-cost-page.ts` does.                                                                                               |
| Run `npm run qualify:filters:local` from the shell       | It launches Playwright Chrome, which cannot start its GPU process here. The operator runs it; its receipts are theirs.                                                                                                                                             |

## What was measured (Apple M3 Pro, 14-core GPU, 18 GiB, 18 December 2026)

Byte-for-byte parity of the WebGL2 runner against the CPU reference: 18 Gaussian cases from 1x1 to 4000x3000 with radii 0
to 64, and 12 Invert cases (stacks of 1, 2 and 3 with a random mask, up to 2048x1536): no mismatch, input not mutated.

Gaussian Blur radius 8, runner only, synchronous:

| Megapixels | 12  | 24  | 36  | 50  | 64  | 80  | 100 | 130 | 147 | 158 | 170                  |
| ---------- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | -------------------- |
| ms         | 73  | 122 | 185 | 367 | 327 | 484 | 655 | 827 | 682 | 712 | refused (`gl-error`) |

At 170 MP (15055x11291, both sides under the texture limit) the run throws `FilterGpuUnavailableError` with reason
`gl-error` and message "Framebuffer incomplete (0x8cd6)". That is a per-texture size limit of roughly 1.3 GB (the
16-bit intermediate), not the machine's memory. The tab does not crash, the runner stays `available`, and a small run
works afterwards.

Context loss, real (`loseContext`): `available` to `lost` in 9 ms; the runner handle is null while lost; a run throws
`FilterGpuUnavailableError` with reason `context-lost`; `restoreContext` gives `restoring` and then `available` in about
300 ms. In the editor the Gaussian Blur dialog and the Filter Gallery show "needs the GPU, and the GPU was lost. Try
again when it is back. Nothing was changed.", and the history is unchanged.

In the editor at 24 MP and 2x: the Gaussian preview is one long task of about 230 ms, and OK is two long tasks of about
250 and 410 ms. That is about 27 ms per megapixel for the commit alone, and about 37 with the preview. The reference
cost model (`ADR0005_REFERENCE_COST_MODEL` in `src/filters/replay-cost.ts`, a fit to the tables in ADR 0005) predicts
about 7.3 ms per megapixel for a Gaussian at radius 8 (4.5 for the processor's canvas round trip plus 1.9 and 0.038 per
halo pixel for the GPU pass), so the app is roughly four times slower than the model, and six times slower than its
processor term alone. Calibrate time admission on the in-app commit phase, not the processor phase.

These numbers are evidence from one machine on one day, not a budget. Budgets come from qualification receipts
(see [the filter GPU qualification brief](briefs/filter-gpu-qualification.md)).

## Harness

Paste the block into `javascript_tool` once, then call `await gv.parity()`, `await gv.invertParity()`,
`await gv.lifecycle()` or `await gv.ladder([12, 24, 50])` in later calls (each call is its own evaluation, so the paste
itself returns nothing). It uses the app's own modules, so nothing needs a build, and it is wrapped in a block so it can
be pasted again. Do not save it into the worktree; the scratchpad directory is the place for any file.

Every function starts with `resetWebGL2FilterRunnerForTests()`, which drops the app's live runner and resets its
creation budget. Reload the page before you check the UI after running the harness.

```js
{
  const load = async () => ({
    r: await import('/src/filters/webgl2-filter-runner.ts'),
    g: await import('/src/filters/gaussian.ts'),
    s: await import('/src/filters/filter-stack.ts'),
  });
  let seed = 0x2545f491;
  const next = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) & 0xff;
  };
  const randomImage = (w, h) => Uint8ClampedArray.from({ length: w * h * 4 }, () => next());
  const mismatches = (a, b) => a.reduce((n, v, i) => n + (v === b[i] ? 0 : 1), 0);

  // 1. Gaussian parity against the CPU reference (the e2e spec uses the same calls).
  const parity = async (
    shapes = [
      [17, 13, 1],
      [257, 129, 10],
      [1920, 1080, 12],
    ]
  ) => {
    const { r, g } = await load();
    r.resetWebGL2FilterRunnerForTests();
    const runner = r.getWebGL2FilterRunner();
    if (!runner) return { available: false, state: r.getGpuState() };
    return shapes.map(([w, h, radius]) => {
      const src = randomImage(w, h);
      return {
        w,
        h,
        radius,
        mismatches: mismatches(runner.gaussianBlur(src, w, h, radius), g.gaussianBlurRgba8(src, w, h, radius)),
      };
    });
  };

  // 2. Invert stacks of 1, 2 and 3 filters with a random mask against the CPU stack.
  const invertParity = async (
    shapes = [
      [129, 65],
      [2048, 1536],
    ]
  ) => {
    const { r, s } = await load();
    r.resetWebGL2FilterRunnerForTests();
    const runner = r.getWebGL2FilterRunner();
    if (!runner) return { available: false, state: r.getGpuState() };
    const rows = [];
    for (const [w, h] of shapes) {
      const src = randomImage(w, h);
      const mask = Uint8Array.from({ length: w * h }, () => next());
      for (const count of [1, 2, 3]) {
        const stack = {
          version: 1,
          filters: Array.from({ length: count }, (_, i) => ({ id: `f${i}`, type: 'adjustment.invert', enabled: true })),
        };
        const cpu = new Uint8ClampedArray(src);
        s.applyFilterStackCpu(cpu, stack, mask);
        rows.push({ w, h, count, mismatches: mismatches(runner.run(src, w, h, stack, mask), cpu) });
      }
    }
    return rows;
  };

  // 3. A real context loss and restore.
  const lifecycle = async () => {
    const { r } = await load();
    r.resetWebGL2FilterRunnerForTests();
    const log = [];
    const unsubscribe = r.subscribeGpuState((s) =>
      log.push(`${Math.round(performance.now())} ${s.state} ${s.reason ?? ''}`)
    );
    const runner = r.getWebGL2FilterRunner();
    const lose = runner.gl.getExtension('WEBGL_lose_context');
    lose.loseContext();
    await new Promise((resolve) => setTimeout(resolve, 50));
    let during = 'no error';
    try {
      runner.gaussianBlur(randomImage(8, 8), 8, 8, 1);
    } catch (e) {
      during = `${e.constructor.name}:${e.reason}`;
    }
    lose.restoreContext();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const again = r.getWebGL2FilterRunner();
    unsubscribe();
    return { during, recovered: Boolean(again) && again.gaussianBlur(randomImage(8, 8), 8, 8, 1).length === 256, log };
  };

  // 4. An ascending size ladder. Stop at the first error; keep steps modest and do it when nothing else is running.
  const ladder = async (megapixels, radius = 8) => {
    const { r } = await load();
    r.resetWebGL2FilterRunnerForTests();
    const rows = [];
    for (const mp of megapixels) {
      const w = Math.round(Math.sqrt(mp * 1e6 * (4 / 3)));
      const h = Math.round(w * 0.75);
      try {
        const t0 = performance.now();
        r.getWebGL2FilterRunner().gaussianBlur(new Uint8ClampedArray(w * h * 4).fill(7), w, h, radius);
        rows.push({ mp, w, h, ms: Math.round(performance.now() - t0) });
      } catch (e) {
        rows.push({ mp, w, h, error: `${e.constructor.name}:${e.reason ?? e.message}` });
        break;
      }
    }
    return rows;
  };

  globalThis.gv = { parity, invertParity, lifecycle, ladder };
}
```

To exercise the UI instead (dialog, Gallery, menu), open an image as above, click `header-filter-menu-button`, then
`filter-menu-blur-button` and `filter-menu-gaussian-blur-button` (or `filter-menu-filter-gallery-button`), and read the
dialog's `[role=dialog]` text, `[role=status]` and `[role=alert]` elements and the History rows. Simulate a loss with the
`loseContext()` call above and read what the UI says.

## What still needs the operator

`npm run qualify:filters:local`, `npm run qualify:filters:check`, `PH_STRESS=1 npm run stress:filters` and the Playwright
specs need a machine where Chrome can start its GPU process. They produce the qualification receipts that the filter
admission budgets are derived from (see [the filter GPU qualification brief](briefs/filter-gpu-qualification.md)). An
agent can verify the page-side logic of a spec in the pane, but a green pane run is not a Playwright run and must be
reported as one or the other.
