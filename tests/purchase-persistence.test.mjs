import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../assets/js/supabase-config.js',import.meta.url),'utf8');
const code=source.slice(source.indexOf('function purchaseProperties('),source.indexOf('// PATCH: aggiorna o inserisce'));
function fixture(options={}) {
 const order={id:1,shopify_order_id:'77-2',stato:'elaborati',foglio_di_lavoro:2,updated_at:'v1',custom_properties:{note:'keep',...options.cp}};
 const rows=[{id:10,order_id:1,component_type:'SSD',ean:'OLD',product_name:'Original',supplier:'ACTION',quantity:1,price:null,is_custom:0},
  {id:11,order_id:1,component_type:'SSD',ean:'SECOND',product_name:'Second',supplier:'ACTION',quantity:1,price:null,is_custom:0}];
 const writes=[];let reads=0;
 const field=(row,key)=>{
  if(!key.includes('->'))return row[key];
  const parts=key.split(/->>?/),text=key.includes('->>');let value=row[parts.shift()];
  for(const part of parts)value=value!=null&&typeof value==='object'?value[part]:undefined;
  return text&&value!=null?(typeof value==='object'?JSON.stringify(value):String(value)):value;
 };
 class Q {
  constructor(table){this.table=table;this.filters=[];this.op='read';}
  select(){return this;} eq(k,v){this.filters.push(r=>field(r,k)===v);return this;}
  is(k,v){this.filters.push(r=>v===null?field(r,k)==null:field(r,k)===v);return this;}
  or(){this.filters.push(r=>r.is_custom==null||r.is_custom===0);return this;}
  update(v){this.op='update';this.value=v;return this;}
  insert(v){this.op='insert';this.value=v;return this;}
  maybeSingle(){return this.then(r=>r.data.length>1?{data:null,error:Error('Componente ambiguo')}:{...r,data:r.data[0]||null});}
  single(){return this.then(r=>({...r,data:r.data[0]}));}
  then(resolve,reject){return Promise.resolve().then(async()=>{
   if(this.op==='read'&&this.table==='processed_order_components'&&options.onRead)options.onRead({order,rows});
   if(this.op==='read'&&this.table==='processed_orders'&&++reads===3&&options.onFresh)options.onFresh({order,rows});
   if(['update','insert'].includes(this.op)&&options.beforeWrite)await options.beforeWrite({order,rows,table:this.table,op:this.op,value:this.value});
   let found=(this.table==='processed_orders'?[order]:rows).filter(r=>this.filters.every(f=>f(r)));
   if(this.op==='update'){writes.push({table:this.table,ids:found.map(r=>r.id),value:this.value});found.forEach(r=>Object.assign(r,this.value));}
   if(this.op==='insert'){
    found=(Array.isArray(this.value)?this.value:[this.value]).map(v=>({...v,id:Math.max(0,...rows.map(r=>r.id))+1,price:v.price??null}));
    rows.push(...found);writes.push({table:this.table,ids:found.map(r=>r.id),value:this.value});
   }
   if(['update','insert'].includes(this.op)&&options.afterWrite)await options.afterWrite({order,rows,table:this.table,op:this.op,value:this.value});
   return {data:JSON.parse(JSON.stringify(found)),error:null};
  }).then(resolve,reject);}
 }
 const s={supabase:{from:t=>new Q(t)}};vm.createContext(s);vm.runInContext(code,s);
 vm.runInContext(source.slice(source.indexOf('async function dbConfirmOrderPurchase('),source.indexOf('// PUT: aggiorna SOLO')),s);
 return {s,order,rows,writes};
}
const plan=()=>({expected:{id:10,type:'SSD',ean:'OLD',supplier:'ACTION',quantity:1},replacement:{ean:'NEW',name:'New SSD',supplier:'OMEGA',quantity:1}});

