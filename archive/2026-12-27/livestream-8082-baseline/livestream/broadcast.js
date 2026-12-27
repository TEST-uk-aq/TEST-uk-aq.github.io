import ukController from "../hex_map/hex-map-uk-controller.js";
import networks from "../hex_map/hex-map-network-controller.js";
import urlState from "../hex_map/hex-map-url-state.js";

const element = (id) => document.getElementById(id);
const root = document.documentElement;
const loading = element("broadcast-loading");
const clock = element("broadcast-clock");
const status = element("broadcast-status");
const timestampFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "longOffset",
  day: "2-digit",
  month: "short",
  year: "numeric",
});
const networkOrder = new Intl.Collator("en-GB");
const params = new URLSearchParams(location.search);
const dwell = (name, fallbackSeconds) => {
  const seconds = Number(params.get(name));
  return (Number.isInteger(seconds) && seconds > 0 && seconds <= 3600 ? seconds : fallbackSeconds) * 1000;
};
const ukDwell = dwell("uk_seconds", 60);
const areaDwell = dwell("area_seconds", 30);

let lastSuccessfulRefresh = null;
let latestRefreshFailed = false;
let startupFailed = false;
let mapRendered = false;
let geographies = [];
let geographyIndex = 0;

function showTime(target, value, formatter) {
  const date = value && new Date(value);
  const valid = date && Number.isFinite(date.getTime());
  target.textContent = valid
    ? formatter.formatToParts(date).map(({ type, value: part }) => {
        if (type === "timeZoneName") return part === "GMT+01:00" ? "BST" : "GMT";
        return part;
      }).join("")
    : "—";
  if (valid) target.dateTime = date.toISOString();
  else target.removeAttribute("datetime");
}

function updateClockAndStatus() {
  const now = new Date();
  showTime(clock, now, timestampFormat);
  let state = "loading";
  let label = "Loading readings";
  if (lastSuccessfulRefresh) {
    const stale = latestRefreshFailed || now - lastSuccessfulRefresh >= 120_000;
    state = stale ? "stale" : "fresh";
    label = stale ? "Stale · showing last valid readings" : "Readings available";
  } else if (latestRefreshFailed || startupFailed) {
    state = "unavailable";
    label = "Data unavailable";
  }
  if (root.dataset.broadcastData !== state) root.dataset.broadcastData = state;
  if (status.textContent !== label) status.textContent = label;
}

function signalReady() {
  if (!mapRendered || !loading.hidden || element("ukaq-initial-loader")) return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (root.dataset.broadcastReady === "true") return;
    root.dataset.broadcastReady = "true";
    window.dispatchEvent(new Event("ukaq:broadcast-ready"));
  }));
}

function showObservations(summary) {
  showTime(element("broadcast-latest"), summary?.newestReadingISO, timestampFormat);
  showTime(element("broadcast-oldest"), summary?.oldestReadingISO, timestampFormat);
  showTime(element("broadcast-highest-at"), summary?.highestReadingISO, timestampFormat);
  const empty = Boolean(summary && summary.totalSensors === 0);
  element("broadcast-area-empty").hidden = !empty;
  element("broadcast-highest-detail").hidden = empty;
}

function scheduleNextGeography() {
  const duration = geographies[geographyIndex].key === "uk" ? ukDwell : areaDwell;
  window.setTimeout(() => {
    geographyIndex = (geographyIndex + 1) % geographies.length;
    const { key, label } = geographies[geographyIndex];
    showObservations(ukController.setBroadcastGeography(key));
    element("broadcast-area").textContent = label;
    scheduleNextGeography();
  }, duration);
}

function showRefresh({ detail }) {
  const { geometryReady, refreshed, summary, networks } = detail;
  mapRendered = geometryReady;
  latestRefreshFailed = !refreshed;
  if (refreshed) {
    lastSuccessfulRefresh = new Date();
    showTime(element("broadcast-refreshed"), lastSuccessfulRefresh, timestampFormat);
    showObservations(summary);
  }
  const names = networks.map(({ displayLabel }) => displayLabel)
    .filter(Boolean).sort(networkOrder.compare).join(" · ");
  element("broadcast-networks").textContent = names || "—";
  loading.hidden = true;
  updateClockAndStatus();
  signalReady();
  if (geometryReady && !geographies.length) {
    geographies = ukController.getBroadcastGeographies();
    if (geographies.length > 1) scheduleNextGeography();
  }
}

async function startBroadcast() {
  const loopbackHosts = ["ukaq.localhost", "localhost", "127.0.0.1"];
  if (!loopbackHosts.includes(location.hostname) || location.protocol !== "http:") {
    throw new Error("Open the presentation through the local TEST development server.");
  }
  if (!window.d3) throw new Error("The shared Hex Map renderer failed to load.");
  const selection = urlState.getInitialState().networks;
  if (selection.present) networks.setUrlSelectionIntent(selection, { notify: false });

  window.addEventListener("hexmapbroadcastupdate", showRefresh);
  window.addEventListener("ukaq:initial-visual-revealed", signalReady);
  ukController.markBootstrapReady();
}

startBroadcast().catch((error) => {
  console.error("UK AQ broadcast startup failed", error);
  startupFailed = true;
  loading.hidden = true;
  updateClockAndStatus();
});
updateClockAndStatus();
window.setInterval(updateClockAndStatus, 1000);
