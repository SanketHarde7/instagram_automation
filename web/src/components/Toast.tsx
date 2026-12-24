import { Toaster, toast } from 'sonner';

export function AppToaster() {
  return (
    <Toaster
      position="bottom-right"
      theme="dark"
      closeButton
      toastOptions={{
        style: {
          background: 'var(--raised)',
          border: '1px solid var(--border)',
          color: 'var(--text)',
          fontFamily: 'var(--font)',
          fontSize: 'var(--text-sm)',
        },
      }}
    />
  );
}

export function toastSuccess(message: string): void {
  toast.success(message, { duration: 3_500 });
}

export function toastInfo(message: string): void {
  toast(message, { duration: 4_000 });
}

/**
 * Error toasts always state what happened and what to do, and stay open until
 * the user dismisses them (UI_GUIDE.md section 7).
 */
export function toastError(summary: string, action: string): void {
  toast.error(summary, {
    description: action,
    duration: Number.POSITIVE_INFINITY,
  });
}
