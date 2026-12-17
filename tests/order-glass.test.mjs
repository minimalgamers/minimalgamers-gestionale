import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const s={window:{},Intl};vm.createContext(s);vm.runInContext(readFileSync(new URL('../assets/js/order-glass.js',import.meta.url),'utf8'),s);
const G=s.window.MGOrderGlass;
const input=()=>({conti:{righe:[{tipo:'GPU',ean:'GPU',fornitore:'ACTION',nome:'Demo GPU',costo:120,quantita:1,fonte:'listino'},
 {tipo:'CPU',ean:'CPU',nome:'Demo CPU',costo:80,fonte:'acquistato'}]},nMancanti:0,utile:{srl:70,lordo:100},vendita:{totale:500},costo:230,obiettivo:80,
 auto:{pezzi:[{tipo:'GPU',manuale:{codice:'GPU'},excel:{costo:100}}]},extraLista:[{tipo:'VENTOLE',nome:'5 ventole RGB',chiave:'FAN',costo:20}],
 custom:[{id:4,value:'Personalizzazione XYZ',costo:0}],montaggio:[],servizi:[{nome:'Montaggio',costo:10}]});

test('the order row can be edited manually or excluded; once ordered it stays visible with only payment action',()=>{
 const i=input(),row=i.conti.righe[0]; row.componentId=33;
 let v=G.render(i);assert.match(v.html,/Modifica a mano/);assert.match(v.html,/Escludi acquisto/);
 row.esclusa=true;v=G.render(i);assert.match(v.html,/Rimetti da ordinare/);assert.doesNotMatch(v.html,/data-glass-purchase/);
 row.esclusa=false;row.acquistato={stato:'ordinato'};
 v=G.render(i);assert.match(v.html,/Demo GPU/);assert.match(v.html,/Ordinato, da pagare/);
 assert.match(v.html,/Segna pagato/);assert.doesNotMatch(v.html,/data-glass-manual/);
});

test('current purchase plan shows the cheaper supplier and correct VAT margin without mutating saved or paid rows',()=>{
 const i=input();i.vendita={totale:1935.92,imponibile:1935.92/1.04};
 i.proposte=[{tipo:'GPU',da:{ean:'GPU',fornitore:'ACTION'},a:{codice:'NEW',fornitore:'OMEGA',descrizione:'Compatible GPU',costo:100,ordinabile:true}},
 {tipo:'CPU',da:{ean:'CPU'},a:{codice:'NEWCPU',fornitore:'FOCELDA',costo:60,ordinabile:true}}];
 const before=JSON.stringify(i),r=G.render(i);
 assert.equal(r.input.costo,210);assert.equal(r.input.utile.srl,1095.04);
 assert.equal(r.list[0].ean,'NEW');assert.equal(r.list[0].fornitore,'OMEGA');
 assert.equal(r.list[1].costo,80);assert.match(r.html,/Proposta da confermare/);assert.match(r.html,/Salvato:/);
 assert.equal(JSON.stringify(i),before);
 i.conti.confermato=true;assert.equal(G.render(i).input.costo,230);
});

test('a proposed replacement still allows registering the original article already purchased',()=>{
 const i=input();i.conti.righe[0].componentId=33;
 i.proposte=[{tipo:'GPU',da:{ean:'GPU',fornitore:'ACTION'},a:{codice:'NEW',fornitore:'OMEGA',descrizione:'Compatible GPU',costo:100,ordinabile:true}}];
 const v=G.render(i);
 assert.match(v.html,/Già acquistato · registra ACTION GPU/);
 assert.equal(v.list[0].salvato.ean,'GPU');assert.equal(v.list[0].salvato.fornitore,'ACTION');
 assert.equal(v.list[0].ean,'NEW');assert.equal(v.list[0].fornitore,'OMEGA');
 i.conti.righe[0].acquistato={stato:'pagato'};
 assert.doesNotMatch(G.render(i).html,/Già acquistato · registra/);
});

test('a purchase plan preserves fixed coolers, manual costs, replaced pieces and stale quotes',()=>{
 for(const patch of [{tipo:'COOLER'},{tipo:'PSU'},{fonte:'inserito'},{fonte:'magazzino'},{fonte:'fisso_utente'}]){
  const i=input();Object.assign(i.conti.righe[0],patch);const r=i.conti.righe[0];
  i.proposte=[{tipo:r.tipo,da:{ean:r.ean,fornitore:r.fornitore},a:{codice:'NEW',costo:1,ordinabile:true}}];
  assert.equal(G.render(i).input.costo,230);
 }
 const i=input();i.generato='2020-01-01';i.proposte=[{tipo:'GPU',da:{ean:'GPU',fornitore:'ACTION'},a:{codice:'NEW',costo:1,ordinabile:true}}];
 assert.equal(G.render(i).input.costo,230);
});

