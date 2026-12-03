import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync,gunzipSync } from 'node:zlib';
import { mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync,readdirSync } from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { releaseFiles,packRelease,unpackRelease,newer } from '../release-format.mjs';
import { Updater,readState,restoreUpdate } from '../updater.mjs';
import { createApp } from '../server.mjs';

const qa=path.resolve('.qa');mkdirSync(qa,{recursive:true});
function temp(t){const root=mkdtempSync(path.join(qa,'code-desk-update-'));t.after(()=>{assert.equal(path.dirname(root),qa);assert.match(path.basename(root),/^code-desk-update-/);rmSync(root,{recursive:true,force:true});});return root;}
function files(version='1.2.0'){
  const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),names=[...releaseFiles];
  const walk=dir=>{for(const name of readdirSync(path.join(root,dir),{withFileTypes:true})){const rel=dir+'/'+name.name;if(name.isDirectory())walk(rel);else names.push(rel);}};walk('public');walk('test');
  const result=new Map(names.map(name=>[name,readFileSync(path.join(root,name))]));const pkg=JSON.parse(result.get('package.json'));pkg.version=version;result.set('package.json',Buffer.from(JSON.stringify(pkg)));return result;
}
function releaseFetcher(archive,version='1.2.0',checksum=createHash('sha256').update(archive).digest('hex')){
  const base=`https://github.com/wstimin/appid/releases/download/v${version}/appid-v${version}.tar.gz`;
  return async url=>url.startsWith('https://api.github.com/')?new Response(JSON.stringify([{tag_name:`v${version}`,body:'测试发布',assets:[{name:`appid-v${version}.tar.gz`,browser_download_url:base},{name:`appid-v${version}.tar.gz.sha256`,browser_download_url:base+'.sha256'}]}])):new Response(url.endsWith('.sha256')?checksum:archive);
}
test('release archive rejects traversal, links, duplicate paths, corruption and protected runtime files',()=>{
  const archive=packRelease(files());assert.ok(unpackRelease(archive,'1.2.0').has('public/admin.html'));assert.equal(newer('1.10.0','1.9.9'),true);
  for(const name of ['../escape.mjs','.env','data/accounts.sqlite','public/../data/secret','public/.hidden'])assert.throws(()=>packRelease(new Map([[name,Buffer.from('x')]])));
  assert.throws(()=>unpackRelease(archive,'1.3.0'));
  const mutate=(name,type)=>{const tar=gunzipSync(archive);tar.fill(0,0,100);tar.write(name);tar[156]=type;tar.fill(32,148,156);const sum=[...tar.subarray(0,512)].reduce((a,b)=>a+b,0);tar.write(sum.toString(8).padStart(6,'0')+'\0 ',148);return gzipSync(tar);};
  assert.throws(()=>unpackRelease(mutate('../outside',48),'1.2.0'));assert.throws(()=>unpackRelease(mutate('package.json',50),'1.2.0'));
  const tar=gunzipSync(archive);tar[0]^=1;assert.throws(()=>unpackRelease(gzipSync(tar),'1.2.0'));
  const original=gunzipSync(archive),size=parseInt(original.subarray(124,136).toString().replace(/\0.*$/s,'').trim(),8),first=original.subarray(0,512+Math.ceil(size/512)*512);assert.throws(()=>unpackRelease(gzipSync(Buffer.concat([first,original])),'1.2.0'));
  assert.throws(()=>unpackRelease(packRelease(new Map([...files(),['public/nope',Buffer.from('x')]])), '2.0.0'));
});

