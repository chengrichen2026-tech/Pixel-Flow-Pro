import type { Node, XYPosition } from "@xyflow/react";

export function reconcileCanvasNodes(
  current: readonly Node[],
  stored: readonly Node[],
  pendingMoves: ReadonlyMap<string, XYPosition>
): Node[] {
  const byId = new Map(current.map(node => [node.id, node]));
  return stored.map(next => {
    const previous = byId.get(next.id);
    const sameNode = previous && previous.type === next.type &&
      previous.data.projectId === next.data.projectId;
    let node = next;

    // React Flow hides unmeasured nodes. Hiding a focused textarea during a
    // save or progress update can drop keystrokes before the next measurement.
    // Keep only the live task's last size until ResizeObserver measures again.
    if (sameNode && next.type === "task" && !next.measured) {
      const size = previous.measured;
      if ((size?.width ?? 0) > 0 && (size?.height ?? 0) > 0) {
        node = { ...next, measured: size };
      }
    }

    if (sameNode && previous.dragging) {
      return { ...node, position: previous.position, dragging: true };
    }
    // A refresh can render before the last drop has been saved.
    const pending = pendingMoves.get(next.id);
    return pending ? { ...node, position: pending } : node;
  });
}
