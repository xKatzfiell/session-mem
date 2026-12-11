# SessionMem UI (`/`)

React 19 + Tailwind v4 + Vite. Built into `web/app/` and served by `src/worker.ts` at `/` (`/app` redirects there).

Commands (from the repo root): `npm run ui:dev` (Vite dev server), `npm run ui:build`, `npm run typecheck`.
The full `npm run build` also compiles `src/` and then runs `ui:build`.

## Rules

- **CSP is strict**: no inline `<script>`, no inline `<style>` blocks, no `style` attributes in HTML.
  React `style={{...}}` props are fine (set through the CSSOM).
- **No runtime dependencies** beyond React. No router, no component kit (Radix etc.).
- Import wire types from `src/` with `import type` only (see `api/types.ts`). Never import runtime code from `src/`.
- Session identity is the composite `id` (`tool:origin:sessionId`). Never key by `sessionId` alone.
- The client sends session IDs only. Do not add calls that take a path or a command.

## Layout

| Path | What lives there |
|------|------------------|
| `src/main.tsx` | Entry. Applies the cached theme before render. |
| `src/App.tsx` | Shell: rail, sidebar, main. Wraps `ToastProvider`. |
| `src/index.css` | Tokens (`@theme static`), focus ring, reduced-motion rule. |
| `src/theme.ts` | `applyTheme`, `useThemeSync` (reads `/api/settings`), cached theme key. |
| `src/api/client.ts` | Token, `request` (throws `ApiError`), `mutate` (returns `MutationResult`). |
| `src/api/endpoints.ts` | `readPaths` (GET URLs) and typed write functions (`setPinned`, `hideSessions`, ...). |
| `src/api/hooks.ts` | `useResource` plus `useSessions`, `useSession`, `useSearch`, `useHiddenSessions`, `useQuotas`, `useUsage`, `useLinks`, `useSettings`, `useHealth`, `useMutation`. |
| `src/api/events.ts` | One shared `EventSource`. `subscribeSessionsChanged` refetches live resources. |
| `src/api/types.ts` | Re-exports the worker DTOs and adds the few response types the DTOs lack. |
| `src/app/useView.ts` | Hash routing (`#/usage`), `VIEW_IDS`. |
| `src/app/views.tsx` | `VIEW_BODY` (what main renders for each view). |
| `src/app/selection.tsx` | `SelectionProvider`, `useSelection()`: the open session, kept in `#/sessions/<id>`. |
| `src/app/ViewFrame.tsx` | Header and scroll body for the secondary views. |
| `src/rail/` | Quota rings and their hover card (the rail's bottom stack). |
| `src/usage/` | Usage view, stacked daily cost chart, number formats. |
| `src/settings/` | Settings view: own nav and search (`#/settings/<section>`). `model.ts` has the sections and the row type, `sections.tsx` builds each section's cards, `SettingsView.tsx` is the layout, and `Switch` is the control. |
| `src/links/` | Linked chats view. |
| `src/app/useSidebarHidden.ts` | Sidebar visibility, `sessionmem_sidebar_hidden`, Cmd/Ctrl+B (ignored on phones). |
| `src/app/sidebarContext.tsx` | `SidebarProvider` / `useSidebar()`: the shared session list (one request), agent filter, mobile drawer, hidden dialog. |
| `src/app/hide.ts` | `hideWithUndo`: hides sessions and shows the Undo toast (sidebar and detail). |
| `src/components/TokenDialog.tsx` | Shown on a missing or rejected token (`sessionmem:auth-required`). |
| `src/components/LiveIndicator.tsx` | Live / Paused indicator from `useLiveStatus()`. |
| `src/components/ui/` | Primitives: Button, IconButton, Tooltip, Popover, Menu, Dialog, ConfirmDialog, Toast, Chip, Segmented, Spinner, Skeleton, EmptyState. |
| `src/components/` | App-level pieces: IconRail, SessionSidebar, AgentIcon, icons. |
| `src/sessions/` | Pure session helpers (date groups). |

## Tokens

Use the class names. Do not write hex values or `neutral-*` in components. The default Tailwind palette is removed on purpose.

- Surfaces: `bg-frame` (outer), `bg-canvas` (main), `bg-surface` (sidebar, popovers), `bg-raised`, `bg-active` (hover and selected), `bg-subtle`.
- Borders: `border-hairline`, `border-strong`.
- Text: `text-primary`, `text-secondary`, `text-tertiary`. On a solid fill: `text-on-solid`.
- Controls: `bg-solid` / `hover:bg-solid-hover` (the one filled button), `text-accent` / `bg-accent` (the lilac accent).
- Status: `text-danger` / `bg-danger`, `text-live-green`, `text-live-amber`.
- Agents: `text-tool-claude`, `text-tool-codex`, ... (one per tool id).
- Radius: `rounded-xs` (4), `rounded-sm` (6), `rounded-md` (8), `rounded-lg` (12), `rounded-pill`.
- Type: `text-11`, `text-12`, `text-13` (body), `text-14`, `text-16`, `text-20`.
- Spacing: 1 unit = 4px. Use `p-1 p-2 p-3 p-4 p-6 p-8` (4 8 12 16 24 32), `h-6`, `h-8`, `size-6`, `size-8`.
- Shadows: `shadow-popover`, `shadow-toast`. Motion: `duration-fast` (120ms), `duration-base` (180ms), `duration-slow` (240ms), `ease-openbot`, `ease-inout`. Animate `transform` and `opacity` only.
- Colours follow `data-theme` on `<html>` (set by `theme.ts`, always `light` or `dark`). `dark:` works the same way; prefer tokens over `dark:`.

## Adding a view

1. Add the id to `VIEW_IDS` in `src/app/useView.ts`.
2. Add a button for it in `src/components/IconRail.tsx`.
3. Replace the placeholder in `VIEW_BODY` with your component. Put it in `src/views/<Name>View.tsx` if it is large.
4. Fetch with the hooks in `src/api/hooks.ts`. Write with the functions in `src/api/endpoints.ts`, and show failures with `useToast()`.

## Writing components

- Buttons: `<Button variant="primary|secondary|ghost|danger" size="sm|md">`. Icon-only: `<IconButton label="...">`. The label is the accessible name and the tooltip.
- Menus: `<Menu label="..." items={[{ id, label, onSelect, danger? }]}>trigger</Menu>`.
- Confirmations: `<ConfirmDialog open title message confirmLabel danger onConfirm onCancel />`. Delete actions are confirmed.
- Feedback: `useToast()('Pinned 1 session')`, or `useToast()('Could not save', 'error')`. With an action: `useToast()('Session hidden', 'info', { label: 'Undo', onClick })`.
- Focus: every control gets the focus ring from the base layer. Do not remove outlines without a replacement.
- Motion: respect reduced motion. The global rule in `index.css` shortens animations; do not add `motion-safe` checks by hand unless the animation is essential.
