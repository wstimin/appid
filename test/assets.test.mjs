import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,mkdirSync,rmSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {createApp} from '../server.mjs';

test('versioned assets cache and compress; HTML/credentials remain private and bootstrap only masked accounts',async t=>{
  const qa=path.resolve('.qa');mkdirSync(qa,{recursive:true});const dataDir=mkdtempSync(path.join(qa,'assets-test-'));const origin='https://assets.example',password='Admin123';
  const {server}=createApp({origin,password,encryptionKey:'e1'.repeat(32),dataDir});server.listen(0,'127.0.0.1');await once(server,'listening');const base=`http://127.0.0.1:${server.address().port}`,version=JSON.parse(readFileSync('package.json')).version;
  t.after(async()=>{const done=once(server,'close');server.close();server.closeAllConnections();await done;assert.equal(path.dirname(dataDir),qa);rmSync(dataDir,{recursive:true,force:true});});
  const post=(url,data,Cookie)=>fetch(base+url,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-App-Request':'1',...(Cookie?{Cookie}:{})},body:JSON.stringify(data)});
  const login=await post('/api/login',{username:'admin',password,loginPath:'/admin'}),cookie=login.headers.get('set-cookie').split(';')[0];
  const maliciousName='测试</script><img src=x onerror=alert(1)>';
  const added=await(await post('/api/admin/accounts',{name:maliciousName,appleId:'private@example.test',phone:'+8613812345678',accountPassword:'never-show-this',listed:true},cookie)).json();
  const home=await fetch(base+'/'),html=await home.text();assert.equal(home.headers.get('cache-control'),'no-store');assert.match(html,/shiye专属id/);assert.ok(!html.includes('href="/admin"'));
  const bootstrap=JSON.parse(html.match(/<script id="initial-catalog" type="application\/json">([^]*?)<\/script>/)[1]);assert.equal(bootstrap.accounts[0].name,maliciousName);assert.ok(!html.includes(maliciousName));
  for(const secret of ['private@example.test','never-show-this',added.shareUrl.split('#')[1]])assert.ok(!html.includes(secret));
  for(const asset of ['/app.js','/style.css','/accounts.css','/couple-cats.webp']){
    const response=await fetch(base+asset+`?v=${version}`);assert.equal(response.status,200);assert.match(response.headers.get('cache-control'),/immutable/);assert.ok(response.headers.get('etag'));
    const cached=await fetch(base+asset+`?v=${version}`,{headers:{'If-None-Match':response.headers.get('etag')}});assert.equal(cached.status,304);assert.equal(await cached.text(),'');
  }
  const script=await fetch(base+'/app.js',{headers:{'Accept-Encoding':'gzip'}});assert.equal(script.headers.get('content-encoding'),'gzip');assert.match(await script.text(),/openAccount/);
  const raw=await fetch(base+'/app.js',{headers:{'Accept-Encoding':'gzip;q=0'}});assert.equal(raw.headers.get('content-encoding'),null);
  assert.equal((await fetch(base+'/api/catalog')).headers.get('cache-control'),'no-store');
  await post('/api/admin/commerce/gate',{enabled:true,password:'visit-password'},cookie);
  const gateHtml=await(await fetch(base+'/')).text();assert.ok(!gateHtml.includes('initial-catalog'));assert.ok(!gateHtml.includes('href="/admin"'));assert.ok(!gateHtml.includes('a***@'));
});
