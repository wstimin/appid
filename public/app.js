const $ = id => document.getElementById(id);
const assetVersion=encodeURIComponent(document.documentElement.dataset.version||'');
const icon = name => `<svg class="icon" aria-hidden="true"><use href="/icons.svg?v=${assetVersion}#${name}"></use></svg>`;
const codeDigits = value => [...(value || '——————')].map(digit => `<span>${esc(digit)}</span>`).join('');
const region = name => [['香港','HK'],['美国','US'],['日本','JP'],['新加坡','SG'],['英国','UK'],['台湾','TW']].find(([label]) => name.includes(label))?.[1] || 'ID';
const esc = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let toastTimer;
function toast(message) {
  $('toast').textContent = message; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
}
async function copy(text) {
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const field = document.createElement('textarea'); field.value = text; document.body.append(field); field.select();
      const ok = document.execCommand('copy'); field.remove(); if (!ok) throw new Error();
    }
    toast('已复制');
  } catch { toast('复制未完成，请长按内容手动复制'); }
}
async function api(url, { method = 'GET', data, token } = {}) {
  const headers = { 'X-App-Request': '1' };
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { method, headers, body: data === undefined ? undefined : JSON.stringify(data), cache: 'no-store', credentials: 'same-origin' });
  let result;
  try { result = await response.json(); } catch { throw new Error('服务返回异常，请稍后重试'); }
  if (!response.ok) throw Object.assign(new Error(result.error || '操作失败'), { status: response.status,errorCode:result.errorCode });
  return result;
}
const clock = value => new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
const remaining = (until,time=Date.now()) => {const seconds=Math.max(0,Math.ceil((until-time)/1000));return `${Math.floor(seconds/60)} 分 ${String(seconds%60).padStart(2,'0')} 秒`;};
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
document.querySelectorAll('[data-copy]').forEach(button => button.addEventListener('click', () => copy($(button.dataset.copy).value)));
document.querySelectorAll('dialog').forEach(dialog => dialog.addEventListener('close', () => {
  if (dialog.id === 'config-dialog') { $('hook-secret').value = ''; $('hook-url').value = ''; }
  if (dialog.id === 'share-dialog') $('share-url').value = '';
}));