test('updater requires checked newer releases, verifies digest, backs up and restores source without touching env',async t=>{
  const root=temp(t),dataDir=path.join(root,'data');mkdirSync(dataDir);writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'apple-code-desk',version:'1.0.0'}));writeFileSync(path.join(root,'server.mjs'),'old source');writeFileSync(path.join(root,'.env'),'private-test-key');writeFileSync(path.join(dataDir,'accounts.sqlite'),'test database');
  const archive=packRelease(files()),fetcher=releaseFetcher(archive);let restarted=false,validated=false;
  const update=new Updater({root,dataDir,fetcher,validate:async()=>{validated=true;},backupDatabase:async target=>writeFileSync(target,'test database'),restart:async()=>{restarted=true;}});
  assert.throws(()=>update.start('1.2.0'));assert.equal((await update.check()).hasUpdate,true);assert.throws(()=>update.start('1.0.0'));
  update.start('1.2.0');assert.throws(()=>update.start('1.2.0'));await update.task;
  assert.equal(validated,true);assert.equal(restarted,true);assert.equal(readState(dataDir).phase,'restarting');assert.equal(JSON.parse(readFileSync(path.join(root,'package.json'))).version,'1.2.0');assert.equal(readFileSync(path.join(root,'.env'),'utf8'),'private-test-key');
  restoreUpdate(root,dataDir);assert.equal(readFileSync(path.join(root,'server.mjs'),'utf8'),'old source');assert.equal(JSON.parse(readFileSync(path.join(root,'package.json'))).version,'1.0.0');assert.ok(!existsSync(path.join(root,'updater.mjs')));assert.equal(readState(dataDir).phase,'failed');
  const bad=new Updater({root,dataDir,fetcher:releaseFetcher(archive,'1.2.0','0'.repeat(64)),validate:async()=>{throw new Error('must not reach validation');},backupDatabase:async()=>{},restart:async()=>{}});await bad.check();bad.start('1.2.0');await bad.task;assert.equal(bad.state.phase,'failed');assert.equal(readFileSync(path.join(root,'server.mjs'),'utf8'),'old source');
  const noRestart=new Updater({root,dataDir,fetcher,backupDatabase:async()=>{}});await noRestart.check();assert.throws(()=>noRestart.start('1.2.0'),/npm start/);
});

test('update APIs require admin session and matching origin',async t=>{
  const dataDir=temp({after:()=>{}}),origin='https://update.example';let checks=0,installs=0;
  const service={status:()=>({currentVersion:'1.0.0',job:{phase:'idle'}}),check:async()=>{checks++;return {ok:true};},start:()=>{installs++;return {job:{phase:'downloading'}};}};
  const {server}=createApp({origin,password:'test-admin-update-password',encryptionKey:'c3'.repeat(32),dataDir,updateService:service});server.listen(0,'127.0.0.1');await once(server,'listening');t.after(async()=>{const done=once(server,'close');server.close();server.closeAllConnections();await done;assert.equal(path.dirname(dataDir),qa);rmSync(dataDir,{recursive:true,force:true});});const base=`http://127.0.0.1:${server.address().port}`;
  const post=(url,data,Cookie,headers={})=>fetch(base+url,{method:'POST',headers:{Origin:origin,'X-App-Request':'1','Content-Type':'application/json',...(Cookie?{Cookie}:{}),...headers},body:JSON.stringify(data)});
  assert.equal((await fetch(base+'/api/admin/updates')).status,401);assert.equal((await post('/api/admin/updates/install',{})).status,401);
  const login=await post('/api/login',{username:'admin',loginPath:'/admin',password:'test-admin-update-password'});const Cookie=login.headers.get('set-cookie').split(';')[0];
  assert.equal((await post('/api/admin/updates/check',{},Cookie,{Origin:'https://evil.example'})).status,403);
  assert.equal((await post('/api/admin/updates/check',{},Cookie)).status,200);assert.equal(checks,1);
  assert.equal((await post('/api/admin/updates/install',{version:'1.2.0'},Cookie)).status,202);assert.equal(installs,1);
  assert.equal((await fetch(base+'/data/update-state.json')).status,404);
  service.locked=true;assert.equal((await fetch(base+'/api/payments/notify?out_trade_no=test')).status,503);service.locked=false;
});

