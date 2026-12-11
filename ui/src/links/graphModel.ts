/** The GET /api/links payload. Written out here (not imported) so the root test build can load this file. */
export interface LinksData {
  links: Array<{ from: string; to: string; kind: 'transfer' | 'mcp-read'; at?: number }>;
  sessions: Array<{ id: string; title: string; tool: string; toolName: string; updatedAt: number }>;
}

type LinkSession = LinksData['sessions'][number];

export interface GraphNode {
  id: string;
  title: string;
  tool: string;
  toolName: string;
  updatedAt: number;
  degree: number;
  radius: number;
}

/**
 * A drawn edge. `source` reads "continued in" or "queried" the `target`. An MCP read is drawn from the reader to the
 * chat it read, so the arrow matches its label; the wire format stores it the other way round (from = chat read).
 */
export interface GraphEdge {
  source: number;
  target: number;
  kind: 'transfer' | 'mcp-read';
  at?: number;
}

export interface GraphModel {
  nodes: GraphNode[];
  edges: GraphEdge[];
  indexOf: ReadonlyMap<string, number>;
}

/** Node radius grows with the chat's share of the busiest chat's links, so the most-linked chat is clearly biggest. */
export function nodeRadius(degree: number, maxDegree: number): number {
  return 14 + 24 * (degree / Math.max(1, maxDegree));
}

export function nodeTitle(session: LinkSession | undefined, id: string): string {
  return session ? session.title || 'Untitled session' : id;
}

export function buildGraph(data: LinksData): GraphModel {
  const sessions: LinkSession[] = data.sessions;
  const indexOf = new Map(sessions.map((s, i) => [s.id, i] as const));
  const degree = new Array<number>(sessions.length).fill(0);
  const edges: GraphEdge[] = [];

  for (const link of data.links) {
    const from = indexOf.get(link.from);
    const to = indexOf.get(link.to);
    if (from === undefined || to === undefined || from === to) continue;
    const [source, target] = link.kind === 'mcp-read' ? [to, from] : [from, to];
    edges.push(link.at === undefined ? { source, target, kind: link.kind } : { source, target, kind: link.kind, at: link.at });
    degree[source] = (degree[source] ?? 0) + 1;
    degree[target] = (degree[target] ?? 0) + 1;
  }

  const maxDegree = Math.max(1, ...degree);
  const nodes = sessions.map((s, i) => {
    const d = degree[i] ?? 0;
    return { id: s.id, title: nodeTitle(s, s.id), tool: s.tool, toolName: s.toolName || s.tool, updatedAt: s.updatedAt, degree: d, radius: nodeRadius(d, maxDegree) };
  });
  return { nodes, edges, indexOf };
}
