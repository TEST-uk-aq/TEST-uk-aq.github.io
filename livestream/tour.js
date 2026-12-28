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
  // Space kept around the hexes of each stop, and beside the overview, in CSS pixels.
  margin: 4,
  // Space the controller keeps around the full map.
  ukPadding: 24,
  widen: 2000,
  zoom: 4000,
  glide: 2000,
  fade: 1000,
};

/* Names and values */

function createNames(map, hexes) {
  const measure = createMeasure(map);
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
      const colour = textColour(ukController.getColorForPconCode(code));
      if (node.getAttribute("fill") !== colour) node.setAttribute("fill", colour);
      shown.set(code, value);
    });
  }
  return { layer, nodes, update };
}

/* Overview */

// A small map of the UK, with a box around the part that the camera shows.
function createOverview(card, hexes) {
  const div = (name) => {
    const node = document.createElement("div");
    node.className = `broadcast-tour-overview${name}`;
    return node;
  };
  const panel = div("");
  const label = div("-name");
  const map = div("-map");
  const box = div("-box");
  const svg = document.createElementNS(SVG, "svg");
  const nodes = new Map(hexes.map(({ code }) => [code, document.createElementNS(SVG, "polygon")]));
  panel.setAttribute("aria-hidden", "true");
  svg.append(...nodes.values());
  map.append(svg, box);
  panel.append(label, map);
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
  }

  function show(opacity) {
    panel.style.visibility = opacity ? "visible" : "hidden";
    panel.style.opacity = opacity;
  }

  // The box stops at the edges of the small map, so its whole outline always shows.
  function follow(hexes, x, y, width, height) {
    const clamp = (value, limit) => Math.max(0, Math.min(limit, value));
    const { scale, clientWidth, clientHeight } = placed;
    const left = clamp((x - width / 2 - placed.x) * scale, clientWidth);
    const right = clamp((x + width / 2 - placed.x) * scale, clientWidth);
    const top = clamp((y - height / 2 - placed.y) * scale, clientHeight);
    const bottom = clamp((y + height / 2 - placed.y) * scale, clientHeight);
    box.style.width = `${right - left}px`;
    box.style.height = `${bottom - top}px`;
    box.style.transform = `translate(${left}px, ${top}px)`;

    const counts = new Map();
    hexes.forEach((hex) => {
      if (Math.abs(hex.x - x) > width / 2 || Math.abs(hex.y - y) > height / 2) return;
      counts.set(hex.region, (counts.get(hex.region) ?? 0) + 1);
    });
    // A tie keeps the current name.
    let region = label.textContent;
    counts.forEach((count, name) => {
      if (count > (counts.get(region) ?? 0)) region = name;
    });
    if (label.textContent !== region) label.textContent = region;
  }

  return { panel, place, update, show, follow };
}

/* Route */

// Cut the map into bands of rows, and cover the hexes of each band with as few views as
// possible, so empty space is skipped. Every hex is clear of the legend, which is below
// clearHeight, and of the overview in the bottom left corner, in at least one view.
function planStops(hexes, side, { width, height, clearHeight, margin, overview }) {
  const halfWidth = side * Math.sqrt(3) / 2;
  const top = Math.max(...hexes.map((hex) => hex.row));
  const rowCount = top - Math.min(...hexes.map((hex) => hex.row)) + 1;
  const rowsInView = Math.max(1, Math.floor((clearHeight - margin - 2 * side) / (1.5 * side)) + 1);
  const middle = (margin + clearHeight) / 2;
  const usable = width - 2 * margin;

  // The least distance from the left of the view to the centre of a hex that is clear.
  function clearFrom(yInView) {
    const above = overview.top - margin - yInView;
    if (above >= side) return margin + halfWidth;
    const beside = overview.right + margin + Math.min(halfWidth, 2 * halfWidth - Math.sqrt(3) * above);
    return Math.max(margin + halfWidth, beside);
  }

  function planBand(band) {
    if (!band.length) return [];
    const ys = band.map((hex) => hex.y);
    const bandY = (Math.min(...ys) + Math.max(...ys)) / 2;
    const xs = band.map((hex) => hex.x);
    const left = Math.min(...xs) - halfWidth;
    const right = Math.max(...xs) + halfWidth;
    // The view centres that show each hex.
    let waiting = band.map((hex) => ({
      from: hex.x + halfWidth + margin - width / 2,
      to: hex.x - clearFrom(hex.y - bandY + middle) + width / 2,
    })).sort((a, b) => a.to - b.to);
    const stops = [];
    while (waiting.length) {
      const [first, ...others] = waiting;
      const limit = first.to + 1e-6;
      const from = Math.max(first.from, ...others.filter((hex) => hex.from <= limit).map((hex) => hex.from));
      waiting = others.filter((hex) => hex.from > limit);
      // Do not look past the ends of a band that is wider than the view, unless a hex
      // would then be hidden.
      const ideal = right - left <= usable ? (left + right) / 2
        : Math.max(left + usable / 2, Math.min(right - usable / 2, (from + first.to) / 2));
      stops.push({ x: Math.max(from, Math.min(first.to, ideal)), y: bandY - middle + height / 2 });
    }
    return stops;
  }

  // The best way to divide the rows down to each row: the fewest stops, then the most even bands.
  const best = [{ stops: 0, uneven: 0, bands: [] }];
  for (let end = 1; end <= rowCount; end += 1) {
    for (let rows = 1; rows <= Math.min(rowsInView, end); rows += 1) {
      const band = planBand(hexes.filter((hex) => top - hex.row >= end - rows && top - hex.row < end));
      const before = best[end - rows];
      const stops = before.stops + band.length;
      const uneven = before.uneven + rows ** 2;
      const current = best[end];
      if (!current || stops < current.stops || (stops === current.stops && uneven < current.uneven)) {
        best[end] = { stops, uneven, bands: [...before.bands, band] };
      }
    }
  }
  return best[rowCount].bands.filter((band) => band.length)
    .flatMap((band, index) => (index % 2 ? band.reverse() : band));
}

