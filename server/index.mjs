// Production server for Google Cloud Run.
// Serves the Create React App build as a single-page app and mounts the
// serverless handlers in /api at the same paths Vercel used.
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const buildDir = path.join(root, 'build');
const port = Number(process.env.PORT || 8080);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

// Security headers (carried over from vercel.json).
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader(
    'Permissions-Policy',
    'camera=(self), microphone=(self), geolocation=(), interest-cohort=()'
  );
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net; " +
      "style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; " +
      "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://api.openai.com https://api.anthropic.com " +
      "https://generativelanguage.googleapis.com https://api.deepseek.com https://api.groq.com; frame-ancestors 'none';"
  );
  next();
});

app.get('/healthz', (req, res) => res.status(200).send('ok'));

// Simple per-IP limit on the API. The AI proxy has no sign-in check, so this
// caps how fast one visitor can spend model credits.
const API_LIMIT_PER_MIN = Number(process.env.API_LIMIT_PER_MIN || 30);
const hits = new Map();
setInterval(() => hits.clear(), 60_000).unref();
app.use('/api', (req, res, next) => {
  if (req.method === 'OPTIONS') return next();
  const key = req.ip || 'unknown';
  const n = (hits.get(key) || 0) + 1;
  hits.set(key, n);
  if (n > API_LIMIT_PER_MIN) {
    return res.status(429).json({ error: 'Too many requests, try again in a minute' });
  }
  next();
});
app.use('/api', express.json({ limit: '10mb' }));

const routes = {
  '/api/generate': '../api/generate.js',
  '/api/v2/team-meeting': '../api/v2/team-meeting.js',
  '/api/v2/team-meeting-minimal': '../api/v2/team-meeting-minimal.js',
  '/api/v2/test': '../api/v2/test.js',
};
for (const [route, file] of Object.entries(routes)) {
  const mod = await import(new URL(file, import.meta.url));
  const handler = mod.default?.default || mod.default || mod;
  app.all(route, (req, res, next) => {
    Promise.resolve(handler(req, res)).catch(next);
  });
}
app.all('/api/*', (req, res) => res.status(404).json({ error: 'Not found' }));

// Static files: hashed assets cache for a year, HTML never caches.
app.use(
  express.static(buildDir, {
    index: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (filePath.includes(`${path.sep}static${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  })
);

// Single-page app fallback.
app.get('*', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(buildDir, 'index.html'));
});

app.use((err, req, res, next) => {
  console.error('Unhandled error', err);
  if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
});

app.listen(port, () => console.log(`AI-BoD listening on ${port}`));
