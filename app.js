const PPM_MULT = 700;

/* Clear stale Firebase WebSocket failure flag left after switching from offline AP */
try {
  Object.keys(localStorage).forEach((k) => {
    if (k.toLowerCase().includes("previous_websocket_failure")) {
      localStorage.removeItem(k);
    }
  });
} catch (_) {}

/* Service Worker Registration */
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

/* Smart Netlify badge cleaner (removes visible floating widget, protects hidden Firebase iframes) */
function scrubInjectedPopups() {
  const keep = new Set([
    document.getElementById("toastBox"),
    document.getElementById("loginOverlay"),
    document.getElementById("appWrap"),
    document.getElementById("bottomNav")
  ]);
  Array.from(document.body.children).forEach((el) => {
    if (keep.has(el) || el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "LINK") return;

    const txt = (el.textContent || "").toLowerCase();
    const idCls = `${el.id || ""} ${typeof el.className === "string" ? el.className : ""}`.toLowerCase();
    const src = (el.getAttribute && el.getAttribute("src") ? el.getAttribute("src") : "").toLowerCase();

    if (
      src.includes("firebase") ||
      src.includes("firebasedatabase") ||
      src.includes("google") ||
      src.includes("gstatic")
    ) {
      return;
    }

    const cs = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const isVisibleBox =
      cs.display !== "none" &&
      cs.visibility !== "hidden" &&
      cs.opacity !== "0" &&
      rect.width >= 20 &&
      rect.height >= 20;

    if (el.tagName === "IFRAME" && !isVisibleBox) return;

    const isVisibleIframe = el.tagName === "IFRAME" && isVisibleBox;
    const isForeignFixedWidget = cs.position === "fixed" && isVisibleBox;
    const isForeignShadowHost = Boolean(el.shadowRoot);

    if (
      txt.includes("powered by netlify") ||
      idCls.includes("netlify") ||
      src.includes("netlify") ||
      isVisibleIframe ||
      isForeignFixedWidget ||
      isForeignShadowHost
    ) {
      el.remove();
    }
  });
}
scrubInjectedPopups();
new MutationObserver(() => setTimeout(scrubInjectedPopups, 50)).observe(document.body, {
  childList: true,
  subtree: false
});
setInterval(scrubInjectedPopups, 2000);

/* Firebase Init */
const cfg = window.SMARTHYDRO_CONFIG || {};
if (!cfg.FIREBASE_API_KEY || !cfg.FIREBASE_URL) {
  console.error("Missing SMARTHYDRO_CONFIG in config.js");
}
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
let loadingDevices = false;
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

/* Digital Thermometer & Hygrometer Gauge Updater */
function updateClimateGauges(temp, hum, tFanOn, tFanOff) {
  const fill = document.getElementById("tempFill");
  const bulb = document.getElementById("tempBulb");
  const mistLn = document.getElementById("tempMistLine");
  if (fill && bulb) {
    const tC = Math.max(0, Math.min(50, Number(temp) || 0));
    const barH = 6 + (tC / 50) * 66;
    const barY = 84 - barH;
    const tOn = Number(tFanOn ?? 29);
    const tOff = Number(tFanOff ?? 27);
    fill.setAttribute("y", barY.toFixed(1));
    fill.setAttribute("height", barH.toFixed(1));
    const col = tC >= tOn ? "#ef4444" : tC > tOff ? "#f59e0b" : "#22c55e";
    fill.setAttribute("fill", col);
    bulb.setAttribute("fill", col);
    if (mistLn) {
      const mY = 84 - (6 + (Math.max(0, Math.min(50, tOn)) / 50) * 66);
      mistLn.setAttribute("y1", mY.toFixed(1));
      mistLn.setAttribute("y2", mY.toFixed(1));
    }
  }
  const needle = document.getElementById("humNeedle");
  if (needle) {
    const hC = Math.max(0, Math.min(100, Number(hum) || 0));
    const deg = -120 + (hC / 100) * 240;
    needle.setAttribute("transform", `rotate(${deg.toFixed(1)} 70 59)`);
  }
}

