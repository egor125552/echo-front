export const manifest = {
  id: "health",
  version: "1.2.0",
  requires: ["entities"],
  capabilities: [
    "services.consume", "services.provide",
    "components.register", "components.read", "components.write",
    "events.on", "events.emit",
  ],
};

export async function setup(ctx) {
  const entities = ctx.services.get("entities");
  ctx.components.register("Health");

  ctx.events.on("entity:spawned", ({ entityId, spec }) => {
    if (spec.health === false) return;
    const maximum = Number(spec.health) || 100;
    ctx.components.add(entityId, "Health", { current: maximum, maximum });
  });

  ctx.events.on("entity:removed", ({ entityId }) => {
    ctx.components.remove(entityId, "Health");
  });

  ctx.services.provide("health", {
    applyDamage(targetId, amount, source = {}) {
      const health = ctx.components.get(targetId, "Health");
      const target = entities.get(targetId);
      if (!health || !target?.alive || amount <= 0) return { applied: 0, killed: false };
      // Physics contacts and parachute impacts can bypass combat entirely.
      if (source.weaponId !== "zone" && source.weaponId !== "bleed-out" && ctx.services.has("combat")) {
        const combat = ctx.services.get("combat");
        if (combat.friendly(source.attackerId, targetId)) return {applied:0, killed:false, friendProtected:true};
        if (combat.shielded(targetId, source.now)) return {applied:0, killed:false, spawnProtected:true};
      }
      const before = health.current;
      health.current = Math.max(0, health.current - amount);
      const applied = before - health.current;
      const now = Number(source.now) || Date.now();
      if (applied > 0) {
        ctx.events.emit("health:damaged", {
          entityId: targetId,
          amount: applied,
          requested: amount,
          attackerId: source.attackerId ?? null,
          weaponId: source.weaponId ?? null,
          now,
        });
      }
      const depleted = { entityId: targetId, source, now, downed: false };
      if (health.current <= 0) ctx.events.emit("health:depleted", depleted);
      ctx.events.emit("health:changed", { entityId: targetId, health: health.current, maximum: health.maximum });
      if (health.current <= 0) {
        entities.setAlive(targetId, false);
        ctx.events.emit("entity:died", {
          entityId: targetId,
          killerId: source.attackerId ?? null,
          weaponId: source.weaponId ?? null,
          now,
        });
        return { applied, killed: true };
      }
      return { applied, killed: false, ...(depleted.downed ? { downed: true } : {}) };
    },
    heal(entityId, amount) {
      const health = ctx.components.get(entityId, "Health");
      const target = entities.get(entityId);
      if (!health || !target?.alive || amount <= 0 || health.current >= health.maximum) return 0;
      const before = health.current;
      health.current = Math.min(health.maximum, health.current + amount);
      const restored = health.current - before;
      if (restored > 0) {
        ctx.events.emit("health:changed", {
          entityId,
          health: health.current,
          maximum: health.maximum,
          restored,
        });
      }
      return restored;
    },
    reset(entityId) {
      const health = ctx.components.get(entityId, "Health");
      if (!health) return;
      health.current = health.maximum;
      ctx.events.emit("health:changed", { entityId, health: health.current, maximum: health.maximum });
    },
  });
}
