import {test} from 'node:test';
import {request} from 'node:https';
import assert from 'node:assert/strict';
import {fixture} from './fixture.mjs';

test('HTTPS two-person access, single use, CSRF, owner checks, live revocation and recovery', async t=>{
  const logs=[];
  // This test runs alone in its Node test process. Capture runtime stdout/stderr, not setup output.
  for(const output of [process.stdout,process.stderr]){
    const write=output.write;
    t.mock.method(output,'write',function(...args){
      logs.push(String(args[0]));
      return write.apply(this,args);
    });
  }
  const {origin,ca,invite,recovery,close,notifyDevices}=await fixture();
  t.after(close);
  function call(path,body,cookie='',headers={}){
    return new Promise((resolve,reject)=>{
      const req=request(origin+path,{ca,method:body?'POST':'GET',headers:{
        Origin:origin,'Content-Type':'application/json',Cookie:cookie,...headers
      }},res=>{
        if(path==='/api/stream'&&res.statusCode===200)return resolve(res);
        let text='';
        res.setEncoding('utf8');
        res.on('data',c=>text+=c);
        res.on('end',()=>{
          const field=res.headers['set-cookie']?.[0]||'';
          resolve({status:res.statusCode,body:res.headers['content-type']?.includes('json')?JSON.parse(text):text,
            cookie:field.split(';')[0],field});
        });
      });
      req.on('error',reject);req.end(body&&JSON.stringify(body));
    });
  }
  assert.equal((await call('/api/access')).status,401);
  assert.equal((await call('/api/me')).body.user,null);
  assert.equal((await call('/api/stream')).status,401);
  assert.equal((await call('/api/holidays?year=2026')).status,401);
  assert.equal((await call('/api/request',{invite,deviceName:'X'},'',{Origin:'https://example.org'})).status,403);
  const owner=await call('/api/request',{invite,deviceName:'PC'});
  assert.equal(owner.status,200);
  assert.match(owner.field,/Secure; HttpOnly; SameSite=Strict/);
  assert.deepEqual(owner.body,{connected:true});
  const admin=(path,body)=>call('/api/'+path,body,owner.cookie);
  const holidays=await admin('holidays?year=2026');
  assert.equal(holidays.status,200);
  assert.ok(holidays.body.days.some(d=>d.date==='2026-12-25'));
  const badPurpose=await admin('invite',{target:'friend',name:'다온',purpose:'device'});
  assert.ok(badPurpose.status===400||badPurpose.status===409);
  const link=(await admin('invite',{target:'friend',name:'다온',purpose:'join'})).body;
  assert.equal((await call('/')).body.includes('다온'),false);
  const races=await Promise.all([1,2].map(i=>call('/api/request',{invite:link.invite,deviceName:'폰'+i})));
  assert.deepEqual(races.map(r=>r.status).sort(),[200,410]);
  const win=races.find(r=>r.status===200);
  const {pending,code}=win.body;
  assert.match(win.field,/__Host-claim=.*Secure; HttpOnly; SameSite=Strict/);
  assert.match(code,/^[0-9]{6}$/);
  assert.equal((await call('/api/claim',{pending},win.cookie)).body.waiting,true);
  assert.equal((await call('/api/claim',{pending:code},win.cookie)).status,403);
  const {id}=(await admin('access')).body.requests[0];
  assert.equal((await admin('decide',{id,approve:true,code})).status,200);
  assert.equal((await call('/api/claim',{pending})).status,403);
  assert.equal((await call('/api/claim',{pending},'__Host-claim='+'Z'.repeat(43))).status,403);
  const friend=await call('/api/claim',{pending},win.cookie);
  assert.equal((await call('/api/claim',{pending},win.cookie)).status,410);
  assert.equal(friend.status,200);
  const user=(await call('/api/me',null,friend.cookie)).body.user;
  assert.equal(user.role,'friend');
  assert.equal((await call('/api/invite',{target:'owner'},friend.cookie)).status,403);
  assert.equal((await call('/api/access',null,friend.cookie)).status,403);
  const before=Date.now();
  const extended=await admin('invite',{target:'friend',purpose:'device',durationMinutes:60});
  assert.equal(extended.status,200);
  assert.ok(extended.body.expires>=before+3_600_000&&extended.body.expires<=Date.now()+3_600_000);
  const pendingDevice=await call('/api/request',{invite:extended.body.invite,deviceName:'추가 휴대폰'});
  assert.equal(pendingDevice.status,200);
  assert.equal(pendingDevice.body.expires,extended.body.expires);
  const claimAge=Number(/Max-Age=(\d+)/.exec(pendingDevice.field)?.[1]);
  assert.ok(claimAge>600&&claimAge<=3600);
  assert.equal((await call('/api/claim',{pending:pendingDevice.body.pending},pendingDevice.cookie)).body.waiting,true);
  assert.equal((await admin('cancel',{id:extended.body.id})).status,200);
  const quick=(quickDevice)=>({target:'friend',purpose:'device',durationMinutes:60,quickDevice});
  assert.equal((await call('/api/invite',quick('iphone'),friend.cookie)).status,403);
  const phone=await admin('invite',quick('iphone'));
  const home=await admin('invite',quick('home'));
  assert.equal(phone.status,200);
  assert.equal(home.status,200);
  const summaries=(await admin('access')).body.invites;
  assert.deepEqual(summaries.map(({quickDevice,id})=>[quickDevice,id]).sort(),[
    ['home',home.body.id],['iphone',phone.body.id],
  ]);
  for(const summary of summaries){
    assert.ok(!Object.hasOwn(summary,'invite'));
    assert.ok(!Object.hasOwn(summary,'pin'));
  }
  const connectQuick=(issued,pin)=>call('/api/request',{invite:issued.body.invite,deviceName:'추가 기기',pin});
  assert.equal((await connectQuick(phone)).status,400);
  assert.equal((await connectQuick(phone,home.body.pin)).status,400);
  const outcomes=await Promise.all([connectQuick(phone,phone.body.pin),connectQuick(phone,phone.body.pin)]);
  assert.deepEqual(outcomes.map(result=>result.status).sort(),[200,410]);
  const authorized=outcomes.find(result=>result.status===200);
  assert.deepEqual(authorized.body,{connected:true});
  assert.match(authorized.field,/__Host-dualcal=.*Secure; HttpOnly; SameSite=Strict/);
  assert.equal((await call('/api/me',null,authorized.cookie)).body.user.memberId,user.memberId);
  const connectedHome=await connectQuick(home,home.body.pin);
  assert.deepEqual(connectedHome.body,{connected:true});
  assert.equal((await call('/api/me',null,connectedHome.cookie)).body.user.memberId,user.memberId);
  assert.deepEqual((await admin('access')).body.requests,[]);
  // Keep the existing revocation assertions scoped to the initial friend device.
  for(const connection of [authorized,connectedHome]){
    const device=(await call('/api/me',null,connection.cookie)).body.user;
    assert.equal((await admin('revoke',{id:device.id})).status,200);
  }
  const importFile={action:'preview',text:'[2027-01-01]\n'+'-'.repeat(80)+'\n1. 가상 내보내기'};
  const importPath='/api/import/calendar-task';
  assert.equal((await call(importPath,importFile,friend.cookie)).status,403);
  assert.equal((await call(importPath,importFile)).status,401);
  const expected={input:1,added:1,skipped:0};
  assert.deepEqual((await call(importPath,importFile,owner.cookie)).body,expected);
  assert.equal((await admin('events')).body.events.length,0);
  assert.deepEqual((await call(importPath,{...importFile,action:'save'},owner.cookie)).body,expected);
  assert.equal((await admin('events')).body.events[0].visibility,'private');
  assert.equal((await call('/api/events',null,friend.cookie)).body.events.length,0);
  assert.deepEqual((await call(importPath,importFile,owner.cookie)).body,{input:1,added:0,skipped:1});
  const sse=await call('/api/stream',null,friend.cookie);
  let frames='';
  sse.on('data',chunk=>frames+=chunk);
  const ended=new Promise(resolve=>sse.on('end',resolve));
  assert.equal(notifyDevices(user.memberId),1);
  await admin('revoke',{id:user.id});
  await ended;
  assert.match(frames,/event: devices/);
  assert.match(frames,/event: expired/);
  assert.equal(notifyDevices(user.memberId),0);
  assert.equal((await call('/api/stream',null,friend.cookie)).status,401);
  const recovered=await call('/api/recover',{recovery,deviceName:'새 PC'});
  assert.ok(recovered.body.recovery);
  assert.equal((await admin('access')).status,401);
  assert.equal((await call('/api/recover',{recovery,deviceName:'replay'})).status,410);
  const collected=logs.join('');
  for(const secret of [invite,recovery,link.invite,pending,recovered.body.recovery,
    phone.body.invite,home.body.invite,phone.body.pin,home.body.pin,
    ...[owner,win,friend,recovered,authorized,connectedHome].map(r=>r.cookie.split('=')[1])]){
    assert.ok(secret && !collected.includes(secret),'runtime output must omit credentials');
  }
});
