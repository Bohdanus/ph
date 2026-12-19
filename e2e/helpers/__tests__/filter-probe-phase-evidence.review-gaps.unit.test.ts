import { describe, expect, it } from 'vitest';
import { attributePhaseEvidence, TASK_KIND, type PhaseWindowInput } from '../filter-probe-phase-evidence';

const PHASES: PhaseWindowInput[] = [
  { name: 'run', startMs: 1000, endMs: 2000 },
  { name: 'commit', startMs: 2000, endMs: 2301 },
];
const task = { kind: TASK_KIND, startMs: 1500, durationMs: 100 };

const unreadableLength = <T>(list: T[]) =>
  new Proxy(list, {
    get(target, key, receiver) {
      if (key === 'length') throw new Error('boom');
      return Reflect.get(target, key, receiver);
    },
  });

describe('review gaps in unreadable array lengths', () => {
  it('reports an unreadable phases array as exactly one unusable, unnamed phase report', () => {
    const evidence = attributePhaseEvidence([task], unreadableLength([...PHASES]));
    expect(evidence.phases).toEqual([
      { name: '<unreadable>', startMs: undefined, endMs: undefined, usable: false, problem: 'unreadable' },
    ]);
    expect(evidence.rejected).toEqual([]);
    expect(evidence.summary).toEqual({});
  });

  it('reports an unreadable events array without touching the phase reports', () => {
    const evidence = attributePhaseEvidence(unreadableLength([task]), PHASES);
    expect(evidence.phases.map((report) => [report.name, report.usable])).toEqual([
      ['run', true],
      ['commit', true],
    ]);
    expect(evidence.missingPhases).toEqual([]);
    expect(evidence.rejected).toEqual([{ index: 0, reason: 'unreadable', event: undefined }]);
  });

  it('refuses an expectedPhases that is falsy but not null or undefined, instead of using the defaults', () => {
    for (const falsy of [0, '', false]) {
      expect(() => attributePhaseEvidence([task], PHASES, { expectedPhases: falsy as never })).toThrow(
        /expectedPhases must be an array/
      );
    }
  });
});
