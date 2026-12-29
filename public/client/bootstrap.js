import { ClientPluginHost } from "./core/plugin-host.js";
import { echoFrontClientPreset } from "./presets/echo-front.js";

const ERROR_HISTORY_LIMIT = 20;

function errorMessage(error) {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  try { return JSON.stringify(error); } catch { return String(error ?? "Неизвестная ошибка"); }
}

function detailText(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string") return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

function installErrorDialog() {
  let dialog = document.querySelector("#runtime-error-dialog");
  if (dialog) return dialog;

  dialog = document.createElement("dialog");
  dialog.id = "runtime-error-dialog";
  dialog.setAttribute("aria-labelledby", "runtime-error-title");
  dialog.setAttribute("aria-describedby", "runtime-error-summary");
  dialog.innerHTML = `
    <section>
      <h2 id="runtime-error-title" tabindex="-1">Ошибка</h2>
      <p id="runtime-error-summary" role="alert" aria-live="assertive" aria-atomic="true"></p>
      <label for="runtime-error-text">Текст ошибки</label>
      <textarea id="runtime-error-text" rows="10" readonly spellcheck="false"></textarea>
      <p id="runtime-error-copy-status" role="status" aria-live="polite"></p>
      <details>
        <summary>История ошибок</summary>
        <ol id="runtime-error-history"></ol>
      </details>
      <div>
        <button id="runtime-error-copy" type="button">Скопировать текст ошибки</button>
        <button id="runtime-error-ok" type="button">ОК</button>
      </div>
    </section>
  `;
  document.body.append(dialog);
  return dialog;
}

const errorDialog = installErrorDialog();
const errorHeading = errorDialog.querySelector("#runtime-error-title");
const errorSummary = errorDialog.querySelector("#runtime-error-summary");
const errorTextArea = errorDialog.querySelector("#runtime-error-text");
const errorCopyStatus = errorDialog.querySelector("#runtime-error-copy-status");
const errorHistory = errorDialog.querySelector("#runtime-error-history");
const errorCopyButton = errorDialog.querySelector("#runtime-error-copy");
const errorOkButton = errorDialog.querySelector("#runtime-error-ok");

let lastErrorReport = "";
let focusBeforeError = null;

function closeErrorDialog() {
  if (typeof errorDialog.close === "function" && errorDialog.open) errorDialog.close();
  else errorDialog.removeAttribute("open");
  const previous = focusBeforeError;
  focusBeforeError = null;
  if (previous && typeof previous.focus === "function" && previous.isConnected) {
    try { previous.focus({ preventScroll: true }); } catch { previous.focus(); }
  }
}

async function copyCurrentError() {
  if (!lastErrorReport) return;
  let copied = false;
  try {
    await navigator.clipboard.writeText(lastErrorReport);
    copied = true;
  } catch {
    const helper = document.createElement("textarea");
    helper.value = lastErrorReport;
    helper.setAttribute("readonly", "");
    helper.style.position = "fixed";
    helper.style.left = "-9999px";
    document.body.append(helper);
    helper.select();
    try { copied = document.execCommand("copy"); } catch {}
    helper.remove();
  }
  if (errorCopyStatus) {
    errorCopyStatus.textContent = copied
      ? "Текст ошибки скопирован"
      : "Не удалось скопировать автоматически. Текст ошибки доступен в поле выше.";
  }
}

errorCopyButton?.addEventListener("click", copyCurrentError);
errorOkButton?.addEventListener("click", closeErrorDialog);
errorDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  closeErrorDialog();
});

function buildErrorReport(title, error, details = {}) {
  const message = errorMessage(error);
  const detailEntries = Object.entries(details)
    .map(([key, value]) => [key, detailText(value)])
    .filter(([, value]) => value !== null);
  const lines = [
    `Время: ${new Date().toISOString()}`,
    `Ошибка: ${title}`,
    `Сообщение: ${message}`,
  ];
  if (detailEntries.length) {
    lines.push("Подробности:");
    for (const [key, value] of detailEntries) lines.push(`${key}: ${value}`);
  }
  if (error instanceof Error && error.stack) lines.push("Стек:", error.stack);
  return { message, text: lines.join("\n") };
}

