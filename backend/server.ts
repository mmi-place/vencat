import express from 'express';
import type { Response } from 'express';
import { existsSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import app from './app.js';
import { startScheduler } from './scheduler.js';
import { closeSqlite } from './sqlite.js';

// Production entry of a long-running server (Docker): the API, the built app (dist/) with the same
// rewrites and headers as vercel.json, and the scheduled work (see scheduler.ts).
const root = resolve(process.env.STATIC_DIR ?? 'dist');
const index = resolve(root, 'index.html');
if (!existsSync(index)) throw new Error(`Application introuvable : ${index} (lancer npm run build).`);

const NO_CACHE = 'no-cache, max-age=0, must-revalidate';
const ALWAYS_FRESH = new Set(['sw.js', 'retire-device-alerts.js', 'index.html', 'manifest.webmanifest']);
const server = express();
server.disable('x-powered-by');
server.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), payment=()');
  next();
});
server.use(app);
server.use(express.static(root, {
  index: false,
  setHeaders(res: Response, file: string) {
    const path = relative(root, file).split(sep).join('/');
    if (ALWAYS_FRESH.has(path)) res.setHeader('Cache-Control', NO_CACHE);
    // Built files carry a hash in their name: they never change.
    else if (path.startsWith('assets/')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    else res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
  },
}));
// The app's own routes (not the API, not a file): index.html, as the rewrite of vercel.json.
server.get(/^(?!\/api(?:\/|$)|\/assets\/)(?!.*\.[^/]+$).*$/, (_req, res) => { res.setHeader('Cache-Control', NO_CACHE); res.sendFile(index); });
server.use((_req, res) => { res.setHeader('Cache-Control', 'no-store'); res.status(404).json({ error: 'Introuvable.' }); });

const port = Number(process.env.PORT || 3000), host = process.env.HOST || '0.0.0.0';
const listener = server.listen(port, host, () => console.log(`[serveur] vencat sur http://${host}:${port}`));
const stopScheduler = process.env.SCHEDULER === 'off' ? () => undefined : startScheduler();

let stopping = false;
const stop = (signal: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`[serveur] arrêt (${signal})`);
  stopScheduler();
  listener.close(() => { closeSqlite(); process.exit(0); });
  // Requests still open after 10 s do not hold the stop.
  setTimeout(() => { closeSqlite(); process.exit(0); }, 10_000).unref();
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
