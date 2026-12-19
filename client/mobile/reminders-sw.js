self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil(self.clients.matchAll({type:'window', includeUncontrolled:true}).then(windows =>
    windows.length ? windows[0].focus() : self.clients.openWindow('/')))
})

// Store only verified, release-specific public assets. All API calls stay on the network.
const prefix = 'dual-calendar-files-'
const metadata = 'dual-calendar-releases'
const current = '/.calendar/active'
const prepared = '/.calendar/prepared'
const staticPath = path => path === '/' || /^\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.(?:css|svg|png|webmanifest|mjs)$/.test(path) && !path.startsWith('/api/')
const required = [
  '/', '/access.mjs', '/access.css', '/manifest.webmanifest', '/icon.svg',
  '/calendar-180.png', '/calendar-192.png', '/calendar-512.png',
  '/calendar/month.mjs', '/calendar/month.css', '/calendar/occurrences.mjs',
  '/sync/editor.mjs', '/sync/editor.css', '/mobile/reminders.mjs', '/dates/index.mjs',
  '/updates/panel.mjs', '/updates/panel.css', '/updates/release.mjs',
]
const validVersion = value => typeof value === 'string' && /^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(value)
const getMeta = async path => (await (await caches.open(metadata)).match(path))?.json()
const getFile = async path => {
  const res = await fetch(path, {cache:'no-store', credentials:'omit', redirect:'error', signal:AbortSignal.timeout(20000)})
  if (res.status !== 200 || res.type !== 'basic') throw Error('Unavailable asset')
  return res
}

async function stage(version) {
  const manifest = await (await getFile('/release.json')).json()
  const {version: next, files} = manifest
  if (!validVersion(next) || (version && next !== version) ||
      !required.every(path => files?.[path]) || Object.keys(files).length > 100) throw Error('Invalid release')
  const active = await getMeta(current)
  if (active?.version === next) return next
  const cacheName = prefix + next
  const cache = await caches.open(cacheName)
  const tasks = Object.entries(files).map(async ([path, expected]) => {
    if (!staticPath(path) || !/^[0-9a-f]{64}$/.test(expected)) throw Error('Invalid path')
    const file = await getFile(path)
    const bytes = await file.clone().arrayBuffer()
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    const actual = Array.from(digest, b => b.toString(16).padStart(2,'0')).join('')
    if (actual !== expected) throw Error('Incomplete release')
    await cache.put(path, file)
  })
  if ((await Promise.allSettled(tasks)).some(t => t.status === 'rejected')) {
    await caches.delete(cacheName)
    throw Error('Download failed')
  }
  const meta = await caches.open(metadata)
  await meta.put(prepared, Response.json({version:next, paths:Object.keys(files)}))
  return next
}

async function apply(version, source) {
  if ((await getMeta(current))?.version === version) return {ok:true, version}
  const next = await getMeta(prepared)
  if (next?.version !== version) throw Error('Not staged')
  const name = prefix + version
  const staged = await caches.open(name)
  if (!(await Promise.all(next.paths.map(path => staged.match(path)))).every(Boolean)) throw Error('Missing files')
  if (source) {
    const pages = await self.clients.matchAll({type:'window', includeUncontrolled:true})
    if (pages.some(page => page.id !== source.id)) return {ok:false,reason:'windows'}
  }
  const meta = await caches.open(metadata)
  await meta.put(current, Response.json(next))
  // Cleanup can fail independently after committing the active version.
  try {
    await meta.delete(prepared)
    for (const key of await caches.keys()) if (key.startsWith(prefix) && key !== name) await caches.delete(key)
  } catch {}
  return {ok:true, version}
}

let queue = Promise.resolve()
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    if (!await getMeta(current)) await apply(await stage())
    await self.skipWaiting()
  })())
})
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

self.addEventListener('message', event => {
  const {type, version} = event.data ?? {}
  const port = event.ports[0]
  if (!port || !event.source || !validVersion(version) ||
      !['calendar-prepare', 'calendar-apply'].includes(type)) return
  queue = queue.then(async () => {
    const result = type === 'calendar-prepare'
      ? {ok:true, version: await stage(version)}
      : await apply(version, event.source)
    port.postMessage(result)
  }).catch(() => port.postMessage({ok:false,reason:'failed'}))
  event.waitUntil(queue)
})

self.addEventListener('fetch', event => {
  const req = event.request
  const url = new URL(req.url)
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.search || !staticPath(url.pathname)) return
  event.respondWith((async () => {
    const active = await getMeta(current)
    if (active?.paths.includes(url.pathname)) {
      const cached = await caches.match(url.pathname, {cacheName: prefix + active.version})
      if (cached) return cached
    }
    return fetch(req)
  })())
})
