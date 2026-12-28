// Finds room for names and values inside areas of any shape, and in blank space beside areas
// that are too small for them. Shapes and places are in the units of the map's data, with y
// downwards. Text has a fixed size on screen, so each fit is given how much one CSS pixel
// covers at the current zoom.
import { lineBreaks, nameText, valueText, widestValue } from "./hex-map-label-text.js";

const nameSizes = [12, 11.5, 11, 10.5, 10];
const valueSize = 18;
// Space between text and the edge of its area, and between a name and its value.
const inset = 3;
const gap = 3;
// The leader line runs from the edge of the area to the callout, so these are its lengths.
const callout = { padX: 7, padY: 5, nearest: 8, farthest: 60, step: 8, clear: 4 };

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
const scaleBox = (box, by) => ({ left: box.left * by, right: box.right * by, top: box.top * by, bottom: box.bottom * by });
const grow = (box, by) => ({ left: box.left - by, right: box.right + by, top: box.top - by, bottom: box.bottom + by });

function contains(edges, x, y) {
  let inside = false;
  for (const [x1, y1, x2, y2] of edges) {
    if ((y1 > y) !== (y2 > y) && x < (x2 - x1) * (y - y1) / (y2 - y1) + x1) inside = !inside;
  }
  return inside;
}

function nearestPoint([x1, y1, x2, y2], x, y) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const along = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy || 1)));
  return [x1 + along * dx, y1 + along * dy];
}

