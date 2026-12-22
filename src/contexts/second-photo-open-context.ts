import { createContext, useContext } from 'react';

export type SecondPhotoOpenContextValue = Readonly<{
  available: boolean;
  busy: boolean;
  unavailableReason: string;
  openPicker: () => void;
}>;

export const SECOND_PHOTO_UNAVAILABLE_REASON =
  'Adding another photo is unavailable until a reviewed browser memory profile and the shared memory ledger are active.';

export const SecondPhotoOpenContext = createContext<SecondPhotoOpenContextValue>(
  Object.freeze({
    available: false,
    busy: false,
    unavailableReason: SECOND_PHOTO_UNAVAILABLE_REASON,
    openPicker: () => undefined,
  })
);

export function useSecondPhotoOpen(): SecondPhotoOpenContextValue {
  return useContext(SecondPhotoOpenContext);
}
