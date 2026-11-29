export const TUTORIAL_PHASES = [
  "waiting",
  "deploy-parachute",
  "steer-parachute",
  "land",
  "ground-run",
  "automatic-parachute",
  "automatic-parachute-land",
  "select-navigation",
  "follow-navigation",
  "select-crate",
  "follow-crate",
  "interact-first-crate",
  "select-second-crate",
  "follow-second-crate",
  "interact-second-crate",
  "select-rifle",
  "armor-break",
  "apply-armor",
  "injury-demo",
  "use-stimulant",
  "complete",
];

export const TUTORIAL_INITIAL_PARACHUTE_OPTIONS = Object.freeze({
  altitude: 115,
  freefallTerminalSpeed: 15,
  targetCanopySeconds: 15,
});

export const manifest = {
  id: "battle-royale-tutorial",
  version: "1.3.0",
  requires: ["entities", "battle-royale", "battle-royale-parachute", "movement", "health"],
  capabilities: ["services.consume", "services.provide", "components.read", "events.on"],
};

export async function setup(ctx) {
  const entities = ctx.services.get("entities");
  const parachute = ctx.services.get("parachute");
  const movement = ctx.services.get("movement");
  const health = ctx.services.get("health");
  const states = new Map();

  // The training match has only one bot. If it dies before either mandatory
  // damage demonstration, there is no opponent left and the match ends.
  // Protect it until the tutorial completes; ordinary BR uses another preset.
  const originalApplyDamage = health.applyDamage.bind(health);
  health.applyDamage = (entityId, amount, source = {}) => {
    const target = entities.get(entityId);
    const demoNeeded = target?.bot && [...states].some(([playerId, state]) => (
      state.demoBotId === entityId
      && state.phase !== "complete"
      && entities.get(playerId)?.alive
    ));
    if (demoNeeded) {
      return { applied: 0, killed: false };
    }
    return originalApplyDamage(entityId, amount, source);
  };

  function phaseIndex(phase) {
    return Math.max(0, TUTORIAL_PHASES.indexOf(phase));
  }

  function ensure(playerId) {
    const entity = entities.get(playerId);
    if (!entity || entity.bot) return null;
    if (!states.has(playerId)) {
      states.set(playerId, {
        phase: "waiting",
        changedAt: Date.now(),
        routeTargetKind: null,
        routeTargetLoot: null,
        routeTargetId: null,
        routeLost: false,
        routeCancelled: false,
        rifleCollected: false,
        armorCollected: false,
        neededLoot: null,
        groundRunSteps: 0,
        autoDeployedEarly: false,
        demoBotId: entities.all().find((candidate) => candidate.bot)?.id ?? null,
      });
    }
    return states.get(playerId);
  }

  function advance(playerId, phase, now = Date.now()) {
    const state = ensure(playerId);
    if (!state || state.phase === phase) return false;
    if (phaseIndex(phase) <= phaseIndex(state.phase)) return false;
    state.phase = phase;
    state.changedAt = Number(now) || Date.now();
    return true;
  }

  function prepareDemoBot(playerId) {
    const state = ensure(playerId);
    const player = entities.get(playerId);
    const bot = entities.get(state?.demoBotId);
    const playerTransform = ctx.components.get(playerId, "Transform");
    if (!state || !player?.alive || !bot?.alive || !playerTransform) return false;
    const direction = playerTransform.x >= 60 ? -1 : 1;
    const x = playerTransform.x + direction * 8;
    const z = playerTransform.z;
    const angle = Math.atan2(playerTransform.x - x, -(playerTransform.z - z));
    movement.teleport(bot.id, { x, y: playerTransform.y ?? 0, z, angle });
    movement.setInput(bot.id, {});
    return true;
  }

  function rememberRoute(state, targetKind, targetLoot, targetId = null) {
    state.routeTargetKind = targetKind ?? null;
    state.routeTargetLoot = targetLoot ?? null;
    state.routeTargetId = targetId ?? null;
    state.routeLost = false;
    state.routeCancelled = false;
  }

  function recoverUnavailableRoute(playerId, state, now = Date.now(), { cancelled = false } = {}) {
    const fallback = ({
      "follow-navigation": "select-navigation",
      "follow-crate": "select-crate",
      "interact-first-crate": "select-crate",
      "follow-second-crate": "select-second-crate",
      "interact-second-crate": "select-second-crate",
    })[state?.phase];
    if (!fallback) return false;
    // Recovering an invalid route is intentionally allowed to move backward.
    // Normal tutorial progression still uses the monotonic advance() helper.
    state.phase = fallback;
    state.changedAt = Number(now) || Date.now();
    state.routeTargetKind = null;
    state.routeTargetLoot = null;
    state.routeTargetId = null;
    state.routeLost = !cancelled;
    state.routeCancelled = cancelled;
    return true;
  }

  ctx.events.on("navigation:stopped", ({ entityId, reason, now } = {}) => {
    if (reason !== "toggle") return;
    const state = ensure(entityId);
    if (state) recoverUnavailableRoute(entityId, state, now, { cancelled: true });
  });

  ctx.events.on("navigation:unavailable", ({ entityId, reason, now } = {}) => {
    const state = ensure(entityId);
    if (reason === "target-unavailable" && state) recoverUnavailableRoute(entityId, state, now);
  });

  ctx.events.on("loot:opened", ({ entityId, crateId, now } = {}) => {
    if (!crateId) return;
    for (const [playerId, state] of states) {
      if (entityId !== playerId && state.routeTargetId === `crate:${crateId}`) {
        recoverUnavailableRoute(playerId, state, now);
      }
    }
  });

  function missingLoot(state) {
    if (!state.rifleCollected) return "rifle";
    if (!state.armorCollected) return "armor";
    return null;
  }

  function recordLoot(state, loot) {
    if (loot === "rifle") state.rifleCollected = true;
    if (loot === "armor") state.armorCollected = true;
    state.neededLoot = missingLoot(state);
  }

  ctx.events.on("parachute:launched", ({ entityId, now } = {}) => {
    const state = ensure(entityId);
    if (state?.phase === "waiting") advance(entityId, "deploy-parachute", now);
  });

  ctx.events.on("parachute:deployed", ({ entityId, automatic, now } = {}) => {
    const state = ensure(entityId);
    if (!state) return;
    if (state.phase === "deploy-parachute") {
      if (automatic) state.autoDeployedEarly = true;
      advance(entityId, "steer-parachute", now);
      return;
    }
    if (state.phase === "automatic-parachute" && automatic) {
      advance(entityId, "automatic-parachute-land", now);
    }
  });

  ctx.events.on("parachute:landed", ({ entityId, now } = {}) => {
    const state = ensure(entityId);
    if (!state) return;
    if (state.phase === "deploy-parachute") {
      state.autoDeployedEarly = true;
      advance(entityId, "ground-run", now);
      return;
    }
    if (state.phase === "steer-parachute" || state.phase === "land") {
      advance(entityId, "ground-run", now);
      return;
    }
    if (state.phase === "automatic-parachute" || state.phase === "automatic-parachute-land") {
      advance(entityId, "select-navigation", now);
    }
  });

  ctx.events.on("sound:spatial", ({ entityId, gait, now } = {}) => {
    const state = ensure(entityId);
    if (state?.phase !== "ground-run" || gait !== "run") return;
    state.groundRunSteps += 1;
    if (state.groundRunSteps < 6) return;
    const transform = ctx.components.get(entityId, "Transform");
    if (!transform) return;
    if (advance(entityId, "automatic-parachute", now)) {
      // The player hears the entire safety instruction before relaunching.
      state.automaticParachutePending = true;
    }
  });

  ctx.events.on("navigation:started", ({
    entityId,
    targetKind,
    targetLoot,
    targetId,
    now,
  } = {}) => {
    const state = ensure(entityId);
    if (!state) return;
    // Changing the active route during a crate objective must not leave the
    // trainee waiting to arrive at an unrelated destination.
    const wrongReplacement = (
      (state.phase === "follow-crate" || state.phase === "interact-first-crate")
      && targetKind !== "crate"
    ) || (
      (state.phase === "follow-second-crate" || state.phase === "interact-second-crate")
      && (targetKind !== "crate" || targetLoot !== state.neededLoot)
    );
    const interactionReplacement = state.phase === "interact-first-crate"
      || state.phase === "interact-second-crate";
    if (wrongReplacement || interactionReplacement) {
      recoverUnavailableRoute(entityId, state, now, { cancelled: true });
    }
    rememberRoute(state, targetKind, targetLoot, targetId);
    if (wrongReplacement) {
      state.routeCancelled = true;
      return;
    }

    if (state.phase === "select-navigation") {
      advance(entityId, "follow-navigation", now);
      return;
    }
    if (state.phase === "select-crate" && targetKind === "crate") {
      advance(entityId, "follow-crate", now);
      return;
    }
    if (
      state.phase === "select-second-crate"
      && targetKind === "crate"
      && targetLoot === state.neededLoot
    ) {
      advance(entityId, "follow-second-crate", now);
    }
  });

  ctx.events.on("navigation:reached", ({
    entityId,
    targetId,
    targetKind,
    targetLoot,
    now,
  } = {}) => {
    const state = ensure(entityId);
    if (!state) return;
    // A route can be replaced while an earlier arrival is still in transit.
    // Do not complete a new objective using the abandoned target's event.
    if (targetId && state.routeTargetId && targetId !== state.routeTargetId) return;
    const resolvedKind = targetKind ?? state.routeTargetKind;
    const resolvedLoot = targetLoot ?? state.routeTargetLoot;

    if (state.phase === "follow-navigation") {
      if (resolvedKind === "crate") {
        state.routeTargetLoot = resolvedLoot;
        advance(entityId, "interact-first-crate", now);
      } else {
        advance(entityId, "select-crate", now);
      }
      return;
    }
    if (state.phase === "follow-crate" && resolvedKind === "crate") {
      state.routeTargetLoot = resolvedLoot;
      advance(entityId, "interact-first-crate", now);
      return;
    }
    if (
      state.phase === "follow-second-crate"
      && resolvedKind === "crate"
      && resolvedLoot === state.neededLoot
    ) {
      advance(entityId, "interact-second-crate", now);
    }
  });

  function acceptAlreadySelectedRifle(playerId, now) {
    const inventory = ctx.components.get(playerId, "Weapons");
    if (inventory?.items?.[inventory.selected]?.id !== "rifle") return false;
    if (!advance(playerId, "armor-break", now)) return false;
    prepareDemoBot(playerId);
    return true;
  }

  ctx.events.on("loot:picked", ({
    entityId,
    loot,
    applied,
    quantity,
    now,
  } = {}) => {
    const state = ensure(entityId);
    if (!state) return;
    const acquired = Boolean(applied) || (Number(quantity) || 0) > 0;
    if (!acquired) return;

    recordLoot(state, loot);

    if (["select-navigation", "follow-navigation", "select-crate", "follow-crate", "interact-first-crate"].includes(state.phase)) {
      if (state.rifleCollected && state.armorCollected) {
        if (advance(entityId, "select-rifle", now)) acceptAlreadySelectedRifle(entityId, now);
      } else {
        advance(entityId, "select-second-crate", now);
      }
      return;
    }

    if (["select-second-crate", "follow-second-crate", "interact-second-crate"].includes(state.phase)) {
      if (state.rifleCollected && state.armorCollected) {
        if (advance(entityId, "select-rifle", now)) acceptAlreadySelectedRifle(entityId, now);
      } else {
        advance(entityId, "select-second-crate", now);
      }
    }
  });

  ctx.events.on("weapon:selected", ({ entityId, weaponId, now } = {}) => {
    const state = ensure(entityId);
    if (state?.phase === "select-rifle" && weaponId === "rifle") {
      if (advance(entityId, "armor-break", now)) prepareDemoBot(entityId);
    }
  });

  ctx.events.on("combat:damage", (payload = {}) => {
    const state = ensure(payload.targetId);
    if (!state) return;
    if (state.phase === "armor-break" && payload.armorBroke) {
      advance(payload.targetId, "apply-armor", payload.now);
    }
  });

  ctx.events.on("armor:plating-completed", ({ entityId, now, armor, maximum, reservePlates } = {}) => {
    const state = ensure(entityId);
    // Let the entire one-press sequence finish before the demo bot attacks.
    if (state?.phase === "apply-armor" && (armor >= maximum || reservePlates <= 0)) {
      if (advance(entityId, "injury-demo", now)) prepareDemoBot(entityId);
    }
  });

  ctx.events.on("injury:downed", ({ entityId, now } = {}) => {
    const state = ensure(entityId);
    if (state?.phase === "injury-demo") advance(entityId, "use-stimulant", now);
  });

  ctx.events.on("injury:stim-completed", ({ entityId, revived, now } = {}) => {
    const state = ensure(entityId);
    if (state?.phase === "use-stimulant" && revived) advance(entityId, "complete", now);
  });

  ctx.services.provide("battle-royale-tutorial", {
    start(playerId) {
      return ensure(playerId);
    },
    handleInput(playerId, input = {}, now = Date.now()) {
      const state = ensure(playerId);
      if (!state) return;
      if (state.phase === "steer-parachute") {
        const parachuteState = parachute.stateFor(playerId);
        if (parachuteState?.phase === "deployed" && Math.abs(Number(input.strafe) || 0) > 0.35) {
          advance(playerId, "land", now);
        }
      }
    },
    describe(playerId) {
      const state = ensure(playerId);
      if (!state) return null;
      return {
        enabled: true,
        mode: "battle-royale",
        phase: state.phase,
        step: phaseIndex(state.phase) + 1,
        totalSteps: TUTORIAL_PHASES.length,
        changedAt: state.changedAt,
        complete: state.phase === "complete",
        neededLoot: state.neededLoot,
        routeLost: state.routeLost,
        routeCancelled: state.routeCancelled,
        rifleCollected: state.rifleCollected,
        armorCollected: state.armorCollected,
        autoDeployedEarly: Boolean(state.autoDeployedEarly),
      };
    },
    initialParachuteLaunchOptions() {
      return { ...TUTORIAL_INITIAL_PARACHUTE_OPTIONS };
    },
    acknowledgeSpeech(playerId, phase, now = Date.now()) {
      const state = ensure(playerId);
      if (phase !== "automatic-parachute" || state?.phase !== phase
        || !state.automaticParachutePending) return false;
      const transform = ctx.components.get(playerId, "Transform");
      if (!transform || !entities.get(playerId)?.alive) return false;
      state.automaticParachutePending = false;
      return Boolean(parachute.launch(playerId, {
        altitude: 90,
        targetCanopySeconds: 10,
        x: transform.x,
        z: transform.z,
        angle: transform.angle,
      }, now));
    },
    blocksParachuteInput(playerId) {
      return ensure(playerId)?.phase === "automatic-parachute";
    },
    botDirective(botId) {
      for (const [playerId, state] of states) {
        if (state.demoBotId !== botId) continue;
        if (state.phase === "armor-break") return { mode: "break-armor", targetId: playerId };
        if (state.phase === "injury-demo") return { mode: "down-player", targetId: playerId };
      }
      return { mode: "passive", targetId: null };
    },
    botsPassive() {
      return true;
    },
  });
}
