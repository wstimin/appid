import { gzipSync, gunzipSync } from 'node:zlib';

export const releaseFiles = ['package.json','server.mjs','captcha.mjs','updater.mjs','launcher.mjs','release-format.mjs','setup.mjs','start.cmd','.env.example','.gitignore','.gitattributes','.dockerignore','Dockerfile','compose.yaml','Caddyfile','README.md','scripts/package-release.mjs'];
export const validVersion = value => typeof value === 'string' && /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.test(value);
export const newer = (a,b) => { const x=a.split('.').map(Number),y=b.split('.').map(Number); for(let i=0;i<3;i++) if(x[i]!==y[i]) return x[i]>y[i]; return false; };
export const allowedFile = name => releaseFiles.includes(name) || /^(public|test)\/[a-zA-Z0-9_./-]+$/.test(name) && !name.split('/').some(p=>!p || p==='.' || p==='..' || p.startsWith('.'));

export function packRelease(files) {
  const chunks=[];
  for(const [name,bytes] of files) {
    if(!allowedFile(name) || Buffer.byteLength(name)>99) throw new Error('发布包文件名无效');
    const header=Buffer.alloc(512); header.write(name); header.write('0000644\0',100); header.write('0000000\0',108); header.write('0000000\0',116);
    header.write(bytes.length.toString(8).padStart(11,'0')+'\0',124); header.write('00000000000\0',136); header.fill(32,148,156); header[156]=48; header.write('ustar\0',257); header.write('00',263);
    header.write([...header].reduce((a,b)=>a+b,0).toString(8).padStart(6,'0')+'\0 ',148);
    chunks.push(header,bytes,Buffer.alloc((512-bytes.length%512)%512));
  }
  return gzipSync(Buffer.concat([...chunks,Buffer.alloc(1024)]));
}

export function unpackRelease(archive, expectedVersion) {
  const tar=gunzipSync(archive,{maxOutputLength:64*1024*1024}),files=new Map();
  let offset=0;
  while(offset+512<=tar.length) {
    const h=tar.subarray(offset,offset+512); offset+=512;
    if(h.every(b=>b===0)) break;
    const str=(start,size)=>h.subarray(start,start+size).toString('utf8').replace(/\0.*$/s,'');
    const expected=parseInt(str(148,8).trim(),8),sum=[...h].reduce((n,b,i)=>n+(i>=148&&i<156?32:b),0);
    const name=str(0,100),sizeText=str(124,12).trim();
    if(sum!==expected || !/^[0-7]+$/.test(sizeText) || !allowedFile(name) || str(345,155) || ![0,48].includes(h[156]) || files.has(name) || files.size>=512) throw new Error('更新包包含不允许的文件或格式');
    const size=parseInt(sizeText,8); if(size>20*1024*1024 || offset+size>tar.length) throw new Error('更新包损坏或过大');
    files.set(name,Buffer.from(tar.subarray(offset,offset+size))); offset+=Math.ceil(size/512)*512;
  }
  for(const name of ['package.json','server.mjs','updater.mjs','launcher.mjs','release-format.mjs','captcha.mjs','public/app.js','public/admin.html','public/index.html','public/take.html','public/style.css','public/home.css']) if(!files.has(name)) throw new Error('更新包缺少必要文件');
  const pkg=JSON.parse(files.get('package.json').toString());
  if(pkg.name!=='apple-code-desk' || pkg.version!==expectedVersion || Object.keys(pkg.dependencies||{}).length) throw new Error('更新包版本或依赖不符合要求');
  return files;
}
