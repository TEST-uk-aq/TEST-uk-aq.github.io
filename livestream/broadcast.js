import ukController from "../hex_map/hex-map-uk-controller.js";
import networks from "../hex_map/hex-map-network-controller.js";
import urlState from "../hex_map/hex-map-url-state.js";
import { textColour } from "../hex_map/hex-map-label-text.js";
import { startTour } from "./tour.js";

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
const latestFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const nameOrder = new Intl.Collator("en-GB");
// The Hex Map's non-zero PM2.5 threshold.
const MIN_VALID_PM25_VALUE = 0.09;
// Names that are shorter than the footer's, so that the pills fit one row.
const PILL_NAMES = { ni: "NI Air" };
// Networks shown by their logo instead of a pill.
const NETWORK_LOGOS = {
  openaq: "broadcast-logo-openaq",
  sensorcommunity: "broadcast-logo-sensorcommunity",
};
const params = new URLSearchParams(location.search);
const useGeographyRotation = params.get("motion") === "regions";
const useTour = params.get("motion") === "tour";
// On trial: during glides, the tour moves a picture of the map instead of drawing it again.
const useSlidingLayer = params.get("pan") === "layer";
const camera = {
  scotland: { regions: ["S92000003"], offsetX: 0, offsetY: 0 },
  south: {
    regions: ["W92000004", "E12000007", "E12000008", "E12000009"],
    offsetX: 0,
    offsetY: 0,
  },
  maxZoom: 2.2,
  padding: 24,
  hold: 4000,
  panSouth: 12000,
  zoomOut: 8000,
  returnNorth: 8000,
  easing: "cubic-bezier(0.45, 0, 0.55, 1)",
  // The capture controller sets its stream rate before the page loads. More updates
  // than that would only add rendering load.
  updateEvery: 1000 / (window.ukaqBroadcastFps || 10),
};
const dwell = (name, fallbackSeconds) => {
  const seconds = Number(params.get(name));
  return (Number.isInteger(seconds) && seconds > 0 && seconds <= 3600 ? seconds : fallbackSeconds) * 1000;
};
const ukDwell = dwell("uk_seconds", useTour ? 30 : 60);
const areaDwell = dwell("area_seconds", 30);
const stopDwell = dwell("stop_seconds", 5);

let lastSuccessfulRefresh = null;
let latestRefreshFailed = false;
let startupFailed = false;
let mapRendered = false;
let geographies = [];
let geographyIndex = 0;
let cameraStarted = false;

function startNationalCamera() {
  const map = element("hex-map");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  // The capture controller's automated browser asks for reduced motion, but its
  // frames are the broadcast, so only people's preference keeps the map still.
  const keepStill = () => reducedMotion.matches && !navigator.webdriver;
  const startedAt = performance.now();
  let animation;
  let frame;

  // The capture controller screenshots with animations disabled, which cancels
  // and restarts running infinite animations, so the map never appears to move.
  // It leaves zero-rate animations alone, so this clock advances the camera.
  function advanceCamera() {
    if (animation) animation.currentTime = performance.now() - startedAt;
  }

  function frameCamera() {
    const width = map.clientWidth;
    // The map runs on under the legend, but areas are framed above it.
    const height = ukController.getBroadcastProjectionHeight();
    if (frame?.width === width && frame?.height === height && frame?.still === keepStill()) return;

    animation?.cancel();
    animation = null;
    frame = { width, height, still: keepStill() };
    if (keepStill() || !width || !height) return;

    const northBounds = ukController.getBroadcastCameraBounds(camera.scotland.regions);
    const southBounds = ukController.getBroadcastCameraBounds(camera.south.regions);
    if (!northBounds || !southBounds) return;

    const fit = ({ left, right, top, bottom }) => Math.min(
      (width - 2 * camera.padding) / (right - left),
      (height - 2 * camera.padding) / (bottom - top),
    );
    const zoom = Math.max(1, Math.min(camera.maxZoom, fit(northBounds), fit(southBounds)));
    const transform = ({ left, right, top, bottom }, { offsetX, offsetY }) => {
      const x = width / 2 - ((left + right) / 2 + offsetX) * zoom;
      const y = height / 2 - ((top + bottom) / 2 + offsetY) * zoom;
      return `translate(${x}px, ${y}px) scale(${zoom})`;
    };

    const north = transform(northBounds, camera.scotland);
    const south = transform(southBounds, camera.south);
    const uk = "translate(0px, 0px) scale(1)";
    const { hold, panSouth, zoomOut, returnNorth, easing } = camera;
    const duration = 3 * hold + panSouth + zoomOut + returnNorth;
    const keyframes = [
      [0, north],
      [hold, north],
      [hold + panSouth, south],
      [2 * hold + panSouth, south],
      [2 * hold + panSouth + zoomOut, uk],
      [3 * hold + panSouth + zoomOut, uk],
      [duration, north],
    ].map(([time, transform]) => ({ offset: time / duration, transform, easing }));
    animation = map.animate(keyframes, { duration, iterations: Infinity, fill: "both" });
    animation.playbackRate = 0;
    animation.currentTime = performance.now() - startedAt;
  }

  frameCamera();
  window.setInterval(advanceCamera, camera.updateEvery);
  new ResizeObserver(frameCamera).observe(map);
  reducedMotion.addEventListener("change", frameCamera);
}

