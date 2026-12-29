/**
 * Reversible feature/plugin toggle flags.
 * Flip any flag back to `true` to re-enable that feature cleanly without removing plugin code.
 */
export const PLUGIN_FLAGS = {
  // Electric Lukashenko suit, boss drops, electro-rifle, shop drop, and rival boss AI
  electroLukashenko: false,
  // Electric Lukashenko's Residence building, Residence shop, Officials guards, and deep bunker
  electroResidence: false,
};

export function isPluginFeatureEnabled(flagName) {
  return Boolean(PLUGIN_FLAGS[flagName]);
}
