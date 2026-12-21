import {DurableObject} from 'cloudflare:workers'
import {createHash, timingSafeEqual} from 'node:crypto'
import {Buffer} from 'node:buffer'
import {Access} from '../access/store.mjs'
import {Events,calendarTaskPath} from '../events/store.mjs'
import {maxImportRequestBytes} from '../../client/access/calendar-task.mjs'
import {createHolidays} from '../holidays/index.mjs'
import {database} from './database.mjs'
import {assets} from './assets.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')
const fail = (status, message) => {throw Object.assign(new Error(message), {status})}
const invalid = '연결이 해제되었어요. 새 초대를 받아 주세요.'
const local = url => url.hostname==='127.0.0.1' || url.hostname==='localhost'
const json = (value, status=200, headers) => Response.json(value ?? {},{status,headers})
const missing = () => json({error:'찾을 수 없어요.'},404)
const sessionCookie = (name, token, age) =>
  '__Host-'+name+'='+token+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age='+age

function failure(error, url) {
  if(Number.isInteger(error.status) && error.status>=400 && error.status<500)
    return json({error:error.message},error.status)
  if(local(url)) console.error('Local calendar runtime:', error.name, error.message)
  return json({error:'처리할 수 없어요. 잠시 후 다시 시도해 주세요.'},500)
}
function authorizeSetup(request, env) {
  const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('Authorization') || '')
  if (!bearer || !/^[a-f0-9]{64}$/.test(env.BOOTSTRAP_HASH ?? '') ||
      !timingSafeEqual(Buffer.from(digest(bearer[1])),Buffer.from(env.BOOTSTRAP_HASH)))
    fail(404,'찾을 수 없어요.')
}
function safeResponse(response, url) {
  if(response.status===101) return response
  const headers=new Headers(response.headers)
  const ws=url.origin.replace(/^http/,'ws')
  headers.set('Cache-Control','private, no-store')
  headers.set('Referrer-Policy','no-referrer')
  headers.set('X-Content-Type-Options','nosniff')
  headers.set('X-Frame-Options','DENY')
  headers.set('Content-Security-Policy',"default-src 'self'; connect-src 'self' "+ws+"; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'")
  return new Response(response.body,{status:response.status,headers})
}

// Binaries are private Worker modules, never part of the public web cache.
const desktopFiles = {
  '/api/desktop/release': 'release',
  '/api/desktop/package': 'package',
  '/api/desktop/install': 'install',
}
async function route(request,env,url,desktop) {
  const path=url.pathname
  if(url.origin!==env.CALENDAR_ORIGIN || (url.protocol!=='https:' && !local(url)))
    return json({error:'서버 주소를 확인해 주세요.'},403)
  if(request.method==='GET' && (Object.hasOwn(assets,path) || path==='/release.json')){
    const file=new URL(path==='/'?'/index.html':path,url.origin)
    const response=await env.ASSETS.fetch(new Request(file))
    if(!response.ok) return missing()
    if(path.endsWith('.mjs') || path.endsWith('.js')){
      return new Response(response.body,{headers:{'Content-Type':'text/javascript; charset=utf-8'}})
    }
    return response
  }
  if(!path.startsWith('/api/')) return missing()
  const origin=request.headers.get('Origin')
  if(request.headers.get('Sec-Fetch-Site')==='cross-site' ||
      ((origin!==null || request.method!=='GET' || path==='/api/stream') && origin!==url.origin))
    fail(403,'요청 출처를 확인할 수 없어요.')
  if (request.method!=='GET' && request.method!=='POST') return missing()
  if (path==='/api/bootstrap') authorizeSetup(request,env)
  // Reject anonymous probes without waking the calendar or touching its database.
  const hasCookie = /(?:^|; *)__Host-dualcal=[a-zA-Z0-9_-]{43}(?:;|$)/.test(request.headers.get('Cookie') || '')
  if (!hasCookie) {
    if (request.method==='GET' && path==='/api/me') return json({user:null,transport:'websocket'})
    if (request.method!=='POST' || !['/api/bootstrap','/api/request','/api/claim','/api/recover'].includes(path))
      fail(401,invalid)
  }
  // Never let a request choose a room or create a new owner namespace.
  const room=env.CALENDAR.getByName('calendar')
  const response=await room.fetch(request)
  if (response.status!==204 || request.method!=='GET' || !Object.hasOwn(desktopFiles,path))
    return response
  if (!desktop) return missing()
  const file=desktopFiles[path]
  if (file==='release') return json(desktop.release)
  const filename=file==='install'?'SharedCalendar-Windows.zip':'SharedCalendar-Update.zip'
  return new Response(desktop[file],{headers:{
    'Content-Type':'application/zip',
    'Content-Disposition':'attachment; filename="'+filename+'"',
  }})
}

