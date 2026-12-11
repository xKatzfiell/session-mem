// Resume as a split button. The main part resumes in the current terminal; the chevron picks another
// installed terminal, which also becomes the default (the worker saves it). Terminal choices are only
// offered when the session resumes in a terminal and more than one app is installed (macOS).
import type { TerminalApp, TerminalOption } from '../api';
import { Button, Menu } from '../components/ui';

interface ResumeButtonProps {
  canResume: boolean;
  /** The server's label, e.g. "Resume in Ghostty" or "Open in Codex". */
  label: string;
  pending: boolean;
  /** Terminals to choose from. Pass [] when the choice does not apply. */
  terminals: TerminalOption[];
  current: TerminalApp | null;
  onResume: (terminal?: TerminalApp) => void;
}

export function ResumeButton({ canResume, label, pending, terminals, current, onResume }: ResumeButtonProps) {
  const disabled = !canResume || pending;
  const split = terminals.length > 1;
  const main = (
    <Button
      variant="primary"
      disabled={disabled}
      title={canResume ? label || 'Resume this session' : 'Resume not available for this session'}
      className={split ? 'rounded-r-none' : undefined}
      onClick={() => onResume()}
    >
      {pending ? 'Opening…' : label || 'Resume'}
    </Button>
  );
  if (!split || !canResume) return main;
  return (
    <div className="inline-flex gap-px">
      {main}
      <Menu
        label="Choose terminal"
        variant="primary"
        triggerClassName="rounded-l-none"
        items={terminals.map((t) => ({
          id: t.id,
          label: t.name,
          checked: t.id === current,
          disabled: pending,
          onSelect: () => onResume(t.id),
        }))}
      >
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 9l6 6 6-6" />
        </svg>
      </Menu>
    </div>
  );
}
