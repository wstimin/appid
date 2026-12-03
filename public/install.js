const field=id=>document.getElementById(id);
field('site-origin').value=location.origin;
async function waitForHome(){
  for(let attempt=0;attempt<30;attempt++) {
    try{const response=await fetch('/healthz',{cache:'no-store',signal:AbortSignal.timeout(2000)});const state=await response.json();if(state.ok&&!state.needsInstall){location.replace('/');return;}}catch{}
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
  field('install-progress').textContent='安装配置已保存。若网站还未启动，请在面板重启项目，再点击进入首页。';
}
async function check(){
  try{
    const response=await fetch('/api/install/status',{cache:'no-store'}),status=await response.json();
    if(!response.ok)throw new Error(status.error||'无法检查环境');
    field('install-version').textContent='shiye专属id v'+status.version;
    const secure=location.protocol==='https:'||['localhost','127.0.0.1','[::1]'].includes(location.hostname);
    field('install-checks').textContent=!status.ready?'数据目录不可写，请在面板中调整项目目录权限。':!secure?'请绑定域名并启用 HTTPS，然后重新访问安装页面。':`环境就绪 · Node.js ${status.node} · 数据目录可写`;
    field('install-checks').classList.toggle('failed',!status.ready||!secure);field('install-submit').disabled=!status.ready||!secure;
  }catch(error){field('install-checks').textContent=error.message;field('install-checks').classList.add('failed');}
}
field('install-form').addEventListener('submit',async event=>{
  event.preventDefault();field('install-error').textContent='';
  if(field('admin-password').value!==field('confirm-password').value){field('install-error').textContent='两次输入的密码不一致';return;}
  const button=field('install-submit');button.disabled=true;button.textContent='正在安装…';
  try{
    const response=await fetch('/api/install',{method:'POST',headers:{'Content-Type':'application/json','X-App-Request':'1'},body:JSON.stringify({installKey:field('install-key').value,origin:field('site-origin').value,username:field('admin-username').value,password:field('admin-password').value,confirmPassword:field('confirm-password').value})});
    const result=await response.json();if(!response.ok)throw new Error(result.error||'安装未完成');
    for(const id of ['install-key','admin-password','confirm-password'])field(id).value='';
    field('setup-view').hidden=true;field('install-success').hidden=false;waitForHome();
  }catch(error){field('install-error').textContent=error.message;button.disabled=false;button.textContent='完成安装，进入首页';}
});
check();
