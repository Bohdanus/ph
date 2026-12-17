import React from 'react';

/** Size in rem of the largest rectangle of the given aspect ratio that fits the box. */
export const fitAspect = (width: number, height: number, boxWidthRem: number, boxHeightRem: number) => {
  if (!(width > 0) || !(height > 0)) return { width: 0, height: 0 };
  const scale = Math.min(boxWidthRem / width, boxHeightRem / height);
  return { width: width * scale, height: height * scale };
};

/**
 * Preview rectangle of a canvas size. Both sides are set from one scale, so the drawn ratio is always the
 * image's ratio (an earlier version fixed the width and capped the height, which squashed every preset to
 * the same box).
 */
const AspectPreview: React.FC<{ width: number; height: number; boxWidthRem?: number; boxHeightRem?: number }> = ({
  width,
  height,
  boxWidthRem = 8,
  boxHeightRem = 4,
}) => {
  const size = fitAspect(width, height, boxWidthRem, boxHeightRem);
  return (
    <span
      className="flex items-center justify-center"
      style={{ width: `${boxWidthRem}rem`, height: `${boxHeightRem}rem` }}
      aria-hidden="true"
    >
      <span
        className="block rounded-sm border border-blue-300 bg-blue-50 dark:border-blue-600 dark:bg-blue-950"
        data-testid="aspect-preview"
        data-aspect={`${width}x${height}`}
        style={{ width: `${size.width}rem`, height: `${size.height}rem` }}
      />
    </span>
  );
};

export default AspectPreview;
