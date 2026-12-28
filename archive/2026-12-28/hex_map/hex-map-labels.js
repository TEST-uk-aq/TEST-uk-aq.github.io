// Draws the name and average value of every area on a website map once it is zoomed in far
// enough. All labels appear and disappear together. They move and scale with the map.
import {
  createMeasure, fitName, labelWidth, nameText, textColour, textInset, writeLabel,
} from "./hex-map-label-text.js";
import {
  describeShape, fitCallout, fitShape, hexagon, labelBoxes, placeCallouts, typicalWidth,
} from "./hex-map-label-placement.js";
import zoomPan from "./hex-map-zoom-pan.js";

const SVG = "http://www.w3.org/2000/svg";
// Labels show when a typical area is at least this wide on screen, in CSS pixels.
const showAt = 80;
// Website borders are thinner than the livestream's, so text may come this much nearer.
const nearer = 10;
const calloutRadius = 7;
const mapMargin = 4;

function createNode(name, attributes = {}) {
  const node = document.createElementNS(SVG, name);
  Object.entries(attributes).forEach(([key, value]) => node.setAttribute(key, value));
  return node;
}

export function createHexLabels(map) {
  const layer = createNode("g", {
    class: "hex-labels",
    "aria-hidden": "true",
    "font-weight": nameText.weight,
    "text-anchor": "middle",
  });
  let areas = [];
  let limits = null;
  let drawn = false;
  let areaWidth = 0;
  let measure = null;
  let shapes = new WeakMap();
  let fits = new WeakMap();

  // Fits depend only on an area's shape, its name and the length of its value.
  function getFit({ cell, name, value, rings, centre }) {
    const known = fits.get(cell);
    if (known?.name === name && known.length === value.length) return known;
    let shape = null;
    let fit = null;
    if (centre) {
      const inside = fitName(name, value.length, measure);
      if (inside.spare >= -nearer) fit = { ...inside, x: centre[0], y: centre[1] };
    }
    if (!fit) {
      shape = shapes.get(cell) ?? describeShape(rings);
      shapes.set(cell, shape);
      if (!centre) fit = fitShape(shape, name, value.length, measure);
    }
    const result = fit
      ? { name, length: value.length, fit, boxes: labelBoxes(fit, value.length, measure) }
      : { name, length: value.length, shape, callout: fitCallout(name, value.length, measure) };
    fits.set(cell, result);
    return result;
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

  function drawText(area, fit, x, y) {
    area.text = createNode("text", { transform: `translate(${x},${y})` });
    writeLabel(area.text, fit, area.value);
    return area.text;
  }

  function drawCallout(area, fit, { x, y }, [fromX, fromY]) {
    const leader = createNode("line", { class: "hex-callout-leader", x1: fromX, y1: fromY, x2: x, y2: y });
    area.box = createNode("rect", {
      x: x - fit.width / 2, y: y - fit.height / 2, width: fit.width, height: fit.height, rx: calloutRadius,
    });
    area.callout = createNode("g", { class: "hex-callout" });
    area.callout.append(area.box, drawText(area, fit, x, y));
    passPointerTo(area.hex, area.callout);
    return [leader, area.callout];
  }

  function draw() {
    measure ??= createMeasure(map);
    const labelled = areas.filter(({ name }) => name).map((area) => ({ area, ...getFit(area) }));
    const inside = labelled.filter(({ fit }) => fit);
    const beside = labelled.filter(({ callout }) => callout);
    const text = beside.length ? inside.flatMap(({ fit, boxes }) => boxes.map((box) => ({
      left: box.left + fit.x, right: box.right + fit.x, top: box.top + fit.y, bottom: box.bottom + fit.y,
    }))) : [];
    const spots = placeCallouts(beside.map(({ shape, callout }) => ({ shape, fit: callout })), text, limits);
    const callouts = beside.map(({ area, shape, callout }, index) => {
      if (spots[index]) return drawCallout(area, callout, spots[index], shape.centre);
      console.warn(`The map has no room for the label of "${area.name}".`);
      return [];
    });
    layer.replaceChildren(
      ...callouts.map(([leader]) => leader).filter(Boolean),
      ...inside.map(({ area, fit }) => drawText(area, fit, fit.x, fit.y)),
      ...callouts.map(([, callout]) => callout).filter(Boolean),
    );
    drawn = true;
    paint();
  }

  // Matches text and callouts to the colours that their areas have now.
  function paint() {
    if (!drawn) return;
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

  function update() {
    const visible = areaWidth > 0 && areaWidth * zoomPan.getScale(map.id) >= showAt;
    if (visible && !drawn) draw();
    layer.classList.toggle("is-visible", visible);
  }

  // Call after the map draws its hexes. Outlines and centres are in the units of the map's
  // data, with y upwards, and project converts them to CSS pixels.
  function render({ cells, hexes, getOutline, getName, getValue, hexWidth, project, width, height }) {
    const outlines = cells.map((cell) => (hexWidth ? null : getOutline(cell)));
    const typical = hexWidth || typicalWidth(outlines);
    if (!typical) return;
    const scale = labelWidth / typical;
    const [originX, originY] = project([0, 0]);
    const pixels = (project([typical, 0])[0] - originX) / labelWidth;
    areas = cells.map((cell, index) => {
      const reading = getValue(cell);
      const centre = hexWidth ? [cell.cx * scale, -cell.cy * scale] : null;
      return {
        cell,
        hex: hexes[index],
        name: getName(cell) || "",
        value: Number.isFinite(reading) ? reading.toFixed(1) : "",
        centre,
        rings: centre ? [hexagon(...centre)]
          : outlines[index].map((ring) => ring.map(([x, y]) => [x * scale, -y * scale])),
      };
    });
    limits = {
      left: -originX / pixels + mapMargin,
      right: (width - originX) / pixels - mapMargin,
      top: -originY / pixels + mapMargin,
      bottom: (height - originY) / pixels - mapMargin,
    };
    drawn = false;
    layer.replaceChildren();
    layer.setAttribute("transform", `translate(${originX},${originY}) scale(${pixels})`);
    layer.style.setProperty("--label-unit", pixels);
    map.append(layer);
    areaWidth = typical * pixels * scale;
    zoomPan.setAreaWidth(map.id, areaWidth);
    update();
  }

  zoomPan.onViewChange(map.id, update);
  // Text measured before its font loaded may not fit.
  document.fonts?.addEventListener("loadingdone", () => {
    fits = new WeakMap();
    if (!drawn) return;
    drawn = false;
    update();
  });

  return Object.freeze({ render, paint });
}
