import http from 'node:http';
import { DatabaseSync, backup } from 'node:sqlite';
import { randomBytes, createHash, createHmac, createCipheriv, createDecipheriv, timingSafeEqual, scryptSync } from 'node:crypto';
import { mkdirSync, chmodSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCaptcha } from './captcha.mjs';
import { Updater, versionAt, readState } from './updater.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const token = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
const equal = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const cleanText = (value, max, name) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) fail(400, `${name}格式不正确`);
  return value.trim();
};

export function createApp({ origin, password, dataDir, encryptionKey, username = 'admin', captchaFactory = createCaptcha, now = Date.now, updateService }) {
  if (!password || password.length < 16) throw new Error('ADMIN_PASSWORD 至少需要 16 个字符，请运行 node setup.mjs。');
  const site = new URL(origin);
  if (site.origin !== origin || site.username || site.password) throw new Error('APP_ORIGIN 只能是网站源地址，例如 https://codes.example.com，不带路径或结尾斜线。');
  if (site.protocol !== 'https:' && !(site.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(site.hostname))) throw new Error('公网 APP_ORIGIN 必须使用 HTTPS。');
  if (!/^[a-f0-9]{64}$/i.test(encryptionKey || '')) throw new Error('缺少 DATA_ENCRYPTION_KEY，请运行 node setup.mjs 生成密码加密密钥。');
  const cipherKey = Buffer.from(encryptionKey, 'hex');
  const encrypt = value => {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', cipherKey, iv);
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
  };
  const decrypt = value => {
    if (!value) return '';
    const data = Buffer.from(value, 'base64url'), cipher = createDecipheriv('aes-256-gcm', cipherKey, data.subarray(0, 12));
    cipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8');
  };
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, 'accounts.sqlite'));
  try { chmodSync(path.join(dataDir, 'accounts.sqlite'), 0o600); } catch (error) { if (process.platform !== 'win32') throw error; }
  db.exec(`PRAGMA journal_mode=DELETE;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, apple_id TEXT NOT NULL,
      phone TEXT NOT NULL UNIQUE, note TEXT NOT NULL DEFAULT '',
      secret TEXT NOT NULL, viewer_hash TEXT NOT NULL UNIQUE,
      enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
    );`);
  const columns = db.prepare('PRAGMA table_info(accounts)').all().map(c => c.name);
  if (!columns.includes('password_enc')) db.exec("ALTER TABLE accounts ADD COLUMN password_enc TEXT NOT NULL DEFAULT ''");
  if (!columns.includes('listed')) db.exec('ALTER TABLE accounts ADD COLUMN listed INTEGER NOT NULL DEFAULT 0');
  db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const theme = () => db.prepare("SELECT value FROM settings WHERE key = 'theme'").get()?.value || 'couple';
  let auth = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'admin_auth'").get()?.value || 'null');
  const makeAuth = (name,pass,adminPath) => { const salt=randomBytes(16).toString('hex'); return {username:name,salt,passwordHash:scryptSync(pass,salt,32).toString('hex'),adminPath}; };
  const saveAuth = value => db.prepare("INSERT INTO settings(key,value) VALUES ('admin_auth',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(value));
  if(!auth) { auth=makeAuth(username,password,'/admin'); saveAuth(auth); }
  const correctPassword = value => typeof value==='string'&&value.length<=256&&equal(scryptSync(value,auth.salt,32).toString('hex'),auth.passwordHash);
  const updater=updateService||new Updater({root,dataDir,backupDatabase:target=>backup(db,target),restart:process.env.APP_UPDATE_MANAGED==='1'&&process.send?async()=>{setTimeout(()=>process.send({type:'restart:update'}),150).unref();}:null});
  const sessions = new Map(), limits = new Map(), codes = new Map(), seen = new Map(), catalogSessions = new Map(), challenges = new Map();
  const retentionMs = 5 * 60_000;
  const clearCode = id => { clearTimeout(codes.get(id)?.timer); codes.delete(id); };
  const scheduleClear = (id, code) => {
    clearTimeout(code.timer);
    code.timer = setTimeout(() => { if (codes.get(id) === code) clearCode(id); }, Math.max(0, code.expiresAt - now()));
    code.timer.unref();
  };
  const purge = () => {
    const time = now();
    for (const [key, value] of sessions) if (value <= time) sessions.delete(key);
    for (const [key, value] of limits) if (value.until <= time) limits.delete(key);
    for (const [key, value] of codes) if (value.expiresAt <= time) clearCode(key);
    for (const [key, value] of seen) if (value <= time) seen.delete(key);
    for (const [key, value] of catalogSessions) if (value.until <= time) catalogSessions.delete(key);
    for (const [key, value] of challenges) if (value.until <= time) challenges.delete(key);
  };
  const timer = setInterval(purge, 30_000);
  timer.unref();
  const rate = (key, max, windowMs = 60_000) => {
    purge();
    let entry = limits.get(key);
    if (!entry) {
      if (limits.size >= 10000) fail(429, '请求较多，请稍后重试');
      entry = { count: 0, until: now() + windowMs };
      limits.set(key, entry);
    }
    if (++entry.count > max) fail(429, '操作太频繁，请稍后重试');
  };
  const publicAccount = a => ({ id: a.id, name: a.name, appleId: a.apple_id, phone: a.phone, note: a.note, enabled: Boolean(a.enabled), listed: Boolean(a.listed), hasPassword: Boolean(a.password_enc), createdAt: a.created_at, receivedAt: codes.get(a.id)?.receivedAt ?? null });
  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  const body = async req => {
    if (Number(req.headers['content-length']) > 16384) fail(413, '请求内容过大');
    const chunks = []; let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 16384) fail(413, '请求内容过大');
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if(new URL(req.url,origin).pathname.startsWith('/api/admin/')) admin(req);
    const type = (req.headers['content-type'] || '').split(';')[0].trim();
    if (type === 'application/x-www-form-urlencoded') return Object.fromEntries(new URLSearchParams(text));
    if (type !== 'application/json') fail(415, '请使用 JSON 或 POST 表单');
    try {
      const value = JSON.parse(text);
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, '请求格式不正确');
      return value;
    } catch { fail(400, '请求格式不正确'); }
  };
  const checkBrowser = req => {
    if (req.headers.origin !== origin || req.headers['x-app-request'] !== '1') fail(403, '请求来源无效，请从本网站操作');
  };
  const admin = req => {
    const cookies = (req.headers.cookie || '').split(';').map(x => x.trim());
    const raw = cookies.find(x => x.startsWith('desk_session='))?.slice('desk_session='.length);
    if (!raw || !sessions.has(hash(raw)) || sessions.get(hash(raw)) <= now()) fail(401, '请先登录管理后台');
  };
  const cookie = (value, age) => `desk_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${site.protocol === 'https:' ? '; Secure' : ''}`;
  const revokeCatalog = id => { for (const [key, value] of catalogSessions) if (value.id === id) catalogSessions.delete(key); };
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (site.protocol === 'https:') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    try {
      purge();
      const url = new URL(req.url, origin), p = url.pathname;
      const ip = req.socket.remoteAddress || 'unknown';
      rate(`all:${ip}`, 600);
      if (req.method === 'GET' && p === '/healthz') { const job=readState(dataDir); return json(res, 200, { ok: true,version:versionAt(root),update:{id:job.id,phase:job.phase} }); }
      if(updater.locked&&req.method!=='GET') fail(503,'系统正在安装更新，请稍后重试');
      const files = { '/': 'index.html', [auth.adminPath]: 'admin.html', '/take': 'take.html', '/app.js': 'app.js', '/style.css': 'style.css', '/home.css': 'home.css', '/favicon.svg': 'favicon.svg', '/couple-cats.png': 'couple-cats.png', '/brand-blue.svg': 'brand-blue.svg', '/icons.svg': 'icons.svg', '/letter.svg': 'letter.svg', '/love-lock.svg': 'love-lock.svg' };
      if (req.method === 'GET' && files[p]) {
        const name = files[p], ext = path.extname(name);
        res.setHeader('Content-Type', { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' }[ext]);
        const content = readFileSync(path.join(root, 'public', name));
        return res.end(ext === '.html' ? content.toString().replace('<html lang="zh-CN"', `<html lang="zh-CN" data-theme="${theme()}"`).replaceAll('href="/admin"',`href="${auth.adminPath}"`).replace('rel="icon" href="/favicon.svg"', `rel="icon" href="/${theme() === 'premium' ? 'brand-blue' : 'favicon'}.svg"`) : content);
      }
      if (req.method === 'GET' && p === '/api/catalog') {
        const accounts = db.prepare("SELECT id,name,apple_id FROM accounts WHERE enabled = 1 AND listed = 1 AND password_enc != '' ORDER BY created_at DESC").all();
        return json(res, 200, {
          accounts: accounts.map(a => ({ id: a.id, name: a.name, maskedId: a.apple_id.includes('@') ? `${a.apple_id[0]}***@${a.apple_id.split('@').pop().replace(/^[^.]+/, '***')}` : `${a.apple_id[0]}••••${a.apple_id.slice(-2)}` })),
          verification: 'image'
        });
      }
      const captcha = p.match(/^\/api\/accounts\/([a-f0-9]{32})\/challenge$/);
      if (captcha && req.method === 'POST') {
        checkBrowser(req); rate(`captcha:${ip}`, 30);
        const account = db.prepare("SELECT id FROM accounts WHERE id = ? AND enabled = 1 AND listed = 1 AND password_enc != ''").get(captcha[1]);
        if (!account) fail(404, '这个账号暂未开放，请选择其他账号');
        if (challenges.size >= 10000) fail(429, '请求较多，请稍后再试');
        const generated = captchaFactory(undefined, theme()), id = token(), expiresAt = now() + 2 * 60_000;
        challenges.set(id, { accountId: account.id, ip, answerHash: hash(`${id}:${generated.answer}`), until: expiresAt });
        return json(res, 200, { id, image: generated.image, expiresAt });
      }
      const reveal = p.match(/^\/api\/accounts\/([a-f0-9]{32})\/reveal$/);
      if (reveal && req.method === 'POST') {
        checkBrowser(req); rate(`reveal:${ip}`, 15);
        const account = db.prepare("SELECT * FROM accounts WHERE id = ? AND enabled = 1 AND listed = 1 AND password_enc != ''").get(reveal[1]);
        if (!account) fail(404, '这个账号暂未开放，请选择其他账号');
        const input = await body(req);
        if (typeof input.challengeId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.challengeId) || typeof input.captchaAnswer !== 'string' || !/^\d{4}$/.test(input.captchaAnswer)) fail(400, '请输入图片上的 4 位数字');
        const proof = challenges.get(input.challengeId);
        challenges.delete(input.challengeId);
        if (!proof || proof.until <= now() || proof.accountId !== account.id || proof.ip !== ip || !equal(proof.answerHash, hash(`${input.challengeId}:${input.captchaAnswer}`))) fail(403, '图片验证码错误或已过期，请换一张重试');
        const fresh = db.prepare('SELECT * FROM accounts WHERE id = ? AND enabled = 1 AND listed = 1').get(account.id);
        if (!fresh || fresh.viewer_hash !== account.viewer_hash || fresh.password_enc !== account.password_enc) fail(409, '账号状态已变更，请重试');
        const viewer = token(), expiresAt = now() + 10 * 60_000;
        if (catalogSessions.size >= 2000) catalogSessions.delete(catalogSessions.keys().next().value);
        catalogSessions.set(hash(viewer), { id: fresh.id, generation: fresh.viewer_hash, passwordVersion: fresh.password_enc, until: expiresAt });
        return json(res, 200, { name: fresh.name, appleId: fresh.apple_id, accountPassword: decrypt(fresh.password_enc), note: fresh.note, token: viewer, expiresAt, serverTime: now() });
      }
      if (req.method === 'POST' && p === '/api/login') {
        checkBrowser(req); rate(`login:${ip}`, 10, 15 * 60_000);
        const input = await body(req);
        if(input.loginPath!==auth.adminPath || input.username!==auth.username || !correctPassword(input.password)) fail(401,'登录地址、用户名或密码不正确');
        if (sessions.size >= 200) sessions.delete(sessions.keys().next().value);
        const value = token(); sessions.set(hash(value), now() + 12 * 3600_000);
        res.setHeader('Set-Cookie', cookie(value, 12 * 3600));
        return json(res, 200, { ok: true });
      }
      if (p.startsWith('/api/admin/')) {
        admin(req);
        if (req.method !== 'GET') checkBrowser(req);
        if(p==='/api/admin/security'&&req.method==='GET') return json(res,200,{username:auth.username,adminPath:auth.adminPath});
        if(p==='/api/admin/security'&&req.method==='POST') {
          rate(`security:${ip}`,5,15*60_000);
          const input=await body(req);
          if(!correctPassword(input.currentPassword)) fail(403,'当前管理密码不正确');
          if(typeof input.username!=='string'||! /^[\p{L}\p{N}_.@-]{3,64}$/u.test(input.username)) fail(400,'用户名需为 3–64 位文字、数字或 _ . @ -');
          if(typeof input.adminPath!=='string'||!/^\/[a-zA-Z0-9][a-zA-Z0-9_-]{2,63}$/.test(input.adminPath)||['/api','/take','/healthz','/public','/data','/scripts','/test','/dist'].includes(input.adminPath.toLowerCase())) fail(400,'登录地址后缀需为 3–64 位字母、数字、下划线或连字符，且不能使用保留地址');
          if(input.newPassword!==''&&input.newPassword!==undefined&&(typeof input.newPassword!=='string'||input.newPassword.length<16||input.newPassword.length>256)) fail(400,'新密码需要 16–256 个字符');
          const next=input.newPassword?makeAuth(input.username,input.newPassword,input.adminPath):{...auth,username:input.username,adminPath:input.adminPath};
          saveAuth(next); auth=next; sessions.clear(); res.setHeader('Set-Cookie',cookie('',0));
          return json(res,200,{ok:true,loginPath:auth.adminPath});
        }
        if(p==='/api/admin/updates'&&req.method==='GET') return json(res,200,updater.status());
        if(p==='/api/admin/updates/check'&&req.method==='POST') {
          rate(`update-check:${ip}`,20,60*60_000);
          try { return json(res,200,await updater.check()); } catch(error) { fail(502,error.message); }
        }
        if(p==='/api/admin/updates/install'&&req.method==='POST') { const input=await body(req); return json(res,202,updater.start(input.version)); }
        if (p === '/api/admin/theme' && req.method === 'GET') return json(res, 200, { theme: theme() });
        if (p === '/api/admin/theme' && req.method === 'POST') {
          const input = await body(req);
          if (!['couple', 'premium'].includes(input.theme)) fail(400, '请选择有效的主题');
          db.prepare("INSERT INTO settings (key,value) VALUES ('theme',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(input.theme);
          return json(res, 200, { theme: theme() });
        }
        if (req.method === 'POST' && p === '/api/admin/logout') {
          const raw = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('desk_session='))?.slice(13);
          if (raw) sessions.delete(hash(raw));
          res.setHeader('Set-Cookie', cookie('', 0)); return json(res, 200, { ok: true });
        }
        if (p === '/api/admin/accounts' && req.method === 'GET') {
          return json(res, 200, { accounts: db.prepare('SELECT * FROM accounts ORDER BY created_at DESC').all().map(publicAccount), origin });
        }
        if (p === '/api/admin/accounts' && req.method === 'POST') {
          const input = await body(req);
          const name = cleanText(input.name, 80, '账号名称');
          const appleId = cleanText(input.appleId, 254, 'Apple ID');
          const phone = cleanText(input.phone, 18, '接收号码').replace(/[ -]/g, '');
          if (!/^\+[1-9]\d{6,14}$/.test(phone)) fail(400, '接收号码请填写国际格式，例如 +8613812345678');
          const note = input.note == null || input.note === '' ? '' : cleanText(input.note, 300, '备注');
          let accountPassword = '';
          if (input.accountPassword != null && input.accountPassword !== '') {
            cleanText(input.accountPassword, 256, '账号密码');
            accountPassword = input.accountPassword;
          }
          if (input.listed === true && !accountPassword) fail(400, '展示到首页的账号必须填写账号密码');
          if (db.prepare('SELECT id FROM accounts WHERE phone = ?').get(phone)) fail(409, '这个接收号码已经绑定账号，无法仅凭短信区分同号的多个 Apple ID');
          const id = randomBytes(16).toString('hex'), secret = token(), viewer = token();
          db.prepare('INSERT INTO accounts (id,name,apple_id,phone,note,secret,viewer_hash,created_at,password_enc,listed) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, name, appleId, phone, note, secret, hash(viewer), now(), accountPassword ? encrypt(accountPassword) : '', input.listed === true ? 1 : 0);
          return json(res, 201, { account: publicAccount(db.prepare('SELECT * FROM accounts WHERE id = ?').get(id)), shareUrl: `${origin}/take#${viewer}` });
        }
        const match = p.match(/^\/api\/admin\/accounts\/([a-f0-9]{32})(?:\/(config|rotate|toggle|clear|listing|password))?$/);
        if (match) {
          const [, id, action] = match, account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
          if (!account) fail(404, '账号不存在');
          if (action === 'config' && req.method === 'GET') return json(res, 200, { url: `${origin}/api/sms/${id}`, secret: account.secret, method: 'POST', phone: account.phone });
          if (action === 'listing' && req.method === 'POST') {
            if (!account.listed && !account.password_enc) fail(400, '请先设置账号密码，再展示到首页');
            db.prepare('UPDATE accounts SET listed = ? WHERE id = ?').run(account.listed ? 0 : 1, id);
            revokeCatalog(id);
            return json(res, 200, { ok: true });
          }
          if (action === 'password' && req.method === 'POST') {
            const input = await body(req);
            cleanText(input.accountPassword, 256, '账号密码');
            const next = input.accountPassword;
            db.prepare('UPDATE accounts SET password_enc = ? WHERE id = ?').run(encrypt(next), id);
            revokeCatalog(id);
            return json(res, 200, { ok: true });
          }
          if (action === 'rotate' && req.method === 'POST') {
            const viewer = token(); db.prepare('UPDATE accounts SET viewer_hash = ? WHERE id = ?').run(hash(viewer), id);
            revokeCatalog(id);
            return json(res, 200, { shareUrl: `${origin}/take#${viewer}` });
          }
          if (action === 'toggle' && req.method === 'POST') {
            db.prepare('UPDATE accounts SET enabled = ? WHERE id = ?').run(account.enabled ? 0 : 1, id); clearCode(id);
            revokeCatalog(id);
            return json(res, 200, { ok: true });
          }
          if (action === 'clear' && req.method === 'POST') { clearCode(id); return json(res, 200, { ok: true }); }
          if (!action && req.method === 'DELETE') {
            db.prepare('DELETE FROM accounts WHERE id = ?').run(id); clearCode(id);
            revokeCatalog(id);
            return json(res, 200, { ok: true });
          }
        }
        fail(404, '接口不存在');
      }
      const sms = p.match(/^\/api\/sms\/([a-f0-9]{32})$/);
      if (sms && req.method === 'POST') {
        rate(`sms:${sms[1]}:${ip}`, 30);
        const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(sms[1]);
        if (!account || !account.enabled) fail(404, '接收通道不可用');
        const input = await body(req);
        const stamp = String(input.timestamp ?? '');
        if (!/^\d{13}$/.test(stamp) || Math.abs(now() - Number(stamp)) > retentionMs) fail(401, '上传时间戳无效，请校准手机时间');
        const expected = createHmac('sha256', account.secret).update(`${stamp}\n${account.secret}`).digest('base64');
        let supplied = String(input.sign ?? '');
        try { supplied = decodeURIComponent(supplied); } catch { fail(401, '上传签名无效'); }
        if (!equal(supplied, expected)) fail(401, '上传签名无效，请检查发送通道的 Secret');
        const content = typeof input.content === 'string' ? input.content : '';
        if (content.length > 4000 || !/apple|苹果/i.test(content)) fail(422, '未识别为苹果验证码短信');
        const matches = [...content.matchAll(/(?<!\d)\d{6}(?!\d)/g)];
        if (matches.length !== 1) fail(422, '短信中必须包含唯一的六位验证码');
        const digest = hash(`${account.id}\n${stamp}\n${content}`);
        if (seen.has(digest)) return json(res, 200, { ok: true, duplicate: true });
        seen.set(digest, now() + retentionMs * 2);
        const receivedAt = Math.min(Number(stamp), now());
        const previous = codes.get(account.id);
        if (!previous || previous.receivedAt <= receivedAt) {
          clearCode(account.id);
          const value = { code: matches[0][0], receivedAt, expiresAt: receivedAt + retentionMs };
          codes.set(account.id, value); scheduleClear(account.id, value);
        }
        return json(res, 200, { ok: true });
      }
      if (p === '/api/code' && req.method === 'GET') {
        rate(`viewer:${ip}`, 120);
        const bearer = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
        let account = bearer ? db.prepare('SELECT * FROM accounts WHERE viewer_hash = ? AND enabled = 1').get(hash(bearer)) : null;
        if (!account && bearer) {
          const grant = catalogSessions.get(hash(bearer));
          if (grant && grant.until > now()) {
            const candidate = db.prepare('SELECT * FROM accounts WHERE id = ? AND enabled = 1 AND listed = 1').get(grant.id);
            if (candidate && candidate.viewer_hash === grant.generation && candidate.password_enc === grant.passwordVersion) account = candidate;
          }
        }
        if (!account) fail(404, '取码链接无效或已停用，请联系分享者');
        const code = codes.get(account.id);
        if (code && !code.firstShownAt) {
          code.firstShownAt = now();
          code.expiresAt = Math.min(code.expiresAt, now() + 30_000);
          scheduleClear(account.id, code);
        }
        return json(res, 200, { name: account.name, appleId: account.apple_id, note: account.note, phone: `${account.phone.slice(0, 3)}••••${account.phone.slice(-4)}`, code: code?.code ?? null, receivedAt: code?.receivedAt ?? null, expiresAt: code?.expiresAt ?? null, serverTime: now() });
      }
      fail(404, '页面不存在');
    } catch (error) {
      if (!res.headersSent) json(res, error.status || 500, { error: error.status ? error.message : '服务暂时不可用，请稍后重试' });
      else res.end();
      if (!error.status) console.error('Request failed:', error.code || error.name);
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.on('close', () => { clearInterval(timer); for (const id of codes.keys()) clearCode(id); db.close(); });
  return { server };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须是有效端口');
  const origin = process.env.APP_ORIGIN || `http://localhost:${port}`;
  const { server } = createApp({ origin, password: process.env.ADMIN_PASSWORD, username:process.env.ADMIN_USERNAME||'admin', encryptionKey: process.env.DATA_ENCRYPTION_KEY, dataDir: path.resolve(process.env.DATA_DIR || './data') });
  server.listen(port, process.env.HOST || '127.0.0.1', () => { console.log(`取码站已启动：${origin}\n管理入口请查看首页链接或已保存的自定义后缀`); process.send?.({type:'ready',version:versionAt(root)}); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(); server.closeAllConnections(); });
}
