import type { ReactNode } from 'react';

interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
}

export function EmptyState({ icon, title, description, action }: EmptyStateProps) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center transition-[opacity,translate] duration-slow ease-openbot starting:translate-y-1 starting:opacity-0 motion-reduce:starting:translate-y-0">
      {icon && <div className="text-tertiary">{icon}</div>}
      <p className="text-14 font-medium text-primary">{title}</p>
      {description && <div className="max-w-64 text-13 text-secondary">{description}</div>}
      {action && <div className="pt-2">{action}</div>}
    </div>
  );
}
