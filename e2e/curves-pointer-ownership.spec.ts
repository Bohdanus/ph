import { expect, type Page, test } from './fixtures/extended-test';

/** PEWORK-1523: a knot drag belongs to the pointer and the channel that started it. */

async function openCurves(page: Page) {
  await page.goto('/');
  await page.getByTestId('header-image-menu-button').click();
  await page.getByTestId('image-menu-adjustments-button').click();
  await page.getByTestId('image-menu-adjustments-curves-button').click();
  const editor = page.getByTestId('curve-editor');
  await expect(editor).toBeVisible();
  const box = (await editor.boundingBox())!;
  /** A point of the plot, as fractions of its width and height from the top left. */
  return (x: number, y: number) => ({ x: box.x + box.width * x, y: box.y + box.height * y });
}

/** The knots as the plot draws them, in its own 0..100 space. */
const knots = (page: Page) =>
  page
    .getByTestId('curve-knot')
    .evaluateAll((circles) =>
      circles.map((circle) => [Number(circle.getAttribute('cx')), Number(circle.getAttribute('cy'))].map(Math.round))
    );

/** Presses on empty plot and drags, leaving the button down. */
async function startDrag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 4 });
}

const ENDS = [
  [0, 100],
  [100, 0],
];

test.describe('Curves pointer ownership', () => {
  test('a channel switched mid-drag is not edited by that drag', async ({ page }) => {
    const at = await openCurves(page);
    await startDrag(page, at(0.5, 0.5), at(0.4, 0.3));

    // The button is still down, so the channel is switched from the keyboard.
    await page.getByTestId('curves-channel-red').focus();
    await page.keyboard.press('Enter');
    const move = at(0.6, 0.8);
    await page.mouse.move(move.x, move.y, { steps: 4 });
    await page.mouse.up();
    expect(await knots(page)).toEqual(ENDS);

    await startDrag(page, at(0.5, 0.5), at(0.7, 0.6));
    await page.mouse.up();
    expect(await knots(page)).toEqual([ENDS[0], [70, 60], ENDS[1]]);

    await page.getByTestId('curves-channel-rgb').click();
    expect(await knots(page)).toEqual([ENDS[0], [40, 30], ENDS[1]]);
  });

  test('a pen pressed during a mouse drag neither adds a point nor takes the drag', async ({ page }) => {
    const at = await openCurves(page);
    await startDrag(page, at(0.5, 0.5), at(0.4, 0.3));

    const cdp = await page.context().newCDPSession(page);
    const pen = (type: 'mousePressed' | 'mouseReleased') =>
      cdp.send('Input.dispatchMouseEvent', {
        type,
        ...at(0.8, 0.8),
        button: 'left',
        buttons: type === 'mousePressed' ? 1 : 0,
        clickCount: 1,
        pointerType: 'pen',
      });
    await pen('mousePressed');
    expect(await knots(page)).toEqual([ENDS[0], [40, 30], ENDS[1]]);

    // Still the mouse's drag while the pen is down.
    const last = at(0.3, 0.2);
    await page.mouse.move(last.x, last.y, { steps: 4 });
    expect(await knots(page)).toEqual([ENDS[0], [30, 20], ENDS[1]]);

    await pen('mouseReleased');
    await page.mouse.up();
    expect(await knots(page)).toEqual([ENDS[0], [30, 20], ENDS[1]]);
  });

  test('losing the capture ends the drag, and the next press starts a fresh one', async ({ page }) => {
    const at = await openCurves(page);
    await page.getByTestId('curve-editor').evaluate((editor) => {
      editor.addEventListener('pointerdown', (event) => {
        editor.setAttribute('data-pointer', String((event as PointerEvent).pointerId));
      });
    });
    await startDrag(page, at(0.5, 0.5), at(0.4, 0.3));

    await page.getByTestId('curve-editor').evaluate((editor) => {
      editor.releasePointerCapture(Number(editor.getAttribute('data-pointer')));
    });
    const stray = at(0.6, 0.8);
    await page.mouse.move(stray.x, stray.y, { steps: 4 });
    expect(await knots(page)).toEqual([ENDS[0], [40, 30], ENDS[1]]);
    await page.mouse.up();

    await startDrag(page, at(0.4, 0.3), at(0.2, 0.4));
    await page.mouse.up();
    expect(await knots(page)).toEqual([ENDS[0], [20, 40], ENDS[1]]);
  });

  test('a point removed from the keyboard ends the drag, so the release edits no other point', async ({ page }) => {
    const at = await openCurves(page);
    for (const x of [0.25, 0.75]) {
      await page.mouse.click(at(x, 1 - x).x, at(x, 1 - x).y);
    }
    // Pressing the middle point focuses it, so the keys that follow reach it while the button stays down.
    await startDrag(page, at(0.5, 0.5), at(0.5, 0.4));
    await page.getByTestId('curve-knot').nth(1).press('Delete');
    const left = await knots(page);
    expect(left).toHaveLength(4);

    const move = at(0.6, 0.2);
    await page.mouse.move(move.x, move.y, { steps: 4 });
    await page.mouse.up();
    expect(await knots(page)).toEqual(left);

    await startDrag(page, at(0.5, 0.4), at(0.5, 0.2));
    await page.mouse.up();
    expect(await knots(page)).toEqual([ENDS[0], [50, 20], left[2], ENDS[1]]);
  });
});
