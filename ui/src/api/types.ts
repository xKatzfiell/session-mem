// Wire types come from the worker's own DTOs (src/models.ts, src/settings.ts, src/links.ts).
// Type-only imports: nothing from the Node side reaches the bundle.
import type { AITool, SearchResponseDTO as SearchResponseBase } from '../../../src/models';
import type { SessionLink } from '../../../src/links';
import type { Settings } from '../../../src/settings';

export type {
  AITool,
  DailyUsagePoint,
  DeleteResponseDTO,
  HealthDTO,
  HideResponseDTO,
  HiddenSessionItemDTO,
  HiddenSessionsResponseDTO,
  Message,
  OpenResponseDTO,
  ProviderQuota,
  ProviderUsageRow,
  QuotaWindow,
  QuotasResponseDTO,
  SearchHitDTO,
  SessionDetailDTO,
  SessionDetailEnvelopeDTO,
  SessionsListDTO,
  SessionSummaryDTO,
  TelemetryDTO,
  ToolCountDTO,
  TransferResponseDTO,
  TransferTargetDTO,
  UnhideRequestDTO,
  UnhideResponseDTO,
  UsageAnalyticsSnapshot,
} from '../../../src/models';
/** GET /api/search: `total` is the number of matches, so the sidebar can page with Load more. */
export interface SearchResponseDTO extends SearchResponseBase {
  total: number;
}

export type { Settings, Theme } from '../../../src/settings';
export type { SessionLink } from '../../../src/links';

/** GET /api/settings. `agents` lists the agents to show, with session counts. */
export interface SettingsResponse {
  settings: Settings;
  agents: Array<{ id: AITool; name: string; count: number }>;
}

/** PUT /api/settings body: any subset of the settings. */
export type SettingsPatch = Partial<Settings>;

/** POST /api/pin */
export interface PinResponse {
  ok: boolean;
  pinned: boolean;
  changed: number;
  pinnedIds: string[];
  message: string;
}

/** PUT /api/settings response */
export interface SettingsSaveResponse {
  ok: boolean;
  settings: Settings;
}

/** GET /api/links */
export interface LinksResponse {
  links: SessionLink[];
  sessions: Array<{ id: string; title: string; tool: AITool; toolName: string; updatedAt: number }>;
}
