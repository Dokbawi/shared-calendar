import {createHash} from 'node:crypto'
import {version, changes} from '../client/updates/release.mjs'
import {assets} from './cloudflare/assets.mjs'

// Only public app resources. The browser checks the service worker independently.
export function releaseManifest(readAsset) {
  const files = {}
  for (const path of Object.keys(assets)) {
    if (path !== '/reminders-sw.js')
      files[path] = createHash('sha256').update(readAsset(path)).digest('hex')
  }
  return JSON.stringify({version, changes, files})
}
