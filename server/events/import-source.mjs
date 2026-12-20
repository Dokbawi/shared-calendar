import {createHash} from 'node:crypto'

function key(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

// Do not accept source membership, event IDs, or visibility.
export function prepare(input) {
  if (!Array.isArray(input) || !input.length) throw Error('EMPTY')
  const seen = new Map()
  return input.map(({date, title, notes = '', done = false, start = null, end = null}) => {
    if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date) ||
        !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date ||
        typeof title !== 'string' || !title.trim() || typeof notes !== 'string' ||
        [title,notes].some(s=>/[\0\uFFFD]/u.test(s)) || typeof done !== 'boolean') throw Error('INVALID')
    const signature = key(['CalendarTask-v1',date,title,notes,done,start,end])
    // Identical lines may be two real entries. Preserve their multiplicity on replay.
    const ordinal = (seen.get(signature) || 0) + 1
    seen.set(signature,ordinal)
    return {date,title,notes,done,start,end,sourceKey:key([signature,ordinal])}
  })
}
