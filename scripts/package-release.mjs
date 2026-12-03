import { readFileSync, readdirSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseFiles, packRelease, unpackRelease } from '../release-format.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const names=[...releaseFiles];
function walk(dir) { for(const name of readdirSync(path.join(root,dir))) { const rel=dir+'/'+name,stat=lstatSync(path.join(root,rel)); if(stat.isSymbolicLink()) throw new Error('禁止打包符号链接'); if(stat.isDirectory()) walk(rel); else names.push(rel); } }
walk('public');walk('test');
const version=JSON.parse(readFileSync(path.join(root,'package.json'),'utf8')).version;
const bytes=packRelease(new Map(names.map(name=>[name,readFileSync(path.join(root,name))]))); unpackRelease(bytes,version);
const filename=`appid-v${version}.tar.gz`,out=path.join(root,'dist');mkdirSync(out,{recursive:true});
writeFileSync(path.join(out,filename),bytes);writeFileSync(path.join(out,filename+'.sha256'),`${createHash('sha256').update(bytes).digest('hex')}  ${filename}\n`);
console.log(`发布包已生成：dist/${filename}（${bytes.length} bytes）`);
