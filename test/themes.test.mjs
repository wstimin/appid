import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createApp } from '../server.mjs';

test('admin theme selection validates authority and persists across pages and restart', async t => {
  const qa = path.resolve('.qa'); mkdirSync(qa, { recursive: true });
  const dataDir = mkdtempSync(path.join(qa, 'code-desk-theme-'));
  const origin = 'https://themes.example', password = 'test-admin-theme-password';
  let server, base;
  async function start() {
    ({ server } = createApp({ origin, password, encryptionKey: 'c7'.repeat(32), dataDir }));
    server.listen(0, '127.0.0.1'); await once(server, 'listening'); base = `http://127.0.0.1:${server.address().port}`;
  }
  async function stop() { if (server?.listening) { const done = once(server, 'close'); server.close(); server.closeAllConnections(); await done; } }
  t.after(async () => { await stop(); assert.equal(path.dirname(dataDir), qa); assert.match(path.basename(dataDir), /^code-desk-theme-/); rmSync(dataDir, { recursive: true, force: true }); });
  await start();
  const post = (url, data, headers = {}) => fetch(base+url, { method: 'POST', headers: { Origin: origin, 'X-App-Request': '1', 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) });
  assert.equal((await post('/api/admin/theme', { theme: 'premium' })).status, 401);
  const login = await post('/api/login', { password, username: 'admin', loginPath: '/admin' }); const Cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await (await fetch(base+'/api/admin/theme', { headers: { Cookie } })).json()).theme, 'couple');
  assert.equal((await post('/api/admin/theme', { theme: 'premium' }, { Cookie, Origin: 'https://other.example' })).status, 403);
  assert.equal((await post('/api/admin/theme', { theme: '<script>' }, { Cookie })).status, 400);
  for (const theme of ['premium', 'couple', 'premium']) {
    const saved = await post('/api/admin/theme', { theme }, { Cookie }); assert.equal(saved.status, 200);
    assert.equal((await saved.json()).theme, theme);
    for (const page of ['/', '/admin', '/take']) assert.ok((await (await fetch(base+page)).text()).includes(`data-theme="${theme}"`));
  }
  await stop(); await start();
  for (const page of ['/', '/admin', '/take']) assert.match(await (await fetch(base+page)).text(), /data-theme="premium"/);
  for (const asset of ['/couple-cats.png', '/letter.svg', '/love-lock.svg', '/icons.svg']) assert.equal((await fetch(base+asset)).status, 200);
});
