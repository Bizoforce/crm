/** Refuses to start a production server with settings that would be unsafe or broken. */
export function configProblems(env: Record<string, string | undefined>) {
  if (env.NODE_ENV !== 'production') return [];
  const problems: string[] = [];
  const origin = env.WEB_ORIGIN ?? '';
  if (!/^https:\/\/[^/]+$/.test(origin)) problems.push('WEB_ORIGIN must be the https address of the site, with no path or trailing slash');
  // With many companies it also makes each one's database password.
  if ((env.APP_SECRET ?? '').length < 32) problems.push('APP_SECRET must be at least 32 characters');
  if (!env.DATABASE_URL) problems.push('DATABASE_URL is missing');
  if (!env.UPLOAD_DIR) problems.push('UPLOAD_DIR must point at storage that is kept between releases');
  if (env.MULTI_TENANT === 'yes' && !(env.PLATFORM_SMTP_URL && env.PLATFORM_MAIL_FROM)) {
    problems.push('With MULTI_TENANT, PLATFORM_SMTP_URL and PLATFORM_MAIL_FROM are needed so that companies can sign up');
  }
  // Public sign-up without a CAPTCHA has to be a choice, not an oversight.
  if (env.MULTI_TENANT === 'yes' && env.PLATFORM_CAPTCHA !== 'off' && !(env.PLATFORM_CAPTCHA_SITE_KEY && env.PLATFORM_CAPTCHA_SECRET)) {
    problems.push('With MULTI_TENANT, set PLATFORM_CAPTCHA_SITE_KEY and PLATFORM_CAPTCHA_SECRET (Cloudflare Turnstile), or PLATFORM_CAPTCHA=off');
  }
  return problems;
}
