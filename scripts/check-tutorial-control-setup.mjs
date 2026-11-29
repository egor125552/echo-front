import assert from "node:assert/strict";
import { test } from "node:test";
import { EventBus } from "../public/client/core/event-bus.js";
import {
  detectGamepadInfo,
  resolveActiveControlProfile,
  setup as setupControlProfile,
} from "../public/client/plugins/control-profile.js";
import {
  tutorialMessageFor,
  setup as setupTutorialGuide,
} from "../public/client/plugins/tutorial-guide.js";

test("detectGamepadInfo accurately distinguishes PlayStation DualSense/DualShock from standard controllers", () => {
  assert.equal(detectGamepadInfo([]), null);
  assert.equal(detectGamepadInfo([{ connected: false, id: "DualSense Wireless Controller" }]), null);

  const ps5 = detectGamepadInfo([{ connected: true, mapping: "standard", id: "DualSense Wireless Controller" }]);
  assert.equal(ps5?.kind, "gamepad-playstation");
  assert.equal(ps5?.isPlayStation, true);

  const ps4 = detectGamepadInfo([{ connected: true, mapping: "standard", id: "Sony Computer Entertainment Wireless Controller (054c-09cc)" }]);
  assert.equal(ps4?.kind, "gamepad-playstation");
  assert.equal(ps4?.isPlayStation, true);

  const xbox = detectGamepadInfo([{ connected: true, mapping: "standard", id: "Xbox Wireless Controller" }]);
  assert.equal(xbox?.kind, "gamepad-standard");
  assert.equal(xbox?.isPlayStation, false);
});

test("resolveActiveControlProfile respects explicit choice and falls back cleanly in auto mode", () => {
  assert.equal(
    resolveActiveControlProfile({
      storedProfile: "touch-gestures",
      detectedGamepad: { kind: "gamepad-playstation" },
    }),
    "touch-gestures",
  );
  assert.equal(
    resolveActiveControlProfile({
      storedProfile: "auto",
      detectedGamepad: { kind: "gamepad-playstation" },
    }),
    "gamepad-playstation",
  );
  assert.equal(
    resolveActiveControlProfile({
      storedProfile: "auto",
      touchMode: "gestures",
      detectedGamepad: null,
    }),
    "touch-gestures",
  );
  assert.equal(
    resolveActiveControlProfile({
      storedProfile: "auto",
      touchMode: "buttons",
      touchCapable: true,
    }),
    "touch-buttons",
  );
});

test("tutorialMessageFor adapts instructions across gestures, buttons, keyboard, PlayStation gamepad, and emergency auto-deploy", () => {
  const gesturesMove = tutorialMessageFor("tdm", "move-forward", { profile: "touch-gestures" });
  assert.match(gesturesMove, /один палец/i);
  const gesturesFire = tutorialMessageFor("tdm", "fire", { profile: "touch-gestures" });
  assert.match(gesturesFire, /тремя пальцами/i);
  const gesturesParachute = tutorialMessageFor("battle-royale", "deploy-parachute", { profile: "touch-gestures" });
  assert.match(gesturesParachute, /два быстрых касания/i);
  const gesturesArmor = tutorialMessageFor("battle-royale", "apply-armor", { profile: "touch-gestures" });
  assert.match(gesturesArmor, /двойное касание двумя пальцами/i);

  const psMove = tutorialMessageFor("tdm", "move-forward", { profile: "gamepad-playstation" });
  assert.match(psMove, /PlayStation/i);
  assert.match(psMove, /левый стик/i);
  const psFire = tutorialMessageFor("tdm", "fire", { profile: "gamepad-playstation" });
  assert.match(psFire, /R2/);
  const psReload = tutorialMessageFor("tdm", "reload", { profile: "gamepad-playstation" });
  assert.match(psReload, /Квадрат/);
  const psArmor = tutorialMessageFor("battle-royale", "apply-armor", { profile: "gamepad-playstation" });
  assert.match(psArmor, /Треугольник/);

  const buttonsFire = tutorialMessageFor("tdm", "fire", { profile: "touch-buttons" });
  assert.match(buttonsFire, /кнопку Огонь/i);

  const keyboardFire = tutorialMessageFor("tdm", "fire", { profile: "keyboard" });
  assert.match(keyboardFire, /клавиатуре нажми X/i);

  const autoDeploySteer = tutorialMessageFor("battle-royale", "steer-parachute", {
    profile: "gamepad-playstation",
    tutorial: { autoDeployedEarly: true },
  });
  assert.match(autoDeploySteer, /автоматическая аварийная высадка/i);
  assert.match(autoDeploySteer, /королевской битве/i);
});

