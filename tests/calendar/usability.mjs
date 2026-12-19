import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fixture } from '../access/fixture.mjs'
import { today, addDays } from '../../client/dates/index.mjs'

const { chromium } = createRequire(import.meta.url)('playwright')
const server = await fixture()
const browser = await chromium.launch({channel:'msedge', headless:true})
try {
  const page = await browser.newPage({ignoreHTTPSErrors:true,viewport:{width:934,height:634}})
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(5500)
  // A reproducible five-to-six week transition with the same event density.
  const now = Date.parse('2026-12-18T12:00:00+09:00')
  await page.clock.setFixedTime(now)
  const date=today(now)
  const events=Array.from({length:782},(_,i)=>({
    id:String(i), title:['실내 운동','병원 진료 예약 확인하기','주간 회의','도서관 책 반납','저녁 약속'][i%5],
    date:addDays(date, i%197-98), visibility:i%9?'shared':'private', authorId:i%2?'a':'b',
    updatedBy:'a', done:i%7===0, notes:'', start:i%3?'12:30':null, end:null, version:1
  }))
  await page.route('**/api/events?members=1', route=>route.fulfill({
    json:{events,members:[{memberId:'a',name:'하늘'},{memberId:'b',name:'다온'}]}
  }))
  await page.route('**/api/me',route=>route.abort('connectionreset'),{times:1})
  await page.goto(server.origin)
  await page.getByRole('button',{name:'다시 연결',exact:true}).click()
  await page.getByLabel('일회용 초대 링크').fill(server.invite)
  await page.locator('#connect input[name=deviceName]').fill('화면 시험')
  await page.route('**/api/me',route=>route.abort('connectionreset'),{times:1})
  await page.locator('#connect button').click()
  await page.getByRole('button',{name:'다시 연결',exact:true}).click()
  const grid = page.locator('.calendar-month-grid')
  await page.locator('.calendar-month-more').first().waitFor()
  const selected=page.locator('[data-date][aria-pressed=true]')
  await selected.focus()
  await page.keyboard.press('Enter')
  await page.locator('#schedule-editor').waitFor()
  await page.keyboard.press('Escape')
  const restored = await selected.evaluate(el => el === document.activeElement)
  console.log({restored})
  await page.evaluate(()=>scrollTo(0,0))
  await page.locator('#month-add').click()
  await page.locator('#schedule-cancel').click()
  assert.equal(await page.evaluate(()=>document.activeElement.id),'month-add')
  const times=await page.evaluate(async()=>{
    const button=name=>document.querySelector('.calendar-month-'+name)
    const samples=[]
    for(let i=0;i<64;i++) {
      await new Promise(requestAnimationFrame)
      const start=performance.now()
      button(i%2?'prev':'next').click()
      button('grid').getBoundingClientRect()
      if(i>=4) samples.push(performance.now()-start)
    }
    return samples.sort((a,b)=>a-b)
  })
  console.log('782 rows, 60 month changes, handler + layout (ms)', {median:times[29],p95:times[56]})
  for(let i=0;i<12 && await grid.getAttribute('data-weeks')!=='6';i++)
    await page.locator('.calendar-month-next').click()
  assert.equal(await grid.getAttribute('data-weeks'),'6')
  const layouts=[]
  for(const [width,height] of [[934,634],[705,484],[570,426],[545,536],[412,304],[320,568],[390,844],[1440,900]]){
    await page.setViewportSize({width,height})
    await page.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok))))
    if(width===545) await page.locator('.calendar-month-more').first().waitFor()
    if(width===412) {
      const holiday=page.locator('[data-day="2027-01-01"]')
      await holiday.locator('.calendar-month-holiday-name').waitFor()
      assert.ok(await holiday.locator('.calendar-month-holiday-name').innerText())
      assert.ok(await holiday.locator('.calendar-month-dot').first().isVisible(),'holiday must show its scheduled items')
    }
    if(width===705){
      await page.locator('.calendar-month-event').first().waitFor()
      await page.locator('.calendar-month-more').first().waitFor()
    }
    layouts.push(await grid.evaluate(el=>{
      const rect=el.getBoundingClientRect()
      const overflow=[...el.querySelectorAll('.calendar-month-entries')].filter(box=>
        box.getBoundingClientRect().bottom>box.parentElement.getBoundingClientRect().bottom+1).length
      return {width:innerWidth,height:innerHeight,bottom:Math.ceil(rect.bottom),overflow,
        extraWidth:document.documentElement.scrollWidth-innerWidth}
    }))
    if(width===705 || width===412)await page.screenshot({path:'process/units/U-003/compact-'+width+'.png'})
    if(width===412){
      const holiday=page.locator('[data-day="2027-01-01"]')
      await holiday.locator('.calendar-month-dot').first().click()
      assert.equal(await page.locator('#schedule-day').getAttribute('datetime'),'2027-01-01')
      assert.equal(await page.locator('#schedule-list button').count(),4)
      assert.ok(await page.locator('#schedule-list button').first().evaluate(el =>
        el===document.activeElement && el.getBoundingClientRect().top < innerHeight))
      await page.evaluate(()=>scrollTo(0,0))
    }
  }
  console.table(layouts)
  assert.deepEqual(errors,[])
  assert.ok(restored,'Escape should return to the date that opened the editor')
  for(const l of layouts){
    assert.ok(l.bottom<=l.height,'last week outside viewport at '+l.width)
    assert.equal(l.overflow,0)
    assert.equal(l.extraWidth,0)
  }
} finally {
  await browser.close()
  await server.close()
}
