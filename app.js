/* 1. Service Worker Registration */
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

/* 2. Auto-remove Netlify injected "Powered by Netlify" floating badge/popups */
function scrubInjectedPopups() {
  const root = document.getElementById("appRoot");
  const nav = document.getElementById("bottomNav");
  const toast = document.getElementById("toast");

  Array.from(document.body.children).forEach((el) => {
    if (el === root || el === nav || el === toast || el.tagName === "SCRIPT") return;
    const txt = (el.textContent || "").toLowerCase();
    const idCls = `${el.id || ""} ${el.className || ""}`.toLowerCase();
    if (
      txt.includes("powered by netlify") ||
      idCls.includes("netlify") ||
      el.tagName === "IFRAME"
    ) {
      el.remove();
    }
  });
}

scrubInjectedPopups();
new MutationObserver(scrubInjectedPopups).observe(document.body, {
  childList: true,
  subtree: false
});

/* 3. Firebase Initialization */
const cfg = window.SMARTHYDRO_CONFIG || {};
firebase.initializeApp({
  apiKey: cfg.FIREBASE_API_KEY,
  databaseURL: cfg.FIREBASE_URL,
  authDomain: cfg.AUTH_DOMAIN
});

const auth = firebase.auth();
const db = firebase.database();
const $ = (id) => document.getElementById(id);

let currentDeviceId = null;
let activeRef = null;
let lastUptime = null;
let lastBeatAt = 0;
let lastData = null;
let toastTimer = null;
const trendPoints = [];

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
}

