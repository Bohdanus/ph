const READOUT_BASE_CLASS = 'inline-block shrink-0 whitespace-nowrap text-right tabular-nums';
const BOLD_CLASS = 'font-bold text-gray-900 dark:text-gray-200';

export const TOOLBAR_NUMERIC_READOUT_CLASS = `${READOUT_BASE_CLASS} w-[6ch]`;

export const TOOLBAR_NUMERIC_READOUT_BOLD_CLASS = `${TOOLBAR_NUMERIC_READOUT_CLASS} ${BOLD_CLASS}`;

/** For a bold readout whose longest value has seven characters, such as 499.5px. */
export const TOOLBAR_NUMERIC_READOUT_BOLD_WIDE_CLASS = `${READOUT_BASE_CLASS} w-[7ch] ${BOLD_CLASS}`;