test('managed updater restarts into the new version and rolls back when the new server cannot boot',{skip:process.env.APP_UPDATE_VALIDATING==='1',timeout:90000},async t=>{
  for(const broken of [false,true])await t.test(broken?'failed boot restores original version and database':'successful boot preserves accounts, theme and login suffix',async t=>{
    const root=temp({after:()=>{}}),dataDir=path.join(root,'data'),original=files('1.0.0');mkdirSync(dataDir);
    for(const [name,bytes]of original){const target=path.join(root,name);mkdirSync(path.dirname(target),{recursive:true});writeFileSync(target,bytes);}
    const next=files('1.2.0');if(broken)next.set('server.mjs',Buffer.from(next.get('server.mjs').toString().replace("const port = Number(process.env.PORT || 3080);","throw new Error('test boot failure'); const port = Number(process.env.PORT || 3080);")));
    const archive=packRelease(next);writeFileSync(path.join(root,'fixture.tar.gz'),archive);
    const custom=`new Updater({root,dataDir:path.resolve(process.env.DATA_DIR),backupDatabase:async target=>{ const {DatabaseSync,backup}=await import('node:sqlite');const source=new DatabaseSync(path.join(process.env.DATA_DIR,'accounts.sqlite'));try{await backup(source,target);}finally{source.close();}},restart:async()=>{setTimeout(()=>process.send({type:'restart:update'}),150);},fetcher:async url=>{const archive=readFileSync(path.join(root,'fixture.tar.gz'));const version='1.2.0',base='https://github.com/wstimin/appid/releases/download/v1.2.0/appid-v1.2.0.tar.gz';return new Response(url.startsWith('https://api.github.com/')?JSON.stringify([{tag_name:'v1.2.0',assets:[{name:'appid-v1.2.0.tar.gz',browser_download_url:base},{name:'appid-v1.2.0.tar.gz.sha256',browser_download_url:base+'.sha256'}]}]):url.endsWith('.sha256')?createHash('sha256').update(archive).digest('hex'):archive);}})`;
    const source=original.get('server.mjs').toString().replace('createApp(config)','createApp({...config,updateService: '+custom+'})');writeFileSync(path.join(root,'server.mjs'),source);
    const portServer=(await import('node:net')).createServer();portServer.listen(0,'127.0.0.1');await once(portServer,'listening');const port=portServer.address().port;await new Promise(resolve=>portServer.close(resolve));const origin=`http://localhost:${port}`;
    const childEnv={...process.env,DATA_DIR:dataDir,ADMIN_PASSWORD:'test-managed-password-1234',DATA_ENCRYPTION_KEY:'f4'.repeat(32),APP_ORIGIN:origin,PORT:String(port),HOST:'127.0.0.1'};
    const webConfig=JSON.stringify({format:1,origin,username:'admin',password:childEnv.ADMIN_PASSWORD,encryptionKey:childEnv.DATA_ENCRYPTION_KEY});
    if(!broken){writeFileSync(path.join(dataDir,'site-config.json'),webConfig);delete childEnv.ADMIN_PASSWORD;delete childEnv.DATA_ENCRYPTION_KEY;delete childEnv.APP_ORIGIN;}
    const child=fork(path.join(root,'launcher.mjs'),[],{cwd:root,execArgv:[],env:childEnv,stdio:['ignore','pipe','pipe','ipc']});let output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
    t.after(async()=>{if(child.exitCode===null){const done=once(child,'close');child.send({type:'shutdown'});await done;}assert.equal(path.dirname(root),qa);rmSync(root,{recursive:true,force:true});});
    const wait=async predicate=>{const until=Date.now()+60000;while(Date.now()<until){try{const health=await(await fetch(origin+'/healthz',{signal:AbortSignal.timeout(1000)})).json();if(predicate(health))return health;}catch{}await new Promise(r=>setTimeout(r,100));}assert.fail('server did not reach expected state: '+output.slice(-2000));};
    await wait(h=>h.version==='1.0.0');
    const post=(url,data,Cookie)=>fetch(origin+url,{method:'POST',headers:{Origin:origin,'X-App-Request':'1','Content-Type':'application/json',...(Cookie?{Cookie}: {})},body:JSON.stringify(data)});
    let login=await post('/api/login',{username:'admin',loginPath:'/admin',password:'test-managed-password-1234'}),cookie=login.headers.get('set-cookie').split(';')[0];
    await post('/api/admin/theme',{theme:'premium'},cookie);await post('/api/admin/accounts',{name:'kept account',appleId:'kept@example.test',phone:'+85251234567',accountPassword:'kept-password-1234',listed:true},cookie);
    assert.equal((await post('/api/admin/security',{username:'manager',adminPath:'/private-admin',currentPassword:'test-managed-password-1234',newPassword:'next-managed-password-5678'},cookie)).status,200);
    login=await post('/api/login',{username:'manager',loginPath:'/private-admin',password:'next-managed-password-5678'});cookie=login.headers.get('set-cookie').split(';')[0];
    assert.equal((await post('/api/admin/updates/check',{},cookie)).status,200);assert.equal((await post('/api/admin/updates/install',{version:'1.2.0'},cookie)).status,202);
    await wait(h=>broken?h.version==='1.0.0'&&h.update.phase==='failed':h.version==='1.2.0'&&h.update.phase==='complete');
    if(!broken){assert.equal(readFileSync(path.join(dataDir,'site-config.json'),'utf8'),webConfig);assert.equal(readFileSync(path.join(dataDir,'update-backups',readState(dataDir).id,'site-config.json'),'utf8'),webConfig);}
    assert.equal((await fetch(origin+'/admin')).status,404);assert.match(await(await fetch(origin+'/private-admin')).text(),/data-theme="premium"/);
    login=await post('/api/login',{username:'manager',loginPath:'/private-admin',password:'next-managed-password-5678'});assert.equal(login.status,200);cookie=login.headers.get('set-cookie').split(';')[0];
    const list=await(await fetch(origin+'/api/admin/accounts',{headers:{Cookie:cookie}})).json();assert.equal(list.accounts.length,1);assert.equal(list.accounts[0].appleId,'kept@example.test');
  });
});
