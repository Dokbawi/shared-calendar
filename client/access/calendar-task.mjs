export const maxImportBytes = 256 * 1024
export const maxImportRows = 1500
// JSON adds escaping and a small envelope around the original text.
export const maxImportRequestBytes = 6 * maxImportBytes + 1024

// CalendarTask UTF-8 text export. Reject an ambiguous record rather than dropping it.
export function parseCalendarTask(text, maxRows = Infinity) {
  const rows = [], dates = new Set()
  let date, separator = false, number = 0
  for (const line of text.split(/\r\r?\n|\n|\r/)) {
    if (!line) continue
    if (separator) {
      if (!/^-{80}$/.test(line)) throw Error('SEPARATOR')
      separator = false
      continue
    }
    const header = /^\[(\d{4}-\d\d-\d\d)\]$/.exec(line)
    if (header) {
      date = header[1]
      if ((dates.size && !number) || dates.has(date) || date.startsWith('0000')
          || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)
        throw Error('HEADER')
      dates.add(date)
      separator = true
      number = 0
      continue
    }
    const item = /^([1-9]\d*)\. ([\s\S]+)$/.exec(line)
    if (!date || !item || Number(item[1]) !== ++number) throw Error('ITEM')
    if (!item[2].trim() || /[\0\uFFFD\p{Surrogate}]/u.test(item[2])) throw Error('INVALID')
    if (rows.length >= maxRows) throw Error('TOO_MANY')
    rows.push({date, title:item[2]})
  }
  if (!number || separator) throw Error('INCOMPLETE')
  return rows
}
