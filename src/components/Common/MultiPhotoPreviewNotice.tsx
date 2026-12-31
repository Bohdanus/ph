import { useState } from 'react';

/** The risk of the multi-photo preview (PEWORK-2045), on screen until the person says they have read it. */
export function MultiPhotoPreviewNotice({ message }: { message: string | null }) {
  const [dismissed, setDismissed] = useState(false);
  if (!message || dismissed) return null;
  return (
    <div
      className="fixed bottom-10 left-1/2 z-[900] flex w-max max-w-[min(36rem,calc(100vw-2rem))] -translate-x-1/2 items-center gap-3 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 shadow-lg dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
      data-testid="multi-photo-preview-notice"
      role="status"
    >
      <span>{message}</span>
      <button
        className="min-h-11 shrink-0 rounded border border-amber-300 px-3 font-semibold dark:border-amber-700"
        data-testid="multi-photo-preview-notice-dismiss"
        onClick={() => setDismissed(true)}
        type="button"
      >
        OK
      </button>
    </div>
  );
}
