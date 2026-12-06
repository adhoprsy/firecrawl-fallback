#!/usr/bin/env node
// Firecrawl fallback proxy. Order of preference:
//   1. a configurable local Firecrawl service
//   2. the paid official API — only when the local service could not deliver AND policy.json
//      allows that site (see policy.mjs / the firecrawl-policy skill)
// Built-in agent web search does not go through here at all.
// No dependencies. Request bodies are buffered so a request can be replayed once.
import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';
import { loadPolicy, cloudAllowed } from './policy.mjs';

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade']);
const INSPECT_CAP = 32 * 1024 * 1024; // above this a response is streamed through uninspected

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function forward(base, req, body, timeoutMs, bearer) {
  return new Promise((resolve, reject) => {
    // http.request(url) uses the URL's own path, so the incoming path has to be
    // merged in here — otherwise every request lands on the upstream root.
    const target = new URL(req.url, base);
    const headers = { ...req.headers, host: target.host };
    for (const h of HOP_BY_HOP) delete headers[h];
    if (bearer) headers.authorization = bearer;
    const up = (target.protocol === 'https:' ? https : http).request(
      target,
      { method: req.method, headers, timeout: timeoutMs },
      resolve,
    );
    up.on('timeout', () => up.destroy(new Error('upstream timeout')));
    up.on('error', reject);
    up.end(body);
  });
}

// Buffer a response so it can be inspected; on overflow hand back what we have and
// let the caller pipe the rest, so large responses are never truncated.
function collect(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    res.on('data', c => {
      size += c.length;
      if (size > INSPECT_CAP) {
        res.pause();
        resolve({ overflow: true, chunks });
      } else {
        chunks.push(c);
      }
    });
    res.on('end', () => resolve({ overflow: false, chunks }));
    res.on('error', reject);
  });
}

function send(res, up, route, extra = {}) {
  const headers = { ...up.headers, 'x-firecrawl-route': route, ...extra };
  for (const h of HOP_BY_HOP) delete headers[h];
  res.writeHead(up.statusCode, headers);
}

function targetOf(body, contentType) {
  if (!String(contentType).includes('json')) return null;
  try {
    return JSON.parse(body.toString('utf8')).url ?? null;
  } catch {
    return null;
  }
}

// A 2xx JSON body with success:false is how Firecrawl reports "could not scrape this page"
// (anti-bot, all engines failed). That is the signal to escalate. A 4xx is the caller's
// own mistake and must not escalate; compressed or non-JSON bodies are not inspected.
function failedPayload(up, buf) {
  const type = String(up.headers['content-type'] ?? '');
  const encoding = String(up.headers['content-encoding'] ?? 'identity');
  if (up.statusCode < 200 || up.statusCode > 299 || !type.includes('json') || encoding !== 'identity') {
    return null;
  }
  try {
    const parsed = JSON.parse(buf.toString('utf8') || 'null');
    return parsed && parsed.success === false ? parsed : null;
  } catch {
    return null;
  }
}

export function createProxy({ local, cloud, key = '', localTimeoutMs = 60000, cloudTimeoutMs = 60000, policy }) {
  const log = line => console.log(JSON.stringify({ ts: new Date().toISOString(), ...line }));

  return http.createServer(async (req, res) => {
    const activePolicy = policy ?? loadPolicy();
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, local: local.origin, cloud: cloud.origin, policy: activePolicy }));
    }

    const body = await readBody(req);
    const target = targetOf(body, req.headers['content-type']);
    const bearer = key ? `Bearer ${key}` : null;
    let reason = null;
    let up;
    let collected;

    try {
      up = await forward(local, req, body, localTimeoutMs);
      collected = await collect(up);
      if (!collected.overflow) {
        const payload = failedPayload(up, Buffer.concat(collected.chunks));
        if (payload) reason = `local service reported failure: ${payload.code ?? payload.error ?? 'unknown'}`;
      }
      if (!reason && up.statusCode >= 500) reason = `local status ${up.statusCode}`;
    } catch (e) {
      reason = `local service unreachable: ${e.message}`;
      if (up && !collected) {
        up.destroy();
        up = null;
      }
    }

    if (!reason) {
      send(res, up, 'local');
      if (collected.overflow) {
        for (const c of collected.chunks) res.write(c);
        return up.pipe(res);
      }
      return res.end(Buffer.concat(collected.chunks));
    }

    if (!cloudAllowed(activePolicy, target)) {
      log({ path: req.url, target, route: 'local', reason, cloud: 'denied' });
      if (!up) {
        res.writeHead(502, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: `${reason}; official API not allowed for this site by policy.json` }));
      }
      send(res, up, 'local', { 'x-firecrawl-cloud': 'denied' });
      if (collected.overflow) {
        for (const c of collected.chunks) res.write(c);
        return up.pipe(res);
      }
      return res.end(Buffer.concat(collected.chunks));
    }

    let cloudUp;
    try {
      cloudUp = await forward(cloud, req, body, cloudTimeoutMs, bearer);
    } catch (e) {
      log({ path: req.url, target, route: 'none', reason, cloud: `unreachable: ${e.message}` });
      res.writeHead(502, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: `${reason}; official API: ${e.message}` }));
    }
    log({ path: req.url, target, route: 'cloud', reason });
    send(res, cloudUp, 'cloud');
    cloudUp.pipe(res);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 8787);
  const server = createProxy({
    local: new URL(process.env.FIRECRAWL_LOCAL_URL || 'http://127.0.0.1:3002'),
    cloud: new URL(process.env.FIRECRAWL_CLOUD_URL || 'https://api.firecrawl.dev'),
    key: process.env.FIRECRAWL_API_KEY || '',
    localTimeoutMs: Number(process.env.LOCAL_TIMEOUT_MS || 60000),
    cloudTimeoutMs: Number(process.env.CLOUD_TIMEOUT_MS || 60000),
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`firecrawl-fallback listening on http://127.0.0.1:${port} (local first, official API only when policy.json allows)`);
  });
}
