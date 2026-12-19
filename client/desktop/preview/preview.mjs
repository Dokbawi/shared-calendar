import {today, addDays} from '../dates/index.mjs'
import {referenceDays} from './reference.mjs'
import {mountSchedule} from '../sync/editor.mjs'

const members = [{memberId:'a',name:'하늘'}, {memberId:'b',name:'다온'}]
const user = {...members[0],role:'owner'}
const now = today()
const samples = [
  [-13,'도서관 반납'],[-10,'10km 산책'],[-7,'기차 예매'],[-5,'카페에서 작업'],
  [-2,'전시회 관람'],[0,'저녁 약속','19:00'],[0,'케이크 픽업','17:30'],
  [2,'주말 장보기'],[5,'생일 선물 준비'],[8,'영화 예매'],[11,'여행 계획']
]
let events = samples.map(([offset,title,start],i) => ({
  id:String(i), date:addDays(now, offset), title, start:start || null, end:null,
  authorId:i%2 ? 'a' : 'b', updatedBy:'a', visibility:i===3?'private':'shared',
  done:i===2, notes:'', version:1
}))

async function previewApi(path, data) {
  if (!data && path.startsWith('events?')) return {events:[...events],members}
  if (!data) return {event:events.find(item => item.id === path.slice(7))}
  const previous = events.find(item => item.id === data.id)
  if (data.action === 'delete') {
    events = events.filter(item=>item !== previous)
    return {deleted:true}
  }
  if (!data.title.trim() || (data.start && data.end && data.start > data.end)) {
    throw Object.assign(Error('제목과 시작·종료 시각을 확인해 주세요.'), {status:400})
  }
  const completed = new Set(previous?.completed)
  const date = data.occurrence || data.date
  if (data.done) completed.add(date)
  else completed.delete(date)
  const event = {...data, id:data.id || crypto.randomUUID(), authorId:previous?.authorId || 'a',
    updatedBy:'a', version:(previous?.version || 0)+1, completed:[...completed]}
  events = [...events.filter(item=>item!==previous),event]
  return {event}
}
mountSchedule(document.getElementById('schedule-panel'), user, previewApi, {
  loadYear: async year => ({days:referenceDays(year), checkedAt:null, stale:true, source:'reference'})
})
