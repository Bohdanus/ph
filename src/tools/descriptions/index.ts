import type { ToolName } from '../../contexts/tool-types.ts';

import type { ToolDescription } from './types.ts';
import { eyedropperDrawDescriptions } from './eyedropper-draw.ts';
import { focusDescriptions } from './focus.ts';
import { paintDescriptions } from './paint.ts';
import { penDescriptions } from './pen.ts';
import { selectionDescriptions } from './selection.ts';
import { shapeDescriptions } from './shape.ts';
import { transformDescriptions } from './transform.ts';
import { typeCropDescriptions } from './type-crop.ts';
import { viewDescriptions } from './view.ts';
import { patchDescriptions } from './patch.ts';

const { star: _starDescription, ...registeredShapeDescriptions } = shapeDescriptions;

export type {
  ToolControl,
  ToolControlStatus,
  ToolDescription,
  ToolImplementationStatus,
  ToolModifier,
  ToolShortcut,
} from './types.ts';

/**
 * Every tool, described.
 *
 * The annotation is the point of the file. The eight family modules above are written by
 * independent research passes against eight tool families, and nothing at runtime would notice
 * if one of them quietly stopped covering its family. This `Record<ToolName, ToolDescription>`
 * does: `ToolName` is `keyof ToolArgsByName`, so dropping a key from a family — or adding one
 * Photoshop has no tool for — is a TypeScript error at the merge, not a tooltip that renders
 * `undefined`.
 *
 * A spread is silent about a key two families both define, so
 * `__tests__/toolDescriptions.test.ts` asserts the families are disjoint from the raw source
 * text as well as at runtime. The compiler covers the missing half; only a test covers the
 * duplicated half.
 */
export const toolDescriptions: Record<ToolName, ToolDescription> = {
  ...selectionDescriptions,
  ...paintDescriptions,
  ...focusDescriptions,
  ...registeredShapeDescriptions,
  ...penDescriptions,
  ...typeCropDescriptions,
  ...transformDescriptions,
  ...eyedropperDrawDescriptions,
  ...viewDescriptions,
  ...patchDescriptions,
  filter: {
    photoshopName: 'Filter Gallery',
    summary: 'Apply and stack non-destructive smart filters with live preview',
    purpose:
      'The Filter Gallery and smart filters system allows applying multiple filters non-destructively. Each filter is a re-editable node in a filter graph with its own parameters, blend mode, opacity, and mask. Filters execute on the GPU via WebGL/WebGPU for real-time 60fps preview at full resolution, with proxy rendering for interactive adjustment.',
    options: [
      {
        control: 'Filter Category',
        detail: 'Categories: Blend Modes, Adjustments, Blur, Sharpen, Noise, Distort, AI Filters',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/FilterOptionsBar.tsx:14',
      },
      {
        control: 'Add Filter',
        detail: "Click any filter to add it to the active layer's filter stack",
        status: 'present',
        appRef: 'src/components/ToolbarsRight/FilterOptionsBar.tsx:292',
      },
      {
        control: 'Filter Parameters',
        detail:
          'Each filter exposes Photoshop-compatible sliders, checkboxes, dropdowns, curve editors, and gradient editors',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/FilterOptionsBar.tsx:68',
      },
      {
        control: 'Enabled',
        detail: 'Toggle filter on/off without removing it from the stack',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/FilterOptionsBar.tsx:184',
      },
      {
        control: 'Opacity',
        detail: 'Blend filter result with source (0-100%)',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/FilterOptionsBar.tsx:193',
      },
      {
        control: 'Blend Mode',
        detail: '27+ Photoshop blend modes (Normal, Multiply, Screen, Overlay, Soft Light, etc.)',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/FilterOptionsBar.tsx:208',
      },
      {
        control: 'Move Up/Down',
        detail: 'Reorder filters in the stack to change processing order',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/FilterOptionsBar.tsx:247',
      },
      {
        control: 'Remove',
        detail: 'Delete a filter from the stack',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/FilterOptionsBar.tsx:238',
      },
    ],
    modifiers: [],
    shortcuts: [],
    implementation: 'partial',
    implementationRefs: [
      'src/filters/graph/FilterGraph.ts:1',
      'src/filters/webgl/FilterPipeline.ts:1',
      'src/components/ToolbarsRight/FilterOptionsBar.tsx:1',
    ],
    appNotes:
      'Filter graph DAG implementation is complete with WebGL shader pipeline. AI filters (MobileSAM, MediaPipe, Real-ESRGAN, DDColor, LaMa) are templated but require ONNX Runtime Web integration. All 27+ blend modes implemented in shaders. Proxy rendering and mipmap pyramid for zoom-independent quality are implemented. Non-destructive smart filter stack per layer is functional.',
    sources: [
      'https://helpx.adobe.com/photoshop/using/filter-gallery.html',
      'https://helpx.adobe.com/photoshop/using/smart-filters.html',
    ],
  },
};

export const getToolDescription = (name: ToolName): ToolDescription => toolDescriptions[name];

/**
 * The full record is for the tests, the generator and `docs/TOOLS.md` — **not** for the
 * application. It measures 215 kB raw / 58 kB gzipped, and the toolbar only ever reads a
 * one-line summary and a status, so it imports the generated projection in `./tooltips.ts`
 * instead. `descriptionKeyFor` lives there for the same reason and is re-exported here so the
 * generator reaches one definition rather than two.
 */
export { descriptionKeyFor } from './tooltips.ts';
