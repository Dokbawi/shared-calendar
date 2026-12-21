import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {createServer} from 'node:http'
import {createHash, generateKeyPairSync, sign} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {once} from 'node:events'
import {assets} from '../../server/cloudflare/assets.mjs'
import {releaseManifest} from '../../server/release.mjs'
import {version} from '../../client/updates/release.mjs'

const {chromium} = createRequire(import.meta.url)('playwright')
const pageFiles = new Map(Object.entries(assets).map(([path,file]) => [
  path, readFileSync(new URL('../../client/'+file,import.meta.url))
]))
const change = (n) => version.split('.').map((v,i)=>i===2 ? Number(v)+n : v).join('.')
let target, bundle, bad, checks = 0, save, approval = false, signedIn = true, writes = 0
const desktopZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x88, 0x19])
const {publicKey, privateKey} = generateKeyPairSync('ec', {namedCurve:'P-256'})
const desktopKey = publicKey.export({type:'spki', format:'der'}).toString('base64')
let desktopRelease, tamperManifest, tamperPackage, desktopDownloads = 0
let quickInvite = null
function publishDesktop(newVersion) {
  const payload = Buffer.from(JSON.stringify({
    version:newVersion, size:desktopZip.length, sha256:createHash('sha256').update(desktopZip).digest('hex'),
  }))
  const signature = sign('sha256', payload, {key:privateKey, dsaEncoding:'ieee-p1363'})
  desktopRelease = {payload:payload.toString('base64'), signature:signature.toString('base64')}
}
function publish(n) {
  target = change(n)
  pageFiles.set('/updates/release.mjs', Buffer.from(
    'export const version='+JSON.stringify(target)+', changes=["시험 변경 '+n+'"]'))
  bundle = {...JSON.parse(releaseManifest(path => pageFiles.get(path))), version:target, changes:['시험 변경 '+n]}
}
publish(0)
const user={id:'device', memberId:'test', name:'시험 사용자',role:'owner'}
const server=createServer((req,res)=>{
  const path = req.url.split('?')[0]
  res.setHeader('Cache-Control','private, no-store')
  res.setHeader('Content-Security-Policy',"default-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'")
  const json = value=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value))}
  if (path === bad && path === '/sync/editor.mjs') return res.writeHead(503).end()
  if (pageFiles.has(path)) {
    const ext=path.split('.').pop()
    res.setHeader('Content-Type',({'mjs':'text/javascript',js:'text/javascript',css:'text/css',svg:'image/svg+xml',png:'image/png',webmanifest:'application/manifest+json'})[ext]||'text/html')
    return res.end(path===bad ? 'corrupt download' : pageFiles.get(path))
  }
  if(path==='/release.json'){checks++;return json(bundle)}
  if(path==='/api/me')return json({user:signedIn ? user : null})
  if(path.startsWith('/api/desktop/')){
    if(!signedIn)return res.writeHead(401).end()
    if(!desktopRelease)return res.writeHead(404).end()
    if(path==='/api/desktop/release'){
      return json(tamperManifest ? {...desktopRelease, signature:Buffer.alloc(64).toString('base64')} : desktopRelease)
    }
    if(path==='/api/desktop/package')desktopDownloads++
    res.setHeader('Content-Type','application/zip')
    res.setHeader('Content-Disposition','attachment; filename="SharedCalendar-Windows.zip"')
    return res.end(tamperPackage ? Buffer.alloc(desktopZip.length) : desktopZip)
  }
  if(path==='/api/events' && req.method==='POST'){
    writes++
    save=()=>json({event:{date:'2026-12-19'}})
    return
  }
  if(path==='/api/decide'){approval=false;return json({})}
  if(path==='/api/invite'&&req.method==='POST'){
    quickInvite={id:'quick-test',name:'친구'}
    return json({id:quickInvite.id,invite:'A'.repeat(43),pin:'654321'})
  }
  if(path==='/api/events')return json({events:[],members:[user],sharedEditing:true})
  if(path==='/api/access')return json({requests:approval?[{id:'test',code:'654321',purpose:'join',name:'친구',target:'friend',deviceName:'휴대폰',expires:Date.now()+60000}]:[],invites:[],devices:[user],friendName:'친구',quickInvite})
  if(path==='/api/holidays')return json({days:[],holidays:[],source:'test'})
  if(path==='/api/stream'){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('event: ready\ndata: {}\n\n');return}
  res.writeHead(404).end()
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const origin='http://127.0.0.1:'+server.address().port
async function nativeContext(browser, blocked = false) {
  const context = await browser.newContext({viewport:{width:1120,height:760}})
  await context.addInitScript(({version, desktopKey, blocked}) => {
    const base = base64 => Uint8Array.from(atob(base64), byte => byte.charCodeAt(0))
    const key = crypto.subtle.importKey('spki', base(desktopKey), {name:'ECDSA',namedCurve:'P-256'}, false, ['verify'])
    const webview = new EventTarget()
    window.chrome.webview = webview
    window.calendarDesktopVersion = localStorage.getItem('test.installed') ?? version
    window.desktopActions = []
    let staged
    webview.postMessage = async request => {
      const {action, id, release, type} = request
      if (type !== 'calendar-desktop') throw new Error('Unexpected message')
      let ok = false, version = null
      window.desktopActions.push(action)
      try {
        const payload = base(release.payload)
        if (!await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'}, await key, base(release.signature), payload))
          throw new Error('Tampered manifest')
        const manifest = JSON.parse(new TextDecoder().decode(payload))
        // Fixture builds differ only in their patch version.
        if (Number(manifest.version.split('.')[2]) > Number(window.calendarDesktopVersion.split('.')[2])) {
          version = manifest.version
          if (action === 'stage') {
            const bytes = base(request.package)
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
            const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2,'0')).join('')
            if (bytes.length !== manifest.size || sha256 !== manifest.sha256) throw new Error('Tampered ZIP')
            if (window.holdDesktopStage) await new Promise(resolve => window.finishDesktopStage = resolve)
            staged = release.payload
          }
          if (action === 'apply') {
            if (staged !== release.payload) throw new Error('ZIP was not staged')
            if (window.holdDesktopApply) await new Promise(resolve => window.finishDesktopApply = resolve)
            if (window.rejectDesktopApply) throw new Error('Restart unavailable')
            window.desktopApplied = true
          }
        }
        ok = true
      } catch {}
      webview.dispatchEvent(new MessageEvent('message', {data:{type, id, ok, version, blocked}}))
    }
  }, {version, desktopKey, blocked})
  return context
}

