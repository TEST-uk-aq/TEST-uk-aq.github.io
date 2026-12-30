function initHexMapZoomPan(root) {
  "use strict";

  const MIN_SCALE = 0.8;
  // Each map sets the largest scale that its labels need, which is never below the minimum
  // here. The buttons reach it from the initial scale in a few presses.
  const LEAST_MAX_SCALE = 3;
  const PRESSES_TO_MAX = 5;
  // Preserve bounded map movement at the default scale on narrow screens.
  const MOBILE_INITIAL_PAN_RATIO = 0.25;
  const TAP_MOVE_THRESHOLD = 8;
  const CLICK_SUPPRESSION_MS = 220;
  const mobileLayoutQuery = typeof root.matchMedia === "function"
    ? root.matchMedia("(max-width: 767px)")
    : null;
  const touchInteractionQuery = typeof root.matchMedia === "function"
    ? root.matchMedia("(hover: none) and (pointer: coarse)")
    : null;

  function isNarrowScreen() {
    return Boolean(mobileLayoutQuery?.matches);
  }

  function usesTouchGestures() {
    return isNarrowScreen() || Boolean(touchInteractionQuery?.matches);
  }

  const maxScales = new Map();
  const mapState = new Map();
  const viewListeners = new Map();
  let limitScale = null;
  let resetMap = null;

  function getMaxScale(svgId) {
    return Math.max(LEAST_MAX_SCALE, maxScales.get(svgId) ?? 0);
  }

  function createHexMapZoomPanController() {
    const controls = Array.from(document.querySelectorAll("[data-map-zoom-controls]"));
    if (!controls.length) {
      return Object.freeze({});
    }

    const views = new Map();

    function getSvgElement(control) {
      const id = control.getAttribute("data-map-svg-id");
      if (!id) {
        return null;
      }
      return document.getElementById(id);
    }

    function clamp(value, min, max) {
      return Math.min(max, Math.max(min, value));
    }

    function getState(svgId) {
      const state = mapState.get(svgId);
      if (state) {
        return state;
      }
      const initial = { scale: 1, tx: 0, ty: 0 };
      mapState.set(svgId, initial);
      return initial;
    }

    function clampPan(viewport, state) {
      const width = viewport.clientWidth || 0;
      const height = viewport.clientHeight || 0;
      const mobileBaseTx = isNarrowScreen() ? width * MOBILE_INITIAL_PAN_RATIO : 0;
      const mobileBaseTy = isNarrowScreen() ? height * MOBILE_INITIAL_PAN_RATIO : 0;
      const maxTx = Math.max(mobileBaseTx, ((state.scale - 1) * width) / 2);
      const maxTy = Math.max(mobileBaseTy, ((state.scale - 1) * height) / 2);
      return {
        scale: state.scale,
        tx: clamp(state.tx, -maxTx, maxTx),
        ty: clamp(state.ty, -maxTy, maxTy),
      };
    }

    function applyTransform(svg, viewport, nextState, animate = false) {
      const clampedScale = clamp(nextState.scale, MIN_SCALE, getMaxScale(svg.id));
      const clampedState = clampPan(viewport, {
        scale: clampedScale,
        tx: nextState.tx,
        ty: nextState.ty,
      });
      mapState.set(svg.id, clampedState);
      svg.style.transformOrigin = "50% 50%";
      svg.style.transform = `translate(${clampedState.tx}px, ${clampedState.ty}px) scale(${clampedState.scale})`;
      svg.style.transition = animate ? "transform 0.18s ease" : "none";
      viewListeners.get(svg.id)?.();
    }

    function zoomAroundPoint(svg, viewport, factor, anchorX, anchorY, animate = false) {
      const current = getState(svg.id);
      const nextScale = clamp(current.scale * factor, MIN_SCALE, getMaxScale(svg.id));
      if (Math.abs(nextScale - current.scale) < 0.0001) {
        return;
      }
      const width = viewport.clientWidth || 0;
      const height = viewport.clientHeight || 0;
      const centerX = width / 2;
      const centerY = height / 2;
      const ratio = nextScale / current.scale;
      const nextTx = (current.tx * ratio) + ((anchorX - centerX) * (1 - ratio));
      const nextTy = (current.ty * ratio) + ((anchorY - centerY) * (1 - ratio));
      applyTransform(svg, viewport, {
        scale: nextScale,
        tx: nextTx,
        ty: nextTy,
      }, animate);
    }

    // Keeps whatever is in the middle of the view there.
    function zoomByButton(svg, viewport, factor) {
      zoomAroundPoint(
        svg, viewport, factor, viewport.clientWidth / 2, viewport.clientHeight / 2, true,
      );
    }

    function resetView(svg, viewport) {
      viewport.closest(".map-canvas-wrap")?.style.removeProperty("--map-viewport-transform");
      applyTransform(svg, viewport, { scale: 1, tx: 0, ty: 0 }, true);
    }

    controls.forEach((control) => {
      const svg = getSvgElement(control);
      if (!svg || !svg.id) {
        return;
      }
      const canvasWrap = control.closest(".map-canvas-wrap");
      const viewport = canvasWrap ? canvasWrap.querySelector(".map-svg-viewport") : null;
      if (!viewport) {
        return;
      }
      views.set(svg.id, { svg, viewport });
      resetView(svg, viewport);

      let drag = null;
      let suppressClickUntil = 0;
      let singleTouch = null;
      let touchGesture = null;
      let touchSequenceWasGesture = false;

      function getTouchByIdentifier(touches, identifier) {
        return Array.from(touches).find((touch) => touch.identifier === identifier) || null;
      }

      function getTouchMetrics(touches) {
        const first = touches[0];
        const second = touches[1];
        if (!first || !second) {
          return null;
        }
        const rect = viewport.getBoundingClientRect();
        return {
          distance: Math.max(1, Math.hypot(
            second.clientX - first.clientX,
            second.clientY - first.clientY,
          )),
          midpointX: ((first.clientX + second.clientX) / 2) - rect.left,
          midpointY: ((first.clientY + second.clientY) / 2) - rect.top,
        };
      }

      function beginTouchGesture(event) {
        const metrics = getTouchMetrics(event.touches);
        if (!metrics) {
          return false;
        }
        const current = getState(svg.id);
        touchGesture = {
          startDistance: metrics.distance,
          startMidpointX: metrics.midpointX,
          startMidpointY: metrics.midpointY,
          startScale: current.scale,
          startTx: current.tx,
          startTy: current.ty,
        };
        touchSequenceWasGesture = true;
        singleTouch = null;
        viewport.classList.add("is-dragging");
        suppressClickUntil = performance.now() + CLICK_SUPPRESSION_MS;
        event.preventDefault();
        return true;
      }

      control.addEventListener("click", (event) => {
        const button = event.target instanceof Element
          ? event.target.closest("[data-zoom-action]")
          : null;
        if (!button) {
          return;
        }
        const action = button.getAttribute("data-zoom-action");
        const step = getMaxScale(svg.id) ** (1 / PRESSES_TO_MAX);
        if (action === "in") {
          zoomByButton(svg, viewport, step);
          return;
        }
        if (action === "out") {
          zoomByButton(svg, viewport, 1 / step);
          return;
        }
        if (action === "reset") {
          resetView(svg, viewport);
        }
      });

      viewport.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) {
          return;
        }
        if (event.pointerType === "touch" && usesTouchGestures()) {
          return;
        }
        const current = getState(svg.id);
        if (current.scale <= 1.001) {
          return;
        }
        drag = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          startTx: current.tx,
          startTy: current.ty,
          moved: false,
        };
        viewport.classList.add("is-dragging");
      });

      viewport.addEventListener("wheel", (event) => {
        if (!(event.ctrlKey || event.metaKey)) {
          return;
        }
        const rect = viewport.getBoundingClientRect();
        if (!rect.width || !rect.height) {
          return;
        }
        const anchorX = event.clientX - rect.left;
        const anchorY = event.clientY - rect.top;
        const speed = 0.006;
        const factor = Math.exp(-event.deltaY * speed);
        zoomAroundPoint(svg, viewport, factor, anchorX, anchorY, false);
        event.preventDefault();
      }, { passive: false });

      let gestureStartScale = 1;
      viewport.addEventListener("gesturestart", (event) => {
        if (usesTouchGestures()) {
          return;
        }
        gestureStartScale = getState(svg.id).scale;
        event.preventDefault();
      }, { passive: false });

      viewport.addEventListener("gesturechange", (event) => {
        if (usesTouchGestures()) {
          return;
        }
        const rect = viewport.getBoundingClientRect();
        if (!rect.width || !rect.height) {
          return;
        }
        const anchorX = event.clientX - rect.left;
        const anchorY = event.clientY - rect.top;
        const targetScale = clamp(gestureStartScale * event.scale, MIN_SCALE, getMaxScale(svg.id));
        const current = getState(svg.id);
        const factor = targetScale / current.scale;
        zoomAroundPoint(svg, viewport, factor, anchorX, anchorY, false);
        event.preventDefault();
      }, { passive: false });

      viewport.addEventListener("touchstart", (event) => {
        if (!usesTouchGestures()) {
          return;
        }
        if (event.touches.length >= 2) {
          beginTouchGesture(event);
          return;
        }
        const touch = event.touches[0];
        if (!touch) {
          return;
        }
        touchGesture = null;
        touchSequenceWasGesture = false;
        singleTouch = {
          identifier: touch.identifier,
          startX: touch.clientX,
          startY: touch.clientY,
          moved: false,
        };
      }, { passive: false });

      viewport.addEventListener("touchmove", (event) => {
        if (!usesTouchGestures()) {
          return;
        }
        if (event.touches.length >= 2) {
          if (!touchGesture && !beginTouchGesture(event)) {
            return;
          }
          const metrics = getTouchMetrics(event.touches);
          if (!metrics || !touchGesture) {
            return;
          }
          const width = viewport.clientWidth || 0;
          const height = viewport.clientHeight || 0;
          if (!width || !height) {
            return;
          }
          const targetScale = clamp(
            touchGesture.startScale * (metrics.distance / touchGesture.startDistance),
            MIN_SCALE,
            getMaxScale(svg.id),
          );
          const ratio = targetScale / touchGesture.startScale;
          applyTransform(svg, viewport, {
            scale: targetScale,
            tx: (touchGesture.startTx * ratio)
              + ((touchGesture.startMidpointX - (width / 2)) * (1 - ratio))
              + (metrics.midpointX - touchGesture.startMidpointX),
            ty: (touchGesture.startTy * ratio)
              + ((touchGesture.startMidpointY - (height / 2)) * (1 - ratio))
              + (metrics.midpointY - touchGesture.startMidpointY),
          }, false);
          suppressClickUntil = performance.now() + CLICK_SUPPRESSION_MS;
          event.preventDefault();
          return;
        }
        if (!singleTouch) {
          return;
        }
        const touch = getTouchByIdentifier(event.touches, singleTouch.identifier);
        if (!touch) {
          return;
        }
        if (Math.hypot(
          touch.clientX - singleTouch.startX,
          touch.clientY - singleTouch.startY,
        ) > TAP_MOVE_THRESHOLD) {
          singleTouch.moved = true;
          suppressClickUntil = performance.now() + CLICK_SUPPRESSION_MS;
        }
      }, { passive: false });

      function endTouch(event) {
        if (!usesTouchGestures()) {
          return;
        }
        if (touchGesture && event.touches.length < 2) {
          suppressClickUntil = performance.now() + CLICK_SUPPRESSION_MS;
          touchGesture = null;
          viewport.classList.remove("is-dragging");
        }
        if (singleTouch && !getTouchByIdentifier(event.touches, singleTouch.identifier)) {
          if (singleTouch.moved) {
            suppressClickUntil = performance.now() + CLICK_SUPPRESSION_MS;
          }
          singleTouch = null;
        }
        if (touchSequenceWasGesture && event.touches.length === 0) {
          suppressClickUntil = performance.now() + CLICK_SUPPRESSION_MS;
          touchSequenceWasGesture = false;
        }
      }

      viewport.addEventListener("touchend", endTouch);
      viewport.addEventListener("touchcancel", endTouch);

      window.addEventListener("pointermove", (event) => {
        if (!drag || event.pointerId !== drag.pointerId) {
          return;
        }
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        if (!drag.moved && Math.hypot(dx, dy) > 3) {
          drag.moved = true;
        }
        if (!drag.moved) {
          return;
        }
        applyTransform(svg, viewport, {
          scale: getState(svg.id).scale,
          tx: drag.startTx + dx,
          ty: drag.startTy + dy,
        }, false);
        event.preventDefault();
      }, { passive: false });

      function endDrag(event) {
        if (!drag || event.pointerId !== drag.pointerId) {
          return;
        }
        if (drag.moved) {
          suppressClickUntil = performance.now() + CLICK_SUPPRESSION_MS;
        }
        drag = null;
        viewport.classList.remove("is-dragging");
      }

      window.addEventListener("pointerup", endDrag);
      window.addEventListener("pointercancel", endDrag);

      viewport.addEventListener("click", (event) => {
        if (performance.now() < suppressClickUntil) {
          event.preventDefault();
          event.stopPropagation();
        }
      }, true);

      window.addEventListener("resize", () => {
        applyTransform(svg, viewport, getState(svg.id), false);
      });
    });

    limitScale = (svgId) => {
      const view = views.get(svgId);
      if (view && getState(svgId).scale > getMaxScale(svgId)) {
        applyTransform(view.svg, view.viewport, getState(svgId), false);
      }
    };

    resetMap = (svgId) => {
      const view = views.get(svgId);
      if (view) resetView(view.svg, view.viewport);
    };

    return Object.freeze({});
  }

  function verticalTranslation(element) {
    const transform = root.getComputedStyle(element).transform;
    return transform === "none" ? 0 : new root.DOMMatrixReadOnly(transform).m42;
  }

  // Frame the full selected outline in the uncovered part of the canvas.
  // CSS slide animations are translations, so measure their final layout rather
  // than the transient panel position or a centre calculated from a shifted map.
  function frameSelectedHexInCanvas(canvasWrap, svg, panel) {
    const viewport = canvasWrap?.querySelector(".map-svg-viewport");
    if (!canvasWrap?.classList.contains("hex-selected") || canvasWrap.classList.contains("chart-mode")
        || !viewport?.getClientRects().length || !panel?.getClientRects().length
        || !svg) return;
    const selected = Array.from(svg.querySelectorAll(".hex.is-selected"), hex => hex.getBoundingClientRect())
      .filter(rect => rect.width > 0 && rect.height > 0);
    if (!selected.length) return;

    const currentShift = verticalTranslation(viewport);
    const viewportRect = viewport.getBoundingClientRect();
    const canvasRect = canvasWrap.getBoundingClientRect();
    const panelTop = panel.getBoundingClientRect().top - verticalTranslation(panel);
    const margin = 8;
    const visibleTop = Math.max(canvasRect.top, viewportRect.top - currentShift) + margin;
    // Reserve the legend only where it intersects the selected area's horizontal span.
    // Its bottom animates as the panel opens, so use its measured height at the
    // final panel-relative position, sharing the clearance with the CSS.
    const legend = canvasWrap.querySelector(".map-legend-region .legend-pill");
    const legendRect = legend?.getBoundingClientRect();
    let obstructionTop = panelTop;
    if (legendRect?.width > 0 && legendRect.height > 0
        && selected.some(rect => rect.right + margin > legendRect.left
          && rect.left - margin < legendRect.right)) {
      const legendGap = Number.parseFloat(root.getComputedStyle(legend).getPropertyValue("--selected-legend-gap"));
      if (Number.isFinite(legendGap)) {
        obstructionTop = Math.min(obstructionTop, panelTop - legendGap - legendRect.height);
      }
    }
    const visibleBottom = Math.min(canvasRect.bottom, viewportRect.bottom - currentShift, obstructionTop) - margin;
    if (visibleBottom <= visibleTop) return;

    const hexTop = Math.min(...selected.map(rect => rect.top)) - currentShift;
    const hexBottom = Math.max(...selected.map(rect => rect.bottom)) - currentShift;
    const minShift = visibleTop - hexTop;
    const maxShift = visibleBottom - hexBottom;
    // Move only as far as required. If the selected shape cannot physically fit
    // at the current zoom, centre it in the available band without changing zoom.
    const shift = minShift <= maxShift
      ? Math.min(maxShift, Math.max(minShift, currentShift))
      : (minShift + maxShift) / 2;
    canvasWrap.style.setProperty("--map-viewport-transform", `translateY(${shift}px)`);
  }

  // The Hex Map page mounts once; this controller and its listeners live for the document lifetime.
  let controller = null;

  return Object.freeze({
    mount() {
      if (!controller) {
        controller = createHexMapZoomPanController();
      }
      return controller;
    },
    getScale: (svgId) => mapState.get(svgId)?.scale ?? 1,
    reset: (svgId) => resetMap?.(svgId),
    frameSelectedHexInCanvas,
    // Freeze even an in-progress selection translation at the currently visible position.
    retainViewportShift(canvasWrap) {
      // Reset or a new region may already have discarded the retained offset.
      if (!canvasWrap?.style.getPropertyValue("--map-viewport-transform")) return;
      const viewport = canvasWrap?.querySelector(".map-svg-viewport");
      if (!viewport?.getClientRects().length) return;
      canvasWrap.style.setProperty("--map-viewport-transform", root.getComputedStyle(viewport).transform);
    },
    // A map that redraws with larger areas may need less zoom than it has.
    setMaxScale(svgId, scale) {
      maxScales.set(svgId, scale);
      limitScale?.(svgId);
    },
    onViewChange(svgId, listener) {
      viewListeners.set(svgId, listener);
    },
  });
}

const zoomPan = initHexMapZoomPan(globalThis);
export default zoomPan;
