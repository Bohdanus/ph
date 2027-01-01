import { beginCommandStatus, commandStatusScope, type CommandStatusScopeInput } from './command-status-store.ts';
import { RASTER_COMMAND_OK } from './raster-command-refusal.ts';

/**
 * Commits a Dodge, Burn or Sponge stroke and says in the footer when it was turned down (PEWORK-1255).
 *
 * `commit` runs at once, in the caller's event. `scope` is the caller's render: the reason is shown only while the
 * document, its history position and the active layer are still those. A refused stroke leaves no preview behind,
 * or the next tool switch would write the stroke the notice says was not applied. A throw is not caught: it can come
 * after the Store accepted the edit, so nothing is claimed about it.
 */
export const commitTonalStroke = async ({
  toolLabel,
  scope,
  commit,
  dropPreview,
}: {
  toolLabel: 'Dodge' | 'Burn' | 'Sponge';
  scope: CommandStatusScopeInput;
  commit: () => Promise<boolean>;
  dropPreview: () => void;
}): Promise<void> => {
  const completeStatus = beginCommandStatus(commandStatusScope(scope));
  if ((await commit()) !== false) {
    completeStatus(RASTER_COMMAND_OK);
    return;
  }
  dropPreview();
  completeStatus({
    ok: false,
    refusal: {
      code: 'commit-refused',
      message: `${toolLabel} could not be applied to this layer. Nothing was changed.`,
    },
  });
};
