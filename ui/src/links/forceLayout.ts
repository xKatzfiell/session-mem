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
const LINK_DISTANCE = 160;
const LABEL_GAP = 110; // room for a node's title between neighbouring circles (titles are up to ~18 characters)
const LINK_STRENGTH = 0.08;
const CENTER_PULL = 0.03;
const VELOCITY_DECAY = 0.6;
const ALPHA_MIN = 0.005;
const ALPHA_DECAY = 0.035;
// Spread the starting points on a golden-angle spiral so the first frame has no overlaps and no randomness.
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/**
 * The most-linked chat sits at the centre and the rest start on rings around it by link distance; hubs also feel a
 * stronger centre pull, so the graph opens outward from its busiest chat. Edges reference nodes by index.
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
  // Radial start: the hub's neighbours on the first ring, every other chat one ring further out at the mean angle of
  // its inner neighbours, so linked chats start side by side and the forces only refine (no edges across the hub).
  const neighbours = ids.map((): number[] => []);
  for (const e of edges) {
    neighbours[e.source]!.push(e.target);
    neighbours[e.target]!.push(e.source);
  }
  const ring = ids.map(() => -1);
  const queue = hub < 0 ? [] : [hub];
  if (hub >= 0) ring[hub] = 0;
  for (let q = 0; q < queue.length; q++) {
    for (const n of neighbours[queue[q]!]!) if (ring[n] === -1) (ring[n] = ring[queue[q]!]! + 1), queue.push(n);
  }
  const outer = Math.max(0, ...ring) + 1; // chats not connected to the hub's group
  for (const i of [...rank.keys()].sort((a, b) => rank.get(a)! - rank.get(b)!)) if (ring[i] === -1) (ring[i] = outer), queue.push(i);
  const angle = ids.map(() => 0);
  const taken = new Map<string, number>();
  for (const i of queue) {
    const inner = neighbours[i]!.filter((n) => ring[n]! < ring[i]!);
    const evenly = queue.filter((n) => ring[n] === ring[i]);
    let a = inner.length > 0 && ring[i]! > 1
      ? Math.atan2(inner.reduce((t, n) => t + Math.sin(angle[n]!), 0), inner.reduce((t, n) => t + Math.cos(angle[n]!), 0))
      : (evenly.indexOf(i) * 2 * Math.PI) / evenly.length + (ring[i]! > 1 ? GOLDEN_ANGLE : 0);
    const key = `${ring[i]}:${a.toFixed(2)}`;
    a += (taken.get(key) ?? 0) * 0.5; // chats sharing an angle fan out
    taken.set(key, (taken.get(key) ?? 0) + 1);
    angle[i] = a;
  }
  const nodes: LayoutNode[] = ids.map((id, i) => {
    const r = ring[i]! * LINK_DISTANCE * 0.8;
    return { id, radius: radii[i] ?? 12, x: r * Math.cos(angle[i]!), y: r * Math.sin(angle[i]!), vx: 0, vy: 0, fx: null, fy: null };
  });
  let alpha = 1;
  // Where the hub is held: the centre at first, then wherever it was last dropped (so releasing it never jumps back).
  const anchor = { x: 0, y: 0 };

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

    // Centre pull (towards the hub's anchor) keeps disconnected groups from drifting away.
    for (const [i, n] of nodes.entries()) {
      n.vx -= (n.x - anchor.x) * pull[i]! * alpha;
      n.vy -= (n.y - anchor.y) * pull[i]! * alpha;
      const pinned = n.fx !== null && n.fy !== null;
      if (pinned && i === hub) {
        anchor.x = n.fx!;
        anchor.y = n.fy!;
      }
      if (pinned || i === hub) {
        n.x = pinned ? n.fx! : anchor.x;
        n.y = pinned ? n.fy! : anchor.y;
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
