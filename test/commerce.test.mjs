import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync,mkdtempSync,rmSync,readFileSync } from 'node:fs';
import path from 'node:path';
import { createApp,epaySign,moneyCents } from '../server.mjs';
import { createCaptcha } from '../captcha.mjs';

test('payment amount and V1 signing use exact cents and canonical sorted parameters',()=>{
  assert.equal(moneyCents('1.01'),101);assert.equal(moneyCents('0.1'),10);assert.equal(moneyCents('10000.00'),1000000);
  for(const value of ['1.001','-1','1e2',' 1','01.00',1,null])assert.throws(()=>moneyCents(value));
  assert.equal(epaySign({b:'2',a:'1',sign:'ignored',sign_type:'MD5',empty:''},'secret'),epaySign({a:'1',b:'2'},'secret'));
  assert.notEqual(epaySign({a:'中文&内容'},'secret'),epaySign({a:encodeURIComponent('中文&内容')},'secret'));
});

test('optional homepage password and paid account access are enforced end to end',async t=>{
  const qa=path.resolve('.qa');mkdirSync(qa,{recursive:true});const dataDir=mkdtempSync(path.join(qa,'code-desk-commerce-'));
  const origin='https://commerce.example',password='commerce-admin-password-1234',key='test-epay-merchant-key-1234567890';
  let server,base,time=Date.now(),adminCookie;
  const visitor={},other={};
  const start=async()=>{({server}=createApp({origin,password,encryptionKey:'a7'.repeat(32),dataDir,now:()=>time,captchaFactory:()=>createCaptcha('4826')}));server.listen(0,'127.0.0.1');await once(server,'listening');base=`http://127.0.0.1:${server.address().port}`;};
  const stop=async()=>{if(server?.listening){const done=once(server,'close');server.close();server.closeAllConnections();await done;}};
  t.after(async()=>{await stop();assert.equal(path.dirname(dataDir),qa);assert.match(path.basename(dataDir),/^code-desk-commerce-/);rmSync(dataDir,{recursive:true,force:true});});
  async function request(url,data,{admin=false,jar=visitor,headers={},token,raw=false,method=data===undefined?'GET':'POST',redirect='follow'}={}){
    const cookie=admin?adminCookie:Object.entries(jar).map(([k,v])=>`${k}=${v}`).join('; ');
    const response=await fetch(base+url,{method,redirect,headers:{...(cookie?{Cookie:cookie}:{}),...(data===undefined?{}:{Origin:origin,'X-App-Request':'1','Content-Type':'application/json'}),...(token?{Authorization:`Bearer ${token}`} :{}),...headers},body:data===undefined?undefined:JSON.stringify(data)});
    if(!admin)for(const item of response.headers.getSetCookie()){const pair=item.split(';')[0],split=pair.indexOf('=');jar[pair.slice(0,split)]=pair.slice(split+1);}
    return {status:response.status,body:raw?await response.text():await response.json(),response};
  }
  const login=async()=>{const r=await request('/api/login',{username:'admin',password,loginPath:'/admin'},{jar:{}});assert.equal(r.status,200);adminCookie=r.response.headers.get('set-cookie').split(';')[0];};
  const configure=(kind,data)=>request('/api/admin/commerce/'+kind,data,{admin:true});
  const proof=async id=>(await request(`/api/accounts/${id}/challenge`,{})).body;
  const reveal=async id=>request(`/api/accounts/${id}/reveal`,{challengeId:(await proof(id)).id,captchaAnswer:'4826'});
  await start();await login();
  const a=(await request('/api/admin/accounts',{name:'香港共享账号',appleId:'private.hk@example.test',phone:'+85251234567',accountPassword:'private-account-password',listed:true},{admin:true})).body;
  const b=(await request('/api/admin/accounts',{name:'美国共享账号',appleId:'private.us@example.test',phone:'+12025550123',accountPassword:'another-password',listed:true},{admin:true})).body;
  const id=a.account.id,second=b.account.id,privateToken=a.shareUrl.split('#')[1];
  let grant,order,notify,paidUntil;
  await t.test('both features default off, free captcha works, settings require admin and CSRF',async()=>{
    assert.equal((await request('/api/admin/commerce')).status,401);
    const config=(await request('/api/admin/commerce',undefined,{admin:true})).body;assert.equal(config.gate.enabled,false);assert.equal(config.payment.enabled,false);
  });
  await t.test('disabled features preserve direct image verification and reject cross-origin configuration',async()=>{
    assert.equal((await request('/api/admin/commerce/payment',{enabled:true},{admin:true,headers:{Origin:'https://bad.example'}})).status,403);
    const config=(await request('/api/admin/commerce',undefined,{admin:true})).body;assert.equal(config.gate.enabled,false);assert.equal(config.payment.enabled,false);
    await request('/api/catalog');const result=await reveal(id);assert.equal(result.status,200);grant=result.body.token;
  });
  await t.test('gate protects HTML, catalog, challenge, reveal and old private links without blocking admin',async()=>{
    assert.equal((await configure('gate',{enabled:true,password:'visitor-secret'})).status,200);
    const home=await request('/',undefined,{raw:true});assert.match(home.body,/data-page="gate"/);assert.ok(!home.body.includes('private.hk@example.test'));
    for(const route of ['/api/catalog',`/api/accounts/${id}/access`])assert.equal((await request(route)).status,403);
    assert.equal((await request(`/api/accounts/${id}/challenge`,{})).status,403);
    assert.equal((await request(`/api/accounts/${id}/reveal`,{challengeId:'x'.repeat(43),captchaAnswer:'4826'})).status,403);
    assert.equal((await request('/api/code',undefined,{token:privateToken})).status,403);
    assert.equal((await request('/admin',undefined,{raw:true})).status,200);
    assert.equal((await request('/api/portal/unlock',{password:'incorrect'})).status,403);
    const unlocked=await request('/api/portal/unlock',{password:'visitor-secret'});assert.equal(unlocked.status,200);assert.match(unlocked.response.headers.get('set-cookie'),/HttpOnly/);assert.match(unlocked.response.headers.get('set-cookie'),/SameSite=Lax/);
    assert.equal((await request('/api/catalog')).status,200);
    assert.equal((await request('/api/catalog',undefined,{jar:other})).status,403);
    assert.equal((await configure('gate',{enabled:true,password:'updated-secret'})).status,200);assert.equal((await request('/api/catalog')).status,403);
    assert.equal((await request('/api/portal/unlock',{password:'visitor-secret'})).status,403);assert.equal((await request('/api/portal/unlock',{password:'updated-secret'})).status,200);
    const bytes=readFileSync(path.join(dataDir,'accounts.sqlite'));for(const secret of ['visitor-secret','updated-secret'])assert.ok(!bytes.includes(Buffer.from(secret)));
  });
  await t.test('incomplete and unsafe payment settings are rejected; merchant key is encrypted and never returned',async()=>{
    assert.equal((await configure('payment',{enabled:true})).status,400);
    assert.equal((await configure('payment',{enabled:true,gateway:'javascript:alert(1)'})).status,400);
    assert.equal((await configure('payment',{enabled:true,gateway:'http://pay.example'})).status,400);
    const saved=await configure('payment',{enabled:true,gateway:'https://pay.example.test/',merchantId:'1001',key,amount:'1.23',methods:['alipay','wxpay']});assert.equal(saved.status,200);assert.equal(saved.body.payment.gateway,'https://pay.example.test/submit.php');assert.equal(saved.body.payment.unlockMinutes,30);
    assert.ok(!JSON.stringify(saved.body).includes(key));assert.ok(!readFileSync(path.join(dataDir,'accounts.sqlite')).includes(Buffer.from(key)));
    assert.equal((await request(`/api/admin/accounts/${id}/profile`,{amount:'1.23'},{admin:true})).status,200);
    assert.equal((await request(`/api/admin/accounts/${second}/profile`,{amount:'2.34'},{admin:true})).status,200);
    assert.equal((await request(`/api/accounts/${id}/challenge`,{})).status,402);assert.equal((await request('/api/code',undefined,{token:grant})).status,404);
    assert.equal((await request('/api/code',undefined,{token:privateToken})).status,402);
  });
  await t.test('price is server-owned, repeated checkout reuses an order, and only its browser can inspect it',async()=>{
    assert.equal((await request('/api/payments/orders',{accountId:{},method:'alipay'})).status,400);
    const created=await request('/api/payments/orders',{accountId:id,method:'alipay',amount:'0.01',paid:true});assert.equal(created.status,201);order=created.body;
    const params=Object.fromEntries(new URL(order.checkoutUrl).searchParams);assert.equal(params.money,'1.23');assert.equal(params.pid,'1001');assert.equal(params.sign,epaySign(params,key));assert.equal(params.notify_url,origin+'/api/payments/notify');assert.equal(params.return_url,origin+'/payment/return');assert.ok(!order.checkoutUrl.includes(key));
    assert.equal((await request('/api/payments/orders',{accountId:id,method:'alipay'})).body.orderId,order.orderId);
    await request('/api/portal/unlock',{password:'updated-secret'},{jar:other});await request('/api/catalog',undefined,{jar:other});assert.equal((await request('/api/payments/orders/'+order.orderId,undefined,{jar:other})).status,404);
    const returned=await request('/payment/return?out_trade_no='+order.orderId+'&trade_status=TRADE_SUCCESS',undefined,{raw:true,redirect:'manual'});assert.equal(returned.status,303);
    assert.equal((await request(`/api/accounts/${id}/challenge`,{})).status,402);
    assert.equal((await request('/api/payments/orders/'+order.orderId)).body.status,'pending');
    notify={pid:'1001',type:'alipay',out_trade_no:order.orderId,trade_no:'gateway-trade-001',name:'共享账号访问（30分钟）',money:'1.23',trade_status:'TRADE_SUCCESS',sign_type:'MD5',extra:'gateway extension'};
    assert.equal((await configure('payment',{enabled:true,key:'new-test-merchant-key-987654321',amount:'2.34'})).status,200);
  });
  const callback=async(input,{badSign=false}={})=>{const signed={...input,sign:badSign?'0'.repeat(32):epaySign(input,key)};return request('/api/payments/notify?'+new URLSearchParams(signed),undefined,{raw:true});};
  await t.test('forged signature, wrong merchant, wrong amount or method and unpaid status cannot unlock',async()=>{
    assert.equal((await callback(notify,{badSign:true})).status,400);
    for(const input of [{...notify,pid:'1002'},{...notify,money:'0.01'},{...notify,type:'wxpay'},{...notify,trade_status:'WAIT_BUYER_PAY'}])assert.equal((await callback(input)).status,400);
    const signed={...notify,sign:epaySign(notify,key)};assert.equal((await request('/api/payments/notify?'+new URLSearchParams(signed)+'&money=0.01',undefined,{raw:true})).status,400);
    assert.equal((await request(`/api/accounts/${id}/challenge`,{})).status,402);
  });
  await t.test('only valid asynchronous payment unlocks the selected account, repeat callbacks never extend 30 minutes',async()=>{
    const result=await callback(notify);assert.equal(result.status,200);assert.equal(result.body,'success');paidUntil=time+30*60000;
    const status=(await request('/api/payments/orders/'+order.orderId)).body;assert.equal(status.status,'paid');assert.equal(status.paidUntil,paidUntil);
    time+=1000;assert.equal((await callback(notify)).body,'success');assert.equal((await request('/api/payments/orders/'+order.orderId)).body.paidUntil,paidUntil);
    const unlocked=await reveal(id);assert.equal(unlocked.status,200);assert.equal(unlocked.body.accountPassword,'private-account-password');assert.equal(unlocked.body.paidUntil,paidUntil);grant=unlocked.body.token;
    assert.equal((await request(`/api/accounts/${second}/challenge`,{})).status,402);
    assert.equal((await request(`/api/accounts/${id}/challenge`,{},{jar:other})).status,402);
    assert.equal((await request('/api/payments/orders',{accountId:id,method:'alipay'})).body.alreadyPaid,true);
    assert.equal((await request('/api/code',undefined,{token:grant})).status,200);
    const next=(await request('/api/payments/orders',{accountId:second,method:'alipay'})).body;
    const reused={...notify,out_trade_no:next.orderId,money:'2.34'};reused.sign=epaySign(reused,'new-test-merchant-key-987654321');
    assert.equal((await request('/api/payments/notify?'+new URLSearchParams(reused),undefined,{raw:true})).status,400);
  });
  await t.test('payment and password settings, orders and browser unlock survive restart',async()=>{
    await stop();await start();await login();
    assert.equal((await request('/api/catalog')).status,200);const access=(await request(`/api/accounts/${id}/access`)).body;assert.equal(access.paymentRequired,false);assert.equal(access.paidUntil,paidUntil);
    const config=(await request('/api/admin/commerce',undefined,{admin:true})).body;assert.equal(config.gate.enabled,true);assert.equal(config.payment.enabled,true);assert.equal(config.payment.hasKey,true);
    const unlocked=await reveal(id);assert.equal(unlocked.status,200);grant=unlocked.body.token;
  });
  await t.test('thirty-minute expiry blocks code and credentials; repeating notifications cannot renew access',async()=>{
    time=paidUntil;assert.equal((await request(`/api/accounts/${id}/challenge`,{})).status,402);assert.equal((await request('/api/code',undefined,{token:privateToken})).status,402);
    assert.equal((await callback(notify)).body,'success');assert.equal((await request('/api/payments/orders/'+order.orderId)).body.paidUntil,paidUntil);assert.equal((await request(`/api/accounts/${id}/access`)).body.paymentRequired,true);
  });
  await t.test('turning payment off restores free captcha, and turning gate off restores the public homepage',async()=>{
    assert.equal((await configure('payment',{enabled:false})).status,200);assert.equal((await reveal(id)).status,200);
    assert.equal((await configure('gate',{enabled:false})).status,200);assert.equal((await request('/api/catalog',undefined,{jar:{}})).status,200);assert.match((await request('/',undefined,{raw:true,jar:{}})).body,/data-page="home"/);
  });
});

