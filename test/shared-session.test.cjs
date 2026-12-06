const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {SharedSession}=require('../dist/shared-session.js');
const modulePath=require.resolve('../dist/shared-session.js');
const libPath=require.resolve('anylist');
function child(dir, mode) {
 const code=`
 const {SharedSession}=require(${JSON.stringify(modulePath)});
 const AnyList=require(${JSON.stringify(libPath)});
 const session=new SharedSession('fixture@example.invalid','fixture-password',process.argv[1]);
 const client=new AnyList({email:'fixture@example.invalid',password:'fixture-password',credentialsFile:null});
 console.info=()=>{};
 let calls=0;
 client.authClient.post=()=>{calls++; const result=Promise.resolve({access_token:'fixture-access',refresh_token:'fixture-refresh'});return {json:()=>result};};
 (async()=>{try {await session.run(async()=>{
 session.load(client); await client.login(false); session.save(client);
 if(process.argv[2]==='crash') {process.send('locked'); await new Promise(()=>{});}
 await session.request(async()=>{ if(process.argv[2]==='limit') throw {response:{statusCode:429,headers:{'retry-after':'120'}}}; },()=>false);
 });process.send({calls,start:Date.now()});} catch(e){process.send({error:e.message,calls});}finally{session.close();process.disconnect();}})();`;
 const proc=spawn(process.execPath,['-e',code,dir,mode],{stdio:['ignore','ignore','pipe','ipc']});
 let stderr='';proc.stderr.on('data',b=>stderr+=b);
 const result=new Promise((resolve,reject)=>{proc.once('message',resolve);proc.once('error',reject);proc.once('exit',code=>{if(code)reject(Error(stderr));});});
 return {proc,result};
}
function fixture(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'anylist-shared-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
test('fresh concurrent processes share one real library login and global pacing; reset reopens login',async t=>{
 const dir=fixture(t);
 const workers=Array.from({length:4},()=>child(dir,'normal'));
 const results=await Promise.all(workers.map(w=>w.result));
 assert.equal(results.reduce((n,r)=>n+r.calls,0),1);
 const starts=results.map(r=>r.start).sort((a,b)=>a-b);
 assert.ok(starts.slice(1).every((n,i)=>n-starts[i]>=950));
 const bytes=fs.readFileSync(path.join(dir,fs.readdirSync(dir).find(n=>n.endsWith('.sqlite'))));
 assert.ok(!bytes.includes(Buffer.from('fixture-access')));
 assert.ok(!bytes.includes(Buffer.from('fixture-password')));
 const session=new SharedSession('fixture@example.invalid','fixture-password',dir);
 await session.resetTokens();session.close();
 assert.equal((await child(dir,'normal').result).calls,1);
 assert.equal((await child(dir,'normal').result).calls,0);
});
test('429 is persistent across process restart and token reset cannot bypass cooldown',async t=>{
 const dir=fixture(t);
 assert.match((await child(dir,'limit').result).error,/rate limited/);
 const session=new SharedSession('fixture@example.invalid','fixture-password',dir);
 await session.resetTokens();session.close();
 // Check cooldown before login as well as before data requests.
 assert.match((await child(dir,'normal').result).error,/cooling down/);
});
test('process death releases the database transaction without deleting a lock',async t=>{
 const dir=fixture(t),worker=child(dir,'crash');assert.equal(await worker.result,'locked');
 const exit=new Promise(resolve=>worker.proc.once('exit',resolve));worker.proc.kill('SIGKILL');await exit;
 const result=await child(dir,'normal').result;assert.equal(result.calls,1);assert.ok(!result.error);
});
function connector(dir,mode) {
 const code=`
 process.env.ANYLIST_EMAIL='integration@example.invalid';process.env.ANYLIST_PASSWORD='fixture';process.env.ANYLIST_STATE_DIR=process.argv[1];console.info=()=>{};
 const {AnyListClient}=require(${JSON.stringify(require.resolve('../dist/anylist-client.js'))});
 const c=AnyListClient.getInstance(); let logins=0,refreshes=0;
 c.client.authClient={post:async(path)=>{if(path==='auth/token') logins++;else refreshes++;return {body:JSON.stringify({access_token:path==='auth/token'?'old':'new',refresh_token:'refresh'})}}};c.wrapRequests(c.client.authClient);
 c.client.client={post:async()=>{
 if(process.argv[2]==='refresh' && c.client.accessToken==='old') await c.client._refreshTokens();
 if(process.argv[2]==='limit') throw {response:{statusCode:429,headers:{'retry-after':'120'}}};
 return {body:Buffer.from('ok')};}};c.wrapRequests(c.client.client);
 (async()=>{try{await c.ensureConnected();await c.client.client.post('fixture');process.send({logins,refreshes,token:c.client.accessToken});}catch(e){process.send({error:e.message,logins,refreshes});}finally{c.sharedSession.close();process.disconnect();}})();`;
 const p=spawn(process.execPath,['-e',code,dir,mode],{stdio:['ignore','ignore','pipe','ipc']});
 let stderr='';p.stderr.on('data',b=>stderr+=b);
 return new Promise((resolve,reject)=>{p.once('message',resolve);p.once('error',reject);p.once('exit',n=>{if(n)reject(Error(stderr))});});
}
test('shipped connector shares authentication, nested refresh and cooldown across processes',async t=>{
 const dir=fixture(t);
 const results=await Promise.all([connector(dir,'refresh'),connector(dir,'normal')]);
 assert.equal(results.reduce((n,r)=>n+r.logins,0),1);
 assert.equal(results.reduce((n,r)=>n+r.refreshes,0),1);
 assert.equal((await connector(dir,'normal')).token,'new');
 assert.match((await connector(dir,'limit')).error,/rate limited/);
 const blocked=await connector(dir,'normal');assert.match(blocked.error,/cooling down/);assert.equal(blocked.logins,0);assert.equal(blocked.refreshes,0);
});
test('shipped reset command reopens authentication without deleting cooldown',async t=>{
 const dir=fixture(t);await connector(dir,'normal');
 const {execFileSync}=require('node:child_process');
 execFileSync(process.execPath,[require.resolve('../dist/index.js'),'--reset-session'],{env:{...process.env,ANYLIST_EMAIL:'integration@example.invalid',ANYLIST_PASSWORD:'fixture',ANYLIST_STATE_DIR:dir},stdio:'pipe'});
 assert.equal((await connector(dir,'normal')).logins,1);
 await connector(dir,'limit');
 execFileSync(process.execPath,[require.resolve('../dist/index.js'),'--reset-session'],{env:{...process.env,ANYLIST_EMAIL:'integration@example.invalid',ANYLIST_PASSWORD:'fixture',ANYLIST_STATE_DIR:dir},stdio:'pipe'});
 const blocked=await connector(dir,'normal');assert.match(blocked.error,/cooling down/);assert.equal(blocked.logins,0);
});
