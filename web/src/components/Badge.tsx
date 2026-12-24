import type { ReactNode } from 'react';

export type BadgeTone = 'ok' | 'warn' | 'danger' | 'accent' | 'neutral';

export interface BadgeProps {
  readonly tone?: BadgeTone;
  readonly icon?: ReactNode;
  readonly children: ReactNode;
}

export function Badge({ tone = 'neutral', icon, children }: BadgeProps) {
  const toneClass = tone === 'neutral' ? '' : ` ui-badge-${tone}`;
  return (
    <span className={`ui-badge${toneClass}`}>
      {icon}
      <span>{children}</span>
    </span>
  );
}
