/* Тесты синхронизации с имитацией криптобиблиотеки и релеев. node --test tests/sync.test.cjs */
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const crypto = require('node:crypto');
const source = fs.readFileSync('js/sync.js', 'utf8').replace("import('https://esm.sh/nostr-tools@2.17.0?bundle')", 'Promise.resolve(mockLib)');
const hash = x => crypto.createHash('sha256').update(x).digest('hex');
const key = 'nsec1test';
const mockLib = {
  generateSecretKey: () => new Uint8Array(32).fill(1), getPublicKey: () => 'a'.repeat(64),
  nip19: {nsecEncode: () => key, decode: k => {if(k!==key) throw Error('bad key'); return {type:'nsec',data:new Uint8Array(32).fill(1)};}},
  nip44: {v2:{utils:{getConversationKey:()=>new Uint8Array(32)}, encrypt:s=>Buffer.from(s).toString('base64'), decrypt:s=>Buffer.from(s,'base64').toString()}},
  finalizeEvent: e => ({...e,pubkey:'a'.repeat(64),id:hash(JSON.stringify(e)),sig:'mock'}), verifyEvent:e=>e.sig==='mock'
};
function makeNetwork(){
  const events=new Map(); let online=true, reject=false, writes=0;
  const unreachable=new Set(), readOnly=new Set();
  class WS {
    constructor(url){this.url=url; queueMicrotask(()=>online&&!unreachable.has(url)?this.onopen?.():this.onerror?.());}
    send(raw){const m=JSON.parse(raw); const reply=m=>queueMicrotask(()=>this.onmessage?.({data:JSON.stringify(m)}));
      if(m[0]==='REQ'){const e=events.get(this.url); if(e)reply(['EVENT',m[1],e]);reply(['EOSE',m[1]]);}
      if(m[0]==='EVENT'){writes++; const e=m[1];if(reject||readOnly.has(this.url)){reply(['OK',e.id,false,'blocked: test']);return;}const old=events.get(this.url);if(!old||e.created_at>old.created_at||e.created_at===old.created_at&&e.id<=old.id)events.set(this.url,e);reply(['OK',e.id,true,'']);}
    }
    close(){}
  }
  return {WS,events,unreachable,readOnly,get writes(){return writes},set online(v){online=v},set reject(v){reject=v}};
}
const board = title => ({rootId:'root',currentId:'root',nextId:1,columns:[],tasks:{root:{id:'root',title,children:[]}}});
function element(){
  return {
    value:'', type:'password', dataset:{}, children:[],
    append(...nodes){this.children.push(...nodes);},
    replaceChildren(){this.children=[];},
    setAttribute(name,value){this[name]=value;},
    addEventListener(){},
    showModal(){this.open=true;},
    close(){this.open=false;}
  };
}
function device(net, initial, stored=new Map()){
  const ui=new Map(); const el=id=>{if(!ui.has(id))ui.set(id,element());return ui.get(id)};
  const ctx=vm.createContext({mockLib,Uint8Array,TextEncoder,TextDecoder,Blob,Response,CompressionStream,DecompressionStream,btoa,atob,URL,WebSocket:net.WS,
    localStorage:{getItem:k=>stored.get(k)??null,setItem:(k,v)=>stored.set(k,v),removeItem:k=>stored.delete(k)},document:{getElementById:el,createElement:element,addEventListener(){}},window:{addEventListener(){}},navigator:{},confirm:()=>true,
    // Автоматические повторы не запускаем, но сетевые тайм-ауты работают.
    setTimeout:(fn,ms)=>ms===9000?setTimeout(fn,ms):0,clearTimeout,console,state:structuredClone(initial),draggingId:null,els:{menu:{classList:{remove(){}}}},STORAGE_KEY:'board',normalizeState:x=>x,updateBrowserHistory(){},render(){},persist(){ctx.kanbanSync.onPersist();}});
  vm.runInContext(source,ctx);ctx.kanbanSync.init();
  async function wait(){for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,5));if(!el('syncSaveRelays').disabled)return;}throw Error('busy');}
  async function click(id){el(id).onclick();await wait();}
  return {ctx,el,click,stored,edit(title){ctx.state.tasks.root.title=title;ctx.persist();}};
}
test('создание ключа, одна запись на релей, обновление, подключение и конфликт',async()=>{
  const net=makeNetwork(), a=device(net,board('Первая'));await a.click('syncCreate');
  assert.deepEqual([...net.events.keys()], ["wss://nos.lol/","wss://nostr.oxtr.dev/","wss://relay.nostr.com/","wss://nostr.mom/"]);assert.equal(a.el('syncStatus').dataset.tone,'ok');
  const old=[...net.events.values()][0];assert.equal(old.kind,30078);assert.equal(old.tags[0][1],'rkomban-board-v1');assert.ok(!old.content.includes('Первая'));
  a.edit('Вторая');await a.click('syncNow');const next=[...net.events.values()][0];assert.ok(next.created_at>old.created_at);assert.notEqual(next.id,old.id);
  const b=device(net,board('Локальная'));b.el('syncKeyInput').value=key;await b.click('syncConnect');assert.equal(b.el('syncConflict').hidden,false);assert.equal(b.ctx.state.tasks.root.title,'Локальная');await b.click('syncUseRemote');assert.equal(b.ctx.state.tasks.root.title,'Вторая');assert.ok(b.stored.has('rkomban-nostr-backup-v1'));
  a.edit('Третья');await a.click('syncNow');await b.click('syncNow');assert.equal(b.ctx.state.tasks.root.title,'Третья');
  b.edit('B');a.edit('A');await a.click('syncNow');await b.click('syncNow');assert.equal(b.el('syncConflict').hidden,false);assert.equal(b.ctx.state.tasks.root.title,'B');await b.click('syncUseLocal');assert.equal(b.el('syncConflict').hidden,true);await a.click('syncNow');assert.equal(a.ctx.state.tasks.root.title,'B');
});
test('отказ сети не перезаписывает локальные данные; повтор после отказа записи',async()=>{
  const net=makeNetwork(), a=device(net,board('local'));net.online=false;await a.click('syncCreate');assert.equal(net.writes,0);assert.equal(a.ctx.state.tasks.root.title,'local');assert.equal(a.el('syncStatus').dataset.tone,'error');
  net.online=true;net.reject=true;await a.click('syncNow');assert.equal(net.events.size,0);assert.ok(JSON.parse(a.stored.get('rkomban-nostr-sync-v1')).pending);
  net.reject=false;await a.click('syncNow');assert.deepEqual([...net.events.keys()], ["wss://nos.lol/","wss://nostr.oxtr.dev/","wss://relay.nostr.com/","wss://nostr.mom/"]);assert.equal(a.el('syncStatus').dataset.tone,'ok');
});
test('пустая сеть при подключении существующего ключа не публикует локальную доску автоматически',async()=>{
  const net=makeNetwork(), a=device(net,board('local'));a.el('syncKeyInput').value=key;await a.click('syncConnect');assert.equal(net.writes,0);assert.equal(a.el('syncConflict').hidden,false);assert.equal(a.el('syncUseRemote').hidden,true);
});
test('навигация не публикует новую версию; повторное открытие использует сохранённый ключ',async()=>{
  const net=makeNetwork(), a=device(net,board('local'));await a.click('syncCreate');const count=net.writes;a.ctx.state.currentId='other';a.ctx.persist();await a.click('syncNow');assert.equal(net.writes,count);const b=device(net,board('local'),a.stored);await b.click('syncNow');assert.equal(net.writes,count);assert.equal(b.el('syncStatus').dataset.tone,'ok');
});
test('проверка чтения до подключения и результаты записи для списка из десяти релеев', async () => {
  const net = makeNetwork(), a = device(net, board('local'));
  const urls = Array.from({length: 10}, (_, i) => 'wss://relay' + i + '.example/');
  net.unreachable.add(urls[0]);
  net.readOnly.add(urls[9]);
  a.el('syncRelays').value = urls.concat(urls[9]).join('\n');
  await a.click('syncSaveRelays');
  assert.deepEqual(JSON.parse(a.stored.get('rkomban-nostr-relays-v1')), urls);

  await a.click('syncCheckRelays');
  const rows = () => a.el('syncRelayList').children;
  assert.equal(rows().length, 10);
  assert.match(rows()[0].children[1].textContent, /ошибка соединения/);
  assert.equal(rows()[9].children[1].dataset.tone, 'ok');
  assert.match(rows()[9].children[2].textContent, /ещё не проверена/);
  assert.equal(net.writes, 0);

  await a.click('syncCreate');
  assert.equal(net.events.size, 8);
  assert.equal(rows()[9].children[1].dataset.tone, 'ok');
  assert.equal(rows()[9].children[2].dataset.tone, 'error');
  assert.match(rows()[9].children[2].textContent, /blocked: test/);
  assert.equal(a.el('syncIndicator').dataset.tone, 'ok');
});
test('индикатор и синхронизация с одним релеем и пустым списком', async () => {
  const net = makeNetwork(), a = device(net, board('local'));
  await a.click('syncIndicator');
  assert.equal(a.el('syncDialog').open, true);
  assert.equal(a.el('syncRelayDetails').open, true);
  a.el('syncRelays').value = 'wss://only.example/';
  await a.click('syncSaveRelays');
  await a.click('syncCreate');
  assert.equal(net.events.size, 1);
  assert.equal(a.el('syncIndicator').dataset.tone, 'ok');
  await a.click('syncCopy');
  assert.equal(a.el('syncIndicator').dataset.tone, 'ok');

  const b = device(net, board('local'), a.stored);
  await b.click('syncNow');
  assert.equal(b.el('syncIndicator').dataset.tone, 'ok');
  assert.equal(net.writes, 1);
  b.edit('new');
  assert.equal(b.el('syncIndicator').dataset.tone, 'pending');
  net.online = false;
  await b.click('syncNow');
  assert.equal(b.el('syncIndicator').dataset.tone, 'error');
  assert.equal(b.ctx.state.tasks.root.title, 'new');
  b.el('syncRelays').value = '';
  await b.click('syncSaveRelays');
  assert.equal(b.el('syncIndicator').dataset.tone, '');
  assert.match(b.el('syncIndicator')['aria-label'], /Нет настроенных релеев/);
  const c = device(net, board('local'), b.stored);
  assert.equal(c.el('syncNow').disabled, true);
  assert.equal(c.el('syncRelays').value, '');
});