function reportError(title, error, details = {}) {
  const report = buildErrorReport(title, error, details);
  lastErrorReport = report.text;

  if (errorSummary) errorSummary.textContent = `${title}. ${report.message}`;
  if (errorTextArea) errorTextArea.value = report.text;
  if (errorCopyStatus) errorCopyStatus.textContent = "";

  if (errorHistory) {
    const item = document.createElement("li");
    item.textContent = `${new Date().toLocaleTimeString("ru-RU")} — ${title}: ${report.message}`;
    errorHistory.prepend(item);
    while (errorHistory.children.length > ERROR_HISTORY_LIMIT) errorHistory.lastElementChild?.remove();
  }

  const connection = document.querySelector("#connection-status");
  if (connection) connection.textContent = `Ошибка: ${report.message}`;

  const wasOpen = Boolean(errorDialog.open || errorDialog.hasAttribute("open"));
  if (!wasOpen) {
    focusBeforeError = document.activeElement;
    if (typeof errorDialog.showModal === "function") {
      try { errorDialog.showModal(); } catch { errorDialog.setAttribute("open", ""); }
    } else {
      errorDialog.setAttribute("open", "");
      errorDialog.setAttribute("aria-modal", "true");
    }
    requestAnimationFrame(() => {
      try { errorHeading?.focus({ preventScroll: true }); } catch { errorHeading?.focus(); }
    });
  }

  console.error(`[Echo Front] ${title}`, error, details);
}

window.addEventListener("error", (event) => {
  if (event instanceof ErrorEvent) {
    reportError("Ошибка клиента", event.error ?? event.message ?? "JavaScript error", {
      file: event.filename ? event.filename.split("/").at(-1) : null,
      line: event.lineno || null,
      column: event.colno || null,
    });
    return;
  }

  const target = event.target;
  const resource = target?.currentSrc || target?.src || target?.href || null;
  reportError("Ошибка загрузки ресурса", resource ? `Не удалось загрузить ${resource}` : "Resource load failed", {
    tag: target?.tagName ?? null,
    resource,
  });
}, true);

window.addEventListener("unhandledrejection", (event) => {
  reportError("Необработанная ошибка клиента", event.reason ?? "Promise rejection");
});

window.addEventListener("securitypolicyviolation", (event) => {
  reportError("Ошибка политики безопасности", event.violatedDirective || "Security policy violation", {
    blockedURI: event.blockedURI || null,
    sourceFile: event.sourceFile || null,
    line: event.lineNumber || null,
    column: event.columnNumber || null,
  });
});

window.addEventListener("offline", () => {
  reportError("Нет подключения к сети", "Браузер перешёл в автономный режим", { phase: "browser-offline" });
});

let host;
try {
  host = await new ClientPluginHost(echoFrontClientPreset).start();
} catch (error) {
  reportError("Не удалось загрузить игровой клиент", error, { phase: "client-startup" });
  throw error;
}

const tutorialButton = document.querySelector("#tutorial-button");
const playButton = document.querySelector("#play-button");
const battleRoyaleButton = document.querySelector("#battle-royale-button");
const newMatchButton = document.querySelector("#new-match-button");
const gestureNewMatchButton = document.querySelector("#gesture-new-match");
const gamePanel = document.querySelector("#game-panel");
const connection = document.querySelector("#connection-status");
const modeValue = document.querySelector("#mode-value");
const firstRunRecommendation = document.querySelector("#first-run-recommendation");
const startupStatus = document.querySelector("#startup-status");
const modsButton = document.querySelector("#mods-switch");
const startButtons = [modsButton, tutorialButton, playButton, battleRoyaleButton].filter(Boolean);
const FIRST_RUN_SEEN_KEY = "echo-front.first-run-seen-v1";

