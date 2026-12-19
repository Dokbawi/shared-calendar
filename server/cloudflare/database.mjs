export function database(storage) {
  const sql = storage.sql
  return {
    exec(query) {
      sql.exec(query).toArray()
    },
    prepare(query) {
      return {
        get(...params) {
          return sql.exec(query, ...params).toArray()[0]
        },
        all(...params) {
          return sql.exec(query, ...params).toArray()
        },
        run(...params) {
          sql.exec(query, ...params).toArray()
          // Match SQLite's direct change count, excluding trigger and cascade writes.
          return sql.exec('SELECT changes() AS changes').one()
        },
      }
    },
    transactionSync(operation) {
      return storage.transactionSync(operation)
    },
  }
}