function showTime(target, value, formatter, dateSeparator) {
  const date = value && new Date(value);
  const valid = date && Number.isFinite(date.getTime());
  target.textContent = valid
    ? formatter.formatToParts(date).map(({ type, value: part }, index, parts) => {
        if (dateSeparator && parts[index - 1]?.type === "year") return dateSeparator;
        if (type === "timeZoneName") return part === "GMT+01:00" ? "BST" : "GMT";
        return part;
      }).join("")
    : "—";
  if (valid) target.dateTime = date.toISOString();
  else target.removeAttribute("datetime");
}

function updateClockAndStatus() {
  const now = new Date();
  showTime(clock, now, timestampFormat, "\n");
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

function createNode(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// The highest and lowest five of the values that the map shows. In the regions view
// only the constituencies in the current area have values.
function showConstituencies(hexes) {
  const rows = hexes
    .map(({ code, name }) => ({ code, name: name || "", value: ukController.getPconMetricValue(code) }))
    .filter(({ value }) => Number.isFinite(value));
  const byName = (a, b) => nameOrder.compare(a.name, b.name);
  const highest = [...rows].sort((a, b) => b.value - a.value || byName(a, b)).slice(0, 5);
  const lowest = rows.filter(({ value }) => value > MIN_VALID_PM25_VALUE)
    .sort((a, b) => a.value - b.value || byName(a, b)).slice(0, 5);
  // Both lists share one scale.
  const scale = highest[0]?.value;

  const show = (id, list) => element(id).replaceChildren(...list.map(({ code, name, value }) => {
    const row = createNode("li");
    const reading = createNode("span", "broadcast-constituency-reading");
    const bar = createNode("span", "broadcast-constituency-bar");
    bar.style.setProperty("--share", scale > 0 ? value / scale : 0);
    bar.style.background = ukController.getColorForPconCode(code) ?? "var(--no-data)";
    reading.append(bar, createNode("b", "", value.toFixed(1)));
    row.append(createNode("span", "broadcast-constituency-name", name), reading);
    return row;
  }));
  show("broadcast-highest-constituencies", highest);
  show("broadcast-lowest-constituencies", lowest);
}

// The parts of the panel that the shared Hex Map summary does not fill in.
function showPanel(summary) {
  if (!summary) return;
  const empty = summary.totalSensors === 0;
  element("broadcast-area-empty").hidden = !empty;
  element("broadcast-highest-detail").hidden = empty;

  const { hexes } = ukController.getBroadcastHexes();
  const tile = element("broadcast-highest-tile");
  const hasHighest = Number.isFinite(summary.highestValue);
  element("broadcast-highest-value").textContent = hasHighest ? summary.highestValue.toFixed(1) : "—";
  tile.style.background = hasHighest ? summary.highestColor : "";
  tile.style.color = hasHighest ? textColour(summary.highestColor) : "";

  const constituency = element("broadcast-highest-constituency");
  constituency.textContent = hexes.find(({ code }) => code === summary.highestPconCode)?.name ?? "";
  constituency.hidden = !constituency.textContent;

  showTime(element("broadcast-latest"), summary.newestReadingISO, latestFormat);
  showConstituencies(hexes);
}

// The selected networks that have readings for PM2.5, named and ordered as in the footer.
function showNetworks(entries) {
  const present = new Map(entries
    .filter(({ code }) => networks.supportsPollutant(code, "pm25") !== false)
    .map((entry) => [entry.code, entry]));
  Object.entries(NETWORK_LOGOS).forEach(([code, id]) => {
    element(id).hidden = !present.has(code);
  });

  const sources = window.UkAqSourceAttribution?.sources ?? [];
  const known = sources.filter(({ code }) => present.has(code));
  const others = [...present.values()]
    .filter(({ code }) => !sources.some((source) => source.code === code))
    .sort((a, b) => nameOrder.compare(a.displayLabel, b.displayLabel));
  const list = element("broadcast-network-pills");
  list.replaceChildren(...[...known, ...others]
    .filter(({ code }) => !NETWORK_LOGOS[code])
    .map(({ code, name, displayLabel }) => createNode("li", "", PILL_NAMES[code] ?? (name || displayLabel))));

  // Smaller text if the row would otherwise clip a pill.
  list.style.fontSize = "";
  let size = parseFloat(getComputedStyle(list).fontSize);
  while (list.scrollWidth > list.clientWidth && size > 9) {
    size -= 0.5;
    list.style.fontSize = `${size}px`;
  }
}

// Keeps the title the same size as the area names change.
function fixAreaWidth() {
  const area = element("broadcast-area");
  const current = area.textContent;
  const widths = geographies.map(({ label }) => {
    area.textContent = label;
    return area.getBoundingClientRect().width;
  });
  area.textContent = current;
  area.style.minWidth = `${Math.ceil(Math.max(...widths))}px`;
}

function scheduleNextGeography() {
  const duration = geographies[geographyIndex].key === "uk" ? ukDwell : areaDwell;
  window.setTimeout(() => {
    geographyIndex = (geographyIndex + 1) % geographies.length;
    const { key, label } = geographies[geographyIndex];
    showPanel(ukController.setBroadcastGeography(key));
    element("broadcast-area").textContent = label;
    scheduleNextGeography();
  }, duration);
}

function showRefresh({ detail }) {
  const { geometryReady, refreshed, summary, networks: selectedNetworks } = detail;
  mapRendered = geometryReady;
  latestRefreshFailed = !refreshed;
  if (refreshed) {
    lastSuccessfulRefresh = new Date();
    showPanel(summary);
    showNetworks(selectedNetworks);
  }
  loading.hidden = true;
  updateClockAndStatus();
  if (geometryReady) {
    if (useGeographyRotation && !geographies.length) {
      geographies = ukController.getBroadcastGeographies();
      fixAreaWidth();
      if (geographies.length > 1) scheduleNextGeography();
    } else if (!useGeographyRotation && !cameraStarted) {
      cameraStarted = true;
      if (useTour) {
        startTour(element("hex-map"), {
          ukHold: ukDwell, stopHold: stopDwell, updateEvery: camera.updateEvery, slide: useSlidingLayer,
        });
      } else {
        startNationalCamera();
      }
    }
  }
  signalReady();
}

// Hosted browser previews use the same-origin public display routes. The
// actual capture page remains local-only when opened outside this wrapper.
function isHostedPreview() {
  if (location.protocol !== "https:" || window.parent === window) return false;
  try {
    const parentLocation = window.parent.location;
    return parentLocation.origin === location.origin
      && parentLocation.pathname === "/livestream/preview.html";
  } catch {
    return false;
  }
}

async function startBroadcast() {
  const loopbackHosts = ["ukaq.localhost", "localhost", "127.0.0.1"];
  const local = loopbackHosts.includes(location.hostname) && location.protocol === "http:";
  if (!local && !isHostedPreview()) {
    throw new Error("Open the presentation through the local development server or the same-origin HTTPS livestream preview.");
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