function firstRunSeen() {
  try { return localStorage.getItem(FIRST_RUN_SEEN_KEY) === "true"; }
  catch { return false; }
}

function markFirstRunSeen() {
  try { localStorage.setItem(FIRST_RUN_SEEN_KEY, "true"); } catch {}
}

function showFirstRunRecommendation() {
  if (!firstRunRecommendation || firstRunSeen()) return;
  const text = "Рекомендуется сначала пройти обучение. Оно по шагам объяснит движение, звуки, стрельбу, попадания, восстановление и основные правила режимов.";
  firstRunRecommendation.hidden = false;
  firstRunRecommendation.textContent = text;
  tutorialButton?.setAttribute("aria-label", "Обучение. Рекомендуется новым игрокам");
  markFirstRunSeen();
}

showFirstRunRecommendation();
setButtonsDisabled(false);

let diagnosisPromise = null;
let lastNetworkFailure = null;

function setButtonsDisabled(value) {
  for (const button of startButtons) button.disabled = Boolean(value);
}

function reportServerError(info = {}, extra = {}) {
  reportError("Ошибка сервера", info.message ?? "Unknown server runtime error", {
    serverName: info.name ?? null,
    serverPhase: info.phase ?? null,
    serverMode: info.mode ?? null,
    serverPlayerId: info.playerId ?? null,
    serverTime: info.at ?? null,
    serverStack: info.stack ?? null,
    ...extra,
  });
}

