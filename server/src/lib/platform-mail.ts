// The platform's own mail: sign-up links, approvals and help for a company's administrator.
// Companies send their own mail through their own connections, not through this.
import nodemailer from 'nodemailer';
import { savedMail, type MailSettings } from './platform-settings.js';

type Send = (to: string, subject: string, body: string) => Promise<void>;
let stand: Send | null = null;
/** Tests stand in for the platform's mail server here. */
export const setPlatformMail = (next: Send | null) => (stand = next);

const LOCAL = new Set(['localhost', '127.0.0.1', '::1']);

export function senderFor(settings: MailSettings): Send {
  if (stand) return stand;
  return async (to, subject, text) => {
    await nodemailer
      .createTransport({
        host: settings.host,
        port: settings.port,
        secure: settings.secure,
        // A password and sign-in links never cross a network unencrypted.
        requireTLS: !settings.secure && !LOCAL.has(settings.host),
        auth: settings.user ? { user: settings.user, pass: settings.password } : undefined,
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
        socketTimeout: 20_000,
      })
      .sendMail({ from: settings.from, to, subject, text });
  };
}

/** Where the platform's mail goes now: the screen's settings, else the settings file. */
export async function platformMail(log: (message: string) => void): Promise<Send | null> {
  if (stand) return stand;
  const saved = await savedMail();
  if (saved) return senderFor(saved);
  const url = process.env.PLATFORM_SMTP_URL;
  const from = process.env.PLATFORM_MAIL_FROM;
  if (url && from) {
    return async (to, subject, text) => {
      await nodemailer.createTransport(url).sendMail({ from, to, subject, text });
    };
  }
  // On a developer's own computer the message is printed instead. Never on a live server.
  if (process.env.NODE_ENV !== 'production') return async (to, subject, text) => log(`Mail for ${to}: ${subject}\n${text}`);
  return null;
}
