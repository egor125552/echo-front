export const manifest = {
  id: "landing-protection", version: "1.0.0",
  requires: ["match-api", "entities", "combat", "health"],
  capabilities: ["services.consume", "services.provide", "events.on", "components.read"],
};

const duration = 20000;
export function setup(ctx) {
  const api = ctx.services.get("match-api");
  const entities = ctx.services.get("entities");
  const shields = new Map();
  // Only a new life arms the landing timer. Deploying a second canopy,
  // teleporting and a suit jump cannot grant another shield.
  function arm({entityId}) {
    const player = entities.get(entityId);
    if (player?.kind === "human" && !player.bot && !player.botParachutist) {
      shields.set(entityId, Infinity);
    }
  }
  ctx.events.on("entity:spawned", arm, {priority:1000});
  ctx.events.on("entity:respawned", arm);
  ctx.events.on("parachute:landed", packet => {
    if (shields.get(packet.entityId) !== Infinity || packet.killed) return;
    shields.set(packet.entityId, (packet.now ?? Date.now()) + duration);
    packet.shieldSeconds = duration / 1000;
  }, {priority:500});

  function clear({entityId,ownerId}) {
    shields.delete(entityId ?? ownerId);
  }
  for (const name of ["entity:died","entity:removed","weapon:fired","mine:planted",
    "nuke:launched","cannon:launched","combat:attack"]) ctx.events.on(name, clear);
  ctx.events.on("battle-royale:ended", () => shields.clear());
  function seconds(id,now=Date.now()) {
    const end = shields.get(id);
    if (end === undefined) return 0;
    if (end === Infinity) {
      // A direct placement on the ground can skip parachute:landed.
      // During a normal touchdown landedAt is set before fall damage is resolved.
      const chute = ctx.components.get(id, "Parachute");
      if (chute?.airborne) return -1;
      if (Number.isFinite(chute?.landedAt)) {
        return Math.max(0, Math.ceil((chute.landedAt + duration - now) / 1000));
      }
      if (chute?.phase === "landed") shields.delete(id);
      return 0;
    }
    if (now >= end) return 0;
    return Math.ceil((end-now)/1000);
  }
  const snapshot = api.snapshotFor.bind(api);
  api.snapshotFor = (id,now=Date.now()) => {
    const state = snapshot(id,now);
    const shield = seconds(id,now);
    return shield ? {...state, landingShield:shield} : state;
  };
  ctx.services.provide("landing-protection", {
    isProtected: (id,now) => seconds(id,now) !== 0,
  });
}