test('stale feed is explicit in complete and incomplete accounts and cannot offer a current spending limit',()=>{
 const i=input();i.now=Date.parse('2026-11-02T10:00:00Z');i.generato='2026-10-31T08:00:00Z';
 let r=G.render(i);assert.equal(r.stale,true);assert.equal(r.state,'unknown');assert.equal(r.label,'Listini non aggiornati');
 assert.match(r.html,/Stima con listini non aggiornati/);assert.match(r.html,/Listini fermi al/);
 assert.doesNotMatch(r.html,/Limiti di spesa/);assert.match(r.html,/70,00/);
 i.nMancanti=1;r=G.render(i);assert.match(r.html,/Non disponibile/);assert.equal(r.label,'Listini non aggiornati');
 i.generato='2026-11-02T09:45:00Z';i.listini='2026-10-31T08:00:00Z';assert.equal(G.render(i).stale,true);
 i.listini=i.generato;assert.equal(G.render(i).stale,false);
});

test('an old supplier feed does not invalidate confirmed purchase history',()=>{
 const i=input();i.now=Date.parse('2026-11-02T10:00:00Z');i.generato='2026-10-31T08:00:00Z';i.conti.confermato=true;
 const r=G.render(i);assert.equal(r.stale,false);assert.match(r.html,/Costi acquistati conservati/);
 assert.equal(r.list[1].costo,80);assert.equal(r.list[1].state,'Pagato');
});

test('an explicit unpurchased component marker remains clear even in a shipped accounting view; paid history wins',()=>{
 const i=input();i.auto.solo_contabile=true;i.conti.righe[0].nome='RTX 5080 — DA ACQUISTARE';
 assert.equal(G.render(i).list[0].state,'Da acquistare');
 i.conti.righe[0].fonte='acquistato';assert.equal(G.render(i).list[0].state,'Pagato');
});

test('one list includes hardware, extras, named custom requests and services without inventing missing prices',()=>{
 const model=G.render(input());assert.equal(model.list.length,5);
 for(const name of ['Demo GPU','Demo CPU','5 ventole RGB','Personalizzazione XYZ','Montaggio'])assert.ok(model.html.includes(name));
 assert.ok(model.html.includes('0,00'));assert.ok(!model.html.includes('Alla vendita'));
 assert.equal(model.list[0].delta,20);assert.equal(model.list[0].ref.historical,false);
 assert.equal(model.list.find(r=>r.kind==='custom').tipo,'PERSONALIZZATO');
 assert.match(model.html,/Excel build/);assert.match(model.html,/non sono una fotografia dei costi alla vendita/);
});

test('purchased prices stay locked and a customer paid replacement is a separate mounting row',()=>{
 const i=input();i.montaggio=[{tipo:'CPU',descrizione:'New CPU',costo:100,ordine:'#DEMO-UP'}];
 const {list,html}=G.render(i),old=list.find(r=>r.title==='Demo CPU'),upgrade=list.find(r=>r.title==='New CPU');
 assert.equal(old.costo,80);assert.equal(old.locked,true);assert.equal(old.replaced,true);
 assert.equal(upgrade.kind,'upgrade');assert.match(html,/non montare/);assert.match(html,/Da montare · upgrade pagato/);
 assert.ok(!html.includes('data-glass-change="1"'));
});

test('incomplete totals cannot show healthy profit or a spending allowance',()=>{
 const i=input();i.nMancanti=1;i.conti.righe[0].costo=null;
 const {html}=G.render(i);assert.match(html,/Costi incompleti/);assert.match(html,/Costi noti · totale parziale/);
 assert.ok(!html.includes('70,00'));assert.ok(!html.includes('Limiti di spesa'));
 assert.equal(G.budget(100,{lordo:50},80,false),null);
});

test('a manual order without a sale total still shows costs and actions without inventing a profit',()=>{
 const i=input();i.vendita=null;i.venditaManualeMancante=true;i.modificaVendita=true;i.utile=null;i.conti.righe[0].componentId=33;
 const view=G.render(i);
 assert.equal(view.state,'unknown');
 assert.equal(view.label,'Prezzo di vendita mancante');
 assert.match(view.html,/Costo totale[\s\S]*230,00/);
 assert.match(view.html,/Utile SRL stimato<\/small><strong>Non disponibile/);
 assert.match(view.html,/Modifica a mano/);
 assert.match(view.html,/aria-label="Modifica costo GPU"/);
 assert.match(view.html,/Personalizzazione XYZ/);
 assert.match(view.html,/data-glass-sale>Inserisci totale vendita/);
 assert.doesNotMatch(view.html,/In pareggio|Positivo|Limiti di spesa/);
 assert.doesNotMatch(G.render(input()).html,/data-glass-sale/);
 i.vendita={totale:0,manuale:true};i.venditaManualeMancante=false;
 assert.match(G.render(i).html,/data-glass-sale>Modifica totale vendita/);
});

test('reference needs matching identity and quantity; current Excel cannot become historical cost',()=>{
 const i=input(),r=i.conti.righe[0];
 assert.equal(G.reference({...r,ean:'OTHER'},i.auto),null);
 assert.equal(G.reference({...r,quantita:2},i.auto),null);
 assert.equal(G.reference(r,{...i.auto,configuratore:true,lista_creata_il:'2026-10-20'}).historical,false);
});