function nearestOnOutline(edges, x, y) {
  let nearest = null;
  let least = Infinity;
  edges.forEach((edge) => {
    const point = nearestPoint(edge, x, y);
    const distance = Math.hypot(point[0] - x, point[1] - y);
    if (distance < least) {
      least = distance;
      nearest = point;
    }
  });
  return { point: nearest, distance: least };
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
      const room = nearestOnOutline(edges, x, y).distance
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

/* Text inside areas */

// A name with its value directly below, centred together. Sizes are in CSS pixels.
function stack(lines, size, valueLength, measure) {
  const lineHeight = nameText.lineHeight * size;
  const digits = valueSize * valueText.digitHeight;
  const height = lines.length * lineHeight + (valueLength ? gap + digits : 0);
  const ys = lines.map((_, index) => (index + 0.5) * lineHeight - height / 2);
  const valueY = (height - digits) / 2;
  const row = (width, y, tall) => ({ left: -width / 2, right: width / 2, top: y - tall / 2, bottom: y + tall / 2 });
  const rows = lines.map((line, index) => row(measure(line, { weight: nameText.weight, size }), ys[index], size));
  if (valueLength) rows.push(row(widestValue(valueLength, measure, valueSize), valueY, digits));
  return { lines, size, ys, valueY, valueSize, rows, height, width: 2 * Math.max(...rows.map(({ right }) => right)) };
}

// The largest name that fits, then the most central, then the fewest and most even lines.
// Null when the shape has no room for the name and value.
export function fitShape({ edges, box, places }, name, valueLength, measure, pixel, sizes = nameSizes) {
  const options = lineBreaks(name);
  for (const size of sizes) {
    const layouts = options.map((lines) => stack(lines, size, valueLength, measure))
      .filter(({ width, height }) => width * pixel < box.right - box.left && height * pixel < box.bottom - box.top)
      .sort((a, b) => a.lines.length - b.lines.length || a.width - b.width)
      .map((layout) => ({
        ...layout,
        cleared: layout.rows.map((row) => scaleBox(grow(row, inset), pixel)),
      }));
    if (!layouts.length) continue;
    for (const [x, y] of places) {
      const layout = layouts.find(({ cleared }) => cleared.every((row) => {
        const placed = move(row, x, y);
        return contains(edges, x, (placed.top + placed.bottom) / 2) && !edges.some((edge) => crosses(edge, placed));
      }));
      if (layout) return { ...layout, x, y };
    }
  }
  return null;
}

// The size of one CSS pixel at which every name fits inside its area with a value of this
// many characters. It is no larger than the one given.
export function pixelForAll(areas, valueLength, measure, largest) {
  return areas.reduce((pixel, { shape, name }) => {
    if (!name || !shape.places.length) return pixel;
    let smaller = pixel;
    while (!fitShape(shape, name, valueLength, measure, smaller, nameSizes.slice(-1))) smaller /= 1.05;
    return smaller;
  }, largest);
}

/* Callouts */

function fitCallout(name, valueLength, measure) {
  const layouts = lineBreaks(name).map((lines) => stack(lines, nameSizes[0], valueLength, measure));
  const best = layouts.reduce((least, next) => (
    next.width + next.height < least.width + least.height ? next : least
  ));
  return { ...best, width: best.width + 2 * callout.padX, height: best.height + 2 * callout.padY };
}

// Places a callout beside each area in blank space: inside the frame, close to the area,
// and clear of every shape, every blocked box and the other callouts. Areas without such a
// space have no callout.
export function placeCallouts(areas, shapes, blocked, frame, measure, pixel) {
  const clear = callout.clear * pixel;
  const step = callout.step * pixel;
  const taken = blocked.map((box) => grow(box, clear));
  const covers = ({ box, edges }, target) => overlaps(box, target)
    && (contains(edges, (target.left + target.right) / 2, (target.top + target.bottom) / 2)
      || edges.some((edge) => crosses(edge, target)));

  return areas.flatMap((area) => {
    const { shape, name, value } = area;
    const fit = fitCallout(name, value.length, measure);
    const halfWidth = fit.width * pixel / 2;
    const halfHeight = fit.height * pixel / 2;
    const reach = callout.farthest * pixel;
    const left = Math.max(frame.left, shape.box.left - reach - 2 * halfWidth) + halfWidth;
    const right = Math.min(frame.right, shape.box.right + reach + 2 * halfWidth) - halfWidth;
    const top = Math.max(frame.top, shape.box.top - reach - 2 * halfHeight) + halfHeight;
    const bottom = Math.min(frame.bottom, shape.box.bottom + reach + 2 * halfHeight) - halfHeight;
    const near = { left: left - halfWidth, right: right + halfWidth, top: top - halfHeight, bottom: bottom + halfHeight };
    const around = shapes.filter((other) => overlaps(other.box, near));
    const spots = [];
    for (let y = top; y <= bottom; y += step) {
      for (let x = left; x <= right; x += step) {
        const [fromX, fromY] = nearestOnOutline(shape.edges, x, y).point;
        const length = Math.hypot(
          Math.max(0, Math.abs(x - fromX) - halfWidth), Math.max(0, Math.abs(y - fromY) - halfHeight),
        );
        if (length < callout.nearest * pixel || length > reach) continue;
        if (fromX < frame.left || fromX > frame.right || fromY < frame.top || fromY > frame.bottom) continue;
        spots.push({ x, y, fromX, fromY, length });
      }
    }
    spots.sort((a, b) => a.length - b.length);
    const spot = spots.find(({ x, y, fromX, fromY }) => {
      const box = grow({ left: x - halfWidth, right: x + halfWidth, top: y - halfHeight, bottom: y + halfHeight }, clear);
      const line = [fromX, fromY, x, y];
      if (taken.some((other) => overlaps(box, other) || crosses(line, other))) return false;
      if (around.some((other) => covers(other, box))) return false;
      // The rest of the line is behind the callout or beside its own area.
      const points = Math.ceil(Math.hypot(x - fromX, y - fromY) / (2 * pixel));
      for (let index = 1; index < points; index += 1) {
        const pointX = fromX + (x - fromX) * index / points;
        const pointY = fromY + (y - fromY) * index / points;
        if (around.some(({ edges }) => contains(edges, pointX, pointY))) return false;
      }
      return true;
    });
    if (!spot) return [];
    const { x, y, fromX, fromY } = spot;
    taken.push(
      { left: x - halfWidth, right: x + halfWidth, top: y - halfHeight, bottom: y + halfHeight },
      { left: Math.min(x, fromX), right: Math.max(x, fromX), top: Math.min(y, fromY), bottom: Math.max(y, fromY) },
    );
    return [{ area, fit, ...spot }];
  });
}
