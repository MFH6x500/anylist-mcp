const {test}=require('node:test');
const assert=require('node:assert/strict');
const {RequestGate,serialTool}=require('../dist/request-gate.js');
function fixture(){let now=0;return {gate:new RequestGate(()=>now,async ms=>{now+=ms}),now:()=>now,advance:ms=>{now+=ms}};}
test('32 parallel requests are ordered and paced at least one second apart',async()=>{
 const f=fixture(),starts=[];let active=0;
 await Promise.all(Array.from({length:32},()=>f.gate.run(async()=>{assert.equal(active++,0);starts.push(f.now());await Promise.resolve();active--;})));
 assert.equal(starts.length,32);assert.ok(starts.slice(1).every((t,i)=>t-starts[i]>=1000));
});
for(const retry of ['600','Thu, 01 Jan 1970 00:10:00 GMT','invalid'])test(`429 cooldown ${retry} blocks queued requests without replay and recovers`,async()=>{
 const f=fixture();let calls=0;
 const out=await Promise.allSettled(Array.from({length:32},()=>f.gate.run(async()=>{calls++;throw {response:{statusCode:429,headers:{'retry-after':retry}}}})));
 assert.equal(calls,1);assert.ok(out.every(x=>x.status==='rejected'));
 await assert.rejects(f.gate.run(async()=>{calls++}),/cooling down/);assert.equal(calls,1);
 f.advance(600001);await f.gate.run(async()=>{calls++});assert.equal(calls,2);
});
test('uncertain mutation is never replayed and queue remains usable',async()=>{
 const f=fixture();let calls=0;await assert.rejects(f.gate.run(async()=>{calls++;throw Error('lost response')}));
 assert.equal(calls,1);assert.equal(await f.gate.run(async()=>42),42);
});
test('request queue is bounded and accepts work after draining',async()=>{
 const f=fixture();const pending=Array.from({length:128},()=>f.gate.run(async()=>{}));
 await assert.rejects(f.gate.run(async()=>assert.fail()),/queue full/);await Promise.all(pending);await f.gate.run(async()=>{});
});
test('complete tool operations cannot overlap; failure releases the queue',async()=>{
 let active=0;const run=serialTool(async n=>{assert.equal(active++,0);await Promise.resolve();active--;if(n===0)throw Error('fixture');return {content:[{type:'text',text:String(n)}]}});
 const out=await Promise.allSettled(Array.from({length:32},(_,n)=>run(n)));assert.equal(out[0].status,'rejected');assert.ok(out.slice(1).every(x=>x.status==='fulfilled'));
});
test('authentication refresh inside a data request does not wait on itself',async()=>{
 const f=fixture();assert.equal(await f.gate.run(()=>f.gate.run(async()=>42)),42);assert.equal(f.now(),1000);
});
test('cancelled queued tool never executes a write',async()=>{
 let release;const waiting=new Promise(resolve=>release=resolve);let writes=0;
 const run=serialTool(async()=>{await waiting;writes++;return {content:[]}});
 const first=run({},{});const controller=new AbortController();const second=run({},{signal:controller.signal});
 controller.abort();release();await first;assert.equal((await second).isError,true);assert.equal(writes,1);
});
test('cancellation during pacing prevents the next network mutation',async()=>{
 const controller=new AbortController();let writes=0;
 const gate=new RequestGate(()=>0,async()=>{controller.abort()});
 const run=serialTool(async()=>{await gate.run(async()=>{writes++});return {content:[]}});
 await assert.rejects(run({},{signal:controller.signal}),/cancelled/);assert.equal(writes,0);
});
