import { beginCommandStatus, commandStatusScope, type CommandStatusScopeInput } from './command-status-store.ts';
import { RASTER_COMMAND_OK } from './raster-command-refusal.ts';

/**
 * Commits a Dodge, Burn or Sponge stroke and says in the footer when it was turned down (PEWORK-1255).
 *
 * `commit` runs at once, in the caller's event. `scope` is the caller's render: the reason is shown only while the
 * document, its history position and the active layer are still those. A refused stroke leaves no preview behind,
 * or the next tool switch would write the stroke the notice says was not applied. The preview dropped is the one in
 * the slot as `commit` returns: a stroke begun before the refusal arrives has staged another, and keeps it
 * (PEWORK-2156). A throw is not caught: it can come after the Store accepted the edit, so nothing is claimed about it.
 */
export const commitTonalStroke = async ({
  toolLabel,
  scope,
  commit,
  readPreview,
  dropPreview,
}: {
  toolLabel: 'Dodge' | 'Burn' | 'Sponge';
  scope: CommandStatusScopeInput;
  commit: () => Promise<boolean>;
  /** The preview now in the stroke's layer slot, if any. */
  readPreview: () => object | undefined;
  dropPreview: () => void;
}): Promise<void> => {
  const completeStatus = beginCommandStatus(commandStatusScope(scope));
  const committed = commit();
  // Read before yielding, so this is what this stroke left in the slot.
  const preview = readPreview();
  if ((await committed) !== false) {
    completeStatus(RASTER_COMMAND_OK);
    return;
  }
  if (preview && readPreview() === preview) dropPreview();
  completeStatus({
    ok: false,
    refusal: {
      code: 'commit-refused',
      message: `${toolLabel} could not be applied to this layer. Nothing was changed.`,
    },
  });
};
