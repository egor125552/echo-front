import test from "node:test";
import assert from "node:assert/strict";
import { createEchoFrontGame } from "../src/server/game.js";
import { PLUGIN_FLAGS } from "../src/config/plugin-flags.js";
import {
  formatBattleRoyaleWelcomeAnnouncement,
  formatBlockedMovementAnnouncement,
  formatClosedDoorPrompt,
  setup as setupAnnouncer,
} from "../public/client/plugins/announcer.js";
import { tutorialMessageFor } from "../public/client/plugins/tutorial-guide.js";

test("Map selection activates route cleanly without double-toggling off even if both flags arrive", async () => {
  const game = await createEchoFrontGame({ mode: "battle-royale", tutorial: true });
  const playerId = "p-map-double-toggle";
  const now = 10_000;
  game.api.connectHuman(playerId, { name: "Egor", now });
  game.api.step(0.05, now + 50);

  // Simulate legacy + new combined flags arriving on the same frame
  game.api.handleInput(playerId, {
    navigationSelectTargetId: "warehouse",
    navigationActivateSelected: true,
    navigationTogglePressed: true,
  }, now + 100);
  game.api.step(0.05, now + 150);

  const snap1 = game.api.snapshotFor(playerId, now + 150);
  assert.equal(snap1.navigation?.active, true, "Route must remain active after Map selection");
  assert.equal(snap1.navigation?.target?.id, "warehouse", "Selected warehouse target must be active");

  // Selecting the SAME already-active target from Map again must keep route ON (never toggle it off!)
  game.api.handleInput(playerId, {
    navigationSelectTargetId: "warehouse",
    navigationActivateSelected: true,
  }, now + 200);
  game.api.step(0.05, now + 250);

  const snap2 = game.api.snapshotFor(playerId, now + 250);
  assert.equal(snap2.navigation?.active, true, "Re-selecting active target from Map must keep route active");
  assert.equal(snap2.navigation?.target?.id, "warehouse");
});

test("Tutorial Map contains only Склад and warehouse crates — no Residence, no 2-storey house, no clutter", async () => {
  const game = await createEchoFrontGame({ mode: "battle-royale", tutorial: true });
  const playerId = "p-tutorial-clean-map";
  const now = 20_000;
  game.api.connectHuman(playerId, { name: "Egor", now });
  game.api.step(0.05, now + 50);

  const snap = game.api.snapshotFor(playerId, now + 50);
  const items = snap.navigation?.items ?? [];
  const ids = items.map((item) => item.id);
  const names = items.map((item) => String(item.name || ""));

  assert.ok(ids.includes("warehouse"), "Tutorial Map must include warehouse (Склад)");
  assert.ok(ids.some((id) => id.startsWith("crate:crate-ground-")), "Tutorial Map must include warehouse crates");
  assert.ok(!ids.includes("residence"), "Tutorial Map must NOT include Residence");
  assert.ok(!ids.includes("two-storey-house"), "Tutorial Map must NOT include two-storey-house");
  assert.ok(!ids.includes("loot-house"), "Tutorial Map must NOT include loot-house");
  assert.ok(!ids.includes("forest-hut"), "Tutorial Map must NOT include forest-hut");
  assert.ok(!items.some((i) => i.kind === "shop"), "Tutorial Map must NOT include shops");
  assert.ok(!items.some((i) => i.kind === "vehicle"), "Tutorial Map must NOT include vehicles");
  assert.ok(!names.some((n) => n.toLowerCase().includes("резиденц") || n.toLowerCase().includes("двухэтаж")),
    `Tutorial Map should have no clutter names, got: ${names.join(", ")}`);
});

