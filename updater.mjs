import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, renameSync, rmSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validVersion, newer, unpackRelease, allowedFile } from './release-format.mjs';

export const repository='wstimin/appid';
const run=promisify(execFile);
export const versionAt=root=>JSON.parse(readFileSync(path.join(root,'package.json'),'utf8')).version;
export const statePath=dataDir=>path.join(dataDir,'update-state.json');
export function readState(dataDir) { try { return JSON.parse(readFileSync(statePath(dataDir),'utf8')); } catch(error) { if(error.code==='ENOENT') return {phase:'idle',progress:0,message:'尚未执行更新'}; throw error; } }
export function writeState(dataDir,state) {
  const file=statePath(dataDir); writeFileSync(file+'.tmp',JSON.stringify(state),{mode:0o600}); renameSync(file+'.tmp',file);
}
function safeTarget(root,name) {
  if(!allowedFile(name)) throw new Error('文件路径无效');
  const target=path.resolve(root,name); if(!target.startsWith(path.resolve(root)+path.sep)) throw new Error('文件路径越界');
  let current=target;
  while(current!==path.resolve(root)) { if(existsSync(current)&&lstatSync(current).isSymbolicLink()) throw new Error('更新目录不能包含符号链接'); current=path.dirname(current); }
  return target;
}
export function restoreUpdate(root,dataDir,restoreDatabase=true) {
  const state=readState(dataDir),backup=path.join(dataDir,'update-backups',state.id||'');
  if(!/^[0-9a-f-]{36}$/.test(state.id||'')) throw new Error('更新备份记录无效');
  const manifest=JSON.parse(readFileSync(path.join(backup,'manifest.json'),'utf8'));
  for(const {name,existed} of manifest) {
    const target=safeTarget(root,name);
    if(existed) { mkdirSync(path.dirname(target),{recursive:true}); copyFileSync(path.join(backup,'source',name),target); }
    else if(existsSync(target)) rmSync(target);
  }
  if(restoreDatabase) copyFileSync(path.join(backup,'accounts.sqlite'),path.join(dataDir,'accounts.sqlite'));
  writeState(dataDir,{...state,phase:'failed',progress:0,message:'更新未能启动，已恢复更新前的代码和账号数据。'});
}

