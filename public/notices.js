(() => {
  const page=document.body.dataset.page;
  if(!['home','take','admin'].includes(page))return;
  const tutorial=document.createElement('dialog');tutorial.id='tutorial-dialog';tutorial.className='tutorial-dialog';tutorial.setAttribute('aria-labelledby','tutorial-title');
  tutorial.innerHTML=`<div class="dialog-heading"><div><span class="eyebrow">APP STORE ONLY</span><h2 id="tutorial-title">App Store 登录教程</h2></div><button class="close" data-guide-close aria-label="关闭登录教程">×</button></div>
    <div class="login-entry-guide"><div class="allowed-entry"><span class="store-symbol" aria-hidden="true">A</span><strong>唯一使用入口</strong><span>App Store 商店</span></div><div class="forbidden-entry"><span class="settings-symbol" aria-hidden="true">⚙</span><strong>禁止登录入口</strong><span>系统设置 / iCloud</span></div></div>
    <div class="account-warning"><strong>请勿登录设备主账户</strong><p>此专属账号仅供 App Store 下载应用。禁止在系统设置、iCloud、“查找”或设备激活页面输入此账号，否则锁机概不负责。</p></div>
    <ol class="guide-list store-guide-steps"><li><strong>打开 App Store</strong><p>在 iPhone / iPad 上打开蓝色 App Store，点击右上角头像，进入商店账户页。</p></li><li><strong>仅使用商店内的登录入口</strong><p>如果 App Store 内提供退出、登录或切换入口，仅通过该入口使用本站账号与密码。不要退出设备主账户。</p></li><li><strong>需要验证码时，再回到本站取码</strong><p>在 App Store 的验证界面请求短信，回到账号弹窗点击“获取验证码”，复制六位码完成验证。验证码显示后 30 秒自动清除。</p></li><li><strong>完成下载，妥善退出专属账户</strong><p>下载结束后，通过 App Store 内可用的账户入口退出专属账号，切回自己的商店账户。</p></li></ol>
    <p class="guide-version-note">如果你的系统版本在 App Store 内没有登录或切换入口，请停止操作并联系分享者。不要转到系统设置登录专属账号。</p><div class="dialog-actions"><button class="primary" data-guide-close>我知道了，仅在 App Store 使用</button></div>`;
  document.body.append(tutorial);
  for(const button of tutorial.querySelectorAll('[data-guide-close]'))button.addEventListener('click',()=>tutorial.close());
  let popup;
  if(page!=='take'){
    popup=document.createElement('dialog');popup.id='notice-dialog';popup.className='notice-dialog';popup.setAttribute('aria-labelledby','notice-title');
    popup.innerHTML=`<div class="notice-symbol" aria-hidden="true">!</div><span class="eyebrow">BEFORE YOU BEGIN</span><h2 id="notice-title"></h2><p id="notice-body" class="notice-body"></p><div class="notice-fixed-rule">仅限 App Store · 禁止在设置或 iCloud 登录<br>否则锁机概不负责。</div><div class="notice-actions"><button class="primary" data-open-tutorial>先看登录教程</button><button class="secondary" id="notice-dismiss">我已了解，继续访问</button></div>`;
    document.body.append(popup);$('notice-dismiss').addEventListener('click',()=>popup.close());
  }
  document.addEventListener('click',event=>{
    if(!event.target.closest('[data-open-tutorial]'))return;
    if(popup?.open)popup.close();
    if(!tutorial.open)tutorial.showModal();
  });
  const fillPopup=value=>{$('notice-title').textContent=value.popupTitle;$('notice-body').textContent=value.popupText;};
  if(page==='home'){
    let pending=null,displayed='';
    const showPending=()=>{
      if(!pending||document.querySelector('dialog[open]'))return;
      const value=pending;pending=null;displayed=value.revision;fillPopup(value);popup.showModal();
      try{sessionStorage.setItem('desk-notice-seen',displayed);}catch{}
    };
    const render=value=>{
      if(!value)return;
      $('site-warning').hidden=!value.bannerEnabled;$('site-warning-text').textContent=value.bannerText;
      let seen=displayed;try{seen=sessionStorage.getItem('desk-notice-seen')||seen;}catch{}
      pending=value.popupEnabled&&seen!==value.revision?value:null;showPending();
    };
    document.addEventListener('close',()=>setTimeout(showPending,0),true);
    window.addEventListener('site-notices',event=>render(event.detail));render(window.siteNotices);
  }
  if(page==='admin'){
    const readForm=()=>({bannerEnabled:$('banner-enabled').checked,bannerText:$('banner-text').value,popupEnabled:$('popup-enabled').checked,popupTitle:$('popup-title').value,popupText:$('popup-text').value});
    $('open-notices').addEventListener('click',async()=>{
      $('notice-settings-error').textContent='';
      try{
        const value=await api('/api/admin/notices');
        for(const [key,id]of [['bannerEnabled','banner-enabled'],['bannerText','banner-text'],['popupEnabled','popup-enabled'],['popupTitle','popup-title'],['popupText','popup-text']])$(id)[typeof value[key]==='boolean'?'checked':'value']=value[key];
        $('notices-settings-dialog').showModal();
      }catch(error){toast(error.message);}
    });
    $('preview-notice').addEventListener('click',()=>{fillPopup(readForm());popup.showModal();});
    $('notices-settings-form').addEventListener('submit',async event=>{
      event.preventDefault();const button=event.submitter;button.disabled=true;$('notice-settings-error').textContent='';
      try{await api('/api/admin/notices',{method:'POST',data:readForm()});toast('警告与公告已保存');$('notices-settings-dialog').close();}
      catch(error){$('notice-settings-error').textContent=error.message;}
      finally{button.disabled=false;}
    });
  }
})();