/* Smooth 4-Line Telemetry Chart */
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
  currentDeviceId = null;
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
/* Crop Calendar Rendering & Actions */
function inspectBatch(idx) {
  const b = cachedBatches.find((x) => x.id === idx);
  if (!b) return;
  const s = Number(b.sown);
  const now = Math.floor(Date.now() / 1000);
  const days = Math.max(0, Math.floor((now - s) / 86400));
  const pct = Math.min(100, Math.max(4, Math.round((days / 35) * 100)));
  const st = days < 14
    ? `Day ${days}/35 — Seedling (Transplant in ${14 - days}d)`
    : days < 30
    ? `Day ${days}/35 — Grow Box (Harvest in ${30 - days}d)`
    : days <= 35
    ? `Day ${days}/35 — HARVEST WINDOW!`
    : `Day ${days} — Completed`;
  document.getElementById("biTitle").innerText = `🔍 BATCH [${b.code}]`;
  document.getElementById("biCrop").innerText = `${b.code} — ${b.crop}`;
  document.getElementById("biQty").innerText = `${b.qty} pcs`;
  document.getElementById("biSown").innerText = fmtFullDate(s, true);
  document.getElementById("biTrans").innerText = fmtFullDate(s + 1209600, true);
  document.getElementById("biHarv30").innerText = fmtFullDate(s + 2592000, false);
  document.getElementById("biHarv35").innerText = fmtFullDate(s + 3024000, false);
  document.getElementById("biStatus").innerText = st;
  document.getElementById("biProgBar").style.width = pct + "%";
  document.getElementById("batchInspector").style.display = "block";
}

function renderBatches(list) {
  cachedBatches = Array.isArray(list)
    ? list.filter(Boolean)
    : list && typeof list === "object"
    ? Object.values(list).filter(Boolean)
    : [];
  const tb = document.getElementById("batchTbody");
  if (!tb) return;
  if (!cachedBatches.length) {
    tb.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:18px;color:#94a3b8;">No active crop batches logged yet.</td></tr>';
    return;
  }
  let h = "";
  const now = Math.floor(Date.now() / 1000);
  cachedBatches.forEach((b) => {
    const days = Math.max(0, Math.floor((now - Number(b.sown)) / 86400));
    const st = days < 14 ? "Transplant " + (14 - days) + "d" : days < 30 ? "Harvest " + (30 - days) + "d" : "HARVEST NOW";
    const cls = days >= 30 ? "t-badge warn" : "t-badge";
    h += `<tr><td><button type="button" class="code-link" onclick="inspectBatch(${b.id})">🔍 ${b.code}</button></td><td style="font-weight:700;">${b.crop}</td><td class="tnum">${b.qty}</td><td><span class="${cls} tnum">${st}</span></td><td style="text-align:right;"><button type="button" class="del-btn" onclick="delBatch(${b.id})">✕</button></td></tr>`;
  });
  tb.innerHTML = h;
  if (cachedBatches.length && document.getElementById("batchInspector").style.display === "none") {
    inspectBatch(cachedBatches[cachedBatches.length - 1].id);
  }
}

function addBatch() {
  const c = document.getElementById("bCode").value.trim();
  const cr = document.getElementById("bCrop").value.trim();
  const q = parseInt(document.getElementById("bQty").value, 10);
  const dv = document.getElementById("bDate").value;
  const tv = document.getElementById("bTime").value || "08:00";
  if (!c || !cr || !q || !dv) { showToast("⚠️ Complete all batch fields", "warn"); return; }
  const u = Math.floor(new Date(`${dv}T${tv}:00`).getTime() / 1000);
  if (isNaN(u) || u <= 0) { showToast("⚠️ Invalid Date/Time", "err"); return; }
  sendCmd({ addBatch: true, code: c, crop: cr, qty: q, time: u }, "🌱 Seed Batch Queued to ESP32!").then((ok) => {
    if (ok) document.getElementById("bCode").value = "";
  });
}

function delBatch(id) {
  if (!confirm("Remove this batch?")) return;
  document.getElementById("batchInspector").style.display = "none";
  sendCmd({ delBatch: id }, "🗑️ Batch removal sent to ESP32");
}

/* Live Connection Indicator */
function updateConnIndicator() {
  const wDot = document.getElementById("connDot");
  const isLive = lastBeatAt && (Date.now() - lastBeatAt) / 1000 < 35;
  if (wDot) {
    wDot.style.background = isLive ? "#4ade80" : "#fbbf24";
    wDot.style.boxShadow = isLive ? "0 0 8px #4ade80" : "0 0 8px #fbbf24";
  }
  const wb = document.getElementById("wifiStatBadge");
  if (wb && lastData) {
    wb.innerText = isLive ? "CLOUD LIVE" : "SYNCING";
    wb.className = isLive ? "t-badge tnum" : "t-badge warn tnum";
  }
}
setInterval(updateConnIndicator, 5000);

