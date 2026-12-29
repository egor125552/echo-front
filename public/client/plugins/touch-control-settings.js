export const manifest = {
  id: "touch-control-settings",
  requires: [],
};

export const TOUCH_MODE_KEY = "echo-front.touch-control-mode";
export const DEFAULT_TOUCH_MODE = "buttons";

export function normalizeTouchMode(value) {
  return value === "gestures" || value === "visual" ? value : "buttons";
}

export async function setup(ctx) {
  const picker = document.querySelector("#touch-control-mode");
  const hint = document.querySelector("#touch-mode-status");
  let saved;
  try { saved = localStorage.getItem(TOUCH_MODE_KEY); } catch { saved = null; }
  let mode = normalizeTouchMode(saved);

  function sync() {
    if (picker) picker.value = mode;
    document.documentElement.dataset.touchMode = mode;
    if (hint) hint.textContent = mode === "visual"
      ? "Сенсорный бой в 3D. Стик слева, обзор свайпом, огонь с удержанием. Для VoiceOver выберите Кнопки."
      : mode === "buttons"
      ? "Кнопки включены. Со скринридером (VoiceOver, TalkBack, NVDA и др.) активация кнопки включает и выключает движение. Прокрутка страницы работает как обычно."
      : "Жесты включены. Обязательно выключите VoiceOver, TalkBack или другой сенсорный скринридер, потому что скринридер перехватывает касания двумя и тремя пальцами (перезарядку, огонь и другие жесты). Если играете со скринридером, выберите режим Кнопки.";
  }

  function setMode(value) {
    const next = normalizeTouchMode(value);
    if (next === mode) return;
    mode = next;
    try { localStorage.setItem(TOUCH_MODE_KEY, mode); } catch {}
    sync();
    ctx.events.emit("touch-control:mode-changed", { mode });
  }

  picker?.addEventListener("change", () => setMode(picker.value));
  ctx.services.provide("touch-control-settings", {
    get mode() { return mode; },
    setMode,
  });
  sync();
}
