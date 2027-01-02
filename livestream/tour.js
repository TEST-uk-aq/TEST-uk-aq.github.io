import {
  createMeasure, fitName, labelWidth, nameText, textColour, writeLabel,
} from "../hex_map/hex-map-label-text.js";
import ukController from "../hex_map/hex-map-uk-controller.js";

const SVG = "http://www.w3.org/2000/svg";
const tour = {
  // Hexes are this wide in CSS pixels when the widened map has the width it has in the
  // 1280x720 layout. Larger maps enlarge them. Names and values are laid out at this width.
  hexWidth: labelWidth,
  mapWidth: 1228,
  // Space the controller keeps around the full map.
  ukPadding: 24,
  widen: 2000,
  zoom: 5000,
  // Top speed of a glide, in pixels a second of the 1280x720 layout.
  glideSpeed: 60,
  // No glide is shorter than this.
  glideMin: 3000,
  fade: 1000,
  // Area labels take this long to fade out as a glide starts, and to fade in as it ends.
  labelFade: 500,
  // The size of the widened map card that the area labels were placed on.
  labelCard: { width: 1228, height: 566.48, allow: 4 },
};

/* Names and values */

function createNames(map, hexes) {
  const measure = createMeasure(map);
  const noDataText = getComputedStyle(document.documentElement)
    .getPropertyValue("--no-data-text").trim() || "#000";
  // New readings replace everything inside the map, so the names have their own layer.
  const layer = document.createElementNS(SVG, "svg");
  layer.setAttribute("class", "broadcast-tour-names");
  layer.setAttribute("aria-hidden", "true");
  layer.setAttribute("font-weight", nameText.weight);
  layer.setAttribute("text-anchor", "middle");
  layer.style.display = "none";
  const nodes = new Map();
  const shown = new Map();
  hexes.forEach(({ code }) => {
    const node = document.createElementNS(SVG, "text");
    node.style.display = "none";
    nodes.set(code, node);
    shown.set(code, null);
  });
  layer.append(...nodes.values());
  map.after(layer);

  // Only changes what is different, and only lays a name out again if its value needs
  // a different amount of space.
  function update() {
    hexes.forEach(({ code, name }) => {
      const node = nodes.get(code);
      const reading = ukController.getPconMetricValue(code);
      const value = Number.isFinite(reading) ? reading.toFixed(1) : "";
      const previous = shown.get(code);
      if (previous === null || value.length !== previous.length) {
        const fit = fitName(name || "", value.length, measure);
        if (fit.spare < 0) console.warn(`The tour text for "${name}" is too wide for its hex.`);
        writeLabel(node, fit, value);
      } else if (value !== previous) {
        node.lastChild.textContent = value;
      }
      const fill = ukController.getColorForPconCode(code);
      const colour = fill ? textColour(fill) : noDataText;
      if (node.getAttribute("fill") !== colour) node.setAttribute("fill", colour);
      shown.set(code, value);
    });
  }
  return { layer, nodes, update };
}

/* Sliding layer */

// Shows a copy of the map during a glide, with the names over it, and moves both with one
// transform. Chrome draws them once and then only moves the picture. The controller can redraw
// the real map for new readings meanwhile, as it is hidden and the copy does not change.
function createSlider(map) {
  const node = document.createElement("div");
  node.className = "broadcast-tour-slider";
  map.after(node);
  let copy = null;

  // Movement is in whole pixels of the screen. In between, Chrome would blend neighbouring
  // pixels of the picture, and names would blur and sharpen as they move.
  const snap = (value) => Math.round(value * window.devicePixelRatio) / window.devicePixelRatio;

  function start() {
    copy?.remove();
    copy = map.cloneNode(true);
    ["id", "role", "aria-label", "style"].forEach((name) => copy.removeAttribute(name));
    copy.setAttribute("class", "broadcast-tour-copy");
    copy.setAttribute("aria-hidden", "true");
    node.prepend(copy);
    node.classList.add("is-sliding");
    map.style.visibility = "hidden";
  }

  function move(x, y) {
    node.style.transform = `translate(${snap(x)}px, ${snap(y)}px)`;
  }

  // Shows the real map again. Returns whether the copy was showing.
  function stop() {
    if (!copy) return false;
    copy.remove();
    copy = null;
    node.classList.remove("is-sliding");
    node.style.transform = "";
    map.style.visibility = "";
    return true;
  }

  return { node, start, move, stop, isSliding: () => copy !== null };
}

