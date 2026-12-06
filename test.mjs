import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createProxy } from './proxy.mjs';
import { cloudAllowed, loadPolicy } from './policy.mjs';

const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
const origin = server => `http://127.0.0.1:${server.address().port}`;
// closeAllConnections: an upstream that never answered would otherwise keep close() pending.
const close = server => {
  server.closeAllConnections();
  return new Promise(r => server.close(r));
};

// Upstream that answers with `handler(req, res)`; records whether it was hit.
function upstream(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ url: req.url, auth: req.headers.authorization });
    handler(req, res);
  });
  server.hits = hits;
  return server;
}

const reply = (status, body) => (req, res) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const ok = data => reply(200, { success: true, data });
const failed = reply(200, { success: false, code: 'SCRAPE_ALL_ENGINES_FAILED' });

async function withProxy({ local, cloud, policy = { cloudDefault: 'deny', cloudAllow: [] }, localTimeoutMs = 300 }) {
  return listen(createProxy({
    local: new URL(local ? origin(local) : 'http://127.0.0.1:1'),
    cloud: new URL(cloud ? origin(cloud) : 'http://127.0.0.1:1'),
    key: 'example-key',
    localTimeoutMs,
    policy,
  }));
}

async function call(proxy, body = { url: 'https://example.com' }) {
  const res = await fetch(`${origin(proxy)}/v2/scrape`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    route: res.headers.get('x-firecrawl-route'),
    cloud: res.headers.get('x-firecrawl-cloud'),
    body: await res.json(),
  };
}

const ALLOW_EXAMPLE = { cloudDefault: 'deny', cloudAllow: ['example.com'] };

test('local success is returned without touching the official API', async () => {
  const local = await listen(upstream(ok('local')));
  const cloud = await listen(upstream(ok('cloud')));
  const proxy = await withProxy({ local, cloud, policy: ALLOW_EXAMPLE });

  const r = await call(proxy);
  assert.equal(r.route, 'local');
  assert.equal(r.body.data, 'local');
  assert.equal(local.hits[0].url, '/v2/scrape');
  assert.equal(local.hits[0].auth, undefined);
  assert.equal(cloud.hits.length, 0);

  await Promise.all([close(proxy), close(local), close(cloud)]);
});

test('local failure on an allowlisted site uses the official API', async () => {
  const local = await listen(upstream(failed));
  const cloud = await listen(upstream(ok('cloud')));
  const proxy = await withProxy({ local, cloud, policy: ALLOW_EXAMPLE });

  const r = await call(proxy);
  assert.equal(r.route, 'cloud');
  assert.equal(r.body.data, 'cloud');
  assert.equal(cloud.hits[0].auth, 'Bearer example-key');

  await Promise.all([close(proxy), close(local), close(cloud)]);
});

test('local failure on a denied site makes no paid call', async () => {
  const local = await listen(upstream(failed));
  const cloud = await listen(upstream(ok('cloud')));
  const proxy = await withProxy({ local, cloud });

  const r = await call(proxy);
  assert.equal(r.route, 'local');
  assert.equal(r.cloud, 'denied');
  assert.equal(r.body.code, 'SCRAPE_ALL_ENGINES_FAILED');
  assert.equal(cloud.hits.length, 0);

  await Promise.all([close(proxy), close(local), close(cloud)]);
});

for (const [name, handler] of [['5xx', reply(503, { success: false })], ['400', reply(400, { success: false })]]) {
  test(`local ${name}: ${name === '400' ? 'passed through' : 'escalates when allowlisted'}`, async () => {
    const local = await listen(upstream(handler));
    const cloud = await listen(upstream(ok('cloud')));
    const proxy = await withProxy({ local, cloud, policy: ALLOW_EXAMPLE });

    const r = await call(proxy);
    if (name === '400') {
      assert.equal(r.status, 400);
      assert.equal(r.route, 'local');
      assert.equal(cloud.hits.length, 0);
    } else {
      assert.equal(r.route, 'cloud');
      assert.equal(cloud.hits.length, 1);
    }

    await Promise.all([close(proxy), close(local), close(cloud)]);
  });
}

for (const [name, local] of [
  ['unreachable', null],
  ['timeout', await listen(upstream(() => { /* never answers */ }))],
]) {
  test(`local ${name}: escalates when allowlisted, 502 when not`, async () => {
    const cloud = await listen(upstream(ok('cloud')));
    const allowed = await withProxy({ local, cloud, policy: ALLOW_EXAMPLE });
    const r1 = await call(allowed);
    assert.equal(r1.route, 'cloud');
    assert.equal(r1.body.data, 'cloud');
    await close(allowed);

    const denied = await withProxy({ local, cloud });
    const r2 = await call(denied);
    assert.equal(r2.status, 502);
    assert.match(r2.body.error, /not allowed for this site/);
    assert.equal(cloud.hits.length, 1);
    await close(denied);

    await Promise.all([close(cloud), local && close(local)]);
  });
}

test('cloudDefault allow escalates without an allowlist entry', async () => {
  const local = await listen(upstream(failed));
  const cloud = await listen(upstream(ok('cloud')));
  const proxy = await withProxy({ local, cloud, policy: { cloudDefault: 'allow', cloudAllow: [] } });

  const r = await call(proxy, { url: 'https://anything.test' });
  assert.equal(r.route, 'cloud');

  await Promise.all([close(proxy), close(local), close(cloud)]);
});

test('both upstreams down returns 502 with both reasons', async () => {
  const proxy = await withProxy({ local: null, cloud: null, policy: ALLOW_EXAMPLE });

  const r = await call(proxy);
  assert.equal(r.status, 502);
  assert.match(r.body.error, /local service unreachable: .*; official API: /);

  await close(proxy);
});

test('healthz reports the active policy', async () => {
  const proxy = await withProxy({ local: null, cloud: null, policy: ALLOW_EXAMPLE });
  const res = await fetch(`${origin(proxy)}/healthz`);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.policy, ALLOW_EXAMPLE);
  await close(proxy);
});

test('cloudAllowed matches exact host, subdomain and wildcard only', () => {
  const p = { cloudDefault: 'deny', cloudAllow: ['example.com', '*.news.test'] };
  assert.equal(cloudAllowed(p, 'https://example.com/a'), true);
  assert.equal(cloudAllowed(p, 'https://www.example.com/a'), true);
  assert.equal(cloudAllowed(p, 'https://notexample.com/a'), false);
  assert.equal(cloudAllowed(p, 'https://a.news.test'), true);
  assert.equal(cloudAllowed(p, 'https://news.test'), false);
  assert.equal(cloudAllowed(p, null), false);
});

test('shipped policy denies every paid call', () => {
  assert.deepEqual(loadPolicy(), { cloudDefault: 'deny', cloudAllow: [] });
});