function renderStatus(d) {
  if (!d) return;
  lastData = d;
  if (d.uptime !== lastUptime) {
    lastUptime = d.uptime;
    lastBeatAt = Date.now();
  }
  updateConnIndicator();

  const ph = Number(d.ph || 0), ec = Number(d.ec || 0), temp = Number(d.temp || 0), hum = Number(d.hum || 0);
  const phMin = Number(d.phMin ?? 5.5), phMax = Number(d.phMax ?? 6.5);
  const ecMin = Number(d.ecMin ?? 1.2), ecMax = Number(d.ecMax ?? 1.5);
  const tFanOn = Number(d.tFanOn ?? d.tMist ?? 29);
  const tFanOff = Number(d.tFanOff ?? 27);
  const hMistOn = Number(d.hMistOn ?? 35);
  const hMistOff = Number(d.hMistOff ?? 55);
  const ppm = Math.round(ec * PPM_MULT);
  const dev = d.deviceId || currentDeviceId || "HS_---";
  lastLocked = !!d.locked;

  document.getElementById("hdrDevId").innerText = dev;
  document.getElementById("lblFbPath").innerText = "/SmartHydro/devices/" + dev;
  document.getElementById("valPH").innerText = ph.toFixed(2);
  document.getElementById("valEC").innerText = ec.toFixed(2);
  document.getElementById("valPPM").innerText = ppm;
  document.getElementById("valTemp").innerText = temp.toFixed(1);
  document.getElementById("valHum").innerText = hum.toFixed(0);
  document.getElementById("valAqi").innerText = d.aqi ?? 0;
  updateClimateGauges(temp, hum, tFanOn, tFanOff);

  document.getElementById("calLivePH").innerText = ph.toFixed(2);
  document.getElementById("calLivePPM").innerText = ppm;
  document.getElementById("calLiveEC").innerText = ec.toFixed(2);
  const off = Number(d.calPhOff || 0);
  document.getElementById("calLivePhOff").innerText = "Offset: " + (off >= 0 ? "+" : "") + off.toFixed(2);

  document.getElementById("statePill").innerText = d.stateText || "AUTO AI READY";
  document.getElementById("alertText").innerText = d.alert || "Optimal conditions for healthy growth.";
  document.getElementById("lblPH").innerText = phMin.toFixed(1) + "–" + phMax.toFixed(1);
  document.getElementById("lblEC").innerText = ecMin.toFixed(1) + "–" + ecMax.toFixed(1) + " mS/cm";
  document.getElementById("lblFanOn").innerText = Number.isInteger(tFanOn) ? tFanOn.toFixed(0) : tFanOn.toFixed(1);
  document.getElementById("lblFanOff").innerText = Number.isInteger(tFanOff) ? tFanOff.toFixed(0) : tFanOff.toFixed(1);
  document.getElementById("lblMistOn").innerText = hMistOn.toFixed(0);
  document.getElementById("lblMistOff").innerText = hMistOff.toFixed(0);
  document.getElementById("uptimeText").innerText = fmtUptime(d.uptime || 0);

  const hb = document.getElementById("hwBadges");
  if (hb) hb.innerText = `ADS1:${d.adsOk ? "✓" : "✕"} ADS2:${d.ads2Ok ? "✓" : "✕"} LCD:${d.lcdOk ? "✓" : "✕"}`;

  const ns = d.dose || 3;
  const us = d.phUpDose !== undefined ? d.phUpDose : ns;
  const ds = d.phDnDose !== undefined ? d.phDnDose : ns;
  document.getElementById("subNutA").innerText = `Auto Mix → Nut B (${ns}s)`;
  document.getElementById("subNutB").innerText = `Auto Mix → Nut A (${ns}s)`;
  document.getElementById("subPhUp").innerText = us > 0 ? `Alkaline Burst (${us}s)` : "Disabled (0s)";
  document.getElementById("subPhDn").innerText = ds > 0 ? `Acidic Burst (${ds}s)` : "Disabled (0s)";
  document.getElementById("subResPump").innerText = `${d.resStatus || "AUTO"} • Sched: ${d.resOnMin ?? 30}m ON/${d.resOffMin ?? 10}m OFF (${d.resStart || "09:30"}–${d.resEnd || "15:30"} Cont.)`;

  const rb = document.getElementById("resSchedBadge");
  if (rb) { rb.innerText = d.resStatus || "AUTO"; rb.className = d.resForceOff ? "t-badge warn tnum" : "t-badge tnum"; }

  const pumps = d.pumps || {};
  const vOn = !!pumps.valve;
  const vNext = d.nextTestMin !== undefined ? d.nextTestMin : 60;
  document.getElementById("subValve").innerText = vOn
    ? (d.valveCycle > 0 ? `DIVERTING • Cycle ${d.valveCycle}/${d.maxCycles || 5}` : "DIVERTING • Test Box")
    : `MAIN OPEN • Next: ${vNext}m`;
  document.getElementById("subTestNow").innerText = `EC (${d.valveTstSec || 30}s) → 3s → pH (${d.valveTstSec || 30}s)`;
  const vb = document.getElementById("valveSchedBadge");
  if (vb) { vb.innerText = vOn ? "DIVERT ON" : `Every ${d.valveIntMin || 60}m`; vb.className = vOn ? "t-badge warn tnum" : "t-badge tnum"; }

  const rSsid = (d.savedSSID || "Cloud").trim();
  const ipStr = d.staIP || "--";
  document.getElementById("connText").innerText = `WiFi: ${rSsid} • ${ipStr}`;
  const wx = document.getElementById("wifiStatBox");
  if (wx) {
    wx.style.borderColor = "rgba(74,222,128,.65)";
    wx.style.color = "#86efac";
    wx.innerText = `✅ Connected Router: ${rSsid} • Local IP: ${ipStr}`;
  }

  const hW = d.adsOk || d.simMode, hA = d.dhtOk || d.simMode;
  const pOk = hW && ph >= phMin && ph <= phMax;
  const eOk = hW && ec >= ecMin && ec <= ecMax;
  const tOk = hA && temp > -35 && temp < tFanOn;
  const humOk = hA && hum > hMistOn && hum <= 70;

  document.getElementById("tagPH").innerText = !hW ? "No Probe" : pOk ? "Optimal" : "Adjusting";
  document.getElementById("tagPH").className = pOk ? "t-badge" : "t-badge warn";
  document.getElementById("tagEC").innerText = !hW ? "No Probe" : eOk ? "Optimal" : "Dosing";
  document.getElementById("tagEC").className = eOk ? "t-badge" : "t-badge warn";
  document.getElementById("tagTemp").innerText = !hA ? "No Sensor" : temp >= tFanOn ? "Fan ON" : temp <= tFanOff ? "Good" : "Normal";
  document.getElementById("tagTemp").className = tOk ? "t-badge" : "t-badge warn";
  document.getElementById("tagHum").innerText = !hA ? "No Sensor" : hum <= hMistOn ? "Dry" : hum > 70 ? "Humid" : "Perfect";
  document.getElementById("tagHum").className = humOk ? "t-badge" : "t-badge warn";

  const iss = (!hW || !pOk ? 1 : 0) + (!hW || !eOk ? 1 : 0) + (!hA || !tOk ? 1 : 0) + (!hA || !humOk ? 1 : 0);
  const nb = document.getElementById("notifBadge");
  const hr = document.getElementById("heroBanner");
  const ht = document.getElementById("heroTitle");
  if (!hW && !hA) {
    nb.innerText = "!"; nb.className = "notif-badge warn tnum"; hr.className = "hero-banner warn";
    ht.innerText = "Sensors Unplugged — Auto Dosing Paused";
  } else if (iss > 0) {
    nb.innerText = String(iss); nb.className = "notif-badge warn tnum"; hr.className = "hero-banner";
    ht.innerText = d.simMode ? "Simulation Mode Active — Testing Telemetry" : "Auto AI Actively Balancing Nutrients & Climate";
  } else {
    nb.innerText = "✓"; nb.className = "notif-badge tnum"; hr.className = "hero-banner";
    ht.innerText = "Your Hydroponic System is Running Smoothly!";
  }

  const lb = document.getElementById("lockBadge");
  lb.innerText = d.locked ? "🔒 Locked (" + (d.remSec || 0) + "s)" : "🔒 Unlocked";
  lb.className = d.locked ? "unlock-pill locked tnum" : "unlock-pill tnum";

  if (Date.now() - lastTapAt > 6500) {
    setBtn("pResPump", pumps.respump, false);
    setBtn("pValve", vOn, d.locked);
    setBtn("pTestNow", false, d.locked);
    setBtn("pNutA", pumps.nuta, d.locked);
    setBtn("pNutB", pumps.nutb, d.locked);
    setBtn("pPhUp", pumps.phup, d.locked);
    setBtn("pPhDown", pumps.phdown, d.locked);
    setBtn("pMixer", pumps.mixer, d.locked);
    setBtn("pMist", pumps.mist, false);
    setBtn("pFan", pumps.fan, false);
    const vEn = d.enVoice !== undefined ? !!d.enVoice : true;
    setBtn("pVoiceMute", vEn, false);
    document.getElementById("icoVoice").innerText = vEn ? "🔊" : "🔇";
    document.getElementById("txtVoice").innerText = vEn ? "Voice Alerts" : "Voice Muted";
    document.getElementById("subVoice").innerText = vEn ? "Human Voice Active" : "Speaker Silent";
    document.getElementById("chkSimMode").checked = !!d.simMode;
    document.getElementById("chkAutoPH").checked = !!d.enAutoPH;
    document.getElementById("chkAutoEC").checked = !!d.enAutoEC;
  }

  const nPH = (ph / 12) * 100, nEC = Math.min(100, ec * 45), nTp = Math.min(100, Math.max(0, temp * 1.8)), nHm = Math.min(100, hum);
  if (!histPH.length) { histPH.push(nPH); histEC.push(nEC); histTemp.push(nTp); histHum.push(nHm); }
  if (histPH.length >= 24) { histPH.shift(); histEC.shift(); histTemp.shift(); histHum.shift(); }
  histPH.push(nPH); histEC.push(nEC); histTemp.push(nTp); histHum.push(nHm);
  drawChart();

  renderBatches(d.batches || []);

  if (firstLoad) {
    document.getElementById("inCalPhRef1").value = Number(d.calPhRef1 ?? 6.86).toFixed(2);
    document.getElementById("inCalPhRef2").value = Number(d.calPhRef2 ?? 4.01).toFixed(2);
    document.getElementById("inCalPhRef3").value = Number(d.calPhRef3 ?? 9.18).toFixed(2);
    document.getElementById("inEcRef").value = Number(d.calEcRef ?? 1.41).toFixed(2);
    document.getElementById("inCalEcK").value = Number(d.calEcK ?? 1.0).toFixed(3);
    document.getElementById("inWaterTemp").value = Number(d.waterTemp ?? 25.0).toFixed(1);
    document.getElementById("inSensMaxV").value = Number(d.sensMaxV ?? 2.5).toFixed(2);
    document.getElementById("inDesPPM").value = Math.round(Number(d.calEcRef ?? 1.41) * PPM_MULT);
    document.getElementById("inCalTempMin").value = Number(d.calTempMin ?? -40).toFixed(1);
    document.getElementById("inCalTempMax").value = Number(d.calTempMax ?? 80).toFixed(1);
    document.getElementById("inResOnMin").value = d.resOnMin ?? 30;
    document.getElementById("inResOffMin").value = d.resOffMin ?? 10;
    document.getElementById("inResStart").value = d.resStart || "09:30";
    document.getElementById("inResEnd").value = d.resEnd || "15:30";
    document.getElementById("inValveInt").value = d.valveIntMin ?? 60;
    document.getElementById("inValveDel").value = d.valveDelSec ?? 8;
    document.getElementById("inValveTst").value = d.valveTstSec ?? 30;
    document.getElementById("inMaxCycles").value = d.maxCycles ?? 5;
    document.getElementById("inSensSec").value = d.sensSec ?? 2;
    document.getElementById("inDose").value = d.dose ?? 3;
    document.getElementById("inPhUpDose").value = d.phUpDose ?? d.dose ?? 3;
    document.getElementById("inPhDnDose").value = d.phDnDose ?? d.dose ?? 3;
    document.getElementById("inMix").value = d.mix ?? 240;
    document.getElementById("inWait").value = d.wait ?? 30;
    document.getElementById("inMistSec").value = d.mistSec ?? 15;
    document.getElementById("inMistCool").value = d.mistCool ?? 60;
    document.getElementById("inFanSec").value = d.fanSec ?? 180;
    document.getElementById("inTgInt").value = d.tgIntMin ?? 20;
    document.getElementById("inEcMin").value = ecMin;
    document.getElementById("inEcMax").value = ecMax;
    document.getElementById("inPhMin").value = phMin;
    document.getElementById("inPhMax").value = phMax;
    document.getElementById("inFanOn").value = tFanOn.toFixed(1);
    document.getElementById("inFanOff").value = tFanOff.toFixed(1);
    document.getElementById("inMistOn").value = hMistOn.toFixed(0);
    document.getElementById("inMistOff").value = hMistOff.toFixed(0);
    document.getElementById("inTgChat").value = d.tgChat || "";
    document.getElementById("inTgToken").value = "";
    document.getElementById("inFbUrl").value = d.fbUrl || "";
    document.getElementById("inFbApiKey").value = d.fbApiKey || "";
    document.getElementById("inFbEmail").value = d.fbEmail || "";
    document.getElementById("inDevId").value = dev;
    document.getElementById("inWebUser").value = d.webUser || "admin";
    document.getElementById("inApSsid").value = d.apSSID || "SmartHydro_Pro";
    document.getElementById("inSsid").value = d.savedSSID || "";
    firstLoad = false;
  }
}

