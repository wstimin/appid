import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

// Exercise the real event handlers with pending network responses, so a transient price flash is observable.
function mount(payment,respond){
  const elements=new Map(),requests=[];
  function element(id){if(!elements.has(id))elements.set(id,{id,hidden:['payment-section','credentials-section','access-loading-section'].includes(id),value:'',textContent:'',dataset:{},listeners:{},disabled:false,open:false,innerHTML:'',addEventListener(name,fn){this.listeners[name]=fn;},removeAttribute(){},setAttribute(){},replaceChildren(){},showModal(){this.open=true;},remove(){elements.delete(id);}});return elements.get(id);}
  element('initial-catalog').textContent=JSON.stringify({accounts:[{id:'a'.repeat(32),name:'测试账号',maskedId:'a***@***.com'}],payment,gateEnabled:false});
  const document={documentElement:{dataset:{version:'1.5.0'}},body:{dataset:{page:'home'}},getElementById:element,querySelectorAll:()=>[],querySelector:()=>null,addEventListener(){},hidden:false};
  const window={dispatchEvent(){}};
  runInNewContext(readFileSync('public/app.js','utf8'),{document,window,fetch:async(url,options)=>{requests.push(url);const value=await respond(url,options);return {ok:!value.error,status:value.status||200,json:async()=>value};},CustomEvent:class{},location:{search:'',hash:'',pathname:'/',reload(){}},history:{replaceState(){}},sessionStorage:{getItem(){return null;},removeItem(){}},setInterval:()=>1,clearInterval(){},setTimeout,clearTimeout,URLSearchParams,Date,console});
  return {element,requests,click:()=>element('catalog-grid').listeners.click({target:{closest:()=>({dataset:{reveal:'a'.repeat(32)}})}})};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('free account opens verification immediately, never shows a price, and skips access/catalog round trips',async()=>{
  let release;const challenge=new Promise(resolve=>release=resolve);
  const ui=mount({enabled:false},async()=>challenge);await flush();ui.click();
  assert.equal(ui.element('payment-section').hidden,true);assert.equal(ui.element('verify-section').hidden,false);
  assert.deepEqual(ui.requests,[`/api/accounts/${'a'.repeat(32)}/challenge`]);
  release({id:'proof',image:'data:image/png;base64,test'});await flush();assert.equal(ui.element('payment-section').hidden,true);assert.equal(ui.element('captcha-image').src,'data:image/png;base64,test');
});
test('payment is shown only after confirmation; turning payment on behind an old free page still requires it',async()=>{
  let release;const pending=new Promise(resolve=>release=resolve);
  const paid=mount({enabled:true},async()=>pending);await flush();paid.click();assert.equal(paid.element('payment-section').hidden,true);assert.equal(paid.element('access-loading-section').hidden,false);
  release({paymentRequired:true,amount:'2.00',methods:['alipay']});await flush();assert.equal(paid.element('payment-section').hidden,false);assert.equal(paid.element('account-price').textContent,'2.00');
  const stale=mount({enabled:false},async url=>url.endsWith('/challenge')?{status:402,error:'请先支付',errorCode:'PAYMENT_REQUIRED'}:{paymentRequired:true,amount:'3.00',methods:['wxpay']});await flush();stale.click();await flush();await flush();assert.equal(stale.element('payment-section').hidden,false);assert.equal(stale.element('account-price').textContent,'3.00');
});
