// Small force-directed layout for the Links graph: repulsion between every pair, springs along links,
// a pull to the centre, and a cooling "alpha" so it settles. Hand-written (no d3): a few hundred nodes at most.

export interface LayoutNode {
  id: string;
  radius: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** Set while a node is dragged: the simulation keeps it there. */
  fx: number | null;
  fy: number | null;
}

export interface LayoutEdge {
  source: number;
  target: number;
}

export interface ForceSim {
  readonly nodes: LayoutNode[];
  /** One step. Returns false once the layout has cooled (nothing moves any more). */
  tick(): boolean;
  /** Warms the layout up again, e.g. after a drag. */
  reheat(alpha?: number): void;
}

const CHARGE = 20000; // repulsion strength, scaled by the cooling alpha
const LINK_DISTANCE = 190;
const LABEL_GAP = 60; // room for a node's title between neighbouring circles
const LINK_STRENGTH = 0.08;
const CENTER_PULL = 0.03;
const VELOCITY_DECAY = 0.6;
const ALPHA_MIN = 0.005;
const ALPHA_DECAY = 0.035;
// Spread the starting points on a golden-angle spiral so the first frame has no overlaps and no randomness.
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/**
 * Nodes start on a spiral around the origin, most-linked first, and hubs feel a stronger centre pull, so the graph
 * opens outward from its busiest chats. Edges reference nodes by index.
 */
export function createSim(ids: string[], radii: number[], edges: LayoutEdge[]): ForceSim {
  const degree = ids.map(() => 0);
  for (const e of edges) {
    degree[e.source] = (degree[e.source] ?? 0) + 1;
    degree[e.target] = (degree[e.target] ?? 0) + 1;
  }
  const maxDegree = Math.max(1, ...degree);
  const rank = new Map(ids.map((_, i) => i).sort((a, b) => degree[b]! - degree[a]! || a - b).map((node, r) => [node, r] as const));
  const pull = degree.map((d) => CENTER_PULL * (1 + 2 * (d / maxDegree)));
  // The most-linked chat is held at the centre (unless dragged); the rest arrange around it.
  const hub = ids.findIndex((_, i) => rank.get(i) === 0);
  const nodes: LayoutNode[] = ids.map((id, i) => {
    const r = i === hub ? 0 : 30 * Math.sqrt(rank.get(i)! + 1);
    const angle = rank.get(i)! * GOLDEN_ANGLE;
    return { id, radius: radii[i] ?? 12, x: r * Math.cos(angle), y: r * Math.sin(angle), vx: 0, vy: 0, fx: null, fy: null };
  });
  let alpha = 1;

  const tick = (): boolean => {
    if (alpha < ALPHA_MIN) return false;
    alpha += -alpha * ALPHA_DECAY;

    // Repulsion between every pair (n is small, so O(n²) is fine).
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i]!;
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j]!;
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const d2 = Math.max(dx * dx + dy * dy, 1);
        const d = Math.sqrt(d2);
        // Plus a hard push when circles (and the label line under them) would touch.
        const overlap = a.radius + b.radius + LABEL_GAP - d;
        const f = (CHARGE * alpha) / d2 + (overlap > 0 ? overlap * 0.5 : 0);
        a.vx += (dx / d) * f;
        a.vy += (dy / d) * f;
        b.vx -= (dx / d) * f;
        b.vy -= (dy / d) * f;
      }
    }

    // Springs along links, pulling each linked pair towards LINK_DISTANCE.
    for (const edge of edges) {
      const s = nodes[edge.source]!;
      const t = nodes[edge.target]!;
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const d = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
      const f = ((d - LINK_DISTANCE) / d) * LINK_STRENGTH * alpha;
      s.vx += dx * f;
      s.vy += dy * f;
      t.vx -= dx * f;
      t.vy -= dy * f;
    }

    // Centre pull keeps disconnected groups from drifting away.
    for (const [i, n] of nodes.entries()) {
      n.vx -= n.x * pull[i]! * alpha;
      n.vy -= n.y * pull[i]! * alpha;
      const pinned = n.fx !== null && n.fy !== null;
      if (pinned || i === hub) {
        n.x = pinned ? n.fx! : 0;
        n.y = pinned ? n.fy! : 0;
        n.vx = 0;
        n.vy = 0;
      } else {
        n.vx *= VELOCITY_DECAY;
        n.vy *= VELOCITY_DECAY;
        n.x += n.vx;
        n.y += n.vy;
      }
    }
    return true;
  };

  const reheat = (next = 0.3) => {
    alpha = Math.max(alpha, next);
  };

  return { nodes, tick, reheat };
}