// Each leg gives the view, how visible the names and the overview are, and how far the
// card has widened.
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
    { duration: tour.fade, view: still(first), names: (progress) => progress, overview: still(1), card: wide },
  );
  stops.forEach((stop, index) => {
    if (index) {
      const glide = d3.interpolateArray(view(stops[index - 1]), view(stop));
      legs.push({ duration: tour.glide, view: glide, names: still(1), overview: still(1), card: wide });
    }
    legs.push({ duration: stopHold, view: still(view(stop)), names: still(1), overview: still(1), card: wide });
  });
  legs.push(
    { duration: tour.fade, view: still(last), names: (progress) => 1 - progress, overview: still(1), card: wide },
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

/* Camera */

export function startTour(map, { ukHold, stopHold, updateEvery }) {
  const card = map.closest("#tab-panel-uk");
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
      if (names) names.layer.style.display = "none";
      overview?.show(0);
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
    overview ??= createOverview(card, hexes);
    const overviewBox = overview.panel.getBoundingClientRect();
    const stops = planStops(hexes, side, {
      width: viewWidth,
      height: height / scale,
      clearHeight: (legend.getBoundingClientRect().top - mapBox.top) / scale,
      margin: tour.margin / scale,
      overview: {
        top: (overviewBox.top - mapBox.top) / scale,
        right: (overviewBox.right - mapBox.left) / scale,
      },
    });
    const legs = planLegs(uk, stops, viewWidth, width - cardWidth > 1, { ukHold, stopHold });
    // Names are positioned in units of the hex width they are laid out for.
    const unit = 2 * halfWidth / tour.hexWidth;
    route = { hexes, side, unit, legs, duration: legs.reduce((total, leg) => total + leg.duration, 0) };

    names ??= createNames(map, hexes);
    hexes.forEach(({ code, x, y }) => {
      names.nodes.get(code).setAttribute("transform", `translate(${x / unit},${y / unit})`);
    });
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
    const progress = d3.easeQuadInOut(time / leg.duration);
    const widen = leg.card(progress);
    if (widen !== drawn.widen) card.style.setProperty("--tour-widen", widen);

    const [x, y, width] = leg.view(progress);
    const height = width * frame.height / frame.width;
    const opacity = leg.names(progress);
    const box = [x - width / 2, y - height / 2, width, height];
    const viewBox = box.join(" ");
    const moved = viewBox !== drawn.viewBox;
    if (moved) map.setAttribute("viewBox", viewBox);
    // The overview only fades while the camera moves.
    if (moved) {
      const visible = leg.overview(progress);
      overview.show(visible);
      if (visible) overview.follow(route.hexes, x, y, width, height);
    }
    const faded = opacity !== drawn.opacity;
    drawn = { widen, viewBox, opacity };
    if (!moved && !faded) return;

    names.layer.style.display = opacity ? "" : "none";
    if (!opacity) return;
    names.layer.setAttribute("viewBox", box.map((value) => value / route.unit).join(" "));
    names.layer.setAttribute("opacity", opacity);
    // Only names in hexes that touch the view are drawn.
    const reachX = width / 2 + route.side * Math.sqrt(3) / 2;
    const reachY = height / 2 + route.side;
    route.hexes.forEach((hex) => {
      const display = Math.abs(hex.x - x) < reachX && Math.abs(hex.y - y) < reachY ? "" : "none";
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
    names.update();
    overview.update();
  }).observe(map, { childList: true });
}