/* Override & Control Actions */
function togglePump(n) {
  tapSeq++;
  lastTapAt = Date.now();
  const map = { respump: "pResPump", valve: "pValve", mixer: "pMixer", mist: "pMist", fan: "pFan", voice: "pVoiceMute" };
  if (n === "stop") {
    ["pResPump", "pValve", "pNutA", "pNutB", "pPhUp", "pPhDown", "pMixer", "pMist", "pFan"].forEach((id) => {
      const e = document.getElementById(id);
      if (e) e.classList.remove("on");
    });
  } else if (map[n] && !(lastLocked && (n === "valve" || n === "mixer"))) {
    const e = document.getElementById(map[n]);
    if (e) e.classList.toggle("on");
  }
  const labels = {
    respump: "🌊 Reservoir Pump command sent!",
    valve: "🚰 Solenoid Valve command sent!",
    testnow: "🧪 Sequential EC → pH Test queued!",
    voice: "🔊 Voice Alert toggle sent!",
    testvoice: "🎙️ Test Speaker queued!",
    stop: "🛑 Emergency Stop sent!"
  };
  sendCmd({ togglePump: n }, labels[n] || `⚡ Command '${n.toUpperCase()}' sent to ESP32`);
}

function updateSubAuto() {
  lastTapAt = Date.now();
  sendCmd({
    enAutoPH: document.getElementById("chkAutoPH").checked,
    enAutoEC: document.getElementById("chkAutoEC").checked
  }, "🤖 Auto AI Rules updated!");
}

