import { TURBO_HEALTH_TARGET, TURBO_PURCHASE_LIMIT } from "../battle-royale-injury/stimulants.js";
import { isPluginFeatureEnabled } from "../../config/plugin-flags.js";

export const BUYBACK_COST = 1500;
export const FAST_STIM_COST = 900;
export const TURBO_STIM_COST = 1800;
export const ARMOR_PLATES_COST = 600;
export const MARKSMAN_COST = 700;
export const SNIPER_COST = 1100;
export const JUGGERNAUT_DROP_COST = 2200;
export const MINES_COST = 450;
export const MINI_NUKE_COST = 2500;
export const ELECTRO_DROP_COST = 3000;
export const CANNON_COST = 1800;
export const KILL_CASH_REWARD = 300;
export const AIRDROP_CASH_REWARD = 1800;
export const JUGGERNAUT_CASH_REWARD = 2500;
export const BOUNTY_CASH_REWARD = 1000;
export const SHOP_INTERACTION_RANGE = 4.2;
export const SHOP_PROMPT_COOLDOWN_MS = 8_500;
export const REDEPLOY_ALTITUDE = 240;

export const SHOP_STATIONS = Object.freeze([
  { id: "shop-center", name: "Центральный магазин", x: 0, y: 0, z: -26 },
  { id: "shop-warehouse", name: "Магазин у склада", x: 82, y: 0, z: 0 },
  { id: "shop-two-storey", name: "Магазин у двухэтажного дома", x: 118, y: 0, z: 120 },
  { id: "shop-loot-house", name: "Магазин у дома с припасами", x: -158, y: 0, z: 95 },
  { id: "shop-forest-hut", name: "Магазин у домика лесника", x: -96, y: 0, z: -75 },
  { id: "shop-residence", name: "Магазин у Резиденции", x: 115, y: 0, z: -164 },
]);

export const manifest = {
  id: "battle-royale-shop",
  version: "1.1.0",
  requires: [
    "entities",
    "teams",
    "health",
    "weapons",
    "movement",
    "map-test-arena",
    "battle-royale",
    "battle-royale-parachute",
    "battle-royale-injury",
    "battle-royale-injury-integration",
    "battle-royale-navigation",
    "match-api",
  ],
  optional: [
    "armor",
    "battle-royale-vehicle-fleet",
    "battle-royale-bot-parachute",
    "battle-royale-tutorial",
    "battle-royale-crate-generator",
  ],
  capabilities: ["services.consume", "services.provide", "components.read", "events.on", "events.emit"],
};

