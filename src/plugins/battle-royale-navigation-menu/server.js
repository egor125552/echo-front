export const manifest = {
  id: "battle-royale-navigation-menu",
  version: "1.0.1",
  requires: ["battle-royale-navigation", "match-api"],
  capabilities: ["services.consume"],
};

function publicTarget(target) {
  return {
    id: target.id,
    name: target.name,
    kind: target.kind,
    distance: Number(target.distance) || 0,
    outsideSafeZone: Boolean(target.outsideSafeZone),
  };
}

function isTutorialMapTarget(target) {
  if (!target) return false;
  if (target.id === "warehouse") return true;
  if (target.kind === "crate") {
    const crateId = String(target.metadata?.crateId ?? "");
    return crateId.startsWith("crate-ground-") || crateId.startsWith("crate-upper-");
  }
  return false;
}

export async function setup(ctx) {
  const navigation = ctx.services.get("navigation");
  const matchApi = ctx.services.get("match-api");
  const originalHandleInput = matchApi.handleInput.bind(matchApi);
  const originalSnapshotFor = matchApi.snapshotFor.bind(matchApi);

  matchApi.handleInput = (playerId, input = {}, now = Date.now()) => {
    const requested = String(input.navigationSelectTargetId ?? "").trim();
    if (requested) {
      const wantsActivate = Boolean(input.navigationActivateSelected || input.navigationTogglePressed);
      const selected = navigation.selectTarget(playerId, requested, now, { announce: !wantsActivate });
      if (selected && wantsActivate) {
        const current = navigation.stateFor?.(playerId, now);
        if (!current?.active || current.activeTargetId !== selected.id) {
          navigation.toggle(playerId, now);
        }
      }
      if (input.navigationTogglePressed) {
        return originalHandleInput(playerId, { ...input, navigationTogglePressed: false }, now);
      }
    }
    return originalHandleInput(playerId, input, now);
  };

  matchApi.snapshotFor = (playerId, now = Date.now()) => {
    const run = () => {
      const snapshot = originalSnapshotFor(playerId, now);
      const rawTargets = navigation.availableTargets(playerId);
      const isTutorial = ctx.services.has("battle-royale-tutorial");
      const visibleTargets = isTutorial
        ? rawTargets.filter(isTutorialMapTarget)
        : rawTargets;
      const items = (visibleTargets.length ? visibleTargets : rawTargets).map(publicTarget);
      return {
        ...snapshot,
        navigation: {
          ...(snapshot.navigation ?? {}),
          menuTitle: "Карта",
          items,
        },
      };
    };
    return navigation.withTargetCache ? navigation.withTargetCache(run) : run();
  };
}
