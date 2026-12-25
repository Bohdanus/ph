// Goes to: src/components/ImageSizeDialog/__tests__/ImageSizeDialog.property.test.tsx
// Registration: none (src/ test, not scripts/__tests__).
//
// Seeded random edit sequences through the real dialog. After every edit the dialog is submitted and what it hands
// to `onApply` is compared with what it showed: the New Size row, the Physical Size row and the Resolution field.
// Two independent rules ride along: a change of units never changes the New Size on show, and a resolution is
// applied only when the user typed one or entered a physical size that is still part of the change.
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import ImageSizeDialog from '../ImageSizeDialog.tsx';
import type { Size } from '../../../contexts/general-types.ts';
import { ASSUMED_PPI, toDocumentResolution } from '../../../contexts/document-resolution.ts';

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const refusalFor = (size: Size) =>
  [size.width, size.height].every((side) => Number.isInteger(side) && side >= 1 && side <= 30000) ? null : 'Bad size.';

const SIDE_ENTRIES = ['1', '2', '3.5', '10', '37', '100', '100.5', '0', '-5', '', '0.4', '1200', '4999', '30001'];
const PPI_ENTRIES = ['72', '72.5', '96', '150', '299.5', '300', '600', '1', '0', '0.5', '', '32767', '32768', '-3'];
const UNITS = ['pixels', 'percent', 'inches', 'cm'];
const METHODS = ['smooth', 'nearest', 'off'];
const OPS = ['width', 'height', 'ppi', 'units', 'method', 'linked'] as const;

const START: ReadonlyArray<readonly [Size, number | null]> = [
  [{ width: 800, height: 600 }, null],
  [{ width: 1200, height: 600 }, 300],
  [{ width: 1, height: 1 }, null],
  [{ width: 7, height: 5 }, 72.5],
  [{ width: 4000, height: 3000 }, 299.9994],
];

/** More sequences for a longer hunt: IMAGE_SIZE_SEEDS=300 npx vitest run <this file>. */
const SEEDS = Number(process.env.IMAGE_SIZE_SEEDS ?? 30);
const PER_INCH = { inches: 1, cm: 2.54 } as const;
/** The four decimals the Physical Size row shows. */
const shown = (value: number) => String(Number(value.toFixed(4)));