test('a saved manual order can insert and correct its gross sale without touching costs or purchases',async()=>{
 const costs={'SSD|OLD|ACTION':{unitario:50,ambito:'ordine'}};
 const snapshot={righe:[]};
 const f=fixture({cp:{_costi_netti_gestionale:costs,_acquisto_confermato_gestionale:snapshot}});
 const id=f.order.shopify_order_id='MANUAL_1';
 const cp=await f.s.dbSaveManualSale(id,{totale:1499.90,totaleAtteso:null});
 assert.equal(cp._vendita_manuale_gestionale.totale,1499.90);
 await assert.rejects(()=>f.s.dbSaveManualSale(id,{totale:1599,totaleAtteso:null}),/totale è cambiato/);
 const edit=await f.s.dbSaveManualSale(id,{totale:0,totaleAtteso:1499.90});
 assert.equal(edit._vendita_manuale_gestionale.totale,0);
 assert.equal(edit._vendita_manuale_gestionale.il,cp._vendita_manuale_gestionale.il);
 assert.deepEqual(edit._costi_netti_gestionale,costs);
 assert.deepEqual(edit._acquisto_confermato_gestionale,snapshot);
 await f.s.dbSaveManualSale(id,{totale:0,totaleAtteso:1499.90});
 assert.deepEqual(f.writes.map(w=>w.table),['processed_orders','processed_orders']);
});

test('manual sales reject invalid input, Shopify orders, finalized records and concurrent edits',async()=>{
 const f=fixture();
 await assert.rejects(()=>f.s.dbSaveManualSale('77-2',{totale:1500,totaleAtteso:null}),/solo per gli ordini manuali/);
 const id=f.order.shopify_order_id='MANUAL_1';
 await assert.rejects(()=>f.s.dbSaveManualSale(id,{totale:-1,totaleAtteso:null}),/totale di vendita valido/);
 f.order.stato='finalizzati';
 await assert.rejects(()=>f.s.dbSaveManualSale(id,{totale:1500,totaleAtteso:null}),/finalizzato/);
 assert.equal(f.writes.length,0);
 const raced=fixture({beforeWrite:({order})=>{order.updated_at='v2';order.custom_properties.note='updated in another tab';}});
 raced.order.shopify_order_id=id;
 await assert.rejects(()=>raced.s.dbSaveManualSale(id,{totale:1500,totaleAtteso:null}),/scheda è cambiata/);
 assert.equal(raced.order.custom_properties._vendita_manuale_gestionale,undefined);
 assert.equal(raced.order.custom_properties.note,'updated in another tab');
});

test('free-text replacement is persisted only on the selected component with its own supplier',async()=>{
 const f=fixture(),p=plan();
 p.source='manuale';p.foglio=2;p.replacement={ean:'SSD 2TB NVMe',name:'SSD 2TB NVMe acquistato su Amazon',supplier:'AMAZON',quantity:1};
 const out=await f.s.dbReplacePurchaseComponent('77-2',p);
 assert.equal(out.component.name,p.replacement.name);assert.equal(out.component.supplier,'AMAZON');
 assert.equal(f.rows[1].ean,'SECOND');assert.equal(f.rows[0].price,null);
 const manual=Object.values(out.customProperties._scelte_acquisto_gestionale);
 assert.equal(manual[0].descrizione,p.replacement.name);
 assert.equal(manual[0].fonte,'manuale');
});
const exclusion=()=>({key:'77-2|SSD|OLD|ACTION|10',tipo:'SSD',ean:'OLD',fornitore:'ACTION',componentId:10,quantita:1,foglio:2,excluded:true});

test('manual replacement commits the net price to the selected order, independently of purchase status',async()=>{
 const f=fixture({cp:{_costi_netti_gestionale:{'SSD|SECOND|ACTION':{unitario:42}}}});
 const p={...plan(),source:'manuale',foglio:2,costoOrdine:{chiave:'SSD|NEW|OMEGA',unitario:180}};
 const out=await f.s.dbReplacePurchaseComponent('77-2',p);
 assert.equal(out.component.name,'New SSD');
 assert.equal(out.component.price,null);
 assert.equal(out.customProperties._costi_netti_gestionale['SSD|NEW|OMEGA'].unitario,180);
 assert.equal(out.customProperties._costi_netti_gestionale['SSD|NEW|OMEGA'].ambito,'ordine');
 assert.equal(out.customProperties._costi_netti_gestionale['SSD|SECOND|ACTION'].unitario,42);
 assert.equal(out.customProperties._acquisti_parziali_gestionale,undefined);
 const v={...exclusion(),key:'77-2|SSD|NEW|OMEGA|10',ean:'NEW',fornitore:'OMEGA'};
 const cp=await f.s.dbSetProcurementExclusion('77-2',v);
 assert.equal(cp._costi_netti_gestionale['SSD|NEW|OMEGA'].unitario,180);
 assert.equal(cp._esclusioni_acquisto_gestionale[v.key].escluso,true);
 const edit={...p,expected:{...p.expected,ean:'NEW',supplier:'OMEGA'},chiaveAcquisto:v.key,
  costoOrdine:{...p.costoOrdine,unitario:0}};
 const corrected=await f.s.dbReplacePurchaseComponent('77-2',edit);
 assert.equal(corrected.customProperties._costi_netti_gestionale['SSD|NEW|OMEGA'].unitario,0);
 assert.equal(corrected.customProperties._esclusioni_acquisto_gestionale[v.key].escluso,true);
});

