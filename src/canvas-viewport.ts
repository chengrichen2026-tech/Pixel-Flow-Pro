import type { FitViewOptions } from '@xyflow/react';

// Distant nodes must still fit on screen; 15% can leave every node off screen.
export const CANVAS_MIN_ZOOM = 0.001;
export const CANVAS_FIT_OPTIONS: FitViewOptions = {
  padding: 0.18,
  minZoom: CANVAS_MIN_ZOOM,
  maxZoom: 1,
};
