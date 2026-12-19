import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findOwnerId, sharedImportOwner } from '../../server/access/store.mjs';
import { Events } from '../../server/events/store.mjs';

function key(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// Never accept a source's user ID, share flags, event ID or membership settings.
export function prepare(input) {
  if (!Array.isArray(input) || !input.length) throw Error('EMPTY');
  const seen = new Map();
  return input.map(({date, title, notes = '', done = false, start = null, end = null}) => {
    if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date) ||
        !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date ||
        typeof title !== 'string' || !title.trim() || typeof notes !== 'string' ||
        [title,notes].some(s=>/[\0\uFFFD]/u.test(s)) || typeof done !== 'boolean') throw Error('INVALID');
    const signature=key(['CalendarTask-v1',date,title,notes,done,start,end]);
    // Identical lines may be two real entries. Preserve their multiplicity on replay.
    const ordinal=(seen.get(signature)||0)+1;
    seen.set(signature,ordinal);
    return {date,title,notes,done,start,end,sourceKey:key([signature,ordinal])};
  });
}

function check(db, rows, inserted) {
  const find=db.prepare('SELECT * FROM events WHERE source_key = ?');
  const ownerId=findOwnerId(db);
  let matched=0, changed=0, deleted=0;
  for(const row of rows) {
    const value=find.get(row.sourceKey);
    if(!value){
      if(inserted.has(row.sourceKey))throw Error('MISSING');
      deleted++;
      continue;
    }
    const added=inserted.has(row.sourceKey);
    const privateImport=value.author_id==='@import-owner' && value.visibility==='private';
    const pendingShare=ownerId===undefined && value.visibility==='shared' && value.version===2 &&
      value.author_id===sharedImportOwner && value.updated_by===sharedImportOwner;
    const ownedImport=ownerId!==undefined && value.author_id===ownerId && value.version>=2;
    if(added ? !privateImport || value.version!==1 || value.updated_by!=='@import-owner'
      : !privateImport && !pendingShare && !ownedImport) throw Error('OWNERSHIP');
    if(value.date===row.date && value.title===row.title && value.notes===row.notes &&
      Boolean(value.done)===row.done && (value.start||null)===(row.start||null) &&
      (value.end||null)===(row.end||null)) matched++;
    else if(added || value.version===1 || pendingShare) throw Error('MISMATCH');
    else changed++;
  }
  return {matched,changed,deleted};
}

export function migrate(db, input) {
  const rows=prepare(input);
  const events=new Events(db);
  const inserted=new Set();
  db.exec('BEGIN IMMEDIATE');
  try {
    for(const row of rows)if(events.importPrivate(row))inserted.add(row.sourceKey);
    const result=check(db,rows,inserted);
    if(result.matched+result.changed+result.deleted!==rows.length) throw Error('COUNT');
    db.exec('COMMIT');
    return {input:rows.length,inserted:inserted.size,duplicates:rows.length-inserted.size,...result};
  }catch(e){
    db.exec('ROLLBACK');
    throw e;
  }
}

// Operate on a local database only. No HTTP client, session, user creation or notifications.
export function importLocal(input, dir=process.env.CALENDAR_DATA || join(homedir(),'.shared-calendar')) {
  const rows=prepare(input);
  mkdirSync(dir,{recursive:true,mode:0o700});
  const repo=realpathSync(fileURLToPath(new URL('../../',import.meta.url)));
  const sub=relative(repo,realpathSync(dir));
  if(!isAbsolute(sub) && !sub.startsWith('..'))throw Error('REPO');
  const target=join(dir,'calendar.sqlite');
  let db=new DatabaseSync(target);
  let result;
  try{
    db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
    result=migrate(db,input);
  }finally{db.close()}
  db=new DatabaseSync(target,{readOnly:true});
  try{
    const verify=check(db,rows,new Set());
    if(verify.matched!==result.matched || verify.deleted!==result.deleted ||
        verify.changed!==result.changed || db.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error('VERIFY');
    return {...result,verified:true};
  }finally{db.close()}
}