/* Overview */

// A small map of the UK, with a box around the part that the camera shows.
function createOverview(card, hexes, mainMap) {
  const div = (name) => {
    const node = document.createElement("div");
    node.className = `broadcast-tour-overview${name}`;
    return node;
  };
  const panel = div("");
  const map = div("-map");
  const box = div("-box");
  const svg = document.createElementNS(SVG, "svg");
  const nodes = new Map(hexes.map(({ code }) => [code, document.createElementNS(SVG, "polygon")]));
  // The area borders, copied from the main map, above the hexes.
  const borders = document.createElementNS(SVG, "g");
  panel.setAttribute("aria-hidden", "true");
  svg.append(...nodes.values(), borders);
  map.append(svg, box);
  panel.append(map);
  card.append(panel);
  let placed;

  // Positions are in the units of the main map, so this is only needed when its size changes.
  function place(hexes, side) {
    const { clientWidth, clientHeight } = map;
    // Slightly too large, so that no gaps show between the hexes.
    const reach = side * 1.05;
    const halfWidth = reach * Math.sqrt(3) / 2;
    const xs = hexes.map((hex) => hex.x);
    const ys = hexes.map((hex) => hex.y);
    const [left, right] = [Math.min(...xs) - halfWidth, Math.max(...xs) + halfWidth];
    const [top, bottom] = [Math.min(...ys) - reach, Math.max(...ys) + reach];
    // Leaves 3px around the hexes for the box.
    const scale = Math.min((clientWidth - 6) / (right - left), (clientHeight - 6) / (bottom - top));
    const width = clientWidth / scale;
    const height = clientHeight / scale;
    placed = { x: (left + right - width) / 2, y: (top + bottom - height) / 2, scale, clientWidth, clientHeight };
    svg.setAttribute("viewBox", [placed.x, placed.y, width, height].join(" "));
    hexes.forEach(({ code, x, y }) => {
      nodes.get(code).setAttribute("points", [
        [x, y - reach], [x + halfWidth, y - reach / 2], [x + halfWidth, y + reach / 2],
        [x, y + reach], [x - halfWidth, y + reach / 2], [x - halfWidth, y - reach / 2],
      ].join(" "));
    });
  }

  function update() {
    nodes.forEach((node, code) => {
      const colour = ukController.getColorForPconCode(code) ?? "var(--no-data)";
      if (node.getAttribute("fill") !== colour) node.setAttribute("fill", colour);
    });
    borders.replaceChildren(...[...mainMap.querySelectorAll(".boundary-path")].map((path) => path.cloneNode()));
  }

  function show(opacity) {
    panel.style.visibility = opacity ? "visible" : "hidden";
    panel.style.opacity = opacity;
  }

  // The box stops at the edges of the small map, so its whole outline always shows.
  function follow(x, y, width, height) {
    const clamp = (value, limit) => Math.max(0, Math.min(limit, value));
    const { scale, clientWidth, clientHeight } = placed;
    const left = clamp((x - width / 2 - placed.x) * scale, clientWidth);
    const right = clamp((x + width / 2 - placed.x) * scale, clientWidth);
    const top = clamp((y - height / 2 - placed.y) * scale, clientHeight);
    const bottom = clamp((y + height / 2 - placed.y) * scale, clientHeight);
    box.style.width = `${right - left}px`;
    box.style.height = `${bottom - top}px`;
    box.style.transform = `translate(${left}px, ${top}px)`;
  }

  return { panel, place, update, show, follow };
}

/* Route */

// The centre of each view, in the order shown: hex widths right of the leftmost hex centre,
// and hex rows below the top hex centre.
const STOPS = [
  [8.23, 2.27], [8.23, 7.03], [9.46, 11.28], [14.46, 15.29], [2.21, 17.28], [10.45, 20.28],
  [17.87, 19.9], [17.87, 24.3], [10.48, 24.64], [7.78, 28.64], [15.56, 28.64], [23.42, 29.19],
  [22.97, 32.78], [15.56, 32.77], [7.17, 32.77], [6.54, 37.27], [14.53, 37.29], [23.46, 37.29],
  [25.86, 40.88], [24.01, 43.29], [15.88, 41.75], [13.9, 43.51], [7.17, 40.9], [3.94, 44.61],
];

