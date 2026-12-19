import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {Events} from '../../server/events/store.mjs'
import {forMonth} from '../../client/calendar/occurrences.mjs'
import {nextAlert} from '../../client/mobile/reminders.mjs'

test('weekly completion survives member changes, version conflicts and a year boundary', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const owner = {memberId:'a', role:'owner'}, friend = {memberId:'b', role:'friend'}
  const store = new Events(db)
  const save = (member,data) => store.mutate(member, {requestId:randomUUID(),...data}).body.event
  const first = save(owner, {title:'산책',date:'2026-12-28',repeat:'weekly',start:'10:00',done:true})
  const {id, version} = first
  const done = save(friend,{id,version,occurrence:'2027-01-04',done:true})
  assert.equal(done.updatedBy, 'b')
  assert.equal(done.authorId, 'a')
  assert.throws(()=>save(owner,{id,version,occurrence:'2027-01-11',done:true}),{status:409})
  for (const occurrence of ['2027-01-05','2026-12-21','bad']) {
    assert.throws(()=>save(friend,{id,version:2,occurrence,done:true}),{status:400})
  }
  const days = forMonth(store.list(owner),'2027-01-01')
  assert.deepEqual(days.slice(0,3).map(event=>event.done),[true,true,false])
  assert.equal(nextAlert(store.list(owner),30, Date.parse('2027-01-01')), Date.parse('2027-01-11T09:30+09:00'))
  const update = save(owner,{id,version:2,occurrence:'2027-01-04',done:false})
  assert.deepEqual(update.completed,['2026-12-28'])
  const hidden = save(owner,{id,version:3,visibility:'private'})
  assert.equal(store.list(friend).length,0)
  assert.throws(()=>save(friend,{id,version:hidden.version,done:true}),{status:404})
  store.mutate(owner,{id,version:hidden.version,action:'delete',requestId:randomUUID()})
  assert.equal(db.prepare('SELECT count(*) n FROM event_patterns').get().n,0)
})
test('anniversary counts Korean calendar days and untimed events have no timed alerts', () => {
  const events = [{date:'2028-02-29',title:'기념일',repeat:'anniversary'}]
  for(const [now,label] of [['2028-02-27','D-2'],['2028-02-29','D-Day'],['2028-03-01','D+1']]) {
    assert.equal(forMonth(events,'2028-02-01',now)[0].displayTitle, label+' · 기념일')
  }
  assert.equal(nextAlert(events,10, Date.parse('2028-02-27')), Infinity)
})
