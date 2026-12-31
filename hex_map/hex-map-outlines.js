// Neighbouring hexes share edges, so a later hex paints over an earlier hex's outline.
// Draw hover outlines above the hexes and selection outlines above the region boundaries,
// leaving the hexes themselves in their original order.
// A copy of each hex with a value, in a layer under the hexes, gives a theme something other
// than the map background to fade towards. A redraw clears the SVG, so it is made again.
function addHexBacking(svgNode) {
  if (svgNode.querySelector(".hex-backing")) return;
  const hexes = svgNode.querySelectorAll(".hex.has-data");
  if (!hexes.length) return;
  const layer = document.createElementNS(svgNode.namespaceURI, "g");
  layer.setAttribute("class", "hex-backing");
  layer.append(...Array.from(hexes, (hex) => {
    const copy = document.createElementNS(hex.namespaceURI, hex.localName);
    const geometry = hex.localName === "polygon" ? "points" : "d";
    copy.setAttribute(geometry, hex.getAttribute(geometry));
    return copy;
  }));
  hexes[0].parentNode.before(layer);
}

export function syncHexOutlines(svgNode) {
  const hoverLayer = svgNode?.querySelector(".hex-outlines:not(.hex-selected-outlines)");
  const selectedLayer = svgNode?.querySelector(".hex-selected-outlines");
  if (!hoverLayer || !selectedLayer) return;
  addHexBacking(svgNode);
  svgNode.querySelectorAll(".hex.is-outlined").forEach((hex) => hex.classList.remove("is-outlined"));
  const createOutline = (hex) => {
    const outline = document.createElementNS(hex.namespaceURI, hex.localName);
    const geometry = hex.localName === "polygon" ? "points" : "d";
    outline.setAttribute(geometry, hex.getAttribute(geometry));
    outline.setAttribute("class", "hex-outline");
    outline.classList.add(hex.classList.contains("is-selected") ? "is-selected" : "is-hovered");
    outline.classList.toggle("is-dimmed", hex.classList.contains("is-dimmed"));
    hex.classList.add("is-outlined");
    return outline;
  };
  hoverLayer.replaceChildren(...Array.from(svgNode.querySelectorAll(".hex.is-hovered:not(.is-selected)"), createOutline));
  selectedLayer.replaceChildren(...Array.from(svgNode.querySelectorAll(".hex.is-selected"), createOutline));
}

export function trackHexHover(svgNode, hexes) {
  const setHovered = (hex, hovered) => {
    hex.classList.toggle("is-hovered", hovered);
    syncHexOutlines(svgNode);
  };
  hexes
    .on("mouseenter.outline", (event) => setHovered(event.currentTarget, true))
    .on("mouseleave.outline", (event) => setHovered(event.currentTarget, false));
}