test('manual cost waits for completion of the exact replacement and recovers after an interrupted write',async()=>{
 let interrupted=false;
 const f=fixture({afterWrite:({table})=>{
  if(table==='processed_order_components'&&!interrupted){interrupted=true;throw Error('Connessione interrotta');}
 }});
 const p={...plan(),source:'manuale',foglio:2,costoOrdine:{chiave:'SSD|NEW|OMEGA',unitario:180}};
 await assert.rejects(()=>f.s.dbReplacePurchaseComponent('77-2',p),/Connessione interrotta/);
 assert.equal(f.order.custom_properties._costi_netti_gestionale,undefined);
 const recovered=await f.s.dbReplacePurchaseComponent('77-2',p);
 assert.equal(recovered.customProperties._costi_netti_gestionale['SSD|NEW|OMEGA'].unitario,180);
 assert.equal(f.writes.filter(w=>w.table==='processed_order_components').length,1);
});

test('invalid manual price details never modify the order or the component',async()=>{
 for(const costoOrdine of [{chiave:'SSD|NEW|OMEGA',unitario:-1},{chiave:'SSD|OLD|ACTION',unitario:180}]){
  const f=fixture();
  await assert.rejects(()=>f.s.dbReplacePurchaseComponent('77-2',{...plan(),source:'manuale',foglio:2,costoOrdine}),/Costo non valido/);
  assert.equal(f.writes.length,0);
 }
});
test('replacement updates only the exact original row, persists assembly name and preserves prices/history',async()=>{
 const {s,rows,writes,order}=fixture();const result=await s.dbReplacePurchaseComponent('77-2',plan());
 assert.equal(result.component.id,10);assert.equal(rows[0].ean,'NEW');assert.equal(rows[0].product_name,'New SSD');
 assert.equal(rows[1].ean,'SECOND');assert.equal(rows[0].price,null);assert.equal(order.custom_properties.note,'keep');
 assert.deepEqual(writes.map(w=>[w.table,w.ids]),[['processed_orders',[1]],['processed_order_components',[10]],['processed_orders',[1]]]);
 assert.equal(order.custom_properties._modifica_distinta_gestionale,undefined);
 assert.equal(Object.values(order.custom_properties._scelte_acquisto_gestionale)[0].ean,'NEW');
 assert.equal(Object.values(result.customProperties._scelte_acquisto_gestionale)[0].esplicita,true);
});
test('applying an allocation proposal does not pin the old automatic suggestion as a manual choice',async()=>{
 const f=fixture();await f.s.dbReplacePurchaseComponent('77-2',{...plan(),source:'allocation_plan'});
 assert.equal(f.order.custom_properties._scelte_acquisto_gestionale,undefined);
 assert.deepEqual(f.writes.map(w=>w.table),['processed_orders','processed_order_components','processed_orders']);
});
test('supplier allocations and manual changes cannot update a component moved or excluded since review',async()=>{
 for(const source of ['allocation_plan','manuale']){
  const voce=exclusion(), scope={...plan(),source,foglio:2,chiaveAcquisto:voce.key};
  const moved=fixture();moved.order.foglio_di_lavoro=3;
  await assert.rejects(()=>moved.s.dbReplacePurchaseComponent('77-2',scope),/spostata/);
  const excluded=fixture({cp:{_esclusioni_acquisto_gestionale:{[voce.key]:{...voce,escluso:true}}}});
  await assert.rejects(()=>excluded.s.dbReplacePurchaseComponent('77-2',scope),/escluso dagli acquisti/);
  assert.equal(moved.writes.length+excluded.writes.length,0);
  assert.equal(excluded.rows[0].ean,'OLD');
 }
});
test('whole RAM replacement can change module count; stale old quantity cannot target the row',async()=>{
 const {s,rows}=fixture();const p=plan();p.replacement.quantity=2;
 assert.equal((await s.dbReplacePurchaseComponent('77-2',p)).component.quantity,2);
 assert.equal(rows[0].quantity,2);await assert.rejects(()=>s.dbReplacePurchaseComponent('77-2',p),/cambiato/);
});
test('ambiguous, stale, acquired, finalized and concurrent rows fail without replacing other parts',async()=>{
 const cases=[
  f=>{f.rows.push({...f.rows[0],id:12});const p=plan();delete p.expected.id;return p;},
  f=>{f.rows[0].ean='DIFFERENT';return plan();},
  f=>{f.rows[0].price=0;return plan();},
  f=>{f.order.stato='finalizzati';return plan();},
  f=>{f.order.custom_properties._acquisto_confermato_gestionale={};return plan();}
 ];
 for(const setup of cases){const f=fixture();const p=setup(f);await assert.rejects(()=>f.s.dbReplacePurchaseComponent('77-2',p));assert.equal(f.writes.length,0);}
 const concurrent=fixture({beforeWrite:({rows})=>{rows[0].price=5;}});
 await assert.rejects(()=>concurrent.s.dbReplacePurchaseComponent('77-2',plan()),/durante/);
 assert.equal(concurrent.rows[0].ean,'OLD');assert.equal(concurrent.rows[1].ean,'SECOND');
 const changed=fixture({onFresh:({order})=>{order.updated_at='v2';}});
 await assert.rejects(()=>changed.s.dbReplacePurchaseComponent('77-2',plan()),/scheda è cambiata/);assert.equal(changed.writes.length,0);
});
test('procurement exclusion and undo write only metadata; assembly, paid values and inventory stay untouched',async()=>{
 const f=fixture({cp:{_costi_netti_gestionale:{'SSD|OLD|ACTION':{unitario:50}}}});
 const before=JSON.stringify(f.rows);const value=exclusion();
 const cp=await f.s.dbSetProcurementExclusion('77-2',value);
 assert.equal(cp._esclusioni_acquisto_gestionale[value.key].componentId,10);
 assert.equal(JSON.stringify(f.rows),before);assert.equal(cp._costi_netti_gestionale['SSD|OLD|ACTION'].unitario,50);
 await f.s.dbSetProcurementExclusion('77-2',{...value,excluded:false});
 assert.equal(Object.keys(f.order.custom_properties._esclusioni_acquisto_gestionale).length,0);
 assert.equal(JSON.stringify(f.rows),before);assert.ok(f.writes.every(w=>w.table==='processed_orders'));
});
test('exclusions reject moved, stale or concurrently edited records without overwriting metadata',async()=>{
 const moved=fixture();await assert.rejects(()=>moved.s.dbSetProcurementExclusion('77-2',{...exclusion(),foglio:1}),/spostata/);assert.equal(moved.writes.length,0);
 const stale=fixture();stale.rows[0].ean='NEW';await assert.rejects(()=>stale.s.dbSetProcurementExclusion('77-2',exclusion()),/cambiato/);assert.equal(stale.writes.length,0);
 const race=fixture({beforeWrite:({order})=>{order.updated_at='v2';}});
 await assert.rejects(()=>race.s.dbSetProcurementExclusion('77-2',exclusion()),/scheda è cambiata/);
 assert.equal(race.order.custom_properties._esclusioni_acquisto_gestionale,undefined);
});
test('derived extras can be excluded without inventing a component, purchase price or inventory movement',async()=>{
 const f=fixture();const cp=await f.s.dbSetProcurementExclusion('77-2',{...exclusion(),key:'77-2|EXTRA|FANS',tipo:'VENTOLE',ean:'EXTRA-FANS',componentId:null,personalizzato:true});
 assert.equal(cp._esclusioni_acquisto_gestionale['77-2|EXTRA|FANS'].personalizzato,true);
 assert.equal(f.rows.length,2);assert.ok(f.writes.every(w=>w.table==='processed_orders'));
});

