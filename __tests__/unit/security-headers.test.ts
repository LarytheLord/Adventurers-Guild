// Asserts the HTTP security headers that next.config.mjs sends on every route.
// The CSP is checked as report-only on purpose: see the comment in next.config.mjs.
import { transpileModule, ModuleKind } from 'typescript';
import { readFileSync } from 'fs';
import { join } from 'path';

type HeaderRule = { source: string; headers: { key: string; value: string }[] };

// jest here runs CommonJS and cannot import an .mjs file, so compile the real
// config file to CommonJS in memory and run it. Nothing is mocked or copied.
function loadNextConfig(): { headers?: () => Promise<HeaderRule[]> } {
  const source = readFileSync(join(process.cwd(), 'next.config.mjs'), 'utf8');
  const { outputText } = transpileModule(source, {
    compilerOptions: { module: ModuleKind.CommonJS },
  });
  const mod: { exports: { default?: unknown } } = { exports: {} };
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, require);
  return mod.exports.default as { headers?: () => Promise<HeaderRule[]> };
}

async function allHeaders(): Promise<Record<string, string>> {
  const config = loadNextConfig();
  expect(typeof config.headers).toBe('function');
  const rules = await config.headers!();
  const catchAll = rules.filter((r) => r.source === '/(.*)');
  expect(catchAll).toHaveLength(1);
  const out: Record<string, string> = {};
  for (const h of catchAll[0].headers) out[h.key] = h.value;
  return out;
}

describe('security headers in next.config.mjs', () => {
  // The Sentry wrapper in the real config prints deprecation warnings when loaded.
  beforeAll(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterAll(() => {
    jest.restoreAllMocks();
  });

  it('applies one rule to every route', async () => {
    const rules = await loadNextConfig().headers!();
    expect(rules.map((r) => r.source)).toEqual(['/(.*)']);
  });

  it('sends the four enforced headers', async () => {
    const h = await allHeaders();
    expect(h['X-Content-Type-Options']).toBe('nosniff');
    expect(h['X-Frame-Options']).toBe('DENY');
    expect(h['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
    expect(h['Permissions-Policy']).toBe('camera=(), microphone=(), geolocation=()');
  });

  it('does not repeat Strict-Transport-Security (Vercel already sends it)', async () => {
    expect(await allHeaders()).not.toHaveProperty('Strict-Transport-Security');
  });

  it('sends the CSP as report-only, never enforced', async () => {
    const h = await allHeaders();
    expect(h).toHaveProperty('Content-Security-Policy-Report-Only');
    expect(h).not.toHaveProperty('Content-Security-Policy');
  });

  describe('report-only CSP content', () => {
    const directives = async () => {
      const csp = (await allHeaders())['Content-Security-Policy-Report-Only'];
      const map: Record<string, string[]> = {};
      for (const part of csp.split(';')) {
        const [name, ...values] = part.trim().split(/\s+/);
        if (name) map[name] = values;
      }
      return map;
    };

    it('starts from default-src self and blocks plugins and foreign base tags', async () => {
      const d = await directives();
      expect(d['default-src']).toEqual(["'self'"]);
      expect(d['object-src']).toEqual(["'none'"]);
      expect(d['base-uri']).toEqual(["'self'"]);
    });

    it('allows the inline scripts Next.js and the layout need (no nonces)', async () => {
      const d = await directives();
      expect(d['script-src']).toEqual(expect.arrayContaining(["'self'", "'unsafe-inline'"]));
      expect(d['script-src']).not.toContain('*');
    });

    it('allows what the app really loads: inline styles, https and data images, fonts, Sentry', async () => {
      const d = await directives();
      expect(d['style-src']).toEqual(expect.arrayContaining(["'self'", "'unsafe-inline'"]));
      expect(d['img-src']).toEqual(expect.arrayContaining(["'self'", 'data:', 'blob:', 'https:']));
      expect(d['font-src']).toEqual(expect.arrayContaining(["'self'", 'data:']));
      expect(d['connect-src']).toEqual(expect.arrayContaining(["'self'", 'https://*.ingest.sentry.io', 'https://cloudflareinsights.com']));
      // Cloudflare adds its analytics beacon in front of the site; the live pages reported it as a violation.
      expect(d['script-src']).toContain('https://static.cloudflareinsights.com');
      expect(d['worker-src']).toEqual(expect.arrayContaining(["'self'", 'blob:']));
    });

    it('leaves frame-ancestors out (ignored in report-only; X-Frame-Options covers framing)', async () => {
      expect(await directives()).not.toHaveProperty('frame-ancestors');
    });

    it('allows unsafe-eval only outside production', async () => {
      const env = process.env as Record<string, string | undefined>;
      const saved = env.NODE_ENV;
      try {
        env.NODE_ENV = 'production';
        expect((await directives())['script-src']).not.toContain("'unsafe-eval'");
        env.NODE_ENV = 'development';
        expect((await directives())['script-src']).toContain("'unsafe-eval'");
      } finally {
        env.NODE_ENV = saved;
      }
    });

    it('does not set form-action (OAuth sign-in redirects off site)', async () => {
      expect(await directives()).not.toHaveProperty('form-action');
    });

    it('has no reporting endpoint', async () => {
      const csp = (await allHeaders())['Content-Security-Policy-Report-Only'];
      expect(csp).not.toMatch(/report-uri|report-to/);
    });
  });

  it('keeps the existing redirects', async () => {
    const config = loadNextConfig() as { redirects?: () => Promise<unknown[]> };
    expect(await config.redirects!()).toEqual([
      { source: '/business', destination: '/', permanent: true },
    ]);
  });
});
