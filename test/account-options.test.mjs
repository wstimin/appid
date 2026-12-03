import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {createApp,epaySign} from '../server.mjs';
import {createCaptcha} from '../captcha.mjs';

async function fixture(t){
  const qa=path.resolve('.qa');mkdirSync(qa,{recursive:true});const dataDir=mkdtempSync(path.join(qa,'account-options-'));
  const origin='https://options.example',password='Admin123',key='payment-test-key-123456789';let time=Date.now(),server,base;
  const start=async()=>{({server}=createApp({origin,password,encryptionKey:'e5'.repeat(32),dataDir,now:()=>time,captchaFactory:()=>createCaptcha('4826')}));server.listen(0,'127.0.0.1');await once(server,'listening');base=`http://127.0.0.1:${server.address().port}`;};
  const stop=async()=>{if(server?.listening){const closed=once(server,'close');server.close();server.closeAllConnections();await closed;}};
  t.after(async()=>{await stop();assert.equal(path.dirname(dataDir),qa);assert.match(path.basename(dataDir),/^account-options-/);rmSync(dataDir,{recursive:true,force:true});});
  const admin={},a={},b={};
  async function req(url,data,jar=a,method=data===undefined?'GET':'POST',raw=false,bearer){
    const response=await fetch(base+url,{method,headers:{Origin:origin,'X-App-Request':'1',...(data===undefined?{}:{'Content-Type':'application/json'}),...(bearer?{Authorization:`Bearer ${bearer}`} :{}),Cookie:Object.entries(jar).map(([k,v])=>`${k}=${v}`).join('; ')},body:data===undefined?undefined:JSON.stringify(data)});
    for(const value of response.headers.getSetCookie()){const [pair]=value.split(';'),split=pair.indexOf('=');jar[pair.slice(0,split)]=pair.slice(split+1);}
    return {status:response.status,body:raw?await response.text():await response.json(),response};
  }
  const login=(remember=false,jar=admin)=>req('/api/login',{username:'admin',password,loginPath:'/admin',remember},jar);
  const add=async(index,extra={})=>{const r=await req('/api/admin/accounts',{name:'测试账号 '+index,appleId:`demo${index}@example.test`,phone:'+86138000000'+String(index).padStart(2,'0'),accountPassword:'fake-app-store-password',listed:true,...extra},admin);assert.equal(r.status,201);return r.body;};
  const configure=(enabled=true)=>req('/api/admin/commerce/payment',{enabled,gateway:'https://pay.example.test',merchantId:'1001',key,amount:'3.45',methods:['alipay']},admin);
  const reveal=async(id,jar=a)=>{const p=await req(`/api/accounts/${id}/challenge`,{},jar);if(p.status!==200)return p;return req(`/api/accounts/${id}/reveal`,{challengeId:p.body.id,captchaAnswer:'4826'},jar);};
  const callback=async(order,trade)=>{const input={pid:'1001',type:'alipay',out_trade_no:order.orderId,trade_no:trade,money:order.amount,trade_status:'TRADE_SUCCESS'};input.sign=epaySign(input,key);return req('/api/payments/notify?'+new URLSearchParams(input),undefined,{},'GET',true);};
  return {start,stop,req,login,add,configure,reveal,callback,admin,a,b,dataDir,get time(){return time;},advance:ms=>time+=ms};
}

test('remembered admin login survives restart, expires in seven days, and logout or security changes revoke it',async t=>{
  const f=await fixture(t);await f.start();
  const login=await f.login(true);assert.equal(login.status,200);assert.match(login.response.headers.get('set-cookie'),/Max-Age=604800/);assert.match(login.response.headers.get('set-cookie'),/HttpOnly.*SameSite=Strict.*Secure/);
  const saved={...f.admin};const normal={};await f.login(false,normal);
  const bytes=readFileSync(path.join(f.dataDir,'accounts.sqlite'));assert.ok(!bytes.includes(Buffer.from(saved.desk_session)));
  await f.stop();await f.start();assert.equal((await f.req('/api/admin/accounts',undefined,saved)).status,200);assert.equal((await f.req('/api/admin/accounts',undefined,normal)).status,401);
  f.advance(7*86400000-1);assert.equal((await f.req('/api/admin/accounts',undefined,saved)).status,200);f.advance(1);assert.equal((await f.req('/api/admin/accounts',undefined,saved)).status,401);
  await f.login(true);const loggedOut={...f.admin};await f.req('/api/admin/logout',{},f.admin);assert.equal((await f.req('/api/admin/accounts',undefined,loggedOut)).status,401);
  await f.login(true);const old={...f.admin};const changed=await f.req('/api/admin/security',{username:'newadmin',currentPassword:'Admin123',newPassword:'New12345',adminPath:'/private-admin'},f.admin);assert.equal(changed.status,200);assert.equal((await f.req('/api/admin/accounts',undefined,old)).status,401);
});