test("tutorial-guide dynamically re-announces current step when player switches between buttons and gestures mid-tutorial, and announces early auto-deploy once", async () => {
  const old = {
    document: globalThis.document,
    window: globalThis.window,
    localStorage: globalThis.localStorage,
    navigator: globalThis.navigator,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  const storage = new Map();
  globalThis.document = {
    documentElement: { dataset: {} },
    querySelector: () => null,
  };
  globalThis.window = { addEventListener() {} };
  globalThis.localStorage = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
  };
  globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: { getGamepads: () => [], maxTouchPoints: 5 },
  });

  try {
    const events = new EventBus();
    let touchMode = "buttons";
    const spoken = [];
    const services = new Map([
      ["touch-control-settings", {
        get mode() { return touchMode; },
        setMode(next) {
          if (next === touchMode) return;
          touchMode = next;
          events.emit("touch-control:mode-changed", { mode: touchMode });
        },
      }],
      ["network", { playerId: "p1", send() {} }],
      ["speech", {
        rate: 1.7,
        get requestGeneration() { return spoken.length; },
        say(text) { spoken.push(text); },
      }],
    ]);
    const ctx = {
      events,
      services: {
        get: (k) => services.get(k),
        has: (k) => services.has(k),
        provide: (k, v) => services.set(k, v),
      },
    };

    await setupControlProfile(ctx);
    await setupTutorialGuide(ctx);

    events.emit("network:welcome", { tutorial: true });
    events.emit("game:snapshot", {
      tutorial: { enabled: true, mode: "tdm", phase: "fire" },
    });
    assert.match(spoken.at(-1), /кнопку Огонь/i);

    // Switch live from buttons -> gestures mid-tutorial!
    services.get("touch-control-settings").setMode("gestures");
    assert.match(spoken.at(-1), /Режим управления обновлён/i);
    assert.match(spoken.at(-1), /тремя пальцами/i);

    // Early auto-deploy in BR explains auto-deploy once on steer-parachute, and does not repeat on ground-run
    events.emit("network:welcome", { tutorial: true });
    events.emit("game:snapshot", {
      tutorial: { enabled: true, mode: "battle-royale", phase: "steer-parachute", autoDeployedEarly: true },
    });
    assert.match(spoken.at(-1), /автоматическая аварийная высадка/i);

    events.emit("game:snapshot", {
      tutorial: { enabled: true, mode: "battle-royale", phase: "ground-run", autoDeployedEarly: true },
    });
    assert.doesNotMatch(spoken.at(-1), /автоматическая аварийная высадка/i);
    assert.match(spoken.at(-1), /Посадка завершена/i);
  } finally {
    globalThis.document = old.document;
    globalThis.window = old.window;
    globalThis.localStorage = old.localStorage;
    globalThis.requestAnimationFrame = old.requestAnimationFrame;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: old.navigator,
    });
  }
});