function finite(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function stableHash(value) {
  let hash = 2166136261;
  for (const ch of String(value ?? "")) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function distance2(a, b) {
  return Math.hypot(finite(a?.x) - finite(b?.x), finite(a?.z) - finite(b?.z));
}

function distance3(a, b) {
  return Math.hypot(
    finite(a?.x) - finite(b?.x),
    finite(a?.y) - finite(b?.y),
    finite(a?.z) - finite(b?.z),
  );
}

export function crateCashAmount(crateId) {
  const hash = stableHash(crateId || "crate");
  return 800 + (hash % 5) * 100;
}

export async function setup(ctx) {
  const entities = ctx.services.get("entities");
  const teams = ctx.services.get("teams");
  const health = ctx.services.get("health");
  const weapons = ctx.services.get("weapons");
  const movement = ctx.services.get("movement");
  const map = ctx.services.get("map");
  const battleRoyale = ctx.services.get("battle-royale");
  const parachute = ctx.services.get("parachute");
  const injury = ctx.services.get("injury");
  const stimulants = ctx.services.get("stimulants");
  const navigation = ctx.services.get("navigation");
  const matchApi = ctx.services.get("match-api");
  const armor = ctx.services.has("armor") ? ctx.services.get("armor") : null;
  const vehicles = ctx.services.has("vehicles") ? ctx.services.get("vehicles") : null;
  const botParachutes = ctx.services.has("bot-parachutes") ? ctx.services.get("bot-parachutes") : null;
  const tutorial = ctx.services.has("battle-royale-tutorial") ? ctx.services.get("battle-royale-tutorial") : null;
  const getCrateGenerator = () => (ctx.services.has("crate-generator") ? ctx.services.get("crate-generator") : null);
  const getSpecialOps = () => (ctx.services.has("special-ops") ? ctx.services.get("special-ops") : null);

  const offers = new Map();
  function registerOffer({ id, name, cost, grant, label, hint }) {
    if (!id || offers.has(id) || !Number.isSafeInteger(cost) || cost <= 0 || typeof grant !== "function") {
      throw new Error("Invalid shop offer " + id);
    }
    offers.set(id, { id, name, cost, grant, label, hint });
  }

  const balances = new Map();
  const proximityPrompts = new Map();
  const activeBounties = new Map();

  const balanceOf = (entityId) => Math.max(0, Math.floor(balances.get(entityId) ?? 0));

  function nearestEnemyTargetFor(playerId) {
    const selfTransform = ctx.components.get(playerId, "Transform");
    if (!selfTransform) return null;
    const ownTeam = Number(teams.teamOf(playerId)) || 0;
    let best = null;
    let bestDist = Infinity;
    for (const candidate of entities.all()) {
      if (!candidate?.alive || candidate.id === playerId) continue;
      const candidateTeam = Number(teams.teamOf(candidate.id)) || 0;
      if (ownTeam > 0 && candidateTeam === ownTeam) continue;
      const ct = ctx.components.get(candidate.id, "Transform");
      if (!ct) continue;
      const dist = distance3(selfTransform, ct);
      if (dist < bestDist) {
        best = candidate;
        bestDist = dist;
      }
    }
    return best;
  }

  function resolveBountyTarget(playerId) {
    const entry = activeBounties.get(playerId);
    if (!entry) return null;
    const target = entities.get(entry.targetId);
    if (!target?.alive) {
      activeBounties.delete(playerId);
      return null;
    }
    return target;
  }

  function grantCash(entityId, amount, reason = "loot", extra = {}) {
    const entity = entities.get(entityId);
    const delta = Math.max(0, Math.floor(Number(amount) || 0));
    if (!entity || delta <= 0) return 0;
    const next = balanceOf(entityId) + delta;
    balances.set(entityId, next);
    ctx.events.emit("shop:cash-gained", {
      entityId,
      amount: delta,
      balance: next,
      reason,
      ...extra,
    });
    return delta;
  }

  function spendCash(entityId, amount) {
    const cost = Math.max(0, Math.floor(Number(amount) || 0));
    const current = balanceOf(entityId);
    if (cost <= 0 || current < cost) return false;
    balances.set(entityId, current - cost);
    return true;
  }

  function activeShopStations() {
    if (isPluginFeatureEnabled("electroResidence")) return SHOP_STATIONS;
    return SHOP_STATIONS.filter((shop) => shop.id !== "shop-residence");
  }

  function shopsList() {
    return activeShopStations().map((shop) => ({ ...shop }));
  }

  function nearestShop(position, maxDistance = Infinity) {
    if (!position) return null;
    let best = null;
    let bestDist = Infinity;
    for (const shop of activeShopStations()) {
      const dist = distance3(position, shop);
      if (dist <= maxDistance && dist < bestDist) {
        best = shop;
        bestDist = dist;
      }
    }
    return best ? { shop: best, distance: bestDist } : null;
  }

  function deadTeammatesFor(entityId) {
    const self = entities.get(entityId);
    if (!self) return [];
    const ownTeam = Number(teams.teamOf(entityId)) || 0;
    const ownSquad = self.squadId ?? null;
    if (ownTeam <= 0 && !ownSquad) return [];
    const dead = [];
    for (const candidate of entities.all()) {
      if (!candidate || candidate.id === entityId || candidate.alive) continue;
      const sameTeam = ownTeam > 0 && (Number(teams.teamOf(candidate.id)) || 0) === ownTeam;
      const sameSquad = Boolean(ownSquad && candidate.squadId === ownSquad);
      if (!sameTeam && !sameSquad) continue;
      dead.push(candidate);
    }
    dead.sort((a, b) => Number(Boolean(a.bot)) - Number(Boolean(b.bot)));
    return dead;
  }

  function deadPlayersFor(entityId) {
    return entities.all()
      .filter((candidate) => (
        candidate
        && candidate.id !== entityId
        && !candidate.alive
        && !candidate.bot
        && candidate.kind === "human"
      ))
      .sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? ""), "ru"));
  }

  function safeDropCoordinates(shop) {
    const zoneRadius = Math.max(18, Number(battleRoyale.zoneRadiusAt?.()) || 400);
    const safeLimit = Math.max(10, zoneRadius * 0.72);
    let x = finite(shop?.x);
    let z = finite(shop?.z);
    const dist = Math.hypot(x, z);
    if (dist > safeLimit && dist > 0.01) {
      const scale = safeLimit / dist;
      x *= scale;
      z *= scale;
    }
    return { x, z };
  }

  function redeployPlayer(targetId, shop, now = Date.now(), options = {}) {
    const target = entities.get(targetId);
    if (!target || target.alive) return false;
    const reason = options.reason ?? "buyback";
    const buyerId = options.buyerId ?? null;
    const buyer = buyerId ? entities.get(buyerId) : null;
    const cost = Number.isFinite(Number(options.cost)) ? Math.max(0, Number(options.cost)) : BUYBACK_COST;
    const emitEvent = options.emitEvent !== false;
    const anchor = shop ?? { id: reason, name: reason === "auto-respawn" ? "Автовозрождение" : "Магазин", x: 0, z: 0 };
    const drop = safeDropCoordinates(anchor);

    const respawn = { entityId: target.id, now, reason };
    ctx.events.emit("respawn:before", respawn);

    const hp = ctx.components.get(target.id, "Health");
    if (hp) {
      hp.maximum = respawn.keepEquipment ? Math.max(200, respawn.normalHealth ?? 200) : 200;
      hp.current = hp.maximum;
    }
    const armorComp = ctx.components.get(target.id, "Armor");
    if (armorComp && !respawn.keepEquipment) {
      armorComp.current = Math.min(armorComp.maximum, 100);
      armorComp.reserve = Math.max(armorComp.reserve, 2);
    }
    if (!respawn.keepEquipment) {
      weapons.grant(target.id, "pistol");
      weapons.restock?.(target.id, "pistol", 45);
    }
    if (target.bot) {
      const inv = ctx.components.get(target.id, "Weapons");
      const slot = inv?.items?.findIndex((item) => item.id === "rifle") ?? -1;
      if (slot >= 0) weapons.select(target.id, slot);
    }

    entities.setAlive(target.id, true);
    battleRoyale.redeploy?.(target.id, now);
    movement.setInput(target.id, {});
    ctx.events.emit("entity:respawned", respawn);

    let launched = false;
    if (target.bot && !botParachutes?.redeploy) {
      movement.teleport(target.id, { x: drop.x, y: 0, z: drop.z, angle: 0 });
    } else if (target.bot && botParachutes?.redeploy) {
      const assignment = botParachutes.redeploy(
        target.id,
        { x: anchor.x, z: anchor.z, kind: "redeploy" },
        { x: drop.x, y: REDEPLOY_ALTITUDE, z: drop.z },
        now,
      );
      launched = Boolean(assignment && assignment.status !== "launch-failed");
    } else {
      const launchedState = parachute.launch(
        target.id,
        { x: drop.x, z: drop.z, altitude: REDEPLOY_ALTITUDE },
        now,
      );
      launched = Boolean(launchedState);
    }

    if (launched) {
      ctx.events.emit("health:changed", {
        entityId: target.id,
        health: hp?.current ?? 200,
        maximum: hp?.maximum ?? 200,
      });
    }

    if (emitEvent && reason === "buyback" && buyer) {
      ctx.events.emit("shop:teammate-bought-back", {
        buyerId: buyer.id,
        buyerName: buyer.name ?? "Напарник",
        targetId: target.id,
        targetName: target.name ?? "Напарник",
        teamId: Number(teams.teamOf(buyer.id)) || 0,
        shopId: anchor.id,
        shopName: anchor.name,
        cost,
        balance: balanceOf(buyer.id),
        x: drop.x,
        y: REDEPLOY_ALTITUDE,
        z: drop.z,
        now,
      });
    }
    return true;
  }

  function redeployTeammate(buyerId, targetId, shop, now = Date.now()) {
    const buyer = entities.get(buyerId);
    if (!buyer?.alive) return false;
    return redeployPlayer(targetId, shop, now, { buyerId, reason: "buyback", cost: BUYBACK_COST, emitEvent: true });
  }

  function catalog(playerId) {
    const prices = describeFor(playerId).prices;
    const names = { buyback:"Вернуть напарника", fastStimulant:"Усиленный стимулятор",
      turboStimulant:"Турбостимулятор", armorPlates:"Бронепластины", marksman:"Винтовка",
      sniper:"Снайперская винтовка", cannon:"Пушка Смертонос", juggernautDrop:"Джаггернаут",
      mines:"Мины", miniNuke:"Мини-ядерка", electroDrop:"Электрический Лукашенко",
      bountyContract:"Контракт на охоту" };
    return [
      ...Array.from(offers.values(), ({id,name}) => ({id,name})),
      ...Object.keys(prices).map(key => ({
        id:key.replace(/[A-Z]/g, c => "-" + c.toLowerCase()), name:names[key] ?? key,
      })),
    ];
  }

  // This parameter is supplied only by the optional server plugin. Never
  // accept a delivery point, a price or a waiver from a purchase message.
  function buy(buyerId, request = {}, now = Date.now(), delivery = null) {
    const buyer = entities.get(buyerId);
    const transform = ctx.components.get(buyerId, "Transform");
    if (!buyer?.alive || !transform || injury.isDowned(buyerId)) {
      return { ok: false, reason: "unavailable" };
    }
    if (
      vehicles?.isDriving?.(buyerId)
      || vehicles?.isPassenger?.(buyerId)
      || parachute.stateFor(buyerId)?.airborne
    ) {
      return { ok: false, reason: "busy" };
    }

    let shop = request.shopId
      ? SHOP_STATIONS.find((entry) => entry.id === request.shopId) ?? null
      : null;
    if (shop) {
      if (distance3(transform, shop) > SHOP_INTERACTION_RANGE + 1.4) {
        shop = null;
      }
    } else {
      shop = nearestShop(transform, SHOP_INTERACTION_RANGE + 1.4)?.shop ?? null;
    }
    if (delivery) shop = { ...delivery, id:"mods", name:"Меню модов" };
    if (!shop) {
      ctx.events.emit("shop:purchase-failed", {
        entityId: buyerId,
        itemId: request.itemId ?? null,
        reason: "too-far",
        now,
      });
      return { ok: false, reason: "too-far" };
    }

    const itemId = String(request.itemId ?? "").trim();
    const cash = delivery ? Infinity : balanceOf(buyerId);
    const pay = cost => Boolean(delivery) || spendCash(buyerId, cost);
    const reportPurchase = payload => ctx.events.emit("shop:purchased", delivery
      ? {...payload, cost:0, free:true} : payload);

    const offer = offers.get(itemId);
    if (offer) {
      const { name, cost, grant } = offer;
      const failure = cash < cost ? "insufficient-funds" : grant(buyerId, now);
      if (failure) {
        ctx.events.emit("shop:purchase-failed", {
          entityId: buyerId, itemId, reason: failure, required: cost, balance: cash, now,
        });
        return { ok: false, reason: failure, required: cost, balance: cash };
      }
      pay(cost);
      reportPurchase({
        entityId: buyerId, itemId, itemName: name, hint: offer.hint, cost, balance: balanceOf(buyerId),
        shopId: shop.id, shopName: shop.name, now,
      });
      return { ok: true, itemId, balance: balanceOf(buyerId) };
    }

    if (itemId === "buyback") {
      const deadMates = deadTeammatesFor(buyerId);
      const target = request.targetId
        ? deadMates.find((m) => m.id === request.targetId) ?? null
        : deadMates[0] ?? null;
      if (!target) {
        ctx.events.emit("shop:purchase-failed", { entityId: buyerId, itemId, reason: "no-dead-teammate", now });
        return { ok: false, reason: "no-dead-teammate" };
      }
      if (cash < BUYBACK_COST) {
        ctx.events.emit("shop:purchase-failed", {
          entityId: buyerId,
          itemId,
          reason: "insufficient-funds",
          required: BUYBACK_COST,
          balance: cash,
          now,
        });
        return { ok: false, reason: "insufficient-funds", required: BUYBACK_COST, balance: cash };
      }
      if (!pay(BUYBACK_COST)) return { ok: false, reason: "insufficient-funds" };
      redeployTeammate(buyerId, target.id, shop, now);
      reportPurchase({
        entityId: buyerId,
        itemId,
        itemName: `Выкуп напарника (${target.name ?? target.id})`,
        targetId: target.id,
        targetName: target.name ?? null,
        cost: BUYBACK_COST,
        balance: balanceOf(buyerId),
        shopId: shop.id,
        shopName: shop.name,
        now,
      });
      return { ok: true, itemId, targetId: target.id, balance: balanceOf(buyerId) };
    }

    if (itemId === "revive-players") {
      const deadPlayers = deadPlayersFor(buyerId);
      const deadMates = deadTeammatesFor(buyerId);
      let targets = [];
      if (request.targetId) {
        const chosen = deadPlayers.find((p) => p.id === request.targetId)
          ?? deadMates.find((p) => p.id === request.targetId)
          ?? null;
        if (chosen) targets = [chosen];
      } else {
        targets = deadPlayers;
      }
      if (!targets.length) {
        ctx.events.emit("shop:purchase-failed", { entityId: buyerId, itemId, reason: "no-dead-players", now });
        return { ok: false, reason: "no-dead-players" };
      }
      const totalCost = delivery ? 0 : BUYBACK_COST * targets.length;
      if (!delivery && cash < totalCost) {
        ctx.events.emit("shop:purchase-failed", {
          entityId: buyerId,
          itemId,
          reason: "insufficient-funds",
          required: totalCost,
          balance: cash,
          now,
        });
        return { ok: false, reason: "insufficient-funds", required: totalCost, balance: cash };
      }
      if (!delivery && !pay(totalCost)) {
        return { ok: false, reason: "insufficient-funds", required: totalCost, balance: cash };
      }
      const revived = [];
      for (const target of targets) {
        if (redeployPlayer(target.id, shop, now, {
          buyerId,
          reason: "revive-players",
          cost: delivery ? 0 : BUYBACK_COST,
          emitEvent: false,
        })) {
          revived.push({ id: target.id, name: target.name ?? "Игрок" });
        }
      }
      if (!revived.length) {
        ctx.events.emit("shop:purchase-failed", { entityId: buyerId, itemId, reason: "no-dead-players", now });
        return { ok: false, reason: "no-dead-players" };
      }
      const targetIds = revived.map((r) => r.id);
      ctx.events.emit("shop:players-revived", {
        buyerId,
        buyerName: buyer.name ?? "Игрок",
        teamId: Number(teams.teamOf(buyerId)) || 0,
        targetIds,
        targets: revived,
        count: revived.length,
        shopId: shop.id,
        shopName: shop.name,
        cost: totalCost,
        free: Boolean(delivery),
        balance: balanceOf(buyerId),
        now,
      });
      reportPurchase({
        entityId: buyerId,
        itemId,
        itemName: revived.length === 1
          ? `Возвращение игрока (${revived[0].name})`
          : `Возвращение игроков (${revived.length})`,
        targetIds,
        count: revived.length,
        cost: totalCost,
        balance: balanceOf(buyerId),
        shopId: shop.id,
        shopName: shop.name,
        now,
      });
      return { ok: true, itemId, targetIds, count: revived.length, balance: balanceOf(buyerId) };
    }

    if (itemId === "fast-stimulant") {
      if (cash < FAST_STIM_COST) {
        ctx.events.emit("shop:purchase-failed", {
          entityId: buyerId,
          itemId,
          reason: "insufficient-funds",
          required: FAST_STIM_COST,
          balance: cash,
          now,
        });
        return { ok: false, reason: "insufficient-funds" };
      }
      const added = stimulants.grantFast?.(buyerId, 1) ?? 0;
      if (!added) {
        ctx.events.emit("shop:purchase-failed", { entityId: buyerId, itemId, reason: "capacity-full", now });
        return { ok: false, reason: "capacity-full" };
      }
      pay(FAST_STIM_COST);
      reportPurchase({
        entityId: buyerId,
        itemId,
        itemName: "Усиленный стимулятор (1 сек)",
        cost: FAST_STIM_COST,
        balance: balanceOf(buyerId),
        fastStimulants: stimulants.fastCount?.(buyerId) ?? 0,
        shopId: shop.id,
        shopName: shop.name,
        now,
      });
      return { ok: true, itemId, balance: balanceOf(buyerId) };
    }

    if (itemId === "turbo-stimulant") {
      const purchased = stimulants.turboPurchasedCount?.(buyerId) ?? 0;
      if (purchased >= TURBO_PURCHASE_LIMIT) {
        ctx.events.emit("shop:purchase-failed", {
          entityId: buyerId,
          itemId,
          reason: "limit-reached",
          limit: TURBO_PURCHASE_LIMIT,
          now,
        });
        return { ok: false, reason: "limit-reached" };
      }
      if (cash < TURBO_STIM_COST) {
        ctx.events.emit("shop:purchase-failed", {
          entityId: buyerId,
          itemId,
          reason: "insufficient-funds",
          required: TURBO_STIM_COST,
          balance: cash,
          now,
        });
        return { ok: false, reason: "insufficient-funds" };
      }
      const added = stimulants.grantTurbo?.(buyerId, 1) ?? 0;
      if (!added) {
        ctx.events.emit("shop:purchase-failed", { entityId: buyerId, itemId, reason: "capacity-full", now });
        return { ok: false, reason: "capacity-full" };
      }
      pay(TURBO_STIM_COST);
      reportPurchase({
        entityId: buyerId,
        itemId,
        itemName: `Усиленный стимулятор турбо (${TURBO_HEALTH_TARGET} HP)`,
        cost: TURBO_STIM_COST,
        balance: balanceOf(buyerId),
        turboStimulants: stimulants.turboCount?.(buyerId) ?? 0,
        turboPurchasedCount: stimulants.turboPurchasedCount?.(buyerId) ?? purchased + 1,
        turboPurchaseLimit: TURBO_PURCHASE_LIMIT,
        shopId: shop.id,
        shopName: shop.name,
        now,
      });
      return { ok: true, itemId, balance: balanceOf(buyerId) };
    }

    if (itemId === "armor-plates") {
      if (cash < ARMOR_PLATES_COST) {
        ctx.events.emit("shop:purchase-failed", {
          entityId: buyerId,
          itemId,
          reason: "insufficient-funds",
          required: ARMOR_PLATES_COST,
          balance: cash,
          now,
        });
        return { ok: false, reason: "insufficient-funds" };
      }
      const added = armor?.grantPlates?.(buyerId, 3) ?? 0;
      if (!added) {
        ctx.events.emit("shop:purchase-failed", { entityId: buyerId, itemId, reason: "capacity-full", now });
        return { ok: false, reason: "capacity-full" };
      }
      pay(ARMOR_PLATES_COST);
      reportPurchase({
        entityId: buyerId,
        itemId,
        itemName: "Комплект бронепластин",
        cost: ARMOR_PLATES_COST,
        balance: balanceOf(buyerId),
        shopId: shop.id,
        shopName: shop.name,
        now,
      });
      return { ok: true, itemId, balance: balanceOf(buyerId) };
    }

    if (itemId === "marksman" || itemId === "sniper") {
      const cost = itemId === "sniper" ? SNIPER_COST : MARKSMAN_COST;
      const baseTitle = itemId === "sniper" ? "Снайперка" : "Винтовка";
      const ammoTitle = itemId === "sniper" ? "Патроны для снайперки (+10)" : "Патроны для винтовки (+24)";
      const restockAmount = itemId === "sniper" ? 10 : 24;
      if (cash < cost) {
        ctx.events.emit("shop:purchase-failed", {
          entityId: buyerId,
          itemId,
          reason: "insufficient-funds",
          required: cost,
          balance: cash,
          now,
        });
        return { ok: false, reason: "insufficient-funds", required: cost, balance: cash };
      }
      const alreadyOwned = weapons.has?.(buyerId, itemId);
      let grantedOrRestocked = false;
      if (!alreadyOwned) {
        grantedOrRestocked = Boolean(weapons.grant?.(buyerId, itemId));
      } else {
        grantedOrRestocked = (weapons.restock?.(buyerId, itemId, restockAmount) ?? 0) > 0;
      }
      if (!grantedOrRestocked) {
        ctx.events.emit("shop:purchase-failed", { entityId: buyerId, itemId, reason: "capacity-full", now });
        return { ok: false, reason: "capacity-full" };
      }
      pay(cost);
      reportPurchase({
        entityId: buyerId,
        itemId,
        itemName: alreadyOwned ? ammoTitle : baseTitle,
        cost,
        balance: balanceOf(buyerId),
        shopId: shop.id,
        shopName: shop.name,
        now,
      });
      return { ok: true, itemId, balance: balanceOf(buyerId) };
    }

    if (itemId === "cannon") {
      if (cash < CANNON_COST) {
        ctx.events.emit("shop:purchase-failed", {
          entityId: buyerId,
          itemId,
          reason: "insufficient-funds",
          required: CANNON_COST,
          balance: cash,
          now,
        });
        return { ok: false, reason: "insufficient-funds", required: CANNON_COST, balance: cash };
      }
      pay(CANNON_COST);
      const alreadyOwned = Boolean(weapons.has?.(buyerId, "cannon"));
      let itemName = "Эксклюзивная пушка «Смертонос» (700 м, 5 режимов)";
      if (alreadyOwned) {
        weapons.restock?.(buyerId, "cannon", 20);
        itemName = "Ядра для пушки «Смертонос» (+20)";
      } else {
        weapons.grant(buyerId, "cannon");
        weapons.selectById?.(buyerId, "cannon");
      }
      reportPurchase({
        entityId: buyerId,
        itemId,
        itemName,
        cost: CANNON_COST,
        balance: balanceOf(buyerId),
        shopId: shop.id,
        shopName: shop.name,
        now,
      });
      return { ok: true, itemId, balance: balanceOf(buyerId) };
    }

    if (itemId === "bounty-contract") {
      const target = nearestEnemyTargetFor(buyerId);
      if (!target) {
        ctx.events.emit("shop:purchase-failed", { entityId: buyerId, itemId, reason: "no-bounty-target", now });
        return { ok: false, reason: "no-bounty-target" };
      }
      const targetName = target.name ?? "Вражеский боец";
      activeBounties.set(buyerId, {
        targetId: target.id,
        targetName,
        startedAt: now,
      });
      reportPurchase({
        entityId: buyerId,
        itemId,
        itemName: `Контракт «Охота за головами» (${targetName})`,
        targetId: target.id,
        targetName,
        cost: 0,
        balance: balanceOf(buyerId),
        shopId: shop.id,
        shopName: shop.name,
        now,
      });
      return { ok: true, itemId, targetId: target.id, balance: balanceOf(buyerId) };
    }

    if (itemId === "juggernaut-drop") {
      if (cash < JUGGERNAUT_DROP_COST) {
        ctx.events.emit("shop:purchase-failed", {
          entityId: buyerId,
          itemId,
          reason: "insufficient-funds",
          required: JUGGERNAUT_DROP_COST,
          balance: cash,
          now,
        });
        return { ok: false, reason: "insufficient-funds", required: JUGGERNAUT_DROP_COST, balance: cash };
      }
      const crateGenerator = getCrateGenerator();
      if (!crateGenerator?.spawnJuggernautDrop) {
        ctx.events.emit("shop:purchase-failed", { entityId: buyerId, itemId, reason: "unavailable", now });
        return { ok: false, reason: "unavailable" };
      }
      pay(JUGGERNAUT_DROP_COST);
      const dropX = delivery?.x ?? finite(shop.x) + (finite(transform.x) >= finite(shop.x) ? 14 : -14);
      const dropZ = delivery?.z ?? finite(shop.z) + (finite(transform.z) >= finite(shop.z) ? 14 : -14);
      const crate = crateGenerator.spawnJuggernautDrop({
        x: dropX,
        z: dropZ,
        ...(delivery ? {altitude:0, floor:delivery.y} : {}),
        nearEntityId: buyerId,
        now,
        reason: "shop-purchase",
      });
      reportPurchase({
        entityId: buyerId,
        itemId,
        itemName: "Сброс груза «Джаггернаут»",
        crateId: crate?.id ?? null,
        cost: JUGGERNAUT_DROP_COST,
        balance: balanceOf(buyerId),
        shopId: shop.id,
        shopName: shop.name,
        x: crate?.x ?? dropX,
        z: crate?.z ?? dropZ,
        now,
      });
      return { ok: true, itemId, crateId: crate?.id ?? null, balance: balanceOf(buyerId) };
    }

    if (itemId === "mines") {
      if (cash < MINES_COST) {
        ctx.events.emit("shop:purchase-failed", {
          entityId: buyerId,
          itemId,
          reason: "insufficient-funds",
          required: MINES_COST,
          balance: cash,
          now,
        });
        return { ok: false, reason: "insufficient-funds", required: MINES_COST, balance: cash };
      }
      const specialOps = getSpecialOps();
      const added = specialOps?.grantMines?.(buyerId, 2) ?? 0;
      if (!added) {
        ctx.events.emit("shop:purchase-failed", { entityId: buyerId, itemId, reason: "capacity-full", now });
        return { ok: false, reason: "capacity-full" };
      }
      pay(MINES_COST);
      reportPurchase({
        entityId: buyerId,
        itemId,
        itemName: `Мины (+${added} шт.)`,
        cost: MINES_COST,
        balance: balanceOf(buyerId),
        mines: specialOps?.mineCountOf?.(buyerId) ?? 0,
        shopId: shop.id,
        shopName: shop.name,
        now,
      });
      return { ok: true, itemId, added, balance: balanceOf(buyerId) };
    }

    if (itemId === "mini-nuke") {
      if (cash < MINI_NUKE_COST) {
        ctx.events.emit("shop:purchase-failed", {
          entityId: buyerId,
          itemId,
          reason: "insufficient-funds",
          required: MINI_NUKE_COST,
          balance: cash,
          now,
        });
        return { ok: false, reason: "insufficient-funds", required: MINI_NUKE_COST, balance: cash };
      }
      const specialOps = getSpecialOps();
      const added = specialOps?.grantNuke?.(buyerId, 1000) ?? 0;
      if (!added) {
        ctx.events.emit("shop:purchase-failed", { entityId: buyerId, itemId, reason: "capacity-full", now });
        return { ok: false, reason: "capacity-full" };
      }
      pay(MINI_NUKE_COST);
      reportPurchase({
        entityId: buyerId,
        itemId,
        itemName: `Мини-ядерка (+${added} ударов)`,
        cost: MINI_NUKE_COST,
        balance: balanceOf(buyerId),
        miniNukes: specialOps?.nukeCountOf?.(buyerId) ?? 0,
        shopId: shop.id,
        shopName: shop.name,
        now,
      });
      return { ok: true, itemId, added, balance: balanceOf(buyerId) };
    }

    if (itemId === "electro-drop") {
      if (!isPluginFeatureEnabled("electroLukashenko")) {
        ctx.events.emit("shop:purchase-failed", { entityId: buyerId, itemId, reason: "disabled", now });
        return { ok: false, reason: "disabled" };
      }
      if (cash < ELECTRO_DROP_COST) {
        ctx.events.emit("shop:purchase-failed", {
          entityId: buyerId,
          itemId,
          reason: "insufficient-funds",
          required: ELECTRO_DROP_COST,
          balance: cash,
          now,
        });
        return { ok: false, reason: "insufficient-funds", required: ELECTRO_DROP_COST, balance: cash };
      }
      const crateGenerator = getCrateGenerator();
      if (!crateGenerator?.spawnElectroLukashenkoDrop) {
        ctx.events.emit("shop:purchase-failed", { entityId: buyerId, itemId, reason: "unavailable", now });
        return { ok: false, reason: "unavailable" };
      }
      pay(ELECTRO_DROP_COST);
      const dropX = delivery?.x ?? finite(shop.x) + (finite(transform.x) >= finite(shop.x) ? 14 : -14);
      const dropZ = delivery?.z ?? finite(shop.z) + (finite(transform.z) >= finite(shop.z) ? 14 : -14);
      const crate = crateGenerator.spawnElectroLukashenkoDrop({
        x: dropX,
        z: dropZ,
        ...(delivery ? {altitude:0, floor:delivery.y} : {}),
        nearEntityId: buyerId,
        now,
        reason: "shop-purchase",
      });
      reportPurchase({
        entityId: buyerId,
        itemId,
        itemName: "Сброс груза «Электрический Лукашенко»",
        crateId: crate?.id ?? null,
        cost: ELECTRO_DROP_COST,
        balance: balanceOf(buyerId),
        shopId: shop.id,
        shopName: shop.name,
        x: crate?.x ?? dropX,
        z: crate?.z ?? dropZ,
        now,
      });
      return { ok: true, itemId, crateId: crate?.id ?? null, balance: balanceOf(buyerId) };
    }

    return { ok: false, reason: "unknown-item" };
  }

  function describeFor(playerId) {
    const transform = ctx.components.get(playerId, "Transform");
    const near = transform ? nearestShop(transform, SHOP_INTERACTION_RANGE) : null;
    const cash = balanceOf(playerId);
    const deadMates = deadTeammatesFor(playerId).map((m) => ({
      id: m.id,
      name: m.name ?? "Напарник",
      bot: Boolean(m.bot),
    }));
    const deadPlayers = deadPlayersFor(playerId).map((p) => ({
      id: p.id,
      name: p.name ?? "Игрок",
      team: Number(teams.teamOf(p.id)) || 0,
    }));
    const stimInfo = stimulants.describe?.(playerId) ?? {};
    const turboPurchased = Number(stimInfo.turboPurchasedCount) || 0;
    const turboRemaining = Math.max(0, TURBO_PURCHASE_LIMIT - turboPurchased);
    const bountyTarget = resolveBountyTarget(playerId);
    const bountyTransform = bountyTarget ? ctx.components.get(bountyTarget.id, "Transform") : null;
    return {
      cash,
      nearbyShop: near ? {
        id: near.shop.id,
        name: near.shop.name,
        distance: Number(near.distance.toFixed(2)),
      } : null,
      deadTeammates: deadMates,
      deadPlayers,
      revivePlayerCost: BUYBACK_COST,
      ...(near && offers.size ? { offers: [...offers.values()].map(({ id, name, cost, label }) => ({
        id, cost, name: label?.(playerId) ?? name,
      })) } : {}),
      activeBounty: bountyTarget && bountyTransform ? {
        targetId: bountyTarget.id,
        targetName: bountyTarget.name ?? "Вражеский боец",
        distance: transform ? Math.round(distance3(transform, bountyTransform)) : 0,
      } : null,
      marksmanOwned: Boolean(weapons.has?.(playerId, "marksman")),
      sniperOwned: Boolean(weapons.has?.(playerId, "sniper")),
      cannonOwned: Boolean(weapons.has?.(playerId, "cannon")),
      prices: {
        buyback: BUYBACK_COST,
        fastStimulant: FAST_STIM_COST,
        turboStimulant: TURBO_STIM_COST,
        armorPlates: ARMOR_PLATES_COST,
        marksman: MARKSMAN_COST,
        sniper: SNIPER_COST,
        cannon: CANNON_COST,
        juggernautDrop: JUGGERNAUT_DROP_COST,
        mines: MINES_COST,
        miniNuke: MINI_NUKE_COST,
        electroDrop: ELECTRO_DROP_COST,
        bountyContract: 0,
      },
      turboPurchasedCount: turboPurchased,
      turboRemainingPurchases: turboRemaining,
      turboPurchaseLimit: TURBO_PURCHASE_LIMIT,
      turboHealthTarget: TURBO_HEALTH_TARGET,
      features: {
        electroLukashenko: isPluginFeatureEnabled("electroLukashenko"),
        electroResidence: isPluginFeatureEnabled("electroResidence"),
      },
    };
  }

  function closerWorldObjectBlockingShop(playerId, transform, shopDistance) {
    if (!transform) return false;
    const nearDowned = injury.nearestDownedTeammate?.(playerId, 2.5);
    if (nearDowned && nearDowned.distance <= shopDistance) return true;
    for (const door of map.doors ?? []) {
      if (!door) continue;
      if (Math.abs((transform.y ?? 0) - (door.y ?? 0)) <= 2.0 && distance2(transform, door) <= 2.2) {
        return true;
      }
    }
    for (const crate of map.crates ?? []) {
      if (!crate || crate.opened) continue;
      if (Math.abs((transform.y ?? 0) - (crate.y ?? 0)) <= 2.0 && distance2(transform, crate) <= 2.2) {
        return true;
      }
    }
    return false;
  }

  navigation.registerProvider?.("shops", (playerId) => {
    if (tutorial) return [];
    const zoneRadius = Math.max(10, Number(battleRoyale.zoneRadiusAt?.()) || 1450);
    const entries = activeShopStations().map((shop, idx) => ({
      id: `shop:${shop.id}`,
      name: shop.name,
      kind: "shop",
      order: 6 + idx * 0.01,
      arriveDistance: 3.2,
      position: { x: shop.x, y: shop.y, z: shop.z },
      metadata: {
        shopId: shop.id,
        outsideSafeZone: Math.hypot(shop.x, shop.z) > zoneRadius,
      },
    }));
    const bountyTarget = resolveBountyTarget(playerId);
    const bt = bountyTarget ? ctx.components.get(bountyTarget.id, "Transform") : null;
    if (bountyTarget && bt) {
      entries.unshift({
        id: `bounty:${bountyTarget.id}`,
        name: `Цель охоты (${bountyTarget.name ?? "Вражеский боец"})`,
        kind: "bounty",
        order: 3.5,
        arriveDistance: 8,
        position: { x: finite(bt.x), y: finite(bt.y), z: finite(bt.z) },
        metadata: {
          bounty: true,
          targetId: bountyTarget.id,
          outsideSafeZone: Math.hypot(finite(bt.x), finite(bt.z)) > zoneRadius,
          verticalTolerance: 6,
        },
      });
    }
    return entries;
  });

  ctx.events.on("entity:spawned", ({ entityId, spec }) => {
    const entity = entities.get(entityId);
    const kind = String(spec?.kind ?? entity?.kind ?? "");
    if (!entity?.bot && kind !== "human" && kind !== "bot") return;
    balances.set(entityId, Math.max(0, Math.floor(Number(spec?.cash) || 0)));
  });

  ctx.events.on("entity:removed", ({ entityId }) => {
    balances.delete(entityId);
    proximityPrompts.delete(entityId);
    activeBounties.delete(entityId);
  });

  ctx.events.on("loot:opened", (payload = {}) => {
    const entityId = payload.entityId;
    if (!entityId) return;
    if (payload.loot === "juggernaut" || payload.loot === "electro-lukashenko") {
      stimulants.grantJuggernautStims?.(entityId);
      grantCash(entityId, JUGGERNAUT_CASH_REWARD, payload.loot, {
        crateId: payload.crateId ?? null,
        x: payload.x ?? 0,
        y: payload.y ?? 0,
        z: payload.z ?? 0,
      });
      return;
    }
    if (payload.loot === "airdrop") {
      stimulants.grantFast?.(entityId, 1);
      stimulants.grantTurbo?.(entityId, 1);
      grantCash(entityId, AIRDROP_CASH_REWARD, "airdrop", {
        crateId: payload.crateId ?? null,
        x: payload.x ?? 0,
        y: payload.y ?? 0,
        z: payload.z ?? 0,
      });
      return;
    }
    const cashAwarded = crateCashAmount(payload.crateId);
    grantCash(entityId, cashAwarded, "crate", {
      crateId: payload.crateId ?? null,
      x: payload.x ?? 0,
      y: payload.y ?? 0,
      z: payload.z ?? 0,
    });
  });

  function completeBountyForTarget(targetId) {
    if (!targetId) return;
    for (const [holderId, bounty] of [...activeBounties.entries()]) {
      if (bounty.targetId === targetId) {
        activeBounties.delete(holderId);
        grantCash(holderId, BOUNTY_CASH_REWARD, "bounty", {
          victimId: targetId,
          targetName: bounty.targetName,
        });
      }
    }
  }

  ctx.events.on("injury:downed", ({ entityId }) => {
    completeBountyForTarget(entityId);
  });

  ctx.events.on("entity:died", ({ entityId, killerId }) => {
    completeBountyForTarget(entityId);
    if (!killerId || killerId === entityId) return;
    const entityTeam = Number(teams.teamOf(entityId)) || 0;
    const killerTeam = Number(teams.teamOf(killerId)) || 0;
    if (entityTeam > 0 && killerTeam === entityTeam) return;
    grantCash(killerId, KILL_CASH_REWARD, "elimination", { victimId: entityId });
    const killerEntity = entities.get(killerId);
    if (killerEntity?.bot && killerTeam > 0) {
      for (const mate of entities.all()) {
        if (!mate || mate.id === killerId || mate.bot || mate.kind !== "human") continue;
        if ((Number(teams.teamOf(mate.id)) || 0) !== killerTeam) continue;
        grantCash(mate.id, KILL_CASH_REWARD, "squad-elimination", {
          victimId: entityId,
          killerId,
          killerName: killerEntity.name ?? "Напарник",
          teamId: killerTeam,
        });
        const victimEntity = entities.get(entityId);
        ctx.events.emit("feedback:sound", {
          recipientId: mate.id,
          key: "enemy.killed",
          squadKill: true,
          killerId,
          killerName: killerEntity.name ?? "Напарник",
          victimId: entityId,
          targetId: entityId,
          targetName: victimEntity?.name ?? null,
          targetIsHuman: Boolean(victimEntity && !victimEntity.bot && victimEntity.kind === "human"),
          targetElectro: Boolean(victimEntity?.electroLukashenko),
        });
      }
    }
  });

  function checkHumanProximity(now) {
    if (tutorial) return;
    for (const entity of entities.all()) {
      if (!entity?.alive || entity.bot || entity.kind !== "human") continue;
      if (injury.isDowned(entity.id) || vehicles?.isDriving?.(entity.id) || vehicles?.isPassenger?.(entity.id)) continue;
      const transform = ctx.components.get(entity.id, "Transform");
      const near = transform ? nearestShop(transform, SHOP_INTERACTION_RANGE) : null;
      if (!near) {
        const prev = proximityPrompts.get(entity.id);
        if (prev && (!transform || !nearestShop(transform, SHOP_INTERACTION_RANGE + 1.2))) {
          proximityPrompts.delete(entity.id);
        }
        continue;
      }
      const prev = proximityPrompts.get(entity.id);
      if (!prev || prev.shopId !== near.shop.id || now - prev.announcedAt >= SHOP_PROMPT_COOLDOWN_MS) {
        proximityPrompts.set(entity.id, { shopId: near.shop.id, announcedAt: now });
        ctx.events.emit("shop:nearby", {
          entityId: entity.id,
          shopId: near.shop.id,
          shopName: near.shop.name,
          distance: Number(near.distance.toFixed(2)),
          cash: balanceOf(entity.id),
          now,
        });
      }
    }
  }

  const originalHandleInput = matchApi.handleInput.bind(matchApi);
  matchApi.handleInput = (playerId, input = {}, now = Date.now()) => {
    if (input?.shopBuy && battleRoyale.canAct(now)) {
      buy(playerId, input.shopBuy, now);
    }

    if (
      battleRoyale.canAct(now)
      && (input.interactPressed || input.shopOpenPressed)
      && !tutorial
      && !vehicles?.isDriving?.(playerId)
      && !vehicles?.isPassenger?.(playerId)
      && !injury.isDowned(playerId)
    ) {
      const transform = ctx.components.get(playerId, "Transform");
      const near = transform ? nearestShop(transform, SHOP_INTERACTION_RANGE) : null;
      if (near && (input.shopOpenPressed || !closerWorldObjectBlockingShop(playerId, transform, near.distance))) {
        ctx.events.emit("shop:open-requested", {
          entityId: playerId,
          ...describeFor(playerId),
          shopId: near.shop.id,
          shopName: near.shop.name,
          now,
        });
        movement.setInput(playerId, {});
        return;
      }
    }

    return originalHandleInput(playerId, input, now);
  };

  const originalStep = matchApi.step.bind(matchApi);
  matchApi.step = (dt, now = Date.now()) => {
    if (battleRoyale.isActive()) {
      checkHumanProximity(now);
    }
    return originalStep(dt, now);
  };

  const originalSnapshot = matchApi.snapshot.bind(matchApi);
  matchApi.snapshot = (now = Date.now()) => {
    const snap = originalSnapshot(now);
    return {
      ...snap,
      shops: shopsList(),
      entities: (snap.entities ?? []).map((e) => ({
        ...e,
        cash: balanceOf(e.id),
      })),
    };
  };

  const originalSnapshotFor = matchApi.snapshotFor.bind(matchApi);
  matchApi.snapshotFor = (playerId, now = Date.now()) => {
    const snap = originalSnapshotFor(playerId, now);
    return {
      ...snap,
      shops: shopsList(),
      shop: describeFor(playerId),
      entities: (snap.entities ?? []).map((e) => ({
        ...e,
        cash: balanceOf(e.id),
      })),
    };
  };

  const originalEventsForPlayer = matchApi.eventsForPlayer.bind(matchApi);
  matchApi.eventsForPlayer = (playerId, packets = []) => {
    const base = originalEventsForPlayer(playerId, packets);
    const seen = new Set(base);
    const ownTeam = Number(teams.teamOf(playerId)) || 0;
    const extra = packets.filter((packet) => {
      if (seen.has(packet) || !String(packet.event ?? "").startsWith("shop:")) return false;
      const p = packet.payload ?? {};
      if (p.entityId === playerId || p.buyerId === playerId || p.targetId === playerId) return true;
      if (Array.isArray(p.targetIds) && p.targetIds.includes(playerId)) return true;
      if (ownTeam > 0 && Number(p.teamId) === ownTeam) return true;
      return false;
    });
    return [...base, ...extra];
  };

  ctx.services.provide("shop", {
    stations: shopsList,
    registerOffer,
    catalog,
    deliver: (id, itemId, targetId, point, now) => buy(id, {itemId,targetId}, now, point),
    nearestShop,
    balanceOf,
    grantCash,
    spendCash,
    deadTeammatesFor,
    deadPlayersFor,
    redeployPlayer,
    redeployTeammate,
    buy: (id, request, now) => buy(id, request, now),
    describeFor,
    constants: {
      BUYBACK_COST,
      FAST_STIM_COST,
      TURBO_STIM_COST,
      ARMOR_PLATES_COST,
      MARKSMAN_COST,
      SNIPER_COST,
      JUGGERNAUT_DROP_COST,
      MINES_COST,
      MINI_NUKE_COST,
      ELECTRO_DROP_COST,
      KILL_CASH_REWARD,
      AIRDROP_CASH_REWARD,
      JUGGERNAUT_CASH_REWARD,
      BOUNTY_CASH_REWARD,
      SHOP_INTERACTION_RANGE,
      REDEPLOY_ALTITUDE,
      TURBO_PURCHASE_LIMIT,
      TURBO_HEALTH_TARGET,
    },
  });
}
