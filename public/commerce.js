(() => {
  if(document.body.dataset.page==='gate') {
    $('gate-form').addEventListener('submit',async event=>{
      event.preventDefault();const button=event.submitter;button.disabled=true;$('gate-error').textContent='';
      try{await api('/api/portal/unlock',{method:'POST',data:{password:$('gate-password').value}});$('gate-password').value='';location.reload();}
      catch(error){$('gate-error').textContent=error.message;}
      finally{button.disabled=false;}
    });
  }
  if(document.body.dataset.page==='admin') {
    function showSettings(value,section='all') {
      if(section!=='payment'){$('gate-enabled').checked=value.gate.enabled;$('new-gate-password').value='';$('new-gate-password').placeholder=value.gate.hasPassword?'已设置，留空保留当前密码':'启用前设置至少 6 位访问密码';}
      if(section==='gate')return;
      $('payment-enabled').checked=value.payment.enabled;$('epay-gateway').value=value.payment.gateway;$('epay-merchant').value=value.payment.merchantId;$('epay-key').value='';$('epay-key').placeholder=value.payment.hasKey?'已设置，留空保留现有密钥':'填写易支付商户密钥';$('epay-amount').value=value.payment.amount;
      for(const input of document.querySelectorAll('input[name="paymentMethod"]'))input.checked=value.payment.methods.includes(input.value);
      $('payment-notify-url').value=value.notifyUrl;
    }
    $('open-commerce').addEventListener('click',async()=>{
      $('gate-settings-error').textContent='';$('payment-settings-error').textContent='';
      try{showSettings(await api('/api/admin/commerce'));$('commerce-dialog').showModal();}
      catch(error){toast(error.message);}
    });
    $('gate-settings-form').addEventListener('submit',async event=>{
      event.preventDefault();const button=event.submitter;button.disabled=true;$('gate-settings-error').textContent='';
      try{showSettings(await api('/api/admin/commerce/gate',{method:'POST',data:{enabled:$('gate-enabled').checked,password:$('new-gate-password').value}}),'gate');toast('首页访问设置已保存');}
      catch(error){$('gate-settings-error').textContent=error.message;}
      finally{button.disabled=false;}
    });
    $('payment-settings-form').addEventListener('submit',async event=>{
      event.preventDefault();const button=event.submitter;button.disabled=true;$('payment-settings-error').textContent='';
      try{
        showSettings(await api('/api/admin/commerce/payment',{method:'POST',data:{enabled:$('payment-enabled').checked,gateway:$('epay-gateway').value,merchantId:$('epay-merchant').value,key:$('epay-key').value,amount:$('epay-amount').value,methods:[...document.querySelectorAll('input[name="paymentMethod"]:checked')].map(input=>input.value)}}),'payment');toast('易支付设置已保存');
      }catch(error){$('payment-settings-error').textContent=error.message;}
      finally{button.disabled=false;}
    });
    $('commerce-dialog').addEventListener('close',()=>{$('new-gate-password').value='';$('epay-key').value='';});
  }
})();
