import {createRequire} from 'node:module'
import assert from 'node:assert/strict'
import {createHash, randomBytes} from 'node:crypto'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {unstable_dev} from 'wrangler'
import {today} from '../../client/dates/index.mjs'
const {chromium}=createRequire(import.meta.url)('playwright')
const ip='127.0.0.1'
const listener=createServer().listen(0,ip)
await once(listener,'listening')
const {port}=listener.address()
await new Promise(resolve=>listener.close(resolve))
const origin='http://'+ip+':'+port
const secret=randomBytes(32).toString('base64url')
const server=await unstable_dev('server/cloudflare/worker.mjs',{
  ip,port,persist:false,local:true,logLevel:'error',inspectorPort:0,
  vars:{CALENDAR_ORIGIN:origin,BOOTSTRAP_HASH:createHash('sha256').update(secret).digest('hex'),KASI_SERVICE_KEY:''},
  experimental:{disableExperimentalWarning:true,disableDevRegistry:true,watch:false,forceLocal:true}
})
let browser
try{
  const result=await fetch(origin+'/api/bootstrap',{method:'POST',headers:{
    Origin:origin,'Content-type':'application/json',Authorization:'Bearer '+secret},
    body:JSON.stringify({name:'가상 소유자'})})
  assert.equal(result.status,200)
  const {invite}=await result.json()
  browser=await chromium.launch({channel:'msedge',headless:true})
  const errors=[]
  async function tab(width,path=origin){
    const p=await browser.newPage({viewport:{width,height:780},isMobile:width<500,hasTouch:width<500})
    p.setDefaultTimeout(7500)
    p.on('pageerror',error=>errors.push(error.message))
    p.on('response',r=>{if(r.status()>=500)console.log('HTTP error',new URL(r.url()).pathname,r.status())})
    await p.goto(path)
    await p.locator('#connect').waitFor()
    return p
  }
  const [owner,friend,anon]=await Promise.all([tab(1200),tab(390),tab(390)])
  const method=owner.getByLabel('초대 방식')
  async function request(p,link,device){
    await p.getByLabel('초대 링크',{exact:true}).fill(link)
    await p.locator('#connect input[name=deviceName]').fill(device)
    await p.locator('#connect button').click()
  }
  for (const path of ['/server/access/store.mjs','/process/process.html','/.dev.vars','/.env',
                      '/calendar.sqlite','/preview/index.html','/worker.js.map','/index.html']) {
    const r=await fetch(origin+path)
    assert.equal(r.status,404,path)
    assert.match(r.headers.get('cache-control'),/no-store/)
  }
  await request(owner,invite,'PC')
  await owner.getByRole('button',{name:'기기 초대'}).click()
  const duration=owner.getByLabel('초대 유효 시간')
  assert.ok(await duration.isHidden())
  assert.ok(await method.isHidden())
  await owner.getByLabel('친구 이름').fill('친구')
  await owner.getByRole('button',{name:'일회용 초대 만들기'}).click()
  await owner.locator('#link').waitFor()
  await request(friend,await owner.locator('#link').inputValue(),'휴대폰')
  const code=(await friend.locator('.code').innerText()).replace(' ','')
  await owner.getByLabel('통화로 확인한 숫자').fill(code)
  await owner.getByRole('button',{name:'승인',exact:true}).click()
  await friend.locator('.calendar-month-grid').waitFor()
  await owner.locator('#devices').getByText('휴대폰').waitFor()
  await owner.getByRole('button',{name:'기기 초대'}).click()
  await duration.waitFor()
  assert.equal(await duration.inputValue(),'10')
  await duration.selectOption('60')
  await owner.getByLabel('연결할 사람').selectOption('owner')
  assert.ok(await duration.isHidden())
  await owner.getByLabel('연결할 사람').selectOption('friend')
  assert.equal(await duration.inputValue(),'10')
  await duration.selectOption('60')
  const beforeInvite=Date.now()
  const hourResponse=owner.waitForResponse(r=>new URL(r.url()).pathname==='/api/invite'&&r.request().method()==='POST')
  await owner.getByRole('button',{name:'일회용 초대 만들기'}).click()
  const issued=await hourResponse
  assert.equal(issued.status(),200)
  const {expires}=await issued.json()
  assert.ok(expires>=beforeInvite+3_600_000&&expires<=Date.now()+3_600_000)
  await owner.getByRole('button',{name:'초대 취소'}).click()
  await owner.locator('#link').waitFor({state:'hidden'})
  console.log('Existing friend invite: 10-minute default, optional one hour, issued deadline and cancellation OK')
  const newInvite=owner.getByRole('button',{name:'기기 초대'})
  await newInvite.click()
  assert.equal(await method.inputValue(),'')
  await method.selectOption('1')
  assert.ok(await duration.isHidden())
  await owner.locator('#quick-invite-help').getByText(/해제할 때까지/).waitFor()
  const ready=owner.waitForResponse(r=>new URL(r.url()).pathname==='/api/invite'&&r.request().method()==='POST')
  await owner.getByRole('button',{name:'간편 초대 만들기'}).click()
  assert.equal((await ready).status(),200)
  const card=owner.locator('#issued-quick')
  await card.waitFor()
  const pin=card.locator('#pin-quick')
  assert.ok(await pin.isHidden())
  assert.equal(await pin.inputValue(),'')
  await card.getByRole('button',{name:'6자리 번호 보기'}).click()
  const number=await pin.inputValue()
  assert.match(number,/^[0-9]{6}$/)
  await card.getByRole('button',{name:'번호 숨기기',exact:true}).click()
  assert.ok(await pin.isHidden())
  assert.equal(await pin.inputValue(),'')
  const link=await card.locator('#link-quick').inputValue()
  assert.match(new URL(link).hash,/^#invite=[A-Za-z0-9_-]{43}&quick=1$/)
  await card.getByRole('button',{name:'링크와 번호 숨기기'}).click()
  await card.waitFor({state:'hidden'})
  assert.equal(await pin.count(),0)
  await owner.locator('#active-quick').waitFor()

  const [phone,home]=await Promise.all([tab(320),tab(1200,link)])
  assert.equal(new URL(home.url()).hash,'')
  assert.ok(await home.getByLabel('간편 초대 6자리 번호').isVisible())
  const phonePin=phone.getByLabel('간편 초대 6자리 번호')
  assert.ok(await phonePin.isHidden())
  await phone.getByLabel('초대 링크',{exact:true}).fill(link)
  await phonePin.waitFor()
  assert.equal(await phonePin.getAttribute('inputmode'),'numeric')
  await phone.locator('#connect input[name=deviceName]').fill('아이폰 시험')
  let phoneRequests=0
  phone.on('request',r=>{if(new URL(r.url()).pathname==='/api/request')phoneRequests++})
  const phoneSubmit=phone.getByRole('button',{name:'연결 요청'})
  await phoneSubmit.tap()
  assert.equal(phoneRequests,0)
  assert.equal(await phonePin.evaluate(input=>input.validity.valueMissing),true)
  assert.equal(await phone.evaluate(()=>document.documentElement.scrollWidth),320)

  await phonePin.fill(number==='000000'?'000001':'000000')
  const denied=phone.waitForResponse(r=>new URL(r.url()).pathname==='/api/request')
  await phoneSubmit.tap()
  assert.equal((await denied).status(),400)
  await phone.locator('#status:not(:empty)').waitFor()
  await phonePin.fill(number)
  await phoneSubmit.tap()
  await phone.locator('.calendar-month-grid').waitFor()

  await home.goto(link)
  await home.waitForFunction(()=>location.hash==='')
  await home.getByLabel('간편 초대 6자리 번호').fill(number)
  await home.locator('#connect input[name=deviceName]').fill('집 PC 시험')
  await home.getByRole('button',{name:'연결 요청'}).click()
  await home.locator('.calendar-month-grid').waitFor()
  const getFriendId=page=>page.evaluate(async()=>(await(await fetch('/api/me')).json()).user.memberId)
  const memberId=await getFriendId(friend)
  assert.equal(await getFriendId(phone),memberId)
  assert.equal(await getFriendId(home),memberId)
  assert.equal(await owner.getByRole('button',{name:'승인',exact:true}).count(),0)
  await owner.reload()
  await owner.locator('#active-quick').waitFor()
  assert.equal(await owner.locator('#pin-quick').count(),0)
  owner.once('dialog',dialog=>dialog.dismiss())
  await owner.getByRole('button',{name:'간편 초대 교체'}).click()
  assert.ok(await card.isHidden())
  owner.once('dialog',dialog=>dialog.accept())
  await owner.getByRole('button',{name:'간편 초대 교체'}).click()
  await card.waitFor()
  assert.notEqual(await card.locator('#link-quick').inputValue(),link)
  owner.once('dialog',dialog=>dialog.accept())
  await owner.getByRole('button',{name:'간편 초대 해제'}).click()
  await owner.locator('#active-quick').waitFor({state:'hidden'})
  await home.reload()
  await home.locator('.calendar-month-grid').waitFor()
  assert.equal(await getFriendId(home),memberId)
  const third=await tab(320,link)
  await third.getByLabel('간편 초대 6자리 번호').fill(number)
  await third.locator('#connect input[name=deviceName]').fill('해제된 링크')
  const blocked=third.waitForResponse(r=>new URL(r.url()).pathname==='/api/request')
  await third.getByRole('button',{name:'연결 요청'}).click()
  assert.equal((await blocked).status(),410)
  const selfIssue=friend.getByRole('button',{name:'내 기기 간편 초대 만들기'})
  await selfIssue.waitFor()
  assert.equal(await friend.locator('#invite, #devices, #shared-editing, #requests').count(),0)
  await selfIssue.tap()
  const friendCard=friend.locator('#issued-quick')
  await friendCard.waitFor()
  await owner.locator('#active-quick').waitFor()
  assert.ok(await selfIssue.isHidden())
  assert.equal(await owner.locator('#link-quick, #pin-quick').count(),0)
  const firstFriendLink=await friendCard.locator('#link-quick').inputValue()
  const friendReplace=friend.getByRole('button',{name:'간편 초대 교체'})
  friend.once('dialog',dialog=>dialog.dismiss())
  await friendReplace.tap()
  assert.equal(await friendCard.locator('#link-quick').inputValue(),firstFriendLink)
  friend.once('dialog',dialog=>dialog.accept())
  const friendReplacement=friend.waitForResponse(r=>new URL(r.url()).pathname==='/api/friend-invite' &&
    r.request().method()==='POST' && r.request().postDataJSON().action==='replace')
  await friendReplace.tap()
  assert.equal((await friendReplacement).status(),200)
  await friend.waitForFunction(previous=>document.querySelector('#link-quick')?.value !== previous,firstFriendLink)
  await friendCard.getByRole('button',{name:'6자리 번호 보기'}).tap()
  const selfPin=await friendCard.locator('#pin-quick').inputValue()
  assert.match(selfPin,/^[0-9]{6}$/)
  await third.getByLabel('초대 링크',{exact:true}).fill(await friendCard.locator('#link-quick').inputValue())
  await third.getByLabel('간편 초대 6자리 번호').fill(selfPin)
  await third.locator('#connect input[name=deviceName]').fill('친구 본인 추가')
  await third.getByRole('button',{name:'연결 요청'}).tap()
  await third.locator('.calendar-month-grid').waitFor()
  assert.equal(await getFriendId(third),memberId)
  assert.equal(await third.locator('#link-quick, #pin-quick, #devices').count(),0)
  third.once('dialog',dialog=>dialog.accept())
  await third.getByRole('button',{name:'간편 초대 해제'}).tap()
  await owner.locator('#active-quick').waitFor({state:'hidden'})
  await friendCard.waitFor({state:'hidden'})
  await selfIssue.waitFor()
  assert.equal(await getFriendId(third),memberId)
  await Promise.all([phone.close(),home.close(),third.close()])
  console.log('Friend self-management: confirmed replacement, revocation by another friend device, live secret clearing and no owner controls OK')
  console.log('Persistent quick invite: hidden PIN, 320px paste, same link and PIN connects two devices, reload, and revocation OK')
  await owner.locator('#month-add').click()
  await owner.locator('[name=title]').fill('함께 보는 시험')
  await owner.locator('#schedule-save').click()
  await friend.locator('#schedule-list').getByText('함께 보는 시험').waitFor()
  await friend.locator('#schedule-list button').first().click()
  await friend.locator('[name=title]').fill('친구 수정')
  await friend.locator('#schedule-save').click()
  await owner.locator('#schedule-list').getByText('친구 수정').waitFor()
  await owner.locator('#month-add').click()
  await owner.locator('[name=title]').fill('나만 보는 시험')
  await owner.locator('input[value=private]').check()
  await owner.locator('#schedule-save').click()
  await owner.locator('#schedule-list').getByText('나만 보는 시험').waitFor()
  const editing=owner.getByRole('switch',{name:'공유 일정 함께 편집'})
  assert.ok(await editing.isChecked())
  await editing.click()
  await friend.locator('#schedule-list').getByText(/읽기 전용/).waitFor()
  const streamOpened=friend.waitForEvent('websocket',{predicate:ws=>ws.url().endsWith('/api/stream')})
  await friend.reload()
  await streamOpened
  await friend.locator('#schedule-list').getByText(/읽기 전용/).waitFor()
  await friend.locator('#schedule-list button').first().tap()
  await friend.locator('#schedule-read-only').waitFor()
  assert.equal(await friend.getByRole('switch',{name:'공유 일정 함께 편집'}).count(),0)
  assert.ok(await friend.locator('[name=title]').isDisabled())
  assert.ok(await friend.locator('#schedule-save').isDisabled())
  await owner.locator('#shared-editing:enabled:not(:checked)').waitFor()
  await editing.click()
  await friend.locator('#schedule-read-only').waitFor({state:'hidden'})
  assert.ok(await friend.locator('[name=title]').isEnabled())
  await friend.locator('#schedule-cancel').click()
  assert.equal(await friend.getByText('나만 보는 시험').count(),0)
  assert.equal(await friend.getByRole('button',{name:'전체 기간 가져오기'}).count(),0)
  assert.ok(await owner.locator('#sync-calendar-year').isHidden())
  await owner.evaluate(()=>{
    const bridge=new EventTarget()
    bridge.postMessage=request=>{
      if(request.action==='calendar-export')
        bridge.dispatchEvent(new MessageEvent('message',{data:{id:request.id,ok:true}}))
    }
    window.chrome.webview=bridge
    window.calendarDesktopVersion='0.5.0'
  })
  const uploads=[]
  owner.on('request',r=>{
    if(new URL(r.url()).pathname==='/api/import/calendar-task')uploads.push(r.postDataJSON().action)
  })
  await owner.getByRole('button',{name:'전체 기간 가져오기'}).click()
  const modal=owner.getByRole('dialog',{name:'기존 캘린더에서 일정 가져오기'})
  await modal.getByText('CalendarTask 화면에서 내보내기 → 텍스트 파일 → 항상으로 저장하세요.').waitFor()
  const file=modal.getByLabel('텍스트 파일')
  await file.setInputFiles({name:'broken.txt',mimeType:'text/plain',buffer:Buffer.from('broken')})
  await modal.getByText('CalendarTask에서 내보낸 UTF-8 텍스트 파일을 선택해 주세요.').waitFor()
  assert.deepEqual(uploads,[])
  const exportTxt = {name:'sample.txt', mimeType:'text/plain',
    buffer:Buffer.from('\ufeff[2031-01-02]\r\n'+'-'.repeat(80)+'\r\n1. 가져오기 시험')}
  await file.setInputFiles(exportTxt)
  await modal.getByText('파일에서 1건을 읽었어요.').waitFor()
  assert.deepEqual(uploads,[])
  await modal.getByRole('button',{name:'서버에서 중복 확인'}).click()
  await modal.getByText('전체 1건 · 새 일정 1건 · 중복 0건').waitFor()
  assert.deepEqual(uploads,['preview'])
  assert.equal(await modal.getByLabel('새 일정 공개 범위').inputValue(),'private')
  await modal.getByRole('button',{name:'가져오기',exact:true}).click()
  await modal.getByText('가져온 일정 1건 · 이미 옮긴 일정 0건').waitFor()
  assert.deepEqual(uploads,['preview','save'])
  const ownerImports=await owner.evaluate(async()=>(await(await fetch('/api/events')).json()).events)
  const friendImports=await friend.evaluate(async()=>(await(await fetch('/api/events')).json()).events)
  assert.equal(ownerImports.find(event=>event.title==='가져오기 시험').visibility,'private')
  assert.ok(!friendImports.some(event=>event.title==='가져오기 시험'))
  await file.setInputFiles(exportTxt)
  await modal.getByRole('button',{name:'서버에서 중복 확인'}).click()
  await modal.getByText('전체 1건 · 새 일정 0건 · 중복 1건').waitFor()
  assert.ok(await modal.getByRole('button',{name:'가져오기',exact:true}).isHidden())
  await modal.getByRole('button',{name:'닫기'}).click()
  console.log('CalendarTask dialog: bridge, invalid file, explicit upload, private save and duplicate preview OK')

  const group=(date,titles)=>'['+date+']\n'+'-'.repeat(80)+'\n'+titles.map((title,i)=>(i+1)+'. '+title).join('\n')+'\n'
  const firstTitle='전체 기간 복수 일정'
  const firstGroup=group('2033-04-02',Array.from({length:760},(_,i)=>i<2?firstTitle:'첫째 '+i+'x'.repeat(178)))
  const secondGroup=group('2032-02-02',Array.from({length:760},(_,i)=>'둘째 '+i+'y'.repeat(178)))
  const large={name:'all-years.txt',mimeType:'text/plain',buffer:Buffer.from(firstGroup+secondGroup)}
  assert.ok(large.buffer.byteLength>256*1024)
  await owner.getByRole('button',{name:'전체 기간 가져오기'}).click()
  const sentBefore=uploads.length
  await file.setInputFiles({
    name:'oversized-day.txt',mimeType:'text/plain',
    buffer:Buffer.from(group('2032-01-01',Array.from({length:1501},(_,i)=>'과다 '+i))),
  })
  await modal.getByText(/2032-01-01 하루 일정이 처리 한도를 넘었어요/).waitFor()
  assert.equal(uploads.length,sentBefore)
  await file.setInputFiles(large)
  await modal.getByText('기간 2032-02-02 ~ 2033-04-02 · 1520건').waitFor()
  assert.equal(uploads.length,sentBefore)
  assert.equal(await friend.evaluate(async()=>{
    const denied=await fetch('/api/import/calendar-task',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'preview',text:'[2032-02-02]\n'+'-'.repeat(80)+'\n1. 차단'})})
    return denied.status
  }),403)

  let pausePreview=true, failSave=true
  const attempts=[]
  const intercept=route=>{
    const {action,text,visibility}=route.request().postDataJSON()
    attempts.push({action,second:text.startsWith('[2032-02-02]'),visibility})
    if (text.startsWith('[2032-02-02]')) {
      if (action==='preview' && pausePreview){
        pausePreview=false
        return route.fulfill({status:429,json:{error:'가상 요청 제한'}})
      }
      if (action==='save' && failSave){
        failSave=false
        return route.fulfill({status:503,json:{error:'가상 중간 실패'}})
      }
    }
    return route.continue()
  }
  const bulkRoute='**/api/import/calendar-task'
  await owner.route(bulkRoute,intercept)
  await modal.getByRole('button',{name:'서버에서 중복 확인'}).click()
  await modal.getByText(/중복 확인 760건 확인.*1분 뒤/).waitFor()
  await modal.getByRole('button',{name:'중복 확인 이어서'}).click()
  await modal.getByText('전체 1520건 · 새 일정 1520건 · 중복 0건').waitFor()
  await modal.getByLabel('새 일정 공개 범위').selectOption('shared')
  await modal.getByRole('button',{name:'가져오기',exact:true}).click()
  await modal.getByText(/저장 760건 확인.*새로 저장 760건.*같은 파일/).waitFor()
  assert.ok(await modal.getByLabel('새 일정 공개 범위').isDisabled())
  await modal.getByRole('button',{name:'가져오기 이어서'}).click()
  await modal.getByText('가져온 일정 1520건 · 이미 옮긴 일정 0건').waitFor()
  assert.deepEqual(attempts,[
    {action:'preview',second:false,visibility:'private'},
    {action:'preview',second:true,visibility:'private'},
    {action:'preview',second:true,visibility:'private'},
    {action:'save',second:false,visibility:'shared'},
    {action:'save',second:true,visibility:'shared'},
    {action:'save',second:true,visibility:'shared'},
  ])
  await owner.unroute(bulkRoute,intercept)
  const imported=await friend.evaluate(async()=>(await(await fetch('/api/events')).json()).events)
  const twins=imported.filter(event=>event.title===firstTitle)
  assert.equal(twins.length,2)
  assert.notEqual(twins[0].id,twins[1].id)
  assert.equal(imported.filter(event=>event.date==='2032-02-02' || event.date==='2033-04-02').length,1520)
  const edits=await friend.evaluate(async twins=>{
    const mutate=async payload=>(await fetch('/api/events',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...payload,requestId:crypto.randomUUID()})})).status
    return [
      await mutate({id:twins[0].id,version:twins[0].version,title:'가져온 일정 수정됨'}),
      await mutate({id:twins[1].id,version:twins[1].version,action:'delete'}),
    ]
  },twins)
  assert.deepEqual(edits,[200,200])
  await file.setInputFiles(large)
  await modal.getByRole('button',{name:'서버에서 중복 확인'}).click()
  await modal.getByText('전체 1520건 · 새 일정 0건 · 중복 1520건').waitFor()
  assert.ok(await modal.getByRole('button',{name:'가져오기',exact:true}).isHidden())
  await modal.getByRole('button',{name:'닫기'}).click()
  console.log('CalendarTask all years: 1520 entries, two batches, per-day upfront rejection, 429 and partial-save resume, shared duplicate twins, edit/delete replay and friend denial OK')

  const nativeScript = () => {
    const bridge = new EventTarget()
    const native = window.testCalendarNative = {popups:[], desktop:[]}
    window.calendarDesktopVersion = '0.6.0'
    window.chrome.webview = bridge
    bridge.postMessage = request => {
      if (request.action === 'calendar-export') return
      native.desktop.push(request.action)
      const complete = () => bridge.dispatchEvent(new MessageEvent('message',{data:{
        type:'calendar-desktop',id:request.id,ok:true,version:'0.6.1',
      }}))
      if (request.action === 'stage') native.finishStage = complete
      else complete()
    }
    window.open = (path, target) => {
      native.popups.push({path,target,active:navigator.userActivation.isActive})
      return null
    }
    native.reply = (patch) => {
      const path = native.popups.at(-1).path
      bridge.dispatchEvent(new MessageEvent('message',{data:{
        type:'calendar-import',id:path.split('/').at(-1),...patch,
      }}))
    }
  }
  await owner.addInitScript(nativeScript)
  await friend.addInitScript(nativeScript)
  let offered = false
  let packageDownloads = 0
  await owner.route('**/api/desktop/release', r=>offered
    ? r.fulfill({json:{payload:'fixture',signature:'A'.repeat(88)}})
    : r.fulfill({status:404,body:'{}'}))
  await owner.route('**/api/desktop/package', r=>{
    packageDownloads++
    return r.fulfill({body:'fixture'})
  })
  await owner.reload()
  const friendReconnect=friend.waitForEvent('websocket',{predicate:ws=>ws.url().endsWith('/api/stream')})
  await friend.reload()
  const currentFriendStream=await friendReconnect
  await friend.locator('.calendar-month-grid').waitFor()
  assert.equal(await friend.getByRole('button',{name:'올해 일정 동기화'}).count(),0)

  const sync=owner.getByRole('button',{name:'올해 일정 동기화'})
  const liveStatus=owner.locator('#calendar-import-live-status')
  const fallback=owner.getByRole('button',{name:'전체 기간 가져오기'})
  await sync.waitFor()
  await fallback.click()
  await modal.waitFor()
  await modal.getByRole('button',{name:'닫기'}).click()
  // A synthetic DOM event cannot call the native reader.
  await sync.evaluate(button=>button.click())
  assert.equal(await owner.evaluate(()=>window.testCalendarNative.popups.length),0)
  const year = Number(today().slice(0,4))
  assert.match(await owner.locator('#calendar-import-live-help').textContent(),new RegExp(year+'년 1월 1일~12월 31일'))
  const yearText = '['+year+'-01-01]\n'+'-'.repeat(80)+'\n1. 현재 해 공유 동기화 시험'
  const reply = patch => owner.evaluate(patch=>window.testCalendarNative.reply(patch),patch)
  const beforeLive = uploads.length
  const popups = () => owner.evaluate(()=>window.testCalendarNative.popups)
  await sync.click()
  assert.ok(await sync.isDisabled() && await fallback.isDisabled())
  await sync.evaluate(button=>button.click())
  const [attempt] = await popups()
  assert.equal((await popups()).length,1)
  assert.match(attempt.path,/^\/__calendar-task-import\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(attempt.target,'_blank')
  assert.equal(attempt.active,true)
  await reply({type:'calendar-desktop',ok:true,year,text:yearText})
  await reply({id:'invalid',ok:true,year,text:yearText})
  assert.equal(uploads.length,beforeLive)
  assert.ok(await sync.isDisabled())

  // Offer an automatic desktop update while the native reader has the calendar open.
  await owner.locator('#update-now[aria-busy=false]').waitFor()
  offered = true
  await owner.evaluate(()=>window.dispatchEvent(new Event('online')))
  await owner.locator('#desktop-update-status').getByText(/현재 작업이 끝나면/).waitFor()
  assert.deepEqual(await owner.evaluate(()=>window.testCalendarNative.desktop),['check'])
  assert.equal(packageDownloads,0)
  await reply({ok:false,error:'disabled'})
  await liveStatus.getByText(/AI 앱이 일정을 기록하도록 허용.*읽기와 쓰기/).waitFor()
  await owner.waitForFunction(()=>!!window.testCalendarNative.finishStage)
  assert.deepEqual(await owner.evaluate(()=>window.testCalendarNative.desktop),['check','stage'])
  assert.equal(packageDownloads,1)
  await owner.locator('#auto-update').uncheck()
  offered = false
  await owner.evaluate(()=>window.testCalendarNative.finishStage())
  await owner.locator('#desktop-update-status').getByText(/새 Windows 앱을 설치하려면/).waitFor()
  assert.equal(uploads.length,beforeLive)

  for (const [response,message] of [
    [{ok:false,error:'config'},/설정 복사 후 Windows 트레이의 CalendarTask 연결을 여세요/],
    [{ok:false,error:'unsupported'},/CalendarTask 버전을 확인할 수 없어요/],
    [{ok:true,year:year-1,text:yearText},/연도를 확인하지 못했어요/],
    [{ok:true,year,text:yearText.replace('['+year,'['+(year-1))},/연도를 확인하지 못했어요/],
    [{ok:true,year,text:'X'.repeat(256*1024+1)},/전체 기간 가져오기로/],
    [{ok:true,year,text:yearText+'\n'+Array.from({length:1500},(_,i)=>(i+2)+'. 테스트').join('\n')},/전체 기간 가져오기로/],
    [{ok:true,year,text:''},/일정이 없어요/],
  ]) {
    await sync.click()
    await reply(response)
    await liveStatus.getByText(message).waitFor()
  }
  assert.equal(uploads.length,beforeLive)
  await sync.click()
  await reply({ok:true,year,text:yearText})
  await liveStatus.getByText('공유로 가져온 일정 1건 · 이미 옮긴 일정 0건').waitFor()
  const sharedImports = await friend.evaluate(async()=>(await(await fetch('/api/events')).json()).events)
  assert.equal(sharedImports.find(event=>event.title==='현재 해 공유 동기화 시험').visibility,'shared')
  await sync.click()
  await reply({ok:true,year,text:yearText})
  await liveStatus.getByText('공유로 가져온 일정 0건 · 이미 옮긴 일정 1건').waitFor()
  assert.deepEqual(uploads.slice(beforeLive),['save','save'])

  assert.equal(await anon.locator('.calendar-month-grid').count(),0)
  assert.equal(await anon.evaluate(async()=> (await fetch('/api/events')).status),401)
  const closed=currentFriendStream.waitForEvent('close',{timeout:9000})
  owner.on('dialog',d=>d.accept())
  await owner.locator('#devices li').filter({hasText:'휴대폰'}).getByRole('button',{name:'해제'}).click()
  await friend.locator('#connect').waitFor()
  await closed
  assert.equal(await friend.getByText('친구 수정').count(),0)
  await sync.click()
  const beforeLogout = uploads.length
  await owner.getByRole('button',{name:'이 기기 연결 끊기'}).click()
  await owner.locator('#connect').waitFor()
  await reply({ok:true,year,text:yearText+'\n2. 로그아웃 뒤 폐기할 결과'})
  assert.equal(uploads.length,beforeLogout)
  assert.deepEqual(errors,[])
  console.log('CalendarTask one-click: trusted popup, update deferral, year and size checks, shared save, duplicate retry, logout discard OK')
  console.log('Local Workers + Edge desktop/mobile/anonymous: registration, code approval, live edits, collaboration switch after reconnect, private visibility, revocation OK')
}finally{
  await browser?.close()
  await server.stop()
}