export class Updater {
  constructor({root,dataDir,backupDatabase,restart,fetcher=fetch,validate=async stage=>{
    const scripts=['server.mjs','updater.mjs','launcher.mjs','release-format.mjs','public/app.js'];
    for(const name of scripts) await run(process.execPath,['--check',path.join(stage,name)],{timeout:15000,windowsHide:true});
    const tests=(await (await import('node:fs/promises')).readdir(stage+'/test')).filter(n=>n.endsWith('.test.mjs')).map(n=>path.join(stage,'test',n));
    if(!tests.length) throw new Error('更新包没有测试文件');
    await run(process.execPath,['--test','--test-isolation=none',...tests],{cwd:stage,env:{...process.env,APP_UPDATE_VALIDATING:'1'},timeout:120000,maxBuffer:1024*1024,windowsHide:true});
  }}) {
    Object.assign(this,{root,dataDir,backupDatabase,restart,fetcher,validate}); this.currentVersion=versionAt(root); this.releases=[]; this.checkedAt=null; this.error=''; this.checking=null;
    this.state=readState(dataDir); this.busy=false; this.locked=false;
  }
  status() { return {currentVersion:this.currentVersion,releases:this.releases.filter(r=>newer(r.version,this.currentVersion)),latestVersion:this.releases.find(r=>newer(r.version,this.currentVersion))?.version||this.currentVersion,hasUpdate:this.releases.some(r=>newer(r.version,this.currentVersion)),checkedAt:this.checkedAt,checkError:this.error,canUpdate:Boolean(this.restart),job:this.busy?this.state:readState(this.dataDir)}; }
  async request(url,max=2*1024*1024,onProgress) {
    const response=await this.fetcher(url,{headers:{Accept:'application/vnd.github+json','User-Agent':'appid-updater'},signal:AbortSignal.timeout(60000)});
    if(!response.ok) throw new Error(response.status===404?'尚未发布可用版本':response.status===403||response.status===429?'GitHub 请求受限，请稍后重试':'无法连接版本服务器，请稍后重试');
    const size=Number(response.headers.get('content-length'))||0; if(size>max) throw new Error('下载内容超过大小限制');
    const chunks=[]; let received=0;
    for await(const chunk of response.body) { received+=chunk.length; if(received>max) throw new Error('下载内容超过大小限制'); chunks.push(chunk); onProgress?.(received,size); }
    return Buffer.concat(chunks);
  }
  async check() {
    if(this.checking) return this.checking;
    this.checking=(async()=>{
      try {
        const input=JSON.parse((await this.request(`https://api.github.com/repos/${repository}/releases?per_page=30`)).toString());
        if(!Array.isArray(input)) throw new Error('版本信息格式异常');
        this.releases=input.filter(r=>!r.draft&&!r.prerelease&&validVersion(r.tag_name?.replace(/^v/,''))).map(r=>({version:r.tag_name.replace(/^v/,''),notes:String(r.body||'').slice(0,4000),publishedAt:r.published_at,asset:r.assets?.find(a=>a.name===`appid-${r.tag_name}.tar.gz`)?.browser_download_url,checksum:r.assets?.find(a=>a.name===`appid-${r.tag_name}.tar.gz.sha256`)?.browser_download_url})).filter(r=>{
          const base=`https://github.com/${repository}/releases/download/v${r.version}/appid-v${r.version}.tar.gz`;
          return r.asset===base&&r.checksum===base+'.sha256';
        }).sort((a,b)=>newer(a.version,b.version)?-1:newer(b.version,a.version)?1:0);
        this.checkedAt=Date.now(); this.error='';
      } catch(error) { this.error=error.message; throw error; }
      finally { this.checking=null; }
      return this.status();
    })(); return this.checking;
  }
  start(version) {
    if(!this.restart) throw Object.assign(new Error('请使用 npm start 或新版 Docker 启动，以启用自动重启。'),{status:409});
    if(this.busy) throw Object.assign(new Error('正在更新，请等待当前更新完成'),{status:409});
    if(!validVersion(version)||!newer(version,this.currentVersion)||!this.releases.some(r=>r.version===version)) throw Object.assign(new Error('请先检查更新，再选择比当前版本新的已发布版本'),{status:400});
    this.busy=true; this.state={id:crypto.randomUUID(),phase:'downloading',progress:2,message:'正在下载更新包…',targetVersion:version,startedAt:Date.now()};
    this.task=this.install(this.releases.find(r=>r.version===version));
    return this.status();
  }
  step(phase,progress,message) { this.state={...this.state,phase,progress,message}; writeState(this.dataDir,this.state); }
  async install(release) {
    let changed=false;
    const backup=path.join(this.dataDir,'update-backups',this.state.id),stage=path.join(backup,'staging');
    try {
      mkdirSync(stage,{recursive:true,mode:0o700}); this.step('downloading',3,'正在下载并校验更新包…');
      const checksum=(await this.request(release.checksum,4096)).toString().trim().split(/\s+/)[0];
      if(!/^[a-f0-9]{64}$/.test(checksum)) throw new Error('更新包校验信息无效');
      const archive=await this.request(release.asset,20*1024*1024,(done,total)=>{
        const progress=total?Math.min(40,3+Math.floor(done/total*37)):15;
        if(progress!==this.state.progress) this.step('downloading',progress,'正在下载更新包…');
      });
      if(createHash('sha256').update(archive).digest('hex')!==checksum) throw new Error('更新包校验失败，已停止安装');
      this.step('validating',43,'正在检查文件和运行新版本测试…');
      const files=unpackRelease(archive,release.version);
      for(const [name,bytes] of files) { const target=safeTarget(stage,name); mkdirSync(path.dirname(target),{recursive:true}); writeFileSync(target,bytes); }
      await this.validate(stage);
      this.step('backing-up',60,'正在备份账号数据和当前程序…'); this.locked=true;
      await this.backupDatabase(path.join(backup,'accounts.sqlite'));
      if(existsSync(path.join(this.root,'.env'))) copyFileSync(path.join(this.root,'.env'),path.join(backup,'.env'));
      if(existsSync(path.join(this.dataDir,'site-config.json'))) copyFileSync(path.join(this.dataDir,'site-config.json'),path.join(backup,'site-config.json'));
      const manifest=[];
      for(const name of files.keys()) {
        const target=safeTarget(this.root,name),existed=existsSync(target); manifest.push({name,existed});
        if(existed) { const saved=path.join(backup,'source',name); mkdirSync(path.dirname(saved),{recursive:true}); copyFileSync(target,saved); }
      }
      writeFileSync(path.join(backup,'manifest.json'),JSON.stringify(manifest),{mode:0o600});
      this.step('installing',72,'正在安装新版本…'); changed=true;
      for(const [name,bytes] of files) { const target=safeTarget(this.root,name); mkdirSync(path.dirname(target),{recursive:true}); writeFileSync(target+'.update-tmp',bytes); renameSync(target+'.update-tmp',target); }
      this.step('restarting',90,'正在重启并检查新版本，完成后将自动刷新…');
      await this.restart();
    } catch(error) {
      if(changed) { try { restoreUpdate(this.root,this.dataDir,false); } catch { this.step('failed',0,'恢复失败，请停止服务并从 data/update-backups 中的备份恢复。'); this.busy=false; return; } }
      this.step('failed',0,changed?'更新失败，已恢复更新前的版本。':`更新未安装：${error.message}`);
      this.locked=false; this.busy=false;
    }
  }
}
