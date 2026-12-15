import type { NodeChange } from "@xyflow/react";
import type { Point, Project } from "../types";

export type NodePositions = ReadonlyMap<string, Point>;

// React Flow emits one set of position changes for all nodes in a gesture.
// Drag previews stay in React Flow. Keyboard nudges omit the dragging flag.
export function finishedPositions(changes: readonly NodeChange[]) {
  const positions = new Map<string, Point>();
  for (const change of changes) {
    if (change.type !== "position" || change.dragging || !change.position) continue;
    const { x, y } = change.position;
    if (Number.isFinite(x) && Number.isFinite(y)) positions.set(change.id, { x, y });
  }
  return positions;
}

// Use the latest persisted graph, including any results received during a drag.
// Undo should restore only coordinates, never an earlier generation state.
export function reposition(graph: Project["graph"], positions: NodePositions) {
  const previous = new Map<string, Point>();
  const nodes = graph.nodes.map(node => {
    const next = positions.get(node.id);
    if (!next || (node.position.x === next.x && node.position.y === next.y)) return node;
    previous.set(node.id, node.position);
    return { ...node, position: next };
  });
  return { graph: previous.size ? { ...graph, nodes } : graph, previous };
}
