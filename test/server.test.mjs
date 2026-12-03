import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createApp } from '../server.mjs';

const qa = path.resolve('.qa');
mkdirSync(qa, { recursive: true });
const password = 'test-only-password-8y7a3G';
const origin = 'http://localhost:3080';
const encryptionKey = 'a3'.repeat(32);

test('complete signed SMS flow, authorization, isolation, expiry and persistence', async t => {
  const dataDir = mkdtempSync(path.join(qa, 'code-desk-test-'));
  let time = Date.now(), server, base, session,visitorCookie;
  const start = async () => {
    ({ server } = createApp({ origin, password, encryptionKey, dataDir, now: () => time }));
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
  };
  const close = async () => { if (server?.listening) { const closed = once(server, 'close'); server.close(); server.closeAllConnections(); await closed; } };
  t.after(async () => { await close(); assert.equal(path.dirname(path.resolve(dataDir)), qa); assert.match(path.basename(dataDir), /^code-desk-test-/); rmSync(dataDir, { recursive: true, force: true }); });
  const request = async (url, { method = 'GET', data, auth = true, headers = {} } = {}) => {
    const response = await fetch(base + url, { method, headers: { ...(auth && session ? { Cookie: session } : visitorCookie?{Cookie:visitorCookie}:{}), ...(method === 'GET' ? {} : { Origin: origin, 'X-App-Request': '1' }), ...(data === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, body: data === undefined ? undefined : JSON.stringify(data) });
    for(const value of response.headers.getSetCookie())if(value.startsWith('desk_visitor='))visitorCookie=value.split(';')[0];
    return { response, body: await response.json() };
  };
  const login = async () => {
    const { response } = await request('/api/login', { method: 'POST', auth: false, data: { password, username: 'admin', loginPath: '/admin' } });
    assert.equal(response.status, 200); assert.match(response.headers.get('set-cookie'), /HttpOnly/);
    session = response.headers.get('set-cookie').split(';')[0];
  };
  const signedSMS = async (id, secret, { content = '【Apple】你的 Apple 账户验证码为 123456，请勿与他人分享。', timestamp = time, sign } = {}) => {
    const stamp = String(timestamp);
    const signature = sign ?? encodeURIComponent(createHmac('sha256', secret).update(`${stamp}\n${secret}`).digest('base64'));
    const response = await fetch(`${base}/api/sms/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ from: '10690000', content, timestamp: stamp, sign: signature }) });
    return { response, body: await response.json() };
  };
  const view = viewer => request('/api/code', { auth: false, headers: { Authorization: `Bearer ${viewer}` } });
  await start();
  await t.test('static pages, CSP, no source or data exposure', async () => {
    for (const url of ['/', '/admin', '/take', '/style.css', '/app.js']) {
      const response = await fetch(base + url); assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), /\.(css|js)$/.test(url)?'public, max-age=0, must-revalidate':'no-store'); assert.ok(response.headers.get('content-security-policy'));
    }
    for (const url of ['/.env', '/data/accounts.sqlite', '/server.mjs']) assert.equal((await fetch(base + url)).status, 404);
    assert.equal((await request('/api/admin/accounts', { auth: false })).response.status, 401);
  });
  await t.test('login validates origin, password and session', async () => {
    assert.equal((await request('/api/login', { method: 'POST', data: { password, username: 'admin', loginPath: '/admin' }, headers: { Origin: 'https://evil.example' } })).response.status, 403);
    assert.equal((await request('/api/login', { method: 'POST', data: { password: 'wrong' } })).response.status, 401);
    await login();
  });
  let first, second, firstViewer, secondViewer, config;
  await t.test('create accounts with unique numbers; share tokens are never listed', async () => {
    assert.equal((await request('/api/admin/accounts', { method: 'POST', data: { name: 'A', appleId: 'a@example.test', phone: '13812345678' } })).response.status, 400);
    const one = await request('/api/admin/accounts', { method: 'POST', data: { name: '账号 A <script>', appleId: 'a@example.test', phone: '+8613812345678', note: 'App Store' } });
    assert.equal(one.response.status, 201); first = one.body.account; firstViewer = one.body.shareUrl.split('#')[1];
    const duplicate = await request('/api/admin/accounts', { method: 'POST', data: { name: 'B', appleId: 'b@example.test', phone: '+86 13812345678' } });
    assert.equal(duplicate.response.status, 409);
    const two = await request('/api/admin/accounts', { method: 'POST', data: { name: '账号 B', appleId: 'b@example.test', phone: '+8613912345678' } });
    second = two.body.account; secondViewer = two.body.shareUrl.split('#')[1];
    const list = await request('/api/admin/accounts'); assert.equal(list.body.accounts.length, 2);
    assert.ok(!JSON.stringify(list.body).includes(firstViewer)); assert.ok(!JSON.stringify(list.body).includes('secret'));
    config = (await request(`/api/admin/accounts/${first.id}/config`)).body;
    assert.match(config.secret, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await request(`/api/admin/accounts/${first.id}/config`, { auth: false })).response.status, 401);
    assert.equal((await request(`/api/admin/accounts/${first.id}/toggle`, { method: 'POST', headers: { Origin: 'https://evil.example' } })).response.status, 403);
  });
  await t.test('reject tampered, stale, generic and ambiguous SMS', async () => {
    assert.equal((await signedSMS(first.id, config.secret, { sign: 'bad' })).response.status, 401);
    assert.equal((await signedSMS(first.id, config.secret, { timestamp: time - 301000 })).response.status, 401);
    assert.equal((await signedSMS(first.id, config.secret, { content: '银行验证码 123456' })).response.status, 422);
    assert.equal((await signedSMS(first.id, config.secret, { content: 'Apple 123456 654321' })).response.status, 422);
    assert.equal((await view(firstViewer)).body.code, null);
  });
  await t.test('valid native Webhook form reaches only its own viewer', async () => {
    assert.equal((await signedSMS(first.id, config.secret)).response.status, 200);
    assert.equal((await signedSMS(first.id, config.secret)).body.duplicate, true);
    const result = await view(firstViewer); assert.equal(result.body.code, '123456'); assert.equal(result.body.appleId, first.appleId); assert.equal(result.body.expiresAt - time, 30000);
    assert.ok(!JSON.stringify(result.body).includes(config.secret)); assert.ok(!JSON.stringify(result.body).includes('请勿'));
    assert.equal((await view(secondViewer)).body.code, null);
    assert.equal((await view('x'.repeat(43))).response.status, 404);
    const older = await signedSMS(first.id, config.secret, { timestamp: time - 1000, content: 'Apple code 654321' }); assert.equal(older.response.status, 200);
    assert.equal((await view(firstViewer)).body.code, '123456');
    await signedSMS(first.id, config.secret, { timestamp: time + 200000, content: 'Apple code 234567' });
    assert.equal((await view(firstViewer)).body.expiresAt, time + 30000);
  });
  await t.test('expiry, token rotation and disabling revoke access', async () => {
    time += 301000; assert.equal((await view(firstViewer)).body.code, null);
    const rotated = await request(`/api/admin/accounts/${first.id}/rotate`, { method: 'POST' });
    assert.equal((await view(firstViewer)).response.status, 404); firstViewer = rotated.body.shareUrl.split('#')[1];
    await signedSMS(first.id, config.secret); assert.equal((await view(firstViewer)).body.code, '123456');
    await request(`/api/admin/accounts/${first.id}/toggle`, { method: 'POST' });
    assert.equal((await view(firstViewer)).response.status, 404); assert.equal((await signedSMS(first.id, config.secret)).response.status, 404);
    await request(`/api/admin/accounts/${first.id}/toggle`, { method: 'POST' }); assert.equal((await view(firstViewer)).body.code, null);
  });
  await t.test('restart preserves accounts and tokens, clears codes and sessions', async () => {
    await signedSMS(first.id, config.secret, { content: 'Apple 验证码 789012' });
    await close(); await start();
    assert.equal((await request('/api/admin/accounts')).response.status, 401);
    assert.equal((await view(firstViewer)).body.code, null); await login();
    assert.equal((await request('/api/admin/accounts')).body.accounts.length, 2);
    assert.equal((await request(`/api/admin/accounts/${first.id}/config`)).body.secret, config.secret);
    const database = readFileSync(path.join(dataDir, 'accounts.sqlite'));
    assert.ok(!database.includes(Buffer.from('789012')));
  });
  await t.test('deletion revokes upload and viewing; logout revokes session', async () => {
    assert.equal((await request(`/api/admin/accounts/${first.id}`, { method: 'DELETE' })).response.status, 200);
    assert.equal((await view(firstViewer)).response.status, 404); assert.equal((await signedSMS(first.id, config.secret)).response.status, 404);
    assert.equal((await request('/api/admin/logout', { method: 'POST' })).response.status, 200);
    assert.equal((await request('/api/admin/accounts')).response.status, 401);
  });
});

test('configuration fails closed without strong credentials or HTTPS', () => {
  for (const config of [{ origin, password: '' }, { origin: 'http://public.example', password }, { origin: origin + '/', password }]) {
    assert.throws(() => createApp({ ...config, dataDir: path.join(qa, 'not-created') }));
  }
});

test('login brute-force attempts are bounded', async t => {
  const dataDir = mkdtempSync(path.join(qa, 'code-desk-test-'));
  const { server } = createApp({ origin, password, encryptionKey, dataDir });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { const closed = once(server, 'close'); server.close(); server.closeAllConnections(); await closed; assert.equal(path.dirname(path.resolve(dataDir)), qa); rmSync(dataDir, { recursive: true, force: true }); });
  let response;
  for (let i = 0; i < 11; i++) response = await fetch(`http://127.0.0.1:${server.address().port}/api/login`, { method: 'POST', headers: { Origin: origin, 'X-App-Request': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'incorrect' }) });
  assert.equal(response.status, 429);
});
