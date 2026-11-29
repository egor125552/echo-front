import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEchoFrontGame } from '../src/server/game.js';

test('automatic parachute tutorial waits for its spoken instruction, without relaunching twice', async () => {
  const game = await createEchoFrontGame({ mode: 'battle-royale', tutorial: true });
  const s = game.host.services, c = game.host.components;
  const events = game.host.events;
  const parachute = s.get('parachute');
  const tutorial = s.get('battle-royale-tutorial');
  const id = 'narration-tutorial-human';
  let now = Date.now() + 1000;
  try {
    game.api.connectHuman(id);
    assert.equal(tutorial.describe(id).phase, 'deploy-parachute');
    parachute.launch(id, { altitude: 80 }, ++now);
    parachute.deploy(id, ++now);
    tutorial.handleInput(id, { strafe: 1 }, ++now);
    assert.equal(tutorial.describe(id).phase, 'land');
    Object.assign(c.get(id, 'Parachute'), { phase: 'landed', airborne: false });
    s.get('movement').teleport(id, { x: 150, y: 0, z: 150, angle: 0 });
    events.emit('parachute:landed', { entityId: id, now: ++now });
    assert.equal(tutorial.describe(id).phase, 'ground-run');
    for (let i = 0; i < 6; i++) {
      events.emit('sound:spatial', { entityId: id, gait: 'run', now: ++now });
    }
    assert.equal(tutorial.describe(id).phase, 'automatic-parachute');
    assert.equal(parachute.stateFor(id).airborne, false, 'tutorial relaunched during speech');
    assert.equal(game.api.tutorialAcknowledge(id, 'other-phase', ++now), false);
    assert.equal(game.api.tutorialAcknowledge('not-a-connected-player', 'automatic-parachute', ++now), false);
    assert.equal(parachute.stateFor(id).airborne, false);
    assert.equal(game.api.tutorialAcknowledge(id, 'automatic-parachute', ++now), true);
    assert.equal(parachute.stateFor(id).phase, 'freefall');
    const launchHeight = c.get(id, 'Transform').y;
    assert(launchHeight > 80);
    assert.equal(game.api.tutorialAcknowledge(id, 'automatic-parachute', ++now), false);
    assert.equal(c.get(id, 'Transform').y, launchHeight, 'duplicate speech callback relaunched player');
    assert.equal(game.api.tutorialAcknowledge(id, 'automatic-parachute', ++now), false);
  } finally { await game.host.stop(); }
});

test('emergency auto-deploy during manual deploy-parachute phase never soft-locks tutorial and advances smoothly to ground-run', async () => {
  const game = await createEchoFrontGame({ mode: 'battle-royale', tutorial: true });
  const s = game.host.services, c = game.host.components;
  const events = game.host.events;
  const tutorial = s.get('battle-royale-tutorial');
  const id = 'autodeploy-recovery-human';
  let now = Date.now() + 2000;
  try {
    game.api.connectHuman(id);
    assert.equal(tutorial.describe(id).phase, 'deploy-parachute');
    assert.equal(tutorial.describe(id).autoDeployedEarly, false);

    // Player never opens parachute manually -> emergency automatic deployment fires!
    events.emit('parachute:deployed', { entityId: id, automatic: true, now: ++now });
    const afterAuto = tutorial.describe(id);
    assert.equal(afterAuto.phase, 'steer-parachute');
    assert.equal(afterAuto.autoDeployedEarly, true);

    // Even if player lands immediately before steering, tutorial advances cleanly to ground-run
    Object.assign(c.get(id, 'Parachute'), { phase: 'landed', airborne: false });
    s.get('movement').teleport(id, { x: 150, y: 0, z: 150, angle: 0 });
    events.emit('parachute:landed', { entityId: id, now: ++now });
    const afterLand = tutorial.describe(id);
    assert.equal(afterLand.phase, 'ground-run');
    assert.equal(afterLand.autoDeployedEarly, true);
  } finally { await game.host.stop(); }
});

