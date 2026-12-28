// Neighbouring hexes share edges, so a later hex paints over an earlier hex's outline.
// Draw the hovered and selected outlines again in a layer above the hexes, leaving the
// hexes themselves in their original order.
export function syncHexOutlines(svgNode) {
  const layer = svgNode?.querySelector(".hex-outlines");
  if (!layer) return;
  svgNode.querySelectorAll(".hex.is-outlined").forEach((hex) => hex.classList.remove("is-outlined"));
  // Selected outlines come last so they sit above a neighbouring hover outline.
  const hexes = [
    ...svgNode.querySelectorAll(".hex.is-hovered:not(.is-selected)"),
    ...svgNode.querySelectorAll(".hex.is-selected")
  ];
  layer.replaceChildren(...hexes.map((hex) => {
    const outline = document.createElementNS(hex.namespaceURI, hex.localName);
    const geometry = hex.localName === "polygon" ? "points" : "d";
    outline.setAttribute(geometry, hex.getAttribute(geometry));
    outline.setAttribute("class", "hex-outline");
    outline.classList.add(hex.classList.contains("is-selected") ? "is-selected" : "is-hovered");
    outline.classList.toggle("is-dimmed", hex.classList.contains("is-dimmed"));
    hex.classList.add("is-outlined");
    return outline;
  }));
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
