import { useEffect } from 'react';

/** Keep the phone screen on while `active` (where the browser supports it; needs HTTPS). */
export default function useWakeLock(active) {
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return;
    let lock = null;
    let cancelled = false;

    const acquire = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const next = await navigator.wakeLock.request('screen');
        if (cancelled) next.release();
        else lock = next;
      } catch (_) {
        // Refused (e.g. battery saver) - reconnecting still covers us
      }
    };

    acquire();
    // The browser releases the lock whenever the page is hidden
    document.addEventListener('visibilitychange', acquire);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', acquire);
      lock?.release().catch(() => {});
    };
  }, [active]);
}
