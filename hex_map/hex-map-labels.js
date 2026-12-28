// Draws the name and average value of the areas on a website map once people zoom in far
// enough. Labels appear and disappear together and have a fixed size on screen. An area too
// small for its label has a callout in blank space beside it, or no label until it fits.
import { createMeasure, nameText, textColour, writeLabel } from "./hex-map-label-text.js";
import {
  describeShape, fitShape, moveShape, pixelForAll, placeCallouts, typicalWidth,
} from "./hex-map-label-placement.js";
import zoomPan from "./hex-map-zoom-pan.js";

const SVG = "http://www.w3.org/2000/svg";
// Labels show from this zoom, relative to the starting view, if a typical area is also at
// least this wide on screen in CSS pixels.
const showFrom = { zoom: 1.9, areaWidth: 90 };
// The largest zoom lets a typical area reach this width, or more if a label needs it.
const largestAreaWidth = 130;
// Every label must fit at the largest zoom with a value of this many characters.
const longestValue = 5;
const settleTime = 200;
const calloutRadius = 7;
// Everything drawn over a map that a callout must keep clear of.
const controls = [
  ".map-zoom-controls", ".legend-pill", ".map-settings", ".map-settings-panel.open",
  ".map-floating-search", ".map-topbar > *", ".mobile-map-controls", ".networks-panel-floating",
  ".map-inline-sensor-panel", ".map-pollutant-unavailable",
].join(", ");

function createNode(name, attributes = {}) {
  const node = document.createElementNS(SVG, name);
  Object.entries(attributes).forEach(([key, value]) => node.setAttribute(key, value));
  return node;
}

