import {createHash, randomBytes} from 'node:crypto'
import {createInterface} from 'node:readline/promises'

const [origin, name] = process.argv.slice(2)
if (!process.stdin.isTTY || !process.stdout.isTTY ||
    !/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(origin) || !name?.trim()) {
  console.error('개인 터미널에서 node tools/cloudflare/owner.mjs https://작업명.계정주소.workers.dev "표시 이름" 형식으로 실행하세요.')
  process.exit(1)
}
const key = randomBytes(32).toString('base64url')
const input = createInterface({input:process.stdin, output:process.stdout})
try {
  console.log('자신의 Worker 주소와 처음 등록할 소유자 이름을 확인하세요.', origin, name)
  console.log('해당 Worker의 임시 Secret BOOTSTRAP_HASH에 다음 해시만 저장하세요.')
  console.log(createHash('sha256').update(key).digest('hex'))
  if (await input.question('저장 후 주소를 다시 입력하면 소유자가 등록됩니다. 취소하려면 Enter를 누르세요.\n') === origin) {
    const response = await fetch(origin+'/api/bootstrap', {
      method:'POST', redirect:'error',
      headers:{Origin:origin, Authorization:'Bearer '+key, 'Content-Type':'application/json'},
      body:JSON.stringify({name})
    })
    if (!response.ok) throw Error('HTTP '+response.status)
    const {invite,recovery} = await response.json()
    if (![invite,recovery].every(value => /^[A-Za-z0-9_-]{43}$/.test(value))) throw Error('응답 형식 오류')
    console.log('소유자 전용 링크를 10분 안에 여세요. 친구에게 전달하지 마세요.\n'+origin+'/#invite='+invite)
    console.log('복구 코드를 비밀번호 관리자에 보관한 뒤 터미널을 닫으세요.\n'+recovery)
  }
} catch (error) {
  console.error('등록 결과를 확인하세요. 연결이 끊겼다면 중복 등록 전에 서버 상태를 확인하세요.', error.message)
  process.exitCode = 1
} finally {
  console.log('Worker에서 임시 BOOTSTRAP_HASH를 제거하세요.')
  input.close()
}
