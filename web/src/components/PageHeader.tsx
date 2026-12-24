import type { ReactNode } from 'react';

export interface PageHeaderProps {
  readonly title: string;
  readonly purpose: string;
  readonly actions?: ReactNode | undefined;
}

export function PageHeader({ title, purpose, actions }: PageHeaderProps) {
  return (
    <header className="page-header">
      <div className="page-header-copy">
        <h1 className="page-title">{title}</h1>
        <p className="page-purpose">{purpose}</p>
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </header>
  );
}