export function createHexLabels(map) {
  const viewport = map.parentElement;
  const canvas = map.closest(".map-canvas-wrap");
  const layer = createNode("g", {
    class: "hex-labels",
    "aria-hidden": "true",
    "font-weight": nameText.weight,
    "text-anchor": "middle",
  });
  const shapes = new WeakMap();
  let areas = [];
  // Where the map's data is drawn in the starting view, in CSS pixels.
  let base = null;
  let measure = null;
  let smallestPixel = { cells: null, pixel: 0 };
  let fitted = false;
  let fittedScale = 0;
  let timer = 0;

  // Shapes last as long as their areas. On the UK map they are copies of one hex.
  function getShapes(cells, getOutline, hexOutline) {
    const flip = (rings) => rings.map((ring) => ring.map(([x, y]) => [x, -y]));
    const hex = hexOutline && describeShape(flip([hexOutline]));
    return cells.map((cell) => {
      if (!shapes.has(cell)) {
        shapes.set(cell, hex ? moveShape(hex, cell.cx, -cell.cy) : describeShape(flip(getOutline(cell))));
      }
      return shapes.get(cell);
    });
  }

  // A callout responds to the pointer as its area does.
  function passPointerTo(hex, node) {
    ["click", "mouseenter", "mousemove", "mouseleave"].forEach((type) => {
      node.addEventListener(type, (event) => {
        event.stopPropagation();
        hex.dispatchEvent(new MouseEvent(type, event));
      });
    });
  }

  function placeNode(node, x, y) {
    node.classList.add("hex-label");
    node.style.setProperty("--x", `${x}px`);
    node.style.setProperty("--y", `${y}px`);
    return node;
  }

  function drawText(area, fit) {
    area.text = createNode("text");
    writeLabel(area.text, fit, area.value);
    return area.text;
  }

  function drawCallout({ area, fit, x, y, fromX, fromY }, pixel) {
    const { width, height } = fit;
    area.box = createNode("rect", { x: -width / 2, y: -height / 2, width, height, rx: calloutRadius });
    area.callout = createNode("g", { class: "hex-callout" });
    area.callout.append(
      createNode("line", { x1: (fromX - x) / pixel, y1: (fromY - y) / pixel, x2: 0, y2: 0 }),
      area.box,
      drawText(area, fit),
    );
    passPointerTo(area.hex, area.callout);
    return placeNode(area.callout, x, y);
  }

  // The part of the map that is on screen and the controls over it, in the map's units. This
  // uses the view that the map is moving to, so it does not wait for an animated zoom.
  function getSurroundings() {
    const { scale, tx, ty } = zoomPan.getView(map.id);
    const { left, top } = viewport.getBoundingClientRect();
    const mapLeft = left + tx + base.width * (1 - scale) / 2;
    const mapTop = top + ty + base.height * (1 - scale) / 2;
    const toX = (x) => ((x - mapLeft) / scale - base.x) / base.unit;
    const toY = (y) => ((y - mapTop) / scale - base.y) / base.unit;
    const toMap = (box) => ({
      left: toX(box.left), right: toX(box.right), top: toY(box.top), bottom: toY(box.bottom),
    });
    const shown = canvas.getBoundingClientRect();
    return {
      frame: toMap({
        left: Math.max(0, shown.left, mapLeft),
        right: Math.min(window.innerWidth, shown.right, mapLeft + base.width * scale),
        top: Math.max(0, shown.top, mapTop),
        bottom: Math.min(window.innerHeight, shown.bottom, mapTop + base.height * scale),
      }),
      blocked: [...document.querySelectorAll(controls)].map((control) => control.getBoundingClientRect())
        .filter(({ width, height }) => width && height).map(toMap),
    };
  }

  function clear() {
    window.clearTimeout(timer);
    timer = 0;
    areas.forEach((area) => {
      // A callout that goes from under the pointer no longer hovers over its area.
      if (area.callout?.matches(":hover")) area.hex.dispatchEvent(new MouseEvent("mouseleave"));
      area.text = area.box = area.callout = null;
    });
    layer.replaceChildren();
    fitted = false;
  }

  function fitLabels() {
    clear();
    const { scale } = zoomPan.getView(map.id);
    const pixel = 1 / (base.unit * scale);
    const beside = [];
    const nodes = [];
    areas.forEach((area) => {
      if (!area.name) return;
      const fit = fitShape(area.shape, area.name, area.value.length, measure, pixel);
      if (fit) nodes.push(placeNode(drawText(area, fit), fit.x, fit.y));
      else beside.push(area);
    });
    if (beside.length) {
      const { frame, blocked } = getSurroundings();
      placeCallouts(beside, areas.map(({ shape }) => shape), blocked, frame, measure, pixel)
        .forEach((callout) => nodes.push(drawCallout(callout, pixel)));
    }
    layer.append(...nodes);
    layer.classList.remove("is-zooming");
    fitted = true;
    fittedScale = scale;
    paint();
  }

  // Matches text and callouts to the colours that their areas have now.
  function paint() {
    if (!fitted) return;
    const style = getComputedStyle(map);
    const noData = style.getPropertyValue("--no-data").trim();
    const background = style.getPropertyValue("--map-wrap").trim();
    areas.forEach(({ hex, text, box, callout }) => {
      if (!text) return;
      const own = hex.style.fill || hex.getAttribute("fill");
      const fill = !own || own.startsWith("var(") ? noData : own;
      // Areas that are not selected are drawn at half opacity.
      const shown = hex.classList.contains("is-dimmed") ? d3.interpolateRgb(background, fill)(0.5) : fill;
      text.setAttribute("fill", textColour(shown));
      box?.setAttribute("fill", shown);
      callout?.classList.toggle("is-selected", hex.classList.contains("is-selected"));
    });
  }

  function isShown() {
    const { scale } = zoomPan.getView(map.id);
    return Boolean(base) && scale >= showFrom.zoom && base.areaWidth * scale >= showFrom.areaWidth;
  }

  // Labels fit again once the map settles, and also during a long zoom.
  function settle(zooming = false) {
    if (!isShown() || (zooming && timer)) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = 0;
      if (isShown()) fitLabels();
    }, settleTime);
  }

  function update() {
    const shown = isShown();
    const zoomed = zoomPan.getView(map.id).scale !== fittedScale;
    if (shown && !layer.classList.contains("is-visible")) {
      fitLabels();
    } else if (fitted) {
      layer.classList.toggle("is-zooming", zoomed);
      settle(zoomed);
    }
    layer.classList.toggle("is-visible", shown);
  }

  function setMaxScale() {
    if (smallestPixel.cells !== base.cells) {
      const largest = base.typical / largestAreaWidth;
      smallestPixel = { cells: base.cells, pixel: pixelForAll(areas, longestValue, measure, largest) };
    }
    zoomPan.setMaxScale(map.id, 1.01 / (smallestPixel.pixel * base.unit));
  }

  // Call after the map draws its hexes. Outlines and centres are in the units of the map's
  // data, with y upwards, and project converts them to CSS pixels. A map of single hexes
  // gives the outline of one around the origin instead of an outline for each area.
  function render({ cells, hexes, getOutline, hexOutline, getName, getValue, project, width, height }) {
    if (!cells.length) return;
    measure ??= createMeasure(map);
    clear();
    const described = getShapes(cells, getOutline, hexOutline);
    areas = cells.map((cell, index) => {
      const reading = getValue(cell);
      return {
        hex: hexes[index],
        shape: described[index],
        name: getName(cell) || "",
        value: Number.isFinite(reading) ? reading.toFixed(1) : "",
      };
    });
    const [x, y] = project([0, 0]);
    const unit = project([1, 0])[0] - x;
    const typical = typicalWidth(hexOutline ? [[hexOutline]] : cells.map(getOutline));
    base = { cells, x, y, unit, typical, areaWidth: typical * unit, width, height };
    layer.setAttribute("transform", `translate(${x},${y}) scale(${unit})`);
    layer.style.setProperty("--label-scale", 1 / unit);
    map.append(layer);
    setMaxScale();
    const shown = isShown();
    if (shown) fitLabels();
    layer.classList.toggle("is-visible", shown);
  }

  zoomPan.onViewChange(map.id, update);
  // Selecting an area moves the map and opens a panel over it, and scrolling the page
  // changes how much of the map is on screen.
  canvas.addEventListener("transitionend", ({ target, propertyName }) => {
    if (propertyName === "transform" && (target === viewport || target.matches(".map-inline-sensor-panel"))) settle();
  });
  window.addEventListener("scroll", () => settle(), { passive: true });
  // Text measured before its font loaded may not fit.
  document.fonts?.addEventListener("loadingdone", () => {
    if (!base) return;
    smallestPixel = { cells: null, pixel: 0 };
    setMaxScale();
    settle();
  });

  return Object.freeze({ render, paint });
}
