import ukController from "../hex_map/hex-map-uk-controller.js";

const SVG = "http://www.w3.org/2000/svg";
const tour = {
  // Hexes are this wide in CSS pixels when the widened map has the width it has in the
  // 1280x720 layout. Larger maps enlarge them. Names and values are laid out at this width.
  hexWidth: 110,
  mapWidth: 1204,
  // Space kept around the hexes of each stop, in CSS pixels.
  margin: 4,
  // Space the controller keeps around the full map.
  ukPadding: 24,
  widen: 2000,
  zoom: 4000,
  glide: 2000,
  fade: 1000,
};
const nameText = { weight: 600, sizes: [13, 12.5, 12, 11.5, 11, 10.5, 10], lineHeight: 1.12 };
const valueText = { weight: 800, size: 23, digitHeight: 0.72 };
// Distances from the centre of a hex when it shows a value. The value has the same place
// in almost every hex, and only moves down to make room for a long name.
const withValue = { name: -11, value: 24, gap: 5, shifts: [0, 2, 4, 6, 8] };
// Clear of the widest boundary.
const textInset = 8.5;

/* Names and values */

// Every way to break a name at its spaces and hyphens, with the fewest lines first.
function lineBreaks(name) {
  const words = name.split(/(?<=[\s-])/);
  const options = [];
  for (let breaks = 0; breaks < 2 ** (words.length - 1); breaks += 1) {
    const lines = [words[0]];
    words.slice(1).forEach((word, index) => {
      if (breaks & (1 << index)) lines.push(word);
      else lines[lines.length - 1] += word;
    });
    options.push(lines.map((line) => line.trim()));
  }
  return options.sort((a, b) => a.length - b.length);
}

// Width available inside a pointy-topped hex at this distance above or below its centre.
function widthAt(distance) {
  const side = (tour.hexWidth - 2 * textInset) / Math.sqrt(3);
  return Math.min(Math.sqrt(3) * side, 2 * Math.sqrt(3) * (side - distance));
}

// The largest name that fits, then the least movement of the value, then the fewest
// lines, then the most even lines. Without a value, the name is in the centre.
function fitName(name, valueLength, measure) {
  const options = lineBreaks(name);
  const digits = valueText.size * valueText.digitHeight / 2;
  // The widest value with this many characters.
  const valueWidth = valueLength ? measure(`${"8".repeat(valueLength - 2)}.8`, valueText) : 0;
  let closest = null;
  for (const size of nameText.sizes) {
    for (const shift of valueLength ? withValue.shifts : [0]) {
      const valueY = withValue.value + shift;
      const valueSpare = valueLength ? widthAt(valueY + digits) - valueWidth : Infinity;
      let best = null;
      for (const lines of options) {
        if (best && lines.length > best.lines.length) break;
        const height = lines.length * nameText.lineHeight * size;
        const centre = valueLength
          ? Math.min(withValue.name + shift, valueY - digits - withValue.gap - height / 2) : 0;
        const ys = lines.map((_, index) => centre + (index - (lines.length - 1) / 2) * nameText.lineHeight * size);
        const widths = lines.map((line) => measure(line, { weight: nameText.weight, size }));
        const spare = Math.min(valueSpare, ...widths.map((width, index) => widthAt(Math.abs(ys[index]) + size / 2) - width));
        const widest = Math.max(...widths);
        const fit = { lines, size, ys, valueY, widest, spare };
        if (spare >= 0 && (!best || widest < best.widest)) best = fit;
        if (size === nameText.sizes.at(-1) && (!closest || spare > closest.spare)) closest = fit;
      }
      if (best) return best;
    }
  }
  console.warn(`The tour text for "${name}" is too wide for its hex.`);
  return closest;
}

function createLine(content, y, size) {
  const span = document.createElementNS(SVG, "tspan");
  span.setAttribute("x", 0);
  // The last term centres the letters, rather than their baseline, on the line.
  span.setAttribute("y", y + 0.34 * size);
  span.setAttribute("font-size", size);
  span.textContent = content;
  return span;
}