function placeStops(hexes, side) {
  const minX = Math.min(...hexes.map((hex) => hex.x));
  const minY = Math.min(...hexes.map((hex) => hex.y));
  return STOPS.map(([across, down]) => ({
    x: minX + across * Math.sqrt(3) * side,
    y: minY + down * 1.5 * side,
  }));
}

// The hexes that are not fully inside any view, clear of everything that covers the map.
// Covers are measured from the top left of the view.
function hiddenHexes(hexes, side, stops, { width, height, covers }) {
  const halfWidth = side * Math.sqrt(3) / 2;
  const slope = Math.sqrt(3) / 2;
  // Whether a hex and a rectangle overlap.
  const touches = (x, y, { left, top, right, bottom }) => {
    const halfX = (right - left) / 2;
    const halfY = (bottom - top) / 2;
    const dx = x - (left + right) / 2;
    const dy = y - (top + bottom) / 2;
    const reach = halfWidth + halfX / 2 + halfY * slope;
    return Math.abs(dx) < halfWidth + halfX && Math.abs(dy) < side + halfY
      && Math.abs(dx / 2 + dy * slope) < reach && Math.abs(dx / 2 - dy * slope) < reach;
  };
  return hexes.filter((hex) => !stops.some((stop) => {
    const x = hex.x - stop.x + width / 2;
    const y = hex.y - stop.y + height / 2;
    return x >= halfWidth && x <= width - halfWidth && y >= side && y <= height - side
      && !covers.some((cover) => touches(x, y, cover));
  }));
}

// Speeds up over the first quarter, holds one speed, then slows over the last quarter.
function cruise(t, ramp = 0.25) {
  if (t < ramp) return t * t / (2 * ramp * (1 - ramp));
  if (t > 1 - ramp) return 1 - (1 - t) * (1 - t) / (2 * ramp * (1 - ramp));
  return (t - ramp / 2) / (1 - ramp);
}

// Each leg gives the view, how visible the names and the overview are, how far the card
// has widened, and any area labels. Their fades take the eased progress or the time in the leg.
// A glide between stops also gives the views at its two ends.
function planLegs(uk, stops, viewWidth, widens, { ukHold, stopHold }) {
  const view = ({ x, y }) => [x, y, viewWidth];
  const still = (at) => () => at;
  const first = view(stops[0]);
  const last = view(stops.at(-1));
  const wide = still(1);
  const legs = [{ duration: ukHold, view: still(uk), names: still(0), overview: still(0), card: still(0) }];
  if (widens) {
    legs.push({
      duration: tour.widen, view: still(uk), names: still(0), overview: still(0), card: (progress) => progress,
    });
  }
  legs.push(
    {
      duration: tour.zoom,
      view: d3.interpolateZoom(uk, first),
      names: still(0),
      overview: (progress) => progress,
      card: wide,
    },
    {
      duration: tour.fade,
      view: still(first),
      names: (progress) => progress,
      overview: still(1),
      card: wide,
      areas: (progress) => ({ to: 0, arriving: progress }),
    },
  );
  stops.forEach((stop, index) => {
    if (index) {
      const glide = d3.interpolateArray(view(stops[index - 1]), view(stop));
      const pixels = Math.hypot(stop.x - stops[index - 1].x, stop.y - stops[index - 1].y) * tour.mapWidth / viewWidth;
      const duration = Math.max(tour.glideMin, pixels / (0.75 * tour.glideSpeed) * 1000);
      legs.push({
        duration,
        ease: cruise,
        view: glide,
        glide: { from: view(stops[index - 1]), to: view(stop) },
        names: still(1),
        overview: still(1),
        card: wide,
        areas: (progress, time) => ({
          from: index - 1,
          to: index,
          leaving: 1 - time / tour.labelFade,
          arriving: 1 - (duration - time) / tour.labelFade,
        }),
      });
    }
    legs.push({
      duration: stopHold,
      view: still(view(stop)),
      names: still(1),
      overview: still(1),
      card: wide,
      areas: still({ from: index, to: index }),
    });
  });
  legs.push(
    {
      duration: tour.fade,
      view: still(last),
      names: (progress) => 1 - progress,
      overview: still(1),
      card: wide,
      areas: (progress) => ({ from: stops.length - 1, leaving: 1 - progress }),
    },
    {
      duration: tour.zoom,
      view: d3.interpolateZoom(last, uk),
      names: still(0),
      overview: (progress) => 1 - progress,
      card: wide,
    },
  );
  if (widens) {
    legs.push({
      duration: tour.widen, view: still(uk), names: still(0), overview: still(0), card: (progress) => 1 - progress,
    });
  }
  return legs;
}

