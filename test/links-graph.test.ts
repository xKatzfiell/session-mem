import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGraph } from '../ui/src/links/graphModel.ts';
import { createSim } from '../ui/src/links/forceLayout.ts';

const session = (id: string, title: string) => ({ id, title, tool: 'claude', toolName: 'Claude', updatedAt: 1_700_000_000 });

test('buildGraph draws MCP reads from the reader and counts degree', () => {
  const graph = buildGraph({
    sessions: [session('a', 'A'), session('b', 'B'), session('c', 'C')],
    links: [
      { from: 'a', to: 'b', kind: 'transfer', at: 100 },
      { from: 'c', to: 'a', kind: 'mcp-read' }, // data flows from c (read) into a (reader)
      { from: 'a', to: 'zz', kind: 'transfer' }, // unknown end: skipped
    ],
  });
  assert.equal(graph.edges.length, 2);
  const [transfer, read] = graph.edges;
  assert.deepEqual([graph.nodes[transfer!.source]!.id, graph.nodes[transfer!.target]!.id], ['a', 'b']);
  assert.deepEqual([graph.nodes[read!.source]!.id, graph.nodes[read!.target]!.id], ['a', 'c']);
  assert.equal(transfer!.at, 100);
  assert.deepEqual(graph.nodes.map((n) => n.degree), [2, 1, 1]);
  assert.ok(graph.nodes[0]!.radius > graph.nodes[1]!.radius);
});

test('createSim settles with a linked pair near the spring length', () => {
  const ids = ['a', 'b', 'c'];
  const sim = createSim(ids, [14, 14, 14], [{ source: 0, target: 1 }]);
  let ticks = 0;
  while (sim.tick() && ticks < 1000) ticks++;
  assert.ok(ticks < 1000, 'layout should cool down');
  const [a, b, c] = sim.nodes;
  const dist = (p: { x: number; y: number }, q: { x: number; y: number }) => Math.hypot(p.x - q.x, p.y - q.y);
  // The spring rests at 160 units and label room keeps circles at least 138 apart; repulsion from c stretches it a little.
  assert.ok(dist(a!, b!) > 130 && dist(a!, b!) < 240, `linked pair at ${dist(a!, b!).toFixed(0)}`);
  assert.ok(Number.isFinite(dist(a!, c!)));
});

test('createSim puts the most-linked chat nearest the centre', () => {
  // A star of four leaves plus a separate pair; the hub is listed last, so only the degree ranking can centre it.
  const ids = ['x', 'y', 'a', 'b', 'c', 'd', 'hub'];
  const edges = [{ source: 0, target: 1 }, ...[2, 3, 4, 5].map((t) => ({ source: 6, target: t }))];
  const sim = createSim(ids, ids.map(() => 14), edges);
  for (let i = 0; i < 1000 && sim.tick(); i++);
  const fromCentre = sim.nodes.map((n) => Math.hypot(n.x, n.y));
  assert.equal(fromCentre.indexOf(Math.min(...fromCentre)), 6);
  assert.equal(fromCentre[6], 0, 'the hub is held exactly at the centre');
});

test('a dropped hub stays where it was released instead of jumping back to the centre', () => {
  const ids = ['hub', 'a', 'b', 'c'];
  const sim = createSim(ids, ids.map(() => 14), [1, 2, 3].map((t) => ({ source: 0, target: t })));
  for (let i = 0; i < 300 && sim.tick(); i++);
  const hub = sim.nodes[0]!;
  hub.fx = 200;
  hub.fy = -120;
  sim.reheat(0.3);
  sim.tick();
  hub.fx = null;
  hub.fy = null;
  sim.reheat(0.1);
  sim.tick();
  assert.deepEqual([hub.x, hub.y], [200, -120]);
});
