if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

const cfg = window.SMARTHYDRO_CONFIG || {};
firebase.initializeApp({
  apiKey: cfg.FIREBASE_API_KEY,
  databaseURL: cfg.FIREBASE_URL,
  authDomain: cfg.AUTH_DOMAIN
});

const auth = firebase.auth();
const db = firebase.database();

const $ = (id) => document.getElementById(id);

let activeRef = null;
let lastUptime = null;
let lastBeatAt = 0;

function formatUptime(sec) {
  if (typeof sec !== "number") return "--";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h}h ${m}m ${s}s`;
}

function updateLiveIndicator() {
  const pill = $("livePill");
  if (!lastBeatAt) {
    pill.textContent = "WAITING";
    pill.className = "pill warn";
    return;
  }
  const ageSec = (Date.now() - lastBeatAt) / 1000;
  if (ageSec < 45) {
    pill.textContent = "LIVE";
    pill.className = "pill live";
  } else {
    pill.textContent = "STALE";
    pill.className = "pill warn";
  }
}

setInterval(updateLiveIndicator, 5000);

function detachDevice() {
  if (activeRef) {
    activeRef.off();
    activeRef = null;
  }
  lastUptime = null;
  lastBeatAt = 0;
}

function renderStatus(d) {
  if (!d) {
    $("stateText").textContent = "No telemetry data found.";
    return;
  }

  if (d.uptime !== lastUptime) {
    lastUptime = d.uptime;
    lastBeatAt = Date.now();
  }
  updateLiveIndicator();

  $("stateText").textContent = d.stateText || "Connected";
  $("simBadge").classList.toggle("hidden", !d.simMode);

  if (d.alert) {
    $("alertBox").textContent = d.alert;
    $("alertBox").classList.remove("hidden");
  } else {
    $("alertBox").classList.add("hidden");
  }

  const ec = typeof d.ec === "number" ? d.ec : null;
  $("ecVal").textContent = ec !== null ? ec.toFixed(2) : "--";
  $("ecRange").textContent = `Target: ${d.ecMin ?? "--"} - ${d.ecMax ?? "--"}`;
  $("ecCard").className =
    "card metric " +
    (ec !== null && ec >= d.ecMin && ec <= d.ecMax ? "ok" : "alert-border");

  const ph = typeof d.ph === "number" ? d.ph : null;
  $("phVal").textContent = ph !== null ? ph.toFixed(2) : "--";
  $("phRange").textContent = `Target: ${d.phMin ?? "--"} - ${d.phMax ?? "--"}`;
  $("phCard").className =
    "card metric " +
    (ph !== null && ph >= d.phMin && ph <= d.phMax ? "ok" : "alert-border");

  $("tempVal").textContent =
    typeof d.temp === "number" ? `${d.temp.toFixed(1)} °C` : "--";
  $("mistInfo").textContent = `Mist at: ${d.tMist ?? "--"} °C`;

  $("humVal").textContent =
    typeof d.hum === "number" ? `${d.hum.toFixed(1)} %` : "--";
  $("aqiInfo").textContent = `AQI: ${d.aqi ?? "--"}`;

  $("resStatus").textContent = d.resStatus || "--";
  $("resSched").textContent = `${d.resStart || "--"} to ${d.resEnd || "--"}`;
  $("nextTest").textContent =
    d.nextTestMin !== undefined ? `${d.nextTestMin} min` : "--";

  const badges = [
    ["AUTO MODE", d.autoMode],
    ["AUTO EC", d.enAutoEC],
    ["AUTO pH", d.enAutoPH],
    ["VOICE", d.enVoice]
  ];
  $("autoBadges").innerHTML = badges
    .map(
      ([label, on]) =>
        `<span class="pill ${on ? "live" : "off"}">${label}: ${on ? "ON" : "OFF"}</span>`
    )
    .join("");

  $("wifiInfo").textContent = (d.savedSSID || "--").trim();
  $("ipInfo").textContent = d.staIP || "--";
  $("uptimeInfo").textContent = formatUptime(d.uptime);

  const health = [
    `ADS1:${d.adsOk ? "OK" : "ERR"}`,
    `ADS2:${d.ads2Ok ? "OK" : "ERR"}`,
    `DHT:${d.dhtOk ? "OK" : "ERR"}`
  ].join(" · ");
  $("sensorHealth").textContent = health;
}

function listenToDevice(deviceId) {
  detachDevice();
  updateLiveIndicator();
  if (!deviceId) return;
  activeRef = db.ref(`SmartHydro/devices/${deviceId}/status`);
  activeRef.on(
    "value",
    (snap) => renderStatus(snap.val()),
    (err) => {
      $("stateText").textContent = `Access error: ${err.message}`;
    }
  );
}

async function loadUserDevices(user) {
  const select = $("deviceSelect");
  select.innerHTML = "";

  let isAdmin = false;
  try {
    const adminSnap = await db.ref(`SmartHydro/admins/${user.uid}`).once("value");
    isAdmin = adminSnap.val() === true;
  } catch (_) {}
  $("adminBadge").classList.toggle("hidden", !isAdmin);

  let deviceMap = {};
  try {
    const userDevSnap = await db.ref(`SmartHydro/users/${user.uid}/devices`).once("value");
    deviceMap = userDevSnap.val() || {};
  } catch (_) {}

  if (Object.keys(deviceMap).length === 0 && isAdmin) {
    try {
      const allSnap = await db.ref("SmartHydro/devices").once("value");
      const all = allSnap.val() || {};
      Object.keys(all).forEach((id) => {
        deviceMap[id] = id;
      });
    } catch (_) {}
  }

  const ids = Object.keys(deviceMap);
  if (ids.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No assigned greenhouse found";
    select.appendChild(opt);
    $("stateText").textContent = "Check owners/users folder in Firebase.";
    return;
  }

  ids.forEach((id) => {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = `${deviceMap[id]} (${id})`;
    select.appendChild(opt);
  });

  listenToDevice(ids[0]);
}

$("deviceSelect").addEventListener("change", (e) => {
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
    $("loginBtn").textContent = "Sign In";
  }
});

$("logoutBtn").addEventListener("click", () => {
  detachDevice();
  auth.signOut();
});

auth.onAuthStateChanged((user) => {
  if (user) {
    $("loginView").classList.add("hidden");
    $("dashView").classList.remove("hidden");
    $("userEmail").textContent = user.email;
    loadUserDevices(user);
  } else {
    detachDevice();
    $("dashView").classList.add("hidden");
    $("loginView").classList.remove("hidden");
  }
});
