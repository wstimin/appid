import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readState, writeState, restoreUpdate } from './updater.mjs';
import { loadLocalEnvironment } from './setup.mjs';

loadLocalEnvironment();
const root=path.dirname(fileURLToPath(import.meta.url)),dataDir=path.resolve(process.env.DATA_DIR||path.join(root,'data'));
let child,stopping=false,restartRequested=false,bootTimer,recovering=false;
const pending=()=>['installing','restarting'].includes(readState(dataDir).phase);
function spawn() {
  child=fork(path.join(root,'server.mjs'),[],{cwd:root,env:{...process.env,APP_UPDATE_MANAGED:'1'},stdio:['inherit','inherit','inherit','ipc']});
  bootTimer=setTimeout(()=>{ console.error('服务启动超时'); child.kill(); },30000); bootTimer.unref();
  child.on('message',message=>{
    if(message?.type==='ready') {
      clearTimeout(bootTimer);
      if(pending()) {
        const state=readState(dataDir);
        if(message.version!==state.targetVersion) { child.kill(); return; }
        writeState(dataDir,{...state,phase:'complete',progress:100,message:'更新完成',completedAt:Date.now()});
      }
    }
    if(message?.type==='restart:update') { restartRequested=true; child.kill('SIGTERM'); }
  });
  child.on('exit',code=>{
    clearTimeout(bootTimer); if(stopping) return;
    if(restartRequested) { restartRequested=false; spawn(); return; }
    if(pending()&&!recovering) {
      recovering=true;
      try { restoreUpdate(root,dataDir); spawn(); } catch(error) { console.error('自动恢复失败：',error.message); process.exitCode=1; }
      return;
    }
    process.exitCode=code||0;
  });
}
try { if(pending()) restoreUpdate(root,dataDir); spawn(); } catch(error) { console.error(error.message); process.exitCode=1; }
function stop(){stopping=true;clearTimeout(bootTimer);if(child?.exitCode===null){child.once('exit',()=>{if(process.connected)process.disconnect();});child.kill('SIGTERM');}else if(process.connected)process.disconnect();}
for(const signal of ['SIGINT','SIGTERM']) process.on(signal,stop);
if(process.send)process.on('message',message=>{if(message?.type==='shutdown')stop();});
