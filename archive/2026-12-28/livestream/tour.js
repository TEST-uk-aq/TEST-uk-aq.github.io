import ukController from "../hex_map/hex-map-uk-controller.js";

const SVG = "http://www.w3.org/2000/svg";
const tour = {
  // Names are laid out for a hex this wide. The 1280x720 layout shows it at this size
  // in CSS pixels, and larger layouts enlarge it so that about six still fit across.
  hexWidth: 110,
  hexesAcross: 5.94,
  // Space kept around the hexes of each stop, in CSS pixels.
  margin: 4,
  zoom: 4000,
  glide: 2000,
  fade: 1000,
};
const text = {
  weight: 600,
  sizes: [13, 12.5, 12, 11.5, 11, 10.5, 10],
  lineHeight: 1.12,
  // Clear of the thickest boundary that is common inside the map.
  inset: 7,
};

/* Names */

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
  const side = (tour.hexWidth - 2 * text.inset) / Math.sqrt(3);
  return Math.min(Math.sqrt(3) * side, 2 * Math.sqrt(3) * (side - distance));
}

// The largest size that fits, then the fewest lines, then the most even lines.
function fitName(name, measure) {
  const options = lineBreaks(name);
  let closest = null;
  for (const size of text.sizes) {
    let best = null;
    for (const lines of options) {
      if (best && lines.length > best.lines.length) break;
      const widths = lines.map((line) => measure(line, size));
      const spare = Math.min(...widths.map((width, index) => {
        const centre = Math.abs(index - (lines.length - 1) / 2) * text.lineHeight * size;
        return widthAt(centre + size / 2) - width;
      }));
      const widest = Math.max(...widths);
      if (spare >= 0 && (!best || widest < best.widest)) best = { lines, size, widest };
      if (size === text.sizes.at(-1) && (!closest || spare > closest.spare)) closest = { lines, size, spare };
    }
    if (best) return best;
  }
  console.warn(`The tour name "${name}" is too wide for its hex.`);
  return closest;
}

function createName(hex, measure) {
  const { lines, size } = fitName(hex.name || "", measure);
  const node = document.createElementNS(SVG, "text");
  node.setAttribute("font-size", size);
  node.style.display = "none";
  lines.forEach((line, index) => {
    const span = document.createElementNS(SVG, "tspan");
    span.setAttribute("x", 0);
    // The last term centres the letters, rather than their baseline, on the line.
    span.setAttribute("y", ((index - (lines.length - 1) / 2) * text.lineHeight + 0.34) * size);
    span.textContent = line;
    node.append(span);
  });
  return node;
}

function createNames(map, hexes) {
  const { fontFamily } = getComputedStyle(map);
  const context = document.createElement("canvas").getContext("2d");
  const measure = (line, size) => {
    context.font = `${text.weight} ${size}px ${fontFamily}`;
    return context.measureText(line).width;
  };
  // New readings replace everything inside the map, so the names have their own layer.
  const layer = document.createElementNS(SVG, "svg");
  layer.setAttribute("class", "broadcast-tour-names");
  layer.setAttribute("aria-hidden", "true");
  layer.setAttribute("font-weight", text.weight);
  layer.setAttribute("text-anchor", "middle");
  layer.style.display = "none";
  const nodes = new Map(hexes.map((hex) => [hex.code, createName(hex, measure)]));
  layer.append(...nodes.values());
  map.after(layer);
  return { layer, nodes };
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

function planLegs(uk, stops, viewWidth, { ukHold, stopHold }) {
  const view = ({ x, y }) => [x, y, viewWidth];
  const still = (at) => () => at;
  const first = view(stops[0]);
  const last = view(stops.at(-1));
  const legs = [
    { duration: ukHold, view: still(uk), names: still(0) },
    { duration: tour.zoom, view: d3.interpolateZoom(uk, first), names: still(0) },
    { duration: tour.fade, view: still(first), names: (progress) => progress },
  ];
  stops.forEach((stop, index) => {
    if (index) {
      legs.push({ duration: tour.glide, view: d3.interpolateArray(view(stops[index - 1]), view(stop)), names: still(1) });
    }
    legs.push({ duration: stopHold, view: still(view(stop)), names: still(1) });
  });
  legs.push(
    { duration: tour.fade, view: still(last), names: (progress) => 1 - progress },
    { duration: tour.zoom, view: d3.interpolateZoom(last, uk), names: still(0) },
  );
  return legs;
}

/* Camera */

export function startTour(map, { ukHold, stopHold, updateEvery }) {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  // As for the other camera, only people's preference keeps the map still. The
  // capture controller's automated browser always asks for reduced motion.
  const keepStill = () => reducedMotion.matches && !navigator.webdriver;
  const startedAt = performance.now();
  let frame;
  let route = null;
  let names = null;
  let drawn = "";

  function colourNames() {
    names.nodes.forEach((node, code) => {
      const colour = textColour(ukController.getColorForPconCode(code));
      if (node.getAttribute("fill") !== colour) node.setAttribute("fill", colour);
    });
  }

  function layOut() {
    const { width, height } = map.getBoundingClientRect();
    const still = keepStill();
    if (frame?.width === width && frame?.height === height && frame?.still === still) return;
    frame = { width, height, still };
    route = null;
    drawn = "";
    const { hexes, side } = ukController.getBroadcastHexes();
    if (still || !width || !height || !hexes.length) {
      map.removeAttribute("viewBox");
      if (names) names.layer.style.display = "none";
      return;
    }

    const mapHexWidth = side * Math.sqrt(3);
    const scale = Math.max(tour.hexWidth, width / tour.hexesAcross) / mapHexWidth;
    const viewWidth = width / scale;
    const stops = planStops(hexes, side, viewWidth, height / scale, tour.margin / scale);
    const legs = planLegs([width / 2, height / 2, width], stops, viewWidth, { ukHold, stopHold });
    // Names are positioned in units of the hex width they are laid out for.
    const unit = mapHexWidth / tour.hexWidth;
    route = { hexes, side, unit, legs, duration: legs.reduce((total, leg) => total + leg.duration, 0) };

    names ??= createNames(map, hexes);
    hexes.forEach(({ code, x, y }) => {
      names.nodes.get(code).setAttribute("transform", `translate(${x / unit},${y / unit})`);
    });
    colourNames();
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
    const [x, y, width] = leg.view(progress);
    const height = width * frame.height / frame.width;
    const opacity = leg.names(progress);
    const box = [x - width / 2, y - height / 2, width, height];
    const viewBox = box.join(" ");
    const next = `${viewBox} ${opacity}`;
    if (next === drawn) return;
    drawn = next;

    map.setAttribute("viewBox", viewBox);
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

  map.classList.add("broadcast-tour");
  layOut();
  window.setInterval(draw, updateEvery);
  new ResizeObserver(layOut).observe(map);
  reducedMotion.addEventListener("change", layOut);
  // New readings redraw the hexes. Match the names to their new colours before the next
  // paint. The view is an attribute of the map itself, so a redraw does not move it.
  new MutationObserver(() => {
    if (route) colourNames();
  }).observe(map, { childList: true });
}