/* Area labels */

// The names shown at each stop, in the order of STOPS: text, then the x and y of its centre in
// CSS pixels from the top left of the widened map card. They are placed by hand, for the current
// STOPS and for the card size of the 1280x720 layout. A change to either needs new positions.
const AREA_LABELS = [
  /*  1 */ [["Scotland", 335, 165]],
  /*  2 */ [["Scotland", 335, 165]],
  /*  3 */ [["North East", 1122, 222], ["Scotland", 105, 259]],
  /*  4 */ [["North West", 77, 313], ["North East", 880, 58]],
  /*  5 */ [["Northern Ireland", 380, 460]],
  /*  6 */ [["North West", 400, 47], ["Yorkshire & Humber", 1076, 308]],
  /*  7 */ [["Yorkshire & Humber", 1036, 160], ["North West", 112, 158]],
  /*  8 */ [["East Midlands", 1137, 382], ["Yorkshire & Humber", 1036, 160]],
  /*  9 */ [["North West", 100, 300], ["Yorkshire & Humber", 1091, 83]],
  /* 10 */ [["Wales", 262, 437], ["North West", 370, 35], ["West Midlands", 990, 370]],
  /* 11 */ [["West Midlands", 315, 369], ["East Midlands", 871, 274]],
  /* 12 */ [["East of England", 1085, 80], ["East Midlands", 226, 222]],
  /* 13 */ [["East Midlands", 146, 166], ["East of England", 698, 261]],
  /* 14 */ [["South East", 839, 453], ["East Midlands", 881, 167], ["West Midlands", 330, 262]],
  /* 15 */ [["Wales", 385, 285], ["West Midlands", 960, 265]],
  /* 16 */ [["South West", 520, 495], ["Wales", 285, 55]],
  /* 17 */ [["West Midlands", 335, 23], ["South West", 178, 216], ["London", 988, 311], ["South East", 634, 216]],
  /* 18 */ [["South East", 1142, 350], ["East of England", 1128, 66], ["London", 484, 305]],
  /* 19 */ [["South East", 1070, 506], ["London", 268, 255]],
  /* 20 */ [["South East", 640, 470], ["London", 413, 117]],
  /* 21 */ [["South East", 438, 494], ["London", 953, 263]],
  /* 22 */ [["South West", 251, 327], ["South East", 689, 364], ["London", 1038, 95]],
  /* 23 */ [["South West", 230, 190]],
  /* 24 */ [["South West", 410, 145]],
];

// One element for each different name and place, so a label that two stops share stays as it is.
function createAreaLabels(card) {
  const nodes = new Map();
  const stops = AREA_LABELS.map((labels) => new Set(labels.map(([text, x, y]) => {
    const key = `${text} ${x} ${y}`;
    if (!nodes.has(key)) {
      const node = document.createElement("div");
      node.className = "broadcast-tour-area-label";
      node.setAttribute("aria-hidden", "true");
      node.textContent = text;
      node.style.left = `${x}px`;
      node.style.top = `${y}px`;
      nodes.set(key, node);
    }
    return key;
  })));
  card.append(...nodes.values());
  const shown = new Map();

  // Takes the stops being left and reached, and how visible the labels of each are.
  // A label of both is fully visible. Only changes what is different.
  function show({ from, to, leaving = 0, arriving = 0 } = {}) {
    nodes.forEach((node, key) => {
      const old = stops[from]?.has(key);
      const next = stops[to]?.has(key);
      let opacity = 0;
      if (old && next) opacity = 1;
      else if (old) opacity = leaving;
      else if (next) opacity = arriving;
      opacity = Math.max(0, Math.min(1, opacity));
      if (opacity === (shown.get(key) ?? 0)) return;
      shown.set(key, opacity);
      node.style.visibility = opacity ? "visible" : "hidden";
      node.style.opacity = opacity;
    });
  }

  return { show };
}

