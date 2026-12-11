import { IconRail } from './IconRail';
import { SessionSidebar } from './SessionSidebar';

export function App() {
  return (
    <div className="flex h-dvh overflow-hidden">
      <IconRail />
      <SessionSidebar />
      <main className="flex flex-1 items-center justify-center text-sm text-neutral-500">
        Session view arrives in the next phase.
      </main>
    </div>
  );
}