test("PLUGIN_FLAGS disables Electro Lukashenko & Residence by default and restores them cleanly when flipped", async () => {
  assert.equal(PLUGIN_FLAGS.electroLukashenko, false);
  assert.equal(PLUGIN_FLAGS.electroResidence, false);

  const brDisabled = await createEchoFrontGame({ mode: "battle-royale" });
  const p1 = "p-flags-off";
  const now = 30_000;
  brDisabled.api.connectHuman(p1, { name: "Egor", now });
  brDisabled.api.step(0.05, now + 50);

  const snapOff = brDisabled.api.snapshotFor(p1, now + 50);
  const mapIdsOff = (snapOff.navigation?.items ?? []).map((i) => i.id);
  assert.ok(!mapIdsOff.includes("residence"), "Residence must be absent when electroResidence=false");
  assert.ok(!mapIdsOff.includes("shop:shop-residence"), "Residence shop must be absent when electroResidence=false");
  assert.equal(snapOff.specialOps?.electroEnabled, false, "Snapshot exposes electroEnabled=false");
  assert.equal(snapOff.specialOps?.residenceEnabled, false, "Snapshot exposes residenceEnabled=false");

  const shop = brDisabled.host.services.get("shop");
  const movement = brDisabled.host.services.get("movement");
  const parachute = brDisabled.host.services.get("parachute");
  const station = shop.stations()[0];
  const para = brDisabled.host.components.get(p1, "Parachute");
  if (para) para.airborne = false;
  if (parachute?.land) parachute.land(p1, now + 80);
  movement.teleport(p1, { x: station.x, y: 0, z: station.z + 1.5, angle: 0 });
  shop.grantCash(p1, 5000, "test");
  const buyRes = shop.buy(p1, { shopId: station.id, itemId: "electro-drop" }, now + 100);
  assert.equal(buyRes.ok, false, "electro-drop purchase must be blocked when electroLukashenko=false");
  assert.equal(buyRes.reason, "disabled");

  // Re-enable cleanly and verify reversible restoration
  PLUGIN_FLAGS.electroLukashenko = true;
  PLUGIN_FLAGS.electroResidence = true;
  try {
    const brEnabled = await createEchoFrontGame({ mode: "battle-royale" });
    const p2 = "p-flags-on";
    brEnabled.api.connectHuman(p2, { name: "Egor", now });
    brEnabled.api.step(0.05, now + 50);

    const snapOn = brEnabled.api.snapshotFor(p2, now + 50);
    const mapIdsOn = (snapOn.navigation?.items ?? []).map((i) => i.id);
    assert.ok(mapIdsOn.includes("residence"), "Residence must reappear when electroResidence=true");
    assert.ok(mapIdsOn.includes("shop:shop-residence"), "Residence shop must reappear when electroResidence=true");
    assert.equal(snapOn.specialOps?.electroEnabled, true);
    assert.equal(snapOn.specialOps?.residenceEnabled, true);
  } finally {
    PLUGIN_FLAGS.electroLukashenko = false;
    PLUGIN_FLAGS.electroResidence = false;
  }
});

test("Profile-aware door & crate announcements work across all control profiles and in Tutorial mode", async () => {
  assert.match(formatClosedDoorPrompt("keyboard"), /Нажми E/);
  assert.match(formatClosedDoorPrompt("touch-buttons"), /кнопку Взаимодействовать/);
  assert.match(formatClosedDoorPrompt("touch-gestures"), /короткое касание одним пальцем/);
  assert.match(formatClosedDoorPrompt("gamepad-playstation"), /Треугольник/);
  assert.match(formatClosedDoorPrompt("gamepad-standard"), /кнопку Y/);

  assert.match(
    formatBlockedMovementAnnouncement({ kind: "loot-crate" }, "touch-buttons"),
    /Перед тобой ящик\. Нажми кнопку Взаимодействовать/,
  );
  assert.match(
    formatBattleRoyaleWelcomeAnnouncement("gamepad-playstation"),
    /Треугольник/,
  );

  // Verify announcer plugin actually speaks closed doors & world:door even when network.tutorial === true!
  const prevDocument = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.document = { querySelector: () => null };
  globalThis.requestAnimationFrame = (fn) => fn();
  try {
    const spoken = [];
    const handlers = new Map();
    const ctx = {
      services: new Map([
        ["network", { playerId: "p-tut", tutorial: true }],
        ["speech", { enabled: true, say: (text, opts) => spoken.push({ text, opts }) }],
        ["control-profile", { effectiveProfile: "touch-buttons" }],
      ]),
      events: {
        on(name, fn) {
          handlers.set(name, fn);
        },
      },
    };
    await setupAnnouncer(ctx);
    const onEvent = handlers.get("game:event");

    onEvent({
      event: "movement:blocked",
      payload: { recipientId: "p-tut", kind: "building-door", objectId: "warehouse-front-door" },
    });
    assert.equal(spoken.length, 1);
    assert.match(spoken[0].text, /закрытая дверь.*Взаимодействовать/i);

    // Arrival at building with closed door announces profile-aware door prompt
    onEvent({
      event: "navigation:arrival-aligned",
      payload: { entityId: "p-tut", doorId: "other-door", doorClosed: true },
    });
    assert.equal(spoken.length, 2);
    assert.match(spoken[1].text, /закрытая дверь.*Взаимодействовать/i);

    // Opening door announces "Дверь открыта" in tutorial too
    onEvent({
      event: "world:door",
      payload: { entityId: "p-tut", open: true },
    });
    assert.equal(spoken.length, 3);
    assert.equal(spoken[2].text, "Дверь открыта");
  } finally {
    globalThis.document = prevDocument;
    globalThis.requestAnimationFrame = prevRaf;
  }

  // Tutorial touch-buttons map prompt explicitly mentions top of screen
  const touchMapMsg = tutorialMessageFor("battle-royale", "select-navigation", {
    profile: "touch-buttons",
  });
  assert.match(touchMapMsg, /вверху экрана/i);
});
