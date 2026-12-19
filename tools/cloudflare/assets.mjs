import {releaseManifest} from '../../server/release.mjs'
import {readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync, realpathSync, lstatSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join, dirname, relative, sep} from 'node:path'
import {assets} from '../../server/cloudflare/assets.mjs'

const project = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
const output = join(project, 'dist', 'cloudflare-public')
const allowed = new Set(Object.keys(assets).map(path=>path==='/' ? 'index.html' : path.slice(1)))
allowed.add('release.json')
function check(path) {
  if (relative(path,realpathSync(path)) || lstatSync(path).isSymbolicLink())
    throw Error('Unexpected asset path')
}
mkdirSync(dirname(output), {recursive:true})
check(dirname(output))
mkdirSync(output, {recursive:true})
check(output)
for (const entry of readdirSync(output,{recursive:true,withFileTypes:true})) {
  const name = relative(output,join(entry.parentPath,entry.name)).replaceAll(sep,'/')
  if (entry.isSymbolicLink() || (!entry.isDirectory() && (!entry.isFile() || !allowed.has(name) || lstatSync(join(output,name)).nlink!==1)))
    throw Error('Unexpected deployment file. Inspect the output directory before continuing.')
}
for(const [path,source] of Object.entries(assets)) {
  const from=join(project,'client',source)
  const dest=join(output,path==='/'?'index.html':path.slice(1))
  check(from)
  mkdirSync(dirname(dest),{recursive:true})
  check(dirname(dest))
  copyFileSync(from,dest)
}
const manifest = releaseManifest(path => readFileSync(join(output, path==='/'?'index.html':path.slice(1))))
writeFileSync(join(output, 'release.json'), manifest)
console.log('Prepared',allowed.size,'public files')
