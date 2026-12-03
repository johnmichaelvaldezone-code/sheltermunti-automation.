// ShelterMunti: free automation (runs on GitHub Actions, no Firebase Blaze plan needed).
// Every run it does three things:
//   1) autoWeatherAlert : AI-assisted (rule-based) weather risk scoring. If the risk is
//                         High/Severe it posts an alert in Firestore.
//   2) push new alerts  : sends every new alert as an FCM push to the right barangay topic.
//   3) push new reports : notifies staff (topic "staff") about new hazard reports.
// FCM is free. The service account key is read from the FIREBASE_SERVICE_ACCOUNT secret.

const admin = require("firebase-admin");

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "{}");
if (!sa.project_id) {
  console.error("FIREBASE_SERVICE_ACCOUNT secret is missing or invalid.");
  process.exit(1);
}
admin.initializeApp({ credential: admin.credential.cert(sa) });

const db = admin.firestore();
const fcm = admin.messaging();
const { FieldValue } = admin.firestore;

const HOUR = 3600 * 1000;
const RECENT_MS = 3 * HOUR; // only push things created in the last 3 hours

// Same topic names as the app (lib/core/constants.dart: topicFor)
const topicFor = (b) =>
  b === "All" ? "all" : "brgy_" + String(b).toLowerCase().replace(/ /g, "_");

const millis = (ts) => (ts && ts.toMillis ? ts.toMillis() : 0);

// Muntinlupa City centre
const LAT = 14.4081, LNG = 121.0415;

// ---------- 1) auto weather alert ----------
async function autoWeatherAlert() {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${LAT}&longitude=${LNG}` +
    `&current=precipitation,wind_speed_10m,weather_code` +
    `&hourly=precipitation_probability&timezone=Asia%2FManila&forecast_days=2`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
  const j = await res.json();

  const rain = j.current.precipitation;
  const wind = j.current.wind_speed_10m;
  const code = j.current.weather_code;

  // Highest rain chance in the current hour and the next 2 hours (same rule as the app)
  const times = j.hourly.time;
  const probs = j.hourly.precipitation_probability;
  const hourNow = String(j.current.time).slice(0, 13);
  let i = times.findIndex((t) => t.startsWith(hourNow));
  if (i < 0) i = 0;
  let chance = 0;
  for (let k = i; k < i + 3 && k < probs.length; k++) {
    chance = Math.max(chance, probs[k] || 0);
  }

  let score = 0;
  const reasons = [];
  if (rain >= 7.5) { score += 30; reasons.push(`heavy rain (${rain} mm/h)`); }
  else if (rain >= 2.5) { score += 15; reasons.push("moderate rain"); }
  if (chance >= 80) { score += 15; reasons.push(`${chance}% rain chance`); }
  if (wind >= 60) { score += 20; reasons.push(`strong winds (${Math.round(wind)} km/h)`); }
  else if (wind >= 40) { score += 10; reasons.push(`gusty winds (${Math.round(wind)} km/h)`); }
  if (code >= 95) { score += 10; reasons.push("thunderstorm"); }

  console.log(`Weather: rain=${rain}mm wind=${wind}km/h chance=${chance}% code=${code} -> score ${score}`);
  if (score < 50) return console.log("Risk is below High. No auto alert.");

  // Avoid spamming: skip if an auto alert was already issued in the last 3 hours.
  const latest = await db.collection("alerts").orderBy("createdAt", "desc").limit(15).get();
  const recentAuto = latest.docs.some(
    (d) => d.data().auto === true && Date.now() - millis(d.data().createdAt) < 3 * HOUR
  );
  if (recentAuto) return console.log("An auto alert was already issued in the last 3 hours.");

  await db.collection("alerts").add({
    title: score >= 75 ? "Severe weather risk in Muntinlupa" : "High weather risk in Muntinlupa",
    message: `Conditions: ${reasons.join(", ")}. Stay indoors if possible and monitor official advisories.`,
    severity: score >= 75 ? "critical" : "warning",
    barangay: "All",
    createdBy: "ShelterMunti Auto-Alert",
    auto: true,
    createdAt: FieldValue.serverTimestamp(),
  });
  console.log("Auto alert created.");
}

// ---------- 2) push new alerts ----------
async function pushNewAlerts() {
  const snap = await db.collection("alerts").orderBy("createdAt", "desc").limit(15).get();
  let sent = 0;
  for (const d of snap.docs) {
    const a = d.data();
    if (a.pushedAt) continue;
    if (Date.now() - millis(a.createdAt) > RECENT_MS) continue;
    await fcm.send({
      topic: topicFor(a.barangay || "All"),
      notification: {
        title: `[${String(a.severity || "info").toUpperCase()}] ${a.title}`,
        body: a.message || "",
      },
      android: { priority: "high" },
    });
    await d.ref.update({ pushedAt: FieldValue.serverTimestamp() });
    sent++;
  }
  console.log(`Alert pushes sent: ${sent}`);
}

// ---------- 3) notify staff about new hazard reports ----------
async function pushNewReports() {
  const snap = await db.collection("hazard_reports").orderBy("createdAt", "desc").limit(15).get();
  let sent = 0;
  for (const d of snap.docs) {
    const r = d.data();
    if (r.staffPushedAt) continue;
    if (Date.now() - millis(r.createdAt) > RECENT_MS) continue;
    await fcm.send({
      topic: "staff",
      notification: {
        title: `New hazard report: ${r.type || "Other"}`,
        body: `Brgy. ${r.barangay || "Unknown"} - open the Admin console to review.`,
      },
      data: { kind: "new_report", reportId: d.id },
      android: { priority: "high" },
    });
    await d.ref.update({ staffPushedAt: FieldValue.serverTimestamp() });
    sent++;
  }
  console.log(`Staff report pushes sent: ${sent}`);
}

(async () => {
  let failed = false;
  for (const step of [autoWeatherAlert, pushNewAlerts, pushNewReports]) {
    try {
      await step();
    } catch (e) {
      failed = true;
      console.error(`${step.name} failed:`, e.message || e);
    }
  }
  process.exit(failed ? 1 : 0);
})();
