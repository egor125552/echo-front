import assert from "node:assert/strict";
import { test } from "node:test";
import { createEchoFrontGame } from "../src/server/game.js";

const P1 = "11111111-2222-4333-8444-555555555501";
const P2 = "11111111-2222-4333-8444-555555555502";
const P3 = "11111111-2222-4333-8444-555555555503";
const ENEMY_BOT = "br-bot-6";

function groundEntity(game, id, position) {
  const parachute = game.host.components.get(id, "Parachute");
  if (parachute) {
    Object.assign(parachute, {
      phase: "landed",
      airborne: false,
      simulatedVerticalVelocity: 0,
      inflation: 0,
      glideSpeed: 0,
      airSpeed: 0,
    });
  }
  game.host.services.get("movement").teleport(id, position);
}

function advanceDeployment(game, nowRef) {
  const br = game.host.services.get("battle-royale");
  while (!br.canAct(nowRef.now)) {
    nowRef.now += 250;
    game.api.step(0.05, nowRef.now);
  }
}

function killCompletely(game, entityId, attackerId, now) {
  const entities = game.host.services.get("entities");
  const health = game.host.services.get("health");
  const injury = game.host.services.get("injury");
  // Ensure clean death even if injury downs the entity first.
  const ent = entities.get(entityId);
  if (!ent?.alive) return;
  health.applyDamage(entityId, 9999, { attackerId, weaponId: "rifle", now });
  if (injury?.isDowned(entityId)) {
    health.applyDamage(entityId, 9999, { attackerId, weaponId: "rifle", now: now + 10 });
  }
  if (entities.get(entityId)?.alive) {
    entities.setAlive(entityId, false);
    game.host.events.emit("entity:died", { entityId, killerId: attackerId, now: now + 20 });
  }
}

test("BR mods: auto-respawn prevents premature match end and respawns the player on a parachute", async () => {
  const game = await createEchoFrontGame({ mode: "battle-royale", mods: true });
  const s = game.host.services;
  const nowRef = { now: Date.now() + 1000 };
  try {
    const joined = game.api.connectHuman(P1, { name: "Егор" });
    advanceDeployment(game, nowRef);

    // Keep only P1 and 1 enemy bot so P1's death would normally END the match immediately.
    const keepIds = new Set([P1, ENEMY_BOT]);
    for (const mateId of joined.squadmates ?? []) {
      s.get("entities").remove(mateId);
    }
    for (const ent of [...s.get("entities").all()]) {
      if (ent.bot && !keepIds.has(ent.id)) s.get("entities").remove(ent.id);
    }
    groundEntity(game, P1, { x: 0, y: 0, z: 0, angle: 0 });
    groundEntity(game, ENEMY_BOT, { x: 200, y: 0, z: 200, angle: 0 });

    // Default is OFF.
    assert.equal(game.api.snapshotFor(P1, nowRef.now).mods.autoRespawn, false);

    // Enable auto-respawn via Mods menu action.
    game.api.handleInput(P1, { modAction: { action: "toggle-auto-respawn" } }, nowRef.now);
    assert.equal(game.api.snapshotFor(P1, nowRef.now).mods.autoRespawn, true);
    let modMessages = game.drainEvents().filter((e) => e.event === "special:mod-message" && e.payload.entityId === P1);
    assert(modMessages.some((e) => /включено/i.test(e.payload.text)));

    // Kill P1 completely. Because auto-respawn is ON, BR must NOT end.
    killCompletely(game, P1, ENEMY_BOT, nowRef.now);
    assert.equal(s.get("entities").get(P1).alive, false);
    assert.equal(s.get("battle-royale").isActive(), true, "Match must stay active while auto-respawn is queued");

    const elimEvents = game.drainEvents().filter((e) => e.event === "battle-royale:eliminated" && e.payload.entityId === P1);
    assert(elimEvents.some((e) => e.payload.autoRespawn === true), "Eliminated event must carry autoRespawn flag");

    // Advance past the 1.8s respawn delay.
    for (let i = 0; i < 12; i += 1) {
      nowRef.now += 250;
      game.api.step(0.05, nowRef.now);
    }

    assert.equal(s.get("entities").get(P1).alive, true, "Player must auto-respawn alive");
    assert.equal(s.get("battle-royale").isActive(), true);
    assert.equal(game.host.components.get(P1, "Parachute")?.airborne, true, "Auto-respawned player must redeploy via parachute");
    assert.equal(game.host.components.get(P1, "Health")?.current, 200);
    assert.equal(game.host.components.get(P1, "Armor")?.current, 100);

    // Turning auto-respawn OFF allows the match to end normally when P1 dies.
    game.api.handleInput(P1, { modAction: { action: "toggle-auto-respawn" } }, nowRef.now);
    assert.equal(game.api.snapshotFor(P1, nowRef.now).mods.autoRespawn, false);
    killCompletely(game, P1, ENEMY_BOT, nowRef.now);
    assert.equal(s.get("battle-royale").isActive(), false, "Match must end normally when auto-respawn is OFF");
  } finally {
    await game.host.stop();
  }
});