const purchase=()=>({righe:[{tipo:'SSD',ean:'OLD',fornitore:'ACTION',quantita:1,costo:50},{tipo:'SSD',ean:'SECOND',fornitore:'ACTION',quantita:1,costo:60}],
 spese:{servizi:[],opzioni:[],montaggio:[],personalizzati:0}});
test('purchase confirmation between intent acquisition and component write is rejected for both sources',async()=>{
 for(const source of ['buyer_desk','allocation_plan']){
  let blocked=false,f;
  const opts={beforeWrite:async({table})=>{
   if(table==='processed_order_components'){
    await assert.rejects(()=>f.s.dbConfirmOrderPurchase('77-2',purchase()),/Sostituzione in corso/);blocked=true;
   }
  }};
  f=fixture(opts);await f.s.dbReplacePurchaseComponent('77-2',{...plan(),source});
  assert.equal(blocked,true);assert.equal(f.rows[0].ean,'NEW');assert.equal(f.order.custom_properties._acquisto_confermato_gestionale,undefined);
  assert.equal(f.order.custom_properties._modifica_distinta_gestionale,undefined);
 }
});
test('an interrupted intent never expires into a different mutation and resumes the exact same request',async()=>{
 const opts={beforeWrite:({table})=>{if(table==='processed_order_components')throw Error('simulated network interruption');}};
 const f=fixture(opts);await assert.rejects(()=>f.s.dbReplacePurchaseComponent('77-2',plan()),/interruption/);
 assert.ok(f.order.custom_properties._modifica_distinta_gestionale);assert.equal(f.rows[0].ean,'OLD');
 const other=plan();other.replacement.ean='OTHER';await assert.rejects(()=>f.s.dbReplacePurchaseComponent('77-2',other),/Altra sostituzione/);
 await assert.rejects(()=>f.s.dbConfirmOrderPurchase('77-2',purchase()),/Sostituzione in corso/);
 opts.beforeWrite=null;const result=await f.s.dbReplacePurchaseComponent('77-2',plan());
 assert.equal(result.component.ean,'NEW');assert.equal(f.order.custom_properties._modifica_distinta_gestionale,undefined);
});
test('an applied component with an interrupted final response recovers without duplicate component writes',async()=>{
 const opts={beforeWrite:({table,order})=>{if(table==='processed_orders'&&order.custom_properties._modifica_distinta_gestionale)throw Error('simulated release interruption');}};
 const f=fixture(opts);await assert.rejects(()=>f.s.dbReplacePurchaseComponent('77-2',plan()),/release interruption/);
 assert.equal(f.rows[0].ean,'NEW');assert.ok(f.order.custom_properties._modifica_distinta_gestionale);
 const before=f.writes.filter(w=>w.table==='processed_order_components').length;
 opts.beforeWrite=null;const result=await f.s.dbReplacePurchaseComponent('77-2',plan());
 assert.equal(result.component.ean,'NEW');assert.equal(f.order.custom_properties._modifica_distinta_gestionale,undefined);
 assert.equal(f.writes.filter(w=>w.table==='processed_order_components').length,before);
});

