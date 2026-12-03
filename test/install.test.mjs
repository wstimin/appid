import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync,mkdtempSync,readFileSync,writeFileSync,existsSync,rmSync,readdirSync } from 'node:fs';
import { fork } from 'node:child_process';
import path from 'node:path';
import { createInstallServer,runtimeConfig } from '../setup.mjs';
import { createApp } from '../server.mjs';
import { releaseFiles } from '../release-format.mjs';

const qa=path.resolve('.qa');mkdirSync(qa,{recursive:true});
function temp(){return mkdtempSync(path.join(qa,'install-test-'));}
function remove(dir){assert.equal(path.dirname(dir),qa);assert.match(path.basename(dir),/^install-test-/);rmSync(dir,{recursive:true,force:true});}
async function close(server){if(server.listening){const done=once(server,'close');server.close();server.closeAllConnections();await done;}}

test('web installation checks ownership and origin, persists once, then boots the existing app',async t=>{
  const dataDir=temp();let called=0;const {server}=createInstallServer({dataDir,onInstalled:()=>called++,version:'1.4.0'});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(async()=>{await close(server);remove(dataDir);});const base=`http://127.0.0.1:${server.address().port}`;
  const installKey=readFileSync(path.join(dataDir,'install-key.txt'),'utf8');
  const info={installKey,origin:base,username:'owner',password:'test-web-admin-password',confirmPassword:'test-web-admin-password'};
  const post=(input,headers={})=>fetch(base+'/api/install',{method:'POST',headers:{Origin:base,'X-App-Request':'1','Content-Type':'application/json',...headers},body:JSON.stringify(input)});
  assert.equal(runtimeConfig(dataDir,{}),null);
  const redirect=await fetch(base+'/',{redirect:'manual'});assert.equal(redirect.status,302);assert.equal(redirect.headers.get('location'),'/install');
  for(const url of ['/install','/install.js','/install.css']){const response=await fetch(base+url);assert.equal(response.status,200);assert.ok(!(await response.text()).includes(installKey));}
  for(const url of ['/data/install-key.txt','/data/site-config.json','/.env','/api/admin/accounts'])assert.equal((await fetch(base+url)).status,404);
  assert.equal((await post(info,{Origin:'https://other.example'})).status,403);
  assert.equal((await post(info,{'X-App-Request':''})).status,403);
  assert.equal((await post({...info,installKey:'bad'})).status,403);
  for(const patch of [{origin:'https://another.example'},{username:'x'},{password:'short',confirmPassword:'short'},{confirmPassword:'not-matching'}])assert.equal((await post({...info,...patch})).status,400);
  assert.ok(!existsSync(path.join(dataDir,'site-config.json')));
  const results=await Promise.all([post(info),post({...info,username:'second-admin'})]);assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);assert.equal(called,1);
  const config=runtimeConfig(dataDir,{});assert.match(config.encryptionKey,/^[a-f0-9]{64}$/);assert.equal(config.origin,base);assert.equal(config.password,info.password);assert.ok(!existsSync(path.join(dataDir,'install-key.txt')));
  assert.equal((await post(info)).status,409);await close(server);
  const app=createApp(config).server;app.listen(0,'127.0.0.1');await once(app,'listening');t.after(()=>close(app));const appBase=`http://127.0.0.1:${app.address().port}`;
  assert.equal((await fetch(appBase+'/')).status,200);assert.equal((await fetch(appBase+'/install')).status,404);
  const login=await fetch(appBase+'/api/login',{method:'POST',headers:{Origin:base,'X-App-Request':'1','Content-Type':'application/json'},body:JSON.stringify({username:config.username,password:info.password,loginPath:'/admin'})});assert.equal(login.status,200);
  assert.deepEqual(runtimeConfig(dataDir,{ADMIN_PASSWORD:'wrong',DATA_ENCRYPTION_KEY:'wrong'}),config);await close(app);
});

