import { useState } from 'react';
import { useToast } from '../components/ui';

/** Clipboard write. Resolves false when the browser refuses (no permission, or no Clipboard API). */
export async function copyText(text: string): Promise<boolean> {
  // shortcut: no execCommand fallback. Localhost is a secure context, so navigator.clipboard is present.
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Copies `text`, then shows "Copied" for a moment. A refused copy becomes an error toast. */
export function CopyButton({ text, className = '' }: { text: string; className?: string }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      className={`cursor-pointer rounded-xs px-1 text-11 text-tertiary hover:text-primary ${className}`}
      onClick={async () => {
        if (await copyText(text)) {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1400);
        } else {
          toast('Clipboard access failed', 'error');
        }
      }}
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}
