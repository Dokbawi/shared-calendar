import {createRequire} from 'node:module'
import assert from 'node:assert/strict'
import {fixture} from '../access/fixture.mjs'

const { chromium } = createRequire(import.meta.url)('playwright')
const server = await fixture()
const browser = await chromium.launch({channel:'msedge',headless:true})
try {
  const page = await browser.newPage({ignoreHTTPSErrors:true, viewport:{width:960,height:648}})
  page.setDefaultTimeout(6000)
  const events = Array.from({length:782},(_,index) => ({
    id:String(index), title:'시험 일정 '+(index + 1), authorId:'sample', updatedBy:'sample',
    visibility:'shared', version:1, done:false, start:null, end:null, notes:'',
    date:new Date(Date.now() + (index % 150 - 75)*86400000).toISOString().slice(0,10)
  }))
  const errors = []
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/api/events?members=1', route => route.fulfill({
    json:{events,members:[{memberId:'sample',name:'모의 사용자'}]}
  }))
  await page.goto(server.origin)
  await page.getByLabel('일회용 초대 링크').fill(server.invite)
  await page.locator('#connect input[name=deviceName]').fill('성능 시험')
  await page.locator('#connect button').click()
  await page.locator('.calendar-month-more').first().waitFor()
  await page.evaluate(async()=>{
    const next=document.querySelector('.calendar-month-next'),prev=document.querySelector('.calendar-month-prev')
    for (let i=0;i<12;i++){
      next.click()
      await new Promise(requestAnimationFrame)
      prev.click()
      await new Promise(requestAnimationFrame)
    }
  })
  await page.waitForTimeout(750)
  const cdp=await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const metrics=async()=>Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m=>[m.name,m.value]))
  let requests=0
  page.on('request',()=>requests++)
  const start=await metrics()
  await page.waitForTimeout(18000)
  const end=await metrics()
  const result={events:events.length, monthChanges:24, idleSeconds:end.Timestamp-start.Timestamp,
    requests, layouts:end.LayoutCount-start.LayoutCount, scriptMs:(end.ScriptDuration-start.ScriptDuration)*1000,
    heapStart:start.JSHeapUsedSize, heapEnd:end.JSHeapUsedSize, nodeDelta:end.Nodes-start.Nodes}
  console.log(JSON.stringify(result))
  assert.equal(requests,0)
  assert.equal(result.layouts,0)
  assert.deepEqual(errors,[])
} finally {
  await browser.close()
  await server.close()
}