test("tutorial navigation prompts truthfully explain the spatial beep, camera centering, and map target selection on every profile", () => {
  const profiles = [
    "touch-gestures",
    "touch-buttons",
    "keyboard",
    "gamepad-playstation",
    "gamepad-standard",
    "auto",
  ];

  for (const profile of profiles) {
    const follow = tutorialMessageFor("battle-royale", "follow-navigation", { profile });
    assert.doesNotMatch(follow, /сообщать направление и расстояние/i, `${profile} must not falsely claim voice direction/distance`);
    assert.match(follow, /писк/i, `${profile} must explain that navigation beeps`);
    assert.match(follow, /маяк/i, `${profile} must mention the audio beacon`);
  }

  // Gamepad PlayStation & Standard must explain BOTH how to navigate the Map list AND how to turn camera to center the beep
  const psSelect = tutorialMessageFor("battle-royale", "select-navigation", { profile: "gamepad-playstation" });
  assert.match(psSelect, /Share/);
  assert.match(psSelect, /крестовиной вверх и вниз/i);
  assert.match(psSelect, /Крестиком/i);
  assert.match(psSelect, /крестовины влево и вправо/i);
  assert.match(psSelect, /крестовины вниз/i);

  const stdSelect = tutorialMessageFor("battle-royale", "select-navigation", { profile: "gamepad-standard" });
  assert.match(stdSelect, /View/);
  assert.match(stdSelect, /крестовиной вверх и вниз/i);
  assert.match(stdSelect, /кнопкой A/i);

  const psFollow = tutorialMessageFor("battle-royale", "follow-navigation", { profile: "gamepad-playstation" });
  assert.match(psFollow, /правым стиком/i);
  assert.match(psFollow, /по центру/i);
  assert.match(psFollow, /R3/);

  const kbSelect = tutorialMessageFor("battle-royale", "select-navigation", { profile: "keyboard" });
  assert.match(kbSelect, /M/);
  assert.match(kbSelect, /стрелками вверх и вниз/i);
  assert.match(kbSelect, /Enter/);

  const kbFollow = tutorialMessageFor("battle-royale", "follow-navigation", { profile: "keyboard" });
  assert.match(kbFollow, /(Command|Alt)/);
  assert.match(kbFollow, /по центру/i);
  assert.match(kbFollow, /Y/);

  const gesturesFollow = tutorialMessageFor("battle-royale", "follow-navigation", { profile: "touch-gestures" });
  assert.match(gesturesFollow, /двумя пальцами/i);
  assert.match(gesturesFollow, /по центру/i);

  const buttonsFollow = tutorialMessageFor("battle-royale", "follow-navigation", { profile: "touch-buttons" });
  assert.match(buttonsFollow, /Автоведение/i);
});

