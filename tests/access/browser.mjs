import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import {fixture} from './fixture.mjs';

const {chromium}=createRequire(import.meta.url)('playwright');
const server=await fixture();
let browser;
try{
  browser=await chromium.launch({channel:'msedge',headless:true});
  const errors=[];
  async function tab(width){
    const ctx=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width,height:800},isMobile:width<500,hasTouch:width<500});
    const p=await ctx.newPage();p.setDefaultTimeout(6500);
    p.on('pageerror',e=>errors.push(e.message));
    await p.goto(server.origin);
    return p;
  }
  async function request(p,invite,device){
    await p.getByLabel('초대 링크',{exact:true}).fill(invite);
    await p.locator('#connect input[name=deviceName]').fill(device);
    await p.getByRole('button',{name:'연결 요청'}).click();
  }
  const owner=await tab(1200),friend=await tab(360),unknown=await tab(390);
  await request(owner,server.invite,'PC');
  await owner.getByText('기기 초대',{exact:true}).click();
  await owner.getByLabel('초대 용도').selectOption('join');
  await owner.getByLabel('친구 이름').fill('다온');
  await owner.getByText('일회용 초대 만들기').click();
  await owner.locator('#link').waitFor({state:'visible'});
  const link=await owner.locator('#link').inputValue();
  assert.ok(link.startsWith(server.origin+'/#invite='));
  await unknown.goto('about:blank');await unknown.goto(link);
  await unknown.locator('#connect').waitFor({state:'visible'});
  assert.equal(unknown.url(),server.origin+'/');
  assert.equal((await unknown.locator('body').innerText()).includes('다온'),false);
  await request(friend,link,'휴대폰');
  const code=(await friend.locator('.code').innerText()).replace(' ','');
  assert.equal((await owner.locator('.code').innerText()).replace(' ',''),code);
  if(process.env.CALENDAR_CAPTURE==='1'){
    await owner.screenshot({path:'process/units/U-001/owner.png',fullPage:true});
    await friend.screenshot({path:'process/units/U-001/request.png',fullPage:true});
  }
  await owner.getByLabel('통화로 확인한 숫자').fill(code);
  await owner.getByRole('button',{name:'승인',exact:true}).click();
  await friend.getByText('다온 · 친구').waitFor();
  assert.equal(await friend.locator('#invite').count(),0);
  await friend.reload();await friend.getByText('다온 · 친구').waitFor();
  await request(unknown,link,'X');
  await unknown.getByText(/사용할 수 없습니다/).waitFor();
  for(const p of [owner,friend,unknown]){
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  // Another device can only join the existing member, using a fresh invitation.
  await owner.getByText('기기 초대',{exact:true}).click();
  await owner.getByText('일회용 초대 만들기').click();
  await owner.locator('#link').waitFor({state:'visible'});
  assert.equal(await owner.locator('select[name=purpose]').inputValue(),'device');
  const pc=await tab(1000);
  await request(pc,await owner.locator('#link').inputValue(),'추가 PC');
  const pcCode=(await pc.locator('.code').innerText()).replace(' ','');
  await owner.getByLabel('통화로 확인한 숫자').fill(pcCode);
  await owner.getByRole('button',{name:'승인',exact:true}).click();
  await pc.getByText('다온 · 친구').waitFor();
  await friend.getByText(/새 기기가 연결/).waitFor();
  owner.on('dialog',d=>d.accept());
  await owner.locator('li').filter({hasText:'휴대폰'}).getByRole('button',{name:'해제'}).click();
  await friend.locator('#connect').waitFor();
  await friend.reload();await friend.locator('#connect').waitFor();
  await pc.reload();await pc.getByText('다온 · 친구').waitFor();
  await owner.getByText('친구 연결 해제').click();
  await pc.locator('#connect').waitFor();
  assert.deepEqual(errors,[]);
  console.log('Edge HTTPS local: owner 1200 / friend 360 / stranger 390, preview, paste, code match, approval, reload, replay refusal, live revoke, reconnect blocked. OK');
}finally{
  await browser?.close();
  await server.close();
}
