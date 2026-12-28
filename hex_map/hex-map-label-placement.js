// Finds room for names and values inside areas of any shape, and beside areas that are
// too small for them. Everything is in label units, where a typical area is labelWidth wide.
import { labelWidth, lineBreaks, nameText, valueText, widestValue } from "./hex-map-label-text.js";

// Space between text and the edge of its area, and between a name and its value.
const inset = 3;
const gap = 4;
// Awkward shapes try each name size, then smaller values below the smallest name.
const shapeSizes = [
  ...nameText.sizes.map((size) => ({ size, valueSize: valueText.size })),
  ...[21, 19, 17].map((valueSize) => ({ size: nameText.sizes.at(-1), valueSize })),
];
const callout = { padX: 7, padY: 6, lines: 2, leader: 12, clear: 4 };
// Distances to search around an area for its callout, nearest first.
const searches = [{ reach: 240, step: 6 }, { reach: 2400, step: 30 }];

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

const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const move = (box, x, y) => ({ left: box.left + x, right: box.right + x, top: box.top + y, bottom: box.bottom + y });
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

export function ringArea(ring) {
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
  const area = rings.reduce((sum, ring) => sum + ringArea(ring), 0);
  const step = Math.max(2.5, Math.min(12, Math.sqrt(area) / 16));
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
  return { edges, box, centre, places };
}

/* Text inside areas */

// The boxes around the lines of a fitted label, relative to its centre.
export function labelBoxes({ lines, size, ys, valueY, valueSize = valueText.size }, valueLength, measure) {
  const box = (width, y, height) => ({ left: -width / 2, right: width / 2, top: y - height / 2, bottom: y + height / 2 });
  const boxes = lines.map((line, index) => box(measure(line, { weight: nameText.weight, size }), ys[index], size));
  if (valueLength) boxes.push(box(widestValue(valueLength, measure, valueSize), valueY, valueSize * valueText.digitHeight));
  return boxes;
}

// A name with its value directly below, centred together.
function stack(lines, { size, valueSize }, valueLength, measure) {
  const lineHeight = nameText.lineHeight * size;
  const digits = valueSize * valueText.digitHeight;
  const height = lines.length * lineHeight + (valueLength ? gap + digits : 0);
  const fit = {
    lines,
    size,
    ys: lines.map((_, index) => (index + 0.5) * lineHeight - height / 2),
    valueY: (height - digits) / 2,
    valueSize,
  };
  const boxes = labelBoxes(fit, valueLength, measure);
  return { ...fit, boxes, height, width: 2 * Math.max(...boxes.map(({ right }) => right)) };
}

// The largest text that fits, then the most central, then the fewest and most even lines.
// Null when the shape has no room for the name and value.
export function fitShape({ edges, box, places }, name, valueLength, measure) {
  const options = lineBreaks(name);
  for (const sizes of shapeSizes) {
    const layouts = options.map((lines) => stack(lines, sizes, valueLength, measure))
      .filter(({ width, height }) => width < box.right - box.left && height < box.bottom - box.top)
      .sort((a, b) => a.lines.length - b.lines.length || a.width - b.width);
    if (!layouts.length) continue;
    for (const [x, y] of places) {
      const layout = layouts.find(({ boxes }) => boxes.every((line) => {
        const placed = move(line, x, y);
        const cleared = grow(placed, inset);
        return contains(edges, x, (placed.top + placed.bottom) / 2) && !edges.some((edge) => crosses(edge, cleared));
      }));
      if (layout) return { ...layout, x, y };
    }
  }
  return null;
}

/* Callouts */

// The most compact name and value, in at most two lines unless the name needs more.
export function fitCallout(name, valueLength, measure) {
  const layouts = lineBreaks(name).map((lines) => stack(lines, shapeSizes[0], valueLength, measure));
  const short = layouts.filter(({ lines }) => lines.length <= callout.lines);
  const layout = short.reduce((best, next) => (
    next.width + next.height < best.width + best.height ? next : best
  ));
  return { ...layout, width: layout.width + 2 * callout.padX, height: layout.height + 2 * callout.padY };
}

// Places each callout as near its area as it can go without covering text, another
// callout or its leader line, or another area that needs a callout. Leader lines avoid text
// too, unless there is no other way, and then pass behind it. Places depend only on the
// map, so callouts stay put while it moves. Limits keep them on the map.
export function placeCallouts(areas, textBoxes, limits) {
  const text = textBoxes.map((box) => grow(box, callout.clear));
  const placed = [];
  return areas.map(({ shape, fit }) => {
    const [fromX, fromY] = shape.centre;
    const others = areas.filter((area) => area.shape !== shape).map((area) => area.shape);
    const half = { left: -fit.width / 2, right: fit.width / 2, top: -fit.height / 2, bottom: fit.height / 2 };
    const covers = (box, x, y, { box: around, edges }) => overlaps(box, around)
      && (contains(edges, x, y) || edges.some((edge) => crosses(edge, box)));

    function findSpot({ reach, step }, leaderAvoidsText) {
      const spots = [];
      const count = Math.floor(reach / step);
      for (let row = -count; row <= count; row += 1) {
        for (let column = -count; column <= count; column += 1) {
          const x = fromX + column * step;
          const y = fromY + row * step;
          const box = move(half, x, y);
          if (box.left < limits.left || box.right > limits.right
              || box.top < limits.top || box.bottom > limits.bottom) continue;
          const leader = Math.hypot(
            Math.max(0, Math.abs(x - fromX) - half.right),
            Math.max(0, Math.abs(y - fromY) - half.bottom),
          );
          if (leader >= callout.leader) spots.push({ x, y, box, leader });
        }
      }
      spots.sort((a, b) => a.leader - b.leader);
      return spots.find(({ x, y, box }) => {
        const line = [fromX, fromY, x, y];
        return !text.some((other) => overlaps(box, other) || (leaderAvoidsText && crosses(line, other)))
          && !placed.some((other) => overlaps(box, other.box) || crosses(line, other.box) || crosses(other.line, box))
          && !others.some((other) => covers(box, x, y, other));
      });
    }

    const [near, far] = searches;
    const spot = findSpot(near, true) ?? findSpot(near, false) ?? findSpot(far, false);
    if (!spot) return null;
    placed.push({ box: grow(spot.box, callout.clear), line: [fromX, fromY, spot.x, spot.y] });
    return { x: spot.x, y: spot.y };
  });
}

export const hexagon = (x, y) => {
  const halfWidth = labelWidth / 2;
  const side = labelWidth / Math.sqrt(3);
  return [
    [x, y - side], [x + halfWidth, y - side / 2], [x + halfWidth, y + side / 2],
    [x, y + side], [x - halfWidth, y + side / 2], [x - halfWidth, y - side / 2],
  ];
};