function toggleSimMode() {
  lastTapAt = Date.now();
  const s = document.getElementById("chkSimMode").checked;
  sendCmd({ simMode: s }, s ? "🧪 Sim Mode queued!" : "🔬 Real Sensor Mode queued!");
}

function matchPH() {
  const v = parseFloat(document.getElementById("inDesPH").value);
  if (isNaN(v)) { showToast("⚠️ Enter Desired pH", "warn"); return; }
  sendCmd({ calAction: "phmatch", val: v }, "🎯 Match Live pH sent to ESP32!");
}

function matchTDS() {
  const p = parseFloat(document.getElementById("inDesPPM").value);
  if (isNaN(p)) { showToast("⚠️ Enter Desired TDS (PPM)", "warn"); return; }
  sendCmd({ calAction: "tdsmatch", ppm: p }, "🎯 Match Live TDS sent to ESP32!");
}

function calibrate(t) {
  sendCmd({
    calAction: t,
    ref1: parseFloat(document.getElementById("inCalPhRef1").value) || 6.86,
    ref2: parseFloat(document.getElementById("inCalPhRef2").value) || 4.01,
    ref3: parseFloat(document.getElementById("inCalPhRef3").value) || 9.18
  }, `🧪 Buffer calibration (${t}) sent!`);
}

