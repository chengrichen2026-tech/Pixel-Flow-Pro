import { useEffect } from 'react';
import { ControlButton, Controls, MiniMap, useReactFlow, useStore } from '@xyflow/react';
import { CornersOut, Minus, Plus } from '@phosphor-icons/react';
import { CANVAS_MAX_ZOOM, CANVAS_MIN_ZOOM, DOUBLE_CLICK_ZOOM_FACTOR, ZOOM_STEP, clampZoom, wheelZoomFactor, zoomAt } from './canvas-viewport';

export function CanvasZoom({ onFit }: { onFit: () => void }) {
  const root = useStore(state => state.domNode);
  const zoom = useStore(state => state.transform[2]);
  const { getViewport, setViewport, getZoom, zoomTo, setCenter } = useReactFlow();

  useEffect(() => {
    if (!root) return;
    const mac = navigator.userAgent.includes('Mac');
    const zoomAtPointer = (event: MouseEvent, factor: number) => {
      const rect = root.getBoundingClientRect();
      const view = getViewport();
      const next = zoomAt(view, { x: event.clientX - rect.left, y: event.clientY - rect.top }, factor);
      if (next !== view) void setViewport(next);
    };
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !(mac && event.metaKey)) return;
      if (!(event.target instanceof Element) || !event.target.closest('.react-flow__renderer')) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.target.closest('.nowheel')) return;
      zoomAtPointer(event, wheelZoomFactor(event.deltaY, event.deltaMode, mac && event.ctrlKey));
    };
    const doubleClick = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.matches('.react-flow__pane')) {
        zoomAtPointer(event, event.shiftKey ? 1 / ZOOM_STEP : DOUBLE_CLICK_ZOOM_FACTOR);
      }
    };
    // Intercept only zoom gestures before React Flow's wheel listener.
    // Normal two-finger scrolling continues to pan with the original speed.
    root.addEventListener('wheel', wheel, { capture: true, passive: false });
    root.addEventListener('dblclick', doubleClick);
    return () => {
      root.removeEventListener('wheel', wheel, true);
      root.removeEventListener('dblclick', doubleClick);
    };
  }, [root, getViewport, setViewport]);

  return <>
    <MiniMap position="bottom-left" style={{ width: 148, height: 84 }} nodeColor="#6f3cff"
      maskColor="rgba(238,240,243,.75)" ariaLabel="画布小地图，点击定位"
      onClick={(_, point) => void setCenter(point.x, point.y, { zoom: getZoom() })} />
    <Controls position="bottom-left" orientation="horizontal" showZoom={false} showFitView={false}>
      <ControlButton title="缩小" aria-label="缩小" className="react-flow__controls-zoomout"
        disabled={zoom <= CANVAS_MIN_ZOOM} onClick={() => void zoomTo(clampZoom(getZoom() / ZOOM_STEP))}>
        <Minus weight="bold" />
      </ControlButton>
      <ControlButton title="恢复 100%" aria-label="恢复 100%" style={{ width: 46, fontSize: 12, fontVariantNumeric: 'tabular-nums' }}
        onClick={() => void zoomTo(1)}>{Math.round(zoom * 100)}%</ControlButton>
      <ControlButton title="放大" aria-label="放大" className="react-flow__controls-zoomin"
        disabled={zoom >= CANVAS_MAX_ZOOM} onClick={() => void zoomTo(clampZoom(getZoom() * ZOOM_STEP))}>
        <Plus weight="bold" />
      </ControlButton>
      <ControlButton title="适应画布" aria-label="适应画布" className="react-flow__controls-fitview" onClick={onFit}>
        <CornersOut weight="bold" />
      </ControlButton>
    </Controls>
  </>;
}
