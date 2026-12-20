import {createRequire} from 'node:module'
import assert from 'node:assert/strict'
import {createHash, randomBytes} from 'node:crypto'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {unstable_dev} from 'wrangler'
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
  async function tab(width){
    const p=await browser.newPage({viewport:{width,height:780},isMobile:width<500,hasTouch:width<500})
    p.setDefaultTimeout(7500)
    p.on('pageerror',error=>errors.push(error.message))
    p.on('response',r=>{if(r.status()>=500)console.log('HTTP error',new URL(r.url()).pathname,r.status())})
    await p.goto(origin)
    await p.locator('#connect').waitFor()
    return p
  }
  const [owner,friend,anon]=await Promise.all([tab(1200),tab(390),tab(390)])
  async function request(p,link,device){
    await p.getByLabel('일회용 초대 링크').fill(link)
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
  await owner.getByLabel('친구 이름').fill('친구')
  await owner.getByRole('button',{name:'일회용 초대 만들기'}).click()
  await owner.locator('#link').waitFor()
  await request(friend,await owner.locator('#link').inputValue(),'휴대폰')
  const code=(await friend.locator('.code').innerText()).replace(' ','')
  await owner.getByLabel('통화로 확인한 숫자').fill(code)
  await owner.getByRole('button',{name:'승인',exact:true}).click()
  await friend.locator('.calendar-month-grid').waitFor()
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
  const active=await streamOpened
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
  assert.equal(await friend.getByRole('button',{name:'기존 캘린더와 데이터 동기화'}).count(),0)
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
  await owner.getByRole('button',{name:'기존 캘린더와 데이터 동기화'}).click()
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
  assert.equal(await anon.locator('.calendar-month-grid').count(),0)
  assert.equal(await anon.evaluate(async()=> (await fetch('/api/events')).status),401)
  const closed=active.waitForEvent('close',{timeout:9000})
  owner.on('dialog',d=>d.accept())
  await owner.locator('#devices li').filter({hasText:'휴대폰'}).getByRole('button',{name:'해제'}).click()
  await friend.locator('#connect').waitFor()
  await closed
  assert.equal(await friend.getByText('친구 수정').count(),0)
  assert.deepEqual(errors,[])
  console.log('Local Workers + Edge desktop/mobile/anonymous: registration, code approval, live edits, collaboration switch after reconnect, private visibility, revocation OK')
}finally{
  await browser?.close()
  await server.stop()
}