async function desktopScenarios(browser) {
  const native = await nativeContext(browser)
  let panel = await native.newPage()
  const desktopStatus = text => panel.locator('#desktop-update-status').filter({hasText:text}).waitFor()
  const webVersion = expected => panel.locator('#update-current').getByText(expected,{exact:true}).waitFor()
  const click = () => panel.locator('#update-now').click()
  const actions = () => panel.evaluate(() => window.desktopActions)
  const browserPage = await browser.newPage()
  try {
    await browserPage.goto(origin)
    await browserPage.locator('#install-help summary').click()
    await browserPage.locator('#update-status').filter({hasText:'최신'}).waitFor()
    assert.ok(await browserPage.locator('#windows-download').isHidden())
    publishDesktop(change(1))
    await browserPage.evaluate(() => window.dispatchEvent(new Event('online')))
    const link = browserPage.locator('#windows-download')
    await link.waitFor()
    const downloading = browserPage.waitForEvent('download')
    await link.click()
    assert.equal((await downloading).suggestedFilename(), 'SharedCalendar-Windows.zip')
  } finally {
    await browserPage.close()
  }
  desktopRelease = undefined
  await panel.goto(origin)
  await panel.waitForFunction(() => !!navigator.serviceWorker.controller)
  await panel.locator('#install-help summary').click()
  assert.ok(await panel.locator('#windows-download').isHidden())
  await panel.locator('#auto-update').uncheck()
  publishDesktop(change(1))
  await panel.evaluate(() => window.dispatchEvent(new Event('online')))
  await desktopStatus('설치하려면')
  const announcement = () => panel.locator('#update-announcement')
  await announcement().waitFor()
  assert.equal(await announcement().locator('span').innerText(), 'Windows 앱 새 버전 ' + change(1) + '이 나왔어요.')
  assert.match(await panel.locator('#update-status').innerText(), /달력 기능은 최신 버전/)
  await panel.reload()
  await desktopStatus('설치하려면')
  await panel.waitForFunction(() => document.querySelector('#update-now')?.getAttribute('aria-busy') === 'false')
  assert.ok(await announcement().isHidden())
  tamperManifest = true
  const downloaded = desktopDownloads
  await click()
  await desktopStatus('확인하지 못했어요')
  assert.equal(desktopDownloads, downloaded)
  tamperManifest = false
  tamperPackage = true
  await click()
  await desktopStatus('업데이트하지 못했어요')
  assert.ok(!(await actions()).includes('apply'))
  tamperPackage = false
  const previousWeb = target
  publish(7)
  const nextDesktop = change(2)
  publishDesktop(nextDesktop)
  await panel.evaluate(() => {
    window.holdDesktopStage = true
    window.holdDesktopApply = true
    const banner = document.querySelector('#update-announcement span')
    window.updateMessages = []
    new MutationObserver(() => window.updateMessages.push(banner.textContent)).observe(banner, {childList:true})
  })
  const actionsBeforeDownload = await actions()
  let receiveDownload
  const requestedDownload = new Promise(resolve => {receiveDownload = resolve})
  await panel.route('**/api/desktop/package', route=>{receiveDownload(route)},{times:1})
  const [download] = await Promise.all([
    requestedDownload, panel.waitForRequest('**/api/desktop/package',{timeout:8000}), click(),
  ])
  assert.deepEqual(await panel.evaluate(() => window.updateMessages), [
    '달력 새 버전 ' + target + ' · Windows 앱 새 버전 ' + nextDesktop + '이 나왔어요.',
  ])
  console.log('Windows-only release announced once across reload, simultaneous web and Windows releases shared one announcement')
  await panel.locator('#month-add').click()
  await panel.locator('[name=title]').fill('다운로드 도중 편집')
  await download.continue()
  await desktopStatus('현재 작업이 끝나면')
  assert.equal(await panel.locator('[name=title]').inputValue(),'다운로드 도중 편집')
  assert.deepEqual((await actions()).slice(actionsBeforeDownload.length),['check'])
  await panel.locator('#schedule-cancel').click()
  await panel.waitForFunction(() => !!window.finishDesktopStage)
  await panel.locator('#month-add').click()
  await panel.locator('[name=title]').fill('검증 도중 편집')
  await panel.evaluate(() => window.finishDesktopStage())
  await desktopStatus('현재 작업이 끝나면')
  assert.equal(await panel.locator('[name=title]').inputValue(),'검증 도중 편집')
  assert.ok(!(await actions()).includes('apply'))
  await panel.locator('#schedule-cancel').click()
  await panel.locator('#desktop-restarting').waitFor()
  await panel.waitForFunction(() => !!window.finishDesktopApply)
  const add = await panel.locator('#month-add').boundingBox()
  await panel.mouse.click(add.x + add.width / 2, add.y + add.height / 2)
  assert.ok(await panel.locator('#schedule-editor').isHidden())
  await panel.evaluate(() => window.finishDesktopApply())
  await panel.waitForFunction(() => window.desktopApplied)
  await webVersion(previousWeb)
  assert.equal(await panel.evaluate(async() => {
    const metadata = await caches.open('dual-calendar-releases')
    return (await (await metadata.match('/.calendar/active')).json()).version
  }), previousWeb)
  await panel.evaluate(installed => localStorage.setItem('test.installed', installed), nextDesktop)
  await panel.close()
  panel = await native.newPage()
  await panel.goto(origin)
  await webVersion(target)
  assert.ok(!await panel.locator('#auto-update').isChecked())
  assert.ok(!(await actions()).includes('apply'))
  assert.equal(await panel.evaluate(() => localStorage.getItem('calendar.webUpdateAfterDesktop')), '')
  await native.close()
  console.log('Windows manual verified manifest and package, deferred stage during download and restart during verification, resumed simultaneous web update once')

  publishDesktop(change(2))
  const blocked = await nativeContext(browser, true)
  panel = await blocked.newPage()
  await panel.goto(origin)
  await desktopStatus('이전 시작에 실패했어요')
  assert.ok(await panel.locator('#auto-update').isChecked())
  assert.deepEqual(await actions(), ['check'])
  await panel.evaluate(() => window.rejectDesktopApply = true)
  await click()
  await desktopStatus('업데이트하지 못했어요')
  assert.ok(await panel.locator('#desktop-restarting').isHidden())
  await panel.evaluate(() => window.rejectDesktopApply = false)
  await click()
  await panel.waitForFunction(() => window.desktopApplied)
  assert.deepEqual((await actions()).slice(-3), ['check','stage','apply'])
  await blocked.close()
  console.log('Windows blocked startup skipped auto retry, unlocked after apply failure and accepted manual recovery')

  desktopRelease = undefined
  const automatic = await nativeContext(browser)
  panel = await automatic.newPage()
  await panel.goto(origin)
  await panel.locator('#auto-update').waitFor()
  await panel.locator('#month-add').click()
  await panel.locator('[name=title]').fill('자동 업데이트 중 유지할 초안')
  await panel.waitForFunction(() => document.querySelector('#update-now')?.getAttribute('aria-busy') === 'false')
  const actionsBeforeAuto = await actions()
  publishDesktop(change(2))
  await panel.evaluate(() => window.dispatchEvent(new Event('online')))
  await desktopStatus('현재 작업이 끝나면')
  assert.deepEqual((await actions()).slice(actionsBeforeAuto.length), ['check'])
  assert.equal(await panel.locator('[name=title]').inputValue(),'자동 업데이트 중 유지할 초안')
  await panel.locator('#schedule-cancel').click()
  await panel.waitForFunction(() => window.desktopApplied)
  assert.deepEqual((await actions()).slice(-3), ['check','stage','apply'])
  await automatic.close()
  console.log('Windows auto mode verified without a click, waited for draft to close before staging and applying')

  const mobile = await browser.newContext({
    viewport:{width:390,height:844}, isMobile:true, hasTouch:true,
    userAgent:'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 Chrome/132.0 Mobile Safari/537.36',
  })
  panel = await mobile.newPage()
  await panel.goto(origin)
  await webVersion(target)
  await panel.waitForFunction(() => !!navigator.serviceWorker.controller)
  await panel.locator('#install-help summary').tap()
  assert.ok(await panel.locator('#windows-download').isHidden())
  assert.ok(await panel.locator('#desktop-current-row').isHidden())
  assert.match(await panel.locator('#install-help').innerText(),/Android/)
  assert.match(await panel.locator('#install-help').innerText(),/iPhone/)
  publish(8)
  await panel.evaluate(() => window.dispatchEvent(new Event('online')))
  await webVersion(target)
  await mobile.close()
  console.log('mobile layout kept PWA updates and Android/iPhone instructions without native controls')
}

