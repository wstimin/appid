import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createApp } from '../server.mjs';
import { createCaptcha } from '../captcha.mjs';

const qa = path.resolve('.qa'); mkdirSync(qa, { recursive: true });
const encryptionKey = 'b4'.repeat(32), password = 'test-only-admin-password', origin = 'https://catalog.example';

test('homepage verifies image answers before revealing credentials and clears displayed codes in 30 seconds', async t => {
  const dataDir = mkdtempSync(path.join(qa, 'code-desk-catalog-'));
  let time = Date.now(), server, base, cookie,visitorCookie;
  const options = { origin, password, encryptionKey, dataDir, now: () => time, captchaFactory: () => createCaptcha('4826') };
  async function start() { ({ server } = createApp(options)); server.listen(0, '127.0.0.1'); await once(server, 'listening'); base = `http://127.0.0.1:${server.address().port}`; }
  async function close() { if (server?.listening) { const done = once(server, 'close'); server.close(); server.closeAllConnections(); await done; } }
  t.after(async () => { await close(); assert.equal(path.dirname(path.resolve(dataDir)), qa); assert.match(path.basename(dataDir), /^code-desk-catalog-/); rmSync(dataDir, { recursive: true, force: true }); });
  async function request(url, data, { auth = false, method = data === undefined ? 'GET' : 'POST', token } = {}) {
    const response = await fetch(base + url, { method, headers: { ...(auth ? { Cookie: cookie } : visitorCookie?{Cookie:visitorCookie}:{}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data === undefined ? {} : { Origin: origin, 'X-App-Request': '1', 'Content-Type': 'application/json' }) }, body: data === undefined ? undefined : JSON.stringify(data) });
    for(const value of response.headers.getSetCookie())if(value.startsWith('desk_visitor='))visitorCookie=value.split(';')[0];
    return { status: response.status, body: await response.json(), response };
  }
  async function login() { const result = await request('/api/login', { password, username: 'admin', loginPath: '/admin' }); assert.equal(result.status, 200); cookie = result.response.headers.get('set-cookie').split(';')[0]; }
  await start(); await login();
  const accountPassword = '  Demo-Password-987!  ';
  const added = await request('/api/admin/accounts', { name: '港区共享账号', appleId: 'hk.apple@example.test', phone: '+85251234567', note: '弹窗里的使用说明', accountPassword, listed: true }, { auth: true });
  assert.equal(added.status, 201); const id = added.body.account.id;
  await request('/api/admin/accounts', { name: '私人账号', appleId: 'hidden@example.test', phone: '+8613812345678', accountPassword: 'not-public', listed: false }, { auth: true });
  const other = await request('/api/admin/accounts', { name: '另一个公开账号', appleId: 'another@example.test', phone: '+12025550123', accountPassword: 'another-password', listed: true }, { auth: true });
  const config = (await request(`/api/admin/accounts/${id}/config`, undefined, { auth: true })).body;
  async function upload(code) {
    const timestamp = String(time), sign = createHmac('sha256', config.secret).update(`${timestamp}\n${config.secret}`).digest('base64');
    const result = await request(`/api/sms/${id}`, { timestamp, sign, content: `Apple 验证码 ${code}` }); assert.equal(result.status, 200);
  }
  const challenge = async () => (await request(`/api/accounts/${id}/challenge`, {})).body;
  const reveal = (proof, answer = '4826') => request(`/api/accounts/${id}/reveal`, { challengeId: proof.id, captchaAnswer: answer });
  const verified = async () => reveal(await challenge());
  let grant;
  await t.test('public homepage and catalog contain masked information only', async () => {
    const home = await fetch(base + '/'); const html = await home.text(); assert.match(html, /data-page="home"/); assert.match(html, /account-dialog/);
    const catalog = await request('/api/catalog'); assert.equal(catalog.body.accounts.length, 2);
    assert.ok(catalog.body.accounts.some(a => a.name === '港区共享账号'));
    const raw = JSON.stringify(catalog.body);
    for (const secret of ['hk.apple@example.test', 'hidden@example.test', accountPassword, config.secret, '+85251234567', added.body.shareUrl.split('#')[1], '弹窗里的使用说明']) assert.ok(!raw.includes(secret));
    assert.equal((await request('/api/code')).status, 404);
  });
  await t.test('image challenge is rasterized, one-use, expiring and bound to an account', async () => {
    const proof = await challenge(); assert.deepEqual(Object.keys(proof).sort(), ['expiresAt', 'id', 'image']);
    const png = Buffer.from(proof.image.split(',')[1], 'base64'); assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(png.readUInt32BE(16), 220); assert.equal(png.readUInt32BE(20), 76);
    assert.equal((await reveal({ id: '' })).status, 400);
    assert.equal((await reveal({ id: 'x'.repeat(43) })).status, 403);
    assert.equal((await reveal(proof, '0000')).status, 403); assert.equal((await reveal(proof)).status, 403);
    const bound = await challenge();
    assert.equal((await request(`/api/accounts/${other.body.account.id}/reveal`, { challengeId: bound.id, captchaAnswer: '4826' })).status, 403);
    assert.equal((await reveal(bound)).status, 403);
    const expired = await challenge(); time += 120001; assert.equal((await reveal(expired)).status, 403);
  });
  await t.test('correct image answer reveals exact password and cannot be replayed', async () => {
    const proof = await challenge(); await upload('123456'); time += 90000;
    const result = await reveal(proof); assert.equal(result.status, 200);
    grant = result.body.token; assert.equal(result.body.appleId, 'hk.apple@example.test'); assert.equal(result.body.accountPassword, accountPassword); assert.equal(result.body.code, undefined);
    assert.equal((await reveal(proof)).status, 403);
    const list = await request('/api/admin/accounts', undefined, { auth: true }); assert.ok(!JSON.stringify(list.body).includes(accountPassword));
    const database = readFileSync(path.join(dataDir, 'accounts.sqlite')); assert.ok(!database.includes(Buffer.from(accountPassword)));
  });
  await t.test('30-second timer begins on first display, cannot be extended by refresh', async () => {
    const first = await request('/api/code', undefined, { token: grant }); assert.equal(first.body.code, '123456'); assert.equal(first.body.expiresAt, time + 30000);
    const expiresAt = first.body.expiresAt;
    time += 29000; const refreshed = await request('/api/code', undefined, { token: grant }); assert.equal(refreshed.body.code, '123456'); assert.equal(refreshed.body.expiresAt, expiresAt);
    time += 1001; assert.equal((await request('/api/code', undefined, { token: grant })).body.code, null);
    assert.equal((await request('/api/code', undefined, { token: grant })).body.code, null);
    await upload('234567'); const fresh = await request('/api/code', undefined, { token: grant }); assert.equal(fresh.body.code, '234567'); assert.equal(fresh.body.expiresAt, time + 30000);
  });
  await t.test('hiding removes homepage card and revokes popup authorization even after showing again', async () => {
    await request(`/api/admin/accounts/${id}/listing`, {}, { auth: true });
    assert.equal((await request('/api/catalog')).body.accounts.length, 1);
    assert.equal((await request('/api/code', undefined, { token: grant })).status, 404);
    assert.equal((await verified()).status, 404);
    await request(`/api/admin/accounts/${id}/listing`, {}, { auth: true });
    assert.equal((await request('/api/code', undefined, { token: grant })).status, 404);
    grant = (await verified()).body.token;
    await request(`/api/admin/accounts/${id}/password`, { accountPassword: 'New-password-456!' }, { auth: true });
    assert.equal((await request('/api/code', undefined, { token: grant })).status, 404);
  });
  await t.test('encrypted password survives restart and popup sessions expire after 10 minutes', async () => {
    await close(); await start(); await login();
    const result = await verified(); assert.equal(result.body.accountPassword, 'New-password-456!');
    time += 600001; assert.equal((await request('/api/code', undefined, { token: result.body.token })).status, 404);
  });
});

test('captcha rendering supports leading zeroes and rejects invalid answer patterns', () => {
  const rendered = createCaptcha('0123'); assert.equal(rendered.answer, '0123'); assert.match(rendered.image, /^data:image\/png;base64,/);
  assert.throws(() => createCaptcha('x123')); assert.throws(() => createCaptcha('12345'));
});