function saveManualCalibration() {
  sendCmd({
    saveCal: true,
    phRef1: parseFloat(document.getElementById("inCalPhRef1").value) || 6.86,
    phRef2: parseFloat(document.getElementById("inCalPhRef2").value) || 4.01,
    phRef3: parseFloat(document.getElementById("inCalPhRef3").value) || 9.18,
    ecRef: parseFloat(document.getElementById("inEcRef").value) || 1.41,
    ecK: parseFloat(document.getElementById("inCalEcK").value) || 1.0,
    waterTemp: parseFloat(document.getElementById("inWaterTemp").value) || 25.0,
    sensMaxV: parseFloat(document.getElementById("inSensMaxV").value) || 2.5,
    tMin0V: parseFloat(document.getElementById("inCalTempMin").value) || -40.0,
    tMax5V: parseFloat(document.getElementById("inCalTempMax").value) || 80.0
  }, "💾 Calibration & Analog Scale sent!");
}

function saveConfig() {
  const tFanOn = parseFloat(document.getElementById("inFanOn").value) || 29.0;
  let tFanOff = parseFloat(document.getElementById("inFanOff").value) || 27.0;
  if (tFanOff >= tFanOn) tFanOff = Number((tFanOn - 1.0).toFixed(1));

  const hMistOn = parseFloat(document.getElementById("inMistOn").value) || 35;
  let hMistOff = parseFloat(document.getElementById("inMistOff").value) || 55;
  if (hMistOff <= hMistOn) hMistOff = Math.min(95, hMistOn + 5);

  const payload = {
    saveSettings: true,
    sensSec: parseInt(document.getElementById("inSensSec").value, 10) || 2,
    dose: parseInt(document.getElementById("inDose").value, 10) || 3,
    phUpDose: parseInt(document.getElementById("inPhUpDose").value, 10) || 0,
    phDnDose: parseInt(document.getElementById("inPhDnDose").value, 10) || 0,
    mix: parseInt(document.getElementById("inMix").value, 10) || 240,
    wait: parseInt(document.getElementById("inWait").value, 10) || 30,
    mistSec: parseInt(document.getElementById("inMistSec").value, 10) || 15,
    mistCool: parseInt(document.getElementById("inMistCool").value, 10) || 60,
    fanSec: parseInt(document.getElementById("inFanSec").value, 10) || 180,
    tgIntMin: parseInt(document.getElementById("inTgInt").value, 10) || 20,
    valveIntMin: parseInt(document.getElementById("inValveInt").value, 10) || 60,
    valveDelSec: parseInt(document.getElementById("inValveDel").value, 10) || 8,
    valveTstSec: parseInt(document.getElementById("inValveTst").value, 10) || 30,
    maxCycles: parseInt(document.getElementById("inMaxCycles").value, 10) || 5,
    resOnMin: parseInt(document.getElementById("inResOnMin").value, 10) || 30,
    resOffMin: parseInt(document.getElementById("inResOffMin").value, 10) || 10,
    resStart: document.getElementById("inResStart").value || "09:30",
    resEnd: document.getElementById("inResEnd").value || "15:30",
    ecMin: parseFloat(document.getElementById("inEcMin").value) || 1.2,
    ecMax: parseFloat(document.getElementById("inEcMax").value) || 1.5,
    phMin: parseFloat(document.getElementById("inPhMin").value) || 5.5,
    phMax: parseFloat(document.getElementById("inPhMax").value) || 6.5,
    tmist: tFanOn,
    tFanOn,
    tFanOff,
    hMistOn,
    hMistOff,
    tgChat: document.getElementById("inTgChat").value.trim()
  };
  const tok = document.getElementById("inTgToken").value.trim();
  if (tok) payload.tgToken = tok;
  sendCmd(payload, "💾 Timers & Thresholds synced to ESP32!").then((ok) => {
    if (ok) document.getElementById("inTgToken").value = "";
  });
}

