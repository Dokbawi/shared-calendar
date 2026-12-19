import {DatabaseSync} from 'node:sqlite';
import {readFileSync,mkdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {Access} from './store.mjs';
import {calendarServer} from './http.mjs';
import {createHolidays} from '../holidays/index.mjs';

const env=process.env;
const dir=resolve(env.CALENDAR_DATA||join(homedir(),'.shared-calendar'));
const origin=env.CALENDAR_ORIGIN||'https://localhost:8443';
const url=new URL(origin);
if (url.protocol!=='https:'||url.origin!==origin) throw Error('CALENDAR_ORIGIN 형식은 https://호스트[:포트]입니다.');
process.umask(0o077);
mkdirSync(dir,{recursive:true,mode:0o700});
const db=new DatabaseSync(join(dir,'calendar.sqlite'));
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;');
const cmd=process.argv[2];
if(cmd==='reset-after-restore'){
  if(!process.stdout.isTTY)throw Error('소유자 개인 터미널에서만 실행하세요.');
  const {recovery}=new Access(db).invalidateAll();
  console.log('모든 연결과 초대를 무효화했습니다. 새 소유자 복구 코드 (별도 보관)',recovery);
  db.close();
}else if(cmd==='setup'){
  if(!process.stdout.isTTY)throw Error('초기 설정은 개인 터미널에서만 실행하세요.');
  const {invite,recovery}=new Access(db).setup(process.argv[3]||'나');
  console.log('소유자 한 명만 보는 초기 설정입니다. 화면과 코드를 공유하지 마세요.');
  console.log('10분 이내 첫 연결',origin+'/#invite='+invite);
  console.log('일회용 소유자 복구 코드 (별도 보관)',recovery);
  db.close();
}else{
  if(cmd)throw Error('지원하지 않는 명령입니다.');
  if(!env.CALENDAR_CERT||!env.CALENDAR_KEY)throw Error('README.md에 따라 CALENDAR_CERT와 CALENDAR_KEY를 설정하세요.');
  const tls={cert:readFileSync(env.CALENDAR_CERT),key:readFileSync(env.CALENDAR_KEY)};
  const server=calendarServer({db,tls,origin,holidays:createHolidays(db)});
  server.listen(Number(url.port||443),env.CALENDAR_BIND||'127.0.0.1',()=>console.log('둘이 쓰는 달력',origin));
}
