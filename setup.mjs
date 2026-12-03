import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { writeFileSync, existsSync, readFileSync, mkdirSync, linkSync, unlinkSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root=path.dirname(fileURLToPath(import.meta.url));
export function loadLocalEnvironment(directory=root) {
  if(existsSync(path.join(directory,'.env')))loadEnvFile(path.join(directory,'.env'));
}
export function runtimeConfig(dataDir,env=process.env) {
  const configPath=path.join(dataDir,'site-config.json');
  if(existsSync(configPath)) {
    let value;try{value=JSON.parse(readFileSync(configPath,'utf8'));}catch{throw new Error('安装配置无法读取，请恢复 data/site-config.json，不要重新安装。');}
    if(!value||value.format!==1||typeof value.origin!=='string'||typeof value.password!=='string'||value.password.length<8||! /^[a-f0-9]{64}$/i.test(value.encryptionKey||'')||! /^[\p{L}\p{N}_.@-]{3,64}$/u.test(value.username||''))throw new Error('安装配置不完整，请恢复 data/site-config.json，不要重新安装。');
    return {origin:value.origin,password:value.password,username:value.username,encryptionKey:value.encryptionKey,dataDir};
  }
  if(env.ADMIN_PASSWORD&&env.DATA_ENCRYPTION_KEY)return {origin:env.APP_ORIGIN||`http://localhost:${env.PORT||3080}`,password:env.ADMIN_PASSWORD,username:env.ADMIN_USERNAME||'admin',encryptionKey:env.DATA_ENCRYPTION_KEY,dataDir};
  if(existsSync(path.join(dataDir,'accounts.sqlite')))throw new Error('发现已有数据库但缺少完整配置。请恢复原 .env 或 data/site-config.json，不能重新安装或生成新密钥。');
  return null;
}

export function createInstallServer({dataDir,onInstalled=()=>{},version='unknown',now=Date.now}) {
  const configPath=path.join(dataDir,'site-config.json'),keyPath=path.join(dataDir,'install-key.txt');
  let installKey='',storageError=false,installed=false;
  try {
    mkdirSync(dataDir,{recursive:true,mode:0o700});
    if(!existsSync(keyPath))writeFileSync(keyPath,randomBytes(24).toString('hex'),{mode:0o600,flag:'wx'});
    installKey=readFileSync(keyPath,'utf8').trim();
    if(!/^[a-f0-9]{48}$/.test(installKey))throw new Error('Invalid install key');
    const probe=path.join(dataDir,`.write-check-${randomBytes(8).toString('hex')}`);writeFileSync(probe,'',{mode:0o600,flag:'wx'});unlinkSync(probe);
  } catch { storageError=true; }
  const attempts=new Map();
  const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
  const reject=(status,message)=>{throw Object.assign(new Error(message),{status});};
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try {
      const p=new URL(req.url,'http://localhost').pathname;
      if(installed||existsSync(configPath))return json(res,409,{error:'安装已经完成，不能重复安装，请刷新首页。'});
      if(p==='/healthz'&&req.method==='GET')return json(res,200,{ok:true,version,needsInstall:true});
      if(p==='/api/install/status'&&req.method==='GET')return json(res,200,{version,ready:!storageError,node:process.versions.node,storageWritable:!storageError});
      if(p==='/api/install'&&req.method==='POST') {
        if(storageError)reject(503,'数据目录无法写入，请在面板中给运行用户设置项目 data 目录的读写权限。');
        if(req.headers['x-app-request']!=='1'||!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))reject(403,'请通过安装向导提交');
        let origin;try{origin=new URL(req.headers.origin);}catch{reject(403,'请从网站安装页面提交');}
        if(origin.origin!==req.headers.origin||origin.host!==req.headers.host||origin.protocol!=='https:'&&!(origin.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(origin.hostname)))reject(403,'请使用绑定的 HTTPS 域名打开安装页，反向代理需保留 Host 请求头');
        const ip=req.socket.remoteAddress||'';
        for(const [key,value]of attempts)if(value.until<=now())attempts.delete(key);
        if((attempts.get(ip)?.count||0)>=10)reject(429,'安装码尝试次数过多，请 15 分钟后重试');
        let size=0,chunks=[];for await(const chunk of req){size+=chunk.length;if(size>8192)reject(413,'安装信息过长');chunks.push(chunk);}
        let input;try{input=JSON.parse(Buffer.concat(chunks).toString());}catch{reject(400,'安装信息格式不正确');}
        if(!input||typeof input!=='object'||Array.isArray(input))reject(400,'安装信息格式不正确');
        const supplied=Buffer.from(typeof input.installKey==='string'?input.installKey.trim():''),expected=Buffer.from(installKey);
        if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected)) {
          const current=attempts.get(ip)||{count:0,until:now()+15*60000};current.count++;attempts.set(ip,current);reject(403,'安装码不正确，请在面板文件管理中打开 data/install-key.txt 复制完整安装码');
        }
        if(input.origin!==origin.origin)reject(400,'站点地址必须与当前访问地址一致，请先用正式域名打开安装向导');
        if(typeof input.username!=='string'||! /^[\p{L}\p{N}_.@-]{3,64}$/u.test(input.username))reject(400,'管理员用户名需要 3–64 位文字、数字或 _ . @ -');
        if(typeof input.password!=='string'||input.password.length<8||input.password.length>256||/[\u0000-\u001f]/.test(input.password))reject(400,'管理员密码需要 8–256 个字符');
        if(input.password!==input.confirmPassword)reject(400,'两次输入的密码不一致');
        // Recheck after awaiting the body: another tab may have completed installation.
        if(installed||existsSync(configPath)||existsSync(path.join(dataDir,'accounts.sqlite')))reject(409,'已有安装配置或数据库，不能重复安装');
        const config={format:1,origin:origin.origin,username:input.username,password:input.password,encryptionKey:randomBytes(32).toString('hex')};
        const temp=path.join(dataDir,`.install-${randomBytes(12).toString('hex')}.tmp`);
        try {
          writeFileSync(temp,JSON.stringify(config,null,2)+'\n',{mode:0o600,flag:'wx'});
          // Atomic no-overwrite publication prevents concurrent installs replacing secrets.
          linkSync(temp,configPath);
        } finally {if(existsSync(temp))unlinkSync(temp);}
        installed=true;try{unlinkSync(keyPath);}catch{}
        res.once('finish',()=>onInstalled());return json(res,201,{ok:true,home:'/',admin:'/admin'});
      }
      const assets={'/install':'install.html','/install.js':'install.js','/style.css':'style.css','/install.css':'install.css','/favicon.svg':'favicon.svg','/couple-cats.png':'couple-cats.png','/couple-cats.webp':'couple-cats.webp'};
      if(req.method==='GET'&&assets[p]) {
        const file=assets[p],type={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp'}[path.extname(file)];
        res.writeHead(200,{'Content-Type':type});return res.end(readFileSync(path.join(root,'public',file)));
      }
      if(req.method==='GET'&&/^\/[a-zA-Z0-9_-]*$/.test(p)){res.writeHead(302,{Location:'/install'});return res.end();}
      return json(res,404,{error:'请先完成网站安装'});
    } catch(error){if(!res.headersSent)json(res,error.status||500,{error:error.status?error.message:'安装未能完成，请检查数据目录的写入权限或查看项目日志'});else res.end();}
  });
  server.requestTimeout=15000;server.headersTimeout=10000;
  return {server};
}

