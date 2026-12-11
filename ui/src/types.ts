// Subset of the /api/sessions payload (src/worker.ts handleListSessions) that phase 1 renders.
export interface SessionItem {
  id: string;
  sessionId: string;
  tool: string;
  toolName: string;
  title: string;
  cwdShort: string;
  /** Epoch seconds. */
  modified: number;
  isPinned: boolean;
}

export interface ToolCount {
  id: string;
  name: string;
  count: number;
}

export interface SessionsResponse {
  sessions: SessionItem[];
  tools: ToolCount[];
  hiddenCount: number;
}
