import type { ToolIconProps } from '../types';
import { IconShell, STROKE } from './IconShell';

export const FilterIcon = ({ title }: ToolIconProps) => (
  <IconShell title={title}>
    <path d="M16 4s8 9.5 8 14a8 8 0 1 1-16 0c0-4.5 8-14 8-14Z" fill={STROKE} opacity=".22" />
    <path d="M16 4s8 9.5 8 14a8 8 0 1 1-16 0c0-4.5 8-14 8-14Z" stroke={STROKE} strokeWidth="1.8" />
    <path d="M10 16h12" stroke={STROKE} strokeLinecap="round" strokeWidth="2" opacity=".7" />
    <path d="M10 20h12" stroke={STROKE} strokeLinecap="round" strokeWidth="2" opacity=".7" />
    <path d="M10 24h12" stroke={STROKE} strokeLinecap="round" strokeWidth="2" opacity=".7" />
    <circle cx="20" cy="12" r="1.5" fill={STROKE} opacity=".5" />
  </IconShell>
);