test("BR mods: toggle-auto-respawn works even while dead and queues respawn immediately", async () => {
  const game = await createEchoFrontGame({ mode: "battle-royale", mods: true });
  const s = game.host.services;
  const nowRef = { now: Date.now() + 2000 };
  try {
    const j1 = game.api.connectHuman(P1, { name: "Алиса" });
    const j2 = game.api.connectHuman(P2, { name: "Борис" });
    advanceDeployment(game, nowRef);
    groundEntity(game, P1, { x: 0, y: 0, z: 0, angle: 0 });
    groundEntity(game, P2, { x: 40, y: 0, z: 0, angle: 0 });
    for (const m of [...(j1.squadmates ?? []), ...(j2.squadmates ?? [])]) {
      s.get("entities").remove(m);
    }

    // P1 dies while auto-respawn is OFF (match stays alive because P2 is alive).
    killCompletely(game, P1, P2, nowRef.now);
    assert.equal(s.get("entities").get(P1).alive, false);
    assert.equal(s.get("battle-royale").isActive(), true);

    // P1 enables auto-respawn while dead!
    game.api.handleInput(P1, { modAction: { action: "toggle-auto-respawn" } }, nowRef.now);
    assert.equal(game.api.snapshotFor(P1, nowRef.now).mods.autoRespawn, true);

    for (let i = 0; i < 6; i += 1) {
      nowRef.now += 250;
      game.api.step(0.05, nowRef.now);
    }
    assert.equal(s.get("entities").get(P1).alive, true, "Turning auto-respawn ON while dead must bring the player back");
  } finally {
    await game.host.stop();
  }
});