// Optional legacy CLI bootstrap; normal first-time setup now happens in the browser.
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const filename=path.join(root,'.env');
  if(existsSync(filename)) {
    let config=readFileSync(filename,'utf8');
    if(!/^DATA_ENCRYPTION_KEY=.+/m.test(config)) {
      if(existsSync(path.join(root,'data','accounts.sqlite')))throw new Error('已有数据库，请恢复原加密密钥，不要重新生成。');
      const key=randomBytes(32).toString('hex');config=/^DATA_ENCRYPTION_KEY=.*$/m.test(config)?config.replace(/^DATA_ENCRYPTION_KEY=.*$/m,`DATA_ENCRYPTION_KEY=${key}`):config+`\nDATA_ENCRYPTION_KEY=${key}\n`;
    }
    writeFileSync(filename,config,{mode:0o600});console.log('已有配置已保留。');
  } else {
    if(existsSync(path.join(root,'data','site-config.json'))||existsSync(path.join(root,'data','accounts.sqlite')))throw new Error('已有安装数据，请直接启动项目或恢复原配置。');
    writeFileSync(filename,`HOST=127.0.0.1\nPORT=3080\nAPP_ORIGIN=http://localhost:3080\nADMIN_PASSWORD=${randomBytes(18).toString('base64url')}\nDATA_DIR=./data\nDATA_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}\n`,{mode:0o600,flag:'wx'});
    console.log('已生成 .env。管理员密码保存在 ADMIN_PASSWORD 一行。');
  }
}
