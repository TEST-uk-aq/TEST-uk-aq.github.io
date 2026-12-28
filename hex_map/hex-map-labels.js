// Draws the name and average value inside every area on a website map once people zoom in far
// enough. All labels appear and disappear together, and grow and shrink with the map.
import { createMeasure, nameText, textColour, writeLabel } from "./hex-map-label-text.js";
import {
  describeShape, fitShape, moveShape, nameSize, typicalWidth,
} from "./hex-map-label-placement.js";
import zoomPan from "./hex-map-zoom-pan.js";

const SVG = "http://www.w3.org/2000/svg";
// Labels show from this zoom, relative to the starting view, if a typical area is also at
// least this wide on screen in CSS pixels.
const showFrom = { zoom: 1.9, areaWidth: 90 };
// The largest zoom lets a typical area reach this width, and every name reach this size with
// a value of this many characters.
const atLargest = { areaWidth: 130, nameSize: 10, valueLength: 5 };

export function createHexLabels(map) {
  const layer = document.createElementNS(SVG, "g");
  layer.setAttribute("class", "hex-labels");
  layer.setAttribute("aria-hidden", "true");
  layer.setAttribute("font-weight", nameText.weight);
  layer.setAttribute("text-anchor", "middle");
  const shapes = new WeakMap();
  let areas = [];
  let measure = null;
  // How many CSS pixels one unit of the map's data covers in the starting view.
  let unit = 0;
  let areaWidth = 0;
  let showScale = Infinity;
  let smallest = {};
  let drawn = false;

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

  // The scale of full-size text in the map's units. Text is in proportion to the typical area:
  // it has its full size on screen when that area is showFrom.areaWidth wide.
  const textScale = () => areaWidth / (showFrom.areaWidth * unit);

  function draw() {
    layer.replaceChildren(...areas.flatMap((area) => {
      const { shape, name, value } = area;
      const fit = name && fitShape(shape, name, value.length, measure, textScale());
      if (!fit) return [];
      area.text = document.createElementNS(SVG, "text");
      area.text.setAttribute("transform", `translate(${fit.x},${fit.y}) scale(${fit.scale})`);
      writeLabel(area.text, fit, value);
      return [area.text];
    }));
    drawn = true;
    paint();
  }

  // Matches text to the colours that the areas have now.
  function paint() {
    if (!drawn) return;
    const style = getComputedStyle(map);
    const noData = style.getPropertyValue("--no-data").trim();
    const background = style.getPropertyValue("--map-wrap").trim();
    areas.forEach(({ hex, text }) => {
      if (!text) return;
      const own = hex.style.fill || hex.getAttribute("fill");
      const fill = !own || own.startsWith("var(") ? noData : own;
      // Areas that are not selected are drawn at half opacity.
      const shown = hex.classList.contains("is-dimmed") ? d3.interpolateRgb(background, fill)(0.5) : fill;
      text.setAttribute("fill", textColour(shown));
    });
  }

  function update() {
    const shown = zoomPan.getScale(map.id) >= showScale;
    if (shown && !drawn) draw();
    layer.classList.toggle("is-visible", shown);
  }

  // Does not depend on the readings, so the limit stays the same while they load or change.
  function setMaxScale(cells) {
    // Measured from full-size text at the zoom where labels first show.
    const largest = 1 / (unit * showScale);
    if (smallest.cells !== cells || smallest.largest !== largest) {
      const scale = areas.reduce((least, { shape, name }) => (
        (name && fitShape(shape, name, atLargest.valueLength, measure, least)?.scale) || least
      ), largest);
      smallest = { cells, largest, scale };
    }
    zoomPan.setMaxScale(map.id, Math.max(
      atLargest.areaWidth / areaWidth,
      atLargest.nameSize / (nameSize * smallest.scale * unit),
    ));
  }

  // Call after the map draws its hexes. Outlines and centres are in the units of the map's
  // data, with y upwards, and project converts them to CSS pixels. A map of single hexes
  // gives the outline of one around the origin instead of an outline for each area.
  function render({ cells, hexes, getOutline, hexOutline, getName, getValue, project }) {
    if (!cells.length) return;
    measure ??= createMeasure(map);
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
    unit = project([1, 0])[0] - x;
    areaWidth = typicalWidth(hexOutline ? [[hexOutline]] : cells.map(getOutline)) * unit;
    showScale = Math.max(showFrom.zoom, showFrom.areaWidth / areaWidth);
    drawn = false;
    layer.replaceChildren();
    layer.setAttribute("transform", `translate(${x},${y}) scale(${unit})`);
    map.append(layer);
    setMaxScale(cells);
    update();
  }

  zoomPan.onViewChange(map.id, update);
  // Text measured before its font loaded may not fit.
  document.fonts?.addEventListener("loadingdone", () => {
    if (!smallest.cells) return;
    const { cells } = smallest;
    smallest = {};
    setMaxScale(cells);
    drawn = false;
    update();
  });

  return Object.freeze({ render, paint });
}
