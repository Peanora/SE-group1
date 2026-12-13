// Preserve the scheduler’s traversal order, including ties within a layer.
function buildGraphAdjacency(byId) {
  const inDegree = new Map();
  const children = new Map();
  for (const id of byId.keys()) {
    inDegree.set(id, 0);
    children.set(id, []);
  }
  for (const node of byId.values()) {
    for (const dep of node.dependsOn || []) {
      if (byId.has(dep) && dep !== node.id) {
        children.get(dep).push(node.id);
        inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
      }
    }
  }
  return { inDegree, children };
}

export function topologicalLayers(byId) {
  const { inDegree, children } = buildGraphAdjacency(byId);
  const layers = [];
  let frontier = [...inDegree.entries()].filter(([, deg]) => deg === 0).map(([id]) => id);
  const visited = new Set();
  while (frontier.length) {
    layers.push(frontier);
    const next = [];
    for (const id of frontier) {
      visited.add(id);
      for (const childId of children.get(id) || []) {
        const deg = (inDegree.get(childId) ?? 1) - 1;
        inDegree.set(childId, deg);
        if (deg === 0) next.push(childId);
      }
    }
    frontier = next;
  }

  const cycleNodes = [...byId.keys()].filter(id => !visited.has(id));
  return { layers, children, cycleNodes };
}