if (document.body.dataset.page === 'admin') {
  let accounts = [], pendingAction, passwordAccount,profileAccount;
  try{const remembered=localStorage.getItem('desk-admin-name');if(remembered){$('username').value=remembered;$('remember-login').checked=true;}}catch{}
  function showLogin() {
    $('loading').hidden = true; $('admin-view').hidden = true; $('login-view').hidden = false;
    document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
  }
  function render() {
    $('stat-total').textContent = accounts.length;
    $('stat-enabled').textContent = accounts.filter(a => a.enabled).length;
    $('stat-recent').textContent = accounts.filter(a => a.listed).length;
    $('stat-hidden').textContent = accounts.filter(a => !a.listed).length;
    const term = $('search').value.trim().toLowerCase();
    const filtered = accounts.filter(a => [a.name, a.appleId, a.phone].some(x => x.toLowerCase().includes(term)) && (!$('filter-status').value || String(a.enabled) === $('filter-status').value) && (!$('filter-listing').value || String(a.listed) === $('filter-listing').value));
    if (!filtered.length) {
      $('account-list').innerHTML = accounts.length
        ? '<div class="empty"><span class="empty-symbol">⌕</span><h3>没有找到匹配的账号</h3><p>试试其他账号名称、Apple ID 或号码。</p></div>'
        : '<div class="empty"><span class="empty-symbol">▦</span><h3>添加你的第一个账号</h3><p>连接接收号码，生成专用链接，<br>朋友就可以在网页自行查看验证码。</p><button class="secondary" id="empty-add">添加账号</button></div>';
      $('empty-add')?.addEventListener('click', openCreate); return;
    }
    $('account-list').innerHTML = `<div class="table-scroll"><table><thead><tr><th>账号</th><th>接收号码</th><th>状态 / 占用</th><th>收费设置</th><th>首页展示</th><th>操作</th></tr></thead><tbody>${filtered.map(a => `<tr><td><strong>${esc(a.name)}</strong><small>${esc(a.appleId)}</small></td><td>${esc(a.phone)}</td><td><span class="state-badge ${a.enabled ? '' : 'disabled'}">${a.enabled ? a.usage?'使用中':'正常可用' : '已停用'}</span>${a.usage?`<small data-admin-until="${a.usage.until}">${a.usage.kind==='reserved'?'付款预留 · ':''}${remaining(a.usage.until)}</small>`:''}</td><td><span class="billing-label">${a.isFree?'免费':`¥${esc(a.amount)}`}</span><small>支付开启时生效</small></td><td><button class="toggle" role="switch" aria-checked="${a.listed}" aria-label="${esc(a.name)} 首页展示" data-action="listing" data-id="${a.id}"></button></td><td><div class="row-actions"><button class="text-button" data-action="profile" data-id="${a.id}">介绍与价格</button><button class="text-button" data-action="config" data-id="${a.id}">手机配置</button><button class="text-button" data-action="password" data-id="${a.id}">编辑密码</button><button class="text-button more-button" data-action="more" data-id="${a.id}" aria-label="${esc(a.name)} 更多操作">更多 ···</button></div></td></tr>`).join('')}</tbody></table></div>`;
  }
  async function load() {
    try {
      const result = await api('/api/admin/accounts'); accounts = result.accounts;
      $('loading').hidden = true; $('login-view').hidden = true; $('admin-view').hidden = false;
      $('list-error').textContent = ''; render(); return true;
    } catch (error) {
      if (error.status === 401) showLogin();
      else { $('loading').hidden = true; if ($('admin-view').hidden) { showLogin(); $('login-error').textContent = '连接服务失败，请刷新重试'; } else $('list-error').textContent = error.message; }
      return false;
    }
  }
  async function openCreate() { $('create-form').reset();$('new-profile-price-row').hidden=false; $('create-error').textContent = '';try{const settings=await api('/api/admin/commerce');$('new-profile-amount').value=settings.payment.amount;$('create-dialog').showModal();}catch(error){toast(error.message);} }
  function share(url) { $('share-url').value = url; $('share-dialog').showModal(); }
  function confirm(title, message, action) {
    $('confirm-title').textContent = title; $('confirm-body').textContent = message; $('confirm-error').textContent = '';
    pendingAction = action; $('confirm-dialog').showModal();
  }
  $('login-form').addEventListener('submit', async event => {
    event.preventDefault(); const button = event.submitter; button.disabled = true; $('login-error').textContent = '';
    try { await api('/api/login', { method: 'POST', data: { username:$('username').value,password: $('password').value,remember:$('remember-login').checked,loginPath:location.pathname } });try{if($('remember-login').checked)localStorage.setItem('desk-admin-name',$('username').value);else localStorage.removeItem('desk-admin-name');}catch{} $('password').value = ''; if(await load()) {renderUpdates(await api('/api/admin/updates'));checkUpdates(true);} }
    catch (error) { $('login-error').textContent = error.message; }
    finally { button.disabled = false; }
  });
  $('logout').addEventListener('click', async () => {
    try { await api('/api/admin/logout', { method: 'POST' }); showLogin(); }
    catch (error) { toast(error.message); }
  });
  $('add-account').addEventListener('click', openCreate);
  $('search').addEventListener('input', render);
  for (const id of ['filter-status', 'filter-listing']) $(id).addEventListener('change', render);
  $('nav-accounts').addEventListener('click', () => { $('search').value = ''; $('filter-status').value = ''; $('filter-listing').value = ''; render(); });
  for (const id of ['open-guide', 'guide-inline', 'nav-help']) $(id).addEventListener('click', () => $('guide-dialog').showModal());
  $('open-theme').addEventListener('click', async () => {
    $('theme-error').textContent = '';
    const form = $('theme-form');
    try {
      const result = await api('/api/admin/theme'); form.elements.theme.value = result.theme;
      $('theme-dialog').showModal();
    } catch (error) { toast(error.message); }
  });
  $('theme-form').addEventListener('submit', async event => {
    event.preventDefault(); const button = event.submitter; button.disabled = true; $('theme-error').textContent = '';
    try {
      const result = await api('/api/admin/theme', { method: 'POST', data: { theme: event.target.elements.theme.value } });
      document.querySelector('link[rel="icon"]').href = result.theme === 'premium' ? '/brand-blue.svg' : '/favicon.svg';
      document.documentElement.dataset.theme = result.theme; $('filter-status').value = ''; $('filter-listing').value = ''; render(); $('theme-dialog').close(); toast('主题已保存，所有页面刷新后同步生效');
    } catch (error) { $('theme-error').textContent = error.message; }
    finally { button.disabled = false; }
  });
  $('create-form').addEventListener('submit', async event => {
    event.preventDefault(); const button = event.submitter; button.disabled = true; $('create-error').textContent = '';
    try {
      const data = Object.fromEntries(new FormData(event.target)); data.listed = event.target.elements.listed.checked;
      data.isFree=data.billing==='free';delete data.billing;
      const result = await api('/api/admin/accounts', { method: 'POST', data });
      $('create-dialog').close(); await load(); share(result.shareUrl);
    } catch (error) { $('create-error').textContent = error.message; }
    finally { button.disabled = false; }
  });
  $('visit-share').addEventListener('click', () => window.open($('share-url').value, '_blank', 'noopener,noreferrer'));
  for(const prefix of ['new-profile','edit-profile'])$(prefix+'-billing').addEventListener('change',()=>{$(prefix+'-price-row').hidden=$(prefix+'-billing').value==='free';});
  $('profile-form').addEventListener('submit',async event=>{
    event.preventDefault();const button=event.submitter;button.disabled=true;$('profile-error').textContent='';
    try{const data=Object.fromEntries(new FormData(event.target));data.isFree=data.billing==='free';delete data.billing;await api(`/api/admin/accounts/${profileAccount}/profile`,{method:'POST',data});$('profile-dialog').close();await load();toast('账号介绍与价格已保存');}catch(error){$('profile-error').textContent=error.message;}finally{button.disabled=false;}
  });
  setInterval(()=>{if(!document.hidden&&!$('admin-view').hidden)load();},15000);
  setInterval(()=>{for(const el of document.querySelectorAll('[data-admin-until]'))el.textContent=remaining(Number(el.dataset.adminUntil));},1000);
  $('password-edit-form').addEventListener('submit', async event => {
    event.preventDefault(); const button = event.submitter; button.disabled = true; $('password-edit-error').textContent = '';
    try {
      await api(`/api/admin/accounts/${passwordAccount}/password`, { method: 'POST', data: { accountPassword: $('account-password-next').value } });
      $('account-password-next').value = ''; $('password-dialog').close(); await load(); toast('展示密码已保存');
    } catch (error) { $('password-edit-error').textContent = error.message; }
    finally { button.disabled = false; }
  });
  $('confirm-action').addEventListener('click', async event => {
    const button = event.currentTarget; button.disabled = true;
    try { await pendingAction(); }
    catch (error) { $('confirm-error').textContent = error.message; }
    finally { button.disabled = false; }
  });
  async function accountAction(event) {
    const button = event.target.closest('[data-action]'); if (!button) return;
    const account = accounts.find(a => a.id === button.dataset.id); if (!account) return;
    const base = `/api/admin/accounts/${account.id}`;
    if (button.dataset.action === 'more') {
      $('more-title').textContent = account.name;
      $('more-actions').innerHTML = `${account.usage?`<button data-action="release" data-id="${account.id}">释放当前占用</button>`:''}<button data-action="rotate" data-id="${account.id}">重置专用取码链接</button><button data-action="toggle" data-id="${account.id}">${account.enabled ? '停用接收通道' : '启用接收通道'}</button><button data-action="delete" data-id="${account.id}">删除账号</button>`;
      $('more-dialog').showModal();
    } else if(button.dataset.action==='profile'){
      profileAccount=account.id;$('profile-title').textContent=account.name+' · 介绍与价格';$('edit-profile-description').value=account.description;$('edit-profile-apps').value=account.apps;$('edit-profile-billing').value=account.isFree?'free':'paid';$('edit-profile-amount').value=account.amount;$('edit-profile-price-row').hidden=account.isFree;$('profile-error').textContent='';$('profile-dialog').showModal();
    } else if(button.dataset.action==='release'){
      $('more-dialog').close();confirm('释放当前占用？','当前查看及付费授权将立即结束。该账号恢复可用，已清除的验证码不会恢复。',async()=>{await api(`${base}/release`,{method:'POST',data:{}});$('confirm-dialog').close();await load();toast('账号已恢复可用');});
    } else if (button.dataset.action === 'config') {
      button.disabled = true;
      try { const config = await api(`${base}/config`); $('hook-url').value = config.url; $('hook-secret').value = config.secret; $('config-caption').textContent = `${account.name} · 接收号码 ${account.phone}`; $('config-dialog').showModal(); }
      catch (error) { toast(error.message); }
      finally { button.disabled = false; }
    } else if (button.dataset.action === 'password') {
      passwordAccount = account.id; $('password-edit-form').reset(); $('password-edit-error').textContent = ''; $('password-dialog').showModal();
    } else if (button.dataset.action === 'listing') {
      if (!account.listed && !account.hasPassword) { toast('先点击“设置密码”，再展示到首页'); return; }
      confirm(account.listed ? '从首页隐藏这个账号？' : '展示到首页？', account.listed ? '账号将从首页移除，当前首页取码授权失效；专用分享链接继续有效。' : '任何输入正确图片验证码的访问者都能查看此账号、密码并取码。', async () => {
        await api(`${base}/listing`, { method: 'POST' }); $('confirm-dialog').close(); await load(); toast('首页展示状态已更新');
      });
    } else if (button.dataset.action === 'rotate') {
      $('more-dialog').close();
      confirm('重置取码链接？', `“${account.name}”的旧取码链接将立即失效，手机上传配置不受影响。`, async () => {
        const result = await api(`${base}/rotate`, { method: 'POST' }); $('confirm-dialog').close(); share(result.shareUrl);
      });
    } else if (button.dataset.action === 'toggle') {
      $('more-dialog').close();
      confirm(account.enabled ? '停用接收通道？' : '启用接收通道？', account.enabled ? '停用后不再接收上传，已有验证码会清除，朋友的取码链接也会停用。' : '启用后可重新接收上传，原取码链接恢复使用。', async () => {
        await api(`${base}/toggle`, { method: 'POST' }); $('confirm-dialog').close(); await load(); toast('通道状态已更新');
      });
    } else if (button.dataset.action === 'delete') {
      $('more-dialog').close();
      confirm('删除这个账号？', `将删除“${account.name}”的接收配置和取码权限，此操作无法撤销。`, async () => {
        await api(base, { method: 'DELETE' }); $('confirm-dialog').close(); await load(); toast('账号已删除');
      });
    }
  }
  $('account-list').addEventListener('click', accountAction);
  $('more-actions').addEventListener('click', accountAction);
  let updateStatus, updatePoll, healthPoll, refreshTimer;
  const busyPhases=['downloading','validating','backing-up','installing','restarting'];
  function renderUpdates(state) {
    updateStatus=state; $('app-version').textContent=`v${state.currentVersion}`;
    $('current-version').textContent=`v${state.currentVersion}`; $('latest-version').textContent=state.checkedAt?`v${state.latestVersion}`:'尚未检查';
    $('update-dot').hidden=!state.hasUpdate; $('version-status').textContent=state.hasUpdate?'发现新版本':state.checkedAt?'已是最新版本':'等待检查';
    const releases=state.releases.filter(r=>r.version!==state.currentVersion);
    const previous=$('update-version').value;
    $('update-version').innerHTML=releases.length?releases.map(r=>`<option value="${esc(r.version)}">v${esc(r.version)}</option>`).join(''):'<option value="">暂无可更新版本</option>';
    if(releases.some(r=>r.version===previous)) $('update-version').value=previous;
    $('update-version').disabled=!state.hasUpdate;
    $('release-notes').textContent=state.releases.find(r=>r.version===$('update-version').value)?.notes||'暂无新的发布说明。';
    $('install-update').disabled=!state.hasUpdate||!state.canUpdate;
    if(!state.canUpdate) $('update-error').textContent='当前启动方式不支持自动重启，请使用 npm start 或新版 Docker 启动。';
    if(busyPhases.includes(state.job.phase)) trackUpdate(state.job);
    else if(state.job.phase==='failed') $('update-error').textContent=state.job.message;
  }
  async function checkUpdates(quiet=false) {
    $('check-update').disabled=true;
    try { renderUpdates(await api('/api/admin/updates/check',{method:'POST',data:{}})); if(!quiet) $('update-error').textContent=updateStatus.canUpdate?'':'请使用 npm start 或新版 Docker 启动。'; }
    catch(error) { if(!quiet) $('update-error').textContent=error.message; }
    finally { $('check-update').disabled=false; }
  }
  function setUpdateBusy(busy) {
    $('update-controls').hidden=busy; $('update-progress-panel').hidden=!busy;
    $('install-update').hidden=busy; document.querySelectorAll('.update-close').forEach(button=>button.disabled=busy);
  }
  function showProgress(job) {
    setUpdateBusy(true); $('update-progress').value=job.progress; $('update-percent').textContent=`${job.progress}%`;
    $('update-step').textContent=job.phase==='failed'?'更新未完成':job.phase==='complete'?'更新完成':`正在更新到 v${job.targetVersion}`;
    $('update-detail').textContent=job.message;
  }
  function waitForRestart(job) {
    clearInterval(updatePoll); updatePoll=null; if(healthPoll) return;
    let attempts=0;
    const tick=async()=>{
      if(++attempts>180) { clearInterval(healthPoll);healthPoll=null;setUpdateBusy(false);$('update-error').textContent='重启等待超时，请刷新页面检查服务状态。';return; }
      try {
        const health=await api('/healthz');
        if(health.update?.id===job.id&&health.update.phase==='failed') { clearInterval(healthPoll);healthPoll=null;setUpdateBusy(false);$('update-error').textContent='新版本启动失败，已恢复旧版本。请刷新后重新登录。';return; }
        if(health.ok&&health.version===job.targetVersion&&health.update?.id===job.id&&health.update.phase==='complete') {
          clearInterval(healthPoll);healthPoll=null;showProgress({...job,phase:'complete',progress:100,message:'更新成功，正在刷新页面…'});refreshTimer=setTimeout(()=>location.reload(),1000);
        }
      } catch { $('update-detail').textContent='服务正在重启，连接恢复后将自动刷新…'; }
    };
    tick();healthPoll=setInterval(tick,1500);
  }
  function trackUpdate(job) {
    showProgress(job);if(job.phase==='restarting') return waitForRestart(job);
    if(updatePoll) return;
    updatePoll=setInterval(async()=>{
      try {
        const state=await api('/api/admin/updates');showProgress(state.job);
        if(state.job.phase==='restarting'||state.job.phase==='complete') waitForRestart(state.job);
        else if(state.job.phase==='failed') {clearInterval(updatePoll);updatePoll=null;setUpdateBusy(false);renderUpdates(state);}
      } catch(error) { if(error.status===401) waitForRestart(job); else $('update-detail').textContent='正在重新连接更新服务…'; }
    },1000);
  }
  $('open-updates').addEventListener('click',async()=>{
    $('update-error').textContent='';
    try {renderUpdates(await api('/api/admin/updates'));$('update-dialog').showModal();if(!updateStatus.checkedAt) checkUpdates();}
    catch(error){toast(error.message);}
  });
  $('check-update').addEventListener('click',()=>checkUpdates());
  $('update-version').addEventListener('change',()=>{ $('release-notes').textContent=updateStatus?.releases.find(r=>r.version===$('update-version').value)?.notes||'暂无发布说明'; });
  $('install-update').addEventListener('click',async()=>{
    $('install-update').disabled=true; $('update-error').textContent='';
    try {const state=await api('/api/admin/updates/install',{method:'POST',data:{version:$('update-version').value}});renderUpdates(state);}
    catch(error){$('update-error').textContent=error.message;$('install-update').disabled=false;}
  });
  $('update-dialog').addEventListener('cancel',event=>{if(updatePoll||healthPoll) event.preventDefault();});
  $('open-security').addEventListener('click',async()=>{
    $('security-form').reset();$('security-error').textContent='';
    try {const state=await api('/api/admin/security');$('admin-suffix').value=state.adminPath.slice(1);$('admin-username').value=state.username;previewLoginUrl();$('security-dialog').showModal();}
    catch(error){toast(error.message);}
  });
  function previewLoginUrl(){ $('login-url-preview').textContent=`新登录地址：${location.origin}/${$('admin-suffix').value}`; }
  $('admin-suffix').addEventListener('input',previewLoginUrl);
  $('security-dialog').addEventListener('close',()=>{ $('admin-current-password').value='';$('admin-new-password').value='';$('admin-confirm-password').value=''; });
  $('security-form').addEventListener('submit',async event=>{
    event.preventDefault();$('security-error').textContent='';
    if($('admin-new-password').value!==$('admin-confirm-password').value){$('security-error').textContent='两次输入的新密码不一致';return;}
    const button=event.submitter;button.disabled=true;
    try {const result=await api('/api/admin/security',{method:'POST',data:{username:$('admin-username').value,adminPath:`/${$('admin-suffix').value}`,currentPassword:$('admin-current-password').value,newPassword:$('admin-new-password').value}});$('security-form').reset();location.replace(result.loginPath);}
    catch(error){$('security-error').textContent=error.message;}
    finally{button.disabled=false;}
  });
  api('/api/admin/updates').then(renderUpdates).catch(()=>{});
  load().then(ok=>{if(ok) checkUpdates(true);});
  setInterval(()=>{if(!document.hidden&&!$('admin-view').hidden&&!updatePoll&&!healthPoll) checkUpdates(true);},30*60_000);
  setInterval(() => { if (!document.hidden && !$('admin-view').hidden && !document.querySelector('dialog[open]')) load(); }, 15000);
} else if (document.body.dataset.page === 'home') {
  let catalog = [], selected, challengeId = '';
  let paymentConfig={enabled:false},paymentOrder=null,paymentPoll,returnHandled=false,catalogOffset=0,catalogLoading=false;
  let access, currentCode, pollTimer, countdownTimer, modalEpoch = 0, codeBusy = false, revealing = false;
  const stopCode = () => { clearInterval(pollTimer); pollTimer = null; };
  function wipeCode(message) {
    currentCode = null; $('modal-code').innerHTML = codeDigits(); $('modal-code').setAttribute('aria-label', '尚无验证码');
    $('copy-modal-code').disabled = true; $('get-modal-code').textContent = '获取验证码'; $('modal-code-status').textContent = message; $('modal-countdown').textContent = '显示后 30 秒清除';
  }
  function clearModal() {
    modalEpoch++; stopCode(); clearInterval(countdownTimer); countdownTimer = null; access = null; currentCode = null; challengeId = ''; codeBusy = false; revealing = false;
    clearInterval(paymentPoll);paymentPoll=null;paymentOrder=null;$('payment-error').textContent='';$('paid-access-note').textContent='';$('paid-access-note').hidden=true;
    $('revealed-id').value = ''; $('revealed-password').value = ''; $('revealed-note').textContent = '';
    $('captcha-image').removeAttribute('src'); $('captcha-answer').value = '';
  }
  function renderCatalog() {
    const term = $('catalog-search').value.trim().toLowerCase();
    const filtered = catalog.filter(a => [a.name,a.description,a.apps].some(value=>(value||'').toLowerCase().includes(term)));
    $('catalog-count').textContent = catalog.length;
    if (!filtered.length) {
      $('catalog-grid').innerHTML = `<div class="catalog-empty"><span class="empty-symbol">${term ? '⌕' : '▦'}</span><h3>${term ? '没有找到匹配的账号' : '暂时还没有开放的账号'}</h3><p>${term ? '试试其他账号名称。' : '分享者添加并开放账号后，会显示在这里。'}</p></div>`; return;
    }
    $('catalog-grid').innerHTML = filtered.map(a => {
      const paid=paymentConfig.enabled&&(a.paymentRequired??!a.isFree),active=a.busyUntil>Date.now()+catalogOffset,busy=active&&!a.mine,unlocked=a.paidUntil>Date.now()+catalogOffset;
      const apps=(a.apps||'').split('\n').filter(Boolean);
      return `<article class="catalog-card ${busy?'account-busy':''}" data-region="${region(a.name)}"><div class="catalog-card-top"><span class="region-mark">${region(a.name)}</span><h3>${esc(a.name)}</h3><span class="account-billing ${paid?'':'is-free'}">${paid?`¥${esc(a.amount??paymentConfig.amount)}`:'免费'}</span></div><p class="masked-account">${esc(a.maskedId)}</p>${a.description?`<p class="catalog-description">${esc(a.description)}</p>`:''}${apps.length?`<div class="catalog-apps" aria-label="可下载的软件">${apps.slice(0,3).map(app=>`<span>${esc(app)}</span>`).join('')}${apps.length>3?`<span>另有 ${apps.length-3} 款</span>`:''}</div>`:''}<div class="usage-status ${busy?'is-busy':''}">${active?`<span>${a.mine?'当前由你'+(a.usageKind==='reserved'?'预留':'使用'):a.usageKind==='reserved'?'付款预留中':'使用中'}</span><span data-busy-until="${a.busyUntil}">${remaining(a.busyUntil,Date.now()+catalogOffset)}</span>`:'<span>正常可用</span><span>'+ (paid?'解锁 30 分钟':'使用 10 分钟')+'</span>'}</div><button class="primary full" data-reveal="${a.id}">${busy?'查看介绍与等待时间':paid&&!unlocked?`¥${esc(a.amount??paymentConfig.amount)} · 支付解锁`:unlocked?'已解锁 · 验证查看':'验证并查看'}</button></article>`;
    }).join('');
  }
  async function loadCatalog() {
    if(catalogLoading)return;catalogLoading=true;
    $('refresh-catalog').disabled = true;
    try {
      let result;const initial=$('initial-catalog');
      if(initial){try{result=JSON.parse(initial.textContent);}catch{}initial.remove();}
      result ||= await api('/api/catalog');catalog = result.accounts;catalogOffset=(result.serverTime||Date.now())-Date.now();paymentConfig=result.payment||{enabled:false};$('lock-portal').hidden=!result.gateEnabled;
      if(access&&result.serverTime>access.issuedAt){const current=catalog.find(a=>a.id===selected?.id);if(!current||!current.mine){$('account-dialog').close();toast('本次账号使用授权已结束，请重新选择账号');}}
      if(selected&&$('account-dialog').open&&!$('busy-section').hidden){const current=catalog.find(a=>a.id===selected.id);if(current?.busy&&!current.mine)selected.busyUntil=current.busyUntil;else if(current)await openAccount(current,paymentOrder);}
      $('how-verify-title').textContent=paymentConfig.enabled?'选择免费或付费账号':'输入图片验证码';$('how-verify-copy').textContent=paymentConfig.enabled?'免费账号直接验证；付费账号支付后独占 30 分钟。':'完成验证，在弹窗中复制账号与密码。';
      $('catalog-error').textContent = '';
      renderCatalog();if(!returnHandled){returnHandled=true;await resumePayment();}
      window.siteNotices=result.notices;window.dispatchEvent(new CustomEvent('site-notices',{detail:result.notices}));
    } catch(error) { if(error.errorCode==='HOME_PASSWORD_REQUIRED')return location.reload();$('catalog-error').textContent = '账号列表加载失败，请点击刷新列表重试。'; $('catalog-grid').replaceChildren(); }
    finally { catalogLoading=false;$('refresh-catalog').disabled = false; }
  }
  async function mountChallenge(keepError = false) {
    const epoch = modalEpoch; challengeId = ''; $('captcha-answer').value = ''; $('reveal-account').disabled = true;
    if (!keepError) $('verify-error').textContent = '';
    $('retry-challenge').disabled = true; $('refresh-image').disabled = true; $('captcha-image').hidden = true;
    try {
      const result = await api(`/api/accounts/${selected.id}/challenge`, { method: 'POST', data: {} });
      if (epoch !== modalEpoch || !$('account-dialog').open) return;
      challengeId = result.id; $('captcha-image').src = result.image; $('captcha-image').hidden = false;
    } catch (error) {
      if(epoch!==modalEpoch)return;
      if(error.errorCode==='HOME_PASSWORD_REQUIRED')return location.reload();
      if(error.errorCode==='ACCOUNT_BUSY'){await refreshBusy(epoch);return;}
      if(error.errorCode==='PAYMENT_REQUIRED'){
        try{const state=await api(`/api/accounts/${selected.id}/access`);if(epoch===modalEpoch&&state.paymentRequired){showPayment(state);return;}}catch(failure){if(epoch===modalEpoch)$('verify-error').textContent=failure.message;return;}
      }
      $('verify-error').textContent=error.message;
    }
    finally { if (epoch === modalEpoch) { $('retry-challenge').disabled = false; $('refresh-image').disabled = false; } }
  }
  function tick() {
    if (!access || Date.now() + access.offset >= access.expiresAt) {
      stopCode(); clearInterval(countdownTimer); countdownTimer = null; wipeCode('本次查看已到期，请关闭弹窗并重新验证'); $('revealed-id').value = ''; $('revealed-password').value = ''; $('get-modal-code').disabled = true; access = null; return;
    }
    if (!currentCode) return;
    const left = Math.ceil((currentCode.expiresAt - (Date.now() + access.offset)) / 1000);
    if (left <= 0) { stopCode(); wipeCode('验证码已自动清除，请重新请求短信'); $('get-modal-code').disabled = false; return; }
    $('modal-countdown').textContent = `${left} 秒后自动清除`;
  }
  async function fetchModalCode() {
    if (codeBusy || !access) return;
    const epoch = modalEpoch; codeBusy = true;
    try {
      const result = await api('/api/code', { token: access.token });
      if (epoch !== modalEpoch || !access) return;
      access.offset = result.serverTime - Date.now();
      if (result.code) {
        currentCode = result; $('modal-code').innerHTML = codeDigits(result.code); $('modal-code').setAttribute('aria-label', `验证码 ${result.code}`);
        $('copy-modal-code').disabled = false; $('modal-code-status').textContent = '已收到验证码，请及时复制使用'; $('get-modal-code').textContent = '刷新验证码';
        if (!countdownTimer) countdownTimer = setInterval(tick, 250);
        tick();
      } else if (currentCode) { stopCode(); wipeCode('验证码已清除，请重新请求短信'); }
      else $('modal-code-status').textContent = '等待手机短信，收到后会自动显示…';
      $('credential-error').textContent = '';
    } catch (error) {
      if (epoch !== modalEpoch) return;
      if (error.status === 404||error.status===402||error.status===403||error.status===409) {
        stopCode(); wipeCode('查看权限已失效，请重新验证'); $('revealed-id').value = ''; $('revealed-password').value = ''; $('get-modal-code').disabled = true; access = null;
      } else { stopCode(); wipeCode('连接失败，请检查网络后重新获取'); }
      $('credential-error').textContent = error.message;
    } finally { if (epoch === modalEpoch) codeBusy = false; }
  }
  $('catalog-search').addEventListener('input', renderCatalog);
  $('refresh-catalog').addEventListener('click', loadCatalog);
  $('lock-portal').addEventListener('click',async()=>{try{await api('/api/portal/lock',{method:'POST',data:{}});location.reload();}catch(error){toast(error.message);}});
  function showAccessSection(name){for(const section of ['payment','verify','credentials','access-loading','busy'])$(section+'-section').hidden=section!==name;}
  function showBusy(state){selected.busyUntil=state.busyUntil;selected.mine=state.mine;showAccessSection('busy');$('busy-copy').textContent=`剩余 ${remaining(state.busyUntil,Date.now()+catalogOffset)}`;}
  async function refreshBusy(epoch=modalEpoch){try{const state=await api(`/api/accounts/${selected.id}/access`);if(epoch!==modalEpoch)return;if(state.busy&&!state.mine)showBusy(state);else await openAccount(selected,paymentOrder);loadCatalog();}catch(error){if(epoch===modalEpoch)$('access-loading-error').textContent=error.message;}}
  function showPayment(state){
    showAccessSection('payment');$('account-price').textContent=state.amount;$('payment-status').textContent='';$('start-payment').disabled=false;$('start-payment').textContent='前往支付';$('check-payment').hidden=!paymentOrder;
    const labels={alipay:'支付宝',wxpay:'微信支付',qqpay:'QQ 钱包'};
    $('checkout-methods').innerHTML=state.methods.map((method,i)=>`<label><input type="radio" name="checkoutMethod" value="${esc(method)}" ${i===0?'checked':''}><span>${labels[method]}</span></label>`).join('');
  }
  async function showVerification(state){
    clearInterval(paymentPoll);paymentPoll=null;showAccessSection('verify');
    if(state.paidUntil){selected.paidUntil=state.paidUntil;renderCatalog();loadCatalog();}
    await mountChallenge();
  }
  async function openAccount(account,orderId=null){
    selected=account;clearModal();paymentOrder=orderId;$('dialog-account-name').textContent=account.name;$('credential-error').textContent='';$('get-modal-code').disabled=false;wipeCode('在 App Store 登录界面请求短信后，再点击获取。');
    $('detail-description').textContent=account.description||'';const apps=(account.apps||'').split('\n').filter(Boolean);$('detail-apps').innerHTML=apps.map(app=>`<li>${esc(app)}</li>`).join('');$('detail-apps-wrap').hidden=!apps.length;$('account-details').hidden=!account.description&&!apps.length;
    showAccessSection('access-loading');$('access-loading-error').textContent='';
    if(!$('account-dialog').open)$('account-dialog').showModal();const epoch=modalEpoch;
    if(!paymentConfig.enabled&&!account.busyUntil)return showVerification({});
    try{
      const state=await api(`/api/accounts/${account.id}/access`);if(epoch!==modalEpoch)return;
      if(state.busy&&!state.mine){showBusy(state);if(orderId){checkPayment();paymentPoll=setInterval(()=>{if(!document.hidden)checkPayment();},3000);}return;}
      if(state.paymentRequired){showPayment(state);if(orderId){$('payment-status').textContent='正在查询支付结果…';checkPayment();paymentPoll=setInterval(()=>{if(!document.hidden)checkPayment();},2500);}}
      else await showVerification(state);
    }catch(error){if(epoch!==modalEpoch)return;if(error.errorCode==='HOME_PASSWORD_REQUIRED')return location.reload();$('access-loading-error').textContent=error.message;}
  }
  $('retry-access').addEventListener('click',()=>{if(selected)openAccount(selected);});
  $('retry-busy').addEventListener('click',()=>{if(selected)openAccount(selected,paymentOrder);});
  async function checkPayment(){
    if(!paymentOrder||!selected)return;const epoch=modalEpoch;
    try{
      const order=await api('/api/payments/orders/'+paymentOrder);if(epoch!==modalEpoch)return;
      if(order.status==='paid'&&order.paidUntil>order.serverTime){try{sessionStorage.removeItem('desk-pending-order');}catch{}await showVerification(order);}
      else if(order.waiting){$('payment-status').textContent='已确认付款，账号空闲后为你开启完整的 30 分钟。';if(!$('busy-section').hidden)$('busy-copy').textContent='已确认付款，等待当前占用结束后自动解锁 30 分钟。';}
      else if(order.status==='paid'){clearInterval(paymentPoll);paymentPoll=null;paymentOrder=null;try{sessionStorage.removeItem('desk-pending-order');}catch{}$('check-payment').hidden=true;$('payment-status').textContent='本次解锁已到期，可重新支付。';}
      else $('payment-status').textContent='等待支付平台确认。已付款可点击“检查结果”，请勿重复付款。';
    }catch(error){if(epoch!==modalEpoch)return;$('payment-error').textContent=error.message;if(error.errorCode==='HOME_PASSWORD_REQUIRED')location.reload();}
  }
  async function resumePayment(){
    let orderId=new URLSearchParams(location.search).get('payment');
    try{orderId ||= sessionStorage.getItem('desk-pending-order');}catch{}
    if(!/^[a-f0-9]{32}$/.test(orderId||''))return;
    history.replaceState(null,'','/'+location.hash);
    try{const order=await api('/api/payments/orders/'+orderId);const account=catalog.find(a=>a.id===order.accountId);if(account)openAccount(account,orderId);}
    catch(error){try{sessionStorage.removeItem('desk-pending-order');}catch{}toast(error.message);}
  }
  $('start-payment').addEventListener('click',async()=>{
    if(!selected)return;const button=$('start-payment'),epoch=modalEpoch;button.disabled=true;$('payment-error').textContent='';
    try{
      const order=await api('/api/payments/orders',{method:'POST',data:{accountId:selected.id,method:document.querySelector('input[name="checkoutMethod"]:checked')?.value}});if(epoch!==modalEpoch)return;
      if(order.alreadyPaid)return showVerification(order);
      paymentOrder=order.orderId;try{sessionStorage.setItem('desk-pending-order',order.orderId);}catch{}
      if(order.waiting){$('payment-status').textContent='已确认付款，正在等待账号空闲。';paymentPoll=setInterval(checkPayment,3000);return;}
      $('check-payment').hidden=false;$('payment-status').textContent='正在前往易支付收银台…';location.assign(order.checkoutUrl);
    }catch(error){if(epoch===modalEpoch){$('payment-error').textContent=error.message;if(error.errorCode==='ACCOUNT_BUSY')await refreshBusy(epoch);}}
    finally{if(epoch===modalEpoch)button.disabled=false;}
  });
  $('check-payment').addEventListener('click',checkPayment);
  $('catalog-grid').addEventListener('click', event => {
    const button = event.target.closest('[data-reveal]'); if (!button) return;
    const account = catalog.find(a => a.id === button.dataset.reveal);if(account)openAccount(account);
  });
  $('account-dialog').addEventListener('close', clearModal);
  $('retry-challenge').addEventListener('click', () => mountChallenge());
  $('refresh-image').addEventListener('click', () => mountChallenge());
  $('captcha-answer').addEventListener('input', () => {
    $('captcha-answer').value = $('captcha-answer').value.normalize('NFKC').replace(/\D/g, '').slice(0, 4);
    $('reveal-account').disabled = !challengeId || !/^\d{4}$/.test($('captcha-answer').value) || revealing;
  });
  $('captcha-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!selected || !challengeId || revealing) return;
    const epoch = modalEpoch; revealing = true; $('reveal-account').disabled = true; $('retry-challenge').disabled = true; $('refresh-image').disabled = true;
    try {
      const result = await api(`/api/accounts/${selected.id}/reveal`, { method: 'POST', data: { challengeId, captchaAnswer: $('captcha-answer').value } });
      if (epoch !== modalEpoch) return;
      access = { token: result.token, expiresAt: result.expiresAt, issuedAt:result.serverTime,offset: result.serverTime - Date.now() };
      $('revealed-id').value = result.appleId; $('revealed-password').value = result.accountPassword; $('revealed-note').textContent = result.note; $('revealed-note').hidden = !result.note;
      showAccessSection('credentials');$('paid-access-note').hidden=!result.paidUntil;$('paid-access-note').textContent=result.paidUntil?`本账号已解锁至 ${clock(result.paidUntil)}`:'';challengeId = ''; $('captcha-image').removeAttribute('src'); $('captcha-answer').value = '';
      $('paid-access-note').hidden=false;$('paid-access-note').textContent=`${result.paidUntil?'付费解锁':'本次免费使用'}至 ${clock(result.usageUntil||result.expiresAt)} · 刷新不延长`;loadCatalog();
      countdownTimer = setInterval(tick, 250);
    } catch (error) { if (epoch === modalEpoch) { $('verify-error').textContent = error.message; await mountChallenge(true); } }
    finally { if (epoch === modalEpoch) { revealing = false; $('retry-challenge').disabled = false; $('refresh-image').disabled = false; } }
  });
  $('get-modal-code').addEventListener('click', () => {
    if (!access) return; clearInterval(pollTimer); fetchModalCode(); pollTimer = setInterval(() => { if (!document.hidden) fetchModalCode(); }, 3000);
  });
  $('copy-modal-code').addEventListener('click', () => { if (currentCode && access && currentCode.expiresAt > Date.now() + access.offset) copy(currentCode.code); else tick(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && access) tick(); });
  setInterval(()=>{if(!document.hidden)loadCatalog();},15000);
  setInterval(()=>{
    if(document.hidden)return;const time=Date.now()+catalogOffset;
    for(const el of document.querySelectorAll('[data-busy-until]'))el.textContent=remaining(Number(el.dataset.busyUntil),time);
    if(selected&&!$('busy-section').hidden){if(selected.busyUntil<=time)refreshBusy();else $('busy-copy').textContent=`剩余 ${remaining(selected.busyUntil,time)}`;}
    if(catalog.some(a=>a.busy&&a.busyUntil<=time)){catalog.forEach(a=>{if(a.busyUntil<=time)a.busy=false;});loadCatalog();}
  },1000);
  loadCatalog();
} else if (document.body.dataset.page === 'take') {
  let viewerToken = location.hash.slice(1), current, busy = false, offset = 0;
  try {
    if (viewerToken) sessionStorage.setItem('code-desk-token', viewerToken);
    else viewerToken = sessionStorage.getItem('code-desk-token') || '';
  } catch { /* The fragment still works when session storage is unavailable. */ }
  history.replaceState(null, '', '/take');
  const clearCode = message => {
    current = null; $('code').textContent = '— — — — — —'; $('code').setAttribute('aria-label', '尚无验证码');
    $('copy-code').disabled = true; $('code-status').textContent = message; $('received-time').textContent = '尚未收到短信'; $('retention').textContent = '自动刷新 · 每 3 秒';
  };
  function countdown() {
    if (!current?.code) return;
    const seconds = Math.ceil((current.expiresAt - (Date.now() + offset)) / 1000);
    if (seconds <= 0) { clearCode('上次验证码已从页面清除，请重新请求短信'); return; }
    $('retention').textContent = `${seconds} 秒后自动清除`;
  }
  async function refresh() {
    if (busy) return;
    if (!/^[A-Za-z0-9_-]{43}$/.test(viewerToken)) {
      clearCode('请使用分享者提供的完整取码链接'); $('take-name').textContent = '需要专用取码链接'; $('take-phone').textContent = '请联系分享者'; $('take-state').textContent = '未连接'; $('take-state').classList.add('disabled'); return;
    }
    busy = true; $('refresh-code').disabled = true;
    try {
      const result = await api('/api/code', { token: viewerToken }); offset = result.serverTime - Date.now();
      $('take-name').textContent = result.name; $('take-phone').textContent = `接收号码 ${result.phone}`; $('take-apple').textContent = result.appleId; $('copy-apple').disabled = false;
      $('take-state').textContent = result.code ? '已收到' : '等待短信'; $('take-state').classList.remove('disabled'); $('take-error').textContent = '';
      $('take-note').textContent = result.note; $('take-note').hidden = !result.note;
      if (result.code && result.expiresAt > Date.now() + offset) {
        const changed = current?.code !== result.code || current?.receivedAt !== result.receivedAt;
        current = result; $('code').textContent = result.code.split('').join(' '); $('code').setAttribute('aria-label', `验证码 ${result.code}`);
        $('copy-code').disabled = false; if (changed) $('code-status').textContent = '短信已到达，可以复制使用';
        $('received-time').textContent = `收到于 ${clock(result.receivedAt)}`; countdown();
      } else { clearCode('等待短信，请先在 App Store 登录界面请求验证码'); current = result; }
    } catch (error) {
      clearCode('暂时无法获取验证码'); $('take-error').textContent = error.status === 404 ? error.message : '连接中断，正在自动重试。请检查网络或点击立即刷新。';
      $('take-state').textContent = error.status === 404 ? '不可用' : '连接中断'; $('take-state').classList.add('disabled');
      if ([402,403,404].includes(error.status)) { $('take-name').textContent = error.status===402?'请从首页解锁账号':error.status===403?'需要首页访问密码':'链接不可用'; $('take-apple').textContent = '—'; $('take-phone').textContent = error.status===404?'请联系分享者':'点击上方shiye专属id返回首页'; $('copy-apple').disabled = true; $('take-note').hidden = true;$('take-error').textContent=error.message; }
    } finally { busy = false; $('refresh-code').disabled = false; }
  }
  $('copy-code').addEventListener('click', () => { if (current?.code && current.expiresAt > Date.now() + offset) copy(current.code); else countdown(); });
  $('copy-apple').addEventListener('click', () => copy($('take-apple').textContent));
  $('refresh-code').addEventListener('click', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { countdown(); refresh(); } });
  refresh(); setInterval(() => { if (!document.hidden) refresh(); }, 3000); setInterval(countdown, 1000);
}
