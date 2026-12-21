import assert from 'node:assert/strict'
import {createHash, randomBytes, randomUUID} from 'node:crypto'
import {mkdtempSync, readFileSync, realpathSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename, dirname, join, resolve} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'
import {convertV4MiniflareOptions, Log, LogLevel, Miniflare, Response} from 'miniflare'
import {unstable_getDurableObjectClassNameToUseSQLiteMap, unstable_readConfig} from 'wrangler'

const root = fileURLToPath(new URL('../../', import.meta.url))
// dispatchFetch preserves this request origin while using the simulator's random loopback port.
const origin = 'http://127.0.0.1:18429'
const foreignOrigin = 'https://unrelated.invalid'
const tokenPattern = /^[A-Za-z0-9_-]{43}$/
const sha256 = value => createHash('sha256').update(value).digest('hex')
const date = '2027-01-18'

function browser(call) {
  const cookies = new Map()
  const cookie = () => [...cookies].map(([name, value]) => name + '=' + value).join('; ')
  return {
    cookie,
    async api(path, body, status = 200, options = {}) {
      const started = Date.now()
      const response = await call(path, {body, cookie: cookie(), ...options})
      assert.ok([status].flat().includes(response.status),
        path + ' returned ' + response.status + ', expected ' + status)
      const result = await response.json()
      for (const entry of response.headers.getSetCookie()) {
        const [pair, ...attributes] = entry.split('; ')
        const [name, value] = pair.split('=')
        assert.match(name, /^__Host-(dualcal|claim)$/)
        for (const flag of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict']) {
          assert.ok(attributes.includes(flag), name + ' lacks ' + flag)
        }
        if (value) {
          assert.match(value, tokenPattern)
          if (name === '__Host-claim') {
            const age = Number(attributes.find(attribute => attribute.startsWith('Max-Age='))?.slice(8))
            assert.ok(age >= Math.max(0, Math.ceil((result.expires - Date.now()) / 1000)))
            assert.ok(age <= Math.ceil((result.expires - started) / 1000))
          } else {
            assert.ok(attributes.includes('Max-Age=7776000'))
          }
          cookies.set(name, value)
        } else {
          assert.ok(attributes.includes('Max-Age=0'))
          cookies.delete(name)
        }
      }
      if (response.status >= 400) {
        assert.deepEqual(Object.keys(result), ['error'])
        assert.equal(typeof result.error, 'string')
      }
      return result
    },
  }
}

async function waitFor(predicate, message) {
  const timeout = performance.now() + 4000
  while (!predicate() && performance.now() < timeout) await delay(10)
  assert.ok(predicate(), message)
}

async function connect(call, client) {
  const response = await call('/api/stream', {cookie: client.cookie(), upgrade: true})
  assert.equal(response.status, 101, 'WebSocket upgrade')
  const ws = response.webSocket
  assert.ok(ws)
  const frames = []
  let closed = false
  ws.addEventListener('message', event => frames.push(event.data))
  ws.addEventListener('close', () => { closed = true })
  ws.accept()
  const stream = {
    close() { if (!closed) ws.close(1000) },
    async next(type) {
      await waitFor(() => frames.length || closed, 'No WebSocket frame for ' + type)
      assert.ok(frames.length, 'WebSocket closed before ' + type)
      assert.deepEqual(JSON.parse(frames.shift()), {type})
    },
    async expired() {
      await waitFor(() => closed || frames.length, 'Revoked WebSocket stayed open')
      if (frames.length) await stream.next('expired')
      // The browser closes on the expired frame. The Miniflare bridge can omit the close event.
      stream.close()
    },
    async quiet() {
      await delay(100)
      assert.deepEqual(frames, [], 'Unexpected WebSocket traffic')
      assert.equal(closed, false)
    },
  }
  await stream.next('ready')
  return stream
}

