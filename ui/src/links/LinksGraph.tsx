import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { LinksResponse } from '../api';
import { useSelection } from '../app/selection';
import { AgentIcon } from '../components/AgentIcon';
import { Button } from '../components/ui';
import { createSim, type ForceSim } from './forceLayout';
import { buildGraph, type GraphEdge, type GraphModel } from './graphModel';

const MIN_K = 0.25;
const MAX_K = 3;
const PAD = 48; // world units kept around the nodes when fitting (room for labels)
const WARMUP_TICKS = 120; // run before the first paint so the first frame is already roughly laid out
const TICKS_PER_FRAME = 2;
const REDUCED_TICKS = 400; // reduced motion: settle fully, no animation
const DRAG_TICKS = 30; // reduced motion: how far neighbours follow a dragged node per pointer move
const DRAG_THRESHOLD = 4; // px before a press counts as a drag rather than a click
const LABEL_MAX = 18;
const DATE = { year: 'numeric', month: 'short', day: 'numeric' } as const;

interface View {
  x: number;
  y: number;
  k: number;
}
interface Pos {
  x: number;
  y: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const shortLabel = (s: string) => (s.length > LABEL_MAX ? `${s.slice(0, LABEL_MAX - 1)}…` : s);
const KIND_LABEL = { transfer: 'Transfer', 'mcp-read': 'MCP read' } as const;
const EDGE_LABEL = { transfer: 'continued in', 'mcp-read': 'queried' } as const;
const HALO = { paintOrder: 'stroke', strokeWidth: 3 } as const;

/** The other end of an edge, seen from node `i`, and the verb that links it (outgoing or incoming). */
function linkVerb(edge: GraphEdge, i: number): { other: number; verb: string } {
  const out = edge.source === i;
  const other = out ? edge.target : edge.source;
  if (edge.kind === 'transfer') return { other, verb: out ? 'Continued in' : 'Continued from' };
  return { other, verb: out ? 'Queried' : 'Queried by' };
}

export function LinksGraph({ data }: { data: LinksResponse }) {
  const { select } = useSelection();
  const model = useMemo(() => buildGraph(data), [data]);
  const adjacency = useMemo(() => {
    const byNode: number[][] = model.nodes.map(() => []);
    model.edges.forEach((edge, i) => {
      byNode[edge.source]?.push(i);
      byNode[edge.target]?.push(i);
    });
    return byNode;
  }, [model]);
  const reduced = useMemo(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches, []);

  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const simRef = useRef<ForceSim | null>(null);
  const kickRef = useRef<() => void>(() => {});
  const viewRef = useRef<View>({ x: 0, y: 0, k: 1 });
  const dragRef = useRef<{ index: number; startX: number; startY: number; moved: boolean } | null>(null);
  const panRef = useRef<{ startX: number; startY: number; x0: number; y0: number; moved: boolean } | null>(null);

  const [pos, setPos] = useState<Pos[]>([]);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [edgeTip, setEdgeTip] = useState<{ index: number; x: number; y: number } | null>(null);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  /** Centres the whole graph in the viewport, at a zoom that fits it. */
  const fit = useCallback(() => {
    const sim = simRef.current;
    const svg = svgRef.current;
    if (!sim || !svg || sim.nodes.length === 0) return;
    const { width, height } = svg.getBoundingClientRect();
    // Centre on the origin, where the layout holds the most-linked chat, and fit the farthest node on each axis.
    let reachX = 0;
    let reachY = 0;
    for (const n of sim.nodes) {
      reachX = Math.max(reachX, Math.abs(n.x) + n.radius);
      reachY = Math.max(reachY, Math.abs(n.y) + n.radius + 20);
    }
    const k = clamp(Math.min(width / (2 * (reachX + PAD)), height / (2 * (reachY + PAD))), MIN_K, 1.5);
    setView({ k, x: width / 2, y: height / 2 });
  }, []);

  // The layout runs here, not in render. Reduced motion settles it at once; otherwise it animates over frames.
  useLayoutEffect(() => {
    const sim = createSim(
      model.nodes.map((n) => n.id),
      model.nodes.map((n) => n.radius),
      model.edges.map((e) => ({ source: e.source, target: e.target })),
    );
    simRef.current = sim;
    const snapshot = () => setPos(sim.nodes.map((n) => ({ x: n.x, y: n.y })));

    if (reduced) {
      const settle = (max: number) => {
        for (let i = 0; i < max && sim.tick(); i++);
        snapshot();
      };
      kickRef.current = () => settle(DRAG_TICKS);
      settle(REDUCED_TICKS);
      fit();
      return () => {
        simRef.current = null;
        kickRef.current = () => {};
      };
    }

    for (let i = 0; i < WARMUP_TICKS; i++) sim.tick();
    snapshot();
    fit();

    let frame = 0;
    let running = false;
    const step = () => {
      let more = false;
      for (let i = 0; i < TICKS_PER_FRAME; i++) more = sim.tick() || more;
      snapshot();
      if (more) frame = requestAnimationFrame(step);
      else running = false;
    };
    kickRef.current = () => {
      if (running) return;
      running = true;
      frame = requestAnimationFrame(step);
    };
    kickRef.current();
    return () => {
      cancelAnimationFrame(frame);
      running = false;
      simRef.current = null;
      kickRef.current = () => {};
    };
  }, [model, reduced, fit]);

  // Wheel zooms around the pointer. Non-passive so the page does not scroll underneath.
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      // Pinch on a trackpad arrives as a wheel event with ctrlKey, and needs a steeper curve.
      const factor = Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015));
      zoomAt(event.clientX - rect.left, event.clientY - rect.top, factor);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Escape closes the details panel.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenId(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function zoomAt(sx: number, sy: number, factor: number) {
    setView((v) => {
      const k = clamp(v.k * factor, MIN_K, MAX_K);
      const wx = (sx - v.x) / v.k;
      const wy = (sy - v.y) / v.k;
      return { k, x: sx - wx * k, y: sy - wy * k };
    });
  }

  const zoomButton = (factor: number) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (rect) zoomAt(rect.width / 2, rect.height / 2, factor);
  };

  /** Pointer position in world units (the coordinate system the simulation uses). */
  const toWorld = (clientX: number, clientY: number): Pos => {
    const rect = svgRef.current?.getBoundingClientRect();
    const v = viewRef.current;
    return { x: ((clientX - (rect?.left ?? 0)) - v.x) / v.k, y: ((clientY - (rect?.top ?? 0)) - v.y) / v.k };
  };

  const onNodeDown = (event: ReactPointerEvent<SVGGElement>, index: number) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const node = simRef.current?.nodes[index];
    if (!node) return;
    dragRef.current = { index, startX: event.clientX, startY: event.clientY, moved: false };
    node.fx = node.x;
    node.fy = node.y;
    simRef.current?.reheat(0.3);
    kickRef.current();
  };

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const v = viewRef.current;
    panRef.current = { startX: event.clientX, startY: event.clientY, x0: v.x, y0: v.y, moved: false };
  };

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (drag) {
      if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_THRESHOLD) return;
      drag.moved = true;
      const node = simRef.current?.nodes[drag.index];
      if (!node) return;
      const w = toWorld(event.clientX, event.clientY);
      node.fx = w.x;
      node.fy = w.y;
      simRef.current?.reheat(0.3);
      kickRef.current();
      return;
    }
    const pan = panRef.current;
    if (pan) {
      const dx = event.clientX - pan.startX;
      const dy = event.clientY - pan.startY;
      if (!pan.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      pan.moved = true;
      setView((v) => ({ ...v, x: pan.x0 + dx, y: pan.y0 + dy }));
    }
  };

  const onPointerUp = () => {
    const drag = dragRef.current;
    if (drag) {
      dragRef.current = null;
      const node = simRef.current?.nodes[drag.index];
      if (node) {
        node.fx = null;
        node.fy = null;
        if (!drag.moved) setOpenId(model.nodes[drag.index]?.id ?? null);
      }
      simRef.current?.reheat(0.1);
      kickRef.current();
    }
    const pan = panRef.current;
    if (pan) {
      // A press on the background without moving clears the selection.
      if (!pan.moved) setOpenId(null);
      panRef.current = null;
    }
  };

  const spot = hoverId ?? openId;
  const spotIndex = spot === null ? null : (model.indexOf.get(spot) ?? null);
  const litNodes = useMemo(() => {
    if (spotIndex === null) return null;
    const set = new Set<number>([spotIndex]);
    for (const e of adjacency[spotIndex] ?? []) {
      const edge = model.edges[e];
      if (edge) set.add(edge.source).add(edge.target);
    }
    return set;
  }, [model, adjacency, spotIndex]);
  const openIndex = openId === null ? null : (model.indexOf.get(openId) ?? null);

  const onNodeKey = (event: ReactKeyboardEvent<SVGGElement>, id: string) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      setOpenId(id);
    }
  };

  const onEdgeMove = (event: ReactPointerEvent<SVGLineElement>, index: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    setEdgeTip({ index, x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) });
  };

  const edgeTipText = (() => {
    if (!edgeTip) return null;
    const edge = model.edges[edgeTip.index];
    if (!edge) return null;
    const from = model.nodes[edge.source]?.title ?? '';
    const to = model.nodes[edge.target]?.title ?? '';
    const date = edge.at === undefined ? '' : ` · ${new Date(edge.at * 1000).toLocaleDateString(undefined, DATE)}`;
    return `${from} → ${to} · ${KIND_LABEL[edge.kind]}${date}`;
  })();

  return (
    <div ref={containerRef} className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <p className="sr-only">Use Tab to move between chats. Enter opens details, Escape closes them.</p>
      <svg
        ref={svgRef}
        role="group"
        aria-label="Threads graph"
        className="absolute inset-0 size-full cursor-grab touch-none select-none"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={() => setEdgeTip(null)}
      >
        <defs>
          <marker id="links-arrow-transfer" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M0 0 L10 5 L0 10 z" className="fill-accent" />
          </marker>
          <marker id="links-arrow-mcp-read" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M0 0 L10 5 L0 10 z" className="fill-tertiary" />
          </marker>
        </defs>
        <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
          {model.edges.map((edge, i) => {
            const a = pos[edge.source];
            const b = pos[edge.target];
            const na = model.nodes[edge.source];
            const nb = model.nodes[edge.target];
            if (!a || !b || !na || !nb) return null;
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const d = Math.hypot(dx, dy) || 1;
            const ux = dx / d;
            const uy = dy / d;
            // Stop at the circle edges; the arrow tip sits just outside the target circle.
            const x1 = a.x + ux * (na.radius + 2);
            const y1 = a.y + uy * (na.radius + 2);
            const x2 = b.x - ux * (nb.radius + 6);
            const y2 = b.y - uy * (nb.radius + 6);
            const transfer = edge.kind === 'transfer';
            const lit = spotIndex === null || edge.source === spotIndex || edge.target === spotIndex;
            return (
              <g key={`${edge.kind}:${edge.source}:${edge.target}`} opacity={lit ? (spotIndex === null ? 0.75 : 1) : 0.12} className="transition-opacity duration-fast">
                <line
                  x1={x1}
                  y1={y1}
                  x2={x2}
                  y2={y2}
                  stroke="transparent"
                  strokeWidth={14}
                  onPointerEnter={(e) => onEdgeMove(e, i)}
                  onPointerMove={(e) => onEdgeMove(e, i)}
                  onPointerLeave={() => setEdgeTip(null)}
                />
                <line
                  x1={x1}
                  y1={y1}
                  x2={x2}
                  y2={y2}
                  pointerEvents="none"
                  className={transfer ? 'stroke-accent' : 'stroke-tertiary'}
                  strokeWidth={transfer ? 1.75 : 1.5}
                  strokeDasharray={transfer ? undefined : '5 4'}
                  markerEnd={transfer ? 'url(#links-arrow-transfer)' : 'url(#links-arrow-mcp-read)'}
                />
                {/* Labels only for the spotlighted node's edges: always-on labels collide; the legend explains the line styles. */}
                {spotIndex !== null && lit && <text
                  x={(x1 + x2) / 2}
                  y={(y1 + y2) / 2 - 6}
                  textAnchor="middle"
                  pointerEvents="none"
                  className="fill-tertiary stroke-canvas text-11"
                  style={HALO}
                >
                  {EDGE_LABEL[edge.kind]}
                </text>}
              </g>
            );
          })}
          {model.nodes.map((node, i) => {
            const p = pos[i];
            if (!p) return null;
            const lit = litNodes === null || litNodes.has(i);
            const focused = openId === node.id;
            const highlighted = spot === node.id;
            const size = Math.round(node.radius * 1.2);
            const links = (adjacency[i] ?? []).map((e) => {
              const edge = model.edges[e]!;
              const { other, verb } = linkVerb(edge, i);
              return `${verb.toLowerCase()} ${model.nodes[other]?.title ?? ''}`;
            });
            const label = `${node.title}, ${node.toolName}. ${links.length > 0 ? links.join('; ') : 'No links'}. Press Enter for details.`;
            return (
              <g
                key={node.id}
                transform={`translate(${p.x},${p.y})`}
                role="button"
                tabIndex={0}
                aria-label={label}
                aria-pressed={focused}
                opacity={lit ? 1 : 0.3}
                className="cursor-pointer transition-opacity duration-fast focus:outline-none"
                onPointerDown={(e) => onNodeDown(e, i)}
                onPointerEnter={() => setHoverId(node.id)}
                onPointerLeave={() => setHoverId(null)}
                onFocus={() => setHoverId(node.id)}
                onBlur={() => setHoverId(null)}
                onKeyDown={(e) => onNodeKey(e, node.id)}
              >
                {highlighted && <circle r={node.radius + 5} fill="none" strokeWidth={1.5} className="stroke-accent" />}
                <circle r={node.radius} strokeWidth={focused ? 2.5 : 1.5} className={`fill-canvas ${focused ? 'stroke-accent' : 'stroke-strong'}`} />
                <foreignObject x={-size / 2} y={-size / 2} width={size} height={size} pointerEvents="none">
                  <div className="flex size-full items-center justify-center">
                    <AgentIcon tool={node.tool} size={size} />
                  </div>
                </foreignObject>
                <text y={node.radius + 16} textAnchor="middle" pointerEvents="none" className="fill-primary stroke-canvas text-12 font-medium" style={HALO}>
                  {shortLabel(node.title)}
                </text>
              </g>
            );
          })}
        </g>
      </svg>

      {edgeTip && edgeTipText && (
        <div
          role="tooltip"
          className="pointer-events-none absolute z-10 max-w-80 rounded-md border border-hairline bg-raised px-2 py-1 text-12 text-primary shadow-popover"
          style={{ left: edgeTip.x + 12, top: edgeTip.y + 12 }}
        >
          {edgeTipText}
        </div>
      )}

      {/* Zoom controls on top, the legend under them, both in the bottom-right corner. */}
      <div className="absolute right-3 bottom-3 flex flex-col items-end gap-2">
        <div className="flex items-center gap-1 rounded-md border border-hairline bg-surface p-1">
          <Button variant="ghost" size="sm" aria-label="Zoom out" onClick={() => zoomButton(1 / 1.25)}>
            −
          </Button>
          <Button variant="ghost" size="sm" aria-label="Zoom in" onClick={() => zoomButton(1.25)}>
            +
          </Button>
          <Button variant="ghost" size="sm" aria-label="Fit graph to view" onClick={fit}>
            Fit
          </Button>
        </div>
        <div className="pointer-events-none flex flex-col gap-1 rounded-md border border-hairline bg-surface px-3 py-2 text-12 text-secondary">
          <span className="flex items-center gap-2">
            <svg width="28" height="8" aria-hidden="true">
              <line x1="0" y1="4" x2="28" y2="4" strokeWidth="1.75" className="stroke-accent" />
            </svg>
            Transfer: continued in
          </span>
          <span className="flex items-center gap-2">
            <svg width="28" height="8" aria-hidden="true">
              <line x1="0" y1="4" x2="28" y2="4" strokeWidth="1.5" strokeDasharray="5 4" className="stroke-tertiary" />
            </svg>
            MCP read: queried
          </span>
        </div>
      </div>

      {openIndex !== null && model.nodes[openIndex] && (
        <DetailPanel
          model={model}
          index={openIndex}
          links={adjacency[openIndex] ?? []}
          onFocus={(id) => {
            setOpenId(id);
            const i = model.indexOf.get(id);
            const p = i === undefined ? undefined : pos[i];
            const rect = svgRef.current?.getBoundingClientRect();
            if (p && rect) setView((v) => ({ ...v, x: rect.width / 2 - p.x * v.k, y: rect.height / 2 - p.y * v.k }));
          }}
          onOpen={(id) => select(id)}
          onClose={() => setOpenId(null)}
        />
      )}
    </div>
  );
}

