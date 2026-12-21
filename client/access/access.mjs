import {mountSchedule} from '/sync/editor.mjs';
import {installGuide, mountUpdates, updatePanel} from '/updates/panel.mjs';
import {importPanel, mountCalendarImport} from '/access/import-calendar.mjs';

const app=document.querySelector('#app'), status=document.querySelector('#status');
let stream,me,waiting,claimTimer,lastInfo,schedule,reconnectTimer,disposeUpdates,calendarImport;
let updateBlockingRequests=0;
let accessRefresh=0,startRequest=0;
const issuedQuick=new Map();
const quickDevices=new Map([['iphone','아이폰'],['home','집 PC']]);
function takeInvite(){
  const invite=new URLSearchParams(location.hash.slice(1)).has('invite')?location.href:'';
  if(location.hash)history.replaceState(null,'','/');
  return invite;
}
const el=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const button=(label,action,id='',cls='')=>'<button type="button" class="'+cls+'" data-action="'+action+'" data-id="'+esc(id)+'">'+label+'</button>';
const pretty=code=>esc(code.slice(0,3)+' '+code.slice(3));
const device='<label>기기 이름<input name="deviceName" placeholder="예: 내 휴대폰" required maxlength="36" autocomplete="off"></label>';
const counter=expires=>'<span class="countdown" data-until="'+Number(expires)+'"></span>';
let tickTimer
function tick(){
  clearTimeout(tickTimer)
  const now=Date.now();
  for(const [slot,invite] of issuedQuick){
    if(invite.expires<=now)clearQuick(slot);
  }
  if(document.hidden){
    if(issuedQuick.size)tickTimer=setTimeout(tick,Math.max(0,Math.min(...Array.from(issuedQuick.values(),i=>i.expires))-now));
    return;
  }
  let live=false
  for(const timer of app.querySelectorAll('[data-until]')){
    const left=Math.max(0,Math.ceil((Number(timer.dataset.until)-now)/1000));
    live ||= left>0
    timer.textContent=left?'남은 시간 '+Math.floor(left/60)+':'+String(left%60).padStart(2,'0'):'만료됨';
  }
  if(live)tickTimer=setTimeout(tick,1000)
}
document.addEventListener('visibilitychange',tick);
function notice(msg=''){status.textContent=msg}
export async function api(path,body,signal){
  const current=me;
  const options=body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{};
  const blocksUpdate=Boolean(body)||path.startsWith('events/');
  if(blocksUpdate)updateBlockingRequests++;
  try{
    const res=await fetch('/api/'+path,{...options,signal});
    if(res.status===401&&current===me&&!signal?.aborted)disconnect();
    const data=await res.json().catch(error=>{
      if(res.ok)throw error;
      return null;
    });
    if(!res.ok){
      throw Object.assign(new Error(data?.error||'처리할 수 없어요. 다시 시도해 주세요.'),{status:res.status});
    }
    return data;
  }finally{
    if(blocksUpdate)updateBlockingRequests--;
  }
}
function connect(invite=''){
  clearTimeout(tickTimer)
  document.getElementById('jump-access').hidden=true
  app.innerHTML='<h1>기기 연결</h1><p class="muted">홈 화면에 설치하려면 먼저 브라우저 메뉴에서 홈 화면에 추가한 뒤, 그 앱에 초대 링크를 붙여넣으세요.</p>'+
    '<form id="connect"><label>일회용 초대 링크<input type="password" name="invite" autocomplete="off" required placeholder="받은 링크 붙여넣기"></label>'+
    '<label id="connect-pin" hidden>간편 초대 6자리 번호<input type="password" name="pin" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="off" disabled placeholder="별도로 받은 번호"></label>'+device+
    '<button class="primary">연결 요청</button></form>'+
    '<details><summary>소유자 기기 복구</summary><p>이전 소유자 기기와 초대가 모두 해제됩니다. 새 복구 코드를 안전하게 보관하세요.</p>'+
    '<form id="recover"><label>일회용 복구 코드<input name="recovery" type="password" required autocomplete="off"></label>'+device+
    '<button>이 기기에서 복구</button></form></details>'+installGuide;
  el('connect').elements.invite.value=invite;
  configureConnect();
}
function disconnect(){
  clearQuickInvites();
  stream?.close();stream=null;clearTimeout(claimTimer);clearTimeout(reconnectTimer);
  disposeUpdates?.();disposeUpdates=null;
  calendarImport?.dispose();calendarImport=null;
  schedule?.dispose();schedule=null;me=null;waiting=null;lastInfo=null;
  connect();notice('연결이 해제되었어요. 새 초대를 받아 주세요.');
}
function readInvite(value){
  if(!value.includes('://'))return {invite:value,quick:false};
  let url;
  try{url=new URL(value)}catch{}
  const params=new URLSearchParams(url?.hash.slice(1));
  const invite=params.get('invite');
  if(url?.origin!==location.origin||!invite)throw Error('이 달력의 일회용 초대 링크를 넣어 주세요.');
  return {invite,quick:params.get('quick')==='1'};
}
function configureConnect(reset=false){
  const form=el('connect');
  const pin=form.elements.pin;
  let quick=false;
  try{quick=readInvite(form.elements.invite.value.trim()).quick}catch{}
  if(reset||!quick)pin.value='';
  el('connect-pin').hidden=!quick;
  pin.disabled=!quick;
  pin.required=quick;
}
function clearQuick(slot){
  issuedQuick.delete(slot);
  const card=el('issued-'+slot);
  if(card){
    card.replaceChildren();
    card.hidden=true;
  }
}
function clearQuickInvites(){
  for(const slot of issuedQuick.keys())clearQuick(slot);
}
function showQuick(slot,data){
  const card=el('issued-'+slot);
  issuedQuick.set(slot,data);
  card.innerHTML='<header><h2>'+quickDevices.get(slot)+' 간편 초대</h2>'+counter(data.expires)+'</header>'+
    '<label>한 번만 사용하는 링크<textarea id="link-'+slot+'" readonly rows="3"></textarea></label>'+
    '<p>링크를 보낸 뒤 6자리 번호는 통화 등 다른 수단으로 전달하세요.</p>'+
    '<div class="actions">'+button('초대 링크 복사','copy-quick-link',slot)+button('6자리 번호 보기','show-pin',slot)+
    button('초대 취소','cancel',data.id)+'</div>'+
    '<div id="reveal-'+slot+'" hidden><label>6자리 번호<input id="pin-'+slot+'" readonly autocomplete="off"></label>'+
    '<div class="actions">'+button('번호 복사','copy-pin',slot)+button('번호 숨기기','hide-pin',slot)+'</div></div>';
  el('link-'+slot).value=location.origin+'/#invite='+data.invite+'&quick=1';
  card.hidden=false;
  tick();
}
async function claim(){
  const current=waiting;
  if(!current)return;
  try{
    const reply=await api('claim',{pending:current});
    if(current!==waiting)return;
    if(reply.connected){waiting=null;return await start()}
  }catch(e){
    if(e.status&&e.status!==429&&e.status<500){waiting=null;connect();notice(e.message);return}
    notice('연결이 지연되고 있어요. 다시 확인합니다.');
  }
  if(waiting===current)claimTimer=setTimeout(claim,3000);
}
function showPending(data){
  waiting=data.pending;
  app.innerHTML='<h1>연결 승인 대기</h1><section class="approval">'+counter(data.expires)+
    '<p class="code">'+pretty(data.code)+'</p><p>소유자와 통화하며 이 숫자를 대조해 주세요. 승인될 때까지 창을 열어 두세요.</p></section>';
  tick();claim();
}
function renderOwner(){
  const {requests,devices,invites}=lastInfo;
  el('requests').innerHTML=requests.map(r=>'<section class="approval"><header><h2>기기 연결 승인</h2>'+counter(r.expires)+'</header>'+
    '<p>'+(r.target==='owner'?'소유자 권한 · ':'친구 · ')+esc(r.name)+' · '+esc(r.deviceName)+(r.purpose==='join'?' · 첫 참여':' · 기기 추가')+'</p><p class="code">'+pretty(r.code)+'</p><form id="verify-'+esc(r.id)+'" data-request="'+esc(r.id)+'">'+
    '<label>통화로 확인한 숫자<input name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autocomplete="off" placeholder="6자리"></label>'+
    '<div class="actions">'+button('거절','reject',r.id)+'<button class="primary">승인</button></div></form></section>').join('');
  el('invites').innerHTML=invites.filter(i=>issuedQuick.get(i.quickDevice)?.id!==i.id).map(i=>'<section class="approval"><header><h2>'+(i.target==='owner'?'소유자 권한 · ':'친구 · ')+esc(i.name)+
    (quickDevices.has(i.quickDevice)?' · '+quickDevices.get(i.quickDevice)+' 간편 초대':' 초대')+'</h2>'+counter(i.expires)+'</header>'+
    (quickDevices.has(i.quickDevice)?'<p>링크와 번호가 필요하면 이 기기용 초대를 다시 발급하세요.</p>':'')+
    '<div class="actions">'+button('초대 취소','cancel',i.id)+'</div></section>').join('');
  el('devices').innerHTML=devices.map(d=>'<li><div>'+esc(d.deviceName)+'<small>'+esc(d.name)+' · '+(me.id===d.id?'이 기기':'연결됨')+'</small></div>'+
    (me.id===d.id?'':button('해제','revoke',d.id))+'</li>').join('');
  el('removeFriend').hidden=!lastInfo.friendName;
  tick();
}
async function refresh(){
  if(me?.role!=='owner')return;
  const current=me, revision=++accessRefresh;
  const data=await api('access');
  if(current!==me||revision!==accessRefresh)return;
  for(const [slot,invite] of issuedQuick){
    if(!data.invites.some(i=>i.id===invite.id))clearQuick(slot);
  }
  if(JSON.stringify(lastInfo)===JSON.stringify(data))return;
  lastInfo=data;
  if(!data.invites.some(i=>String(i.id)===el('issued').dataset.invite)){
    el('issued').hidden=true;el('link').value='';
  }
  renderOwner();
}
function canUpdate(){
  if(!me||waiting||updateBlockingRequests||calendarImport?.isBusy())return false;
  if(Array.from(issuedQuick.values()).some(i=>i.expires>Date.now()))return false;
  if(app.querySelector('dialog[open],#invite:not([hidden]),#recover,#connect'))return false;
  const now=Date.now();
  return !Array.from(app.querySelectorAll('#issued:not([hidden]),#requests [data-until]')).some(node=>
    node.id==='issued'||Number(node.dataset.until)>now);
}
async function dashboard(websocket){
  const owner=me.role==='owner';
  document.getElementById('jump-access').hidden=false
  schedule?.dispose();
  disposeUpdates?.();
  calendarImport?.dispose();calendarImport=null;
  app.innerHTML='<div class="schedule-dashboard"><section id="schedule-panel" aria-labelledby="schedule-heading"></section>'+
   '<div class="schedule-access" id="device-settings"><h1>공유와 기기</h1><p>'+esc(me.name)+' · '+(owner?'소유자':'친구')+'</p>'+
   '<section class="share-actions">'+button('달력 주소 복사','copy-address')+(owner?button('기기 초대','open-invite','','primary'):'')+'</section>'+
   (owner?'<section class="line shared-editing"><label>공유 일정 함께 편집<input id="shared-editing" type="checkbox" role="switch" aria-describedby="shared-editing-help" disabled></label>'+
    '<p class="muted" id="shared-editing-help">끄면 상대가 쓴 일정은 읽기만 할 수 있어요. 공개 범위는 작성자만 바꿀 수 있어요.</p>'+
    '<p class="shared-editing-status" id="shared-editing-status" role="status"></p></section>'+importPanel:'')+
   (owner?'<form id="invite" hidden><label>연결할 사람<select name="target"><option value="friend">친구</option><option value="owner">나</option></select></label>'+
    '<label>초대 용도<select name="purpose"><option value="join">친구 첫 참여</option><option value="device">기존 멤버의 기기 추가</option></select></label>'+
    '<label id="invite-method" hidden>초대 방식<select name="quickDevice" disabled><option value="">일반 초대</option><option value="iphone">아이폰 간편 초대</option><option value="home">집 PC 간편 초대</option></select></label>'+
    '<label id="invite-duration" hidden>초대 유효 시간<select name="durationMinutes" disabled><option value="10">10분</option><option value="60">1시간</option></select></label>'+
    '<label id="name">친구 이름<input name="name" maxlength="24" placeholder="첫 초대 시 입력"></label>'+
    '<p id="normal-invite-help" class="muted">같은 사람에게 일반 초대를 재발급하면 이전 일반 초대와 대기 요청이 취소됩니다. 내 기기용 링크는 친구에게 보내지 마세요.</p>'+
    '<p id="quick-invite-help" class="muted" hidden>유효 시간 1시간. 친구가 링크와 별도로 받은 6자리 번호를 입력하면 바로 연결돼요. 같은 기기용 링크를 다시 만들면 그 기기의 이전 링크는 취소돼요.</p>'+
    '<button class="primary">일회용 초대 만들기</button></form>'+
    '<section id="issued" class="approval" hidden><label>한 번만 사용하는 링크<textarea id="link" readonly rows="3"></textarea></label>'+button('초대 링크 복사','copy-link')+'</section>'+
    '<section id="issued-iphone" class="approval quick-issue" hidden></section><section id="issued-home" class="approval quick-issue" hidden></section>'+
    '<div id="requests"></div><div id="invites"></div><section class="line"><h2>연결된 기기</h2><ul class="devices" id="devices"></ul></section>':'')+
    '<div class="device-alert"><label>이 기기 미리 알림<select id="device-reminder"><option value="">끄기</option><option value="10">10분 전</option><option value="30">30분 전</option><option value="60">1시간 전</option></select></label><p class="muted" role="status" id="alert-status"></p></div>'+
    updatePanel+installGuide+
    '<footer class="line">'+button('이 기기 연결 끊기','logout')+(owner?'<button class="danger" id="removeFriend" data-action="remove" hidden>친구 연결 해제</button>':'')+'</footer></div></div>';
  el('jump-access').onclick=()=>el('device-settings').scrollIntoView({block:'start'});
  const toggle=el('shared-editing');
  let confirmed, changing=false;
  function renderEditingSetting(){
    if(!toggle)return;
    toggle.checked=confirmed===true;
    toggle.indeterminate=confirmed===undefined;
    toggle.disabled=confirmed===undefined;
    if(changing)toggle.setAttribute('aria-disabled','true');
    else toggle.removeAttribute('aria-disabled');
  }
  schedule=mountSchedule(el('schedule-panel'),me,api,{
    onSharedEditing(value){
      confirmed=value;
      renderEditingSetting();
    },
  });
  if(owner)calendarImport=mountCalendarImport(el('device-settings'),api,()=>void schedule?.refresh());
  if(toggle){
    renderEditingSetting();
    toggle.addEventListener('change',async()=>{
      if(changing)return renderEditingSetting();
      const current=me, calendar=schedule, feedback=el('shared-editing-status');
      const sharedEditing=toggle.checked;
      changing=true;
      renderEditingSetting();
      feedback.textContent='설정을 저장하고 있어요.';
      try{
        const saved=await api('shared-editing',{sharedEditing});
        if(current===me){
          calendar.applySharedEditing(saved.sharedEditing);
          feedback.textContent='';
        }
      }catch(error){
        if(current===me)feedback.textContent=error.status&&error.status<500
          ? error.message : '저장 결과를 확인하지 못했어요. 설정을 다시 확인해 주세요.';
      }finally{
        if(current===me){
          changing=false;
          renderEditingSetting();
          void calendar.reload();
        }
      }
    });
  }
  disposeUpdates=mountUpdates(el('device-settings'),el('update-announcement'),canUpdate);
  openStream(me,websocket);
  await refresh();
}
function openStream(current,websocket){
  clearTimeout(reconnectTimer);
  stream?.close();
  const socket=stream=websocket
    ? new WebSocket(location.origin.replace(/^http/,'ws')+'/api/stream')
    : new EventSource('/api/stream');
  const active=()=>socket===stream&&current===me;
  const receive=type=>{
    if(!active())return;
    if(type==='expired')return disconnect();
    if(type==='devices')notice('새 기기가 연결되었습니다. 본인이 아니면 소유자에게 알려 주세요.');
    if(type==='events')void schedule?.refresh();
    if(type==='ready'||type==='access'){
      if(type==='ready'&&status.textContent==='서버에 다시 연결하고 있습니다.')notice();
      void schedule?.refresh();
      refresh().catch(e=>{if(active())notice(e.message)});
    }
  };
  const reconnect=async()=>{
    if(!active())return;
    notice('서버에 다시 연결하고 있습니다.');
    try{
      const state=await api('me');
      if(active()&&state.user?.id!==current.id)disconnect();
    }catch{if(active())notice('서버에 다시 연결하고 있습니다.')}
    if(active()&&(websocket||socket.readyState===EventSource.CLOSED))
      reconnectTimer=setTimeout(()=>{if(active())openStream(current,websocket)},3500);
  };
  if(websocket){
    socket.onmessage=event=>receive(JSON.parse(event.data).type);
    socket.onclose=event=>event.code===4001?receive('expired'):reconnect();
  }else{
    for(const type of ['ready','expired','devices','events','access'])
      socket.addEventListener(type,()=>receive(type));
    socket.onerror=reconnect;
  }
}
async function start(invite=''){
  const loading=++startRequest;
  notice();
  app.textContent='연결을 확인하고 있습니다.';
  let state;
  try {
    state=await api('me');
  } catch {
    if(loading!==startRequest)return;
    notice('서버에 연결하지 못했어요. 인터넷 연결을 확인한 뒤 다시 시도하세요.');
    const retry=document.createElement('button');
    retry.type='button';
    retry.textContent='다시 연결';
    retry.addEventListener('click',()=>start(invite),{once:true});
    app.replaceChildren(retry);
    return;
  }
  if(loading!==startRequest)return;
  me=state.user;lastInfo=null;
  if(!me)return connect(invite);
  try { await dashboard(state.transport==='websocket'); } catch (error) { notice(error.message); return; }
  if(invite)notice('이미 연결된 기기입니다. 새 기기에서 초대를 열어 주세요.');
}
function configureInvite(){
  const f=el('invite').elements;
  const friend=f.namedItem('target').value==='friend';
  const join=friend&&!lastInfo?.friendName;
  f.purpose.value=join?'join':'device';
  for(const option of f.purpose.options)option.disabled=option.value!==f.purpose.value;
  el('invite-method').hidden=!friend||join;
  f.quickDevice.disabled=!friend||join;
  f.quickDevice.value='';
  f.durationMinutes.value='10';
  configureInviteMethod();
  el('name').hidden=!join;
  f.namedItem('name').required=join;
  f.namedItem('name').value='';
}
function configureInviteMethod(){
  const f=el('invite').elements;
  const quick=Boolean(f.quickDevice.value)&&!f.quickDevice.disabled;
  el('invite-duration').hidden=quick||f.quickDevice.disabled;
  f.durationMinutes.disabled=quick||f.quickDevice.disabled;
  el('normal-invite-help').hidden=quick;
  el('quick-invite-help').hidden=!quick;
}
app.addEventListener('input',e=>{
  if(e.target.form?.id==='connect'&&e.target.name==='invite')configureConnect(true);
});
app.addEventListener('change',e=>{
  if(e.target.form?.id!=='invite')return;
  if(e.target.name==='target')configureInvite();
  if(e.target.name==='quickDevice')configureInviteMethod();
});
app.addEventListener('submit',async e=>{
  const f=e.target;
  if(!['connect','recover','invite'].includes(f.id)&&!f.dataset.request)return;
  e.preventDefault();
  const b=Object.fromEntries(new FormData(f)),submit=f.querySelector('button:not([type="button"])');
  submit.disabled=true;notice();
  try{
    if(f.id==='connect'){
      const {invite,quick}=readInvite(b.invite.trim());
      if(quick&&!/^[0-9]{6}$/.test(b.pin??''))throw Error('별도로 받은 6자리 번호를 입력하세요.');
      const data=await api('request',{invite,deviceName:b.deviceName,pin:quick?b.pin:undefined});
      if(data.connected)await start();
      else showPending(data);
    }else if(f.id==='recover'){
      if(!confirm('다른 소유자 기기를 해제하고 복구할까요?'))return;
      const data=await api('recover',b);
      app.innerHTML='<h1>새 복구 코드</h1><p>안전한 곳에 따로 보관하세요. 창을 닫으면 다시 볼 수 없습니다.</p><textarea readonly></textarea>'+button('보관했습니다','resume');
      app.querySelector('textarea').value=data.recovery;
    }else if(f.id==='invite'){
      const current=me;
      const quickDevice=quickDevices.has(b.quickDevice)?b.quickDevice:undefined;
      const data=await api('invite',{target:b.target,purpose:b.purpose,name:b.purpose==='join'?b.name.trim():undefined,
        durationMinutes:quickDevice?60:b.durationMinutes===undefined?undefined:Number(b.durationMinutes),quickDevice});
      if(current!==me||!f.isConnected)return;
      f.hidden=true;
      if(quickDevice){
        if(!/^[0-9]{6}$/.test(data.pin??''))throw Error('간편 초대 번호를 받지 못했어요. 새로 발급하세요.');
        showQuick(quickDevice,data);
        if(lastInfo)renderOwner();
      }else{
        el('issued').dataset.invite=data.id;
        el('issued').hidden=false;
        el('link').value=location.origin+'/#invite='+data.invite;
      }
      await refresh();
    }else if(f.dataset.request){
      await api('decide',{id:f.dataset.request,approve:true,code:b.code});
      await refresh();
    }
  }catch(err){
    if(f.id==='connect')f.elements.pin.value='';
    notice(err.message);await refresh().catch(()=>{});
  }
  finally{submit.disabled=false}
});
app.addEventListener('click',async e=>{
  const btn=e.target.closest('[data-action]');
  if(!btn)return;
  const {action,id}=btn.dataset;
  notice();
  try{
    if(action==='open-invite'){
      const form=el('invite');
      form.hidden=!form.hidden;
      configureInvite();
    }else if(['copy-link','copy-address'].includes(action)){
      await navigator.clipboard.writeText(action==='copy-link'?el('link').value:location.origin+'/');
      notice('복사했습니다.');
    }else if(['show-pin','hide-pin','copy-pin','copy-quick-link'].includes(action)){
      const issued=issuedQuick.get(id);
      if(!issued||issued.expires<=Date.now()){
        clearQuick(id);
        throw Error('만료된 초대예요. 새로 발급하세요.');
      }
      const reveal=el('reveal-'+id),field=el('pin-'+id);
      if(action==='show-pin'){
        field.value=issued.pin;
        reveal.hidden=false;
        btn.hidden=true;
        field.focus();
        return;
      }
      if(action==='hide-pin'){
        field.value='';
        reveal.hidden=true;
        const show=el('issued-'+id).querySelector('[data-action="show-pin"]');
        show.hidden=false;
        show.focus();
        return;
      }
      await navigator.clipboard.writeText(action==='copy-pin'?issued.pin:el('link-'+id).value);
      notice('복사했습니다.');
    }else if(action==='resume')await start();
    else if(action==='logout'){
      if(!confirm('다시 연결하려면 다른 소유자 기기나 복구 코드가 필요해요. 연결을 끊을까요?'))return;
      await api('logout',{});disconnect();
    }else{
      if(action==='reject')await api('decide',{id,approve:false});
      if(action==='cancel')await api('cancel',{id});
      if(action==='revoke'&&confirm('이 기기의 달력 접근을 해제할까요?'))await api('revoke',{id});
      if(action==='remove'&&confirm('친구의 모든 기기를 해제할까요?'))await api('remove-friend',{});
      await refresh();
    }
  }catch(err){notice(err.message)}
});
window.addEventListener('hashchange',()=>{
  const invite=takeInvite();
  if(!invite)return;
  if(me){
    notice('이미 연결된 기기입니다. 새 기기에서 초대를 열어 주세요.');
  }else if(waiting){
    notice('이 기기의 연결 승인을 먼저 마쳐 주세요.');
  }else if(el('connect')){
    el('connect').elements.invite.value=invite;
    configureConnect(true);
  }else{
    void start(invite);
  }
});
window.addEventListener('pagehide',clearQuickInvites);
window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
void start(takeInvite());
