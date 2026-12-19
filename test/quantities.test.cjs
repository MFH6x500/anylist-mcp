const { test, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
// These protocol fixtures replace authentication; shared-session behavior is
// exercised separately with real subprocesses and the pinned auth library.
process.env.ANYLIST_STATE_DIR = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'anylist-protocol-'));
const {SharedSession} = require('../dist/shared-session.js');
mock.method(SharedSession.prototype, 'request', async function(fn) { return fn(); });
mock.method(SharedSession.prototype, 'load', function() {});
mock.method(SharedSession.prototype, 'save', function() {});
const AnyList = require('anylist');
const { AnyListClient } = require('../dist/anylist-client.js');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { registerListTools } = require('../dist/tools/lists.js');
const { registerGroceryTools } = require('../dist/tools/groceries.js');
process.env.ANYLIST_EMAIL = 'fixture@example.invalid';
process.env.ANYLIST_PASSWORD = 'fixture';
let data, writes, ignoreWrite, ignoreQuantity, failWrite, rateWrite, logins, requests;
beforeEach(() => {
  // Protocol fixtures use virtual pacing; the gate suite measures actual spacing.
  let clock = 0;
  AnyListClient.getInstance().requestGate = new (require('../dist/request-gate.js').RequestGate)(()=>clock, async ms=>{clock+=ms});
  AnyListClient.getInstance().connected = false;
  rateWrite=false; logins=0; requests=0;
  writes = []; ignoreWrite = false; ignoreQuantity = false; failWrite = false;
  data = {
    shoppingListsResponse: { newLists: [{ identifier: 'list', name: 'Groceries', items: [] }] },
    starterListsResponse: { recentItemListsResponse: {}, favoriteItemListsResponse: {} },
    mealPlanningCalendarResponse: { calendarId: 'calendar' },
    userCategoriesResponse: { identifier: 'categories', categories: [] },
  };
});
mock.method(AnyList.prototype, 'login', async function () {
  logins++;
  this.uid = 'fixture-user';
  this.client = { post: async (path, options) => {
    requests++;
    if (path === 'data/user-data/get') return { body: new this.protobuf.PBUserDataResponse(data).toBuffer() };
    assert.equal(path, 'data/shopping-lists/update');
    if (rateWrite) throw {response:{statusCode:429,headers:{'retry-after':'600'}}};
    if (failWrite) throw new Error('Fixture failure');
    const body = options.body.getBuffer();
    const ops = this.protobuf.PBListOperationList.decode(body.subarray(body.indexOf('\r\n\r\n') + 4, body.lastIndexOf('\r\n--'))).operations;
    for (const op of ops) {
      writes.push(op);
      if (ignoreWrite) continue;
      const list = data.shoppingListsResponse.newLists.find(l => l.identifier === op.listId);
      if (op.metadata.handlerId === 'add-shopping-list-item') list.items.push(op.listItem);
      else if (op.metadata.handlerId === 'set-list-item-checked') list.items.find(i => i.identifier === op.listItemId).checked = op.updatedValue === 'y';
      else if (op.metadata.handlerId === 'set-list-item-quantity-v2') {
        assert.equal(op.updatedValue, null);
        if (ignoreQuantity) continue;
        const item = list.items.find(i => i.identifier === op.listItemId);
        item.quantityPb = op.listItem.quantityPb; item.deprecatedQuantity = op.listItem.deprecatedQuantity;
      } else if (op.metadata.handlerId === 'set-list-item-quantity') continue; // legacy handler does not update quantityPb
      else assert.fail('Unexpected operation');
    }
    return { body: Buffer.alloc(0) };
  } };
});
mock.method(AnyList.prototype, 'getRecipes', async () => [
  { identifier: 'recipe', name: 'Fixture Recipe', ingredients: [
    { name: 'Milk', quantity: '2 cups' }, { name: 'Flour', quantity: '1 1/2 cups' }, { name: 'Milk', quantity: '2 cups' },
  ] },
]);
async function withTools(fn) {
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerListTools(server); registerGroceryTools(server);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [a,b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
  try { await fn((name,args) => client.callTool({ name, arguments: args })); }
  finally { await client.close(); await server.close(); }
}
const ok = r => { assert.ok(!r.isError, JSON.stringify(r)); return r; };
const items = async call => JSON.parse(ok(await call('get_list_items', { list_name: 'Groceries' })).content[0].text);
for (const quantity of [undefined, '', '3', '2 lbs', '1 1/2 cups', 'to taste']) {
  test(`MCP add and read quantity ${JSON.stringify(quantity)}`, () => withTools(async call => {
    ok(await call('add_item_to_list', { list_name: 'Groceries', item_name: 'Fixture', ...(quantity === undefined ? {} : {quantity}) }));
    assert.equal(writes.length, 1);
    assert.equal(writes[0].listItem.quantityPb?.rawQuantity ?? null, quantity || null);
    assert.equal((await items(call))[0].quantity, quantity || null);
    ok(await call('add_item_to_list', { list_name: 'Groceries', item_name: 'Fixture', quantity: 'different' }));
    assert.equal(writes.length, 2);
    assert.equal((await items(call))[0].quantity, 'different');
  }));
}
test('read structured and deprecated quantities without erasing their units', () => withTools(async call => {
  data.shoppingListsResponse.newLists[0].items = [
    { identifier:'a',listId:'list',name:'A',quantityPb:{amount:'1 1/2',unit:'cups'} },
    { identifier:'b',listId:'list',name:'B',deprecatedQuantity:'2 bags' },
  ];
  assert.deepEqual((await items(call)).map(i=>i.quantity), ['1 1/2 cups','2 bags']);
}));
test('checked duplicate is unchecked and uses the requested quantity', () => withTools(async call => {
  data.shoppingListsResponse.newLists[0].items.push({identifier:'a',listId:'list',name:'Milk',checked:true,quantityPb:{rawQuantity:'2 cups'}});
  ok(await call('add_item_to_list',{list_name:'Groceries',item_name:'Milk',quantity:'8 cups'}));
  assert.equal(writes.length,2); assert.equal(writes[0].metadata.handlerId,'set-list-item-checked');
  assert.equal((await items(call))[0].quantity,'8 cups');
  assert.equal((await items(call))[0].checked,false);
}));
for (const tool of ['add_recipe_ingredients_to_list', 'add_ingredients_to_list']) {
  test(`${tool} preserves quantities and handles duplicate ingredients`, () => withTools(async call => {
    ok(await call(tool, {list_name:'Groceries', ...(tool === 'add_recipe_ingredients_to_list' ? {recipe_id:'recipe'} : {recipe_ids:['recipe','recipe']})}));
    assert.equal(writes.length,2);
    assert.deepEqual((await items(call)).map(i=>i.quantity),['2 cups','1 1/2 cups']);
  }));
}
test('ignored add and failed save are errors, retry does not duplicate a successful add', () => withTools(async call => {
  const args={list_name:'Groceries',item_name:'Fixture',quantity:'2 lbs'};
  ignoreWrite=true; assert.equal((await call('add_item_to_list',args)).isError,true);
  ignoreWrite=false; failWrite=true; assert.equal((await call('add_item_to_list',args)).isError,true);
  failWrite=false; ok(await call('add_item_to_list',args)); ok(await call('add_item_to_list',args));
  assert.equal((await items(call)).length,1);
}));

test('32 parallel MCP adds are all confirmed, and duplicate names cannot pass lookup together', () => withTools(async call => {
 const results = await Promise.all(Array.from({length:32},(_,n)=>call('add_item_to_list',{list_name:'Groceries',item_name:'Fixture '+n,quantity:'2'})));
 results.forEach(ok);assert.equal((await items(call)).length,32);
 await Promise.all(Array.from({length:8},()=>call('add_item_to_list',{list_name:'Groceries',item_name:'One duplicate'}))).then(r=>r.forEach(ok));
 assert.equal((await items(call)).length,33);
}));
test('checked duplicate with omitted quantity preserves it; ignored restore never reports success', () => withTools(async call => {
 data.shoppingListsResponse.newLists[0].items.push({identifier:'a',listId:'list',name:'Milk',checked:true,quantityPb:{rawQuantity:'2 cups'}});
 ignoreWrite=true;assert.equal((await call('add_item_to_list',{list_name:'Groceries',item_name:'Milk',quantity:'8 cups'})).isError,true);
 ignoreWrite=false;ok(await call('add_item_to_list',{list_name:'Groceries',item_name:'Milk'}));
 assert.equal((await items(call))[0].quantity,'2 cups');assert.equal((await items(call))[0].checked,false);
}));

test('32 MCP calls facing a write 429 do not reconnect, replay, or keep calling the service', () => withTools(async call => {
 rateWrite=true;
 const out=await Promise.all(Array.from({length:32},(_,n)=>call('add_item_to_list',{list_name:'Groceries',item_name:'Fixture '+n})));
 assert.ok(out.every(r=>r.isError));assert.equal(logins,1);assert.equal(requests,2);assert.equal(writes.length,0);
 assert.match(out[0].content[0].text,/not confirmed/);
}));
test('partial recipe failure names confirmed progress and the unconfirmed remainder', () => withTools(async call => {
 const original=AnyListClient.getInstance().addItem.bind(AnyListClient.getInstance());
 const stub=mock.method(AnyListClient.getInstance(),'addItem',async(...args)=>{
   if(writes.length)throw Error('fixture stop');return original(...args);
 });
 try{const out=await call('add_ingredients_to_list',{list_name:'Groceries',recipe_ids:['recipe','recipe']});
 assert.equal(out.isError,true);assert.match(out.content[0].text,/confirmed added \[Milk\]/);assert.match(out.content[0].text,/Not confirmed \/ not attempted \[Flour, Milk\]/);assert.match(out.content[0].text,/Recipes not attempted: Fixture Recipe/);
 }finally{stub.mock.restore();}
}));
test('concurrent direct reads share exactly one connection attempt',async()=>{
 await Promise.all(Array.from({length:32},()=>AnyListClient.getInstance().getLists()));assert.equal(logins,1);
});
test('paced authentication wrapper preserves the library post().json() contract',async()=>{
 const transport={post:async()=>({body:JSON.stringify({access_token:'fixture'})})};
 AnyListClient.getInstance().wrapRequests(transport);
 assert.deepEqual(await transport.post('auth/token').json(),{access_token:'fixture'});
});

for (const checked of [false, true]) {
 for (const quantity of ['8 cups', '', '2 cups']) {
  test(`set_item_quantity ${JSON.stringify(quantity)} preserves checked=${checked} and other fields`, () => withTools(async call => {
   const source={identifier:'a',listId:'list',name:'Milk',checked,quantityPb:{rawQuantity:'2 cups'},details:'keep',categoryMatchId:'dairy',storeIds:['store']};
   data.shoppingListsResponse.newLists[0].items.push(source);
   const args={list_name:'Groceries',item_id:'a',quantity};
   ok(await call('set_item_quantity',args));
   assert.equal((await items(call))[0].quantity,quantity || null);
   assert.equal((await items(call))[0].checked,checked);
   assert.equal(source.details,'keep');assert.equal(source.categoryMatchId,'dairy');assert.deepEqual(source.storeIds,['store']);
   const count=writes.length;ok(await call('set_item_quantity',args));assert.equal(writes.length,count);
  }));
 }
}
test('existing add without quantity preserves quantity; explicit empty clears it',()=>withTools(async call=>{
 data.shoppingListsResponse.newLists[0].items.push({identifier:'a',listId:'list',name:'Milk',checked:false,quantityPb:{rawQuantity:'2 cups'}});
 ok(await call('add_item_to_list',{list_name:'Groceries',item_name:'Milk'}));assert.equal(writes.length,0);
 assert.equal((await items(call))[0].quantity,'2 cups');
 ok(await call('add_item_to_list',{list_name:'Groceries',item_name:'Milk',quantity:''}));
 assert.equal((await items(call))[0].quantity,null);
}));
test('quantity setter rejects missing or ambiguous targets without writes',()=>withTools(async call=>{
 assert.equal((await call('set_item_quantity',{list_name:'Groceries',item_id:'missing',quantity:'3'})).isError,true);
 data.shoppingListsResponse.newLists.push({identifier:'second',name:'Groceries',items:[]});
 assert.equal((await call('set_item_quantity',{list_name:'Groceries',item_id:'a',quantity:'3'})).isError,true);
 assert.equal(writes.length,0);
}));
test('ignored and failed quantity writes report failure; retry reconciles',()=>withTools(async call=>{
 data.shoppingListsResponse.newLists[0].items.push({identifier:'a',listId:'list',name:'Milk',checked:false,quantityPb:{rawQuantity:'2 cups'}});
 const args={list_name:'Groceries',item_id:'a',quantity:'8 cups'};
 ignoreWrite=true;assert.equal((await call('set_item_quantity',args)).isError,true);
 ignoreWrite=false;failWrite=true;assert.equal((await call('set_item_quantity',args)).isError,true);
 failWrite=false;ok(await call('set_item_quantity',args));assert.equal((await items(call))[0].quantity,'8 cups');
}));

for (const quantity of ['', undefined]) {
 test(`restore checked item with quantity ${JSON.stringify(quantity)}`,()=>withTools(async call=>{
  data.shoppingListsResponse.newLists[0].items.push({identifier:'a',listId:'list',name:'Milk',checked:true,quantityPb:{amount:'2',unit:'cups'}});
  ok(await call('add_item_to_list',{list_name:'Groceries',item_name:'Milk',...(quantity===undefined?{}:{quantity})}));
  assert.equal((await items(call))[0].quantity,quantity===undefined?'2 cups':null);
  assert.equal((await items(call))[0].checked,false);
 }));
}
test('add refuses ambiguous list or item names rather than updating the first',()=>withTools(async call=>{
 data.shoppingListsResponse.newLists[0].items.push(...['a','b'].map(identifier=>({identifier,listId:'list',name:'Milk',checked:false})));
 assert.equal((await call('add_item_to_list',{list_name:'Groceries',item_name:'Milk',quantity:'3'})).isError,true);
 data.shoppingListsResponse.newLists.push({identifier:'second',name:'Groceries',items:[]});
 assert.equal((await call('add_item_to_list',{list_name:'Groceries',item_name:'New',quantity:'3'})).isError,true);
 assert.equal(writes.length,0);
}));
test('retry of partially applied restore repairs quantity without adding a duplicate',()=>withTools(async call=>{
 data.shoppingListsResponse.newLists[0].items.push({identifier:'a',listId:'list',name:'Milk',checked:true,quantityPb:{rawQuantity:'2 cups'}});
 const args={list_name:'Groceries',item_name:'Milk',quantity:'8 cups'};
 ignoreQuantity=true;assert.equal((await call('add_item_to_list',args)).isError,true);
 assert.equal((await items(call))[0].checked,false);assert.equal((await items(call))[0].quantity,'2 cups');
 ignoreQuantity=false;ok(await call('add_item_to_list',args));
 assert.equal((await items(call)).length,1);assert.equal((await items(call))[0].quantity,'8 cups');
}));

test('60 freeform groceries share one write and readback, retry only reads', () => withTools(async call => {
  const batch = Array.from({length:60}, (_,i) => ({item_name:'Fixture '+i, quantity:String(i)}));
  const submit = () => call('add_items_to_list', {list_name:'Groceries', items:batch});
  const result = JSON.parse(ok(await submit()).content[0].text);
  assert.equal(result.confirmed.length,60);
  assert.equal(requests,3);
  assert.equal(writes.length,60);
  ok(await submit());
  assert.equal(requests,4);
  assert.equal(writes.length,60);
}));

test('single and batch prefer active, otherwise restore only lowest checked ID', () => withTools(async call => {
  const rows = data.shoppingListsResponse.newLists[0].items;
  for (const identifier of ['z','a']) rows.push({identifier,listId:'list',name:'Limes',checked:true,deprecatedQuantity:'4'});
  ok(await call('add_item_to_list',{list_name:'Groceries', item_name:'limes'}));
  assert.equal(writes[0].listItemId,'a');
  rows.push({identifier:'0',listId:'list',name:'Limes',checked:true});
  ok(await call('add_items_to_list',{list_name:'Groceries',items:[{item_name:'LIMES',quantity:''}]}));
  assert.deepEqual(writes.map(op=>op.listItemId),['a','a']);
  assert.equal((await items(call)).filter(i=>!i.checked).length,1);
}));

test('partial batch identifies unconfirmed quantities and retries without duplication', () => withTools(async call => {
  data.shoppingListsResponse.newLists[0].items.push({identifier:'a',listId:'list',name:'Milk',checked:true});
  const batch = [{item_name:'Milk',quantity:'2'}, {item_name:'Basil'}];
  const submit = () => call('add_items_to_list',{list_name:'Groceries',items:batch});
  ignoreQuantity=true;
  const failed=await submit();
  assert.equal(failed.isError,true);
  assert.deepEqual(JSON.parse(failed.content[0].text).unconfirmed,[batch[0]]);
  ignoreQuantity=false;
  ok(await submit());
  assert.equal((await items(call)).length,2);
}));

test('ambiguous active matches and repeated inputs refuse before writing', () => withTools(async call => {
  data.shoppingListsResponse.newLists[0].items.push(...['a','b'].map(identifier=>({identifier,listId:'list',name:'Milk',checked:false})));
  for (const names of [['New','Milk'],['New',' new ']]) {
    const result=await call('add_items_to_list',{list_name:'Groceries',items:names.map(item_name=>({item_name}))});
    assert.equal(result.isError,true);
  }
  assert.equal(writes.length,0);
}));

test('batch cooldown retains all requested rows without replay', () => withTools(async call => {
  rateWrite=true;
  const batch=[{item_name:'Milk',quantity:'4'}, {item_name:'Basil'}];
  const result=await call('add_items_to_list',{list_name:'Groceries',items:batch});
  assert.equal(result.isError,true);
  const receipt=JSON.parse(result.content[0].text);
  assert.deepEqual(receipt.unconfirmed,batch);
  assert.deepEqual(receipt.confirmed,[]);
  assert.match(receipt.error,/retry after/);
  assert.equal(requests,2);
}));
