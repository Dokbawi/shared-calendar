import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importLocal } from './private.mjs';
import { parseCalendarTask } from '../../client/access/calendar-task.mjs';

// CalendarTask for Windows, Text export. Reject ambiguous records instead of dropping lines.
export function parseText(bytes) {
  return parseCalendarTask(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    const [, ,operation,path,...extra]=process.argv;
    if(!['check','import'].includes(operation)||!path||extra.length)throw Error('ARGS');
    const rows=parseText(readFileSync(path));
    const dates=[...new Set(rows.map(row=>row.date))].sort();
    const result=operation==='check'?{input:rows.length}:importLocal(rows);
    console.log(JSON.stringify({operation,days:dates.length,first:dates[0],last:dates.at(-1),...result}));
  }catch(e){
    const known=['ARGS','SEPARATOR','HEADER','ITEM','INCOMPLETE','INVALID','EMPTY','MISSING','MISMATCH','OWNERSHIP','COUNT','REPO','VERIFY'];
    const reason=known.includes(e.message)?e.message:'INPUT_OR_DATABASE';
    console.error('이전 검증 중단 ('+reason+'). 원본과 저장소를 확인하세요.');
    process.exitCode=1;
  }
}
