import {mountSchedule} from '/sync/editor.mjs';
import {installGuide, mountUpdates, updatePanel} from '/updates/panel.mjs';
import {importPanel, mountCalendarImport} from '/access/import-calendar.mjs';

const app=document.querySelector('#app'), status=document.querySelector('#status');
let stream,me,waiting,claimTimer,lastInfo,schedule,reconnectTimer,disposeUpdates,calendarImport,desktopFrame;
let updateBlockingRequests=0;
let accessRefresh=0,startRequest=0;
let issuedQuick;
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
  if(document.hidden)return;
  const now=Date.now();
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
    '<form id="connect"><label>초대 링크<input type="password" name="invite" autocomplete="off" required placeholder="받은 링크 붙여넣기"></label>'+
    '<label id="connect-pin" hidden>간편 초대 6자리 번호<input type="password" name="pin" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="off" disabled placeholder="별도로 받은 번호"></label>'+device+
    '<button class="primary">연결 요청</button></form>'+
    '<details><summary>소유자 기기 복구</summary><p>이전 소유자 기기와 초대가 모두 해제됩니다. 새 복구 코드를 안전하게 보관하세요.</p>'+
    '<form id="recover"><label>일회용 복구 코드<input name="recovery" type="password" required autocomplete="off"></label>'+device+
    '<button>이 기기에서 복구</button></form></details>'+installGuide;
  el('connect').elements.invite.value=invite;
  configureConnect();
}
function disconnect(){
  clearQuick();
  stream?.close();stream=null;clearTimeout(claimTimer);clearTimeout(reconnectTimer);
  disposeUpdates?.();disposeUpdates=null;
  calendarImport?.dispose();calendarImport=null;
  desktopFrame?.dispose();desktopFrame=null;
  schedule?.dispose();schedule=null;me=null;waiting=null;lastInfo=null;
  connect();notice('연결이 해제되었어요. 새 초대를 받아 주세요.');
}
const defaultFrame={color:'#24584b',width:2};
const framePanel=`<section id="desktop-frame" class="line desktop-frame" aria-labelledby="desktop-frame-title">
  <h2 id="desktop-frame-title">창 테두리</h2>
  <fieldset id="desktop-frame-controls" aria-labelledby="desktop-frame-title" disabled>
    <div class="desktop-frame-sample">
      <div id="desktop-frame-preview" aria-hidden="true"><span></span></div>
      <small>미리보기</small>
    </div>
    <label>색상<input id="desktop-frame-color" type="color" value="#24584b"></label>
    <label>두께<select id="desktop-frame-width">
      <option value="1">1 px</option><option value="2" selected>2 px</option>
      <option value="3">3 px</option><option value="4">4 px</option>
    </select></label>
    <button type="button" id="desktop-frame-reset">기본값으로</button>
  </fieldset>
  <p id="desktop-frame-contrast" class="muted" hidden>고대비 모드에서는 Windows 시스템 색을 표시해요.</p>
  <p id="desktop-frame-status" class="muted" role="status"></p>
  <button type="button" id="desktop-frame-retry" hidden>다시 시도</button>
</section>`;
function frameBridge(){
  const version=window.calendarDesktopVersion;
  const bridge=window.chrome?.webview;
  if(typeof version!=='string'||!/^\d+\.\d+\.\d+$/.test(version)||
    typeof bridge?.postMessage!=='function'||typeof bridge?.addEventListener!=='function')return null;
  const [major,minor,patch]=version.split('.').map(Number);
  return major>0||minor>7||(minor===7&&patch>=3)?bridge:null;
}
function requestFrame(bridge, action, values, signal){
  const type='calendar-desktop', id=crypto.randomUUID();
  const request=AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  return new Promise((resolve,reject)=>{
    function receive(event){
      const data=event.data;
      if(data?.type===type&&data.id===id)finish(resolve,data);
    }
    function aborted(){finish(reject,request.reason);}
    function finish(settle,result){
      bridge.removeEventListener('message',receive);
      request.removeEventListener('abort',aborted);
      settle(result);
    }
    if(request.aborted)return aborted();
    request.addEventListener('abort',aborted,{once:true});
    bridge.addEventListener('message',receive);
    try{bridge.postMessage({type,id,action,...values});}
    catch(error){finish(reject,error);}
  });
}
function mountDesktopFrame(bridge){
  const lifecycle=new AbortController(), {signal}=lifecycle;
  const controls=el('desktop-frame-controls'), color=el('desktop-frame-color'), width=el('desktop-frame-width');
  const preview=el('desktop-frame-preview'), feedback=el('desktop-frame-status');
  const contrast=el('desktop-frame-contrast'), reset=el('desktop-frame-reset'), retry=el('desktop-frame-retry');
  let ready=false, busy=false, failed;
  const values=()=>({color:color.value,width:Number(width.value)});
  function paint(){
    preview.style.setProperty('--frame-color',color.value);
    preview.style.setProperty('--frame-width',width.value+'px');
  }
  async function change(next){
    if(busy)return;
    const previousFocus=document.activeElement;
    busy=true;
    controls.disabled=true;
    retry.hidden=true;
    feedback.textContent=next?'테두리 설정을 저장하고 있어요.':'테두리 설정을 불러오고 있어요.';
    try{
      const reply=await requestFrame(bridge,next?'frame-set':'frame-get',next,signal);
      if(signal.aborted)return;
      if(reply.ok!==true||typeof reply.color!=='string'||!/^#[\da-f]{6}$/i.test(reply.color)||
        ![1,2,3,4].includes(reply.width)||typeof reply.highContrast!=='boolean')throw Error('Invalid frame settings');
      color.value=reply.color;
      width.value=String(reply.width);
      contrast.hidden=!reply.highContrast;
      preview.classList.toggle('desktop-frame-high-contrast',reply.highContrast);
      paint();
      ready=true;
      failed=undefined;
      feedback.textContent=next?'이 PC에 저장했어요.':'';
    }catch{
      if(signal.aborted)return;
      failed=next;
      retry.hidden=false;
      feedback.textContent=next?'테두리 설정을 저장하지 못했어요.':'테두리 설정을 불러오지 못했어요.';
    }finally{
      busy=false;
      if(!signal.aborted){
        controls.disabled=!ready;
        const focus=previousFocus===retry?(retry.hidden?color:retry):previousFocus;
        if(document.activeElement===document.body&&(focus===retry||controls.contains(focus)))focus.focus();
      }
    }
  }
  function save(){
    paint();
    void change(values());
  }
  color.addEventListener('input',paint,{signal});
  color.addEventListener('change',save,{signal});
  width.addEventListener('change',save,{signal});
  reset.addEventListener('click',()=>{
    color.value=defaultFrame.color;
    width.value=String(defaultFrame.width);
    save();
  },{signal});
  retry.addEventListener('click',()=>void change(failed),{signal});
  paint();
  void change();
  return {
    dispose:()=>lifecycle.abort(),
    isBusy:()=>busy||document.activeElement===color||document.activeElement===width,
  };
}
function readInvite(value){
  if(!value.includes('://'))return {invite:value,quick:false};
  let url;
  try{url=new URL(value)}catch{}
  const params=new URLSearchParams(url?.hash.slice(1));
  const invite=params.get('invite');
  if(url?.origin!==location.origin||!invite)throw Error('이 달력의 초대 링크를 넣어 주세요.');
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
function clearQuick(){
  issuedQuick=null;
  const card=el('issued-quick');
  if(card){
    card.replaceChildren();
    card.hidden=true;
  }
}
function showQuick(data){
  if(!/^[A-Za-z0-9_-]{43}$/.test(data.invite??'')||!/^[0-9]{6}$/.test(data.pin??'')){
    throw Error('간편 초대를 받지 못했어요. 서버 업데이트를 확인해 주세요.');
  }
  issuedQuick=data;
  const card=el('issued-quick');
  card.innerHTML='<h2>간편 초대 링크와 번호</h2>'+
    '<label>간편 초대 링크<textarea id="link-quick" readonly rows="3"></textarea></label>'+
    '<p>링크를 보낸 뒤 6자리 번호는 통화 등 다른 수단으로 전달하세요. 전달을 마치면 링크와 번호를 숨겨 주세요. 다시 보려면 교체해야 합니다.</p>'+
    '<div class="actions">'+button('초대 링크 복사','copy-quick-link')+button('6자리 번호 보기','show-pin')+
    button('링크와 번호 숨기기','close-quick')+'</div>'+
    '<div id="reveal-quick" hidden><label>6자리 번호<input id="pin-quick" readonly autocomplete="off"></label>'+
    '<div class="actions">'+button('번호 복사','copy-pin')+button('번호 숨기기','hide-pin')+'</div></div>';
  el('link-quick').value=location.origin+'/#invite='+data.invite+'&quick=1';
  card.hidden=false;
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
  const {requests,devices,invites,quickInvite}=lastInfo;
  el('requests').innerHTML=requests.map(r=>'<section class="approval"><header><h2>기기 연결 승인</h2>'+counter(r.expires)+'</header>'+
    '<p>'+(r.target==='owner'?'소유자 권한 · ':'친구 · ')+esc(r.name)+' · '+esc(r.deviceName)+(r.purpose==='join'?' · 첫 참여':' · 기기 추가')+'</p><p class="code">'+pretty(r.code)+'</p><form id="verify-'+esc(r.id)+'" data-request="'+esc(r.id)+'">'+
    '<label>통화로 확인한 숫자<input name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autocomplete="off" placeholder="6자리"></label>'+
    '<div class="actions">'+button('거절','reject',r.id)+'<button class="primary">승인</button></div></form></section>').join('');
  el('invites').innerHTML=invites.map(i=>'<section class="approval"><header><h2>'+
    (i.target==='owner'?'소유자 권한 · ':'친구 · ')+esc(i.name)+' 초대</h2>'+counter(i.expires)+'</header>'+
    '<div class="actions">'+button('초대 취소','cancel',i.id)+'</div></section>').join('');
  el('active-quick').hidden=!quickInvite;
  el('active-quick').innerHTML=quickInvite?'<h2>친구 · '+esc(quickInvite.name)+' 간편 초대 사용 중</h2>'+
    '<p>같은 링크와 6자리 번호로 기기를 추가할 수 있어요. 해제하면 새 기기 연결이 막혀요. 이미 연결된 기기는 아래 목록에서 따로 해제할 수 있어요.</p>'+
    '<div class="actions">'+button('간편 초대 교체','replace-quick',quickInvite.id)+
    button('간편 초대 해제','revoke-quick',quickInvite.id)+'</div>':'';
  configureInviteMethod();
  el('devices').innerHTML=devices.map(d=>'<li><div>'+esc(d.deviceName)+'<small>'+esc(d.name)+' · '+(me.id===d.id?'이 기기':'연결됨')+'</small></div>'+
    (me.id===d.id?'':button('해제','revoke',d.id))+'</li>').join('');
  el('removeFriend').hidden=!lastInfo.friendName;
  tick();
}
function renderFriendInvite(active){
  const panel=el('friend-quick');
  panel.hidden=false;
  panel.innerHTML='<h2>내 기기 추가</h2>'+
    (active?'<p>간편 초대를 사용 중이에요. 필요하면 새 링크와 번호로 교체하거나 초대를 해제할 수 있어요.</p>'+
       '<div class="actions">'+button('간편 초대 교체','replace-quick',active.id)+
       button('간편 초대 해제','revoke-quick',active.id)+'</div>'
      :'<p>링크와 6자리 번호로 내 기기를 추가할 수 있어요.</p>'+
       button('내 기기 간편 초대 만들기','create-friend-invite','','primary'));
}
async function refresh(){
  if(!me)return;
  const current=me, revision=++accessRefresh;
  const owner=current.role==='owner';
  const data=await api(owner?'access':'friend-invite').catch(error=>{
    if(!owner&&error.status===404)return null;
    throw error;
  });
  if(!data)return;
  if(current!==me||revision!==accessRefresh)return;
  if(issuedQuick&&data.quickInvite?.id!==issuedQuick.id)clearQuick();
  if(JSON.stringify(lastInfo)===JSON.stringify(data))return;
  lastInfo=data;
  if(!owner){
    renderFriendInvite(data.quickInvite);
    return;
  }
  if(!data.invites.some(i=>String(i.id)===el('issued').dataset.invite)){
    el('issued').hidden=true;el('link').value='';
  }
  renderOwner();
}
function canUpdate(){
  if(!me||waiting||updateBlockingRequests||calendarImport?.isBusy()||desktopFrame?.isBusy())return false;
  if(issuedQuick)return false;
  if(app.querySelector('dialog[open],#invite:not([hidden]),#recover,#connect'))return false;
  const now=Date.now();
  return !Array.from(app.querySelectorAll('#issued:not([hidden]),#requests [data-until]')).some(node=>
    node.id==='issued'||Number(node.dataset.until)>now);
}
async function dashboard(websocket){
  const owner=me.role==='owner';
  const bridge=frameBridge();
  document.getElementById('jump-access').hidden=false
  schedule?.dispose();
  disposeUpdates?.();
  calendarImport?.dispose();calendarImport=null;
  desktopFrame?.dispose();desktopFrame=null;
  app.innerHTML='<div class="schedule-dashboard"><section id="schedule-panel" aria-labelledby="schedule-heading"></section>'+
   '<div class="schedule-access" id="device-settings"><h1>공유와 기기</h1><p>'+esc(me.name)+' · '+(owner?'소유자':'친구')+'</p>'+
   (bridge?framePanel:'')+
   '<section class="share-actions">'+button('달력 주소 복사','copy-address')+(owner?button('기기 초대','open-invite','','primary'):'')+'</section>'+
   (owner?'<section class="line shared-editing"><label>공유 일정 함께 편집<input id="shared-editing" type="checkbox" role="switch" aria-describedby="shared-editing-help" disabled></label>'+
    '<p class="muted" id="shared-editing-help">끄면 상대가 쓴 일정은 읽기만 할 수 있어요. 공개 범위는 작성자만 바꿀 수 있어요.</p>'+
    '<p class="shared-editing-status" id="shared-editing-status" role="status"></p></section>'+importPanel:'')+
   (owner?'<form id="invite" hidden><label>연결할 사람<select name="target"><option value="friend">친구</option><option value="owner">나</option></select></label>'+
    '<label>초대 용도<select name="purpose"><option value="join">친구 첫 참여</option><option value="device">기존 멤버의 기기 추가</option></select></label>'+
    '<label id="invite-method" hidden>초대 방식<select name="quick" disabled><option value="">일반 초대</option><option value="1">간편 초대</option></select></label>'+
    '<label id="invite-duration" hidden>초대 유효 시간<select name="durationMinutes" disabled><option value="10">10분</option><option value="60">1시간</option></select></label>'+
    '<label id="name">친구 이름<input name="name" maxlength="24" placeholder="첫 초대 시 입력"></label>'+
    '<p id="normal-invite-help" class="muted">같은 사람에게 일반 초대를 재발급하면 이전 일반 초대와 대기 요청이 취소됩니다. 내 기기용 링크는 친구에게 보내지 마세요.</p>'+
    '<p id="quick-invite-help" class="muted" hidden>해제할 때까지 같은 링크와 별도로 받은 번호로 새 기기를 연결할 수 있어요. 번호를 5번 틀리면 링크가 무효가 돼요.</p>'+
    '<p id="active-quick-hint" class="muted" hidden>이미 간편 초대가 있어요. 기존 링크를 쓰거나 아래에서 교체하세요.</p>'+
    '<button class="primary" id="invite-submit">일회용 초대 만들기</button></form>'+
    '<section id="issued" class="approval" hidden><label>한 번만 사용하는 링크<textarea id="link" readonly rows="3"></textarea></label>'+button('초대 링크 복사','copy-link')+'</section>'+
    '<section id="active-quick" class="approval quick-issue" hidden></section>'+
    '<div id="requests"></div><div id="invites"></div><section class="line"><h2>연결된 기기</h2><ul class="devices" id="devices"></ul></section>':'')+
    (owner?'':'<section id="friend-quick" class="approval quick-issue" hidden></section>')+
    '<section id="issued-quick" class="approval quick-issue" hidden></section>'+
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
  if(bridge)desktopFrame=mountDesktopFrame(bridge);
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
    if(type==='friend-invite')refresh().catch(e=>{if(active())notice(e.message)});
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
    for(const type of ['ready','expired','devices','events','access','friend-invite'])
      socket.addEventListener(type,()=>receive(type));
    socket.onerror=reconnect;
  }
}
async function start(invite=''){
  const loading=++startRequest;
  notice();
  desktopFrame?.dispose();desktopFrame=null;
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
  f.quick.disabled=!friend||join;
  f.quick.value='';
  f.durationMinutes.value='10';
  configureInviteMethod();
  el('name').hidden=!join;
  f.namedItem('name').required=join;
  f.namedItem('name').value='';
}
function configureInviteMethod(){
  const f=el('invite').elements;
  const quick=Boolean(f.quick.value)&&!f.quick.disabled;
  el('invite-duration').hidden=quick||f.quick.disabled;
  f.durationMinutes.disabled=quick||f.quick.disabled;
  el('normal-invite-help').hidden=quick;
  el('quick-invite-help').hidden=!quick;
  const active=quick&&Boolean(lastInfo?.quickInvite);
  el('active-quick-hint').hidden=!active;
  const submit=el('invite-submit');
  submit.hidden=active;
  submit.textContent=quick?'간편 초대 만들기':'일회용 초대 만들기';
}
app.addEventListener('input',e=>{
  if(e.target.form?.id==='connect'&&e.target.name==='invite')configureConnect(true);
});
app.addEventListener('change',e=>{
  if(e.target.form?.id!=='invite')return;
  if(e.target.name==='target')configureInvite();
  if(e.target.name==='quick')configureInviteMethod();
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
      const quick=b.quick==='1';
      const options=quick?{quick:true}:{
        name:b.purpose==='join'?b.name.trim():undefined,
        durationMinutes:b.durationMinutes===undefined?undefined:Number(b.durationMinutes),
      };
      const data=await api('invite',{target:b.target,purpose:b.purpose,...options});
      if(current!==me||!f.isConnected)return;
      f.hidden=true;
      if(quick){
        showQuick(data);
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
      if(!issuedQuick)throw Error('링크와 번호가 필요하면 간편 초대를 교체하세요.');
      const reveal=el('reveal-quick'),field=el('pin-quick');
      if(action==='show-pin'){
        field.value=issuedQuick.pin;
        reveal.hidden=false;
        btn.hidden=true;
        field.focus();
        return;
      }
      if(action==='hide-pin'){
        field.value='';
        reveal.hidden=true;
        const show=el('issued-quick').querySelector('[data-action="show-pin"]');
        show.hidden=false;
        show.focus();
        return;
      }
      await navigator.clipboard.writeText(action==='copy-pin'?issuedQuick.pin:el('link-quick').value);
      notice('복사했습니다.');
    }else if(action==='close-quick'){
      clearQuick();
      (el('active-quick')??el('friend-quick')).querySelector('button')?.focus();
    }else if(action==='create-friend-invite'){
      const current=me;
      btn.disabled=true;
      try{
        const data=await api('friend-invite',{action:'create'});
        if(current===me)showQuick(data);
      }finally{
        btn.disabled=false;
        await refresh().catch(()=>{});
      }
    }else if(action==='replace-quick'){
      if(!confirm('간편 초대를 교체할까요? 이전 링크와 번호로는 새 기기를 연결할 수 없어요.'))return;
      const current=me;
      btn.disabled=true;
      try{
        const data=current?.role==='friend'
          ?await api('friend-invite',{action:'replace',id})
          :await api('invite',{target:'friend',purpose:'device',quick:true,replaceQuickId:id});
        if(current===me)showQuick(data);
      }finally{
        btn.disabled=false;
        await refresh().catch(()=>{});
      }
    }else if(action==='revoke-quick'){
      if(confirm('간편 초대를 해제할까요? 이전 링크로 새 기기를 연결할 수 없고, 연결된 기기는 계속 사용할 수 있어요.')){
        btn.disabled=true;
        try{
          if(me?.role==='friend')await api('friend-invite',{action:'revoke',id});
          else await api('cancel',{id});
          if(issuedQuick?.id===id)clearQuick();
        }finally{
          btn.disabled=false;
          await refresh().catch(()=>{});
        }
      }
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
window.addEventListener('pagehide',event=>{
  clearQuick();
  if(!event.persisted){
    desktopFrame?.dispose();desktopFrame=null;
  }
});
window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
void start(takeInvite());
