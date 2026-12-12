// The cards of each settings section. Only real settings and read-only facts from the worker, the CLI and the code.
import type { ReactNode } from 'react';
import type { HealthDTO, SettingsPatch, SettingsResponse, AITool, Settings, Theme, UpdateStatus } from '../api';
import { Button, Menu, Segmented } from '../components/ui';
import { AgentIcon } from '../components/AgentIcon';
import { IconAgents, IconGeneral, IconInfo, IconPlug, IconPrivacy } from '../components/icons';
import { CopyButton } from '../session/copy';
import { applyTheme } from '../theme';
import { Switch } from './Switch';
import type { SectionId, SettingCard } from './model';

/** GitHub repository from package.json (`repository.url`). */
const REPO_URL = 'https://github.com/xKatzfiell/session-mem';

const THEMES: ReadonlyArray<{ value: Theme; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

export interface SectionContext {
  data: SettingsResponse;
  /** Settings as shown (optimistic until the server answers). */
  shown: Settings;
  health: HealthDTO | null;
  healthFailed: boolean;
  hiddenCount: number;
  save: (patch: SettingsPatch) => void;
  openHidden: () => void;
  update: UpdateStatus | null;
  onUpdate: () => void;
}

/** Nav icons, shared by the nav list. */
export const SECTION_ICONS: Record<SectionId, (props: { size?: number }) => ReactNode> = {
  general: IconGeneral,
  agents: IconAgents,
  privacy: IconPrivacy,
  mcp: IconPlug,
  about: IconInfo,
};

export function buildSection(id: SectionId, ctx: SectionContext): SettingCard[] {
  switch (id) {
    case 'general':
      return general(ctx);
    case 'agents':
      return agents(ctx);
    case 'privacy':
      return privacy(ctx);
    case 'mcp':
      return mcp();
    case 'about':
      return about(ctx);
  }
}

function general({ data, shown, save }: SectionContext): SettingCard[] {
  const cards: SettingCard[] = [
    {
      id: 'appearance',
      title: 'Appearance',
      items: [
        {
          id: 'theme',
          title: 'Theme',
          description: 'System follows the operating system.',
          control: () => (
            <Segmented
              label="Theme"
              value={shown.theme}
              options={THEMES}
              onChange={(theme) => {
                applyTheme(theme);
                save({ theme });
              }}
            />
          ),
        },
      ],
    },
  ];
  if (data.terminals.length > 0) {
    cards.push({
      id: 'terminal',
      title: 'Terminal',
      items: [
        {
          id: 'terminal',
          title: 'Resume in',
          description: 'Terminal app for Resume. Automatic uses the first installed of cmux, Ghostty or Terminal. Also the default for the Resume menu.',
          control: () => {
            const saved = data.terminals.find((t) => t.id === shown.terminal);
            const automatic = data.terminals.find((t) => t.id === data.terminal)?.name;
            return (
              <Menu
                label="Resume in"
                variant="secondary"
                items={[
                  {
                    id: 'automatic',
                    label: automatic ? `Automatic (${automatic})` : 'Automatic',
                    checked: saved === undefined,
                    onSelect: () => save({ terminal: null }),
                  },
                  ...data.terminals.map((t) => ({
                    id: t.id,
                    label: t.name,
                    checked: saved?.id === t.id,
                    onSelect: () => save({ terminal: t.id }),
                  })),
                ]}
              >
                {saved?.name ?? 'Automatic'}
              </Menu>
            );
          },
        },
      ],
    });
  }
  return cards;
}

function agents({ data, shown, save }: SectionContext): SettingCard[] {
  const off = new Set<AITool>(shown.disabledTools);
  const toggle = (tool: AITool, on: boolean) => {
    const next = new Set(off);
    if (on) next.delete(tool);
    else next.add(tool);
    save({ disabledTools: [...next] });
  };
  return [
    {
      id: 'agents',
      title: 'Agents',
      help: 'A switched-off agent is hidden from the session list, quota rings, search and MCP results. Its files are not touched.',
      items: data.agents.length
        ? data.agents.map((agent) => ({
            id: agent.id,
            title: agent.name,
            description: `${agent.count} session${agent.count === 1 ? '' : 's'}`,
            icon: <AgentIcon tool={agent.id} size={16} />,
            control: (labelledBy) => (
              <Switch checked={!off.has(agent.id)} labelledBy={labelledBy} onChange={(on) => toggle(agent.id, on)} />
            ),
          }))
        : [{ id: 'none', title: 'No agents found', description: 'No agents found on this machine yet.' }],
    },
    {
      id: 'duplicates',
      title: 'Duplicates',
      items: [
        {
          id: 'openbot-duplicates',
          title: 'Hide OpenBot duplicates',
          description: 'Claude and Codex sessions that OpenBot ran are listed once, under OpenBot.',
          control: (labelledBy) => (
            <Switch
              checked={shown.hideOpenBotDuplicates}
              labelledBy={labelledBy}
              onChange={(on) => save({ hideOpenBotDuplicates: on })}
            />
          ),
        },
      ],
    },
  ];
}

function privacy({ hiddenCount, openHidden }: SectionContext): SettingCard[] {
  const hiddenText = hiddenCount === 0 ? 'No sessions hidden' : hiddenCount === 1 ? '1 session hidden' : `${hiddenCount} sessions hidden`;
  return [
    {
      id: 'redaction',
      title: 'Redaction',
      items: [
        {
          id: 'redaction',
          title: 'What is redacted',
          description:
            'Text inside private tags is masked. So are well-known credential shapes (API keys, GitHub, GitLab, AWS, Slack and Stripe tokens, JWTs), PEM private keys, Authorization headers, and key=value pairs whose name says secret. This applies to what SessionMem shows, searches and sends to agents over MCP. Session files are never rewritten.',
        },
      ],
    },
    {
      id: 'hidden',
      title: 'Hidden sessions',
      items: [
        {
          id: 'hidden',
          title: 'Hidden sessions',
          description: `${hiddenText}. Hidden sessions leave the lists and search. Their files stay on disk.`,
          control: () => (
            <Button size="sm" onClick={openHidden} aria-label="Manage hidden sessions">
              Manage
            </Button>
          ),
        },
      ],
    },
    {
      id: 'delete',
      title: 'Deleting',
      items: [
        {
          id: 'trash',
          title: 'Delete moves to Trash',
          description:
            'Deleting asks for confirmation, then moves the session files to the Trash. Only files that belong to one session are deleted; shared databases can only be hidden. On Windows the files are removed permanently.',
        },
      ],
    },
  ];
}

function mcp(): SettingCard[] {
  return [
    {
      id: 'mcp',
      title: 'MCP server',
      items: [
        {
          id: 'mcp-install',
          title: 'SessionMem MCP server',
          description: 'Lets your agents search and read past sessions. Installs into each agent’s config.',
          body: <Command text="sessionmem install" />,
        },
      ],
    },
    {
      id: 'hook',
      title: 'Context hook',
      items: [
        {
          id: 'context-hook',
          title: 'Claude Code SessionStart hook',
          description:
            'Opt-in. When Claude Code starts, adds recent sessions from the current folder. Plain install does not add it.',
          body: <Command text="sessionmem install --context-hook" />,
        },
      ],
    },
    {
      id: 'remove',
      title: 'Remove',
      items: [
        {
          id: 'uninstall',
          title: 'Uninstall',
          description: 'Removes the MCP server, agent rules and the context hook. Session files are not touched.',
          body: <Command text="sessionmem uninstall" />,
        },
      ],
    },
  ];
}

function about({ health, healthFailed, shown, save, update, onUpdate }: SectionContext): SettingCard[] {
  const version = health?.version ?? (healthFailed ? 'unknown' : '…');
  return [
    {
      id: 'app',
      items: [
        {
          id: 'version',
          title: 'Version',
          description: update?.available
            ? update.canApply
              ? `SessionMem ${update.latest} is available.`
              : `SessionMem ${update.latest} is available. Run: npx @katzfiell/session-mem@latest install`
            : undefined,
          control: () => (
            <span className="flex items-center gap-3">
              <span className="text-13 text-secondary">{version}</span>
              {update?.available && update.canApply && (
                <Button variant="primary" size="sm" onClick={onUpdate}>
                  Update
                </Button>
              )}
            </span>
          ),
        },
        {
          id: 'check-updates',
          title: 'Check for updates',
          description: 'Asks the npm registry once a day for a newer version. Nothing installs until you press Update.',
          control: (labelledBy) => (
            <Switch checked={shown.checkUpdates} labelledBy={labelledBy} onChange={(on) => save({ checkUpdates: on })} />
          ),
        },
        {
          id: 'server',
          title: 'Server',
          control: () => <code className="text-12 text-secondary">{window.location.origin}</code>,
        },
        {
          id: 'source',
          title: 'Source',
          control: () => (
            <a href={REPO_URL} target="_blank" rel="noreferrer" className="text-13 text-accent hover:underline">
              GitHub
            </a>
          ),
        },
      ],
    },
  ];
}

/** A shell command with a copy button. Read-only: the user runs it in a terminal. */
function Command({ text }: { text: string }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-sm bg-code-bg px-3 py-2">
      <code className="min-w-0 truncate font-mono text-12 text-primary">{text}</code>
      <CopyButton text={text} className="shrink-0" />
    </div>
  );
}
