import { useRef } from 'react';
import { toolsMap } from '../../tools/toolsMap.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useBarOverflow } from './useBarOverflow.ts';

const TOOLBAR_BASE_CLASS =
  'toolbar-horizontal bg-gray-100 dark:bg-gray-800 border-b border-gray-300 dark:border-gray-700 h-[50px] [grid-area:toolbar] max-md:hidden';

const ToolbarHorizontal = () => {
  const [{ hasImage, toolName }] = useStore();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const { overflowing, open, setOpen, moreButtonRef } = useBarOverflow(
    wrapperRef,
    `${hasImage ? 'image' : 'empty'}:${toolName ?? ''}`
  );

  if (!toolName || !hasImage) {
    return <div data-chrome="options" className={TOOLBAR_BASE_CLASS}></div>;
  }

  const ToolComponent = toolsMap[toolName]?.toolboxComponent;

  if (!ToolComponent) {
    return (
      <div data-chrome="options" className={`${TOOLBAR_BASE_CLASS} flex items-center px-4 overflow-visible`}>
        <span className="text-xs text-amber-700 dark:text-amber-300">TODO: unregistered tool placeholder</span>
      </div>
    );
  }

  return (
    // `overflow-visible` from 1024px up, and only there.
    //
    // The toolbar has to stay `overflow-visible` on desktop because tool option panels
    // render popovers that must escape this 50px box — the text tool's font list is the
    // live one. The tablet band cannot: its widest panel (Transform) does not fit in
    // 768–1023px, and its controls at the far end are off-screen with no way to reach
    // them. `max-lg:overflow-x-auto` gives that band a horizontal scrollbar and leaves
    // desktop byte-identical.
    //
    // The "~1036px" an earlier version of this comment quoted for Transform was never a
    // measurement of the transform bar at all: 1036 is the RAIL's height threshold, the
    // height below which it folds two tiles (`e2e/toolbar-fit.spec.ts:258-261`). Transform's
    // own `min-content` is 548px, measured, and fits every band that shows this strip — so
    // the bar is not what needs the tablet scrollbar. Fine-pointer layout remains fixed at
    // 50px; coarse-pointer sliders use taller targets on tablets, so toolbar-horizontal
    // lets the grid row grow to the options panel's content height.
    //
    // Scrolling in the tablet band does clip vertically, which is why the font list is
    // portalled to `document.body` — see `src/components/ToolbarsRight/Text/FontSelect.tsx`.
    // `role="region"` + a name, because this strip is a direct child of the app grid and
    // therefore outside every landmark. axe's `region` rule is right about that: a
    // screen-reader user bypassing to the toolbar found nothing to land on. A landmark is
    // the honest fix — `role="toolbar"` satisfies nothing here, being a widget role.
    <div
      role="region"
      aria-label={`${toolName} tool options`}
      data-chrome="options"
      className={`${TOOLBAR_BASE_CLASS} flex items-center px-4 overflow-visible max-lg:overflow-x-auto`}
    >
      <div
        ref={wrapperRef}
        data-more-open={open ? '' : undefined}
        className={`flex-1 flex items-center ${toolName === 'text' ? 'min-w-0' : 'min-w-fit'} max-lg:min-w-max`}
      >
        <ToolComponent key={toolName} />
      </div>
      {overflowing && (
        <button
          ref={moreButtonRef}
          type="button"
          aria-expanded={open}
          aria-label="More options"
          onClick={() => setOpen(!open)}
          className="relative z-40 ml-2 shrink-0 rounded border border-gray-300 bg-white px-2 text-xs font-medium text-gray-700 hover:bg-gray-200 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-900"
        >
          More ▾
        </button>
      )}
    </div>
  );
};

export default ToolbarHorizontal;
