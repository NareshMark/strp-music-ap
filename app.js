/**
 * Senthamizh RE-RISE — FiveM Circular Ring HUD Controller
 * Supports:
 *  - PC samp-cef (window.cef)
 *  - PC Electron Overlay (window.overlayAPI)
 *  - Android WebView (window.SAMPBridge + window.onSAMP)
 */
const $ = (id) => document.getElementById(id);
const clamp = (v, min = 0, max = 100) => Math.max(min, Math.min(max, Number(v) || 0));
const CIRCUMFERENCE = 2 * Math.PI * 18; // r = 18
const MAX_SPEED_KMH = 240;

let authMode = "login";

function setRing(id, percent) {
  const el = $(id);
  if (!el) return;
  const pct = clamp(percent);
  const offset = CIRCUMFERENCE * (1 - pct / 100);
  el.style.strokeDasharray = String(CIRCUMFERENCE);
  el.style.strokeDashoffset = String(offset);
}

function setMicState(speaking) {
  const ring = $("ring-mic");
  const wrap = $("wrap-mic");
  if (!ring || !wrap) return;
  ring.classList.toggle("mic-active", Boolean(speaking));
  ring.classList.toggle("mic-idle", !speaking);
  wrap.classList.toggle("speaking", Boolean(speaking));
}

function setSeatbeltState(on) {
  const wrap = $("wrap-seatbelt");
  if (!wrap) return;
  wrap.classList.toggle("belt-on", Boolean(on));
  wrap.classList.toggle("belt-off", !on);
}

function setVehicleVisible(inVehicle) {
  $("wrap-seatbelt").classList.toggle("hidden-pop", !inVehicle);
  $("wrap-fuel").classList.toggle("hidden-pop", !inVehicle);
  $("wrap-speed").classList.toggle("hidden-pop", !inVehicle);
}

function emitToGame(event, payload = {}) {
  const json = JSON.stringify(payload);
  if (typeof window.overlayAPI !== "undefined" && typeof window.overlayAPI.sendEvent === "function") {
    window.overlayAPI.sendEvent(event, payload);
  }
  if (typeof window.cef !== "undefined" && typeof window.cef.emit === "function") {
    window.cef.emit(event, json);
  }
  if (typeof window.SAMPBridge !== "undefined" && typeof window.SAMPBridge.sendEvent === "function") {
    window.SAMPBridge.sendEvent(event, json);
  }
}

function handleEvent(event, data) {
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch (_) { data = {}; }
  }
  data = data || {};

  switch (event) {
    case "auth:show":
      authMode = data.mode === "register" ? "register" : "login";
      $("auth-title").textContent = authMode === "register" ? "Create Account" : "Welcome Back";
      $("auth-subtitle").textContent =
        authMode === "register"
          ? "Register to start your Senthamizh RE-RISE journey"
          : "Sign in to Senthamizh RE-RISE Roleplay";
      $("auth-submit").textContent = authMode === "register" ? "REGISTER" : "LOGIN";
      $("auth-user").value = data.username || "Player_Name";
      $("auth-pass").value = "";
      $("auth-error").textContent = "";
      $("auth-screen").classList.remove("hidden");
      break;

    case "auth:hide":
      $("auth-screen").classList.add("hidden");
      break;

    case "auth:error":
      $("auth-error").textContent = data.message || "Invalid password.";
      break;

    case "hud:show":
      $("hud").classList.remove("hidden");
      $("server-logo").classList.remove("hidden");
      break;

    case "hud:hide":
      $("hud").classList.add("hidden");
      $("server-logo").classList.add("hidden");
      break;

    case "hud:update": {
      $("hud-id").textContent = data.playerid ?? 0;

      const hp = clamp(data.health);
      const ap = clamp(data.armour);
      const eat = clamp(data.eat ?? 100);
      const drink = clamp(data.drink ?? 100);

      setRing("ring-hp", hp);
      setRing("ring-ap", ap);
      // Armour auto-hides when 0 and smoothly pops in between Health & Hunger when > 0
      $("wrap-ap").classList.toggle("hidden-pop", ap <= 0);

      setRing("ring-eat", eat);
      setRing("ring-drink", drink);

      if (typeof data.mic !== "undefined") {
        setMicState(Boolean(data.mic));
      }
      break;
    }

    case "mic:state":
      setMicState(Boolean(data.active ?? data.speaking));
      break;

    case "speedo:show":
      setVehicleVisible(true);
      break;

    case "speedo:hide":
      setVehicleVisible(false);
      break;

    case "speedo:update": {
      const speed = Math.max(0, Math.round(data.speed || 0));
      const fuel = clamp(data.fuel ?? 100);
      $("spd-value").textContent = String(speed);
      setRing("ring-speed", (speed / MAX_SPEED_KMH) * 100);
      setRing("ring-fuel", fuel);
      setSeatbeltState(Boolean(data.belt));
      break;
    }
  }
}

