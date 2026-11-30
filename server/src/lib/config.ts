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
  return problems;
}