test('local Worker protects access, syncs two people and persists across restart', {timeout: 45000}, async t => {
  const config = unstable_readConfig({config: join(root, 'wrangler.jsonc')})
  const binding = config.durable_objects.bindings.find(({name}) => name === 'CALENDAR')
  const usesSqlite = unstable_getDurableObjectClassNameToUseSQLiteMap(config.migrations)
  assert.ok(binding && usesSqlite.get(binding.class_name))
  assert.equal(config.assets.binding, 'ASSETS')
  assert.equal(config.assets.run_worker_first, true)
  const trial = process.env.CALENDAR_TEST_RELEASE
  if (trial) assert.match(trial,/^test-[a-f0-9]{32}$/)
  const releaseRoot = trial && join(root,'dist',trial)
  const bundle = await build({
    entryPoints: [trial ? join(releaseRoot,'dry-run/worker.js') : join(root,'tools/windows/worker.mjs')],
    loader: {'.bin':'binary'},
    plugins: trial ? [] : [{name:'mock-desktop-modules',setup(builder) {
      builder.onResolve({filter:/^\.\/(release\.json|install\.bin|update\.bin)$/}, ({path}) =>
        ({path,namespace:'desktop'}))
      builder.onLoad({filter:/.*/,namespace:'desktop'}, ({path}) => path.endsWith('.json')
        ? {contents:'{"payload":"test","signature":"fixture"}',loader:'json'}
        : {contents:path,loader:'binary'})
    }}],
    bundle: true, write: false, format: 'esm',
    external: ['cloudflare:*', 'node:*'],
  })

  const scratchRoot = realpathSync(tmpdir())
  const scratch = mkdtempSync(join(scratchRoot, 'calendar-workers-'))
  const bootstrap = randomBytes(32).toString('base64url')
  let runtime
  let blockedFetches = 0
  t.after(async () => {
    try {
      await runtime?.dispose()
    } finally {
      if (dirname(scratch) === scratchRoot && basename(scratch).startsWith('calendar-workers-')) {
        rmSync(scratch, {recursive: true, force: true})
      }
    }
  })
  async function start() {
    runtime = new Miniflare(convertV4MiniflareOptions({
      host: '127.0.0.1', port: 0, cf: false, telemetry: {enabled: false}, logRequests: false,
      log: new Log(LogLevel.ERROR),
      resourcePersistencePath: scratch,
      unsafeInspectDurableObjects: true,
      name: config.name, modules: true, script: bundle.outputFiles[0].text,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      bindings: {CALENDAR_ORIGIN: origin, BOOTSTRAP_HASH: sha256(bootstrap)},
      durableObjects: {CALENDAR: {className: binding.class_name, useSQLite: true}},
      assets: {
        directory: resolve(root, config.assets.directory), binding: config.assets.binding,
        run_worker_first: config.assets.run_worker_first,
        routerConfig: {has_user_worker: true},
        assetConfig: {html_handling: config.assets.html_handling},
      },
      outboundService() {
        blockedFetches++
        return new Response('Network disabled in this test', {status: 503})
      },
    }))
    await runtime.ready
  }
  function call(path, {body, cookie, upgrade, headers = {}, urlOrigin = origin} = {}) {
    const requestHeaders = new Headers({
      Origin: origin,
      ...(cookie ? {Cookie: cookie} : {}),
      ...(upgrade ? {Upgrade: 'websocket'} : {}),
      ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
      ...headers,
    })
    const timeout = AbortSignal.timeout(5000)
    return runtime.dispatchFetch(urlOrigin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: upgrade ? undefined : timeout,
      redirect: 'manual',
    })
  }
  const anonymous = browser(call)
  async function desktop(client, status) {
    for (const name of ['release','package','install']) {
      const response=await call('/api/desktop/'+name,{cookie:client.cookie()})
      assert.equal(response.status,status,name)
      assert.equal(response.headers.get('cache-control'),'private, no-store')
      if (status!==200) continue
      if (name==='release') {
        const manifest=await response.json()
        if (trial) assert.deepEqual(manifest,JSON.parse(readFileSync(join(releaseRoot,'release.json'))))
        else assert.equal(manifest.payload,'test')
      }
      else {
        assert.match(response.headers.get('content-disposition'),/^attachment;/)
        assert.equal(response.headers.get('content-type'),'application/zip')
        const module=name==='install'?'./install.bin':'./update.bin'
        if (trial) assert.ok(Buffer.from(await response.arrayBuffer()).equals(readFileSync(join(releaseRoot,module))))
        else assert.equal(await response.text(),module)
      }
    }
  }
  const owner = browser(call)
  const friend = browser(call)
  const replacement = browser(call)
  const recovered = browser(call)
  const authorization = {headers: {Authorization: 'Bearer ' + bootstrap}}
  const save = (client, body, status) => client.api('/api/events', body, status)
  const list = client => client.api('/api/events?members=1')
  const setting = (client, sharedEditing, status) => client.api('/api/shared-editing', {sharedEditing}, status)
  const detail = (client, id, status) => client.api('/api/events/' + id, undefined, status)
  const who = async client => {
    const result = await client.api('/api/me')
    assert.equal(result.transport, 'websocket')
    return result.user
  }
  const request = (client, invite, deviceName, status) => client.api('/api/request', {invite, deviceName}, status)
  const claim = (client, pending, status) => client.api('/api/claim', {pending}, status)
  const makeInvite = (purpose, status, durationMinutes) => owner.api('/api/invite',
    {target: 'friend', purpose, name: 'Test Friend', durationMinutes}, status)
  const decide = (id, code, status, client = owner) => client.api('/api/decide', {id, code, approve: true}, status)

  await start()
  const page = await call('/')
  assert.equal(page.status, 200, page.status === 200 ? '' : await page.text())
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  assert.match(await page.text(), /src="\/access\.mjs"/)
  const client = await call('/access.mjs')
  assert.equal(client.status, 200)
  assert.match(client.headers.get('content-type'), /javascript/)
  assert.match(await client.text(), /기기 연결/)
  assert.equal((await call('/', {urlOrigin: 'http://127.0.0.1:18430'})).status, 403)
  assert.equal(await who(anonymous), null)
  await desktop(anonymous,401)
  for (const path of ['/release.json','/update.bin','/install.bin','/desktop/install','/SharedCalendar-Windows.zip']) {
    const response=await call(path)
    if (path==='/release.json') assert.doesNotMatch(await response.text(),/fixture|\.bin|desktop\/install/)
    else assert.equal(response.status,404)
  }
  await anonymous.api('/api/events?members=1', undefined, 401)
  await setting(anonymous, false, 401)
  await anonymous.api('/api/access', undefined, 401)
  await anonymous.api('/api/stream', undefined, 401, {upgrade: true})
  await anonymous.api('/api/bootstrap', {name: 'Test Owner'}, [403, 404])
  await anonymous.api('/api/bootstrap', {name: 'Test Owner'}, [403, 404], {
    headers: {Authorization: 'Bearer ' + randomBytes(32).toString('base64url')},
  })
  await anonymous.api('/api/bootstrap', {name: 'Test Owner'}, 403, {
    headers: {...authorization.headers, Origin: foreignOrigin},
  })
  const setup = await anonymous.api('/api/bootstrap', {name: 'Test Owner'}, 200, authorization)
  assert.match(setup.invite, tokenPattern)
  assert.match(setup.recovery, tokenPattern)
  await anonymous.api('/api/bootstrap', {name: 'Duplicate'}, [403, 404, 409], authorization)
  assert.deepEqual(await request(owner, setup.invite, 'Test PC'), {connected: true})
  await request(anonymous, setup.invite, 'Second PC', 410)
  const ownerUser = await who(owner)
  assert.equal(ownerUser.role, 'owner')
  await desktop(owner,200)
  await owner.api('/api/desktop/package', undefined,403,{headers:{Origin:foreignOrigin}})
  assert.equal((await list(owner)).sharedEditing, true)
  await owner.api('/api/events?members=1', undefined, 403, {headers: {Origin: foreignOrigin}})
  await owner.api('/api/events', {date, title: 'Never saved'}, 403, {headers: {Origin: foreignOrigin}})
  await owner.api('/api/events?members=1', undefined, 403, {headers: {'Sec-Fetch-Site': 'cross-site'}})
  await owner.api('/api/stream', undefined, 403, {upgrade: true, headers: {Origin: foreignOrigin}})
  t.diagnostic('R34 assets, anonymous API and WebSocket, cross-origin checks and one-time bootstrap')

  const denied = await makeInvite('join')
  const deniedRequest = await request(anonymous, denied.invite, 'Rejected device')
  assert.match(deniedRequest.code, /^[0-9]{6}$/)
  const wrongCode = deniedRequest.code === '000000' ? '000001' : '000000'
  await decide(denied.id, wrongCode, 400)
  await claim(anonymous, deniedRequest.pending, 410)
  assert.equal(await who(anonymous), null)

  const ownerStream = await connect(call, owner)
  const friendInvite = await makeInvite('join')
  await ownerStream.next('access')
  const pending = await request(friend, friendInvite.invite, 'Test Phone')
  await ownerStream.next('access')
  assert.match(pending.pending, /^[a-f0-9]{64}$/)
  assert.match(pending.code, /^[0-9]{6}$/)
  const claimKey = friend.cookie().split('=')[1]
  assert.equal(pending.pending, sha256('claim:' + claimKey))
  assert.notEqual(pending.pending, claimKey)
  await request(anonymous, friendInvite.invite, 'Invite replay', 410)
  await friend.api('/api/stream', undefined, 401, {upgrade: true})
  assert.deepEqual(await claim(friend, pending.pending), {waiting: true})
  await desktop(friend,401)
  await claim(replacement, pending.pending, 403)
  const access = await owner.api('/api/access')
  assert.equal(access.requests.find(entry => entry.id === friendInvite.id).code, pending.code)
  await decide(friendInvite.id, pending.code)
  await ownerStream.next('access')
  assert.deepEqual(await claim(friend, pending.pending), {connected: true})
  await ownerStream.next('access')
  assert.match(friend.cookie(), /^__Host-dualcal=/)
  const friendUser = await who(friend)
  assert.equal(friendUser.role, 'friend')
  await desktop(friend,200)
  assert.notEqual(friendUser.memberId, ownerUser.memberId)
  await friend.api('/api/access', undefined, 403)
  await friend.api('/api/invite', {target: 'friend', purpose: 'device'}, 403)
  await friend.api('/api/revoke', {id: ownerUser.id}, 403)
  await makeInvite('join', 409)
  t.diagnostic('R34 invite replay, wrong approval code, cookie-bound claim, approval and owner-only management')

  let friendStream = await connect(call, friend)
  const ownerOnly = (await save(owner, {date, visibility: 'private', title: 'Owner private', requestId: randomUUID()})).event
  await ownerStream.next('events')
  await friendStream.quiet()
  const friendOnly = (await save(friend, {date, visibility: 'private', title: 'Friend private', requestId: randomUUID()})).event
  await friendStream.next('events')
  await ownerStream.quiet()
  assert.deepEqual((await list(owner)).events, [ownerOnly])
  assert.deepEqual((await list(friend)).events, [friendOnly])
  await detail(friend, ownerOnly.id, 404)
  await detail(owner, friendOnly.id, 404)
  await save(friend, {id: ownerOnly.id, version: 1, requestId: randomUUID(), title: 'Forbidden edit'}, 404)

  const quickOptions = {target:'friend', purpose:'device', quick:true}
  await owner.api('/api/invite',{target:'friend',purpose:'device',durationMinutes:60,quickDevice:'iphone'},409)
  const createQuick = {action:'create'}
  await anonymous.api('/api/friend-invite', createQuick, 401)
  await owner.api('/api/friend-invite', createQuick, 403)
  await friend.api('/api/friend-invite',{...createQuick,target:'owner'},400)
  await friend.api('/api/friend-invite',{action:'revoke'},400)
  assert.deepEqual(await friend.api('/api/friend-invite'),{quickInvite:null})
  const createdQuick = await friend.api('/api/friend-invite', createQuick)
  await ownerStream.next('access')
  await friendStream.next('friend-invite')
  assert.deepEqual(Object.keys(createdQuick).sort(),['id','invite','pin'])
  assert.deepEqual(await friend.api('/api/friend-invite'),{quickInvite:{id:createdQuick.id}})
  await owner.api('/api/invite', quickOptions, 409)
  await friend.api('/api/friend-invite', createQuick, 409)
  await friend.api('/api/cancel',{id:createdQuick.id},403)
  const replaceQuick={action:'replace',id:createdQuick.id}
  const swaps=await Promise.all([1,2].map(()=>friend.api('/api/friend-invite',replaceQuick,[200,409])))
  assert.equal(swaps.filter(result=>Boolean(result.id)).length,1)
  const issued=swaps.find(result=>result.id)
  assert.deepEqual(Object.keys(issued).sort(),['id','invite','pin'])
  assert.notEqual(issued.invite,createdQuick.invite)
  await ownerStream.next('access')
  await friendStream.next('friend-invite')
  await friend.api('/api/friend-invite',{action:'revoke',id:createdQuick.id},409)
  await anonymous.api('/api/request',{invite:createdQuick.invite,pin:createdQuick.pin,deviceName:'Replaced'},410,
    {headers:{'CF-Connecting-IP':'192.0.2.12'}})
  const newPhone = browser(call)
  const newHome = browser(call)
  const redeem = (client, deviceName, pin, status = 200) => client.api('/api/request',
    {invite:issued.invite, deviceName, pin}, status,
    {headers:{'CF-Connecting-IP':client===newPhone?'192.0.2.10':'192.0.2.11'}})
  assert.match(issued.pin,/^\d{6}$/)
  assert.deepEqual((await owner.api('/api/access')).quickInvite,{id:issued.id,name:friendUser.name})
  await redeem(newPhone,'Friend iPhone',undefined,400)
  await redeem(newPhone,'Friend iPhone',issued.pin==='000000'?'000001':'000000',400)
  assert.equal(await who(newPhone),null)
  assert.deepEqual(await redeem(newPhone,'Friend iPhone',issued.pin),{connected:true})
  await ownerStream.next('access')
  await friendStream.next('devices')
  assert.deepEqual(await redeem(newHome,'Friend home PC',issued.pin),{connected:true})
  await ownerStream.next('access')
  await friendStream.next('devices')
  assert.deepEqual((await owner.api('/api/access')).invites,[])
  assert.equal((await owner.api('/api/access')).quickInvite.id,issued.id)
  await newHome.api('/api/revoke',{id:friendUser.id},403)
  await newHome.api('/api/friend-invite',{action:'revoke',id:issued.id})
  await ownerStream.next('access')
  await friendStream.next('friend-invite')
  assert.deepEqual(await friend.api('/api/friend-invite'),{quickInvite:null})
  await redeem(anonymous,'Invite revoked',issued.pin,410)
  assert.equal((await owner.api('/api/access')).quickInvite,null)
  assert.equal((await who(newHome)).memberId,friendUser.memberId)

  assert.equal(friendOnly.authorId,friendUser.memberId)
  assert.equal(friendOnly.updatedBy,friendUser.memberId)
  for(const [client,title] of [[newPhone,'Private from iPhone'],[newHome,'Private from home PC']]){
    const identity = await who(client)
    assert.equal(identity.role,'friend')
    assert.equal(identity.memberId,friendUser.memberId)
    assert.notEqual(identity.id,friendUser.id)
    assert.deepEqual(await detail(client,friendOnly.id),{event:friendOnly})
    const own = (await save(client,{date,visibility:'private',title,requestId:randomUUID()})).event
    assert.equal(own.authorId,friendUser.memberId)
    assert.equal(own.updatedBy,friendUser.memberId)
    await friendStream.next('events')
    for(const device of [friend,newPhone,newHome]) assert.deepEqual(await detail(device,own.id),{event:own})
    await detail(owner,own.id,404)
    await save(client,{id:own.id,version:own.version,requestId:randomUUID(),action:'delete'})
    await friendStream.next('events')
  }
  await ownerStream.quiet()
  t.diagnostic('Friend invite create, concurrent replacement, stale revocation refusal and live cancellation without unlinking existing devices')

  const create = {date, title: 'Shared plan', requestId: randomUUID()}
  const [created, duplicate] = await Promise.all([save(owner, create), save(owner, create)])
  assert.deepEqual(duplicate, created)
  const shared = created.event
  assert.equal(shared.visibility, 'shared')
  assert.equal(shared.authorId, ownerUser.memberId)
  await ownerStream.next('events')
  await friendStream.next('events')
  assert.deepEqual(await detail(friend, shared.id), created)

  const change = {id: shared.id, version: shared.version, title: 'Updated by friend', requestId: randomUUID()}
  const updated = await save(friend, change)
  assert.equal(updated.event.version, 2)
  assert.equal(updated.event.updatedBy, friendUser.memberId)
  assert.deepEqual(await detail(owner, shared.id), updated)
  assert.deepEqual(await save(friend, change), updated)
  await save(friend, {...change, title: 'Different replay'}, 409)
  await save(owner, {...change, requestId: randomUUID()}, 409)
  await ownerStream.next('events')
  await friendStream.next('events')

  const storage = await runtime.unsafeGetDurableObjectStorage(config.name, binding.class_name, {name: 'calendar'})
  const retry = {id: shared.id, version: 2, title: 'Saved after failure', requestId: randomUUID()}
  await storage.exec("CREATE TRIGGER fail_calendar_ledger BEFORE INSERT ON event_requests BEGIN SELECT RAISE(ABORT, 'test calendar ledger failure'); END")
  await save(owner, retry, 500)
  assert.deepEqual(await detail(owner, shared.id), updated)
  assert.deepEqual(await storage.exec('SELECT request_id FROM event_requests WHERE request_id=?', retry.requestId), [])
  await Promise.all([ownerStream.quiet(), friendStream.quiet()])
  await storage.exec('DROP TRIGGER fail_calendar_ledger')
  friendStream.close()
  const retried = await save(owner, retry)
  assert.equal(retried.event.version, 3)
  await ownerStream.next('events')
  friendStream = await connect(call, friend)
  assert.deepEqual(await detail(friend, shared.id), retried)
  assert.deepEqual(await save(owner, retry), retried)
  await ownerStream.quiet()
  t.diagnostic('R35 two-way WebSocket sync, private visibility, concurrent and conflicting retries, SQLite rollback and reconnect')

  await setting(friend, false, 403)
  await setting(owner, 0, 400)
  await storage.exec("CREATE TRIGGER fail_calendar_setting BEFORE INSERT ON event_settings BEGIN SELECT RAISE(ABORT, 'test calendar setting failure'); END")
  await setting(owner, false, 500)
  assert.equal((await list(friend)).sharedEditing, true)
  await Promise.all([ownerStream.quiet(), friendStream.quiet()])
  await storage.exec('DROP TRIGGER fail_calendar_setting')
  assert.deepEqual(await setting(owner, false), {sharedEditing: false})
  await Promise.all([ownerStream.next('events'), friendStream.next('events')])
  assert.equal((await list(friend)).sharedEditing, false)
  assert.deepEqual(await detail(friend, shared.id), retried)
  const crossEdit = {id: shared.id, version: 3, requestId: randomUUID(), done: true}
  await save(friend, crossEdit, 403)
  await save(friend, {id: shared.id, version: 1, requestId: randomUUID(), title: 'Stale write'}, 403)
  await save(friend, {id: shared.id, version: 3, requestId: randomUUID(), action: 'delete'}, 403)
  await detail(friend, ownerOnly.id, 404)
  await Promise.all([ownerStream.quiet(), friendStream.quiet()])

  await owner.api('/api/revoke', {id: friendUser.id})
  await desktop(friend,401)
  await friendStream.expired()
  await ownerStream.next('access')
  await friend.api('/api/events?members=1', undefined, 401)
  await friend.api('/api/stream', undefined, 401, {upgrade: true})
  const beforeInvite = Date.now()
  const replacementInvite = await makeInvite('device', 200, 60)
  assert.ok(replacementInvite.expires >= beforeInvite + 3_600_000)
  assert.ok(replacementInvite.expires <= Date.now() + 3_600_000)
  const replacementRequest = await request(replacement, replacementInvite.invite, 'Replacement Phone')
  await decide(replacementInvite.id, replacementRequest.code)
  assert.deepEqual(await claim(replacement, replacementRequest.pending), {connected: true})
  assert.equal((await who(replacement)).memberId, friendUser.memberId)
  assert.deepEqual(await detail(replacement, friendOnly.id), {event: friendOnly})
  // Consume the four management updates so the next signal must belong to recovery.
  for (let i = 0; i < 4; i++) await ownerStream.next('access')
  const recovery = await recovered.api('/api/recover', {recovery: setup.recovery, deviceName: 'Recovered PC'})
  assert.equal(recovery.connected, true)
  assert.match(recovery.recovery, tokenPattern)
  assert.notEqual(recovery.recovery, setup.recovery)
  await ownerStream.expired()
  assert.equal(await who(owner), null)
  await anonymous.api('/api/recover', {recovery: setup.recovery, deviceName: 'Replayed recovery'}, 410)
  t.diagnostic('R34 revocation signals expiry, old cookie is blocked, replacement and recovery preserve identity')

  await runtime.dispose()
  await start()
  assert.equal((await who(recovered)).memberId, ownerUser.memberId)
  assert.equal((await who(replacement)).memberId, friendUser.memberId)
  const pair = [{memberId: ownerUser.memberId, name: ownerUser.name}, {memberId: friendUser.memberId, name: friendUser.name}]
  await desktop(replacement,200)
  await desktop(friend,401)
  t.diagnostic('R44 private desktop modules: authenticated owner and friend, pending, revoked and reconnected')
  const ownerState = await list(recovered)
  const friendState = await list(replacement)
  assert.deepEqual(ownerState.members, pair)
  assert.deepEqual(friendState.members, pair)
  assert.equal(ownerState.sharedEditing, false)
  assert.equal(friendState.sharedEditing, false)
  assert.deepEqual(ownerState.events, [ownerOnly, retried.event])
  assert.deepEqual(friendState.events, [friendOnly, retried.event])
  assert.deepEqual(await save(recovered, retry), retried)
  await friend.api('/api/stream', undefined, 401, {upgrade: true})
  await owner.api('/api/events?members=1', undefined, 401)
  const restarted = await connect(call, replacement)
  await save(replacement, crossEdit, 403)
  assert.deepEqual(await setting(recovered, true), {sharedEditing: true})
  await restarted.next('events')
  assert.equal((await list(replacement)).sharedEditing, true)
  const completed = await save(replacement, crossEdit)
  assert.equal(completed.event.done, true)
  await restarted.next('events')
  const deletion = {id: shared.id, version: completed.event.version, requestId: randomUUID(), action: 'delete'}
  assert.deepEqual(await save(recovered, deletion), {deleted: true})
  await restarted.next('events')
  await detail(replacement, shared.id, 404)
  restarted.close()
  const imported = (client, body, status, options) => client.api('/api/import/calendar-task', body, status, options)
  const separator = '-'.repeat(80)
  const text = ['[2027-01-01]',separator,...Array.from({length:782},(_,i)=>(i+1) + '. Fixture ' + i)].join('\n')
  const preview = {action:'preview',text}
  const saveImport = {...preview, action:'save'}
  await imported(anonymous, preview, 401)
  await imported(replacement, preview, 403)
  await imported(recovered, saveImport, 403, {headers:{Origin:foreignOrigin}})
  await imported(recovered, {...saveImport,text:text+'\nIncorrect line'}, 400)
  await imported(recovered, {...preview,text:'x'.repeat(256*1024+1)}, 413)
  const newBatch = {input:782,added:782,skipped:0}
  assert.deepEqual(await imported(recovered, preview), newBatch)
  assert.equal((await list(recovered)).events.length,1)
  const importStorage = await runtime.unsafeGetDurableObjectStorage(config.name,binding.class_name,{name:'calendar'})
  await importStorage.exec("CREATE TRIGGER fail_import BEFORE INSERT ON events WHEN NEW.title='Fixture 500' BEGIN SELECT RAISE(ABORT, 'test import failure'); END")
  await imported(recovered, saveImport, 500)
  assert.deepEqual(await imported(recovered, preview), newBatch)
  assert.equal((await list(recovered)).events.length,1)
  await importStorage.exec('DROP TRIGGER fail_import')
  assert.deepEqual(await imported(recovered, saveImport), newBatch)
  const importedEvents=(await list(recovered)).events.filter(event=>event.title.startsWith('Fixture '))
  assert.equal(importedEvents.length,782)
  assert.ok(importedEvents.every(event=>event.visibility==='private' && event.authorId===ownerUser.memberId))
  assert.equal((await list(replacement)).events.length,1)
  const [edited,removed] = importedEvents
  const editedImport = await save(recovered,{id:edited.id, version:1, requestId:randomUUID(), title:'Edited after import'})
  await save(recovered,{id:removed.id,version:1,requestId:randomUUID(),action:'delete'})
  await runtime.dispose()
  await start()
  const noNewImports = {input:782,added:0,skipped:782}
  assert.deepEqual(await detail(recovered,edited.id),editedImport)
  await detail(recovered,removed.id,404)
  assert.deepEqual(await imported(recovered,preview),noNewImports)
  assert.deepEqual(await imported(recovered,{...saveImport,visibility:'shared'}),noNewImports)
  assert.deepEqual(await detail(recovered,edited.id),editedImport)
  await detail(recovered,removed.id,404)
  const duplicateRows=text+'\n783. Fixture 0'
  assert.deepEqual(await imported(recovered,{...saveImport,text:duplicateRows,visibility:'shared'}),
    {input:783,added:1,skipped:782})
  const friendImports=(await list(replacement)).events.filter(event=>event.title.startsWith('Fixture '))
  assert.deepEqual(friendImports.map(event=>event.title),['Fixture 0'])
  assert.equal(friendImports[0].visibility,'shared')
  t.diagnostic('CalendarTask 782 rows, invalid format, authority, deliberate rollback, reopen and replay after edit/delete, identical row multiplicity, explicit sharing')
  assert.equal(blockedFetches, 0)
  t.diagnostic('R35 persisted access, events and retry ledger across local runtime restart; reconnected WebSocket and shared deletion')
  t.diagnostic('R36–R37 owner-only edit preference, failed persistence, live updates, stale write denial and retry after re-enable')
})