test("BR mods & normal shop: revive-players brings back dead human players (including non-teammates)", async () => {
  const game = await createEchoFrontGame({ mode: "battle-royale", mods: true });
  const s = game.host.services;
  const nowRef = { now: Date.now() + 3000 };
  try {
    game.api.connectHuman(P1, { name: "Егор" });
    game.api.connectHuman(P2, { name: "Иван" });
    game.api.connectHuman(P3, { name: "Макс" });
    advanceDeployment(game, nowRef);

    const shop = s.get("shop");
    const station = shop.stations()[0];
    groundEntity(game, P1, { x: station.x + 1.2, y: station.y, z: station.z, angle: 0 });
    groundEntity(game, P2, { x: 80, y: 0, z: 0, angle: 0 });
    groundEntity(game, P3, { x: -80, y: 0, z: 0, angle: 0 });

    // Initially no dead human players.
    assert.equal(game.api.snapshotFor(P1, nowRef.now).mods.deadPlayers.length, 0);
    assert.equal(game.api.snapshotFor(P1, nowRef.now).shop.deadPlayers.length, 0);
    const emptyShopBuy = shop.buy(P1, { itemId: "revive-players", shopId: station.id }, nowRef.now);
    assert.equal(emptyShopBuy.ok, false);
    assert.equal(emptyShopBuy.reason, "no-dead-players");

    // Kill P2 and P3 via enemy bot so P1 starts at $0 for insufficient-funds check.
    killCompletely(game, P2, ENEMY_BOT, nowRef.now);
    killCompletely(game, P3, ENEMY_BOT, nowRef.now + 100);
    assert.equal(s.get("entities").get(P2).alive, false);
    assert.equal(s.get("entities").get(P3).alive, false);

    const snap = game.api.snapshotFor(P1, nowRef.now + 200);
    assert.equal(snap.mods.deadPlayers.length, 2);
    assert.equal(snap.shop.deadPlayers.length, 2);

    // 1) Normal shop: insufficient funds when trying to revive P2.
    const poorBuy = shop.buy(P1, { itemId: "revive-players", targetId: P2, shopId: station.id }, nowRef.now + 250);
    assert.equal(poorBuy.ok, false);
    assert.equal(poorBuy.reason, "insufficient-funds");

    // 2) Normal shop: grant $1500 and revive P2 specifically.
    shop.grantCash(P1, shop.constants.BUYBACK_COST, "test");
    const balanceBefore = shop.balanceOf(P1);
    game.drainEvents();
    game.api.handleInput(P1, { shopBuy: { itemId: "revive-players", targetId: P2, shopId: station.id } }, nowRef.now + 300);
    assert.equal(s.get("entities").get(P2).alive, true, "Normal shop must revive P2");
    assert.equal(s.get("entities").get(P3).alive, false, "P3 should still be dead");
    assert.equal(shop.balanceOf(P1), balanceBefore - shop.constants.BUYBACK_COST);

    const events = game.drainEvents();
    const revivedPacket = events.find((e) => e.event === "shop:players-revived");
    assert(revivedPacket, "Expected shop:players-revived event");
    const forwardedToP2 = game.api.eventsForPlayer(P2, events);
    assert(forwardedToP2.some((e) => e.event === "shop:players-revived"), "Revived player must receive shop:players-revived");

    // 3) Mods menu: revive remaining dead player(s) for FREE!
    nowRef.now += 500;
    game.api.handleInput(P1, { modAction: { action: "revive-players" } }, nowRef.now);
    assert.equal(s.get("entities").get(P3).alive, true, "Mods menu must revive P3 for free");
    assert.equal(game.api.snapshotFor(P1, nowRef.now).mods.deadPlayers.length, 0);
    assert.equal(game.host.components.get(P3, "Parachute")?.airborne, true);
    const modRevived = game.drainEvents().find((e) => e.event === "shop:players-revived");
    assert(modRevived && modRevived.payload.free === true && modRevived.payload.targetIds.includes(P3));
  } finally {
    await game.host.stop();
  }
});

test("TDM mods: auto-respawn toggle and revive-players work without BR shop", async () => {
  const game = await createEchoFrontGame({ mode: "tdm", mods: true });
  const s = game.host.services;
  const nowRef = { now: Date.now() + 4000 };
  try {
    game.api.connectHuman(P1, { name: "Игрок 1" });
    game.api.connectHuman(P2, { name: "Игрок 2" });
    game.api.step(0.05, nowRef.now);

    game.api.handleInput(P1, { modAction: { action: "toggle-auto-respawn" } }, nowRef.now);
    assert.equal(game.api.snapshotFor(P1, nowRef.now).mods.autoRespawn, true);

    s.get("entities").setAlive(P2, false);
    game.host.events.emit("entity:died", { entityId: P2, killerId: P1, now: nowRef.now });
    assert.equal(game.api.snapshotFor(P1, nowRef.now).mods.deadPlayers.length, 1);

    nowRef.now += 300;
    game.api.handleInput(P1, { modAction: { action: "revive-players", target: P2 } }, nowRef.now);
    assert.equal(s.get("entities").get(P2).alive, true, "TDM mods must revive dead player");
  } finally {
    await game.host.stop();
  }
});