let browser
try{
  browser=await chromium.launch({channel:'msedge',headless:true})
  const context=await browser.newContext({viewport:{width:1120,height:760}})
  const page=await context.newPage()
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(12000)
  const atVersion=v=>page.locator('#update-current').getByText(v,{exact:true}).waitFor({state:'attached'})
  const status=text=>page.locator('#update-status').filter({hasText:text}).waitFor()
  const check=()=>page.locator('#update-now').click()
  const online=()=>page.evaluate(()=>window.dispatchEvent(new Event('online')))
  const auto=page.locator('#auto-update')
  await page.goto(origin)
  await atVersion(version)
  await page.waitForFunction(()=>!!navigator.serviceWorker.controller)
  assert.ok(await auto.isChecked())
  await page.locator('#install-help summary').click()
  for(const item of ['Android','iPhone','Windows 웹앱','Start-Calendar.cmd'])
    assert.ok((await page.locator('#install-help').innerText()).includes(item))
  await check()
  await status('최신')
  await auto.uncheck()
  publish(1)
  await page.reload()
  await atVersion(version)
  await page.locator('#update-available').getByText(target,{exact:true}).waitFor()
  assert.ok(!await auto.isChecked())
  await page.locator('#update-details summary').click()
  assert.match(await page.locator('#update-changes').innerText(),/시험 변경 1/)
  bad='/calendar/month.mjs'
  await check()
  await status('못했어요')
  await page.reload()
  await atVersion(version)
  bad='/sync/editor.mjs'
  delete bundle.files[bad]
  await check()
  await status('못했어요')
  await page.reload()
  await atVersion(version)
  await page.locator('#month-add').click()
  await page.locator('#schedule-cancel').click()
  bad=null
  publish(1)
  await check()
  await atVersion(change(1))
  await status('적용했어요')
  console.log('manual mode survived restart, corrupt file kept old release, one-click retry installed',target)
  await auto.check()
  await page.locator('#month-add').click()
  await page.locator('[name=title]').fill('저장 전 편집 유지')
  publish(2)
  await online()
  await page.waitForFunction(()=>document.querySelector('#update-status')?.textContent.includes('편집')||document.querySelector('#update-status')?.textContent.includes('저장')||document.querySelector('#update-status')?.textContent.includes('입력'))
  assert.equal(await page.locator('[name=title]').inputValue(),'저장 전 편집 유지')
  await page.locator('#schedule-cancel').click()
  await atVersion(change(2))
  assert.ok(await auto.isChecked())
  console.log('automatic update deferred until draft closed')
  const other=await context.newPage()
  await other.goto(origin)
  await other.locator('#update-current').waitFor()
  await other.locator('#month-add').click()
  await other.locator('[name=title]').fill('다른 창 입력')
  await page.bringToFront()
  publish(3)
  await online()
  await status('다른 달력 창')
  assert.equal(await other.locator('[name=title]').inputValue(),'다른 창 입력')
  await other.close()
  await atVersion(change(3))
  const cached=await page.evaluate(async()=> {
    const stores=await Promise.all((await caches.keys()).map(key=>caches.open(key)))
    return (await Promise.all(stores.map(store=>store.keys()))).flat().map(req=>new URL(req.url).pathname)
  })
  assert.ok(cached.includes('/updates/panel.mjs'))
  assert.ok(!cached.some(path=>path.startsWith('/api/')||path==='/release.json'))
  await page.locator('#month-add').click()
  await page.locator('[name=title]').fill('저장 중인 가상 일정')
  const sent=page.waitForRequest(r=>r.method()==='POST' && r.url().endsWith('/api/events'))
  await page.locator('#schedule-save').click()
  await sent
  publish(4)
  await online()
  await status('기기 연결이 끝나면')
  assert.equal(writes,1)
  save()
  await atVersion(change(4))
  assert.equal(writes,1)
  approval=true
  await page.reload()
  await page.locator('#requests form').waitFor()
  await page.getByRole('button',{name:'기기 초대'}).click()
  await page.getByLabel('초대 방식').selectOption('1')
  await page.getByRole('button',{name:'간편 초대 만들기'}).click()
  await page.locator('#issued-quick').waitFor()
  publish(5)
  await online()
  await status('기기 연결이 끝나면')
  await page.getByLabel('통화로 확인한 숫자').fill('654321')
  await page.getByRole('button',{name:'승인',exact:true}).click()
  await page.locator('#requests form').waitFor({state:'hidden'})
  assert.equal(await page.locator('#update-current').textContent(),change(4))
  await page.getByRole('button',{name:'링크와 번호 숨기기'}).click()
  await atVersion(change(5))
  await page.locator('#active-quick').waitFor()
  assert.equal(await page.locator('#link-quick').count(),0)
  assert.equal(approval,false)
  quickInvite=null
  console.log('delayed POST, approval and visible invite blocked swap until the invite was hidden')
  const fallback=await browser.newPage()
  await fallback.addInitScript(()=>{delete Navigator.prototype.serviceWorker})
  signedIn=false
  await fallback.goto(origin)
  await fallback.locator('#install-help summary').click()
  assert.match(await fallback.locator('#install-help').innerText(),/Start-Calendar.cmd/)
  signedIn=true
  await fallback.reload()
  await fallback.locator('#update-now').waitFor()
  assert.ok(await fallback.locator('#auto-update-control').isHidden())
  publish(6)
  bad='/sync/editor.mjs'
  const openNext=async()=>{
    const opened=fallback.waitForEvent('popup',{timeout:7000})
    await fallback.locator('#update-now').click()
    const next=await opened
    await next.waitForLoadState()
    return next
  }
  const failed=await openNext()
  assert.equal(await failed.locator('#schedule-panel').count(),0)
  await failed.close()
  assert.equal(await fallback.locator('#update-current').textContent(),change(5))
  await fallback.locator('#month-add').click()
  await fallback.locator('#schedule-cancel').click()
  bad=null
  const next=await openNext()
  await next.locator('#update-current').getByText(target,{exact:true}).waitFor({timeout:6000})
  await next.close()
  await fallback.close()
  console.log('no service worker: failed new tab left original usable and retry succeeded')
  assert.deepEqual(errors,[])
  assert.ok(checks>3)
  console.log('second window blocked swap, final version',change(5),'no personal responses cached')
  await desktopScenarios(browser)
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
}
