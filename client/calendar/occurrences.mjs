import {daysBetween, today} from '../dates/index.mjs'

export function forMonth(events, date, now = today()) {
  const first = date.slice(0, 7) + '-01'
  const from = Date.parse(first) - 7 * 86400000
  const until = Date.parse(first) + 42 * 86400000
  const week = 7 * 86400000
  const lower = new Date(from).toISOString().slice(0, 10)
  const upper = until >= 253402300800000 ? null : new Date(until).toISOString().slice(0, 10)
  const shown = []
  for (const event of events) {
    if (event.repeat === 'weekly') {
      const anchor = Date.parse(event.date)
      const start = anchor + Math.max(0, Math.ceil((from - anchor)/week)) * week
      for (let time = start; time < until && time < 253402300800000; time += week) {
        const day = new Date(time).toISOString().slice(0,10)
        shown.push({...event, date: day, done: event.completed.includes(day),
          displayTitle: '↻ ' + event.title})
      }
    } else {
      if (event.date < lower || (upper && event.date >= upper)) continue
      if (event.repeat !== 'anniversary') shown.push(event)
      else {
        const n = daysBetween(now, event.date)
        const label = n === 0 ? 'D-Day' : n > 0 ? 'D-' + n : 'D+' + (-n)
        shown.push({...event, displayTitle: label + ' · ' + event.title})
      }
    }
  }
  return shown.sort((a,b) => (a.start || '').localeCompare(b.start || ''))
}
