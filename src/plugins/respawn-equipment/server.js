export const manifest = {
  id: "respawn-equipment", version: "1.0.0", requires: ["entities"],
  capabilities: ["services.consume", "events.on", "components.read"],
};

export function setup(ctx) {
  const entities = ctx.services.get("entities");
  const injury = ctx.services.has("injury") ? ctx.services.get("injury") : null;
  // Armor is consumed before a lethal hit or knock reaches the death listeners.
  // Remember the protection equipped this round, never duplicate spare plates.
  const equipped = new Map();
  ctx.events.on("entity:spawned", ({entityId}) => {
    const armor = ctx.components.get(entityId, "Armor");
    if (armor) equipped.set(entityId, armor.current);
  }, { priority: -100 });
  ctx.events.on("armor:changed", ({entityId, current}) => {
    if (current > (equipped.get(entityId) ?? 0)) equipped.set(entityId, current);
  });
  ctx.events.on("entity:removed", ({entityId}) => equipped.delete(entityId));
  ctx.events.on("respawn:before", event => {
    const id = event.entityId;
    const entity = entities.get(id);
    if (!entity || entity.bot || entity.kind !== "human" || event.reason === "round-start") return;
    event.keepEquipment = true;
    event.equippedArmor = equipped.get(id);
    event.normalHealth = injury?.stateFor(id)?.normalMaximum ?? ctx.components.get(id,"Health")?.maximum;
  }, { priority: 1000 });
}
