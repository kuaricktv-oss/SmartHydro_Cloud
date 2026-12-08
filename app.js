const PPM_MULT = 700;

/* Service Worker Registration */
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

/* Auto-remove Netlify floating badge/popups */
function scrubInjectedPopups() {
  const keep = new Set([
    document.getElementById("toastBox"),
    document.getElementById("loginOverlay"),
    document.getElementById("appWrap"),
    document.getElementById("bottomNav")
  ]);
  Array.from(document.body.children).forEach((el) => {
    if (keep.has(el) || el.tagName === "SCRIPT") return;
    const txt = (el.textContent || "").toLowerCase();
    const idCls = `${el.id || ""} ${el.className || ""}`.toLowerCase();
    if (txt.includes("powered by netlify") || idCls.includes("netlify") || el.tagName === "IFRAME") {
      el.remove();
    }
  });
}
scrubInjectedPopups();
new MutationObserver(scrubInjectedPopups).observe(document.body, { childList: true, subtree: false });

/* Firebase Init */
const cfg = window.SMARTHYDRO_CONFIG || {};
firebase.initializeApp({
  apiKey: cfg.FIREBASE_API_KEY,
  databaseURL: cfg.FIREBASE_URL,
  authDomain: cfg.AUTH_DOMAIN
});
const auth = firebase.auth();
const db = firebase.database();

let mutePopups = localStorage.getItem("hs_mute_popups") === "1";
let firstLoad = true;
let activeTab = "dash";
let currentDeviceId = null;
let activeRef = null;
let lastData = null;
let lastUptime = null;
let lastBeatAt = 0;
let lastLocked = false;
let tapSeq = 0;
let lastTapAt = 0;
let cachedBatches = [];
let histPH = [], histEC = [], histTemp = [], histHum = [];

function syncMuteUI() {
  const b = document.getElementById("btnMutePopups");
  const i = document.getElementById("muteIcon");
  if (b) b.classList.toggle("muted", mutePopups);
  if (i) i.innerText = mutePopups ? "🔕" : "🔔";
}
syncMuteUI();

function toggleMutePopups() {
  mutePopups = !mutePopups;
  localStorage.setItem("hs_mute_popups", mutePopups ? "1" : "0");
  syncMuteUI();
}

