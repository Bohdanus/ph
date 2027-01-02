import React, { useState, type InputHTMLAttributes } from 'react';

type MarqueeNumberInputProps = Pick<
  InputHTMLAttributes<HTMLInputElement>,
  'id' | 'className' | 'min' | 'max' | 'step'
> & {
  accepted: number;
  /** `toolArgsSourceRevision`: moves when the args are loaded from somewhere other than this bar. */
  revision: number;
  isValid: (value: number) => boolean;
  onAccept: (value: number) => void;
};

/**
 * A number field of a marquee options bar. The typed text is held apart from the accepted value, so the field can be
 * cleared and retyped. A valid entry is published as it is typed; an incomplete one is never written, because a zero
 * ratio or extent is not a constraint and the drag would silently be free while the field claimed otherwise.
 */
const MarqueeNumberInput: React.FC<MarqueeNumberInputProps> = ({
  accepted,
  revision,
  isValid,
  onAccept,
  ...attributes
}) => {
  const [draft, setDraft] = useState<{ text: string; accepted: number; revision: number } | null>(null);
  const superseded = draft !== null && (draft.accepted !== accepted || draft.revision !== revision);
  // Dropped, not only ignored, so the text cannot come back if the accepted value later returns.
  if (superseded) setDraft(null);

  return (
    <input
      {...attributes}
      type="number"
      value={draft && !superseded ? draft.text : String(accepted)}
      onChange={(event) => {
        const text = event.target.value;
        const next = Number(text);
        const valid = isValid(next);
        setDraft({ text, accepted: valid ? next : accepted, revision });
        if (valid) onAccept(next);
      }}
      onBlur={() => setDraft(null)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === 'Escape') setDraft(null);
      }}
    />
  );
};

export default MarqueeNumberInput;
