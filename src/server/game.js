import * as landingProtection from "../plugins/landing-protection/server.js";
import * as visualAim from "../plugins/visual-aim/server.js";
import * as equipment from "../plugins/respawn-equipment/server.js";
import * as matchMods from "../plugins/match-mods/server.js";
import { PluginHost } from "../core/plugin-host.js";
import { echoFrontPreset, echoFrontTutorialPreset } from "../presets/echo-front.js";
import { battleRoyalePreset, battleRoyaleTutorialPreset } from "../presets/battle-royale.js";
import { collectGameDiagnostics } from "./engine-diagnostics.js";
import { createEngineConsole } from "./engine-console.js";

const FORWARDED_EVENTS = new Set([
  "sound:spatial",
  "feedback:sound",
  "movement:blocked",
  "entity:died",
  "entity:respawned",
  "match:score",
  "match:ended",
  "match:started",
  "weapon:fired",
  "weapon:selected",
  "weapon:unlocked",
  "combat:damage",
  "combat:killfeed",
  "armor:changed",
  "armor:plating-started",
  "armor:plating-completed",
  "armor:plating-cancelled",
  "battle-royale:deployment",
  "battle-royale:started",
  "battle-royale:remaining",
  "battle-royale:eliminated",
  "battle-royale:redeployed",
  "battle-royale:ended",
  "battle-royale:zone-damage",
  "battle-royale:zone-closing",
  "parachute:launched",
  "parachute:deployed",
  "parachute:cut",
  "parachute:landed",
  "vehicle:entered",
  "vehicle:exited",
  "vehicle:passenger-entered",
  "vehicle:passenger-exited",
  "vehicle:impact",
  "vehicle:launched",
  "vehicle:driver-lost",
  "vehicle:despawned",
  "squad:callout",
  "world:door",
  "loot:opened",
  "loot:picked",
]);

function shouldForwardEvent(eventName) {
  const name = String(eventName ?? "");
  return FORWARDED_EVENTS.has(name)
    || name.startsWith("ai-decisions:")
    || name.startsWith("navigation:")
    || name.startsWith("injury:")
    || name.startsWith("crate:")
    || name.startsWith("building:")
    || name.startsWith("shop:")
    || name.startsWith("tactics:")
    || name.startsWith("inventory:")
    || name.startsWith("special:")
    || name.startsWith("bunker:")
    || name.startsWith("mine:")
    || name.startsWith("nuke:")
    || name.startsWith("cannon:")
    || name.startsWith("tutorial:");
}

export function normalizeGameMode(value) {
  return value === "battle-royale" || value === "br" ? "battle-royale" : "tdm";
}

export async function createEchoFrontGame({ mode = "tdm", tutorial = false, mods = false } = {}) {
  const normalizedMode = normalizeGameMode(mode);
  const training = Boolean(tutorial);
  const preset = normalizedMode === "battle-royale"
    ? (training ? battleRoyaleTutorialPreset : battleRoyalePreset)
    : (training ? echoFrontTutorialPreset : echoFrontPreset);
  const modded = mods === true && !training;
  const plugins = [...preset, visualAim];
  if (!training) plugins.push(equipment);
  if (!training && normalizedMode === "battle-royale") plugins.push(landingProtection);
  if (modded) plugins.push(matchMods);
  const host = await new PluginHost({ plugins }).start();
  const tutorialService = training
    ? host.services.get(normalizedMode === "battle-royale" ? "battle-royale-tutorial" : "tutorial-session")
    : null;
  const events = [];
  host.events.on("*", (packet) => {
    if (!shouldForwardEvent(packet.event)) return;
    events.push(packet);
    if (events.length > 2400) events.shift();
  });

  const game = {
    mode: normalizedMode,
    tutorial: training,
    mods: modded,
    host,
    api: host.services.get("match-api"),
    drainEvents() {
      return events.splice(0);
    },
    pendingEvents() {
      return events.slice();
    },
    pendingEventCount() {
      return events.length;
    },
    diagnostics(options = {}) {
      return collectGameDiagnostics(game, options);
    },
  };

  // Read-only Engine Control hooks on the already-public match-api service.
  // They make missing network forwarding immediately observable without
  // draining the real queue or changing gameplay state.
  game.api.enginePendingEvents = (prefix = "") => {
    const wanted = String(prefix ?? "");
    return events
      .filter((packet) => !wanted || String(packet?.event ?? "").startsWith(wanted))
      .slice();
  };
  game.api.enginePendingEventCount = () => events.length;
  // The room authenticates the player from the WebSocket attachment.
  game.api.tutorialAcknowledge = (playerId, phase, now = Date.now()) => (
    tutorialService?.acknowledgeSpeech?.(playerId, phase, now) ?? false
  );

  const engineConsole = createEngineConsole(game);
  game.command = (request) => engineConsole.execute(request);
  game.engineCommands = () => engineConsole.list();

  return game;
}
