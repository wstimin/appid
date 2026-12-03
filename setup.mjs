import { randomBytes } from 'node:crypto';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';

if (existsSync('.env')) {
  let config = readFileSync('.env', 'utf8');
  if (!/^DATA_ENCRYPTION_KEY=/m.test(config)) config += `\nDATA_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}\n`;
  else if (/^DATA_ENCRYPTION_KEY=\s*$/m.test(config)) config = config.replace(/^DATA_ENCRYPTION_KEY=\s*$/m, `DATA_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}`);
  writeFileSync('.env', config, { mode: 0o600 });
  console.log('已有配置已保留；缺少的密码加密密钥已补充。');
} else {
  const password = randomBytes(18).toString('base64url');
  writeFileSync('.env', `HOST=127.0.0.1\nPORT=3080\nAPP_ORIGIN=http://localhost:3080\nADMIN_PASSWORD=${password}\nDATA_DIR=./data\nDATA_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
  console.log('已生成 .env。管理员密码保存在 ADMIN_PASSWORD 一行，请在本机查看。运行 npm start 启动网站。');
}
