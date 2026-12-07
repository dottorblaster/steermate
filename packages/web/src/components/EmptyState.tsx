import type { ReactNode } from "react";

export interface EmptyStateProps {
  eyebrow?: string;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}

export function EmptyState({ eyebrow, title, children, action }: EmptyStateProps) {
  return (
    <section className="empty-state" aria-labelledby="empty-state-title">
      {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
      <h2 id="empty-state-title">{title}</h2>
      {children ? <div className="empty-state__body">{children}</div> : null}
      {action ? <div className="empty-state__action">{action}</div> : null}
    </section>
  );
}