function showToast(msg, type = "ok", isUser = true) {
  if (!isUser || mutePopups) return;
  const box = document.getElementById("toastBox");
  if (!box) return;
  box.innerHTML = "";
  const el = document.createElement("div");
  el.className = "toast" + (type === "warn" ? " warn" : type === "err" ? " err" : "");
  el.innerText = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

/* Default Date/Time for Crop Batch */
(function () {
  const n = new Date();
  const d = document.getElementById("bDate");
  const t = document.getElementById("bTime");
  if (d && !d.value) d.value = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}-${String(n.getDate()).padStart(2, "0")}`;
  if (t && !t.value) t.value = `${String(n.getHours()).padStart(2, "0")}:${String(n.getMinutes()).padStart(2, "0")}`;
})();

function fmtFullDate(u, wt) {
  const d = new Date(u * 1000);
  const o = { year: "numeric", month: "short", day: "2-digit" };
  if (wt) { o.hour = "2-digit"; o.minute = "2-digit"; o.hour12 = true; }
  return d.toLocaleString("en-US", o);
}

function fmtUptime(s) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `Uptime ${h}h ${m}m →` : `Uptime ${m}m ${s % 60}s →`;
}

function switchTab(id) {
  activeTab = id;
  document.querySelectorAll(".page").forEach((p) => p.classList.remove("active"));
  document.querySelectorAll(".nav-tab").forEach((n) => n.classList.remove("active"));
  const pg = document.getElementById("page-" + id);
  const nv = document.getElementById("nav-" + id);
  if (pg) pg.classList.add("active");
  if (nv) nv.classList.add("active");
  window.scrollTo({ top: 0, behavior: "smooth" });
  if (id === "dash") setTimeout(drawChart, 50);
}

function setBtn(id, on, lk) {
  const e = document.getElementById(id);
  if (!e) return;
  e.classList.toggle("on", !!on);
  e.classList.toggle("locked", !!lk && !on);
}

/* Smooth 4-Line Telemetry Chart (Exact v11.1 Canvas) */
function drawSmoothWave(ctx, arr, col, w, h) {
  if (arr.length < 2) return;
  ctx.save();
  ctx.strokeStyle = col;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  const pL = 32, pR = 12, pT = 16, pB = 16;
  const pW = Math.max(10, w - pL - pR);
  const pH = Math.max(10, h - pT - pB);
  const sX = pW / Math.max(1, arr.length - 1);
  for (let i = 0; i < arr.length; i++) {
    const x = pL + i * sX;
    const y = pT + pH - (Math.min(100, Math.max(0, arr[i])) / 100) * pH;
    if (i === 0) ctx.moveTo(x, y);
    else {
      const px = pL + (i - 1) * sX;
      const py = pT + pH - (Math.min(100, Math.max(0, arr[i - 1])) / 100) * pH;
      const cx = (px + x) / 2;
      ctx.bezierCurveTo(cx, py, cx, y, x, y);
    }
  }
  ctx.stroke();
  ctx.restore();
}

function drawChart() {
  const c = document.getElementById("trendCanvas");
  if (!c) return;
  const r = c.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  const tW = Math.round(r.width * dpr);
  const tH = Math.round(r.height * dpr);
  if (c.width !== tW || c.height !== tH) { c.width = tW; c.height = tH; }
  const ctx = c.getContext("2d");
  ctx.save();
  ctx.scale(dpr, dpr);
  const w = r.width, h = r.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#94a3b8";
  ctx.font = "600 10px sans-serif";
  const lbs = ["100%", "50%", "0%"];
  const pT = 16, pB = 16, pH = Math.max(10, h - pT - pB);
  for (let g = 0; g < 3; g++) {
    const gy = pT + g * (pH / 2);
    ctx.fillText(lbs[g], 4, gy + 3);
    ctx.strokeStyle = "rgba(148,163,184,.15)";
    ctx.beginPath();
    ctx.moveTo(32, gy);
    ctx.lineTo(w - 10, gy);
    ctx.stroke();
  }
  drawSmoothWave(ctx, histPH, "#38bdf8", w, h);
  drawSmoothWave(ctx, histEC, "#4ade80", w, h);
  drawSmoothWave(ctx, histTemp, "#f59e0b", w, h);
  drawSmoothWave(ctx, histHum, "#a855f7", w, h);
  ctx.restore();
}
window.addEventListener("resize", drawChart);

/* Firebase Auth Login / Logout */
async function doLogin() {
  const email = document.getElementById("lUser").value.trim();
  const pass = document.getElementById("lPass").value;
  const errEl = document.getElementById("loginErr");
  const btn = document.getElementById("loginBtn");
  if (!email || !pass) {
    errEl.innerText = "Enter Firebase email and password.";
    return;
  }
  errEl.innerText = "";
  btn.disabled = true;
  btn.innerText = "Signing in...";
  try {
    await auth.signInWithEmailAndPassword(email, pass);
    showToast("🔓 Welcome back!");
  } catch (err) {
    errEl.innerText = err.message;
    showToast("❌ Login Failed", "err");
  } finally {
    btn.disabled = false;
    btn.innerText = "Unlock Smart System";
  }
}

function lockSession() {
  detachDevice();
  auth.signOut();
  document.getElementById("lPass").value = "";
  document.getElementById("loginOverlay").style.display = "flex";
}

/* Send Command to ESP32 via Firebase /SmartHydro/devices/{id}/cmd */
async function sendCmd(payload, okMsg) {
  if (!currentDeviceId) {
    showToast("⚠️ No greenhouse selected", "warn");
    return false;
  }
  try {
    await db.ref(`SmartHydro/devices/${currentDeviceId}/cmd`).update(payload);
    if (okMsg) showToast(okMsg);
    return true;
  } catch (err) {
    showToast("❌ Cloud Error: " + err.message, "err");
    return false;
  }
}
