'use client';

// Desktop pop-ups for new notifications. Each person switches it on for this browser only.
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

const KEY = 'crm.popups';

export function BrowserNotifications() {
  const [on, setOn] = useState(() => window.localStorage.getItem(KEY) === 'yes' && window.Notification?.permission === 'granted');
  const [note, setNote] = useState('');
  return (
    <div className="space-y-2 text-sm">
      <button
        type="button"
        className="btn-light"
        onClick={async () => {
          if (on) {
            window.localStorage.removeItem(KEY);
            return setOn(false);
          }
          if (!window.Notification) return setNote('This browser cannot show notifications.');
          if ((await window.Notification.requestPermission()) !== 'granted') return setNote('The browser did not allow it.');
          window.localStorage.setItem(KEY, 'yes');
          setOn(true);
          setNote('');
        }}
      >
        {on ? 'Turn off' : 'Turn on'}
      </button>
      {note && <p>{note}</p>}
    </div>
  );
}

/** Sits in the menu and checks every 15 seconds while switched on. */
export function Notifier() {
  useEffect(() => {
    let last: number | null = null;
    const check = async () => {
      if (window.localStorage.getItem(KEY) !== 'yes' || window.Notification?.permission !== 'granted') return;
      const { count } = await api<{ count: number }>('/notifications/unread').catch(() => ({ count: last ?? 0 }));
      // Says only that something arrived: the details stay behind the sign-in.
      if (last !== null && count > last) new window.Notification('CRM', { body: 'You have a new notification.' });
      last = count;
    };
    check();
    const timer = window.setInterval(check, 15_000);
    return () => window.clearInterval(timer);
  }, []);
  return null;
}
