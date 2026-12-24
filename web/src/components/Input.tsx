import { AlertCircle } from 'lucide-react';
import {
  useId,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';

interface FieldWrapperProps {
  readonly id: string;
  readonly label?: string | undefined;
  readonly hint?: string | undefined;
  readonly error?: string | undefined;
  readonly children: ReactNode;
}

function FieldWrapper({ id, label, hint, error, children }: FieldWrapperProps) {
  return (
    <div className="ui-field">
      {label ? (
        <label className="ui-field-label" htmlFor={id}>
          {label}
        </label>
      ) : null}
      {children}
      {error ? (
        <span id={`${id}-error`} className="ui-field-error" role="alert">
          <AlertCircle size={13} aria-hidden="true" />
          {error}
        </span>
      ) : hint ? (
        <span id={`${id}-hint`} className="ui-field-hint">
          {hint}
        </span>
      ) : null}
    </div>
  );
}

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  readonly label?: string | undefined;
  readonly hint?: string | undefined;
  readonly error?: string | undefined;
}

export function Input({ id: explicitId, label, hint, error, className, ...rest }: InputProps) {
  const generatedId = useId();
  const id = explicitId ?? generatedId;
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;

  return (
    <FieldWrapper id={id} label={label} hint={hint} error={error}>
      <input
        id={id}
        className={`ui-input${className ? ` ${className}` : ''}`}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        {...rest}
      />
    </FieldWrapper>
  );
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  readonly label?: string | undefined;
  readonly hint?: string | undefined;
  readonly error?: string | undefined;
}

export function Textarea({
  id: explicitId,
  label,
  hint,
  error,
  className,
  ...rest
}: TextareaProps) {
  const generatedId = useId();
  const id = explicitId ?? generatedId;
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;

  return (
    <FieldWrapper id={id} label={label} hint={hint} error={error}>
      <textarea
        id={id}
        className={`ui-textarea${className ? ` ${className}` : ''}`}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        {...rest}
      />
    </FieldWrapper>
  );
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  readonly label?: string | undefined;
  readonly hint?: string | undefined;
  readonly error?: string | undefined;
  readonly children: ReactNode;
}

export function Select({
  id: explicitId,
  label,
  hint,
  error,
  className,
  children,
  ...rest
}: SelectProps) {
  const generatedId = useId();
  const id = explicitId ?? generatedId;
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;

  return (
    <FieldWrapper id={id} label={label} hint={hint} error={error}>
      <select
        id={id}
        className={`ui-select${className ? ` ${className}` : ''}`}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        {...rest}
      >
        {children}
      </select>
    </FieldWrapper>
  );
}
