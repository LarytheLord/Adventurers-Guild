// Content-Security-Policy is sent as REPORT-ONLY on purpose. HTTP security headers
// were added in d9749eb (PR #331) and deleted five hours later in 47d7ff0 with no
// explanation. That policy was an enforced `default-src 'self'` with no script-src,
// which blocks Next.js's inline bootstrap scripts, so the removal was most likely a
// broken site. Report-only logs violations in the browser console without blocking
// anything. There is no reporting endpoint, so violations only show in the visitor's
// own browser console and nobody collects them. Before promoting this to
// `Content-Security-Policy`, load the real pages (home, faq, login, dashboard, quest
// pages) on a Vercel preview with the console open and fix every violation, or add a
// report-uri first.
//
// What the app loads, and why each source is listed:
// - 'unsafe-inline' scripts: Next inlines its bootstrap and flight data, and
//   app/layout.tsx has an inline <Script>. Removing it needs nonces (not built yet).
// - 'unsafe-inline' styles: Next and the UI libraries inject style attributes.
// - Fonts: geist is self-hosted by next/font, so 'self' (data: for small inlined fonts).
// - Images: user avatars and logos come from arbitrary https hosts, plus data: and blob:.
// - Cloudflare Web Analytics: Cloudflare sits in front of the site and adds beacon.min.js from
//   static.cloudflareinsights.com (found with a securitypolicyviolation listener on the live home
//   page and /login, 3 Dec 2026). The beacon reports to cloudflareinsights.com.
// - Connect: Sentry (sentry.client.config.ts) posts to *.ingest.sentry.io. The Vercel
//   Analytics script and beacon use same-origin /_vercel/insights, covered by 'self'.
// - Workers: Sentry Replay uses a blob: worker.
// - form-action is not set: OAuth sign-in redirects to github.com and google.com and
//   some browsers apply form-action to the redirect target.
// - 'unsafe-eval' only outside production, for React Fast Refresh in `next dev`.
const isProd = process.env.NODE_ENV === 'production';
const contentSecurityPolicyReportOnly = [
  `default-src 'self'`,
  `script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com${isProd ? '' : " 'unsafe-eval'"}`,
  `style-src 'self' 'unsafe-inline'`,
  `img-src 'self' data: blob: https:`,
  `font-src 'self' data:`,
  `connect-src 'self' https://cloudflareinsights.com https://*.ingest.sentry.io https://*.ingest.us.sentry.io https://*.ingest.de.sentry.io`,
  `worker-src 'self' blob:`,
  `object-src 'none'`,
  `base-uri 'self'`,
  // frame-ancestors is left out on purpose: browsers ignore it in a report-only
  // policy and log a warning. X-Frame-Options DENY covers framing.
].join('; ');

/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    unoptimized: true,
  },
  reactStrictMode: true,
  serverExternalPackages: ['@prisma/client', 'prisma'],
  // X-Frame-Options DENY is safe: the app embeds nothing and is not embedded
  // (no iframe, embed or object in app/, components/ or lib/).
  // Strict-Transport-Security is left to Vercel, which already sends it.
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          { key: 'Content-Security-Policy-Report-Only', value: contentSecurityPolicyReportOnly },
        ],
      },
    ];
  },
  async redirects() {
    return [{ source: '/business', destination: '/', permanent: true }];
  },
};

// Import Sentry configuration (only wraps with Sentry if DSN is configured)
let sentryConfig = nextConfig;
try {
  const { withSentryConfig } = require('@sentry/nextjs');
  sentryConfig = withSentryConfig(nextConfig, {
    // For all available options, see:
    // https://github.com/getsentry/sentry-javascript/tree/develop/packages/nextjs/types/config/types.ts

    org: process.env.SENTRY_ORG,
    project: process.env.SENTRY_PROJECT,

    // Only print logs for Sentry initialization in CI
    silent: !process.env.CI,

    // Upload source maps to Sentry
    widenClientFileUpload: true,

    // Transpiles SDK to be compatible with IE11 (increases bundle size)
    transpileClientSDK: false,

    // Hides source maps from generated client bundles
    hideSourceMaps: true,

    // Automatically tree-shake Sentry logger statements to reduce bundle size
    disableLogger: true,

    // Enables automatic instrumentation of Vercel Cron Monitors.
    automaticVercelMonitors: true,
  });
} catch {
  // Sentry not installed or misconfigured, use plain config
}

export default sentryConfig;
