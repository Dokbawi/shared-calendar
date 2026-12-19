import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepare, importLocal } from './private.mjs';

// CalendarTask for Windows, Text export. Reject ambiguous records instead of dropping lines.
export function parseText(bytes) {
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const lines=text.split(/\r\r?\n|\n|\r/);
  const rows=[];
  const dates=new Set();
  let date=null, separator=false, number=0;
  for(const line of lines){
    if(line==='')continue;
    if(separator){
      if(!/^-{80}$/.test(line))throw Error('SEPARATOR');
      separator=false;
      continue;
    }
    const header=/^\[(\d{4}-\d\d-\d\d)\]$/.exec(line);
    if(header){
      if((date&&!number)||dates.has(header[1]))throw Error('HEADER');
      date=header[1];
      dates.add(date);
      separator=true;
      number=0;
      continue;
    }
    const item=/^([1-9]\d*)\. ([\s\S]+)$/.exec(line);
    if(!date||!item||Number(item[1])!==++number)throw Error('ITEM');
    rows.push({date,title:item[2]});
  }
  if(!number||separator)throw Error('INCOMPLETE');
  prepare(rows);
  return rows;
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
