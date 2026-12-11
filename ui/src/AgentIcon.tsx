import { useState } from 'react';

// Icon files in web/icons/. Tools without a file (goose, gemini uses antigravity) fall back to a letter.
const ICONS: Record<string, { light: string; dark: string }> = {
  claude: { light: 'claude', dark: 'claude' },
  codex: { light: 'codex', dark: 'codex' },
  gemini: { light: 'antigravity', dark: 'antigravity' },
  openbot: { light: 'openbot', dark: 'openbot' },
  copilot: { light: 'copilot-light', dark: 'copilot-dark' },
  opencode: { light: 'opencode-light', dark: 'opencode-dark' },
  qwen: { light: 'qwen-light', dark: 'qwen-dark' },
  ollama: { light: 'ollama-light', dark: 'ollama-dark' },
  cursor: { light: 'cursor-light', dark: 'cursor-dark' },
  pi: { light: 'pi', dark: 'pi' },
  hermes: { light: 'hermes-light', dark: 'hermes-dark' },
};

export function AgentIcon({ tool, size = 16 }: { tool: string; size?: number }) {
  const [broken, setBroken] = useState(false);
  const icon = ICONS[tool];
  if (!icon || broken) {
    return (
      <span
        aria-hidden="true"
        className="flex shrink-0 items-center justify-center rounded bg-neutral-700 text-[10px] font-semibold uppercase text-neutral-200"
        style={{ width: size, height: size }}
      >
        {tool.charAt(0)}
      </span>
    );
  }
  // Light and dark variants; the one for the active colour scheme is shown (Tailwind dark: = prefers-color-scheme).
  return (
    <span className="relative shrink-0" style={{ width: size, height: size }}>
      <img
        src={`/icons/${icon.light}.png`}
        alt=""
        width={size}
        height={size}
        decoding="async"
        onError={() => setBroken(true)}
        className="block dark:hidden"
      />
      <img
        src={`/icons/${icon.dark}.png`}
        alt=""
        width={size}
        height={size}
        decoding="async"
        onError={() => setBroken(true)}
        className="hidden dark:block"
      />
    </span>
  );
}
