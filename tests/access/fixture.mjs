import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {calendarServer} from '../../server/access/http.mjs';
import {Access} from '../../server/access/store.mjs';
import {createHolidays} from '../../server/holidays/index.mjs';

export async function fixture(){
  const dir=mkdtempSync(join(tmpdir(),'dualcal-'));
  let tls;
  try{
    execFileSync('openssl',['req','-newkey','rsa:2048','-x509','-nodes','-days','1',
      '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1',
      '-keyout','test.key','-out','test.pem'],{cwd:dir,stdio:'pipe'});
    tls={cert:readFileSync(join(dir,'test.pem')),key:readFileSync(join(dir,'test.key'))};
  }finally{rmSync(dir,{recursive:true,force:true})}
  const db=new DatabaseSync(':memory:');
  const credentials=new Access(db).setup('하늘');
  const socket=createServer().listen(0,'127.0.0.1');
  await once(socket,'listening');
  const {port}=socket.address();
  socket.close();
  const origin='https://127.0.0.1:'+port;
  const server=calendarServer({db,tls,origin,holidays:createHolidays(db,{serviceKey:''})});
  server.listen(port,'127.0.0.1');
  await once(server,'listening');
  return {origin,...credentials,notifyDevices:server.notifyDevices,ca:tls.cert,close:async()=>{
    server.closeAllConnections();
    await new Promise(done=>server.close(done));
    db.close();
  }};
}
