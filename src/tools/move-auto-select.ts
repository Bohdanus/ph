import type { ToolArgs } from '../contexts/tool-types.ts';

/** On unless the user turned it off, so settings saved before the option existed keep it on. */
export function isAutoSelectOn(args: ToolArgs | null | undefined): boolean {
  return args?.toolName !== 'reposition' || args.autoSelect !== false;
}

type ModifierState = Readonly<{ metaKey: boolean; ctrlKey: boolean }>;

const isApplePlatform = () => /^(Mac|iPhone|iPad)/.test(navigator.platform);

/** Cmd on a Mac and Ctrl elsewhere turn Auto-Select the other way for one press. */
export const invertsAutoSelect = (event: ModifierState): boolean => (isApplePlatform() ? event.metaKey : event.ctrlKey);

/** On a Mac, Ctrl with the primary button is the secondary click: it opens a menu and drags nothing. */
export const isSecondaryClick = (event: ModifierState & { button: number }): boolean =>
  event.button === 0 && event.ctrlKey && isApplePlatform();