const registrationPlan=(stato='pagato')=>({...plan(),source:'registro_acquisti',foglio:2,
  registrazione:{stato,costo:10,canale:'Intermediario GT',riferimento:'Conferma fornitore',precedente:null}});

test('supplier substitution persists the assembly component and its exact cost with the purchase receipt',async()=>{
 const f=fixture(),p=registrationPlan();
 p.replacement.name='Pinco Pallino';
 const out=await f.s.dbReplacePurchaseComponent('77-2',p);
 const ledger=out.customProperties._acquisti_parziali_gestionale[10];
 assert.equal(f.rows[0].product_name,'Pinco Pallino');assert.equal(f.rows[0].ean,'NEW');
 assert.equal(ledger.ean,'NEW');assert.equal(ledger.costo,10);assert.equal(ledger.stato,'pagato');
 assert.equal(ledger.canale,'Intermediario GT');assert.equal(ledger.sostituito.ean,'OLD');
 assert.equal(ledger.sostituito.name,'Original');assert.equal(f.rows[1].ean,'SECOND');
 assert.equal(f.order.custom_properties._sostituzioni_componenti,undefined,'the change is scoped to these sold PCs');
 assert.equal(f.order.custom_properties._modifica_distinta_gestionale,undefined);
 const writes=f.writes.length;
 await f.s.dbReplacePurchaseComponent('77-2',p);
 assert.equal(f.writes.length,writes,'retrying a completed receipt does not duplicate it');
});