test('spending allowance conserves the total of all other costs and corporate profit objective',()=>{
 const b=G.budget(100,{lordo:100},70,true);assert.equal(b.zero,199.99);assert.equal(b.target,99.99);
 const {html}=G.render(input());assert.match(html,/A parità degli altri costi/);
 const bad=G.render({...input(),obiettivo:900});assert.match(bad.html,/non raggiungibile cambiando solo questa riga/);
});

test('visible sort keeps original row indexes and safe labels',()=>{
 const i=input();i.conti.righe.reverse();i.conti.righe[1].nome='<img src=x>';
 const {html}=G.render(i);assert.ok(html.indexOf('&lt;img src=x&gt;')<html.indexOf('Demo CPU'));
 assert.match(html,/data-glass-change="1"/);assert.ok(!html.includes('<img src=x>'));
 assert.equal(G.selection(['a','b'],'b'),'b');assert.equal(G.selection(['a','b'],'gone'),'a');assert.equal(G.selection([],''),'');
});

test('critical notices and an alternative supplier remain visible in the main account',()=>{
 const i=input();i.avvisi=['Verify CPU <demo>'];i.conti.righe[0].costo=null;i.nMancanti=1;
 i.conti.righe[0].offertaAlternativa={fornitore:'ABACO',mpn:'EXACT-MPN',costo_unitario:90};
 const {html}=G.render(i);assert.match(html,/role="alert"/);assert.match(html,/Verify CPU &lt;demo&gt;/);
 assert.match(html,/Prezzo ACTION non disponibile/);assert.match(html,/Valuta offerta ABACO/);assert.match(html,/90,00/);
 assert.ok(!html.includes('Verify CPU <demo>'));
});

test('sidebar economics distinguish loss, break even, under-target and unknown costs',()=>{
 assert.equal(G.render({...input(),utile:{srl:-10,lordo:-10}}).state,'negative');
 const zero=G.render({...input(),utile:{srl:0,lordo:0}});assert.equal(zero.state,'warning');assert.match(zero.html,/In pareggio/);
 assert.equal(G.render(input()).state,'warning');
 assert.equal(G.render({...input(),nMancanti:1}).state,'unknown');
});

test('a shipped card retains all accounting rows and does not offer purchasing or replacement actions',()=>{
 const i=input();i.auto.solo_contabile=true;i.montaggio=[{tipo:'COOLER',descrizione:'Paid cooler',costo:50,ordine:'#DEMO-UP'}];
 const {html,list}=G.render(i);
 assert.ok(list.some(r=>r.title==='Paid cooler'));assert.match(html,/Upgrade della build spedita/);
 assert.match(html,/data-glass-confirm disabled/);assert.match(html,/Ordine già spedito/);
 assert.doesNotMatch(html,/data-glass-change=|class="mg-budget"/);
});

test('a shipped account with no registered paid costs is labelled as a current reference estimate',()=>{
 const i=input();i.auto.solo_contabile=true;i.utile={srl:-50,lordo:-50};
 const r=G.render(i);assert.equal(r.state,'reference');assert.match(r.html,/stima ai costi di riferimento/);assert.doesNotMatch(r.html,/>In perdita</);
 i.conti.confermato=true;assert.equal(G.render(i).state,'negative');
});

test('known budgets and alternate quotations complete estimates without pretending to be original supplier prices',()=>{
 const i=input();i.conti.righe[0]={...i.conti.righe[0],fonte:'riferimento_altro',riferimento:{fornitore_riferimento:'ABACO',nota:'Confermare prezzo'}};
 const r=G.render(i);assert.equal(r.state,'reference');assert.equal(r.list[0].delta,null);
 assert.match(r.html,/Stima da ABACO/);assert.match(r.html,/≈ /);assert.match(r.html,/quotazioni da confermare/);
 assert.doesNotMatch(r.html,/>In obiettivo</);assert.match(r.html,/>ACTION</);
 i.conti.righe[0].fonte='budget';assert.match(G.render(i).html,/Budget previsto/);
});

test('montaggio Shopify separato dal costo, vincolato alla riga e al codice',()=>{
 const i=input();
 i.conti.righe[0].componentId=42;
 i.verifica={voci:[{riga:'42',codice:'GPU',tipo:'GPU',nome:'Modello richiesto',fonte:'#1234'},
  {tipo:'WIFI',nome:'Adattatore <PCIe>',fonte:'#1234'}]};
 const v=G.render(i);
 assert.match(v.html,/Montaggio · Modello richiesto/);
 assert.match(v.html,/Adattatore &lt;PCIe&gt;/);
 assert.equal(v.list[0].costo,120);
 i.conti.righe[0].ean='NUOVO';
 assert.doesNotMatch(G.render(i).html,/Modello richiesto/);
});
