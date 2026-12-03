import http from 'node:http';
import { DatabaseSync, backup } from 'node:sqlite';
import { randomBytes, createHash, createHmac, createCipheriv, createDecipheriv, timingSafeEqual, scryptSync } from 'node:crypto';
import { mkdirSync, chmodSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCaptcha } from './captcha.mjs';
import { Updater, versionAt, readState } from './updater.mjs';
import { loadLocalEnvironment, runtimeConfig, createInstallServer } from './setup.mjs';
import { gzipSync } from 'node:zlib';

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

export function moneyCents(value) {
  if(typeof value!=='string'||! /^(0|[1-9]\d{0,4})(\.\d{1,2})?$/.test(value)) fail(400,'金额格式不正确，最多两位小数');
  const [whole,decimal='']=value.split('.'); return Number(whole)*100+Number(decimal.padEnd(2,'0'));
}
const moneyText = cents => `${Math.floor(cents/100)}.${String(cents%100).padStart(2,'0')}`;
export const epaySign = (data,key) => createHash('md5').update(Object.keys(data).filter(k=>!['sign','sign_type'].includes(k)&&data[k]!==''&&data[k]!=null).sort().map(k=>`${k}=${data[k]}`).join('&')+key).digest('hex');

function commerceService({db,origin,encrypt,decrypt,now}) {
  db.exec(`CREATE TABLE IF NOT EXISTS portal_sessions (token_hash TEXT PRIMARY KEY, generation TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS payment_orders (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, visitor_hash TEXT NOT NULL, merchant_id TEXT NOT NULL,
      gateway TEXT NOT NULL, key_enc TEXT NOT NULL, method TEXT NOT NULL, amount_cents INTEGER NOT NULL,
      created_at INTEGER NOT NULL, paid_at INTEGER, paid_until INTEGER, trade_no TEXT, status TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE INDEX IF NOT EXISTS payment_access ON payment_orders(visitor_hash,account_id,paid_until);
    CREATE UNIQUE INDEX IF NOT EXISTS payment_transaction ON payment_orders(gateway,merchant_id,trade_no) WHERE trade_no IS NOT NULL;
    CREATE TABLE IF NOT EXISTS account_usage (account_id TEXT PRIMARY KEY, visitor_hash TEXT NOT NULL, until INTEGER NOT NULL, kind TEXT NOT NULL, generation TEXT NOT NULL);`);
  const load=(name,fallback)=>JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(name)?.value||JSON.stringify(fallback));
  const save=(name,value)=>db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(name,JSON.stringify(value));
  let gate=load('portal_gate',{enabled:false,generation:token(),salt:'',passwordHash:''});
  let payment=load('epay',{enabled:false,gateway:'',merchantId:'',keyEnc:'',amountCents:100,methods:['alipay','wxpay']});
  const secure=new URL(origin).protocol==='https:';
  const getCookie=(req,name)=>(req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith(name+'='))?.slice(name.length+1)||'';
  const setCookie=(res,name,value,age)=>{const existing=res.getHeader('Set-Cookie')||[];res.setHeader('Set-Cookie',[...(Array.isArray(existing)?existing:[existing]),`${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure?'; Secure':''}`]);};
  const visitor=req=>{const raw=getCookie(req,'desk_visitor');return req.deskVisitor||(/^[A-Za-z0-9_-]{43}$/.test(raw)?hash(raw):null);};
  const ensureVisitor=(req,res)=>{const id=visitor(req);if(id)return id;const raw=token();setCookie(res,'desk_visitor',raw,365*86400);return req.deskVisitor=hash(raw);};
  const usage=id=>db.prepare('SELECT * FROM account_usage WHERE account_id=? AND until>?').get(id,now());
  const usageState=(req,id)=>{const row=usage(id);return {busy:Boolean(row),busyUntil:row?.until||null,mine:Boolean(row&&row.visitor_hash===visitor(req)),usageKind:row?.kind||null};};
  const requireAvailable=(req,id)=>{const row=usage(id);if(row&&row.visitor_hash!==visitor(req))throw Object.assign(new Error('此账号正在使用，请等待倒计时结束'),{status:409,errorCode:'ACCOUNT_BUSY'});return row;};
  function occupy(id,owner,until,kind){
    const row=usage(id);if(row&&row.visitor_hash!==owner)return null;
    if(row&&row.kind===kind)return row;
    const next={account_id:id,visitor_hash:owner,until,kind,generation:token()};
    db.prepare('INSERT INTO account_usage VALUES (?,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET visitor_hash=excluded.visitor_hash,until=excluded.until,kind=excluded.kind,generation=excluded.generation').run(id,owner,until,kind,next.generation);return next;
  }
  const price=id=>{const a=db.prepare('SELECT is_free,price_cents FROM accounts WHERE id=?').get(id);return {enabled:payment.enabled&&!a?.is_free,amount:moneyText(a?.price_cents??payment.amountCents),unlockMinutes:30,methods:payment.methods};};
  const gateAllowed=req=>!gate.enabled||Boolean(db.prepare('SELECT 1 FROM portal_sessions WHERE token_hash=? AND generation=? AND expires_at>?').get(hash(getCookie(req,'desk_gate')),gate.generation,now()));
  const requireGate=req=>{if(!gateAllowed(req))throw Object.assign(new Error('请输入首页访问密码'),{status:403,errorCode:'HOME_PASSWORD_REQUIRED'});};
  const paidUntil=(req,id)=>visitor(req)?db.prepare("SELECT MAX(paid_until) AS until FROM payment_orders WHERE visitor_hash=? AND account_id=? AND status='paid' AND paid_until>?").get(visitor(req),id,now())?.until||null:null;
  const requirePaid=(req,id)=>{requireGate(req);const until=paidUntil(req,id),paid=price(id).enabled;if(paid&&!until)throw Object.assign(new Error('请先支付解锁这个账号'),{status:402,errorCode:'PAYMENT_REQUIRED'});requireAvailable(req,id);if(paid)occupy(id,visitor(req),until,'paid');return paid?until:null;};
  const acquireFree=(req,res,id)=>{const current=requireAvailable(req,id);return current?.kind==='paid'?current:occupy(id,ensureVisitor(req,res),now()+10*60000,'free');};
  function release(id){
    db.exec('BEGIN IMMEDIATE');
    try{db.prepare('DELETE FROM account_usage WHERE account_id=?').run(id);db.prepare("UPDATE payment_orders SET paid_until=? WHERE account_id=? AND status='paid' AND (paid_until>? OR paid_until IS NULL)").run(now(),id,now());db.exec('COMMIT');}
    catch(error){db.exec('ROLLBACK');throw error;}
  }
  function activate(order){
    if(order.status!=='paid'||order.paid_until!==null)return order;
    const row=usage(order.account_id);
    if(row&&row.visitor_hash!==order.visitor_hash)return order;
    const until=now()+30*60000;
    // Late payment notifications wait for the active user instead of interrupting their paid session.
    if(row?.kind==='paid')return order;
    db.exec('BEGIN IMMEDIATE');
    try{occupy(order.account_id,order.visitor_hash,until,'paid');db.prepare("UPDATE payment_orders SET paid_until=? WHERE id=? AND paid_until IS NULL").run(until,order.id);db.exec('COMMIT');}
    catch(error){db.exec('ROLLBACK');throw error;}
    return {...order,paid_until:until};
  }
  const publicPayment=()=>({enabled:payment.enabled,amount:moneyText(payment.amountCents),unlockMinutes:30,methods:payment.methods});
  const config=()=>({gate:{enabled:gate.enabled,hasPassword:Boolean(gate.passwordHash)},payment:{...publicPayment(),gateway:payment.gateway,merchantId:payment.merchantId,hasKey:Boolean(payment.keyEnc)},notifyUrl:origin+'/api/payments/notify'});
  function saveGate(input) {
    if(typeof input.enabled!=='boolean')fail(400,'访问密码开关格式无效');
    const password=input.password||'';if(typeof password!=='string'||password&&(password.length<6||password.length>128))fail(400,'首页访问密码需要 6–128 个字符');
    if(input.enabled&&!password&&!gate.passwordHash)fail(400,'启用前请设置首页访问密码');
    let next={...gate,enabled:input.enabled};
    if(password){next.salt=randomBytes(16).toString('hex');next.passwordHash=scryptSync(password,next.salt,32).toString('hex');}
    if(password||input.enabled!==gate.enabled)next.generation=token();
    save('portal_gate',next);gate=next;db.prepare('DELETE FROM portal_sessions WHERE generation!=? OR expires_at<=?').run(gate.generation,now());
    return config();
  }
  function savePayment(input) {
    if(typeof input.enabled!=='boolean')fail(400,'支付开关格式无效');
    const next={...payment,enabled:input.enabled};
    if(input.gateway!==undefined&&typeof input.gateway!=='string')fail(400,'易支付接口地址格式无效');
    if(typeof input.gateway==='string'&&input.gateway.trim()){
      if(input.gateway.length>500)fail(400,'易支付接口地址过长');
      let url;try{url=new URL(input.gateway.trim());}catch{fail(400,'易支付接口地址格式无效');}
      if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)fail(400,'易支付接口必须使用不带参数的 HTTPS 地址');
      url.pathname=url.pathname.replace(/\/+$/,'').replace(/\/submit\.php$/,'')+'/submit.php';next.gateway=url.href;
    }
    if(input.merchantId!==undefined&&input.merchantId!==''){if(typeof input.merchantId!=='string'||! /^[1-9]\d{0,15}$/.test(input.merchantId))fail(400,'商户 ID 需为有效数字');next.merchantId=input.merchantId;}
    if(input.key!==undefined&&input.key!==''){if(typeof input.key!=='string'||input.key.length<16||input.key.length>256||/[\u0000-\u001f]/.test(input.key))fail(400,'商户密钥需为 16–256 个字符');next.keyEnc=encrypt(input.key);}
    if(input.amount!==undefined&&input.amount!==''){const cents=moneyCents(input.amount);if(cents<1||cents>1000000)fail(400,'支付金额需在 0.01–10000.00 元之间');next.amountCents=cents;}
    if(input.methods!==undefined){if(!Array.isArray(input.methods)||input.methods.length<1||input.methods.length>3||new Set(input.methods).size!==input.methods.length||input.methods.some(v=>!['alipay','wxpay','qqpay'].includes(v)))fail(400,'请选择有效的支付方式');next.methods=input.methods;}
    if(next.enabled&&(!next.gateway||!next.merchantId||!next.keyEnc))fail(400,'启用支付前请填写接口地址、商户 ID 和密钥');
    save('epay',next);payment=next;return config();
  }
  function unlock(req,res,password){
    if(!gate.enabled)return;
    if(typeof password!=='string'||password.length>128||!equal(scryptSync(password,gate.salt,32).toString('hex'),gate.passwordHash))fail(403,'首页访问密码不正确');
    const raw=token();db.prepare('DELETE FROM portal_sessions WHERE expires_at<=?').run(now());
    if(db.prepare('SELECT COUNT(*) AS n FROM portal_sessions').get().n>=10000)fail(429,'访问人数较多，请稍后重试');
    db.prepare('INSERT INTO portal_sessions VALUES (?,?,?)').run(hash(raw),gate.generation,now()+86400000);setCookie(res,'desk_gate',raw,86400);
  }
  function lock(req,res){db.prepare('DELETE FROM portal_sessions WHERE token_hash=?').run(hash(getCookie(req,'desk_gate')));setCookie(res,'desk_gate','',0);}
  function checkoutUrl(order){
    const params={pid:order.merchant_id,type:order.method,out_trade_no:order.id,notify_url:origin+'/api/payments/notify',return_url:origin+'/payment/return',name:'专属账号访问（30分钟）',money:moneyText(order.amount_cents),sitename:'shiye专属id'};
    params.sign=epaySign(params,decrypt(order.key_enc));params.sign_type='MD5';return order.gateway+'?'+new URLSearchParams(params);
  }
  function createOrder(req,res,id,method){
    requireGate(req);if(!payment.enabled)fail(409,'支付功能已关闭，请直接进行图片验证');
    if(typeof id!=='string'||! /^[a-f0-9]{32}$/.test(id))fail(400,'账号格式无效');
    const account=db.prepare("SELECT id FROM accounts WHERE id=? AND enabled=1 AND listed=1 AND password_enc!=''").get(id);if(!account)fail(404,'这个账号暂未开放');
    const pricing=price(id);if(!pricing.enabled)fail(409,'此账号免费，请直接进行图片验证');
    if(!payment.methods.includes(method))fail(400,'请选择支持的支付方式');
    const owner=ensureVisitor(req,res),until=paidUntil(req,id);if(until)return {alreadyPaid:true,accountId:id,paidUntil:until};
    requireAvailable(req,id);
    const waiting=db.prepare("SELECT * FROM payment_orders WHERE account_id=? AND visitor_hash=? AND status='paid' AND paid_until IS NULL ORDER BY paid_at,id LIMIT 1").get(id,owner);
    if(waiting){const active=activate(waiting);return {alreadyPaid:Boolean(active.paid_until),orderId:active.id,accountId:id,paidUntil:active.paid_until,waiting:!active.paid_until};}
    const reservation=occupy(id,owner,now()+3*60000,'reserved');
    let order=db.prepare("SELECT * FROM payment_orders WHERE account_id=? AND visitor_hash=? AND method=? AND merchant_id=? AND gateway=? AND key_enc=? AND amount_cents=? AND status='pending' AND created_at>? ORDER BY created_at DESC LIMIT 1").get(id,owner,method,payment.merchantId,payment.gateway,payment.keyEnc,moneyCents(pricing.amount),now()-3*60000);
    if(!order){const orderId=randomBytes(16).toString('hex');db.prepare('INSERT INTO payment_orders(id,account_id,visitor_hash,merchant_id,gateway,key_enc,method,amount_cents,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(orderId,id,owner,payment.merchantId,payment.gateway,payment.keyEnc,method,moneyCents(pricing.amount),now());order=db.prepare('SELECT * FROM payment_orders WHERE id=?').get(orderId);}
    return {orderId:order.id,accountId:id,amount:moneyText(order.amount_cents),reservedUntil:reservation.until,checkoutUrl:checkoutUrl(order)};
  }
  function orderStatus(req,id){
    requireGate(req);let order=db.prepare('SELECT * FROM payment_orders WHERE id=? AND visitor_hash=?').get(id,visitor(req)||'');if(!order)fail(404,'订单不存在或不属于当前浏览器');order=activate(order);
    return {orderId:order.id,accountId:order.account_id,amount:moneyText(order.amount_cents),status:order.status,paidUntil:order.paid_until,waiting:order.status==='paid'&&order.paid_until===null,serverTime:now(),checkoutUrl:payment.enabled&&order.status==='pending'?checkoutUrl(order):null};
  }
  function notify(input){
    if(Object.keys(input).some(k=>typeof input[k]!=='string'))fail(400,'支付回调参数格式无效');
    const order=db.prepare('SELECT * FROM payment_orders WHERE id=?').get(input.out_trade_no||'');if(!order)fail(400,'订单不存在');
    if(input.sign_type&&input.sign_type.toUpperCase()!=='MD5'||! /^[a-f0-9]{32}$/i.test(input.sign||'')||!equal(epaySign(input,decrypt(order.key_enc)),input.sign.toLowerCase()))fail(400,'支付回调签名无效');
    if(input.pid!==order.merchant_id||input.type!==order.method||moneyCents(input.money)!==order.amount_cents||input.trade_status!=='TRADE_SUCCESS'||! /^[a-zA-Z0-9_-]{1,128}$/.test(input.trade_no||''))fail(400,'支付回调与订单不匹配');
    if(order.status==='paid'){if(order.trade_no!==input.trade_no)fail(400,'平台交易号不匹配');return;}
    if(db.prepare('SELECT id FROM payment_orders WHERE gateway=? AND merchant_id=? AND trade_no=?').get(order.gateway,order.merchant_id,input.trade_no))fail(400,'平台交易号已被使用');
    db.prepare("UPDATE payment_orders SET status='paid',paid_at=?,trade_no=? WHERE id=? AND status='pending'").run(now(),input.trade_no,order.id);
    activate({...order,status:'paid',paid_at:now(),paid_until:null});
  }
  return {config,saveGate,savePayment,gateAllowed,requireGate,requirePaid,unlock,lock,publicPayment,price,paidUntil,ensureVisitor,visitor,usage,usageState,requireAvailable,acquireFree,release,createOrder,orderStatus,notify};
}

export function createApp({ origin, password, dataDir, encryptionKey, username = 'admin', captchaFactory = createCaptcha, now = Date.now, updateService }) {
  if (typeof password!=='string'||password.length<8||password.length>256) throw new Error('ADMIN_PASSWORD 需要 8–256 个字符。');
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
  if (!columns.includes('description')) db.exec("ALTER TABLE accounts ADD COLUMN description TEXT NOT NULL DEFAULT ''");
  if (!columns.includes('apps')) db.exec("ALTER TABLE accounts ADD COLUMN apps TEXT NOT NULL DEFAULT ''");
  if (!columns.includes('is_free')) db.exec('ALTER TABLE accounts ADD COLUMN is_free INTEGER NOT NULL DEFAULT 0');
  if (!columns.includes('price_cents')) db.exec('ALTER TABLE accounts ADD COLUMN price_cents INTEGER');
  db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const commerce=commerceService({db,origin,encrypt,decrypt,now});
  db.prepare('UPDATE accounts SET price_cents=? WHERE price_cents IS NULL').run(moneyCents(commerce.publicPayment().amount));
  db.exec('CREATE TABLE IF NOT EXISTS remembered_admin (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)');
  const theme = () => db.prepare("SELECT value FROM settings WHERE key = 'theme'").get()?.value || 'couple';
  let notices = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'site_notices'").get()?.value || 'null') || {
    revision: 'default-v1', bannerEnabled: true, bannerText: '专属账号仅限 App Store 下载应用。禁止在系统设置、iCloud 或设备激活页面登录，否则锁机概不负责。',
    popupEnabled: true, popupTitle: '使用前，请先看这里', popupText: '专属账号仅限 App Store 下载应用使用。\n禁止在系统设置、iCloud 或设备激活页面登录，否则锁机概不负责。\n请先阅读登录教程，再取用账号。'
  };
  function saveNotices(input) {
    if(typeof input.bannerEnabled!=='boolean'||typeof input.popupEnabled!=='boolean')fail(400,'公告开关格式不正确');
    const text=(value,max,name)=>{
      if(typeof value!=='string'||value.length>max||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value))fail(400,`${name}格式不正确`);
      return value.replace(/\r\n?/g,'\n').trim();
    };
    const next={revision:token(),bannerEnabled:input.bannerEnabled,bannerText:text(input.bannerText,500,'顶部警告'),popupEnabled:input.popupEnabled,popupTitle:cleanText(input.popupTitle,80,'弹窗标题'),popupText:text(input.popupText,3000,'弹窗内容')};
    if(next.bannerEnabled&&!next.bannerText||next.popupEnabled&&!next.popupText)fail(400,'启用前请填写对应的警告或公告内容');
    db.prepare("INSERT INTO settings(key,value) VALUES ('site_notices',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(next));
    notices=next;return notices;
  }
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
  const publicAccount = a => ({ id: a.id, name: a.name, appleId: a.apple_id, phone: a.phone, note: a.note, description:a.description,apps:a.apps,isFree:Boolean(a.is_free),amount:moneyText(a.price_cents),usage:commerce.usage(a.id)?{until:commerce.usage(a.id).until,kind:commerce.usage(a.id).kind}:null, enabled: Boolean(a.enabled), listed: Boolean(a.listed), hasPassword: Boolean(a.password_enc), createdAt: a.created_at, receivedAt: codes.get(a.id)?.receivedAt ?? null });
  const accountProfile=(input,current)=>{
    const multiline=(value,max,name)=>{if(typeof value!=='string'||value.length>max||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value))fail(400,`${name}格式不正确`);return value.replace(/\r\n?/g,'\n').trim();};
    const description=multiline(input.description??current?.description??'',1000,'账号介绍'),apps=multiline(input.apps??current?.apps??'',3000,'软件列表');
    if(apps.split('\n').length>40||apps.split('\n').some(line=>line.length>160))fail(400,'软件列表最多 40 行，每行最多 160 字');
    if(input.isFree!==undefined&&typeof input.isFree!=='boolean')fail(400,'请选择免费或付费');
    const isFree=input.isFree??Boolean(current?.is_free),amount=moneyCents(input.amount??(current?moneyText(current.price_cents):commerce.publicPayment().amount));
    if(amount<1||amount>1000000)fail(400,'账号价格需在 0.01–10000.00 元之间');
    return {description,apps,isFree,amount};
  };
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
    if(updater.locked)fail(503,'系统正在安装更新，请稍后重试');
    if(new URL(req.url,origin).pathname.startsWith('/api/admin/')) admin(req);
    const type = (req.headers['content-type'] || '').split(';')[0].trim();
    if (type === 'application/x-www-form-urlencoded') {const params=new URLSearchParams(text);if([...params.keys()].some(k=>params.getAll(k).length!==1))fail(400,'请求中包含重复参数');return Object.fromEntries(params);}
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
    if (!raw || !((sessions.get(hash(raw))||0)>now()||db.prepare('SELECT 1 FROM remembered_admin WHERE token_hash=? AND expires_at>?').get(hash(raw),now()))) fail(401, '请先登录管理后台');
  };
  const cookie = (value, age) => `desk_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${site.protocol === 'https:' ? '; Secure' : ''}`;
  const revokeCatalog = id => { for (const [key, value] of catalogSessions) if (value.id === id) catalogSessions.delete(key); };
  const assetVersion=versionAt(root),staticCache=new Map();
  const versionAssets=text=>text.replace(/(\/(?:[a-zA-Z0-9_-]+\.)+(?:js|css|svg|png|webp))(?=["'#)\s])/g,`$1?v=${assetVersion}`);
  const catalogData=req=>{
    const payment=commerce.publicPayment();
    const accounts=db.prepare("SELECT id,name,apple_id,description,apps,is_free,price_cents FROM accounts WHERE enabled=1 AND listed=1 AND password_enc!='' ORDER BY created_at DESC").all();
    return {notices,serverTime:now(),accounts:accounts.map(a=>({id:a.id,name:a.name,description:a.description,apps:a.apps,isFree:Boolean(a.is_free),paymentRequired:payment.enabled&&!a.is_free,amount:moneyText(a.price_cents),...commerce.usageState(req,a.id),paidUntil:payment.enabled?commerce.paidUntil(req,a.id):null,maskedId:a.apple_id.includes('@')?`${a.apple_id[0]}***@${a.apple_id.split('@').pop().replace(/^[^.]+/,'***')}`:`${a.apple_id[0]}••••${a.apple_id.slice(-2)}`})),verification:'image',gateEnabled:commerce.config().gate.enabled,payment};
  };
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
      if(updater.locked&&(req.method!=='GET'||p==='/api/payments/notify')) fail(503,'系统正在安装更新，请稍后重试');
      if(p==='/api/payments/notify'&&['GET','POST'].includes(req.method)){
        rate(`payment-notify:${ip}`,120);let input;
        if(req.method==='GET'){if([...url.searchParams.keys()].some(k=>url.searchParams.getAll(k).length!==1))fail(400,'重复的回调参数');input=Object.fromEntries(url.searchParams);}else input=await body(req);
        commerce.notify(input);res.setHeader('Content-Type','text/plain; charset=utf-8');return res.end('success');
      }
      if(p==='/payment/return'&&req.method==='GET'){
        const id=url.searchParams.get('out_trade_no')||'';res.writeHead(303,{Location:/^[a-f0-9]{32}$/.test(id)?`/?payment=${id}`:'/'});return res.end();
      }
      if(p==='/api/portal/unlock'&&req.method==='POST'){
        checkBrowser(req);const key=`portal-unlock:${ip}`;if((limits.get(key)?.count||0)>=10)fail(429,'尝试次数过多，请稍后重试');const input=await body(req);
        try{commerce.unlock(req,res,input.password);}catch(error){if(error.status===403)rate(key,10,15*60000);throw error;}limits.delete(key);return json(res,200,{ok:true});
      }
      if(p==='/api/portal/lock'&&req.method==='POST'){checkBrowser(req);commerce.lock(req,res);return json(res,200,{ok:true});}
      const files = { '/': commerce.gateAllowed(req)?'index.html':'access.html', [auth.adminPath]: 'admin.html', '/take': commerce.gateAllowed(req)?'take.html':'access.html', '/app.js': 'app.js', '/commerce.js':'commerce.js', '/notices.js':'notices.js', '/style.css': 'style.css', '/home.css': 'home.css', '/accounts.css':'accounts.css', '/favicon.svg': 'favicon.svg', '/couple-cats.png': 'couple-cats.png', '/couple-cats.webp':'couple-cats.webp', '/brand-blue.svg': 'brand-blue.svg', '/icons.svg': 'icons.svg', '/letter.svg': 'letter.svg', '/love-lock.svg': 'love-lock.svg' };
      if (req.method === 'GET' && files[p]) {
        const name = files[p], ext = path.extname(name);
        res.setHeader('Content-Type', { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp':'image/webp' }[ext]);
        if(ext==='.html'){
          let content=readFileSync(path.join(root,'public',name)).toString().replace('<html lang="zh-CN"',`<html lang="zh-CN" data-version="${assetVersion}" data-theme="${theme()}"`).replaceAll('href="/admin"',`href="${auth.adminPath}"`).replace('rel="icon" href="/favicon.svg"',`rel="icon" href="/${theme()==='premium'?'brand-blue':'favicon'}.svg"`);
          content=versionAssets(content);
          if(name==='index.html'){
            commerce.ensureVisitor(req,res);
            content=content.replace('</head>',`<script id="initial-catalog" type="application/json">${JSON.stringify(catalogData(req)).replaceAll('<','\\u003c')}</script></head>`);
          }
          return res.end(content);
        }
        if(!staticCache.has(name)){
          let content=readFileSync(path.join(root,'public',name));if(ext==='.css')content=Buffer.from(versionAssets(content.toString()));
          const compressed=['.js','.css','.svg'].includes(ext)?gzipSync(content):null;
          staticCache.set(name,{content,compressed,etag:`W/"${hash(content)}"`});
        }
        const asset=staticCache.get(name);res.setHeader('ETag',asset.etag);res.setHeader('Vary','Accept-Encoding');
        res.setHeader('Cache-Control',url.searchParams.get('v')===assetVersion?'public, max-age=31536000, immutable':'public, max-age=0, must-revalidate');
        if(req.headers['if-none-match']?.split(/,\s*/).includes(asset.etag)){res.statusCode=304;return res.end();}
        const acceptsGzip=(req.headers['accept-encoding']||'').split(',').some(value=>/^gzip(?:\s*;|\s*$)/i.test(value.trim())&&!/;\s*q=0(?:\.0*)?\s*$/i.test(value));
        if(asset.compressed&&acceptsGzip){res.setHeader('Content-Encoding','gzip');return res.end(asset.compressed);}
        return res.end(asset.content);
      }
      if (req.method === 'GET' && p === '/api/catalog') {
        commerce.requireGate(req);commerce.ensureVisitor(req,res);
        return json(res,200,catalogData(req));
      }
      const accountAccess=p.match(/^\/api\/accounts\/([a-f0-9]{32})\/access$/);
      if(accountAccess&&req.method==='GET'){
        commerce.requireGate(req);commerce.ensureVisitor(req,res);
        const account=db.prepare("SELECT id FROM accounts WHERE id=? AND enabled=1 AND listed=1 AND password_enc!=''").get(accountAccess[1]);if(!account)fail(404,'这个账号暂未开放');
        const until=commerce.paidUntil(req,account.id),pricing=commerce.price(account.id);return json(res,200,{...pricing,...commerce.usageState(req,account.id),paymentRequired:pricing.enabled&&!until,paidUntil:until,serverTime:now()});
      }
      if(p==='/api/payments/orders'&&req.method==='POST'){checkBrowser(req);commerce.requireGate(req);rate(`payment-create:${ip}`,20);const input=await body(req);commerce.requireGate(req);return json(res,201,commerce.createOrder(req,res,input.accountId,input.method));}
      const orderStatus=p.match(/^\/api\/payments\/orders\/([a-f0-9]{32})$/);
      if(orderStatus&&req.method==='GET'){commerce.requireGate(req);return json(res,200,commerce.orderStatus(req,orderStatus[1]));}
      const captcha = p.match(/^\/api\/accounts\/([a-f0-9]{32})\/challenge$/);
      if (captcha && req.method === 'POST') {
        checkBrowser(req); rate(`captcha:${ip}`, 30);
        commerce.requirePaid(req,captcha[1]);
        const account = db.prepare("SELECT id FROM accounts WHERE id = ? AND enabled = 1 AND listed = 1 AND password_enc != ''").get(captcha[1]);
        if (!account) fail(404, '这个账号暂未开放，请选择其他账号');
        commerce.ensureVisitor(req,res);commerce.requireAvailable(req,account.id);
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
        const paidUntil=commerce.requirePaid(req,reveal[1]);
        if (typeof input.challengeId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.challengeId) || typeof input.captchaAnswer !== 'string' || !/^\d{4}$/.test(input.captchaAnswer)) fail(400, '请输入图片上的 4 位数字');
        const proof = challenges.get(input.challengeId);
        challenges.delete(input.challengeId);
        if (!proof || proof.until <= now() || proof.accountId !== account.id || proof.ip !== ip || !equal(proof.answerHash, hash(`${input.challengeId}:${input.captchaAnswer}`))) fail(403, '图片验证码错误或已过期，请换一张重试');
        const fresh = db.prepare('SELECT * FROM accounts WHERE id = ? AND enabled = 1 AND listed = 1').get(account.id);
        if (!fresh || fresh.viewer_hash !== account.viewer_hash || fresh.password_enc !== account.password_enc) fail(409, '账号状态已变更，请重试');
        const use=paidUntil?commerce.usage(fresh.id):commerce.acquireFree(req,res,fresh.id);
        const viewer = token(), expiresAt = Math.min(now() + 10 * 60_000,use.until,paidUntil||Infinity);
        if (catalogSessions.size >= 2000) catalogSessions.delete(catalogSessions.keys().next().value);
        catalogSessions.set(hash(viewer), { id: fresh.id, generation: fresh.viewer_hash, passwordVersion: fresh.password_enc, owner:commerce.visitor(req),usageGeneration:use.generation,until: expiresAt });
        return json(res, 200, { name: fresh.name, appleId: fresh.apple_id, accountPassword: decrypt(fresh.password_enc), note: fresh.note, token: viewer, expiresAt,usageUntil:use.until,paidUntil,serverTime: now() });
      }
      if (req.method === 'POST' && p === '/api/login') {
        checkBrowser(req); rate(`login:${ip}`, 10, 15 * 60_000);
        const input = await body(req);
        if(input.loginPath!==auth.adminPath || input.username!==auth.username || !correctPassword(input.password)) fail(401,'登录地址、用户名或密码不正确');
        if(input.remember!==undefined&&typeof input.remember!=='boolean')fail(400,'记住登录选项无效');
        if (sessions.size >= 200) sessions.delete(sessions.keys().next().value);
        const value = token(),age=input.remember?7*86400:12*3600;
        if(input.remember){db.prepare('DELETE FROM remembered_admin WHERE expires_at<=?').run(now());if(db.prepare('SELECT COUNT(*) AS n FROM remembered_admin').get().n>=200)db.prepare('DELETE FROM remembered_admin WHERE token_hash IN (SELECT token_hash FROM remembered_admin ORDER BY expires_at LIMIT 1)').run();db.prepare('INSERT INTO remembered_admin VALUES (?,?)').run(hash(value),now()+age*1000);}
        else sessions.set(hash(value), now() + age*1000);
        res.setHeader('Set-Cookie', cookie(value, age));
        return json(res, 200, { ok: true });
      }
      if (p.startsWith('/api/admin/')) {
        admin(req);
        if (req.method !== 'GET') checkBrowser(req);
        if(p==='/api/admin/notices'&&req.method==='GET')return json(res,200,notices);
        if(p==='/api/admin/notices'&&req.method==='POST')return json(res,200,saveNotices(await body(req)));
        if(p==='/api/admin/commerce'&&req.method==='GET')return json(res,200,commerce.config());
        if(p==='/api/admin/commerce/gate'&&req.method==='POST'){const input=await body(req);const result=commerce.saveGate(input);challenges.clear();catalogSessions.clear();return json(res,200,result);}
        if(p==='/api/admin/commerce/payment'&&req.method==='POST'){const input=await body(req);const result=commerce.savePayment(input);challenges.clear();catalogSessions.clear();return json(res,200,result);}
        if(p==='/api/admin/security'&&req.method==='GET') return json(res,200,{username:auth.username,adminPath:auth.adminPath});
        if(p==='/api/admin/security'&&req.method==='POST') {
          rate(`security:${ip}`,5,15*60_000);
          const input=await body(req);
          if(!correctPassword(input.currentPassword)) fail(403,'当前管理密码不正确');
          if(typeof input.username!=='string'||! /^[\p{L}\p{N}_.@-]{3,64}$/u.test(input.username)) fail(400,'用户名需为 3–64 位文字、数字或 _ . @ -');
          if(typeof input.adminPath!=='string'||!/^\/[a-zA-Z0-9][a-zA-Z0-9_-]{2,63}$/.test(input.adminPath)||['/api','/take','/healthz','/public','/data','/scripts','/test','/dist'].includes(input.adminPath.toLowerCase())) fail(400,'登录地址后缀需为 3–64 位字母、数字、下划线或连字符，且不能使用保留地址');
          if(input.newPassword!==''&&input.newPassword!==undefined&&(typeof input.newPassword!=='string'||input.newPassword.length<8||input.newPassword.length>256)) fail(400,'新密码需要 8–256 个字符');
          const next=input.newPassword?makeAuth(input.username,input.newPassword,input.adminPath):{...auth,username:input.username,adminPath:input.adminPath};
          db.exec('BEGIN IMMEDIATE');
          try{saveAuth(next);db.exec('DELETE FROM remembered_admin; COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}
          auth=next; sessions.clear();res.setHeader('Set-Cookie',cookie('',0));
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
          if (raw) {sessions.delete(hash(raw));db.prepare('DELETE FROM remembered_admin WHERE token_hash=?').run(hash(raw));}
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
          const profile=accountProfile(input);
          db.prepare('INSERT INTO accounts (id,name,apple_id,phone,note,secret,viewer_hash,created_at,password_enc,listed,description,apps,is_free,price_cents) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, name, appleId, phone, note, secret, hash(viewer), now(), accountPassword ? encrypt(accountPassword) : '', input.listed === true ? 1 : 0,profile.description,profile.apps,profile.isFree?1:0,profile.amount);
          return json(res, 201, { account: publicAccount(db.prepare('SELECT * FROM accounts WHERE id = ?').get(id)), shareUrl: `${origin}/take#${viewer}` });
        }
        const match = p.match(/^\/api\/admin\/accounts\/([a-f0-9]{32})(?:\/(config|rotate|toggle|clear|listing|password|profile|release))?$/);
        if (match) {
          const [, id, action] = match, account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
          if (!account) fail(404, '账号不存在');
          if(action==='profile'&&req.method==='POST'){
            const input=await body(req),profile=accountProfile(input,account);
            db.prepare('UPDATE accounts SET description=?,apps=?,is_free=?,price_cents=? WHERE id=?').run(profile.description,profile.apps,profile.isFree?1:0,profile.amount,id);
            return json(res,200,{ok:true});
          }
          if(action==='release'&&req.method==='POST'){commerce.release(id);revokeCatalog(id);clearCode(id);return json(res,200,{ok:true});}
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
            commerce.release(id);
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
        commerce.requireGate(req);
        rate(`viewer:${ip}`, 120);
        const bearer = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
        let account = bearer ? db.prepare('SELECT * FROM accounts WHERE viewer_hash = ? AND enabled = 1').get(hash(bearer)) : null;
        if (!account && bearer) {
          const grant = catalogSessions.get(hash(bearer));
          if (grant && grant.until > now()) {
            const candidate = db.prepare('SELECT * FROM accounts WHERE id = ? AND enabled = 1 AND listed = 1').get(grant.id);
            if (candidate && candidate.viewer_hash === grant.generation && candidate.password_enc === grant.passwordVersion && grant.owner===commerce.visitor(req)&&commerce.usage(candidate.id)?.generation===grant.usageGeneration) account = candidate;
          }
        }
        if (!account) fail(404, '取码链接无效或已停用，请联系分享者');
        const paid=commerce.requirePaid(req,account.id);
        if(!paid)commerce.acquireFree(req,res,account.id);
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
      if (!res.headersSent) json(res, error.status || 500, { error: error.status ? error.message : '服务暂时不可用，请稍后重试',...(error.errorCode?{errorCode:error.errorCode}:{}) });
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
  loadLocalEnvironment();
  const port = Number(process.env.PORT || 3080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须是有效端口');
  const dataDir=path.resolve(process.env.DATA_DIR||path.join(root,'data'));
  let server;
  function boot() {
    const config=runtimeConfig(dataDir);
    ({server}=config?createApp(config):createInstallServer({dataDir,version:versionAt(root),onInstalled:()=>{
      const installer=server;installer.close(()=>boot());installer.closeIdleConnections();
    }}));
    server.listen(port,process.env.HOST||'0.0.0.0',()=>{
      console.log(config?`取码站已启动：${config.origin}`:`请访问绑定域名完成网页安装。本机地址：http://localhost:${port}/install\n首次安装码位于 data/install-key.txt，请在面板文件管理中查看。`);
      process.send?.({type:'ready',version:versionAt(root)});
    });
  }
  boot();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(); server.closeAllConnections(); });
}