export const calendarWorker = desktop => ({
  async fetch(request,env) {
    const url=new URL(request.url)
    try {return safeResponse(await route(request,env,url,desktop),url)}
    catch(error){return safeResponse(failure(error,url),url)}
  }
})
export default calendarWorker()

async function bodyOf(request, maxBytes=8192) {
  if(request.headers.get('Content-Type')?.split(';')[0]!=='application/json')
    fail(415,'JSON만 사용할 수 있어요.')
  const chunks=[]
  let size=0
  for await(const chunk of request.body ?? []) {
    size+=chunk.byteLength
    if(size>maxBytes) fail(413,'요청이 너무 커요.')
    chunks.push(chunk)
  }
  let body
  try { body=JSON.parse(Buffer.concat(chunks).toString()) } catch {}
  if(!body || typeof body!=='object' || Array.isArray(body)) fail(400,'입력을 확인해 주세요.')
  return body
}

export class CalendarRoom extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env)
    const db=database(ctx.storage)
    this.access=new Access(db)
    this.events=new Events(db)
    this.holidays=createHolidays(db,{serviceKey:env.KASI_SERVICE_KEY ?? ''})
    this.members=db.prepare('SELECT id AS memberId, name FROM access_members ORDER BY role DESC')
    this.expiry=db.prepare('SELECT expires FROM access_devices WHERE id=?')
    this.buckets=new Map()
  }
  limit(key,max) {
    const now=Date.now()
    if (this.buckets.size>=2000) {
      for(const [k,v] of this.buckets) if(v.until<=now) this.buckets.delete(k)
      if(this.buckets.size>=2000 && !this.buckets.has(key)) fail(429,'잠시 후 다시 시도해 주세요.')
    }
    const bucket=this.buckets.get(key)
    if(!bucket || bucket.until<=now) this.buckets.set(key,{until:now+60000,n:1})
    else if(++bucket.n>max) fail(429,'요청이 많아요. 1분 뒤 다시 시도해 주세요.')
  }
  async fetch(request) {
    const url=new URL(request.url)
    try {
      const ip=request.headers.get('CF-Connecting-IP') || 'local'
      this.limit(ip,300)
      const path=url.pathname
      if(request.method==='POST' && ['/api/request','/api/recover','/api/claim'].includes(path))
        this.limit(ip+path,path==='/api/claim'?100:12)
      const cookies=request.headers.get('Cookie') || ''
      const token=cookies.match(/(?:^|; *)__Host-dualcal=([a-zA-Z0-9_-]{43})(?:;|$)/)?.[1]
      if(path===calendarTaskPath && request.method==='POST'){
        const owner=token && this.access.user(token)
        if(!owner) fail(401,invalid)
        if(owner.role!=='owner') fail(403,'소유자만 일정을 가져올 수 있어요.')
        this.limit(owner.memberId+path,12)
        const body=await bodyOf(request,maxImportRequestBytes)
        const active=this.access.user(token)
        if(!active) fail(401,invalid)
        const result=this.events.importCalendarTask(active,body)
        if(body.action==='save' && result.added)
          this.notify('events',body.visibility==='shared'?null:active.memberId)
        return json(result)
      }
      const body=request.method==='POST'?await bodyOf(request):null
      const user=token && this.access.user(token)
      if(request.method==='GET'){
        if(path==='/api/me') return json({user:user||null,transport:'websocket'})
        if(!user) fail(401,invalid)
        if(Object.hasOwn(desktopFiles,path)) return new Response(null,{status:204})
        if(path==='/api/stream') return this.connect(request,user)
        if(path==='/api/events'){
          const events=this.events.list(user)
          return json(url.searchParams.get('members')==='1'
            ?{events,members:this.members.all(),sharedEditing:this.events.sharedEditing}:{events})
        }
        const id=path.match(/^\/api\/events\/([^/]+)$/)?.[1]
        if(id) return json({event:this.events.detail(user,id)})
        if(path==='/api/access') return json(this.access.info(user))
        if(path==='/api/friend-invite') return json(this.access.friendInviteInfo(user))
        if(path==='/api/holidays'){
          const year=Number(url.searchParams.get('year'))
          if(!Number.isInteger(year)||year<1900||year>2100) fail(400,'연도를 확인해 주세요.')
          const result=await this.holidays(year)
          if(!this.access.user(token)) fail(401,invalid)
          return json(result)
        }
        return missing()
      }
      if(request.method!=='POST') return missing()
      if(path==='/api/bootstrap') {
        authorizeSetup(request,this.env)
        return json(this.access.setup(body.name))
      }
      if(['/api/request','/api/recover','/api/claim'].includes(path)) {
        if(user) fail(409,'이미 연결된 기기입니다.')
        return this.join(path,body,cookies)
      }
      if(!user) fail(401,invalid)
      if(path==='/api/events'){
        const {body:result,notifyMemberId}=this.events.mutate(user,body)
        if(notifyMemberId!==undefined) this.notify('events',notifyMemberId)
        return json(result)
      }
      if(path==='/api/shared-editing'){
        if(this.events.setSharedEditing(user,body.sharedEditing)) this.notify('events')
        return json({sharedEditing:body.sharedEditing})
      }
      if(path==='/api/friend-invite'){
        this.limit(user.memberId+path,12)
        const result=this.access.friendInvite(user,body)
        this.notify('access')
        this.notify('friend-invite')
        return json(result)
      }
      if(path==='/api/logout'){
        this.access.logout(user)
        this.notify('access')
        return json({},200,{'Set-Cookie':sessionCookie('dualcal','',0)})
      }
      if(user.role!=='owner') fail(403,'소유자만 관리할 수 있어요.')
      let result, quickChanged=false
      switch(path) {
        case '/api/invite':
          result=this.access.invite(user,body)
          quickChanged=body.quick===true
          break
        case '/api/cancel': quickChanged=this.access.cancel(user,body.id); break
        case '/api/decide':
          if(typeof body.approve!=='boolean') fail(400,'승인 여부가 필요합니다.')
          this.access.decide(user,body.id,body.approve,body.code); break
        case '/api/revoke': this.access.revoke(user,body.id); break
        case '/api/remove-friend': this.access.removeFriend(user); break
        default: return missing()
      }
      this.notify('access')
      if(quickChanged) this.notify('friend-invite')
      return json(result)
    } catch(error) {
      if(error.inviteRemoved){
        this.notify('access')
        this.notify('friend-invite')
      }
      return failure(error,url)
    }
  }
  join(path,body,cookies) {
    const headers=new Headers()
    let result
    if(path==='/api/request'){
      result=this.access.request(body.invite,body.deviceName,body.pin)
      if(result.pending) {
        const seconds=Math.max(0,Math.ceil((result.expires-Date.now())/1000))
        headers.append('Set-Cookie',sessionCookie('claim',result.pending,seconds))
        result.pending=digest('claim:'+result.pending)
      }
    } else if(path==='/api/recover'){
      result=this.access.recover(body.recovery,body.deviceName)
    } else {
      const key=cookies.match(/(?:^|; *)__Host-claim=([a-zA-Z0-9_-]{43})(?:;|$)/)?.[1]
      if(!key || body.pending!==digest('claim:'+key)) fail(403,'처음 요청한 기기와 앱에서 계속해 주세요.')
      result=this.access.claim(key)
    }
    if(result.session) {
      headers.append('Set-Cookie',sessionCookie('dualcal',result.session,90*86400))
      headers.append('Set-Cookie',sessionCookie('claim','',0))
      this.notify('devices',this.access.user(result.session).memberId)
      result={connected:true,...(result.recovery?{recovery:result.recovery}:{})}
    }
    if(!result.waiting) this.notify('access')
    if(path==='/api/recover') this.notify('friend-invite')
    return json(result,200,headers)
  }
  connect(request,user) {
    if(request.headers.get('Upgrade')?.toLowerCase()!=='websocket') fail(426,'WebSocket 연결이 필요합니다.')
    if(this.ctx.getWebSockets(user.id).length>=8) fail(429,'열린 창이 너무 많아요.')
    const pair=new WebSocketPair()
    const expires=this.expiry.get(user.id).expires
    this.ctx.acceptWebSocket(pair[1],[user.id])
    pair[1].serializeAttachment({id:user.id,expires})
    this.ctx.waitUntil(this.scheduleExpiry())
    pair[1].send(JSON.stringify({type:'ready'}))
    return new Response(null,{status:101,webSocket:pair[0]})
  }
  scheduleExpiry() {
    const times=this.ctx.getWebSockets()
      .filter(ws=>ws.readyState===WebSocket.OPEN)
      .map(ws=>ws.deserializeAttachment().expires)
    if(times.length) return this.ctx.storage.setAlarm(Math.min(...times))
  }
  alarm() {
    this.notify()
    return this.scheduleExpiry()
  }
  // Store only device IDs, never bearer tokens or calendar contents, in the sockets.
  notify(type,memberId=null) {
    for(const ws of this.ctx.getWebSockets()) {
      const device=this.access.device(ws.deserializeAttachment().id)
      try {
        if(!device) {
          ws.send(JSON.stringify({type:'expired'}))
          ws.close(4001,'expired')
        } else if(type && (!memberId || device.memberId===memberId) &&
                  (type!=='access' || device.role==='owner') &&
                  (type!=='friend-invite' || device.role==='friend')) ws.send(JSON.stringify({type}))
      } catch {ws.close(1011,'reconnect')}
    }
  }
  webSocketMessage(ws) {ws.close(1008,'notifications only')}
  webSocketClose(ws,code) {ws.close(code===1000 ? 1000 : 1001,'closed')}
}