function createNames(map, hexes) {
  const { fontFamily } = getComputedStyle(map);
  const context = document.createElement("canvas").getContext("2d");
  const measure = (line, { weight, size }) => {
    context.font = `${weight} ${size}px ${fontFamily}`;
    return context.measureText(line).width;
  };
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
        const { lines, size, ys, valueY } = fitName(name || "", value.length, measure);
        node.replaceChildren(...lines.map((line, index) => createLine(line, ys[index], size)));
        if (value) {
          const span = createLine(value, valueY, valueText.size);
          span.setAttribute("font-weight", valueText.weight);
          node.append(span);
        }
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

// Whichever of black and white contrasts more always has a ratio of at least 4.5:1.
function textColour(fill) {
  if (!fill) return "#000";
  const { r, g, b } = d3.rgb(fill);
  const [red, green, blue] = [r, g, b].map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  return (luminance + 0.05) ** 2 > 1.05 * 0.05 ? "#000" : "#fff";
}

/* Route */

// Cut the map into bands of rows. In each band, cover the hexes with as few views as
// possible, each starting at the next hex not yet shown, so empty space is skipped.
function planStops(hexes, side, viewWidth, viewHeight, margin) {
  const halfWidth = side * Math.sqrt(3) / 2;
  const top = Math.max(...hexes.map((hex) => hex.row));
  const rowCount = top - Math.min(...hexes.map((hex) => hex.row)) + 1;
  const rowsInView = Math.max(1, Math.floor((viewHeight - 2 * margin - 2 * side) / (1.5 * side)) + 1);
  const bandCount = Math.ceil(rowCount / rowsInView);
  const bands = Array.from({ length: bandCount }, () => []);
  hexes.forEach((hex) => bands[Math.floor((top - hex.row) * bandCount / rowCount)].push(hex));

  const usable = viewWidth - 2 * margin;
  return bands.filter((band) => band.length).flatMap((band, index) => {
    band.sort((a, b) => a.x - b.x);
    const ys = band.map((hex) => hex.y);
    const y = (Math.min(...ys) + Math.max(...ys)) / 2;
    const left = band[0].x - halfWidth;
    const right = band.at(-1).x + halfWidth;
    const stops = [];
    for (let next = 0; next < band.length;) {
      const first = band[next];
      let last = first;
      while (next < band.length && band[next].x - first.x + 2 * halfWidth <= usable + 1e-6) last = band[next++];
      if (last === first && band[next] === first) next += 1;
      const centre = (first.x + last.x) / 2;
      // Do not look past the ends of a band that is wider than the view.
      const x = right - left <= usable ? (left + right) / 2
        : Math.max(left + usable / 2, Math.min(right - usable / 2, centre));
      stops.push({ x, y });
    }
    return index % 2 ? stops.reverse() : stops;
  });
}

// Each leg gives the view, how visible the names are, and how far the card has widened.
function planLegs(uk, stops, viewWidth, widens, { ukHold, stopHold }) {
  const view = ({ x, y }) => [x, y, viewWidth];
  const still = (at) => () => at;
  const first = view(stops[0]);
  const last = view(stops.at(-1));
  const wide = still(1);
  const legs = [{ duration: ukHold, view: still(uk), names: still(0), card: still(0) }];
  if (widens) legs.push({ duration: tour.widen, view: still(uk), names: still(0), card: (progress) => progress });
  legs.push(
    { duration: tour.zoom, view: d3.interpolateZoom(uk, first), names: still(0), card: wide },
    { duration: tour.fade, view: still(first), names: (progress) => progress, card: wide },
  );
  stops.forEach((stop, index) => {
    if (index) {
      const glide = d3.interpolateArray(view(stops[index - 1]), view(stop));
      legs.push({ duration: tour.glide, view: glide, names: still(1), card: wide });
    }
    legs.push({ duration: stopHold, view: still(view(stop)), names: still(1), card: wide });
  });
  legs.push(
    { duration: tour.fade, view: still(last), names: (progress) => 1 - progress, card: wide },
    { duration: tour.zoom, view: d3.interpolateZoom(last, uk), names: still(0), card: wide },
  );
  if (widens) legs.push({ duration: tour.widen, view: still(uk), names: still(0), card: (progress) => 1 - progress });
  return legs;
}

/* Camera */

export function startTour(map, { ukHold, stopHold, updateEvery }) {
  const card = map.closest("#tab-panel-uk");
  const content = card.parentElement;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  // As for the other camera, only people's preference keeps the map still. The
  // capture controller's automated browser always asks for reduced motion.
  const keepStill = () => reducedMotion.matches && !navigator.webdriver;
  const startedAt = performance.now();
  let frame;
  let route = null;
  let names = null;
  let drawn = {};

  function layOut() {
    const still = keepStill();
    // Gives the map the full width. The controller then redraws it once.
    content.classList.toggle("broadcast-tour", !still);
    const { width, height } = map.getBoundingClientRect();
    if (frame?.width === width && frame?.height === height && frame?.still === still) return;
    const { hexes, side, width: hexesWidth, height: hexesHeight } = ukController.getBroadcastHexes();
    if (still) {
      frame = { width, height, still };
      route = null;
      drawn = {};
      map.removeAttribute("viewBox");
      if (names) names.layer.style.display = "none";
      return;
    }
    // Wait for the controller to redraw the map at its new size.
    if (!width || !height || !hexes.length
        || Math.abs(hexesWidth - width) > 1 || Math.abs(hexesHeight - height) > 1) return;
    frame = { width, height, still };
    drawn = {};

    // The full map fits the card before it widens, and stays there as the card widens.
    const contentWidth = content.getBoundingClientRect().width;
    const cardWidth = parseFloat(getComputedStyle(content).gridTemplateColumns);
    const shownWidth = cardWidth - (contentWidth - width);
    const halfWidth = side * Math.sqrt(3) / 2;
    const xs = hexes.map((hex) => hex.x);
    const left = Math.min(...xs) - halfWidth;
    const right = Math.max(...xs) + halfWidth;
    const ukScale = Math.min(1, (shownWidth - 2 * tour.ukPadding) / (right - left));
    const uk = [(left + right + (width - shownWidth) / ukScale) / 2, height / 2, width / ukScale];

    const scale = tour.hexWidth * Math.max(1, width / tour.mapWidth) / (2 * halfWidth);
    const viewWidth = width / scale;
    const stops = planStops(hexes, side, viewWidth, height / scale, tour.margin / scale);
    const legs = planLegs(uk, stops, viewWidth, contentWidth - cardWidth > 1, { ukHold, stopHold });
    // Names are positioned in units of the hex width they are laid out for.
    const unit = 2 * halfWidth / tour.hexWidth;
    route = { hexes, side, unit, legs, duration: legs.reduce((total, leg) => total + leg.duration, 0) };

    names ??= createNames(map, hexes);
    hexes.forEach(({ code, x, y }) => {
      names.nodes.get(code).setAttribute("transform", `translate(${x / unit},${y / unit})`);
    });
    names.update();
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
    if (route) names.update();
  }).observe(map, { childList: true });
}
