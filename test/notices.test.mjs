import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createApp } from '../server.mjs';

test('announcements require admin/CSRF, validate atomically, respect gate and survive restart', async t => {
  const qa=path.resolve('.qa');mkdirSync(qa,{recursive:true});const dataDir=mkdtempSync(path.join(qa,'notice-test-'));
  const origin='https://notices.example',password='notice-test-admin-password';let server,base;
  const start=async()=>{({server}=createApp({origin,password,encryptionKey:'d9'.repeat(32),dataDir}));server.listen(0,'127.0.0.1');await once(server,'listening');base=`http://127.0.0.1:${server.address().port}`;};
  const stop=async()=>{if(server?.listening){const done=once(server,'close');server.close();server.closeAllConnections();await done;}};
  t.after(async()=>{await stop();assert.equal(path.dirname(dataDir),qa);assert.match(path.basename(dataDir),/^notice-test-/);rmSync(dataDir,{recursive:true,force:true});});
  await start();
  const post=(url,data,headers={})=>fetch(base+url,{method:'POST',headers:{Origin:origin,'X-App-Request':'1','Content-Type':'application/json',...headers},body:JSON.stringify(data)});
  const get=async(url,headers={})=>fetch(base+url,{headers});
  const publicConfig=async()=>(await (await get('/api/catalog')).json()).notices;
  const defaults=await publicConfig();assert.equal(defaults.bannerEnabled,true);assert.equal(defaults.popupEnabled,true);assert.match(defaults.bannerText,/App Store/);assert.match(defaults.popupText,/系统设置/);assert.match(defaults.bannerText,/否则锁机概不负责/);assert.match(defaults.popupText,/否则锁机概不负责/);
  assert.equal((await get('/api/admin/notices')).status,401);
  assert.equal((await post('/api/admin/notices',defaults)).status,401);
  const login=await post('/api/login',{password,username:'admin',loginPath:'/admin'}),Cookie=login.headers.get('set-cookie').split(';')[0];
  const next={...defaults,bannerText:'第一行\r\n第二行',popupTitle:'仅限商店',popupText:'<img src=x onerror=alert(1)>\n这是纯文本公告。'};
  assert.equal((await post('/api/admin/notices',next,{Cookie,Origin:'https://other.example'})).status,403);
  const saved=await post('/api/admin/notices',next,{Cookie});assert.equal(saved.status,200);const value=await saved.json();
  assert.notEqual(value.revision,defaults.revision);assert.equal(value.bannerText,'第一行\n第二行');assert.equal(value.popupText,next.popupText);assert.deepEqual(await publicConfig(),value);
  // Failed writes must not change any field or revision.
  for(const patch of [{bannerEnabled:'true'},{popupEnabled:1},{popupTitle:' '},{popupTitle:'x'.repeat(81)},{bannerText:'x'.repeat(501)},{popupText:'x'.repeat(3001)},{popupText:'bad\u0000text'},{bannerText:''},{popupText:''}]){
    assert.equal((await post('/api/admin/notices',{...next,...patch},{Cookie})).status,400);assert.deepEqual(await publicConfig(),value);
  }
  for(const [bannerEnabled,popupEnabled]of [[false,true],[true,false],[false,false]]){
    const response=await post('/api/admin/notices',{...next,bannerEnabled,popupEnabled,bannerText:bannerEnabled?'横幅':'',popupText:popupEnabled?'公告':''},{Cookie});assert.equal(response.status,200);
    const actual=await publicConfig();assert.equal(actual.bannerEnabled,bannerEnabled);assert.equal(actual.popupEnabled,popupEnabled);
  }
  const last=await publicConfig();await stop();await start();assert.deepEqual(await publicConfig(),last);
  const login2=await post('/api/login',{password,username:'admin',loginPath:'/admin'}),adminCookie=login2.headers.get('set-cookie').split(';')[0];
  assert.deepEqual(await (await get('/api/admin/notices',{Cookie:adminCookie})).json(),last);
  assert.equal((await post('/api/admin/commerce/gate',{enabled:true,password:'notice-gate-password'},{Cookie:adminCookie})).status,200);
  const locked=await get('/api/catalog');assert.equal(locked.status,403);assert.ok(!(await locked.text()).includes(last.revision));
  const unlocked=await post('/api/portal/unlock',{password:'notice-gate-password'}),gateCookie=unlocked.headers.get('set-cookie').split(';')[0];
  assert.deepEqual((await (await get('/api/catalog',{Cookie:gateCookie})).json()).notices,last);
  for(const url of ['/notices.js','/take','/'])assert.equal((await get(url)).status,200);
});