test('an ordered substitute retains its quoted cost and can later be paid for the same new article',async()=>{
 const f=fixture(),p=registrationPlan('ordinato');
 const out=await f.s.dbReplacePurchaseComponent('77-2',p);
 const ledger=out.customProperties._acquisti_parziali_gestionale[10];
 assert.equal(ledger.costo,null);assert.equal(ledger.costo_previsto,10);
 const paid=await f.s.dbSavePartialPurchases('77-2',[{id:10,type:'SSD',ean:'NEW',supplier:'OMEGA',
   quantity:1,stato:'pagato',costo:10,precedente:ledger.il}],2);
 assert.equal(paid._acquisti_parziali_gestionale[10].costo,10);
 assert.equal(paid._acquisti_parziali_gestionale[10].sostituito.ean,'OLD');
});

test('an existing unpaid order can accept the supplier substitution using its current receipt revision',async()=>{
 const f=fixture(),old={id:10,type:'SSD',ean:'OLD',supplier:'ACTION',quantity:1,stato:'ordinato',il:'previous'};
 f.order.custom_properties._acquisti_parziali_gestionale={10:old};
 const p=registrationPlan();p.registrazione.precedente='previous';
 const out=await f.s.dbReplacePurchaseComponent('77-2',p);
 assert.equal(out.customProperties._acquisti_parziali_gestionale[10].sostituito.registrazione.il,'previous');
 assert.equal(f.rows[0].ean,'NEW');
});

test('supplier corrections reject moved desks, paid rows, changed receipts and invalid costs before any write',async()=>{
 for(const change of [
   (f,p)=>{p.foglio=1;},
   (f,p)=>{p.registrazione.costo=-1;},
   (f,p)=>{p.registrazione.costo=NaN;},
   (f,p)=>{p.registrazione.costo=null;},
   (f,p)=>{p.replacement.quantity=2;},
   (f,p)=>{f.order.custom_properties._acquisti_parziali_gestionale={10:{...p.expected,stato:'pagato',costo:10,il:'previous'}};},
   (f,p)=>{f.order.custom_properties._acquisti_parziali_gestionale={10:{...p.expected,stato:'ordinato',il:'other'}};}
 ]) {
   const f=fixture(),p=registrationPlan();change(f,p);
   await assert.rejects(()=>f.s.dbReplacePurchaseComponent('77-2',p));
   assert.equal(f.rows[0].ean,'OLD');assert.equal(f.writes.length,0);
 }
});

test('an interrupted supplier substitution recovers both receipt and cost without repeating the component write',async()=>{
 const opts={beforeWrite:({table,order})=>{
   if(table==='processed_orders'&&order.custom_properties._modifica_distinta_gestionale)throw Error('interrupted receipt');
 }};
 const f=fixture(opts),p=registrationPlan();
 await assert.rejects(()=>f.s.dbReplacePurchaseComponent('77-2',p),/interrupted receipt/);
 assert.equal(f.rows[0].ean,'NEW');assert.equal(f.order.custom_properties._acquisti_parziali_gestionale,undefined);
 assert.ok(f.order.custom_properties._modifica_distinta_gestionale);
 const writes=f.writes.filter(w=>w.table==='processed_order_components').length;
 opts.beforeWrite=null;
 const recovered=await f.s.dbReplacePurchaseComponent('77-2',p);
 assert.equal(recovered.customProperties._acquisti_parziali_gestionale[10].costo,10);
 assert.equal(f.writes.filter(w=>w.table==='processed_order_components').length,writes);
});