test("UI and setup dialog are screen-reader-agnostic instead of VoiceOver-only", async () => {
  const { readFileSync } = await import("node:fs");
  const bootstrap = readFileSync(new URL("../public/client/bootstrap.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(bootstrap, /label:\s*"Скринридер \(VoiceOver\)"/);
  assert.match(bootstrap, /NVDA/);
  assert.match(bootstrap, /TalkBack/);
  assert.doesNotMatch(html, /Навигация сообщает направление и расстояние/);
  assert.match(html, /NVDA/);
  assert.match(html, /рекомендуется со скринридером/);
  assert.match(html, /без наушников/i);
  assert.match(html, /остаётся только нажать Вперёд/i);
  assert.match(bootstrap, /step === "gestures-warning"/);
  assert.match(bootstrap, /выключите VoiceOver/i);

  const gesturesMove = tutorialMessageFor("tdm", "move-forward", { profile: "touch-gestures" });
  assert.match(gesturesMove, /выключи его/i);
  const buttonsFollow = tutorialMessageFor("battle-royale", "follow-navigation", { profile: "touch-buttons" });
  assert.match(buttonsFollow, /выбираешь точку на Карте/i);
  assert.match(buttonsFollow, /только нажать Вперёд/i);
  assert.match(buttonsFollow, /без наушников/i);
});

test("battle-royale-navigation-face clearly explains auto-guidance in TDM, tutorial no-target, and enabled states", async () => {
  const { setup: setupNavFace } = await import("../public/client/plugins/battle-royale-navigation-face.js");
  const old = {
    document: globalThis.document,
    window: globalThis.window,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  const faceButton = {
    dataset: { navigationAction: "face" },
    attrs: {},
    listeners: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(type, fn) { this.listeners[type] = fn; },
  };
  globalThis.document = {
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === "[data-navigation-action]" ? [faceButton] : []),
  };
  globalThis.window = { addEventListener() {} };
  globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };

  try {
    const events = new EventBus();
    const spoken = [];
    const services = new Map([
      ["input", { sample: () => ({}) }],
      ["network", { connected: true, tutorial: true, playerId: "p1" }],
      ["audio", { resume: () => Promise.resolve() }],
      ["speech", { say: (text) => spoken.push(text) }],
    ]);
    const ctx = {
      events,
      services: {
        get: (k) => services.get(k),
        has: (k) => services.has(k),
        provide: (k, v) => services.set(k, v),
      },
    };
    await setupNavFace(ctx);

    // 1. Clicking Auto-guidance during TDM tutorial must explain clearly instead of staying silent or timing out
    events.emit("game:snapshot", { mode: "tdm" });
    faceButton.listeners.click({ preventDefault() {} });
    assert.match(spoken.at(-1), /выбираете точку на Карте/i);
    assert.match(spoken.at(-1), /нажать Вперёд/i);

    // 2. In BR tutorial with no target selected, must speak clearly even while network.tutorial === true
    events.emit("game:snapshot", { mode: "battle-royale", navigationGuidance: { enabled: false } });
    events.emit("game:event", {
      event: "navigation:face-unavailable",
      payload: { entityId: "p1", reason: "no-target" },
    });
    assert.match(spoken.at(-1), /Сначала выберите точку на Карте/i);
    assert.match(spoken.at(-1), /нажать Вперёд/i);

    // 3. When enabled on a target, tells player they only need to press Forward
    events.emit("game:event", {
      event: "navigation:guidance-enabled",
      payload: { entityId: "p1", targetName: "Ящик" },
    });
    assert.match(spoken.at(-1), /Автоведение включено к цели: Ящик/i);
    assert.match(spoken.at(-1), /Вперёд/i);
  } finally {
    globalThis.document = old.document;
    globalThis.window = old.window;
    globalThis.requestAnimationFrame = old.requestAnimationFrame;
  }
});

test("gamepad Share/View and Options do not suffer same-frame open-then-close race when menus service is registered", async () => {
  const { setup: setupGamepadInput } = await import("../public/client/plugins/gamepad-input.js");
  const old = {
    document: globalThis.document,
    window: globalThis.window,
    navigator: globalThis.navigator,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };

  let pressedBtn = -1;
  const makeGamepad = () => ({
    index: 0,
    connected: true,
    mapping: "standard",
    id: "DualSense Wireless Controller",
    axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 16 }, (_, idx) => ({
      pressed: idx === pressedBtn,
      value: idx === pressedBtn ? 1 : 0,
    })),
  });

  const rafQueue = [];
  globalThis.document = {
    hidden: false,
    hasFocus: () => true,
    getElementById: () => null,
    querySelectorAll: () => [],
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = (cb) => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  globalThis.cancelAnimationFrame = () => {};
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: { getGamepads: () => [makeGamepad()] },
  });

  try {
    const events = new EventBus();
    const virtualActions = [];
    let menusOpen = false;
    let menuScreen = "closed";
    const inputService = {
      sample: () => ({}),
      triggerVirtualAction(action) {
        virtualActions.push(action);
        if (action === "map") {
          menusOpen = !menusOpen;
          menuScreen = menusOpen ? "map" : "closed";
        } else if (action === "menu") {
          menusOpen = !menusOpen;
          menuScreen = menusOpen ? "root" : "closed";
        }
      },
    };
    const menusService = {
      get open() { return menusOpen; },
      get screen() { return menuScreen; },
      openMap() { menusOpen = true; menuScreen = "map"; },
      openRoot() { menusOpen = true; menuScreen = "root"; },
      close() { menusOpen = false; menuScreen = "closed"; },
    };
    const services = new Map([
      ["input", inputService],
      ["menus", menusService],
    ]);
    const ctx = {
      events,
      services: {
        get: (k) => services.get(k),
        has: (k) => services.has(k),
        provide: (k, v) => services.set(k, v),
      },
    };

    await setupGamepadInput(ctx);

    // Simulate Share/View (button 8) pressed on a frame where gamepad-input polls BEFORE accessible-menus:
    pressedBtn = 8;
    const frameCallbacks = rafQueue.splice(0, rafQueue.length);
    for (const cb of frameCallbacks) cb();
    // gamepad-input must NOT have fired virtual "map" because accessible-menus owns button 8
    assert.deepEqual(virtualActions, []);
    // accessible-menus polls right after and opens Map cleanly (stays open!)
    menusService.openMap();
    assert.equal(menusService.open, true);
    assert.equal(menusService.screen, "map");

    // While Map is open, pressing Cross (button 0) or D-Pad Down (13) must NOT leak gameplay inputs
    pressedBtn = 13;
    const nextCallbacks = rafQueue.splice(0, rafQueue.length);
    for (const cb of nextCallbacks) cb();
    pressedBtn = -1;
    const releaseCallbacks = rafQueue.splice(0, rafQueue.length);
    for (const cb of releaseCallbacks) cb();
    const sampled = inputService.sample();
    assert.equal(Boolean(sampled.navigationTogglePressed), false);
    assert.equal(Boolean(sampled.parachutePressed), false);
  } finally {
    globalThis.document = old.document;
    globalThis.window = old.window;
    globalThis.requestAnimationFrame = old.requestAnimationFrame;
    globalThis.cancelAnimationFrame = old.cancelAnimationFrame;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: old.navigator,
    });
  }
});