test('missing or corrupt configuration never reopens installation over existing data; bad install codes are limited',async t=>{
  const dataDir=temp();t.after(()=>remove(dataDir));writeFileSync(path.join(dataDir,'accounts.sqlite'),'existing database');assert.throws(()=>runtimeConfig(dataDir,{}),/已有数据库/);
  writeFileSync(path.join(dataDir,'site-config.json'),'{}');assert.throws(()=>runtimeConfig(dataDir,{}),/安装配置不完整/);
  const legacy=temp();t.after(()=>remove(legacy));assert.equal(runtimeConfig(legacy,{ADMIN_PASSWORD:'long-enough-password',DATA_ENCRYPTION_KEY:'a1'.repeat(32),APP_ORIGIN:'https://legacy.example'}).origin,'https://legacy.example');
  const {server}=createInstallServer({dataDir:legacy});server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>close(server));const base=`http://127.0.0.1:${server.address().port}`;
  for(let i=0;i<11;i++){const response=await fetch(base+'/api/install',{method:'POST',headers:{Origin:base,'X-App-Request':'1','Content-Type':'application/json'},body:'{}'});assert.equal(response.status,i<10?403:429);}
  await close(server);
});

test('launcher needs no env file: redirects to wizard, starts homepage after install and retains login on restart',{skip:process.env.APP_UPDATE_VALIDATING==='1',timeout:30000},async t=>{
  const root=temp(),dataDir=path.join(root,'data');let child;
  const names=[...releaseFiles];for(const entry of readdirSync('public'))names.push('public/'+entry);
  for(const name of names){const target=path.join(root,name);mkdirSync(path.dirname(target),{recursive:true});writeFileSync(target,readFileSync(name));}
  const portServer=(await import('node:net')).createServer();portServer.listen(0,'127.0.0.1');await once(portServer,'listening');const port=portServer.address().port;await new Promise(resolve=>portServer.close(resolve));const origin=`http://localhost:${port}`;
  const env={...process.env,DATA_DIR:dataDir,PORT:String(port),HOST:'127.0.0.1'};for(const name of ['ADMIN_PASSWORD','ADMIN_USERNAME','DATA_ENCRYPTION_KEY','APP_ORIGIN','NODE_OPTIONS'])delete env[name];
  let output='';const start=()=>{child=fork(path.join(root,'launcher.mjs'),[],{cwd:root,execArgv:[],env,stdio:['ignore','pipe','pipe','ipc']});child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);};
  const stop=async()=>{if(child?.exitCode===null){const done=once(child,'close');child.send({type:'shutdown'});await done;}};
  t.after(async()=>{await stop();remove(root);});
  const wait=async predicate=>{for(let i=0;i<80;i++){try{const state=await(await fetch(origin+'/healthz',{signal:AbortSignal.timeout(500)})).json();if(predicate(state))return;}catch{}await new Promise(r=>setTimeout(r,100));}assert.fail(output);};
  start();await wait(s=>s.needsInstall);assert.ok(!existsSync(path.join(root,'.env')));
  const password='launcher-web-install-password',installKey=readFileSync(path.join(dataDir,'install-key.txt'),'utf8');
  const post=(url,data)=>fetch(origin+url,{method:'POST',headers:{Origin:origin,'X-App-Request':'1','Content-Type':'application/json'},body:JSON.stringify(data)});
  assert.equal((await post('/api/install',{installKey,origin,username:'webadmin',password,confirmPassword:password})).status,201);
  await wait(s=>s.ok&&!s.needsInstall);assert.equal((await fetch(origin+'/')).status,200);assert.equal((await fetch(origin+'/install')).status,404);
  assert.equal((await post('/api/login',{username:'webadmin',password,loginPath:'/admin'})).status,200);
  await stop();start();await wait(s=>s.ok&&!s.needsInstall);assert.equal((await post('/api/login',{username:'webadmin',password,loginPath:'/admin'})).status,200);
});
