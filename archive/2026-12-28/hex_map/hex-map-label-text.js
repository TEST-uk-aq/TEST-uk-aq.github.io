// Names and values drawn inside hexes. The livestream tour and the website maps share
// these sizes, line breaks and colours.

const SVG = "http://www.w3.org/2000/svg";
// Text is laid out for a hex this wide, and scaled with the map.
export const labelWidth = 110;
export const nameText = { weight: 600, sizes: [13, 12.5, 12, 11.5, 11, 10.5, 10], lineHeight: 1.12 };
export const valueText = { weight: 800, size: 23, digitHeight: 0.72 };
// Distances from the centre of a hex when it shows a value. The value has the same place
// in almost every hex, and only moves down to make room for a long name.
const withValue = { name: -11, value: 24, gap: 5, shifts: [0, 2, 4, 6, 8] };
// Clear of the widest boundary.
export const textInset = 8.5;

// Every way to break a name at its spaces and hyphens, with the fewest lines first.
export function lineBreaks(name) {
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
  const side = (labelWidth - 2 * textInset) / Math.sqrt(3);
  return Math.min(Math.sqrt(3) * side, 2 * Math.sqrt(3) * (side - distance));
}

// The widest value with this many characters.
export function widestValue(valueLength, measure, size = valueText.size) {
  return valueLength ? measure(`${"8".repeat(valueLength - 2)}.8`, { weight: valueText.weight, size }) : 0;
}

// The largest name that fits, then the least movement of the value, then the fewest
// lines, then the most even lines. Without a value, the name is in the centre.
// If nothing fits, this is the closest, and its spare width is negative.
export function fitName(name, valueLength, measure) {
  const options = lineBreaks(name);
  const digits = valueText.size * valueText.digitHeight / 2;
  const valueWidth = widestValue(valueLength, measure);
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

// Replaces the text in a node with a name and value laid out by a fit.
export function writeLabel(node, { lines, size, ys, valueY, valueSize = valueText.size }, value) {
  node.replaceChildren(...lines.map((line, index) => createLine(line, ys[index], size)));
  if (!value) return;
  const span = createLine(value, valueY, valueSize);
  span.setAttribute("font-weight", valueText.weight);
  node.append(span);
}

// Measures text in the font of a map.
export function createMeasure(map) {
  const { fontFamily } = getComputedStyle(map);
  const context = document.createElement("canvas").getContext("2d");
  return (line, { weight, size }) => {
    context.font = `${weight} ${size}px ${fontFamily}`;
    return context.measureText(line).width;
  };
}

// Whichever of black and white contrasts more always has a ratio of at least 4.5:1.
export function textColour(fill) {
  if (!fill) return "#000";
  const { r, g, b } = d3.rgb(fill);
  const [red, green, blue] = [r, g, b].map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  return (luminance + 0.05) ** 2 > 1.05 * 0.05 ? "#000" : "#fff";
}