async function diagnoseServerFailure(mode, room, networkDetails = {}) {
  if (diagnosisPromise) return diagnosisPromise;
  const wantedMode = mode || "tdm";
  const wantedRoom = room || "public";

  diagnosisPromise = (async () => {
    try {
      const exactResponse = await fetch(
        `/api/play-error?${host.services.get("network").mods ? "mods=1&" : ""}room=${encodeURIComponent(wantedRoom)}&mode=${encodeURIComponent(wantedMode)}`,
        { cache: "no-store", headers: { Accept: "application/json" } },
      );
      let exact = null;
      try { exact = await exactResponse.json(); } catch {}
      if (exact?.error) {
        reportServerError(exact.error, {
          diagnosticSource: "current-room",
          networkPhase: networkDetails.phase ?? null,
          socketState: networkDetails.readyState ?? null,
          closeCode: networkDetails.code ?? null,
        });
        return exact;
      }

      const response = await fetch(`/api/runtime-probe?mode=${encodeURIComponent(wantedMode)}`, {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      let data = null;
      try { data = await response.json(); } catch {}
      if (data?.ok) return data;

      reportError("Ошибка серверного runtime", data?.error ?? `Runtime probe HTTP ${response.status || "error"}`, {
        mode: data?.mode ?? wantedMode,
        probePhase: data?.phase ?? null,
        errorName: data?.errorName ?? null,
        serverStack: data?.errorStack ?? null,
        diagnosticSource: "deep-probe",
        networkPhase: networkDetails.phase ?? null,
        socketState: networkDetails.readyState ?? null,
        closeCode: networkDetails.code ?? null,
      });
      return data;
    } catch (error) {
      reportError("Ошибка подключения и диагностики", error, {
        ...networkDetails,
        room: wantedRoom,
        mode: wantedMode,
      });
      return null;
    } finally {
      diagnosisPromise = null;
    }
  })();
  return diagnosisPromise;
}

async function resolveBattleRoyaleRoom({ playerId = null, mods = false, excludeRoom = null } = {}) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 2500) : null;
  try {
    const url = new URL("/api/br-lobby", location.origin);
    if (mods) url.searchParams.set("mods", "1");
    if (playerId) url.searchParams.set("player", playerId);
    if (excludeRoom) url.searchParams.set("exclude", excludeRoom);
    const response = await fetch(url.toString(), {
      cache: "no-store",
      headers: { Accept: "application/json" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (response.ok) {
      const data = await response.json();
      if (typeof data?.room === "string" && data.room.trim()) {
        return data.room.trim();
      }
    }
  } catch {} finally {
    if (timer != null) clearTimeout(timer);
  }
  return excludeRoom && excludeRoom === "public" ? createFreshBattleRoyaleRoom() : "public";
}

async function start(mode, {
  tutorial = false,
  room: explicitRoom = null,
  excludeRoom = null,
  loadingMessage = null,
} = {}) {
  const mods = !tutorial && modsButton?.getAttribute("aria-pressed") === "true";
  setButtonsDisabled(true);
  if (newMatchButton) {
    newMatchButton.hidden = true;
    newMatchButton.disabled = true;
  }
  if (gestureNewMatchButton) {
    gestureNewMatchButton.hidden = true;
    gestureNewMatchButton.disabled = true;
  }
  document.documentElement.dataset.tutorial = tutorial ? "true" : "false";
  const modeLabel = tutorial
    ? "Обучение"
    : mode === "battle-royale"
      ? "Королевская битва"
      : "Командный бой";
  connection.textContent = "Подготовка";
  if (modeValue) modeValue.textContent = modeLabel + (mods ? " с модами" : "");
  gamePanel.hidden = false;
  document.documentElement.dataset.gameActive = "true";
  document.querySelector("#gesture-stage").hidden = false;
  document.querySelector("#gesture-toolbar").hidden = false;

  try {
    const speech = host.services.get("speech");
    // Safari grants speech playback only within a real user action. Speak before
    // the first await, or the original click can lose its WebKit activation.
    const loadingText = (mods ? "Матч с модами. " : "") + (loadingMessage || "Загрузка звуков, пожалуйста подождите");
    if (startupStatus) startupStatus.textContent = loadingText;
    // Begin both WebAudio and speech under this same synchronous button click.
    const audioResume = host.services.get("audio").resume();
    speech?.say?.(loadingText, { interrupt: true });
    await audioResume;
    connection.textContent = loadingText;

    await host.services.get("sound-pack").warmEssential();

    const connectingText = tutorial
      ? "Звуки загружены. Запускаю обучение"
      : mode === "battle-royale"
        ? "Звуки загружены. Подключение к королевской битве"
        : "Звуки загружены. Подключение к командному бою";
    if (startupStatus) startupStatus.textContent = connectingText;
    connection.textContent = connectingText;

    const network = host.services.get("network");
    let room = explicitRoom;
    if (!room) {
      if (tutorial) {
        room = `tutorial-${network.sessionId}`;
      } else if (mode === "battle-royale") {
        room = await resolveBattleRoyaleRoom({
          playerId: network.sessionId, mods,
          excludeRoom,
        });
      } else {
        room = "public";
      }
    }
    host.events.emit("tutorial:requested", { enabled: tutorial });
    network.connect(room, { mode, tutorial, mods });
  } catch (error) {
    reportError("Не удалось запустить игру", error, { mode, tutorial, phase: "game-start" });
    setButtonsDisabled(false);
  }
}

function createFreshBattleRoyaleRoom() {
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 6);
  return `br-${stamp}-${rand}`;
}

function startNewBattleRoyaleMatch() {
  const menus = host.services.has("menus") ? host.services.get("menus") : null;
  menus?.close?.({ announceClose: false });
  const network = host.services.get("network");
  const previousRoom = network?.mode === "battle-royale" ? network.room : null;
  network?.disconnect?.();
  void start("battle-royale", {
    tutorial: false,
    excludeRoom: previousRoom,
    loadingMessage: "Запускаю новый матч королевской битвы",
  });
}

async function checkAudioFromClick() {
  // Both starts happen synchronously under the button's user activation.
  const audio = host.services.get("audio");
  const speech = host.services.get("speech");
  if (startupStatus) startupStatus.textContent = "Проверка звука и голоса";
  let resumed;
  try { resumed = audio.resume(); } catch (error) { resumed = Promise.reject(error); }
  if (!speech.enabled && startupStatus) startupStatus.textContent = "Игровая речь выключена в настройках; проверяю звуковые эффекты";
  speech.say("Звук включён. Проверка игровой озвучки.", { interrupt: true });
  try {
    await resumed;
    await audio.playCentered("/assets/audio/core/pistol-shot.mp3", {
      gain: 0.6, channel: "audio-test", replace: true,
    });
    if (startupStatus) startupStatus.textContent = "Тестовый звук отправлен на воспроизведение";
  } catch (error) {
    reportError("Не удалось воспроизвести тестовый звук", error, { phase: "audio-test" });
  }
}

document.querySelector("#quick-speech-test")?.addEventListener("click", () => { void checkAudioFromClick(); });
document.querySelector("#gesture-speech-test")?.addEventListener("click", () => { void checkAudioFromClick(); });
document.querySelector("#gesture-main-menu")?.addEventListener("click", () => {
  const menus = host.services.has("menus") ? host.services.get("menus") : null;
  if (menus?.openMain) menus.openMain();
  else document.querySelector('[data-accessible-menu="main"]')?.click();
});
document.querySelector("#gesture-squad")?.addEventListener("click", () => {
  const menus = host.services.has("menus") ? host.services.get("menus") : null;
  if (menus?.openSquadMenu) menus.openSquadMenu();
  else document.querySelector('[data-accessible-menu="squad"]')?.click();
});
document.querySelector("#gesture-crouch")?.addEventListener("click", () => {
  host.services.get("input")?.triggerVirtualAction?.("crouch");
});
document.querySelector("#gesture-mine")?.addEventListener("click", () => {
  host.services.get("input")?.triggerVirtualAction?.("mine");
});
document.querySelector("#gesture-nuke")?.addEventListener("click", () => {
  host.services.get("input")?.triggerVirtualAction?.("nuke");
});
document.querySelector("#gesture-electro")?.addEventListener("click", () => {
  host.services.get("input")?.triggerVirtualAction?.("electro-mode");
});
document.querySelector("#gesture-electro-jump")?.addEventListener("click", () => {
  host.services.get("input")?.triggerVirtualAction?.("electro-jump");
});
document.querySelector("#gesture-map")?.addEventListener("click", () => {
  const menus = host.services.has("menus") ? host.services.get("menus") : null;
  if (menus?.openMap) menus.openMap();
  else document.querySelector('[data-accessible-menu="map"]')?.click();
});
document.querySelector("#touch-switch-to-gestures")?.addEventListener("click", () => {
  host.services.get("touch-control-settings").setMode("gestures");
});
document.querySelector("#gesture-buttons-mode")?.addEventListener("click", () => {
  host.services.get("touch-control-settings").setMode("buttons");
  document.querySelector("#touch-control-mode")?.focus();
});

const tutorialSetupDialog = document.querySelector("#tutorial-setup-dialog");
const tutorialSetupTitle = document.querySelector("#tutorial-setup-title");
const tutorialSetupPrompt = document.querySelector("#tutorial-setup-prompt");
const tutorialSetupActions = document.querySelector("#tutorial-setup-actions");

let tutorialSetupOpen = false;
let focusBeforeTutorialSetup = null;

function closeTutorialSetup({ restoreFocus = true } = {}) {
  tutorialSetupOpen = false;
  if (tutorialSetupDialog) {
    if (typeof tutorialSetupDialog.close === "function" && tutorialSetupDialog.open) {
      tutorialSetupDialog.close();
    } else {
      tutorialSetupDialog.removeAttribute("open");
    }
  }
  const previous = focusBeforeTutorialSetup;
  focusBeforeTutorialSetup = null;
  if (restoreFocus && previous && typeof previous.focus === "function" && previous.isConnected) {
    try { previous.focus({ preventScroll: true }); } catch { previous.focus(); }
  }
}

function launchTutorialWithProfile(profile) {
  const controlProfile = host.services.has("control-profile")
    ? host.services.get("control-profile")
    : null;
  controlProfile?.setProfile?.(profile, { syncTouchMode: true, announce: false });
  closeTutorialSetup({ restoreFocus: false });
  void start("tdm", { tutorial: true });
}

function renderTutorialSetupStep(step = "root", { speak = true } = {}) {
  if (!tutorialSetupDialog || !tutorialSetupPrompt || !tutorialSetupActions) {
    void start("tdm", { tutorial: true });
    return;
  }

  const controlProfile = host.services.has("control-profile")
    ? host.services.get("control-profile")
    : null;
  const speech = host.services.get("speech");
  const detectedPad = controlProfile?.detectedGamepad ?? null;

  let prompt = "";
  let buttons = [];

  if (step === "gamepad-confirm" && detectedPad) {
    prompt = detectedPad.isPlayStation
      ? "Добро пожаловать в обучение. Похоже, у вас подключён джойстик от PlayStation, верно? Хотите играть с ним? Вы всегда сможете сменить управление в настройках."
      : "Добро пожаловать в обучение. Похоже, у вас подключён геймпад, верно? Хотите играть с ним? Вы всегда сможете сменить управление в настройках.";
    buttons = [
      {
        label: detectedPad.isPlayStation
          ? "Да, играть с джойстиком PlayStation"
          : "Да, играть с геймпадом",
        primary: true,
        onClick: () => launchTutorialWithProfile(detectedPad.kind),
      },
      ...(detectedPad.isPlayStation
        ? [{
            label: "Нет, это обычный геймпад",
            onClick: () => launchTutorialWithProfile("gamepad-standard"),
          }]
        : [{
            label: "Это джойстик от PlayStation",
            onClick: () => launchTutorialWithProfile("gamepad-playstation"),
          }]),
      {
        label: "Выбрать другой способ управления",
        onClick: () => renderTutorialSetupStep("choose-method"),
      },
      {
        label: "Отмена",
        onClick: () => closeTutorialSetup(),
      },
    ];
  } else if (step === "screen-reader") {
    prompt = "Вы используете скринридер (NVDA, JAWS, VoiceOver, TalkBack и др.). Как вы будете управлять в игре: с клавиатуры, экранными кнопками на сенсорном экране или на геймпаде?";
    buttons = [
      {
        label: "С клавиатуры",
        primary: true,
        onClick: () => launchTutorialWithProfile("keyboard"),
      },
      {
        label: "Экранными кнопками (сенсорный экран)",
        onClick: () => launchTutorialWithProfile("touch-buttons"),
      },
      {
        label: "На геймпаде",
        onClick: () => renderTutorialSetupStep("gamepad-type"),
      },
      {
        label: "Назад",
        onClick: () => renderTutorialSetupStep("choose-method"),
      },
    ];
  } else if (step === "gestures-warning") {
    prompt = "Важно: если вы играете жестами на весь экран, обязательно выключите VoiceOver, TalkBack или другой сенсорный скринридер, потому что скринридер перехватывает касания одним, двумя и тремя пальцами — например, перезарядку двумя пальцами и огонь тремя. Если вы хотите играть со включённым скринридером, выберите Экранные кнопки.";
    buttons = [
      {
        label: "Выключу скринридер — начать с жестами",
        primary: true,
        onClick: () => launchTutorialWithProfile("touch-gestures"),
      },
      {
        label: "Играть экранными кнопками (со скринридером)",
        onClick: () => launchTutorialWithProfile("touch-buttons"),
      },
      {
        label: "Назад",
        onClick: () => renderTutorialSetupStep("choose-method"),
      },
    ];
  } else if (step === "gamepad-type") {
    prompt = "Какой у вас геймпад? Это джойстик от PlayStation или обычный геймпад?";
    buttons = [
      {
        label: "Джойстик от PlayStation",
        primary: true,
        onClick: () => launchTutorialWithProfile("gamepad-playstation"),
      },
      {
        label: "Обычный геймпад (Xbox и другие)",
        onClick: () => launchTutorialWithProfile("gamepad-standard"),
      },
      {
        label: "Назад",
        onClick: () => renderTutorialSetupStep("choose-method"),
      },
    ];
  } else {
    prompt = "Добро пожаловать в обучение. Выберите, как вам удобнее играть: со скринридером (NVDA, VoiceOver, TalkBack и др.), экранными кнопками, жестами на весь экран (нужно выключить VoiceOver и TalkBack), с клавиатуры или на геймпаде. Способ управления можно поменять в любой момент.";
    buttons = [
      {
        label: "Скринридер (NVDA, VoiceOver, TalkBack и др.)",
        primary: true,
        onClick: () => renderTutorialSetupStep("screen-reader"),
      },
      {
        label: "Экранные кнопки",
        onClick: () => launchTutorialWithProfile("touch-buttons"),
      },
      {
        label: "Жесты на весь экран (выключите VoiceOver / TalkBack)",
        onClick: () => renderTutorialSetupStep("gestures-warning"),
      },
      {
        label: "Клавиатура",
        onClick: () => launchTutorialWithProfile("keyboard"),
      },
      {
        label: "Геймпад",
        onClick: () => renderTutorialSetupStep("gamepad-type"),
      },
      {
        label: "Отмена",
        onClick: () => closeTutorialSetup(),
      },
    ];
  }

  tutorialSetupPrompt.textContent = prompt;
  tutorialSetupActions.textContent = "";
  let firstButton = null;
  for (const item of buttons) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = item.label;
    if (item.primary) btn.className = "primary-action";
    btn.addEventListener("click", item.onClick);
    tutorialSetupActions.append(btn);
    if (!firstButton) firstButton = btn;
  }

  if (speak) {
    speech?.say?.(prompt, { interrupt: true });
  }
  requestAnimationFrame(() => {
    const focusTarget = tutorialSetupTitle ?? firstButton;
    try { focusTarget?.focus({ preventScroll: true }); } catch { focusTarget?.focus(); }
  });
}

function openTutorialSetup() {
  if (!tutorialSetupDialog) {
    void start("tdm", { tutorial: true });
    return;
  }
  // Unlock WebAudio and SpeechSynthesis synchronously under the button click.
  try { void host.services.get("audio")?.resume?.(); } catch {}
  focusBeforeTutorialSetup = document.activeElement;
  tutorialSetupOpen = true;

  if (typeof tutorialSetupDialog.showModal === "function") {
    try {
      if (!tutorialSetupDialog.open) tutorialSetupDialog.showModal();
    } catch {
      tutorialSetupDialog.setAttribute("open", "");
    }
  } else {
    tutorialSetupDialog.setAttribute("open", "");
    tutorialSetupDialog.setAttribute("aria-modal", "true");
  }

  const detectedPad = host.services.has("control-profile")
    ? host.services.get("control-profile").detectedGamepad
    : null;
  renderTutorialSetupStep(detectedPad ? "gamepad-confirm" : "choose-method", { speak: true });
}

tutorialSetupDialog?.addEventListener("cancel", (event) => {
  event.preventDefault();
  closeTutorialSetup();
});

host.events.on("control-profile:gamepad-detected", () => {
  if (!tutorialSetupOpen) return;
  renderTutorialSetupStep("gamepad-confirm", { speak: true });
});

tutorialButton?.addEventListener("click", () => openTutorialSetup());
playButton?.addEventListener("click", () => start("tdm"));
battleRoyaleButton?.addEventListener("click", () => start("battle-royale"));
newMatchButton?.addEventListener("click", () => startNewBattleRoyaleMatch());
gestureNewMatchButton?.addEventListener("click", () => startNewBattleRoyaleMatch());
host.events.on("match:restart-requested", ({ mode = "battle-royale" } = {}) => {
  if (mode === "battle-royale") startNewBattleRoyaleMatch();
});

host.events.on("tutorial:team-section-complete", () => {
  host.services.get("network")?.disconnect?.();
  void start("battle-royale", { tutorial: true });
});

host.events.on("tutorial:battle-royale-section-complete", () => {
  try { localStorage.setItem("echo-front.tutorial-completed-v1", "true"); } catch {}
  host.services.get("network")?.disconnect?.();
  document.documentElement.dataset.tutorial = "false";
  setButtonsDisabled(false);
  if (startupStatus) startupStatus.textContent = "Обучение завершено. Выберите режим игры";
  if (connection) connection.textContent = "Обучение завершено";
  if (modeValue) modeValue.textContent = "Меню";
  const tutorialStatus = document.querySelector("#tutorial-status");
  if (tutorialStatus) {
    tutorialStatus.hidden = true;
    tutorialStatus.textContent = "";
  }
  if (gamePanel) gamePanel.hidden = true;
  document.documentElement.dataset.gameActive = "false";
  document.querySelector("#gesture-stage").hidden = true;
  document.querySelector("#gesture-toolbar").hidden = true;
});

host.events.on("network:server-error", ({ error, room, mode, endpoint } = {}) => {
  reportServerError(error ?? {}, {
    diagnosticSource: "live-websocket",
    room,
    mode,
    endpoint,
  });
});

host.events.on("network:error", (details = {}) => {
  lastNetworkFailure = { ...details };
  if (connection) connection.textContent = "Соединение прервано. Переподключение";
  reportError("Ошибка подключения", details.message ?? "WebSocket connection failed", details);
  diagnoseServerFailure(
    details.mode ?? host.services.get("network").mode,
    details.room ?? host.services.get("network").room,
    details,
  );
});

host.events.on("network:room-redirected", () => {
  lastNetworkFailure = null;
  setButtonsDisabled(true);
  if (connection) connection.textContent = "Матч уже идёт. Открываю новую комнату королевской битвы";
});

host.events.on("network:disconnected", (details = {}) => {
  lastNetworkFailure = { ...(lastNetworkFailure ?? {}), ...details, phase: "close" };
  setButtonsDisabled(Boolean(details.willReconnect));
  if (details.willReconnect && connection) connection.textContent = "Соединение прервано. Переподключение";
  const closeCode = Number(details.code);
  if (closeCode !== 1000 && closeCode !== 4009) {
    reportError("Соединение закрыто с ошибкой", details.reason || `WebSocket закрыт с кодом ${details.code ?? "unknown"}`, {
      ...details,
      phase: "close",
    });
    diagnoseServerFailure(
      details.mode ?? host.services.get("network").mode,
      details.room ?? host.services.get("network").room,
      lastNetworkFailure,
    );
  }
});

host.events.on("network:reconnecting", ({ attempt, delay } = {}) => {
  setButtonsDisabled(true);
  if (connection) connection.textContent = `Повторное подключение, попытка ${attempt ?? "?"}`;
  if (lastNetworkFailure) lastNetworkFailure = { ...lastNetworkFailure, attempt, nextDelayMs: delay };
});

host.events.on("network:reconnected", ({ resumed } = {}) => {
  lastNetworkFailure = null;
  setButtonsDisabled(true);
  if (connection) {
    connection.textContent = resumed
      ? "Соединение восстановлено. Матч продолжен"
      : "Соединение восстановлено";
  }
});

host.events.on("network:welcome", ({ tutorial = false } = {}) => {
  lastNetworkFailure = null;
  setButtonsDisabled(true);
  if (startupStatus) startupStatus.textContent = tutorial ? "Обучение запущено" : "";
});
