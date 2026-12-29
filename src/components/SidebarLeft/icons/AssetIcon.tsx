import { IconShell } from './IconShell.tsx';
import type { SvgIconFactory } from '../types.ts';

const svgAssets = import.meta.glob('../../../assets/tool-icons/currentColor/*.svg', {
  eager: true,
  import: 'default',
  query: '?raw',
}) as Record<string, string>;

export const createAssetIcon = (name: string): SvgIconFactory => {
  const assetPath = `../../../assets/tool-icons/currentColor/${name}.svg`;
  const source = svgAssets[assetPath];

  if (source === undefined) throw new Error(`Missing toolbar icon asset: ${name}`);

  // The supplied assets are indented source. The line breaks between their tags would become text nodes of the icon, and
  // text before a label breaks anything that reads the raw text of a row that holds an icon (PEWORK-1767: the History
  // rows, found by `hasText: /^draw/` in the end-to-end specs). No asset carries text, so dropping them loses nothing.
  const body = source
    .slice(source.indexOf('>') + 1, source.lastIndexOf('</svg>'))
    .replace(/>\s+</g, '><')
    .trim();

  return ({ title }) => (
    <IconShell title={title}>
      <g dangerouslySetInnerHTML={{ __html: body }} />
    </IconShell>
  );
};
