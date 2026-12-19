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
