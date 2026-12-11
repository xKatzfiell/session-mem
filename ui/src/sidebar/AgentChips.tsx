import { AgentIcon } from '../components/AgentIcon';
import { Chip } from '../components/ui';
import type { ToolCountDTO } from '../api';

interface AgentChipsProps {
  tools: ToolCountDTO[];
  value: string;
  onChange: (tool: string) => void;
}

/** "All" plus one chip per agent with sessions, each with its count. Agents with none are hidden unless selected. */
export function AgentChips({ tools, value, onChange }: AgentChipsProps) {
  const total = tools.reduce((sum, t) => sum + t.count, 0);
  return (
    <div role="group" aria-label="Filter by agent" className="flex flex-wrap gap-1">
      <Chip selected={value === ''} count={total} onClick={() => onChange('')}>
        All
      </Chip>
      {tools
        .filter((t) => t.count > 0 || t.id === value)
        .map((t) => (
          <Chip key={t.id} selected={value === t.id} count={t.count} onClick={() => onChange(t.id)}>
            <AgentIcon tool={t.id} size={12} />
            {t.name}
          </Chip>
        ))}
    </div>
  );
}