// Android hook
window.onSAMP = handleEvent;

// PC Electron Transparent Overlay hook
if (typeof window.overlayAPI !== "undefined" && typeof window.overlayAPI.onEvent === "function") {
  window.overlayAPI.onEvent((ev, payload) => handleEvent(ev, payload));
}

// PC samp-cef hooks
if (typeof window.cef !== "undefined" && typeof window.cef.on === "function") {
  [
    "auth:show", "auth:hide", "auth:error",
    "hud:show", "hud:hide", "hud:update",
    "mic:state",
    "speedo:show", "speedo:hide", "speedo:update",
  ].forEach((ev) => {
    window.cef.on(ev, (payload) => handleEvent(ev, payload));
  });
}

// Form submission
$("auth-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const password = $("auth-pass").value;
  if (!password || password.length < 4) {
    $("auth-error").textContent = "Password must be at least 4 characters.";
    return;
  }
  emitToGame("auth:submit", { mode: authMode, username: $("auth-user").value, password });
});

// Browser preview mode (never runs inside real game!)
const isInGame =
  typeof window.cef !== "undefined" ||
  typeof window.SAMPBridge !== "undefined" ||
  typeof window.overlayAPI !== "undefined";

if (location.search.includes("preview=") || !isInGame) {
  document.body.style.background = "linear-gradient(135deg, #2b3445 0%, #141922 60%, #0a0d12 100%)";

  let sim = { playerid: 376, health: 92, armour: 0, eat: 75, drink: 68, mic: false, inVeh: true, belt: false, speed: 196, fuel: 82 };

  const applySim = () => {
    handleEvent("auth:hide");
    handleEvent("hud:show");
    handleEvent("hud:update", sim);
    if (sim.inVeh) {
      handleEvent("speedo:show");
      handleEvent("speedo:update", { speed: sim.speed, fuel: sim.fuel, belt: sim.belt });
    } else {
      handleEvent("speedo:hide");
    }
  };

  const bar = document.createElement("div");
  bar.style.cssText = "position:fixed;top:14px;left:14px;z-index:9999;display:flex;gap:6px;flex-wrap:wrap;";
  const makeBtn = (label, onClick) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.style.cssText = "padding:6px 12px;border-radius:8px;border:1px solid rgba(255,107,0,0.5);background:rgba(12,15,20,0.92);color:#F5F7FA;font-size:11px;font-weight:700;cursor:pointer;";
    b.onclick = onClick;
    bar.appendChild(b);
  };

  makeBtn("Toggle Armour", () => { sim.armour = sim.armour > 0 ? 0 : 85; applySim(); });
  makeBtn("Toggle Mic", () => { sim.mic = !sim.mic; applySim(); });
  makeBtn("Toggle Vehicle", () => { sim.inVeh = !sim.inVeh; applySim(); });
  makeBtn("Toggle Seatbelt", () => { sim.inVeh = true; sim.belt = !sim.belt; applySim(); });
  makeBtn("Login Screen", () => { handleEvent("hud:hide"); handleEvent("auth:show", { mode: "login", username: "Petta_Mark" }); });
  makeBtn("HUD", applySim);
  document.body.appendChild(bar);

  applySim();
}
