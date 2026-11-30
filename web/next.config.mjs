const securityHeaders = [
  // Nobody else may show these pages inside a frame (stops click-jacking).
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Content-Security-Policy', value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self' https://test.payu.in https://secure.payu.in" },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  // Private links carry their key in the address; do not pass it to other sites.
  { key: 'Referrer-Policy', value: 'same-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
];

export default {
  poweredByHeader: false,
  // On a developer's computer each company is tried as name.localhost.
  allowedDevOrigins: ['*.localhost'],
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
  /** The API is proxied so the browser sees one origin and the session cookie stays first-party. */
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${process.env.API_URL ?? 'http://127.0.0.1:4101'}/api/:path*` }];
  },
};
