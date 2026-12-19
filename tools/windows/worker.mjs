// Copied into dist/windows-<version> alongside three private Worker modules.
import {calendarWorker} from '../../server/cloudflare/worker.mjs'
import release from './release.json'
import update from './update.bin'
import install from './install.bin'
export {CalendarRoom} from '../../server/cloudflare/worker.mjs'
export default calendarWorker({release, package:update, install})