test('per-account descriptions, software, independent prices and free overrides follow the global payment switch',async t=>{
  const f=await fixture(t);await f.start();await f.login();await f.configure();
  const free=await f.add(1,{isFree:true,description:'美区绘图账号',apps:'Procreate\nGoodnotes'}),paid=await f.add(2,{amount:'8.88'}),defaultPrice=await f.add(3);
  assert.equal(defaultPrice.account.amount,'3.45');
  const catalog=(await f.req('/api/catalog')).body;const a=catalog.accounts.find(a=>a.id===free.account.id);assert.equal(a.paymentRequired,false);assert.equal(a.description,'美区绘图账号');assert.equal(a.apps,'Procreate\nGoodnotes');assert.equal(catalog.accounts.find(a=>a.id===paid.account.id).amount,'8.88');
  assert.equal((await f.reveal(free.account.id)).status,200);assert.equal((await f.reveal(paid.account.id)).status,402);
  assert.equal((await f.req('/api/payments/orders',{accountId:free.account.id,method:'alipay'})).status,409);
  const order=(await f.req('/api/payments/orders',{accountId:paid.account.id,method:'alipay',amount:'0.01'})).body;assert.equal(order.amount,'8.88');
  assert.equal((await f.req(`/api/admin/accounts/${paid.account.id}/profile`,{amount:'9.99'},f.admin)).status,200);
  assert.equal((await f.req('/api/payments/orders/'+order.orderId)).body.amount,'8.88');assert.equal((await f.callback(order,'independent-price')).status,200);
  for(const data of [{amount:'0'},{amount:'1.001'},{isFree:'true'},{description:'x'.repeat(1001)},{apps:Array(42).fill('App').join('\n')}])assert.equal((await f.req(`/api/admin/accounts/${paid.account.id}/profile`,data,f.admin)).status,400);
  assert.equal((await f.req(`/api/admin/accounts/${paid.account.id}/profile`,{isFree:true},f.b)).status,401);
  await f.configure(false);const other=await f.add(4,{isFree:false,amount:'6.66'});assert.equal((await f.reveal(other.account.id,f.b)).status,200);assert.equal((await f.req('/api/catalog',undefined,f.b)).body.accounts.find(a=>a.id===other.account.id).paymentRequired,false);
  await f.stop();await f.start();await f.login();const accounts=(await f.req('/api/admin/accounts',undefined,f.admin)).body.accounts;assert.equal(accounts.find(a=>a.id===free.account.id).apps,'Procreate\nGoodnotes');assert.equal(accounts.find(a=>a.id===paid.account.id).amount,'9.99');
});

test('free usage is exclusive, browser-bound, persistent and cannot be prolonged by reopening; admins can release it',async t=>{
  const f=await fixture(t);await f.start();await f.login();const account=await f.add(1,{isFree:true}),id=account.account.id;
  const first=await f.reveal(id);assert.equal(first.status,200);const until=first.body.usageUntil;assert.equal(until,f.time+600000);
  const catalog=(await f.req('/api/catalog',undefined,f.b)).body.accounts[0];assert.equal(catalog.busy,true);assert.equal(catalog.mine,false);assert.equal(catalog.busyUntil,until);
  assert.equal((await f.reveal(id,f.b)).body.errorCode,'ACCOUNT_BUSY');
  const getCode=jar=>f.req('/api/code',undefined,jar,'GET',false,first.body.token);
  assert.equal((await getCode(f.b)).status,404);assert.equal((await getCode(f.a)).status,200);
  assert.equal((await f.req('/api/code',undefined,f.b,'GET',false,account.shareUrl.split('#')[1])).body.errorCode,'ACCOUNT_BUSY');
  f.advance(90000);assert.equal((await f.reveal(id)).body.usageUntil,until);
  await f.stop();await f.start();await f.login();assert.equal((await f.reveal(id,f.b)).status,409);assert.equal((await f.reveal(id)).body.usageUntil,until);
  const released=await f.req(`/api/admin/accounts/${id}/release`,{},f.admin);assert.equal(released.status,200);assert.equal((await f.reveal(id,f.b)).status,200);
  f.advance(600000);assert.equal((await f.req('/api/catalog')).body.accounts[0].busy,false);assert.equal((await f.reveal(id)).status,200);
  const another=await f.add(2,{isFree:true}),anotherId=another.account.id;
  const proofA=(await f.req(`/api/accounts/${anotherId}/challenge`,{},f.a)).body,proofB=(await f.req(`/api/accounts/${anotherId}/challenge`,{},f.b)).body;
  assert.equal((await f.req(`/api/accounts/${anotherId}/reveal`,{challengeId:proofA.id,captchaAnswer:'4826'},f.a)).status,200);
  assert.equal((await f.req(`/api/accounts/${anotherId}/reveal`,{challengeId:proofB.id,captchaAnswer:'4826'},f.b)).body.errorCode,'ACCOUNT_BUSY');
});