function DetailPanel({
  model,
  index,
  links,
  onFocus,
  onOpen,
  onClose,
}: {
  model: GraphModel;
  index: number;
  links: number[];
  onFocus: (id: string) => void;
  onOpen: (id: string) => void;
  onClose: () => void;
}) {
  const node = model.nodes[index]!;
  const updated = new Date(node.updatedAt * 1000).toLocaleDateString(undefined, DATE);
  return (
    <aside aria-label="Chat details" className="relative z-10 flex w-72 shrink-0 transition-[opacity,translate] duration-base ease-openbot starting:-translate-x-3 starting:opacity-0 motion-reduce:starting:translate-x-0 flex-col gap-4 overflow-y-auto border-r border-hairline bg-surface p-4 text-13">
      <div className="flex items-start gap-2">
        <AgentIcon tool={node.tool} size={16} />
        <h2 className="min-w-0 flex-1 break-words text-14 font-semibold">{node.title}</h2>
        <Button variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-12">
        <dt className="text-tertiary">Agent</dt>
        <dd>{node.toolName}</dd>
        <dt className="text-tertiary">Updated</dt>
        <dd>{updated}</dd>
      </dl>
      <Button variant="primary" size="sm" className="self-start" onClick={() => onOpen(node.id)}>
        Open chat
      </Button>
      <div className="flex flex-col gap-2">
        <h3 className="text-12 font-medium text-secondary">Links</h3>
        {links.length === 0 && <p className="text-12 text-tertiary">No links.</p>}
        <ul className="flex flex-col gap-1">
          {links.map((e) => {
            const edge: GraphEdge = model.edges[e]!;
            const { other, verb } = linkVerb(edge, index);
            return (
              <li key={`${e}`}>
                <button type="button" onClick={() => onFocus(model.nodes[other]!.id)} className="flex w-full cursor-pointer flex-col rounded-sm px-2 py-1 text-left hover:bg-active">
                  <span className="truncate text-primary">{model.nodes[other]?.title}</span>
                  <span className="text-11 text-tertiary">{verb}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </aside>
  );
}
