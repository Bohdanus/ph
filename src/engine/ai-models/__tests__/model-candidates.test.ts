import { describe, expect, it } from 'vitest';
import { admission } from '../../../util/model-vault.ts';
import { CANDIDATE_MODEL_SETS, FACE_LANDMARKER_CANDIDATE, U2NETP_CANDIDATE } from '../candidates.ts';
import { planFirstUse } from '../plan.ts';
import { assetManifest, hasKnownSize, validateModelSet } from '../validate.ts';

describe('candidate model sets (inert data, not admitted)', () => {
  it('carry the owner figures exactly', () => {
    const face = FACE_LANDMARKER_CANDIDATE.assets[0]!;
    expect(face.bytes).toBe(3_758_596);
    expect(face.sha256).toBe('64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff');
    expect(face.url).toContain('/float16/1/');
    expect(face.url).not.toContain('latest');
    expect(FACE_LANDMARKER_CANDIDATE.purpose).toBe('Finds facial landmarks to outline a face on this device.');
    const u2 = U2NETP_CANDIDATE.assets[0]!;
    expect(u2.bytes).toBe(4_574_861);
    expect(u2.sha256).toBe('309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8');
    expect(U2NETP_CANDIDATE.purpose).toBe('Finds the main subject so the editor can select everything around it.');
  });

  for (const raw of CANDIDATE_MODEL_SETS) {
    describe(raw.family, () => {
      const result = validateModelSet(raw);
      it('is a structurally valid set that no option can make downloadable while it is a candidate', () => {
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const codes = result.set.disabled.map((r) => r.code);
        expect(codes).toContain('not-admitted');
        expect(codes).toContain('not-fetchable');
        expect(codes).toContain('host-not-allowlisted');
        // Runtime files are not chosen: unknown size, so the weights alone are never presented as the total.
        expect(codes).toContain('unknown-size');
        expect(result.set.totalBytes).toBe(null);
        expect(result.set.assets.every((a) => a.fetchable === false)).toBe(true);
        // Even with every host allowlisted and test mode on, the candidate stays blocked.
        const permissive = validateModelSet(raw, {
          allowedHosts: result.set.sourceHosts,
          allowTestFixtures: true,
        });
        expect(permissive.ok && permissive.set.disabled.some((r) => r.code === 'not-admitted')).toBe(true);
      });

      it('planFirstUse refuses it with the not-admitted reason, cached or not', () => {
        if (!result.ok) throw new Error('invalid');
        const none = planFirstUse(result.set, new Map());
        expect(none.kind).toBe('blocked');
        expect(none.consentKey).toBe(null);
        expect(none.reasons.map((r) => r.code)).toEqual(['not-admitted']);
        const all = planFirstUse(result.set, new Map(result.set.assets.map((a) => [a.id, 'ready' as const])));
        expect(all.kind).toBe('blocked');
        expect(all.reasons.map((r) => r.code)).toEqual(['not-admitted']);
      });

      it('is needs-review under the vault admission rule as well (license not read)', () => {
        if (!result.ok) throw new Error('invalid');
        for (const asset of result.set.assets.filter(hasKnownSize)) {
          expect(admission(assetManifest(result.set, asset)).status).toBe('needs-review');
        }
      });
    });
  }
});
