import { useEffect, useState, type FormEvent } from 'react';
import { AUTH_REQUIRED, TOKEN_KEY } from '../api/client';
import { Button, Dialog } from './ui';

/** Shown when the token is missing or rejected (the worker's token changes on each `serve`). Saving reloads the page. */
export function TokenDialog() {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(AUTH_REQUIRED, show);
    return () => window.removeEventListener(AUTH_REQUIRED, show);
  }, []);

  const save = (event: FormEvent) => {
    event.preventDefault();
    const candidate = value.trim();
    if (!candidate) {
      setError('Paste a token from `sessionmem serve`.');
      return;
    }
    try {
      localStorage.setItem(TOKEN_KEY, candidate);
    } catch {
      setError('This browser blocks saving. Open the tokenized URL printed by `sessionmem serve`.');
      return;
    }
    window.location.reload();
  };

  return (
    <Dialog
      open={open}
      onClose={() => setOpen(false)}
      title="Connect to SessionMem"
      description="The session token is missing or was rejected. Open the URL printed by `sessionmem serve`, or paste the current token."
    >
      <form onSubmit={save} className="flex flex-col gap-3">
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          aria-label="Session token"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'token-error' : undefined}
          className="h-8 rounded-md border border-strong bg-canvas px-2.5 font-mono text-13 text-primary"
        />
        {error && (
          <p id="token-error" role="alert" className="text-13 text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end">
          <Button type="submit" variant="primary">
            Save and reload
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