test('homepage password guesses are rate limited',async t=>{
  const qa=path.resolve('.qa');mkdirSync(qa,{recursive:true});const dataDir=mkdtempSync(path.join(qa,'code-desk-gate-limit-'));const origin='https://limit.example';
  const {server}=createApp({origin,password:'password-limit-admin-1234',encryptionKey:'e3'.repeat(32),dataDir});server.listen(0,'127.0.0.1');await once(server,'listening');const base=`http://127.0.0.1:${server.address().port}`;
  t.after(async()=>{const done=once(server,'close');server.close();server.closeAllConnections();await done;assert.equal(path.dirname(dataDir),qa);rmSync(dataDir,{recursive:true,force:true});});
  const post=(url,data,Cookie)=>fetch(base+url,{method:'POST',headers:{Origin:origin,'X-App-Request':'1','Content-Type':'application/json',...(Cookie?{Cookie}: {})},body:JSON.stringify(data)});
  const login=await post('/api/login',{username:'admin',loginPath:'/admin',password:'password-limit-admin-1234'});const Cookie=login.headers.get('set-cookie').split(';')[0];await post('/api/admin/commerce/gate',{enabled:true,password:'correct-test-password'},Cookie);
  for(let i=0;i<12;i++)assert.equal((await post('/api/portal/unlock',{password:'correct-test-password'})).status,200);
  let response;for(let i=0;i<11;i++)response=await post('/api/portal/unlock',{password:'incorrect'});assert.equal(response.status,429);
});
