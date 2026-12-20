import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync, rmSync} from 'node:fs';
import {migrate,prepare,importLocal} from '../../tools/import/private.mjs';
import {Events} from '../../server/events/store.mjs';

const row={date:'2026-12-18', title:'저녁 약속', notes:'정문\n앞', visibility:'shared',author_id:'friend'};
test('pre-setup owner import stays private, retains duplicates, verifies after reopening and is idempotent',t=>{
  const dir=mkdtempSync(join(tmpdir(),'cal-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const items=[row,{...row,done:true},row];
  assert.deepEqual(importLocal(items,dir),{input:3,inserted:3,duplicates:0,matched:3,changed:0,deleted:0,verified:true});
  const again=importLocal(items.slice().reverse(),dir);
  assert.equal(again.inserted,0);
  assert.equal(again.matched,3);
  const db=new DatabaseSync(join(dir,'calendar.sqlite'));
  try{
    assert.equal(db.prepare("SELECT count(*) n FROM events WHERE visibility='private' AND author_id='@import-owner'").get().n,3);
    assert.equal(db.prepare("SELECT count(*) n FROM events WHERE visibility='shared'").get().n,0);
  }finally{db.close()}
});
test('reject bad date or undecodable file before insert, rollback SQLite error and retry',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    new Events(db);
    assert.throws(()=>prepare([row,{...row,date:'2026-02-29'}]));
    assert.throws(()=>prepare([{...row,notes:'\uFFFD'}]));
    db.exec("CREATE TRIGGER fault BEFORE INSERT ON events WHEN NEW.title='retry' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;");
    assert.throws(()=>migrate(db,[row,{...row,title:'retry'}]),/fixture failure/);
    assert.equal(db.prepare('SELECT count(*) n FROM events').get().n,0);
    db.exec('DROP TRIGGER fault');
    assert.equal(migrate(db,[row,{...row,title:'retry'}]).inserted,2);
  }finally{db.close()}
});

import {parseText} from '../../tools/import/calendartask.mjs';
test('CalendarTask BOM, CRCRLF, Unicode, original spacing and numbered date sections',()=>{
  const block=['[2026-12-18]','-'.repeat(80),'1.  한글 ☀️ ','2. 2. 메모','','','[2027-01-01]','-'.repeat(80),'1. 새해'];
  for(const eol of ['\r\r\n','\r\n','\n']){
    const input=Buffer.from('\ufeff'+block.join(eol)+eol);
    assert.deepEqual(parseText(input),[
      {date:'2026-12-18',title:' 한글 ☀️ '},
      {date:'2026-12-18',title:'2. 메모'},
      {date:'2027-01-01',title:'새해'}
    ]);
  }
  for(const broken of [block.slice(0,-1),block.slice(1),[...block,'3. gap'],[...block,'extra line'],[...block,...block]]){
    assert.throws(()=>parseText(Buffer.from(broken.join('\n'))));
  }
  assert.throws(()=>parseText(Buffer.from([255,255])));
});

test('current CalendarTask picker recognizes previously migrated source keys even after removing rows',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const raw=Buffer.from('\ufeff[2026-12-18]\r\r\n'+'-'.repeat(80)+'\r\r\n1.  한글 ☀️ \r\r\n2.  한글 ☀️ ');
    const legacyRows=parseText(raw);
    assert.equal(migrate(db,legacyRows).inserted,2);
    const events=new Events(db),owner={role:'owner',memberId:'owner'};
    db.exec('DELETE FROM events');
    const text=new TextDecoder().decode(raw);
    const attach={action:'save',text,visibility:'shared'};
    assert.deepEqual(events.importCalendarTask(owner,attach),{input:2,added:0,skipped:2});
    assert.deepEqual(events.list(owner),[]);
  } finally {db.close()}
});