function saveAdminAp() {
  sendCmd({
    saveAdmin: true,
    devId: document.getElementById("inDevId").value.trim(),
    u: document.getElementById("inWebUser").value.trim(),
    p: document.getElementById("inWebPass").value,
    as: document.getElementById("inApSsid").value.trim(),
    ap: document.getElementById("inApPass").value
  }, "🔐 Device ID, Admin & AP update sent!").then((ok) => {
    if (ok) {
      document.getElementById("inWebPass").value = "";
      document.getElementById("inApPass").value = "";
    }
  });
}

function sendTestReport() {
  sendCmd({ aiReport: true }, "📨 Telegram AI Report Queued!");
}

function scanWifi() {
  const ip = (lastData && lastData.staIP) ? lastData.staIP : "192.168.4.1";
  document.getElementById("wifiList").innerHTML =
    `<div style="padding:12px;text-align:center;color:#fde68a;font-size:.75rem;">Wi-Fi scanning requires local LAN (http://${ip}).<br>You can still type SSID &amp; Password below and tap Save.</div>`;
  showToast("ℹ️ Type SSID manually or open local IP to scan", "warn");
}

function saveWifi() {
  const ssid = document.getElementById("inSsid").value.trim();
  const pass = document.getElementById("inPass").value;
  if (!ssid) { showToast("⚠️ Enter WiFi SSID", "warn"); return; }
  sendCmd({ saveWifi: true, ssid, pass }, `🔗 Router "${ssid}" sent to ESP32!`);
}

