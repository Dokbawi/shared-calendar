import {createRequire} from 'node:module'
import assert from 'node:assert/strict'
import {fixture} from './fixture.mjs'

const {chromium}=createRequire(import.meta.url)('playwright')
const server=await fixture()
let browser
try {
  browser=await chromium.launch({channel:'msedge',headless:true})
  const page=await browser.newPage({ignoreHTTPSErrors:true,viewport:{width:430,height:610}})
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(5000)
  await page.goto(server.origin)
  await page.getByLabel('초대 링크',{exact:true}).fill(server.invite)
  await page.locator('#connect input[name=deviceName]').fill('시험 PC')
  await page.getByRole('button',{name:'연결 요청'}).click()
  await page.locator('#device-settings').waitFor()
  assert.equal(await page.locator('#desktop-frame').count(),0)
  await page.addInitScript(()=>{
    window.calendarDesktopVersion=localStorage.getItem('fixture-version')||'0.7.2'
    window.frameCalls=[]
    const view=new EventTarget()
    window.chrome.webview=view
    view.postMessage=message=>{
      const {type,action,id}=message
      if(action!=='frame-get'&&action!=='frame-set')return
      window.frameCalls.push(action)
      const ok=!window.failNext
      window.failNext=false
      if(ok&&action==='frame-set')localStorage.setItem('fixture-frame',JSON.stringify({width:message.width,color:message.color}))
      const state=JSON.parse(localStorage.getItem('fixture-frame'))||{width:2,color:'#24584b'}
      setTimeout(()=>view.dispatchEvent(new MessageEvent('message',{data:{type,id,ok,...state,highContrast:!!window.testContrast}})),30)
    }
  })
  await page.reload()
  await page.locator('#device-settings').waitFor()
  assert.equal(await page.locator('#desktop-frame').count(),0)
  await page.evaluate(()=>localStorage.setItem('fixture-version','0.7.3'))
  await page.reload()
  const frame=page.locator('#desktop-frame'), color=frame.locator('input'), width=frame.locator('select')
  const ready=()=>page.waitForSelector('#desktop-frame-controls:enabled')
  await ready()
  assert.equal(await width.inputValue(),'2')
  await color.evaluate(el=>{el.value='#5b489b';el.dispatchEvent(new Event('input'))})
  assert.equal(await page.locator('#desktop-frame-preview').evaluate(el=>getComputedStyle(el).borderColor),'rgb(91, 72, 155)')
  assert.deepEqual(await page.evaluate(()=>window.frameCalls),['frame-get'])
  await color.dispatchEvent('change')
  await ready()
  await page.evaluate(()=>{window.failNext=true})
  await width.selectOption('4')
  await page.locator('#desktop-frame-retry').click()
  await ready()
  await page.reload()
  await ready()
  assert.equal(await width.inputValue(),'4')
  assert.equal(await color.inputValue(),'#5b489b')
  assert.equal(await page.locator('#desktop-frame-preview').evaluate(el=>getComputedStyle(el).borderWidth),'4px')
  for(const w of [430,1040]){
    await page.setViewportSize({width:w,height:720})
    await frame.scrollIntoViewIfNeeded()
    assert.ok(await frame.evaluate(el=>el.scrollWidth<=el.clientWidth))
    if(process.env.CALENDAR_CAPTURE==='1')await frame.screenshot({path:'dist/frame-'+w+'.png'})
  }
  await page.evaluate(()=>{window.testContrast=true})
  await width.selectOption('1')
  await page.locator('#desktop-frame-contrast').waitFor()
  await page.locator('#desktop-frame-reset').click()
  await ready()
  assert.equal(await width.inputValue(),'2')
  assert.equal(await color.inputValue(),'#24584b')
  assert.deepEqual(errors,[])
  console.log('Frame settings: old/unsupported hidden, preview, retry, saved value, 430/1040, contrast and reset OK')
} finally {
  await browser?.close()
  await server.close()
}