test('tutorial manual parachute descent lasts ~15 seconds with zero landing damage, both on immediate deploy and after listening 3.5s, while normal BR stays 500m', async () => {
  // 1. Immediate deploy in tutorial
  {
    const game = await createEchoFrontGame({ mode: 'battle-royale', tutorial: true });
    const id = 'timing-immediate';
    const dt = 0.05;
    let now = Date.now() + 1000;
    try {
      game.api.connectHuman(id);
      const initialAlt = game.host.components.get(id, 'Transform').y;
      assert(initialAlt > 90 && initialAlt < 160, `expected compact tutorial drop altitude, got ${initialAlt}`);

      game.api.handleInput(id, { parachutePressed: true }, now);
      assert.equal(game.host.services.get('battle-royale-tutorial').describe(id).phase, 'steer-parachute');
      game.api.handleInput(id, { strafe: 0.8 }, now + 50);
      assert.equal(game.host.services.get('battle-royale-tutorial').describe(id).phase, 'land');

      let elapsedSec = 0;
      for (let i = 0; i < 600; i += 1) {
        now += dt * 1000;
        elapsedSec += dt;
        game.api.handleInput(id, {}, now);
        game.api.step(dt, now);
        if (game.host.services.get('battle-royale-tutorial').describe(id).phase === 'ground-run') break;
      }
      assert.equal(game.host.services.get('battle-royale-tutorial').describe(id).phase, 'ground-run');
      assert(elapsedSec >= 12.5 && elapsedSec <= 17.5, `expected ~15s canopy descent on immediate deploy, got ${elapsedSec.toFixed(2)}s`);
      assert.equal(game.host.services.get('parachute').stateFor(id).lastLandingDamage, 0);
    } finally { await game.host.stop(); }
  }

  // 2. Player listens to prompt for 3.5s in freefall, then deploys manually -> still manual (not stolen) and ~15s glide
  {
    const game = await createEchoFrontGame({ mode: 'battle-royale', tutorial: true });
    const id = 'timing-delayed';
    const dt = 0.05;
    let now = Date.now() + 2000;
    try {
      game.api.connectHuman(id);
      for (let i = 0; i < 70; i += 1) { // 3.5 seconds of freefall
        now += dt * 1000;
        game.api.step(dt, now);
      }
      assert.equal(game.host.services.get('battle-royale-tutorial').describe(id).phase, 'deploy-parachute',
        'auto-deploy must not steal manual deployment while player listens to prompt for 3.5s');

      game.api.handleInput(id, { parachutePressed: true }, now);
      assert.equal(game.host.services.get('battle-royale-tutorial').describe(id).phase, 'steer-parachute');
      assert.equal(game.host.services.get('battle-royale-tutorial').describe(id).autoDeployedEarly, false);

      let elapsedSec = 0;
      for (let i = 0; i < 600; i += 1) {
        now += dt * 1000;
        elapsedSec += dt;
        game.api.step(dt, now);
        if (game.host.services.get('battle-royale-tutorial').describe(id).phase === 'ground-run') break;
      }
      assert.equal(game.host.services.get('battle-royale-tutorial').describe(id).phase, 'ground-run');
      assert(elapsedSec >= 11.5 && elapsedSec <= 17.5, `expected ~15s canopy descent after 3.5s delay, got ${elapsedSec.toFixed(2)}s`);
      assert.equal(game.host.services.get('parachute').stateFor(id).lastLandingDamage, 0);
    } finally { await game.host.stop(); }
  }

  // 3. Normal Battle Royale still launches at 500m
  {
    const game = await createEchoFrontGame({ mode: 'battle-royale', tutorial: false });
    const id = 'normal-br-player';
    try {
      game.api.connectHuman(id);
      const alt = game.host.components.get(id, 'Transform').y;
      assert.equal(alt, 500, `normal BR must preserve 500m drop altitude, got ${alt}`);
    } finally { await game.host.stop(); }
  }
});


