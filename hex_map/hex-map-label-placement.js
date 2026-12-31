// Finds room for names and values inside areas of any shape. Shapes and places are in the
// units of the map's data, with y downwards.
import { lineBreaks, nameText, valueText, widestValue } from "./hex-map-label-text.js";

// Text sizes before a label is shrunk to fit.
export const nameSize = 12;
const valueSize = 18;
// Space between text and the edge of its area, and between a name and its value.
const inset = 3;
const gap = 3;
const shrink = 0.96;

/* Geometry */

// Whether any part of a line is inside a box.
function crosses([x1, y1, x2, y2], { left, right, top, bottom }) {
  let from = 0;
  let to = 1;
  for (const [start, change, low, high] of [[x1, x2 - x1, left, right], [y1, y2 - y1, top, bottom]]) {
    if (Math.abs(change) < 1e-9) {
      if (start <= low || start >= high) return false;
    } else {
      const a = (low - start) / change;
      const b = (high - start) / change;
      from = Math.max(from, Math.min(a, b));
      to = Math.min(to, Math.max(a, b));
      if (from >= to) return false;
    }
  }
  return true;
}

const move = (box, x, y) => ({ left: box.left + x, right: box.right + x, top: box.top + y, bottom: box.bottom + y });
const scaleBox = (box, by) => ({ left: box.left * by, right: box.right * by, top: box.top * by, bottom: box.bottom * by });
const grow = (box, by) => ({ left: box.left - by, right: box.right + by, top: box.top - by, bottom: box.bottom + by });

function contains(edges, x, y) {
  let inside = false;
  for (const [x1, y1, x2, y2] of edges) {
    if ((y1 > y) !== (y2 > y) && x < (x2 - x1) * (y - y1) / (y2 - y1) + x1) inside = !inside;
  }
  return inside;
}

function distanceTo([x1, y1, x2, y2], x, y) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const along = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x1 + along * dx - x, y1 + along * dy - y);
}

function ringArea(ring) {
  return Math.abs(ring.reduce((sum, [x, y], index) => {
    const [nextX, nextY] = ring[(index + 1) % ring.length];
    return sum + x * nextY - nextX * y;
  }, 0) / 2);
}

// The width of a pointy-topped hex with the median area of these shapes.
export function typicalWidth(shapes) {
  const areas = shapes.map((rings) => rings.reduce((sum, ring) => sum + ringArea(ring), 0)).sort((a, b) => a - b);
  if (!areas.length) return 0;
  const middle = (areas.length - 1) / 2;
  return Math.sqrt((areas[Math.floor(middle)] + areas[Math.ceil(middle)]) / Math.sqrt(3));
}

// The places inside a shape where a label could be centred, starting with the roomiest
// and then the nearest to it. Shapes in several parts have places in all of them.
export function describeShape(rings) {
  const edges = rings.flatMap((ring) => ring.map((point, index) => [...point, ...ring[(index + 1) % ring.length]]));
  const xs = edges.map(([x]) => x);
  const ys = edges.map(([, y]) => y);
  const box = { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
  const middle = [(box.left + box.right) / 2, (box.top + box.bottom) / 2];
  const step = Math.sqrt(rings.reduce((sum, ring) => sum + ringArea(ring), 0)) / 16;
  const across = Math.ceil((box.right - box.left) / 2 / step);
  const down = Math.ceil((box.bottom - box.top) / 2 / step);
  const places = [];
  let centre = middle;
  let most = -Infinity;
  for (let row = -down; row <= down; row += 1) {
    for (let column = -across; column <= across; column += 1) {
      const x = middle[0] + column * step;
      const y = middle[1] + row * step;
      if (!contains(edges, x, y)) continue;
      places.push([x, y]);
      const room = Math.min(...edges.map((edge) => distanceTo(edge, x, y)))
        - 0.05 * Math.hypot(x - middle[0], y - middle[1]);
      if (room > most) {
        most = room;
        centre = [x, y];
      }
    }
  }
  const away = ([x, y]) => Math.hypot(x - centre[0], y - centre[1]);
  places.sort((a, b) => away(a) - away(b));
  return { edges, box, places };
}

export function moveShape({ edges, box, places }, x, y) {
  return {
    edges: edges.map(([x1, y1, x2, y2]) => [x1 + x, y1 + y, x2 + x, y2 + y]),
    box: move(box, x, y),
    places: places.map(([placeX, placeY]) => [placeX + x, placeY + y]),
  };
}

/* Text */

// A name with its value directly below, centred together.
function stack(lines, valueLength, measure) {
  const lineHeight = nameText.lineHeight * nameSize;
  const digits = valueSize * valueText.digitHeight;
  const height = lines.length * lineHeight + (valueLength ? gap + digits : 0);
  const ys = lines.map((_, index) => (index + 0.5) * lineHeight - height / 2);
  const valueY = (height - digits) / 2;
  const row = (width, y, tall) => grow({ left: -width / 2, right: width / 2, top: y - tall / 2, bottom: y + tall / 2 }, inset);
  const rows = lines.map((line, index) => row(measure(line, { weight: nameText.weight, size: nameSize }), ys[index], nameSize));
  if (valueLength) rows.push(row(widestValue(valueLength, measure, valueSize), valueY, digits));
  return { lines, size: nameSize, ys, valueY, valueSize, rows, width: Math.max(...rows.map(({ right }) => right)) };
}

// The largest label that fits, up to the scale given, then the most central, then the one
// with the fewest and most even lines. The scale converts text sizes to the map's units.
// Text also keeps clear of the drawn width of its outline and any boundary lines given.
// If the strokes leave no interior space, no text size can fit.
export function fitShape({ edges, places }, name, valueLength, measure, largestScale, boundaries = [], outlineClearance = 0) {
  if (!places.length || !Number.isFinite(largestScale) || largestScale <= 0) return null;
  // A finite positive text size can only fit where its centre has some clear space.
  // Check this once so a very thin area cannot make the shrinking loop run forever.
  if (!places.some(([x, y]) => {
    const point = { left: x, right: x, top: y, bottom: y };
    const inner = grow(point, outlineClearance + 1e-8);
    return !edges.some((edge) => crosses(edge, inner))
      && !boundaries.some(({ edge, clear }) => crosses(edge, grow(point, clear + 1e-8)));
  })) return null;
  const layouts = lineBreaks(name).map((lines) => stack(lines, valueLength, measure))
    .sort((a, b) => a.lines.length - b.lines.length || a.width - b.width);
  for (let scale = largestScale; ; scale *= shrink) {
    const scaled = layouts.map((layout) => ({ layout, rows: layout.rows.map((row) => scaleBox(row, scale)) }));
    for (const [x, y] of places) {
      const found = scaled.find(({ rows }) => rows.every((row) => {
        const placed = move(row, x, y);
        const clearOutline = grow(placed, outlineClearance);
        return contains(edges, x, (placed.top + placed.bottom) / 2) && !edges.some((edge) => crosses(edge, clearOutline))
          && !boundaries.some(({ edge, clear }) => crosses(edge, grow(placed, clear)));
      }));
      if (found) return { ...found.layout, x, y, scale };
    }
  }
}