/* Camera */

// With slide, the map is drawn once for each glide between stops and then moved as a picture.
// New readings show when the glide ends. Otherwise the map is drawn again at every step.
export function startTour(map, { ukHold, stopHold, updateEvery, slide = false }) {
  const card = map.closest("#tab-panel-uk");
  const slider = slide ? createSlider(map) : null;
  const content = card.parentElement;
  const legend = card.querySelector(".legend");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  // As for the other camera, only people's preference keeps the map still. The
  // capture controller's automated browser always asks for reduced motion.
  const keepStill = () => reducedMotion.matches && !navigator.webdriver;
  const startedAt = performance.now();
  let frame;
  let route = null;
  let names = null;
  let overview = null;
  let areaLabels = null;
  let labelsFit = false;
  let layoutReported = false;
  let drawn = {};

  function layOut() {
    const still = keepStill();
    // Gives the map the full width. The controller then redraws it once.
    content.classList.toggle("broadcast-tour", !still);
    const mapBox = map.getBoundingClientRect();
    const { width, height } = mapBox;
    if (frame?.width === width && frame?.height === height && frame?.still === still) return;
    const { hexes, side, width: hexesWidth, height: hexesHeight } = ukController.getBroadcastHexes();
    if (still) {
      frame = { width, height, still };
      route = null;
      drawn = {};
      map.removeAttribute("viewBox");
      slider?.stop();
      if (names) names.layer.style.display = "none";
      overview?.show(0);
      areaLabels?.show();
      return;
    }
    // Wait for the controller to redraw the map at its new size.
    if (!width || !height || !hexes.length
        || Math.abs(hexesWidth - width) > 1 || Math.abs(hexesHeight - height) > 1) return;
    frame = { width, height, still };
    drawn = {};

    // The full map fits the card before it widens, and stays there as the card widens.
    const cardWidth = parseFloat(getComputedStyle(content).gridTemplateColumns);
    const halfWidth = side * Math.sqrt(3) / 2;
    const xs = hexes.map((hex) => hex.x);
    const left = Math.min(...xs) - halfWidth;
    const right = Math.max(...xs) + halfWidth;
    const ukScale = Math.min(1, (cardWidth - 2 * tour.ukPadding) / (right - left));
    const uk = [(left + right + (width - cardWidth) / ukScale) / 2, height / 2, width / ukScale];

    const scale = tour.hexWidth * Math.max(1, width / tour.mapWidth) / (2 * halfWidth);
    const viewWidth = width / scale;
    overview ??= createOverview(card, hexes, map);
    const stops = placeStops(hexes, side);
    const covers = [legend, overview.panel].map((node) => {
      const { left, top, right, bottom } = node.getBoundingClientRect();
      return {
        left: (left - mapBox.left) / scale,
        top: (top - mapBox.top) / scale,
        right: (right - mapBox.left) / scale,
        bottom: (bottom - mapBox.top) / scale,
      };
    });
    const hidden = hiddenHexes(hexes, side, stops, {
      width: viewWidth, height: height / scale, covers,
    });
    if (hidden.length) {
      console.warn(`No tour stop fully shows: ${hidden.map(({ name }) => name).join(", ")}.`);
    }
    const legs = planLegs(uk, stops, viewWidth, width - cardWidth > 1, { ukHold, stopHold });
    // Names are positioned in units of the hex width they are laid out for.
    const unit = 2 * halfWidth / tour.hexWidth;
    route = { hexes, side, unit, legs, duration: legs.reduce((total, leg) => total + leg.duration, 0) };

    if (!names) {
      names = createNames(map, hexes);
      slider?.node.append(names.layer);
    }
    hexes.forEach(({ code, x, y }) => {
      names.nodes.get(code).setAttribute("transform", `translate(${x / unit},${y / unit})`);
    });
    // The area labels only suit the card that they were placed on.
    const cardSize = { width: content.getBoundingClientRect().width, height: card.getBoundingClientRect().height };
    const { allow, ...placedOn } = tour.labelCard;
    labelsFit = Math.abs(cardSize.width - placedOn.width) <= allow
      && Math.abs(cardSize.height - placedOn.height) <= allow;
    if (!labelsFit && !layoutReported) {
      layoutReported = true;
      console.warn(`Tour area labels are hidden: the map card is ${cardSize.width} x ${cardSize.height}, `
        + `not ${placedOn.width} x ${placedOn.height}.`);
    }
    areaLabels ??= createAreaLabels(card);
    names.update();
    overview.place(hexes, side);
    overview.update();
    draw();
  }

  // The view depends only on the time, so late updates and redraws never lose its place.
  function draw() {
    if (!route) return;
    let time = (performance.now() - startedAt) % route.duration;
    const leg = route.legs.find(({ duration }) => {
      if (time < duration) return true;
      time -= duration;
      return false;
    }) ?? route.legs[0];
    const progress = (leg.ease ?? d3.easeQuadInOut)(time / leg.duration);
    const widen = leg.card(progress);
    if (widen !== drawn.widen) card.style.setProperty("--tour-widen", widen);
    // Before the check for a still picture, as these fade on their own.
    areaLabels.show(labelsFit ? leg.areas?.(progress, time) : undefined);

    const [x, y, width] = leg.view(progress);
    const height = width * frame.height / frame.width;
    const opacity = leg.names(progress);
    // The sliding layer keeps the view from the start of a glide, and moves the picture of it.
    const glide = slider ? leg.glide : undefined;
    const [drawnX, drawnY, drawnWidth] = glide?.from ?? [x, y, width];
    const drawnHeight = drawnWidth * frame.height / frame.width;
    const box = [drawnX - drawnWidth / 2, drawnY - drawnHeight / 2, drawnWidth, drawnHeight];
    const viewBox = box.join(" ");
    const moved = viewBox !== drawn.viewBox;
    if (moved) map.setAttribute("viewBox", viewBox);
    if (glide) {
      if (glide !== drawn.glide) slider.start();
      const scale = frame.width / drawnWidth;
      slider.move((drawnX - x) * scale, (drawnY - y) * scale);
    } else if (slider?.stop()) {
      // For any readings that arrived during the glide.
      names.update();
    }
    // The overview only fades while the camera moves.
    if (moved || glide) {
      const visible = leg.overview(progress);
      overview.show(visible);
      if (visible) overview.follow(x, y, width, height);
    }
    const faded = opacity !== drawn.opacity;
    const sameNames = glide === drawn.glide;
    drawn = { widen, viewBox, opacity, glide };
    if (!moved && !faded && sameNames) return;

    names.layer.style.display = opacity ? "" : "none";
    if (!opacity) return;
    names.layer.setAttribute("viewBox", box.map((value) => value / route.unit).join(" "));
    names.layer.setAttribute("opacity", opacity);
    // Only names in hexes that touch the view are drawn, or all those near the path of a glide
    // on the sliding layer.
    const [endX, endY] = glide?.to ?? [drawnX, drawnY];
    const middleX = (drawnX + endX) / 2;
    const middleY = (drawnY + endY) / 2;
    const reachX = width / 2 + route.side * Math.sqrt(3) / 2 + Math.abs(endX - drawnX) / 2;
    const reachY = height / 2 + route.side + Math.abs(endY - drawnY) / 2;
    route.hexes.forEach((hex) => {
      const display = Math.abs(hex.x - middleX) < reachX && Math.abs(hex.y - middleY) < reachY ? "" : "none";
      const { style } = names.nodes.get(hex.code);
      if (style.display !== display) style.display = display;
    });
  }

  layOut();
  window.setInterval(draw, updateEvery);
  new ResizeObserver(layOut).observe(map);
  reducedMotion.addEventListener("change", layOut);
  // The controller redraws the hexes for new readings or a new size. Both are handled
  // before the next paint. The view is an attribute of the map itself, so it stays put.
  new MutationObserver(() => {
    layOut();
    if (!route) return;
    // The names must match the copy of the map until the glide ends.
    if (!slider?.isSliding()) names.update();
    overview.update();
  }).observe(map, { childList: true });
}
