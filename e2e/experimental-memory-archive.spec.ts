import { expect, test } from '@playwright/test';

test('experimental session archive commits generations and rejects stale writers', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const path = '/src/engine/memory/session-archive.ts';
    const { SessionArchive } = await import(/* @vite-ignore */ path) as typeof import('../src/engine/memory/session-archive.ts');
    const a = await SessionArchive.open();
    const b = await SessionArchive.open();
    const id = crypto.randomUUID();
    try {
      const bytes = new Uint8Array(2 * 1024 * 1024 + 17);
      for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
      const first = await a.write(id, null, new Blob([bytes]));
      const parts: Blob[] = [];
      for await (const part of b.read(first)) parts.push(part);
      const restored = new Uint8Array(await new Blob(parts).arrayBuffer());
      const exact = restored.length === bytes.length && restored.every((v, i) => v === bytes[i]);
      const raceId = crypto.randomUUID();
      const race = await Promise.allSettled([
        a.write(raceId, null, new Blob(['a'])),
        b.write(raceId, null, new Blob(['b'])),
      ]);
      const wins = race.filter((r) => r.status === 'fulfilled').length;
      const conflicts = race.filter((r) => r.status === 'rejected' && r.reason?.code === 'conflict').length;
      const next = await b.write(id, first.generation, new Blob(['new']));
      let oldSize = 0;
      for await (const part of a.read(first)) oldSize += part.size;
      const signal = AbortSignal.abort();
      let cancelled = false;
      const cancelledId = crypto.randomUUID();
      try { await a.write(cancelledId, null, new Blob(['x']), signal); }
      catch (error) { cancelled = (error as { code?: string }).code === 'cancelled'; }
      return { exact, chunks: first.chunks, wins, conflicts, oldSize, next: next.generation !== first.generation,
        cancelled, noHead: await a.head(cancelledId) === null };
    } finally { a.close(); b.close(); }
  });
  expect(result).toEqual({ exact: true, chunks: 3, wins: 1, conflicts: 1, oldSize: 2 * 1024 * 1024 + 17,
    next: true, cancelled: true, noHead: true });
});

test('experimental tile archive preserves canonical tile identity', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const archivePath = '/src/engine/memory/tile-archive.ts';
    const colorPath = '/src/engine/contracts/color.ts';
    const { TileArchive } = await import(/* @vite-ignore */ archivePath) as typeof import('../src/engine/memory/tile-archive.ts');
    const { LINEAR_SRGB_WORKING } = await import(/* @vite-ignore */ colorPath) as typeof import('../src/engine/contracts/color');
    const archive = await TileArchive.open();
    try {
      const payload = new Uint8Array([10, 20, 30, 255]);
      const meta = { semantic: 'color' as const, format: 'rgba8-unorm' as const, width: 1, height: 1,
        color: LINEAR_SRGB_WORKING };
      const id = await archive.put(meta, payload);
      const again = await archive.put(meta, payload.slice());
      const restored = await archive.get(id, meta);
      return { sameId: id === again, pixels: Array.from(restored.payload) };
    } finally { archive.close(); }
  });
  expect(result).toEqual({ sameId: true, pixels: [10, 20, 30, 255] });
});