describe('ImageSizeDialog, what is applied is what was shown', () => {
  describe.each(START.map((start, index) => [index, start] as const))(
    'start %i',
    (_index, [currentSize, resolution]) => {
      it.each(Array.from({ length: SEEDS }, (_, index) => index + 1))('seed %i', (seed) => {
        const next = mulberry32(seed * 7919);
        const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
        const onApply = vi.fn((_size: Size, _method: string | null, _resolution?: number): string | null => null);
        const view = render(
          <ImageSizeDialog
            currentSize={currentSize}
            currentResolution={resolution}
            refusalFor={refusalFor}
            onApply={onApply}
            onClose={vi.fn()}
          />
        );
        const trace: string[] = [];
        /** An entry that leaves a field as it is raises no event in a browser either, so it is not sent. */
        const change = (label: string, value: string) => {
          const target = screen.getByLabelText(label) as HTMLInputElement | HTMLSelectElement;
          if (target.value === value) return false;
          trace.push(`${label}=${value}`);
          fireEvent.change(target, { target: { value } });
          return true;
        };

        // What the user has chosen so far, as a person would describe it. `typed`: a resolution was typed, or a
        // physical size was entered with Resample off. `sized`: a physical size was entered with Resample on.
        let typed = false;
        let sized = false;
        const read = () => ({
          sizeRow: screen.getByTestId('image-size-new').textContent ?? '',
          units: (screen.getByLabelText('Units') as HTMLSelectElement).value,
          method: (screen.getByLabelText('Resample') as HTMLSelectElement).value,
          ppiText: (screen.getByLabelText('Resolution (pixels/inch)') as HTMLInputElement).value,
          widthText: (screen.getByLabelText('Width') as HTMLInputElement).value,
          heightText: (screen.getByLabelText('Height') as HTMLInputElement).value,
        });
        const usable = (text: string) => toDocumentResolution(text.trim() === '' ? Number.NaN : Number(text)) !== null;

        for (let step = 0; step < 14; step += 1) {
          const op = pick(OPS);
          const before = read();
          const physicalBefore = before.units === 'inches' || before.units === 'cm';
          let nextUnits: string | null = null;
          let nextMethod: string | null = null;
          if (op === 'width' || op === 'height') {
            if (change(op === 'width' ? 'Width' : 'Height', pick(SIDE_ENTRIES)) && physicalBefore) {
              if (before.method === 'off' || typed) typed = true;
              else sized = true;
            }
          } else if (op === 'ppi') {
            if (change('Resolution (pixels/inch)', pick(PPI_ENTRIES))) typed = true;
          } else if (op === 'units') {
            // Pixels and Percent are disabled while Resample is off; a person cannot choose them there.
            const resampleOn = (screen.getByLabelText('Resample') as HTMLSelectElement).value !== 'off';
            nextUnits = pick(resampleOn ? UNITS : ['inches', 'cm']);
            if (!change('Units', nextUnits)) nextUnits = null;
          } else if (op === 'method') {
            nextMethod = pick(METHODS);
            if (!change('Resample', nextMethod)) nextMethod = null;
          } else {
            trace.push('linked');
            fireEvent.click(screen.getByLabelText('Constrain aspect ratio'));
          }

          const message = `seed ${seed}, step ${step}: ${trace.join(' ')}`;
          const physicalAfter = nextUnits === 'inches' || nextUnits === 'cm';
          if (nextUnits !== null && (physicalBefore || physicalAfter) && !usable(before.ppiText)) {
            // A physical size cannot be shown at an unusable resolution: the document's own is put back and chosen by nobody.
            typed = false;
            sized = false;
          }
          if (nextMethod === 'off') {
            if (!usable(before.ppiText)) typed = false;
            sized = false;
          }
          const sizeRow = screen.getByTestId('image-size-new').textContent ?? '';
          const physicalRow = screen.getByTestId('image-size-physical').textContent ?? '';
          const resolutionField = (screen.getByLabelText('Resolution (pixels/inch)') as HTMLInputElement).value;
          const method = (screen.getByLabelText('Resample') as HTMLSelectElement).value;
          const unitsOnShow = (screen.getByLabelText('Units') as HTMLSelectElement).value;
          const submitButton = screen.getByTestId('image-size-dialog-submit-button') as HTMLButtonElement;

          onApply.mockClear();
          fireEvent.submit(screen.getByTestId('image-size-dialog-form'));

          // The command is available exactly when the dialog shows a size.
          expect(onApply.mock.calls.length === 1, message).toBe(!submitButton.disabled);
          expect(sizeRow === '–', message).toBe(submitButton.disabled);
          expect(physicalRow === '–', message).toBe(submitButton.disabled);
          if (submitButton.disabled) continue;

          if (
            nextUnits !== null &&
            before.method !== 'off' &&
            (physicalBefore || physicalAfter) &&
            !usable(before.ppiText) &&
            sizeRow !== '–'
          ) {
            // A refused resolution is replaced by the document's own, or the assumed one, and the sides on show are
            // read at that: it never turns the entered sides into a handful of pixels.
            const restored = resolution ?? ASSUMED_PPI;
            const per = before.units === 'cm' ? PER_INCH.cm : 1;
            const pixelsOf = (text: string, side: 'width' | 'height') => {
              const entered = Number(text);
              if (before.units === 'pixels') return entered;
              if (before.units === 'percent') return Math.round((entered * currentSize[side]) / 100);
              return Math.round((entered * restored) / per);
            };
            const [w, h] = [pixelsOf(before.widthText, 'width'), pixelsOf(before.heightText, 'height')];
            if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
              const [shownW, shownH] = (sizeRow.match(/^(\d+) × (\d+) px$/) ?? []).slice(1).map(Number);
              expect(
                Math.abs(shownW! - w),
                `${message}: the refused resolution was used for the width`
              ).toBeLessThanOrEqual(1);
              expect(
                Math.abs(shownH! - h),
                `${message}: the refused resolution was used for the height`
              ).toBeLessThanOrEqual(1);
            }
          }
          if (nextUnits !== null && before.sizeRow !== '–' && usable(before.ppiText)) {
            expect(sizeRow, `${message}: changing the units changed the new size`).toBe(before.sizeRow);
          }

          const [size, appliedMethod, appliedResolution] = onApply.mock.lastCall!;
          expect(appliedResolution !== undefined, `${message}: resolution applied only when chosen`).toBe(
            typed || sized
          );
          expect(sizeRow, message).toBe(`${size.width} × ${size.height} px`);
          expect(refusalFor(size), message).toBeNull();
          expect(appliedMethod, message).toBe(method === 'off' ? null : method);
          if (method === 'off') expect(size, message).toEqual(currentSize);

          if (appliedResolution === undefined) {
            // Nothing chosen: the field still shows what the document has, or what is assumed for it.
            expect(Number(resolutionField), message).toBeCloseTo(resolution ?? ASSUMED_PPI, 3);
          } else {
            expect(toDocumentResolution(appliedResolution), message).not.toBeNull();
            // The field shows four decimals of a value the user did not type; the number applied is the exact one.
            expect(appliedResolution, message).toBeCloseTo(Number(resolutionField), 4);
          }

          // The Physical Size row is what the document measures after the change, to the four decimals it shows.
          const effective = appliedResolution ?? resolution ?? ASSUMED_PPI;
          const physicalUnit = unitsOnShow === 'cm' ? 'cm' : 'in';
          const per = unitsOnShow === 'cm' ? PER_INCH.cm : PER_INCH.inches;
          const width = shown((size.width / effective) * per);
          const height = shown((size.height / effective) * per);
          expect(physicalRow, message).toBe(`${width} × ${height} ${physicalUnit}`);
        }
        view.unmount();
      });
    }
  );
});
