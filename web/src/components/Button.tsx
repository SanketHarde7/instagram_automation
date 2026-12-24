import { Loader2 } from 'lucide-react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Tooltip } from './Tooltip.js';

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ok' | 'ghost';
export type ButtonSize = 'sm' | 'md';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly loading?: boolean;
  readonly disabledReason?: string | undefined;
  readonly children: ReactNode;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  disabled = false,
  disabledReason,
  type = 'button',
  className,
  children,
  ...rest
}: ButtonProps) {
  const isDisabled = disabled || loading;
  const variantClass = variant === 'secondary' ? '' : ` ui-btn-${variant}`;
  const sizeClass = size === 'sm' ? ' ui-btn-sm' : '';
  const extraClass = className ? ` ${className}` : '';

  const button = (
    <button
      type={type}
      className={`ui-btn${variantClass}${sizeClass}${extraClass}`}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      {...rest}
    >
      <span className={`ui-btn-content${loading ? ' hidden' : ''}`}>{children}</span>
      {loading ? (
        <span className="ui-btn-spinner" aria-hidden="true">
          <Loader2 size={15} className="spin" />
        </span>
      ) : null}
    </button>
  );

  // Wrap disabled buttons in a span so Radix Tooltip still receives pointer/focus events.
  if (isDisabled && disabledReason && !loading) {
    return (
      <Tooltip content={disabledReason}>
        <span className="ui-btn-disabled-wrap" tabIndex={0}>
          {button}
        </span>
      </Tooltip>
    );
  }

  return button;
}