test('checkout reserves three minutes; paid use lasts thirty minutes; late callbacks queue rather than evict another user',async t=>{
  const f=await fixture(t);await f.start();await f.login();await f.configure();const {account}=await f.add(1,{amount:'2.10'}),id=account.id;
  const first=(await f.req('/api/payments/orders',{accountId:id,method:'alipay'})).body;const reserved=first.reservedUntil;assert.equal(reserved,f.time+180000);
  f.advance(1000);assert.equal((await f.req('/api/payments/orders',{accountId:id,method:'alipay'})).body.reservedUntil,reserved);
  assert.equal((await f.req('/api/payments/orders',{accountId:id,method:'alipay'},f.b)).body.errorCode,'ACCOUNT_BUSY');
  f.advance(180000);assert.equal((await f.req('/api/catalog',undefined,f.b)).body.accounts[0].busy,false);
  const second=(await f.req('/api/payments/orders',{accountId:id,method:'alipay'},f.b)).body;assert.equal((await f.callback(second,'buyer-b')).status,200);const bUntil=f.time+1800000;
  assert.equal((await f.callback(first,'late-buyer-a')).status,200);assert.equal((await f.req('/api/payments/orders/'+first.orderId)).body.waiting,true);
  assert.equal((await f.req('/api/payments/orders/'+second.orderId,undefined,f.b)).body.paidUntil,bUntil);
  f.advance(1800000);const activated=(await f.req('/api/payments/orders/'+first.orderId)).body;assert.equal(activated.paidUntil,f.time+1800000);assert.equal(activated.waiting,false);
  assert.equal((await f.reveal(id)).status,200);const until=activated.paidUntil;f.advance(3000);await f.callback(first,'late-buyer-a');assert.equal((await f.req('/api/payments/orders/'+first.orderId)).body.paidUntil,until);
  await f.req(`/api/admin/accounts/${id}/release`,{},f.admin);assert.equal((await f.reveal(id)).status,402);assert.equal((await f.req('/api/catalog',undefined,f.b)).body.accounts[0].busy,false);
});

test('upgrading the legacy account schema preserves the existing default amount and all credentials',async t=>{
  const f=await fixture(t);const db=new DatabaseSync(path.join(f.dataDir,'accounts.sqlite'));
  db.exec("CREATE TABLE accounts (id TEXT PRIMARY KEY,name TEXT NOT NULL,apple_id TEXT NOT NULL,phone TEXT UNIQUE,note TEXT NOT NULL DEFAULT '',secret TEXT NOT NULL,viewer_hash TEXT UNIQUE,enabled INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL);CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
  db.prepare('INSERT INTO settings VALUES (?,?)').run('epay',JSON.stringify({enabled:false,amountCents:789,methods:['alipay'],gateway:'',merchantId:'',keyEnc:''}));
  db.prepare('INSERT INTO accounts(id,name,apple_id,phone,secret,viewer_hash,created_at) VALUES (?,?,?,?,?,?,?)').run('a'.repeat(32),'原账号','old@example.test','+8613800000001','unchanged-upload-secret','old-viewer-hash',f.time);db.close();
  await f.start();await f.login();const account=(await f.req('/api/admin/accounts',undefined,f.admin)).body.accounts[0];assert.equal(account.amount,'7.89');assert.equal(account.appleId,'old@example.test');assert.equal(account.isFree,false);assert.equal(account.description,'');
});
