'use client';

// The “I am human” box on public forms. Nothing is loaded from Cloudflare unless it is switched on.
import { useEffect, useRef } from 'react';
import { useApi } from '@/lib/api';

declare global {
  interface Window {
    turnstile?: { render: (element: HTMLElement, options: object) => string; remove: (id: string) => void };
  }
}

/** Puts the solved answer in a form field called "captcha". */
export function Captcha() {
  const setup = useApi<{ siteKey: string }>('/public/captcha');
  return <Turnstile siteKey={setup.data?.siteKey} />;
}

/** The box itself, for a key the page already has. Give it a new `key` to ask again after a failed try. */
export function Turnstile({ siteKey }: { siteKey?: string }) {
  const holder = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!siteKey) return;
    let widget = '';
    const draw = () => {
      if (!holder.current || widget || !window.turnstile) return;
      widget = window.turnstile.render(holder.current, {
        sitekey: siteKey,
        callback: (answer: string) => field.current && (field.current.value = answer),
        'expired-callback': () => field.current && (field.current.value = ''),
      });
    };
    let script = document.querySelector<HTMLScriptElement>('script[data-turnstile]');
    if (!script) {
      script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.dataset.turnstile = 'yes';
      document.head.appendChild(script);
    }
    script.addEventListener('load', draw);
    draw();
    return () => {
      script!.removeEventListener('load', draw);
      if (widget) window.turnstile?.remove(widget);
    };
  }, [siteKey]);

  return (
    <>
      <input type="hidden" name="captcha" ref={field} />
      {siteKey && <div ref={holder} />}
    </>
  );
}
