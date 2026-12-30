// Neighbouring hexes share edges, so a later hex paints over an earlier hex's outline.
// Draw hover outlines above the hexes and selection outlines above the region boundaries,
// leaving the hexes themselves in their original order.
export function syncHexOutlines(svgNode) {
  const hoverLayer = svgNode?.querySelector(".hex-outlines:not(.hex-selected-outlines)");
  const selectedLayer = svgNode?.querySelector(".hex-selected-outlines");
  if (!hoverLayer || !selectedLayer) return;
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
