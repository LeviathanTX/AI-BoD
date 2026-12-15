// Production server for Google Cloud Run.
// Serves the Create React App build and the API:
//   /api/auth/config  public Firebase web config for the sign-in page
//   /api/db/*         the app's data, as the signed-in user (Cloud SQL Postgres)
//   /api/generate     AI replies (Gemini on Vertex; Claude/OpenAI only with keys)
//   /api/embed        text embeddings for document search
//   /api/team-meeting the multi-advisor team meeting
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireAuth, webConfig } from './auth.mjs';
import { dbConfigured, migrate, withUser, ensureUser } from './db.mjs';
import { createDbRouter } from './dbApi.mjs';
import { createAiRouter, generate } from './ai.mjs';
import { createTeamMeetingRouter } from './teamMeeting.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const buildDir = path.join(path.resolve(here, '..'), 'build');
const port = Number(process.env.PORT || 8080);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(), interest-cohort=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://apis.google.com https://cdn.jsdelivr.net; " +
      "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; " +
      "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com; " +
      "frame-src https://*.firebaseapp.com https://accounts.google.com; media-src 'self' blob:; frame-ancestors 'none';"
  );
  next();
});

app.get('/healthz', (req, res) => res.status(200).send('ok'));

// Rate limits: a generous one per visitor for the whole API, and a tighter
// one per signed-in user for model calls (they cost money).
function limiter(perMinute, keyOf) {
  const hits = new Map();
  setInterval(() => hits.clear(), 60_000).unref();
  return (req, res, next) => {
    if (req.method === 'OPTIONS') return next();
    const key = keyOf(req);
    const n = (hits.get(key) || 0) + 1;
    hits.set(key, n);
    if (n > perMinute) return res.status(429).json({ error: 'Too many requests, try again in a minute' });
    next();
  };
}
app.use('/api', limiter(Number(process.env.API_LIMIT_PER_MIN || 600), req => req.ip || 'unknown'));
const aiLimit = limiter(Number(process.env.AI_LIMIT_PER_MIN || 30), req => req.user?.uid || req.ip);

app.get('/api/auth/config', (req, res) => {
  const cfg = webConfig();
  if (!cfg) return res.status(503).json({ error: 'Sign-in is not configured' });
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json(cfg);
});

const auth = requireAuth();
let dbReady = false;
app.use('/api/db', express.json({ limit: '5mb' }), auth, (req, res, next) =>
  dbReady ? next() : res.status(503).json({ error: { message: 'Database is starting, try again shortly', code: 'db_unavailable' } })
);
app.use('/api/db', createDbRouter({ withUser, ensureUser }));

const ai = createAiRouter();
app.use(['/api/generate', '/api/embed'], express.json({ limit: '2mb' }), auth, aiLimit);
app.use('/api', ai);

app.use(
  '/api/team-meeting',
  auth,
  aiLimit,
  createTeamMeetingRouter({
    generate: args => generate({ ...args, system: args.system || '' }, { service: 'gemini' }),
  })
);

app.all('/api/*', (req, res) => res.status(404).json({ error: 'Not found' }));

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
app.get('*', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(buildDir, 'index.html'));
});

app.use((err, req, res, next) => {
  console.error('Unhandled error', err);
  if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
});

async function startDb() {
  if (!dbConfigured()) {
    console.warn('No database configured (DB_SOCKET or DB_HOST); data routes will return 503');
    return;
  }
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      await migrate();
      dbReady = true;
      console.log('Database schema is up to date');
      return;
    } catch (err) {
      console.error(`Database setup failed (attempt ${attempt}):`, err.message);
      await new Promise(r => setTimeout(r, attempt * 3000));
    }
  }
}

app.listen(port, () => console.log(`AI-BoD listening on ${port}`));
startDb();
