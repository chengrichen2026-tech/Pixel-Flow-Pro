import { getNodesBounds, type FitViewOptions, type Node, type Viewport, type XYPosition } from '@xyflow/react';

export const CANVAS_MIN_ZOOM = 0.05;
export const CANVAS_MAX_ZOOM = 2;
export const ZOOM_STEP = 1.1;
export const DOUBLE_CLICK_ZOOM_FACTOR = 1.5;
export const CANVAS_FIT_OPTIONS = {
  padding: 0.18,
  minZoom: CANVAS_MIN_ZOOM,
  maxZoom: 1,
};

export function clampZoom(zoom: number) {
  return Math.max(CANVAS_MIN_ZOOM, Math.min(CANVAS_MAX_ZOOM, zoom));
}

// Chromium reports trackpad pinches as Ctrl+wheel. A coarse wheel tick
// should never zoom further than one button press, even in line/page mode.
export function wheelZoomFactor(delta: number, mode: number, macPinch: boolean) {
  const sensitivity = mode === 1 ? 0.025 : mode === 2 ? 1 : macPinch ? 0.008 : 0.001;
  const limit = Math.log2(ZOOM_STEP);
  return 2 ** Math.max(-limit, Math.min(limit, -delta * sensitivity));
}

export function zoomAt(view: Viewport, point: XYPosition, factor: number): Viewport {
  const zoom = clampZoom(view.zoom * factor);
  if (zoom === view.zoom) return view;
  const ratio = zoom / view.zoom;
  return {
    x: point.x - (point.x - view.x) * ratio,
    y: point.y - (point.y - view.y) * ratio,
    zoom,
  };
}

export function canvasFitOptions(nodes: Node[], width: number, height: number): FitViewOptions {
  if (!nodes.length) return CANVAS_FIT_OPTIONS;
  const bounds = getNodesBounds(nodes);
  if (bounds.width * CANVAS_MIN_ZOOM <= width && bounds.height * CANVAS_MIN_ZOOM <= height) {
    return CANVAS_FIT_OPTIONS;
  }

  // The midpoint of very distant groups can be empty. Anchor on a real
  // node near the median so a single outlier cannot pull the view away.
  const centers = nodes.map(n => ({
    id: n.id,
    x: n.position.x + (n.measured?.width ?? n.width ?? 0) / 2,
    y: n.position.y + (n.measured?.height ?? n.height ?? 0) / 2,
  }));
  const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const x = median(centers.map(c => c.x));
  const y = median(centers.map(c => c.y));
  const distance = (c: XYPosition) => (c.x - x) ** 2 + (c.y - y) ** 2;
  const anchor = centers.reduce((a, b) => distance(a) <= distance(b) ? a : b);
  return { ...CANVAS_FIT_OPTIONS, maxZoom: CANVAS_MIN_ZOOM, nodes: [{ id: anchor.id }] };
}
