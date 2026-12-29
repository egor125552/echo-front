export const manifest = {
  id: "visual-aim", version: "1.0.0", requires: ["match-api", "entities"],
  capabilities: ["services.consume", "events.on", "components.read", "components.write"],
};

export function setup(ctx) {
  const match = ctx.services.get("match-api"), entities = ctx.services.get("entities");
  const cars = ctx.services.has("vehicles") && ctx.services.get("vehicles");
  const rag = ctx.services.has("ragdoll") && ctx.services.get("ragdoll");
  const views = new Map();
  const handle = match.handleInput.bind(match);
  match.handleInput = (id, input = {}, now) => {
    const look = input?.visualLook;
    if (look === null) views.delete(id);
    if (Number.isFinite(look?.pitch) && Number.isFinite(look.delta) && Number.isSafeInteger(look.seq)) {
      const player = entities.get(id);
      const pos = ctx.components.get(id,"Transform");
      if (pos && player?.alive && !player.bot && player.kind === "human") {
        const pitch = Math.max(-1.32, Math.min(1.15, look.pitch));
        const locked = rag && rag.isActive(id) || cars && (cars.isDriving(id) || cars.isPassenger?.(id));
        if (!locked && look.delta && views.get(id)?.seq !== look.seq) {
          const yaw = pos.angle + Math.max(-Math.PI, Math.min(Math.PI, look.delta));
          pos.angle = Math.atan2(Math.sin(yaw), Math.cos(yaw));
        }
        views.set(id, {pitch, seq: look.seq, locked});
      }
    }
    return handle(id, input, now);
  };
  const snapshot = match.snapshotFor.bind(match);
  match.snapshotFor = (id, now) => {
    const state = snapshot(id, now);
    return views.has(id) ? {...state, lookAck: views.get(id).seq} : state;
  };
  ctx.events.on("weapon:aim", aim => {
    const view = views.get(aim.entityId);
    if (!view || view.locked) return;
    const yaw = ctx.components.get(aim.entityId, "Transform").angle;
    const h = Math.cos(view.pitch);
    aim.direction = {x:Math.sin(yaw)*h, y:Math.sin(view.pitch), z:-Math.cos(yaw)*h};
    aim.targetId = null;
  }, { priority: 100 });
  for (const name of ["entity:died", "entity:removed", "entity:respawned"]) {
    ctx.events.on(name, ({entityId}) => views.delete(entityId));
  }
}