function voiceFilePicked() {
  const f = document.getElementById("vFile").files[0];
  document.getElementById("vFileName").innerText = f ? `${f.name} (${(f.size / 1024).toFixed(1)} KB)` : "No MP3 selected";
}

function uploadVoiceMp3() {
  const ip = (lastData && lastData.staIP) ? lastData.staIP : "192.168.4.1";
  document.getElementById("vStat").innerText = `Opening http://${ip} for local LittleFS MP3 upload...`;
  showToast("📡 Opening local ESP32 for MP3 upload...");
  window.open("http://" + ip, "_blank");
}

function openOta() {
  const ip = (lastData && lastData.staIP) ? lastData.staIP : "192.168.4.1";
  showToast("☁️ Opening local ESP32 OTA page...");
  window.open("http://" + ip, "_blank");
}

/* Device Listener & Auto-Reconnect Engine */
function detachDevice() {
  if (activeRef) { activeRef.off(); activeRef = null; }
  lastUptime = null;
  lastBeatAt = 0;
  histPH = []; histEC = []; histTemp = []; histHum = [];
}

function listenToDevice(deviceId) {
  detachDevice();
  currentDeviceId = deviceId;
  firstLoad = true;
  if (!deviceId) return;
  activeRef = db.ref(`SmartHydro/devices/${deviceId}/status`);
  activeRef.on("value", (snap) => renderStatus(snap.val()), (err) => showToast("DB Error: " + err.message, "err"));
}

function switchCloudDevice() {
  const sel = document.getElementById("deviceSelect");
  if (sel && sel.value) listenToDevice(sel.value);
}

async function loadUserDevices(user) {
  if (!user || loadingDevices) return;
  loadingDevices = true;
  const sel = document.getElementById("deviceSelect");
  sel.innerHTML = '<option value="">Loading units...</option>';
  try {
    let isAdmin = false;
    try {
      const aSnap = await db.ref(`SmartHydro/admins/${user.uid}`).once("value");
      isAdmin = aSnap.val() === true;
    } catch (_) {}
    document.getElementById("cloudRoleBadge").innerText = isAdmin ? "ADMIN" : "USER";

    let deviceMap = {};
    try {
      const uSnap = await db.ref(`SmartHydro/users/${user.uid}/devices`).once("value");
      deviceMap = uSnap.val() || {};
    } catch (_) {}

    if (Object.keys(deviceMap).length === 0 && isAdmin) {
      try {
        const allSnap = await db.ref("SmartHydro/devices").once("value");
        Object.keys(allSnap.val() || {}).forEach((id) => (deviceMap[id] = id));
      } catch (_) {}
    }

    sel.innerHTML = "";
    const ids = Object.keys(deviceMap);
    if (!ids.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No greenhouse assigned";
      sel.appendChild(opt);
      document.getElementById("connText").innerText = "No assigned unit";
      return;
    }
    ids.forEach((id) => {
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = `${deviceMap[id]} (${id})`;
      sel.appendChild(opt);
    });
    listenToDevice(ids[0]);
  } catch (err) {
    showToast("⚠️ Reconnect needed: " + err.message, "warn");
  } finally {
    loadingDevices = false;
  }
}

/* Auto-recover when switching back from offline ESP32 AP to Home Wi-Fi / Mobile Data */
function forceReconnectCloud() {
  try {
    db.goOffline();
    setTimeout(() => {
      db.goOnline();
      if (auth.currentUser && !currentDeviceId) {
        loadUserDevices(auth.currentUser);
      }
    }, 300);
  } catch (_) {}
}

window.addEventListener("online", forceReconnectCloud);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && auth.currentUser) {
    if (!currentDeviceId || !lastBeatAt || (Date.now() - lastBeatAt) / 1000 > 30) {
      forceReconnectCloud();
    }
  }
});

db.ref(".info/connected").on("value", (snap) => {
  if (snap.val() === true && auth.currentUser && !currentDeviceId) {
    loadUserDevices(auth.currentUser);
  }
});

auth.onAuthStateChanged((user) => {
  if (user) {
    document.getElementById("loginOverlay").style.display = "none";
    document.getElementById("cloudUserEmail").innerText = user.email;
    loadUserDevices(user);
  } else {
    detachDevice();
    currentDeviceId = null;
    document.getElementById("loginOverlay").style.display = "flex";
  }
});
