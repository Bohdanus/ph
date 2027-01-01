import { createContext, useContext } from 'react';

export type SecondPhotoOpenContextValue = Readonly<{
  /** The default-off product flag; distinct from qualification/readiness. */
  enabled: boolean;
  available: boolean;
  busy: boolean;
  unavailableReason: string;
  openPicker: () => void;
  /** Asks the New dialog for an image and opens it beside the current photo. */
  newPhoto: () => void;
}>;

export const SECOND_PHOTO_UNAVAILABLE_REASON =
  'Adding another photo is unavailable until a reviewed browser memory profile and the shared memory ledger are active.';

export const SecondPhotoOpenContext = createContext<SecondPhotoOpenContextValue>(
  Object.freeze({
    enabled: false,
    available: false,
    busy: false,
    unavailableReason: SECOND_PHOTO_UNAVAILABLE_REASON,
    openPicker: () => undefined,
    newPhoto: () => undefined,
  })
);

export function useSecondPhotoOpen(): SecondPhotoOpenContextValue {
  return useContext(SecondPhotoOpenContext);
}
