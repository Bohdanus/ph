export const PHOTO_STAGE_ENV = 'PH_PHOTO_LIFECYCLE_STAGE';
export const PHOTO_SPEC_GLOB = '**/photo-lifecycle.spec.ts';
export type PhotoStage = 'poc' | 'initial';
export type PhotoSize = Readonly<{ width: number; height: number }>;
export const PHOTO_SIZES: Record<PhotoStage, PhotoSize> = {
  poc: { width: 4000, height: 3000 },
  initial: { width: 6000, height: 4000 },
};

export function photoStage(value: string | undefined): PhotoStage | undefined {
  if (value === undefined || value === '') return undefined;
  if (value === 'poc' || value === 'initial') return value;
  throw new Error(PHOTO_STAGE_ENV + ' must be poc or initial');
}
