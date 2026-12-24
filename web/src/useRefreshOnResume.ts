import { useEffect, useRef } from 'react';

/**
 * Reloads as soon as the app returns to the foreground, so changes made on another
 * device show at once instead of after the next poll (or never, on pages that do not poll).
 */
export function useRefreshOnResume(refresh: () => unknown): void {
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  });
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') latest.current();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);
}
