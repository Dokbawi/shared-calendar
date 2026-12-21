import assert from 'node:assert/strict'
import test from 'node:test'
import {
  maxImportBytes, maxImportRows, parseCalendarTask, splitCalendarTask,
} from '../../client/access/calendar-task.mjs'

const rows = (date, n, title) => Array.from({length:n},()=>({date,title}))

test('date groups retain order and keep duplicates together within the row budget', () => {
  const input = [
    ...rows('2028-10-11',1000,'같은 일정'),
    ...rows('2026-02-21',501,'제목 뒤 공백  '),
    ...rows('2026-04-22',10,'다른 날짜'),
  ]
  const batches = splitCalendarTask(input)
  assert.deepEqual(batches.map(batch=>batch.count),[1000,511])
  assert.deepEqual(batches.flatMap(batch=>parseCalendarTask(batch.text,maxImportRows)),input)
})

test('UTF-8 byte budget independently splits whole dates and blocks an oversized single date', () => {
  const long = '일정'.repeat(200)
  const input = [...rows('2028-10-11',150,long), ...rows('2026-02-21',150,long)]
  const batches = splitCalendarTask(input)
  assert.deepEqual(batches.map(batch=>batch.count),[150,150])
  assert.ok(batches.every(batch=>Buffer.byteLength(batch.text)<=maxImportBytes))
  assert.deepEqual(batches.flatMap(batch=>parseCalendarTask(batch.text)),input)
  assert.throws(()=>splitCalendarTask(rows('2026-01-01',maxImportRows+1,'한 날')),{
    message:'DATE_TOO_LARGE',date:'2026-01-01',
  })
  assert.throws(()=>splitCalendarTask(rows('2026-01-01',300,long)),{
    message:'DATE_TOO_LARGE',date:'2026-01-01',
  })
})
