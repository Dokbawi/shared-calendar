import { findOwnerId, sharedImportOwner } from '../../server/access/store.mjs'
import { prepare } from './private.mjs'

const privateImportOwner = '@import-owner'

export function shareExisting(db, input) {
  const rows = prepare(input)
  db.exec('BEGIN IMMEDIATE')
  try {
    const ownerId = findOwnerId(db)
    const sharedOwnerId = ownerId ?? sharedImportOwner
    const find = db.prepare('SELECT * FROM events WHERE source_key = ?')
    const pending = []

    for (const row of rows) {
      const stored = find.get(row.sourceKey)
      if (!stored || stored.date !== row.date || stored.title !== row.title || stored.notes !== row.notes
          || stored.done !== Number(row.done) || stored.start !== row.start || stored.end !== row.end) {
        throw Error('MISMATCH')
      }
      if (stored.visibility === 'shared' && stored.version === 2
          && stored.author_id === sharedOwnerId && stored.updated_by === sharedOwnerId) continue
      if (stored.visibility !== 'private' || stored.version !== 1
          || stored.author_id !== privateImportOwner || stored.updated_by !== privateImportOwner) {
        throw Error('OWNERSHIP')
      }
      pending.push(row.sourceKey)
    }

    if (pending.length && ownerId !== undefined) throw Error('OWNER_EXISTS')
    if (pending.length && pending.length !== rows.length) throw Error('MIXED_STATE')

    const share = db.prepare(`
      UPDATE events SET visibility = 'shared', version = 2, author_id = ?, updated_by = ?
      WHERE source_key = ?
    `)
    for (const key of pending) {
      if (share.run(sharedImportOwner, sharedImportOwner, key).changes !== 1) throw Error('COUNT')
    }

    db.exec('COMMIT')
    return { changed: pending.length }
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