function formatUptime(sec) {
  if (typeof sec !== "number") return "--";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h}h ${m}m ${s}s`;
}

function updateLiveDot() {
  const dot = $("liveDot");
  if (!lastBeatAt || (Date.now() - lastBeatAt) / 1000 >= 45) {
    dot.classList.add("stale");
  } else {
    dot.classList.remove("stale");
  }
}
setInterval(updateLiveDot, 5000);

function switchTab(name) {
  ["Dashboard", "Trends", "Calendar", "Settings"].forEach((t) => {
    $("tab" + t).classList.toggle("hidden", t !== name);
  });
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === name);
  });
}

document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

$("profileBtn").addEventListener("click", () => switchTab("Settings"));
$("notifBtn").addEventListener("click", () => {
  showToast(lastData && lastData.alert ? lastData.alert : "No active alerts");
});
$("voiceBtn").addEventListener("click", () => {
  const on = lastData && lastData.enVoice;
  showToast(`Voice Speaker is ${on ? "ENABLED" : "MUTED"} on ESP32`);
});

function readPumpFlag(pumps, keys) {
  if (!pumps) return false;
  for (const k of keys) {
    if (pumps[k] === true || pumps[k] === 1 || pumps[k] === "ON") return true;
  }
  return false;
}

function drawTrends() {
  $("sampleCount").textContent = `${trendPoints.length} pts`;
  const svg = $("trendSvg");
  if (trendPoints.length < 2) {
    svg.innerHTML = `<text x="160" y="65" fill="#64748b" font-size="11" text-anchor="middle">Waiting for live trend points...</text>`;
    return;
  }

  const w = 320;
  const h = 120;
  const pad = 10;

  const makeLine = (key, minV, maxV) =>
    trendPoints
      .map((p, i) => {
        const x = pad + (i / (trendPoints.length - 1)) * (w - pad * 2);
        const norm = Math.max(0, Math.min(1, (p[key] - minV) / (maxV - minV)));
        const y = h - pad - norm * (h - pad * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");

  svg.innerHTML = `
    <polyline fill="none" stroke="#4ade80" stroke-width="2.5" points="${makeLine("ec", 0, 3.5)}" />
    <polyline fill="none" stroke="#38bdf8" stroke-width="2.5" points="${makeLine("ph", 4, 9)}" />
  `;
}

function renderAI(d) {
  const notes = [];
  if (typeof d.ph === "number" && typeof d.phMin === "number" && typeof d.phMax === "number") {
    if (d.ph > d.phMax) notes.push({ warn: true, text: `pH (${d.ph.toFixed(2)}) is above target (${d.phMin}–${d.phMax}). Auto pH DOWN dosing is recommended.` });
    else if (d.ph < d.phMin) notes.push({ warn: true, text: `pH (${d.ph.toFixed(2)}) is below target (${d.phMin}–${d.phMax}). Auto pH UP dosing is recommended.` });
    else notes.push({ warn: false, text: `Acidity pH (${d.ph.toFixed(2)}) is inside your optimal target window.` });
  }
  if (typeof d.ec === "number" && typeof d.ecMin === "number" && typeof d.ecMax === "number") {
    if (d.ec < d.ecMin) notes.push({ warn: true, text: `Nutrient EC (${d.ec.toFixed(2)} mS/cm) is low. System will top up Nutrient A & B.` });
    else if (d.ec > d.ecMax) notes.push({ warn: true, text: `Nutrient EC (${d.ec.toFixed(2)} mS/cm) is concentrated. Consider adding fresh water.` });
    else notes.push({ warn: false, text: `Nutrient strength (${d.ec.toFixed(2)} EC / ${Math.round(d.ec * 700)} PPM) is optimal.` });
  }
  if (typeof d.temp === "number" && typeof d.tMist === "number") {
    if (d.temp >= d.tMist) notes.push({ warn: true, text: `Canopy temperature (${d.temp.toFixed(1)} °C) reached misting threshold (${d.tMist} °C).` });
    else notes.push({ warn: false, text: `Greenhouse climate is stable at ${d.temp.toFixed(1)} °C and ${d.hum ?? "--"}% RH.` });
  }

  $("aiInsightsList").innerHTML = notes
    .map((n) => `<div class="ai-item ${n.warn ? "warn" : ""}">${n.text}</div>`)
    .join("");
}

function renderStatus(d) {
  lastData = d;
  if (!d) return;

  if (d.uptime !== lastUptime) {
    lastUptime = d.uptime;
    lastBeatAt = Date.now();
    if (typeof d.ec === "number" && typeof d.ph === "number") {
      trendPoints.push({ ec: d.ec, ph: d.ph });
      if (trendPoints.length > 30) trendPoints.shift();
      drawTrends();
    }
  }
  updateLiveDot();

  const ssid = (d.savedSSID || "Cloud").trim();
  const ip = d.staIP || "--";
  $("wifiBadge").textContent = `WiFi: ${ssid} • ${ip}`;
  $("statePillText").textContent = (d.stateText || "CONNECTED") + " ›";

  $("bannerTitle").textContent = d.simMode
    ? "Simulation Mode Active – Testing Telemetry"
    : d.autoMode
    ? "Auto Hydroponic Control Active"
    : "Manual Mode Active – Cloud Sync";
  $("bannerSub").textContent = d.alert ? `⚡ ${d.alert}` : `⚡ ${d.stateText || "Monitoring Sensors"}`;

  if (d.alert) {
    $("alertCount").textContent = "1";
    $("alertCount").classList.remove("hidden");
  } else {
    $("alertCount").classList.add("hidden");
  }

  // pH Card
  const ph = typeof d.ph === "number" ? d.ph : null;
  $("phVal").textContent = ph !== null ? ph.toFixed(2) : "--";
  $("phTarget").textContent = `Target: ${d.phMin ?? "--"}–${d.phMax ?? "--"}`;
  const phOk = ph !== null && ph >= d.phMin && ph <= d.phMax;
  $("phTag").textContent = phOk ? "Optimal" : "Adjusting";
  $("phTag").className = `tag ${phOk ? "tag-good" : "tag-warn"}`;

  // EC Card
  const ec = typeof d.ec === "number" ? d.ec : null;
  $("ecVal").textContent = ec !== null ? ec.toFixed(2) : "--";
  $("ppmTag").textContent = ec !== null ? `${Math.round(ec * 700)} PPM` : "-- PPM";
  $("ecTarget").textContent = `Target: ${d.ecMin ?? "--"}–${d.ecMax ?? "--"} mS/cm`;
  const ecOk = ec !== null && ec >= d.ecMin && ec <= d.ecMax;
  $("ecTag").textContent = ecOk ? "Optimal" : ec !== null && ec < d.ecMin ? "Dosing" : "High";
  $("ecTag").className = `tag ${ecOk ? "tag-good" : "tag-warn"}`;

  // Temp Card
  const temp = typeof d.temp === "number" ? d.temp : null;
  $("tempVal").textContent = temp !== null ? temp.toFixed(1) : "--";
  $("mistTrigger").textContent = `Mist Trigger: ${d.tMist ?? "--"}°C`;
  const tempOk = temp !== null && (d.tMist ? temp < d.tMist : true);
  $("tempTag").textContent = tempOk ? "Good" : "Warm";
  $("tempTag").className = `tag ${tempOk ? "tag-good" : "tag-warn"}`;

  // Humidity Card
  const hum = typeof d.hum === "number" ? d.hum : null;
  $("humVal").textContent = hum !== null ? Math.round(hum) : "--";
  $("aqiText").textContent = `Room Air: ${d.aqi ?? "--"}% AQI`;
  const humOk = hum !== null && hum >= 45 && hum <= 80;
  $("humTag").textContent = humOk ? "Ideal" : "Check";
  $("humTag").className = `tag ${humOk ? "tag-good" : "tag-warn"}`;

  // Lock state
  const isLocked = Boolean(d.locked || (d.remSec && d.remSec > 0));
  $("lockStatusBtn").textContent = isLocked
    ? `🔒 Locked${d.remSec ? ` (${d.remSec}s)` : ""}`
    : "🔓 Unlocked";
  $("lockStatusBtn").classList.toggle("unlocked", !isLocked);
  $("topLockBtn").classList.toggle("locked-on", isLocked);

  // Override tiles state
  const resText = d.resStatus || "IDLE";
  $("resSub").textContent = `${resText} • Sched: ${d.resOnMin ?? "--"}m ON/${d.resOffMin ?? "--"}m OFF (${d.resStart ?? "--"}–${d.resEnd ?? "--"})`;
  $("valveSub").textContent = `MAIN OPEN • Next: ${d.nextTestMin ?? "--"}m`;
  $("nutASub").textContent = `Auto Mix → Nut B (${d.dose ?? 3}s)`;
  $("nutBSub").textContent = `Auto Mix → Nut A (${d.dose ?? 3}s)`;
  $("phUpSub").textContent = `Alkaline Burst (${d.phUpDose ?? 3}s)`;
  $("phDnSub").textContent = `Acidic Burst (${d.phDnDose ?? 3}s)`;

  const pumps = d.pumps || {};
  const resOn = resText.toUpperCase().includes("ON") || readPumpFlag(pumps, ["res", "reservoir", "dilig", "pumpRes", "0"]);
  const mixerOn = (d.stateText || "").toUpperCase().includes("MIX") || readPumpFlag(pumps, ["mix", "mixer", "waterMixer", "6"]);
  const mistOn = readPumpFlag(pumps, ["mist", "misting", "7"]);

  $("tileRes").classList.toggle("active", resOn);
  $("tileValve").classList.toggle("active", readPumpFlag(pumps, ["valve", "diverter", "1"]));
  $("tileNutA").classList.toggle("active", readPumpFlag(pumps, ["nutA", "ecA", "2"]));
  $("tileNutB").classList.toggle("active", readPumpFlag(pumps, ["nutB", "ecB", "3"]));
  $("tilePhUp").classList.toggle("active", readPumpFlag(pumps, ["phUp", "4"]));
  $("tilePhDn").classList.toggle("active", readPumpFlag(pumps, ["phDn", "phDown", "5"]));
  $("tileMixer").classList.toggle("active", mixerOn);
  $("tileMist").classList.toggle("active", mistOn);

  // Calendar Tab
  $("calResStatus").textContent = resText;
  $("calWindow").textContent = `${d.resStart || "--"} to ${d.resEnd || "--"}`;
  $("calCycle").textContent = `${d.resOnMin ?? "--"} min ON / ${d.resOffMin ?? "--"} min OFF`;
  $("calNextTest").textContent = d.nextTestMin !== undefined ? `${d.nextTestMin} min` : "--";
  $("calMix").textContent = d.mix !== undefined ? `${d.mix} sec` : "--";
  $("calMist").textContent = `${d.tMist ?? "--"} °C (${d.mistSec ?? "--"}s ON / ${d.mistCool ?? "--"}s Cool)`;

  // Settings Tab
  $("setWifi").textContent = ssid;
  $("setIp").textContent = ip;
  $("setUptime").textContent = formatUptime(d.uptime);
  $("setSensors").textContent = `ADS1:${d.adsOk ? "OK" : "ERR"} • ADS2:${d.ads2Ok ? "OK" : "ERR"} • DHT:${d.dhtOk ? "OK" : "ERR"}`;

  renderAI(d);
}

/* Override Switch Click Handler */
async function sendCommand(cmdName, tileEl) {
  if (!currentDeviceId) return;
  if (lastData && lastData.locked && cmdName !== "unlock") {
    showToast("Controls are locked during active cycle.");
    return;
  }
  const nextState = tileEl ? !tileEl.classList.contains("active") : true;
  if (tileEl) tileEl.classList.toggle("active", nextState);

  try {
    await db.ref(`SmartHydro/devices/${currentDeviceId}/cmd`).set({
      action: cmdName,
      state: nextState,
      ts: Date.now()
    });
    showToast(`Command sent: ${cmdName.toUpperCase()}`);
  } catch (err) {
    showToast(`Command failed: ${err.message}`);
  }
}

document.querySelectorAll(".ctrl-tile").forEach((tile) => {
  tile.addEventListener("click", () => sendCommand(tile.dataset.cmd, tile));
});

$("lockStatusBtn").addEventListener("click", () => sendCommand("unlock", null));
$("topLockBtn").addEventListener("click", () => sendCommand("unlock", null));

/* Firebase Listeners */
function detachDevice() {
  if (activeRef) {
    activeRef.off();
    activeRef = null;
  }
  lastUptime = null;
  lastBeatAt = 0;
  trendPoints.length = 0;
}

function listenToDevice(deviceId) {
  detachDevice();
  currentDeviceId = deviceId;
  if (!deviceId) return;
  activeRef = db.ref(`SmartHydro/devices/${deviceId}/status`);
  activeRef.on(
    "value",
    (snap) => renderStatus(snap.val()),
    (err) => showToast(`DB Error: ${err.message}`)
  );
}

async function loadUserDevices(user) {
  const select = $("deviceSelect");
  select.innerHTML = "";

  let isAdmin = false;
  try {
    const aSnap = await db.ref(`SmartHydro/admins/${user.uid}`).once("value");
    isAdmin = aSnap.val() === true;
  } catch (_) {}
  $("adminBadge").classList.toggle("hidden", !isAdmin);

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

  const ids = Object.keys(deviceMap);
  if (ids.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No greenhouse assigned";
    select.appendChild(opt);
    return;
  }

  ids.forEach((id) => {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = `${deviceMap[id]} (${id})`;
    select.appendChild(opt);
  });

  $("headerTitle").textContent = `SmartHydro Pro S3 • ${deviceMap[ids[0]]}`;
  listenToDevice(ids[0]);
}

$("deviceSelect").addEventListener("change", (e) => {
  const txt = e.target.options[e.target.selectedIndex]?.text || "";
  $("headerTitle").textContent = `SmartHydro Pro S3 • ${txt.split(" (")[0]}`;
  listenToDevice(e.target.value);
});

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginErr").textContent = "";
  $("loginBtn").disabled = true;
  $("loginBtn").textContent = "Signing in...";
  try {
    await auth.signInWithEmailAndPassword(
      $("emailInput").value.trim(),
      $("passInput").value
    );
  } catch (err) {
    $("loginErr").textContent = err.message;
  } finally {
    $("loginBtn").disabled = false;
    $("loginBtn").textContent = "Sign In to Cloud";
  }
});

$("logoutBtn").addEventListener("click", () => {
  detachDevice();
  auth.signOut();
});

auth.onAuthStateChanged((user) => {
  if (user) {
    $("loginView").classList.add("hidden");
    $("appView").classList.remove("hidden");
    $("bottomNav").classList.remove("hidden");
    $("userEmail").textContent = user.email;
    switchTab("Dashboard");
    loadUserDevices(user);
  } else {
    detachDevice();
    $("appView").classList.add("hidden");
    $("bottomNav").classList.add("hidden");
    $("loginView").classList.remove("hidden");
  }
});
