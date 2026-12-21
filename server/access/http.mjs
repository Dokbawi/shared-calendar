import {createHash} from 'node:crypto';
import {createServer} from 'node:https';
import {releaseManifest} from '../release.mjs';
import {readFileSync} from 'node:fs';
import {Events,calendarTaskPath} from '../events/store.mjs';
import {maxImportRequestBytes} from '../../client/access/calendar-task.mjs';
import {Access} from './store.mjs';

const staticFiles = new Map([
  ['/', ['access/index.html', 'text/html']],
  ['/updates/panel.mjs', ['updates/panel.mjs','text/javascript']],
  ['/updates/release.mjs', ['updates/release.mjs','text/javascript']],
  ['/updates/panel.css', ['updates/panel.css','text/css']],
  ['/access.mjs', ['access/access.mjs', 'text/javascript']],
  ['/access/calendar-task.mjs', ['access/calendar-task.mjs', 'text/javascript']],
  ['/access/import-calendar.mjs', ['access/import-calendar.mjs', 'text/javascript']],
  ['/access.css', ['access/access.css', 'text/css']],
  ['/manifest.webmanifest', ['access/manifest.webmanifest','application/manifest+json']],
  ['/icon.svg', ['access/icon.svg','image/svg+xml']],
  ...[180,192,512].map(n=>['/calendar-'+n+'.png',['mobile/calendar-'+n+'.png','image/png']]),
  ['/sync/editor.mjs', ['sync/editor.mjs','text/javascript']],
  ['/sync/editor.css', ['sync/editor.css','text/css']],
  ['/dates/index.mjs', ['dates/index.mjs','text/javascript']],
  ['/mobile/reminders.mjs', ['mobile/reminders.mjs','text/javascript']],
  ['/reminders-sw.js', ['mobile/reminders-sw.js','text/javascript']],
  ['/calendar/month.mjs', ['calendar/month.mjs','text/javascript']],
  ['/calendar/occurrences.mjs', ['calendar/occurrences.mjs','text/javascript']],
  ['/calendar/month.css', ['calendar/month.css','text/css']],
].map(([url,[name,type]])=>[url,[readFileSync(new URL('../../client/'+name,import.meta.url)),type]]));
staticFiles.set('/release.json',[releaseManifest(path=>staticFiles.get(path)[0]),'application/json']);
const fail = (status,message)=>{throw Object.assign(new Error(message),{status})};
const cookie = '__Host-dualcal';
const sid = req=>req.headers.cookie?.match(/(?:^|; *)__Host-dualcal=([a-zA-Z0-9_-]+)/)?.[1];
const invalid = '연결이 해제되었어요. 새 초대를 받아 주세요.';
const challenge=token=>createHash('sha256').update('claim:'+token).digest('hex');
function setSession(res, token=''){
  res.setHeader('Set-Cookie', cookie+'='+token+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age='+(token?90*86400:0));
}
async function json(req,maxBytes=8192){
  if(req.headers['content-type']?.split(';')[0]!=='application/json')fail(415,'JSON만 사용할 수 있어요.');
  let size=0;
  const chunks=[];
  for await (const bytes of req){
    size+=bytes.length;
    if(size>maxBytes)fail(413,'요청이 너무 커요.');
    chunks.push(bytes);
  }
  let data;
  try{ data=JSON.parse(Buffer.concat(chunks).toString()); }catch{}
  if(!data || typeof data!=='object'||Array.isArray(data))fail(400,'입력을 확인해 주세요.');
  return data;
}
function limits(){
  const buckets=new Map();
  return (key,max)=>{
    const now=Date.now();
    if(buckets.size>2000){
      for(const [k,b] of buckets)if(b.until<=now)buckets.delete(k);
      if(buckets.size>2000&&!buckets.has(key))fail(429,'잠시 후 다시 시도해 주세요.');
    }
    const b=buckets.get(key);
    if(!b||b.until<=now)buckets.set(key,{n:1,until:now+60000});
    else if(++b.n>max)fail(429,'요청이 많아요. 1분 뒤 다시 시도해 주세요.');
  };
}

export function calendarServer({db,tls,origin,holidays}){
  const url=new URL(origin);
  if(url.origin!==origin || url.protocol!=='https:')throw Error('정확한 HTTPS 주소가 필요합니다.');
  const access=new Access(db), events=new Events(db), limit=limits(), streams=new Map();
  const members=db.prepare('SELECT id AS memberId, name FROM access_members ORDER BY role DESC');
  function notify(changed=false,quickChanged=false){
    for(const [res,token] of streams){
      const user=access.user(token);
      if(!user){
        res.end('event: expired\ndata: {}\n\n');
        streams.delete(res);
      }else if(changed && user.role==='owner')res.write('event: access\ndata: {}\n\n');
      else if(quickChanged && user.role==='friend')res.write('event: friend-invite\ndata: {}\n\n');
      else res.write(': keepalive\n\n');
    }
  }
  // All connected-device notifications pass through this membership check.
  function dispatch(memberId,event='devices'){
    let count=0;
    for(const [res,token] of streams){
      const active=access.user(token);
      if(active && (memberId===null || active.memberId===memberId)){
        res.write('event: '+event+'\ndata: {}\n\n');
        count++;
      }
    }
    return count;
  }
  const heartbeat=setInterval(()=>notify(),15000).unref();
  const server=createServer({...tls,minVersion:'TLSv1.2',requestTimeout:12000,headersTimeout:10000},async(req,res)=>{
    const reply=(status,body)=>{
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(body??{}));
    };
    try{
      res.setHeader('Cache-Control','no-store');
      res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('X-Frame-Options','DENY');
      res.setHeader('Content-Security-Policy',"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
      if(req.headers.host!==url.host)fail(403,'주소가 올바르지 않습니다.');
      const {pathname:path,searchParams:q}=new URL(req.url,origin);
      if(req.method==='GET'&&staticFiles.has(path)){
        const [bytes,type]=staticFiles.get(path);
        res.writeHead(200,{'Content-Type':type==='image/png'?type:type+'; charset=utf-8'});
        return res.end(bytes);
      }
      const ip=req.socket.remoteAddress;
      limit(ip,300);
      if(req.headers['sec-fetch-site']==='cross-site'||(req.headers.origin&&req.headers.origin!==origin))fail(403,'이 주소에서는 허용되지 않아요.');
      if(req.method==='GET'){
        const token=sid(req),user=token&&access.user(token);
        if(path==='/api/me')return reply(200,{user:user||null});
        if(!user)fail(401,invalid);
        if(path==='/api/events'){
          const body={events:events.list(user)};
          if(q.get('members')==='1'){
            body.members=members.all();
            body.sharedEditing=events.sharedEditing;
          }
          return reply(200,body);
        }
        const eventId=path.match(/^\/api\/events\/([^/]+)$/)?.[1];
        if(eventId)return reply(200,{event:events.detail(user,eventId)});
        if(path==='/api/access')return reply(200,access.info(user));
        if(path==='/api/friend-invite')return reply(200,access.friendInviteInfo(user));
        if(path==='/api/stream'){
          if([...streams.values()].filter(t=>t===token).length>=8)fail(429,'열린 창이 너무 많아요.');
          res.writeHead(200,{'Content-Type':'text/event-stream','X-Accel-Buffering':'no'});
          streams.set(res,token);
          res.on('close',()=>streams.delete(res));
          res.write('event: ready\ndata: {}\n\n');
          return;
        }
        if(path==='/api/holidays'&&holidays){
          const year=Number(q.get('year'));
          if(!Number.isInteger(year)||year<1900||year>2100)fail(400,'연도를 확인해 주세요.');
          const result=await holidays(year);
          if(!access.user(token))fail(401,invalid);
          return reply(200,result);
        }
        fail(404,'찾을 수 없어요.');
      }
      if(req.method!=='POST'||req.headers.origin!==origin)fail(403,'요청 출처를 확인할 수 없어요.');
      if(path===calendarTaskPath){
        const token=sid(req),owner=token&&access.user(token);
        if(!owner)fail(401,invalid);
        if(owner.role!=='owner')fail(403,'소유자만 일정을 가져올 수 있어요.');
        limit(owner.memberId+path,12);
        const body=await json(req,maxImportRequestBytes),active=access.user(token);
        if(!active)fail(401,invalid);
        const result=events.importCalendarTask(active,body);
        if(body.action==='save'&&result.added)dispatch(body.visibility==='shared'?null:active.memberId,'events');
        return reply(200,result);
      }
      const b=await json(req);
      const token=sid(req),user=token&&access.user(token);
      let result;
      if(path==='/api/request'||path==='/api/recover'||path==='/api/claim'){
        if(user)fail(409,'이미 연결된 기기입니다.');
        limit(ip+path,path==='/api/claim'?100:12);
        if(path==='/api/request'){
          result=access.request(b.invite,b.deviceName,b.pin);
          if(result.pending){
            // Keep the bearer secret in a host-only, script-inaccessible cookie.
            const seconds=Math.max(0,Math.ceil((result.expires-Date.now())/1000));
            res.setHeader('Set-Cookie','__Host-claim='+result.pending+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age='+seconds);
            result.pending=challenge(result.pending);
          }
        }
        if(path==='/api/recover')result=access.recover(b.recovery,b.deviceName);
        if(path==='/api/claim'){
          const key=req.headers.cookie?.match(/(?:^|; *)__Host-claim=([a-zA-Z0-9_-]{43})(?:;|$)/)?.[1];
          if(!key||b.pending!==challenge(key))fail(403,'처음 요청한 기기와 앱에서 계속해 주세요.');
          result=access.claim(key);
        }
        if(result.session){
          setSession(res,result.session);
          res.appendHeader('Set-Cookie','__Host-claim=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0');
          dispatch(access.user(result.session).memberId);
          result={connected:true,...(result.recovery?{recovery:result.recovery}:{})};
        }
        if(!result.waiting)notify(true,path==='/api/recover');
        return reply(200,result);
      }
      if(!user)fail(401,invalid);
      if(path==='/api/events'){
        const {body,notifyMemberId}=events.mutate(user,b);
        if(notifyMemberId!==undefined)dispatch(notifyMemberId,'events');
        return reply(200,body);
      }
      if(path==='/api/shared-editing'){
        if(events.setSharedEditing(user,b.sharedEditing))dispatch(null,'events');
        return reply(200,{sharedEditing:b.sharedEditing});
      }
      if(path==='/api/friend-invite'){
        limit(user.memberId+path,12);
        result=access.friendInvite(user,b);
        notify(true,true);
        return reply(200,result);
      }
      let quickChanged=false;
      if(path==='/api/logout'){
        access.logout(user);
        setSession(res);
      }else{
        if(user.role!=='owner')fail(403,'소유자만 관리할 수 있어요.');
        switch(path){
          case '/api/invite':
            result=access.invite(user,{target:b.target,name:b.name,purpose:b.purpose,durationMinutes:b.durationMinutes,quick:b.quick,quickDevice:b.quickDevice,replaceQuickId:b.replaceQuickId});
            quickChanged=b.quick===true;
            break;
          case '/api/cancel': quickChanged=access.cancel(user,b.id);break;
          case '/api/decide':
            if(typeof b.approve!=='boolean')fail(400,'승인 여부가 필요합니다.');
            access.decide(user,b.id,b.approve,b.code);break;
          case '/api/revoke':access.revoke(user,b.id);break;
          case '/api/remove-friend':access.removeFriend(user);break;
          default:fail(404,'찾을 수 없어요.');
        }
      }
      notify(true,quickChanged);
      reply(200,result);
    }catch(e){
      if(e.inviteRemoved)notify(true,true);
      if(res.headersSent)return res.end();
      if(Number.isInteger(e.status)&&e.status>=400&&e.status<500)return reply(e.status,{error:e.message});
      reply(500,{error:'처리할 수 없어요. 잠시 후 다시 시도해 주세요.'});
    }
  });
  server.notifyDevices=dispatch;
  server.once('close',()=>clearInterval(heartbeat));
  return server;
}
