// ============================================================
// SUPABASE CONFIG v16 - Minimal Gamers Gestionale Ordini
// ============================================================
// v16: tolte dal codice pubblico le credenziali Shopify e la password in
//      chiaro. Questo repository e pubblico (serve GitHub Pages), quindi
//      tutto quello che sta qui dentro e leggibile da chiunque:
//      - SHOPIFY_ACCESS_TOKEN conteneva un token admin valido. Non era usato
//        da nessuna parte (gli ordini passano dalla Edge Function
//        shopify-proxy, che il token ce l'ha suo, lato server). Le costanti
//        restano dichiarate e vuote per non rompere eventuali riferimenti.
//      - verifyPassword accettava la password scritta in chiaro nel codice
//        prima ancora di confrontare l'hash. Tolto: il confronto sull'hash
//        da lo stesso risultato, senza pubblicare la password.
//      ATTENZIONE: togliere una chiave da qui non la annulla. Il vecchio
//      token e la vecchia password restano nella cronologia di git e vanno
//      cambiati dal pannello Shopify e dal gestionale.
// v15: fix URL troppo lungo in dbGetProcessedOrders.
//      Con 400+ ordini, .in('order_id', orderIds) generava URL
//      che PostgREST troncava silenziosamente → 0 components ritornati.
//      Soluzione: carico tutti i components paginati e indicizzo client-side.
// v13: bump versione (nessun cambio funzionale qui).
// v12: Skip filtro `fornitore` sulle tabelle che NON hanno quella
//      colonna (RAM, HDD, Scheda_Aggiuntiva). Verificato via
//      information_schema.columns.
// v11: Fix ilike→eq sul fornitore (causava 400 quando il valore
//      non conteneva % wildcard, es. "PROKS", "OMEGA").
// v10: Replica fedele del backend PHP originale di Stetco.
//      - I componenti vanno SEMPRE nella tabella processed_order_components
//      - GET ricostruisce l'array components[] via JOIN su processed_orders.id
//      - I custom items (orderId-scoped) usano processed_order_components.is_custom=1
//      - Il catalogo "articoli_aggiunti" è separato (gestito da api-adapter, non qui)
// ============================================================

const SUPABASE_URL = 'https://nulkachuhjdzohkzwvly.supabase.co';
// Chiave "publishable": e fatta per stare nel browser, ma protegge i dati solo
// se sulle tabelle sono attive le Row Level Security. Senza RLS chiunque legge
// e scrive ordini, email e telefoni dei clienti con questa sola riga.
const SUPABASE_KEY = 'sb_publishable_jodHsyRQmowfQrcm-YbuHg_3kRdy9L3';

// Password gestionale: qui resta solo l'impronta SHA-256, mai la password.
// Questa impronta e comunque pubblica e la password era una parola corta: va
// cambiata. Per sostituirla, calcola l'hash della nuova password e incolla
// solo quello qui sotto.
const ACCESS_PASSWORD_HASH = '703f23740c261e210b81117806ae3189856ab18163b38e7be4df8e9565b4742d';

// Shopify: le chiamate passano dalla Edge Function shopify-proxy, che tiene le
// proprie credenziali lato server. Queste costanti restano vuote apposta: se
// un domani servisse una chiave, il posto giusto e la Edge Function, non un
// file che il browser scarica in chiaro.
const SHOPIFY_STORE = 'minimalgamers.myshopify.com';
const SHOPIFY_ACCESS_TOKEN = '';
const SHOPIFY_API_KEY = '';
const SHOPIFY_PROXY_URL = null;

// ============================================================
// TABELLE CATALOGO - case-sensitive PostgreSQL!
// I dati reali sono nelle versioni MAIUSCOLE (verificato su DB live).
// Le versioni lowercase esistono ma sono vuote (artefatto migrazione MySQL).
// ============================================================
const CATALOG_TABLES = ['CPU', 'GPU', 'RAM', 'SSD', 'HDD', 'Alimentatore', 'Scheda_Madre', 'Case_PC', 'Dissipatore', 'Scheda_Aggiuntiva'];
const CATALOG_TABLES_SEARCH = ['CPU', 'GPU', 'RAM', 'SSD', 'Alimentatore', 'Scheda_Madre', 'Case_PC', 'Dissipatore'];

// Solo queste tabelle hanno la colonna `fornitore` (verificato su DB live).
// Su RAM, HDD, Scheda_Aggiuntiva la colonna NON esiste: filtrando esplode con 400.
const TABLES_WITH_FORNITORE = new Set(['CPU', 'GPU', 'SSD', 'Alimentatore', 'Scheda_Madre', 'Case_PC', 'Dissipatore']);

// Whitelist colonne valide di processed_orders (per evitare PGRST204)
const PROCESSED_ORDERS_COLS = new Set([
    'shopify_order_id', 'order_id_flip', 'operator', 'config_name', 'pc_item_name',
    'custom_properties', 'customer_email', 'customer_phone', 'stato', 'foglio_di_lavoro',
    'created_at', 'updated_at'
]);

// ============================================================
// INIT SUPABASE CLIENT
// ============================================================
let supabase = null;

(async () => {
    const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js/+esm');
    supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
    console.log('✅ Supabase DB pronto (v16)');
    window.SupabaseDB._ready = true;
    if (window.SupabaseDB._onReady) window.SupabaseDB._onReady();
})();

// ============================================================
// AUTH
// ============================================================
async function verifyPassword(password) {
    const encoder = new TextEncoder();
    const data = encoder.encode(password);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    return hashHex === ACCESS_PASSWORD_HASH;
}

// ============================================================
// PROCESSED ORDERS + COMPONENTS (replica fedele del PHP originale)
// ============================================================

// Filtra solo le colonne valide della tabella processed_orders
function sanitizeProcessedOrderFields(orderData) {
    const clean = {};
    for (const [k, v] of Object.entries(orderData || {})) {
        if (PROCESSED_ORDERS_COLS.has(k)) clean[k] = v;
    }
    return clean;
}

// GET tutti gli ordini elaborati + JOIN con processed_order_components.
// Il frontend si aspetta una mappa { [shopifyOrderId]: orderObj }
// dove orderObj.components è array di {type, ean, name, supplier, price, quantity}.
async function dbGetProcessedOrders() {
    // 1. Carico tutti gli ordini
    const { data: orders, error: errOrders } = await supabase
        .from('processed_orders')
        .select('id, shopify_order_id, order_id_flip, operator, config_name, pc_item_name, custom_properties, customer_email, customer_phone, stato, foglio_di_lavoro')
        .order('created_at', { ascending: false });
    if (errOrders) throw errOrders;
    if (!orders || orders.length === 0) return {};

    // 2. Carico TUTTI i componenti senza filtro .in() perché con tanti id
    //    l'URL diventa troppo lungo (~2-4 KB max) e PostgREST tronca silenziosamente.
    //    Più semplice scaricarli tutti (sono qualche migliaio, gestibile) e
    //    indicizzarli lato client. Uso paginazione esplicita perché Supabase
    //    di default limita a 1000 righe per query.
    const components = [];
    const PAGE_SIZE = 1000;
    let offset = 0;
    while (true) {
        const { data: page, error: errComps } = await supabase
            .from('processed_order_components')
            .select('id, order_id, component_type, ean, product_name, supplier, price, quantity, is_custom')
            .range(offset, offset + PAGE_SIZE - 1);
        if (errComps) throw errComps;
        if (!page || page.length === 0) break;
        components.push(...page);
        if (page.length < PAGE_SIZE) break;
        offset += PAGE_SIZE;
        if (offset > 50000) break; // safety guard
    }

    // 3. Indicizzo i componenti per order_id (FK numerica)
    const compsByOrderId = {};
    components.forEach(c => {
        if (!compsByOrderId[c.order_id]) compsByOrderId[c.order_id] = [];
        compsByOrderId[c.order_id].push({
            id: c.id,
            type: c.component_type,
            ean: c.ean || '',
            name: c.product_name || '',
            supplier: c.supplier || '',
            price: c.price,
            quantity: c.quantity || 1,
            isCustom: !!c.is_custom
        });
    });

    // 4. Costruisco l'output con la stessa shape che usava il PHP
    const result = {};
    orders.forEach(o => {
        // Parse custom_properties se è stringa
        let cp = o.custom_properties;
        if (typeof cp === 'string') { try { cp = JSON.parse(cp); } catch { cp = null; } }
        result[o.shopify_order_id] = {
            // shape PHP-compatibile (camelCase)
            orderIdFlip: o.order_id_flip,
            operator: o.operator,
            configName: o.config_name,
            pcItemName: o.pc_item_name,
            customProperties: cp,
            stato: o.stato || 'elaborati',
            foglioDiLavoro: parseInt(o.foglio_di_lavoro, 10) || 1,
            components: (compsByOrderId[o.id] || []).filter(c => !c.isCustom),
            // shape snake_case (alcuni punti di app.js leggono così)
            shopify_order_id: o.shopify_order_id,
            order_id_flip: o.order_id_flip,
            config_name: o.config_name,
            pc_item_name: o.pc_item_name,
            custom_properties: cp,
            customer_email: o.customer_email,
            customer_phone: o.customer_phone,
            foglio_di_lavoro: parseInt(o.foglio_di_lavoro, 10) || 1,
            _internalId: o.id  // ci serve per i salvataggi successivi
        };
    });
    return result;
}

// POST: salva (upsert) un ordine + sostituisce TUTTI i suoi componenti.
// Replica esatta del PHP: DELETE * WHERE order_id = X, poi INSERT dei nuovi.
async function dbSaveProcessedOrder(shopifyOrderId, orderData) {
    const incoming = { ...(orderData || {}) };

    // Estraggo l'array components prima di sanificare
    let componentsArray = null;
    if (Array.isArray(incoming.components)) {
        componentsArray = incoming.components;
        delete incoming.components;
    }

    // Normalizza foglio_di_lavoro (1-4)
    if (incoming.foglio_di_lavoro !== undefined) {
        const f = parseInt(incoming.foglio_di_lavoro, 10) || 1;
        incoming.foglio_di_lavoro = Math.min(4, Math.max(1, f));
    }
    if (incoming.foglioDiLavoro !== undefined) {
        const f = parseInt(incoming.foglioDiLavoro, 10) || 1;
        incoming.foglio_di_lavoro = Math.min(4, Math.max(1, f));
        delete incoming.foglioDiLavoro;
    }
    // Normalizza camelCase residui
    if (incoming.orderIdFlip !== undefined) { incoming.order_id_flip = incoming.orderIdFlip; delete incoming.orderIdFlip; }
    if (incoming.configName !== undefined) { incoming.config_name = incoming.configName; delete incoming.configName; }
    if (incoming.pcItemName !== undefined) { incoming.pc_item_name = incoming.pcItemName; delete incoming.pcItemName; }
    if (incoming.customProperties !== undefined) { incoming.custom_properties = incoming.customProperties; delete incoming.customProperties; }
    if (incoming.customerEmail !== undefined) { incoming.customer_email = incoming.customerEmail; delete incoming.customerEmail; }
    if (incoming.customerPhone !== undefined) { incoming.customer_phone = incoming.customerPhone; delete incoming.customerPhone; }

    const clean = sanitizeProcessedOrderFields(incoming);

    if (componentsArray || clean.custom_properties !== undefined) {
        const {data: old, error: errOld} = await supabase.from('processed_orders').select('id,custom_properties')
            .eq('shopify_order_id',String(shopifyOrderId)).maybeSingle();
        if (errOld) throw errOld;
        const cp = typeof old?.custom_properties === 'string' ? JSON.parse(old.custom_properties) : old?.custom_properties;
        if (old && !componentsArray) return dbUpdateProcessedOrder(shopifyOrderId, clean);
        if (cp?._acquisto_confermato_gestionale) throw new Error('Acquisto confermato: distinta e costi protetti');
        if (componentsArray && Object.values(cp?._acquisti_parziali_gestionale || {}).some(purchaseActive))
            throw new Error('Ci sono pezzi già ordinati: modifica le singole righe da acquistare nella scheda');
        if (cp?._modifica_distinta_gestionale) throw new Error('Sostituzione in corso: completa o riprova la stessa modifica prima di risalvare la distinta');
        if (old && clean.custom_properties !== undefined) {
            const nuove = typeof clean.custom_properties === 'string' ? JSON.parse(clean.custom_properties) : clean.custom_properties || {};
            clean.custom_properties = {...nuove};
            for (const k of ['_costi_netti_gestionale', '_iva_vendita_gestionale', '_vendita_manuale_gestionale', '_sostituzioni_componenti', '_esclusioni_acquisto_gestionale', '_scelte_acquisto_gestionale', '_modifica_distinta_gestionale', '_acquisti_parziali_gestionale'])
                if (cp?.[k] !== undefined) clean.custom_properties[k] = cp[k];
        }
        if (old) {
            const pagati = await supabase.from('processed_order_components').select('id').eq('order_id',old.id).not('price','is',null).limit(1);
            if (pagati.error) throw pagati.error;
            if (pagati.data?.length) throw new Error('Acquisto confermato: distinta e costi protetti');
        }
    }

    // Upsert dell'ordine (RESTITUISCE l'id interno per la FK)
    const { data: upserted, error: errUp } = await supabase
        .from('processed_orders')
        .upsert({
            shopify_order_id: String(shopifyOrderId),
            ...clean,
            updated_at: new Date().toISOString()
        }, { onConflict: 'shopify_order_id' })
        .select('id')
        .single();
    if (errUp) throw errUp;
    const internalId = upserted.id;

    // Se sono stati passati componenti, REPLACE: DELETE non-custom + INSERT
    // ATTENZIONE: NON tocco i record con is_custom=1 (gestiti separatamente)
    if (componentsArray && Array.isArray(componentsArray)) {
        // Cancello solo i componenti standard, lascio in vita i custom
        const { error: errDel } = await supabase
            .from('processed_order_components')
            .delete()
            .eq('order_id', internalId)
            .or('is_custom.is.null,is_custom.eq.0');
        if (errDel) throw errDel;

        // Inserisco i nuovi (se ce ne sono)
        if (componentsArray.length > 0) {
            const rows = componentsArray
                .filter(c => c && c.type)
                .map(c => ({
                    order_id: internalId,
                    component_type: c.type,
                    ean: c.ean || null,
                    product_name: c.name || null,
                    supplier: c.supplier || null,
                    price: (c.price !== undefined && c.price !== null && c.price !== '') ? c.price : null,
                    quantity: parseInt(c.quantity, 10) || 1,
                    is_custom: 0
                }));
            if (rows.length > 0) {
                const { error: errIns } = await supabase
                    .from('processed_order_components')
                    .insert(rows);
                if (errIns) throw errIns;
            }
        }
    }
}

// Rettifica accessori dopo il confronto e la conferma nella finestra del gestionale.
// Non sostituisce la distinta hardware e non modifica componenti con un prezzo pagato.
async function dbReconcileOrderAccessories(shopifyOrderId, plan) {
    const allowed = new Set(['MONITOR', 'KIT GAMING', 'TASTIERA', 'MOUSE', 'CUFFIE']);
    if (!plan || !Array.isArray(plan.components) || !Array.isArray(plan.previous) ||
        plan.components.some(c => !allowed.has(c.type) || !c.ean || !Number.isInteger(Number(c.quantity)) || Number(c.quantity) < 1))
        throw new Error('Piano accessori non valido');
    const { data: order, error: orderError } = await supabase.from('processed_orders').select('id,stato,custom_properties')
        .eq('shopify_order_id', String(shopifyOrderId)).single();
    if (orderError) throw orderError;
    if (order.stato === 'finalizzati') throw new Error('Ordine finalizzato: storico protetto');
    const prot = typeof order.custom_properties === 'string' ? JSON.parse(order.custom_properties) : order.custom_properties || {};
    if (prot._acquisto_confermato_gestionale) throw new Error('Acquisto confermato: i costi storici sono protetti');
    if (prot._modifica_distinta_gestionale) throw new Error('Sostituzione in corso: completa o riprova la stessa modifica');
    const { data: rows, error: readError } = await supabase.from('processed_order_components')
        .select('id,component_type,ean,product_name,supplier,quantity,price').eq('order_id', order.id)
        .or('is_custom.is.null,is_custom.eq.0');
    if (readError) throw readError;
    if (rows.some(c => c.price != null)) throw new Error('Acquisto confermato: storico protetto');
    const managed = rows.filter(c => allowed.has(c.component_type));
    if (managed.some(c=>purchaseForRow(prot,c))) throw new Error('Accessori già ordinati o pagati: storico protetto');
    const canonical = list => JSON.stringify(list.map(c => [c.type, c.ean || '', c.name || '', c.supplier || '', Number(c.quantity) || 1])
        .sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    if (canonical(managed.map(c => ({ type:c.component_type,ean:c.ean,name:c.product_name,supplier:c.supplier,quantity:c.quantity }))) !== canonical(plan.previous))
        throw new Error('Gli accessori sono cambiati: ricarica il confronto prima di confermare');
    const unused = [...managed];
    for (const desired of plan.components) {
        let i = unused.findIndex(c => c.component_type === desired.type && c.ean === desired.ean);
        if (i < 0) i = unused.findIndex(c => c.ean === desired.ean);
        if (i < 0 && unused.length) i = 0;
        const fields = { component_type: desired.type, ean: desired.ean, product_name: desired.name || null,
            supplier: desired.supplier || null, quantity: Number(desired.quantity), price: null };
        if (i >= 0) {
            const old = unused.splice(i, 1)[0];
            const { data: written, error } = await supabase.from('processed_order_components').update(fields)
                .eq('order_id', order.id).eq('id', old.id).is('price', null).select('id');
            if (error) throw error;
            if (written?.length !== 1) throw new Error('Componente cambiato durante la conferma: ricarica');
        } else {
            const { error } = await supabase.from('processed_order_components').insert({ ...fields, order_id: order.id, is_custom: 0 });
            if (error) throw error;
        }
    }
    // Le righe superate si eliminano solo dopo avere scritto tutte quelle corrette.
    for (const old of unused) {
        const { data: deleted, error } = await supabase.from('processed_order_components').delete()
            .eq('order_id', order.id).eq('id', old.id).is('price', null).select('id');
        if (error) throw error;
        if (deleted?.length !== 1) throw new Error('Componente cambiato durante la conferma: ricarica');
    }
}

// Registro delle correzioni: conserva la provenienza, senza duplicare costi nei prezzi pagati.
async function dbGetProductCostCorrections() {
    const rows = await dbFetchAllRows('processed_orders', 'custom_properties');
    return rows.map(r => {
        let cp = r.custom_properties;
        if (typeof cp === 'string') { try { cp = JSON.parse(cp); } catch { return {}; } }
        return Object.fromEntries(Object.entries(cp?._costi_netti_gestionale || {})
            .filter(([k,v]) => k.split('|')[0] !== 'PERSONALIZZATO' && v?.ambito !== 'ordine'));
    }).filter(m => Object.keys(m).length);
}

// Correzione del costo prodotto: separata da prezzi pagati, stock e spese personali.
async function dbSaveOrderCost(shopifyOrderId, voce) {
    const finite = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    if (!voce?.tipo || !voce.ean || !voce.chiave || (voce.unitario !== null && !finite(voce.unitario)))
        throw new Error('Costo non valido');
    const { data: order, error } = await supabase.from('processed_orders')
        .select('id,stato,custom_properties,updated_at').eq('shopify_order_id', String(shopifyOrderId)).single();
    if (error) throw error;
    if (order.stato === 'finalizzati') throw new Error('Ordine finalizzato: storico protetto');
    const prot = typeof order.custom_properties === 'string' ? JSON.parse(order.custom_properties) : order.custom_properties || {};
    if (prot._acquisto_confermato_gestionale) throw new Error('Acquisto confermato: i costi storici sono protetti');
    if (prot._modifica_distinta_gestionale) throw new Error('Sostituzione in corso: completa la modifica prima di salvare il costo');
    const { data: componenti, error: errC } = await supabase.from('processed_order_components')
        .select('id,component_type,ean,supplier,quantity,price').eq('order_id', order.id);
    if (errC) throw errC;
    const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+/, '');
    const esatti = componenti.filter(c => c.component_type === voce.tipo && norm(c.ean) === norm(voce.ean) &&
        String(c.supplier || '').toUpperCase() === String(voce.fornitore || '').toUpperCase());
    if (!voce.extra && !esatti.length) throw new Error('Il componente è cambiato: ricarica la scheda');
    if (esatti.some(c => c.price != null || purchaseForRow(prot,c)?.stato === 'pagato'))
        throw new Error('Prezzo pagato già confermato: storico protetto');
    let cp = order.custom_properties || {};
    if (typeof cp === 'string') cp = JSON.parse(cp);
    cp = { ...cp, _costi_netti_gestionale: { ...(cp._costi_netti_gestionale || {}) } };
    if (voce.ambito != null && !['ordine','prodotto'].includes(voce.ambito)) throw new Error('Ambito costo non valido');
    const ambito = voce.tipo === 'PERSONALIZZATO' ? 'ordine' : (voce.ambito || 'prodotto');
    if (ambito === 'ordine' && voce.magazzino) throw new Error('La giacenza richiede la conferma del costo per il prodotto');
    const [tipo, , forn] = voce.chiave.split('|');
    const alias = [...new Set([voce.chiave, ...(voce.alias || []).filter(k => typeof k === 'string' && k.split('|').length === 3 && k.split('|')[0] === tipo && k.split('|')[2] === forn && k.split('|')[1])])];
    if (voce.unitario === null && ambito === 'ordine') delete cp._costi_netti_gestionale[voce.chiave];
    else cp._costi_netti_gestionale[voce.chiave] = { unitario: voce.unitario === null ? null : Math.round(voce.unitario * 100) / 100,
        il: new Date().toISOString(), ambito, alias, ...(voce.unitario === null ? {annullato:true} : {}) };
    if (voce.unitario !== null && voce.magazzino && ambito === 'prodotto') {
        const g = voce.magazzino;
        if (!/^[A-Z0-9_-]{1,180}$/i.test(g.codice || '') || !g.id || g.tipo !== voce.tipo || !g.descrizione)
            throw new Error('Definizione di magazzino non valida');
        cp._costi_netti_gestionale[voce.chiave].magazzino = {
            id: String(g.id).slice(0,180), codice: g.codice, tipo:g.tipo, descrizione:String(g.descrizione).slice(0,400)
        };
    }
    let q = supabase.from('processed_orders').update({ custom_properties: cp, updated_at: purchaseWriteTime(order.updated_at) }).eq('id', order.id)
        .is('custom_properties->>_acquisto_confermato_gestionale',null)
        .is('custom_properties->>_modifica_distinta_gestionale',null);
    q = order.stato == null ? q.is('stato',null) : q.eq('stato',order.stato);
    q = order.updated_at == null ? q.is('updated_at', null) : q.eq('updated_at', order.updated_at);
    const result = await q.select('id');
    if (result.error) throw result.error;
    if (result.data?.length !== 1) throw new Error('La scheda è stata modificata: ricarica prima di salvare il costo');
    return cp;
}

async function dbGetProductReplacements() {
    const rows = await dbFetchAllRows('processed_orders', 'custom_properties');
    return rows.map(r => {
        let cp = r.custom_properties;
        if (typeof cp === 'string') { try { cp = JSON.parse(cp); } catch { return {}; } }
        return cp?._sostituzioni_componenti || {};
    }).filter(m => Object.keys(m).length);
}

// Regola esplicita sul prodotto, separata dalla distinta e dagli acquisti storici.
async function dbSaveProductReplacement(shopifyOrderId, rule) {
    const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g,'').replace(/^0+/,'');
    if (!rule?.tipo || !rule.da?.ean || !rule.a?.codice || !rule.a?.fornitore || !rule.a?.descrizione ||
        norm(rule.da.ean) === norm(rule.a.codice) && String(rule.da.fornitore || '').toUpperCase() === String(rule.a.fornitore).toUpperCase())
        throw new Error('Sostituzione non valida');
    const {data:order,error} = await supabase.from('processed_orders').select('id,stato,custom_properties,updated_at')
        .eq('shopify_order_id',String(shopifyOrderId)).single();
    if (error) throw error;
    const cp = typeof order.custom_properties === 'string' ? JSON.parse(order.custom_properties) : order.custom_properties || {};
    if (order.stato === 'finalizzati' || cp._acquisto_confermato_gestionale) throw new Error('Acquisto confermato: storico protetto');
    const {data:parts,error:err} = await supabase.from('processed_order_components').select('component_type,ean,supplier,price').eq('order_id',order.id);
    if (err) throw err;
    const original = parts.find(p => p.component_type === rule.tipo && norm(p.ean) === norm(rule.da.ean) &&
        String(p.supplier || '').toUpperCase() === String(rule.da.fornitore || '').toUpperCase());
    if (!original || original.price != null) throw new Error('Componente cambiato o già acquistato: ricarica la scheda');
    const key = `${rule.tipo}|${norm(rule.da.ean)}|${String(rule.da.fornitore || '').toUpperCase().trim()}`;
    const value = {tipo:rule.tipo,da:{ean:rule.da.ean,fornitore:rule.da.fornitore || ''},
        a:{codice:rule.a.codice,fornitore:rule.a.fornitore,descrizione:rule.a.descrizione},il:new Date().toISOString()};
    // Il prezzo scelto è un riferimento, non un acquisto o un costo fisso che blocca i nuovi listini.
    if (typeof rule.a.costo_unitario === 'number' && Number.isFinite(rule.a.costo_unitario) && rule.a.costo_unitario >= 0) {
        value.a.costo_unitario = Math.round(rule.a.costo_unitario * 100) / 100;
        value.a.prezzo_il = value.il;
        if (typeof rule.a.prezzo_listino === 'number' && Number.isFinite(rule.a.prezzo_listino) && rule.a.prezzo_listino >= 0)
            value.a.prezzo_listino = Math.round(rule.a.prezzo_listino * 100) / 100;
    }
    const nuovo = {...cp,_sostituzioni_componenti:{...(cp._sostituzioni_componenti || {}),[key]:value}};
    let q = supabase.from('processed_orders').update({custom_properties:nuovo,updated_at:new Date().toISOString()}).eq('id',order.id);
    q = order.updated_at == null ? q.is('updated_at',null) : q.eq('updated_at',order.updated_at);
    const result = await q.select('id');
    if (result.error) throw result.error;
    if (result.data?.length !== 1) throw new Error('Scheda cambiata durante il salvataggio: ricarica');
    return nuovo;
}

// Conferma completa e atomica: conserva tutte le righe e le spese, senza cancellare prezzi.
async function dbConfirmOrderPurchase(shopifyOrderId, piano) {
    if (!piano?.righe?.length || piano.righe.some(r => !r.tipo || !r.ean || !Number.isFinite(r.costo) || r.costo < 0) ||
        !piano.spese || ['servizi','opzioni','montaggio'].some(k => !Array.isArray(piano.spese[k]) || piano.spese[k].some(x => !Number.isFinite(x.costo) || x.costo < 0)) ||
        !Number.isFinite(piano.spese.personalizzati) || piano.spese.personalizzati < 0)
        throw new Error('Completa tutti i costi prima di confermare l’acquisto');
    await dbRecoverCompletedPurchaseIntent(shopifyOrderId);
    const { data: order, error } = await supabase.from('processed_orders').select('id,stato,custom_properties,updated_at')
        .eq('shopify_order_id', String(shopifyOrderId)).single();
    if (error) throw error;
    if (order.stato === 'finalizzati') throw new Error('Ordine finalizzato: storico protetto');
    const cp = typeof order.custom_properties === 'string' ? JSON.parse(order.custom_properties) : order.custom_properties || {};
    if (cp._acquisto_confermato_gestionale) throw new Error('Acquisto già confermato');
    if (cp._modifica_distinta_gestionale) throw new Error('Sostituzione in corso: completa o riprova la stessa modifica prima di confermare l’acquisto');
    const { data: righe, error: errR } = await supabase.from('processed_order_components')
        .select('id,component_type,ean,supplier,quantity,price').eq('order_id', order.id).or('is_custom.is.null,is_custom.eq.0');
    if (errR) throw errR;
    if (righe.some(r => r.price != null)) throw new Error('Acquisto già confermato: prezzi storici conservati');
    const canon = rs => JSON.stringify(rs.map(r => [r.tipo || r.component_type, r.ean || '', r.fornitore ?? r.supplier ?? '', Number(r.quantita ?? r.quantity) || 1])
        .sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    if (canon(righe) !== canon(piano.righe)) throw new Error('La distinta è cambiata: ricarica prima di confermare');
    for (const row of righe) {
        const prior = purchaseForRow(cp,row);
        if (!prior) continue;
        if (prior.stato === 'ordinato') throw new Error('Registra prima il pagamento dei pezzi già ordinati');
        const r = piano.righe.find(r => purchaseSameComponent(row,
            {id:r.componentId,type:r.tipo,ean:r.ean,supplier:r.fornitore,quantity:r.quantita}));
        if (!r || r.costo !== prior.costo) throw new Error('Il costo pagato è cambiato: ricarica prima di confermare');
    }
    const nuovo = { ...cp, _acquisto_confermato_gestionale: { ...piano, il: new Date().toISOString() } };
    let q = supabase.from('processed_orders').update({ custom_properties: nuovo, updated_at: new Date().toISOString() }).eq('id', order.id);
    q = order.updated_at == null ? q.is('updated_at', null) : q.eq('updated_at', order.updated_at);
    const scritto = await q.select('id');
    if (scritto.error) throw scritto.error;
    if (scritto.data?.length !== 1) throw new Error('La scheda è cambiata: ricarica prima di confermare');
    return nuovo;
}

// PUT: aggiorna SOLO i campi scalari dell'ordine (operator, configName, stato, foglio).
// Non tocca i componenti.
async function dbUpdateProcessedOrder(shopifyOrderId, fields) {
    const f = { ...(fields || {}) };
    // Normalizza camelCase
    if (f.orderIdFlip !== undefined) { f.order_id_flip = f.orderIdFlip; delete f.orderIdFlip; }
    if (f.configName !== undefined) { f.config_name = f.configName; delete f.configName; }
    if (f.pcItemName !== undefined) { f.pc_item_name = f.pcItemName; delete f.pcItemName; }
    if (f.customProperties !== undefined) { f.custom_properties = f.customProperties; delete f.customProperties; }
    if (f.foglioDiLavoro !== undefined) {
        const v = parseInt(f.foglioDiLavoro, 10) || 1;
        f.foglio_di_lavoro = Math.min(4, Math.max(1, v));
        delete f.foglioDiLavoro;
    }
    const clean = sanitizeProcessedOrderFields(f);
    if (Object.keys(clean).length === 0) return;
    let precedente;
    if (clean.custom_properties !== undefined || clean.stato === 'finalizzati') {
        const letto = await supabase.from('processed_orders').select('custom_properties,updated_at')
            .eq('shopify_order_id', String(shopifyOrderId)).single();
        if (letto.error) throw letto.error;
        precedente = letto.data;
        const cp = typeof precedente.custom_properties === 'string' ? JSON.parse(precedente.custom_properties) : precedente.custom_properties || {};
        if (clean.stato === 'finalizzati' && cp._modifica_distinta_gestionale) throw new Error('Sostituzione in corso: completa la modifica prima di finalizzare');
        if (clean.custom_properties !== undefined) {
        const nuove = typeof clean.custom_properties === 'string' ? JSON.parse(clean.custom_properties) : clean.custom_properties || {};
        clean.custom_properties = { ...nuove };
        for (const k of ['_acquisto_confermato_gestionale', '_costi_netti_gestionale', '_iva_vendita_gestionale', '_vendita_manuale_gestionale', '_sostituzioni_componenti', '_esclusioni_acquisto_gestionale', '_scelte_acquisto_gestionale', '_modifica_distinta_gestionale', '_acquisti_parziali_gestionale']) {
            if (cp[k] !== undefined) clean.custom_properties[k] = cp[k];
            else delete clean.custom_properties[k];
        }
        }
    }
    let richiesta = supabase
        .from('processed_orders')
        .update({ ...clean, updated_at: new Date().toISOString() })
        .eq('shopify_order_id', String(shopifyOrderId));
    if (precedente) {
        richiesta = precedente.updated_at == null ? richiesta.is('updated_at', null) : richiesta.eq('updated_at', precedente.updated_at);
        const scritto = await richiesta.select('id');
        if (scritto.error) throw scritto.error;
        if (scritto.data?.length !== 1) throw new Error('La scheda è cambiata: ricarica prima di salvare');
    } else {
        const {error} = await richiesta;
        if (error) throw error;
    }
}

// Le azioni del riepilogo acquisti identificano la riga, non solo la categoria.
// Una scheda può contenere più SSD/RAM: il codice atteso resta nel filtro UPDATE
// e un prezzo pagato sopraggiunto impedisce la sostituzione.
function purchaseProperties(value) {
    const cp = typeof value === 'string' ? JSON.parse(value) : value;
    if (cp != null && (typeof cp !== 'object' || Array.isArray(cp))) throw new Error('Proprietà ordine non valide');
    return cp || {};
}

function purchaseSameComponent(row, expected) {
    return (expected.id == null || String(row.id) === String(expected.id)) &&
        row.component_type === expected.type && String(row.ean || '') === String(expected.ean || '') &&
        String(row.supplier || '') === String(expected.supplier || '') &&
        Number(row.quantity || 1) === Number(expected.quantity || 1);
}

const purchaseActive = p => p?.stato === 'ordinato' || p?.stato === 'pagato';
const purchaseForRow = (cp, row) => {
    const p = cp._acquisti_parziali_gestionale?.[row.id];
    return purchaseActive(p) && purchaseSameComponent(row, p) ? p : null;
};

// One compare-and-swap per PC. A partial batch across PCs can be retried safely.
async function dbSavePartialPurchases(shopifyOrderId, entries, foglio) {
    if (!Array.isArray(entries) || !entries.length || ![1,2,3,4].includes(Number(foglio)) ||
        new Set(entries.map(e => String(e.id))).size !== entries.length) throw new Error('Selezione acquisti non valida');
    await dbRecoverCompletedPurchaseIntent(shopifyOrderId);
    const {order, cp} = await dbPurchaseOrder(shopifyOrderId);
    if (Number(order.foglio_di_lavoro || 1) !== Number(foglio)) throw new Error('La scheda è stata spostata: ricarica il riepilogo');
    if (cp._acquisto_confermato_gestionale || cp._modifica_distinta_gestionale)
        throw new Error('Scheda confermata o modifica in corso: ricarica il riepilogo');
    const {data: rows, error} = await supabase.from('processed_order_components')
        .select('id,component_type,ean,supplier,quantity,price').eq('order_id',order.id).or('is_custom.is.null,is_custom.eq.0');
    if (error) throw error;
    const ledger = {...cp._acquisti_parziali_gestionale};
    const now = new Date().toISOString();
    for (const e of entries) {
        const row = e.id == null ? null : (rows || []).find(r => purchaseSameComponent(r,e));
        if (!row || row.price != null) throw new Error('Componente cambiato o già confermato: ricarica la scheda');
        const prior = purchaseForRow(cp,row);
        if (!['ordinato','pagato','annullato'].includes(e.stato) ||
            e.stato === 'pagato' && (typeof e.costo !== 'number' || !Number.isFinite(e.costo) || e.costo < 0))
            throw new Error('Stato o importo netto di acquisto non valido');
        const costo = e.stato === 'pagato' ? Math.round(e.costo * 100) / 100 : null;
        if (prior && prior.stato === e.stato && prior.costo === costo) continue;
        if ((prior && prior.il !== e.precedente) || (!prior && (e.precedente || e.stato === 'annullato')))
            throw new Error('Acquisto già aggiornato: ricarica il riepilogo');
        if (!prior && Object.values(cp._esclusioni_acquisto_gestionale || {}).some(x =>
                (x.escluso || x.excluded) && x.componentId != null &&
                purchaseSameComponent(row,{id:x.componentId,type:x.tipo,ean:x.ean,supplier:x.fornitore,quantity:x.quantita})))
            throw new Error('Componente già escluso dagli acquisti');
        ledger[row.id] = {...prior, id:row.id, type:row.component_type, ean:row.ean, supplier:row.supplier,
            quantity:Number(row.quantity || 1), stato:e.stato, costo, il:now, ordinato_il:prior?.ordinato_il || now,
            pagato_il:e.stato === 'pagato' ? now : null, canale:prior?.canale || String(e.canale || row.supplier || '').slice(0,150),
            riferimento:String(e.riferimento || prior?.riferimento || '').slice(0,150)};
    }
    const next = {...cp, _acquisti_parziali_gestionale:ledger};
    let q = supabase.from('processed_orders').update({custom_properties:next,updated_at:purchaseWriteTime(order.updated_at)})
        .eq('id',order.id);
    q = order.updated_at == null ? q.is('updated_at',null) : q.eq('updated_at',order.updated_at);
    const saved = await q.select('id');
    if (saved.error) throw saved.error;
    if (saved.data?.length !== 1) throw new Error('La scheda è cambiata: ricarica prima di confermare');
    return next;
}

async function dbPurchaseOrder(shopifyOrderId) {
    const { data, error } = await supabase.from('processed_orders')
        .select('id,stato,custom_properties,updated_at,foglio_di_lavoro').eq('shopify_order_id', String(shopifyOrderId)).single();
    if (error) throw error;
    if (!data || data.stato === 'finalizzati') throw new Error('Ordine finalizzato o non trovato: storico protetto');
    return { order: data, cp: purchaseProperties(data.custom_properties) };
}

// The parent intent serializes cooperating component writers with purchase snapshots.
// It persists across an uncertain response; elapsed time never unlocks a stalled write.
function purchaseWriteTime(previous) {
    const parsed=Date.parse(previous || '');
    return new Date(Math.max(Date.now(),Number.isFinite(parsed)?parsed+1:0)).toISOString();
}

async function dbSaveManualSale(shopifyOrderId, {totale, totaleAtteso}) {
    if (!String(shopifyOrderId).startsWith('MANUAL_')) throw new Error('Il totale si può modificare solo per gli ordini manuali');
    const centesimi = Math.round(totale * 100);
    if (!Number.isFinite(totale) || totale < 0 || !Number.isSafeInteger(centesimi))
        throw new Error('Inserisci un totale di vendita valido');
    const {order, cp} = await dbPurchaseOrder(shopifyOrderId);
    if (cp._modifica_distinta_gestionale) throw new Error('Modifica distinta in corso. Riprova tra poco');
    const precedente = cp._vendita_manuale_gestionale;
    const totaleSalvato = Number.isFinite(precedente?.totale) && precedente.totale >= 0 ? precedente.totale : null;
    if (totaleSalvato === centesimi / 100) return cp;
    if (totaleSalvato !== totaleAtteso) throw new Error('Il totale è cambiato. Ricarica la scheda prima di modificarlo');
    const aggiornato = purchaseWriteTime(order.updated_at);
    const next = {...cp, _vendita_manuale_gestionale:{totale:centesimi / 100, il:precedente?.il || aggiornato}};
    let update = supabase.from('processed_orders').update({custom_properties:next, updated_at:aggiornato}).eq('id',order.id)
        .is('custom_properties->>_modifica_distinta_gestionale',null);
    update = order.stato == null ? update.is('stato',null) : update.eq('stato',order.stato);
    update = order.updated_at == null ? update.is('updated_at',null) : update.eq('updated_at',order.updated_at);
    const saved = await update.select('id');
    if (saved.error) throw saved.error;
    if (saved.data?.length !== 1) throw new Error('La scheda è cambiata. Ricaricala prima di salvare il totale');
    return next;
}

async function dbAcquireLegacyPurchaseIntent(shopifyOrderId, order, cp, intent) {
    if(cp._acquisto_confermato_gestionale || order.stato==='finalizzati')
        throw new Error('Acquisto o ordine finalizzato: storico protetto');
    if(cp._modifica_distinta_gestionale)throw new Error('Altra modifica in corso: riprova la stessa operazione');
    const next={...cp,_modifica_distinta_gestionale:intent};
    let q=supabase.from('processed_orders').update({custom_properties:next,updated_at:purchaseWriteTime(order.updated_at)}).eq('id',order.id)
        .is('custom_properties->>_modifica_distinta_gestionale',null)
        .is('custom_properties->>_acquisto_confermato_gestionale',null);
    q=order.updated_at==null?q.is('updated_at',null):q.eq('updated_at',order.updated_at);
    q=order.stato==null?q.is('stato',null):q.eq('stato',order.stato);
    const saved=await q.select('id');
    if(saved.error)throw saved.error;
    if(saved.data?.length!==1)throw new Error('La scheda è cambiata o l’acquisto è stato confermato: ricarica prima di salvare');
    return intent;
}
function legacyPriceEqual(a,b) {return a==null || a==='' ? b==null || b==='' : b!=null && Number(a)===Number(b);}
function legacyIntentIdentity(row,e) {
    return !!row && String(row.id)===String(e.id) && row.component_type===e.type &&
        String(row.ean || '')===String(e.ean || '') && String(row.supplier || '')===String(e.supplier || '') &&
        Number(row.quantity || 1)===Number(e.quantity || 1);
}
async function dbInspectLegacyPurchaseIntent(order,intent) {
    const result=await supabase.from('processed_order_components')
        .select('id,component_type,ean,product_name,supplier,quantity,price').eq('order_id',order.id).or('is_custom.is.null,is_custom.eq.0');
    if(result.error)throw result.error;
    const rows=result.data || [];
    if(intent.kind==='legacy_prices'){
        const complete=(intent.entries || []).length>0 && intent.entries.every(e=>{
            const row=rows.find(r=>String(r.id)===String(e.expected.id));
            return legacyIntentIdentity(row,e.expected) && legacyPriceEqual(row.price,e.price);
        });
        return {complete,rows,result:(intent.entries || []).length};
    }
    const d=intent.desired;
    const matching=rows.filter(row=>row.component_type===intent.type &&
        (intent.operation==='insert' || String(row.id)===String(intent.expected?.id)) &&
        String(row.ean || '')===String(d?.ean || '') && String(row.supplier || '')===String(d?.supplier || '') &&
        Number(row.quantity || 1)===Number(d?.quantity || 1) && String(row.product_name || '')===String(d?.name || '') && row.price==null);
    return {complete:matching.length===1,rows,result:intent.operation};
}
async function dbReleasePurchaseIntent(shopifyOrderId, token, completed = false) {
    const {order,cp}=await dbPurchaseOrder(shopifyOrderId);
    if (cp._modifica_distinta_gestionale?.token !== token) throw new Error('Stato sostituzione cambiato: ricarica la scheda');
    const next={...cp};delete next._modifica_distinta_gestionale;
    const intent = cp._modifica_distinta_gestionale;
    if (completed && intent.costoOrdine) {
        const {chiave, unitario} = intent.costoOrdine;
        next._costi_netti_gestionale = {...cp._costi_netti_gestionale, [chiave]: {
            unitario, ambito:'ordine', alias:[chiave], il:new Date().toISOString()
        }};
    }
    if (completed && intent.registrazione) {
        const p = intent.registrazione, r = intent.replacement, now = new Date().toISOString();
        const prior = cp._acquisti_parziali_gestionale?.[intent.componentId];
        next._acquisti_parziali_gestionale = {...cp._acquisti_parziali_gestionale, [intent.componentId]: {
            id:intent.componentId, type:intent.expected.type, ean:r.ean, supplier:r.supplier, quantity:r.quantity,
            stato:p.stato, costo:p.stato === 'pagato' ? p.costo : null, costo_previsto:p.costo,
            il:now, ordinato_il:prior?.ordinato_il || now, pagato_il:p.stato === 'pagato' ? now : null,
            canale:p.canale, riferimento:p.riferimento, operazione:intent.key,
            sostituito:{...intent.expected, name:intent.originalName, registrazione:prior || null}
        }};
    }
    let q=supabase.from('processed_orders').update({custom_properties:next,updated_at:purchaseWriteTime(order.updated_at)}).eq('id',order.id)
        .eq('custom_properties->_modifica_distinta_gestionale->>token',token);
    q=order.updated_at==null?q.is('updated_at',null):q.eq('updated_at',order.updated_at);
    const saved=await q.select('id');
    if(saved.error)throw saved.error;
    if(saved.data?.length!==1)throw new Error('Sostituzione salvata: riprova la stessa modifica per completare la conferma');
    return next;
}

async function dbRecoverCompletedPurchaseIntent(shopifyOrderId) {
    const {order,cp}=await dbPurchaseOrder(shopifyOrderId);
    const intent=cp._modifica_distinta_gestionale;
    if(!intent)return;
    if(['legacy_component','legacy_prices'].includes(intent.kind)){
        const checked=await dbInspectLegacyPurchaseIntent(order,intent);
        if(checked.complete){
            const properties=await dbReleasePurchaseIntent(shopifyOrderId,intent.token);
            return {key:intent.key,legacyResult:checked.result,customProperties:properties};
        }
        return;
    }
    const r=intent.replacement;
    if(!r)return; // Un vecchio intento incompleto resta protetto, non indovinato.
    const read=await supabase.from('processed_order_components').select('id,component_type,ean,supplier,quantity,product_name,price')
        .eq('order_id',order.id).eq('id',intent.componentId).or('is_custom.is.null,is_custom.eq.0');
    if(read.error)throw read.error;
    const row=read.data?.[0];
    if(row&&row.component_type===intent.expected.type&&row.ean===r.ean&&row.supplier===r.supplier&&
        Number(row.quantity||1)===Number(r.quantity)&&row.product_name===r.name&&row.price==null){
        const properties=await dbReleasePurchaseIntent(shopifyOrderId,intent.token,true);
        return {key:intent.key,component:{id:row.id,type:row.component_type,ean:row.ean,name:row.product_name,
            supplier:row.supplier,quantity:row.quantity||1,price:row.price},customProperties:properties};
    }
}

async function dbReplacePurchaseComponent(shopifyOrderId, plan) {
    const e = plan?.expected, r = plan?.replacement;
    if (!e?.type || !e.ean || !r?.ean || !r.name || !r.supplier ||
        !Number.isInteger(Number(e.quantity || 1)) || Number(e.quantity || 1) < 1 ||
        !Number.isInteger(Number(r.quantity || e.quantity || 1)) || Number(r.quantity || e.quantity || 1) < 1)
        throw new Error('Sostituzione non valida: controlla componente e quantità');
    const receipt = plan.registrazione;
    if (receipt && (plan.source !== 'registro_acquisti' || e.id == null || ![1,2,3,4].includes(Number(plan.foglio)) ||
        !['ordinato','pagato'].includes(receipt.stato) || typeof receipt.costo !== 'number' ||
        !Number.isFinite(receipt.costo) || receipt.costo < 0 || Number(r.quantity || 1) !== Number(e.quantity || 1)))
        throw new Error('Sostituzione acquisto non valida: controlla stato, costo e scrivania');
    if (plan.source === 'registro_acquisti' && !receipt) throw new Error('Registrazione acquisto mancante');
    const registrazione = receipt ? {...receipt, costo:Math.round(receipt.costo * 100) / 100,
        canale:String(receipt.canale || r.supplier).slice(0,150), riferimento:String(receipt.riferimento || '').slice(0,150)} : null;
    const costo = plan.costoOrdine;
    if (costo != null) {
        const codice = String(r.ean).toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+/, '');
        const suffisso = `|${codice}|${String(r.supplier).toUpperCase().trim()}`;
        if (plan.source !== 'manuale' || e.id == null || ![1,2,3,4].includes(Number(plan.foglio)) ||
            !Number.isFinite(costo.unitario) || costo.unitario < 0 || !codice ||
            typeof costo.chiave !== 'string' || costo.chiave.split('|').length !== 3 || !costo.chiave.endsWith(suffisso) ||
            Number(r.quantity || e.quantity || 1) !== Number(e.quantity || 1))
            throw new Error('Costo non valido per la distinta selezionata');
    }
    const costoOrdine = costo == null ? null : {chiave:costo.chiave, unitario:Math.round(costo.unitario * 100) / 100};
    const identity = [e.id??null,e.type,e.ean,e.supplier||'',Number(e.quantity||1),r.ean,r.supplier,Number(r.quantity||e.quantity||1),r.name,plan.source||'buyer_desk'];
    if (registrazione) identity.push(Number(plan.foglio),registrazione);
    if (costoOrdine) identity.push(Number(plan.foglio),costoOrdine);
    const intentKey=JSON.stringify(identity);
    const recovered=await dbRecoverCompletedPurchaseIntent(shopifyOrderId);
    if(recovered?.key===intentKey)return {component:recovered.component,customProperties:recovered.customProperties};
    const { order, cp } = await dbPurchaseOrder(shopifyOrderId);
    if (cp._acquisto_confermato_gestionale) throw new Error('Acquisto confermato: distinta e costi protetti');
    if (plan.foglio != null && Number(order.foglio_di_lavoro || 1) !== Number(plan.foglio))
        throw new Error('La scheda è stata spostata: ricalcola il riepilogo');
    let intent=cp._modifica_distinta_gestionale;
    if(intent&&intent.key!==intentKey)throw new Error('Altra sostituzione in corso: completa o riprova prima la modifica precedente');
    const read = await supabase.from('processed_order_components')
        .select('id,component_type,ean,product_name,supplier,quantity,price').eq('order_id', order.id)
        .eq('component_type', e.type).or('is_custom.is.null,is_custom.eq.0');
    if (read.error) throw read.error;
    const alreadyRegistered = cp._acquisti_parziali_gestionale?.[e.id];
    if (receipt && alreadyRegistered?.operazione === intentKey) {
        const row = (read.data || []).find(c => String(c.id) === String(e.id) && c.ean === r.ean &&
            c.supplier === r.supplier && c.product_name === r.name && Number(c.quantity || 1) === Number(r.quantity || 1) && c.price == null);
        if (row) return {component:{id:row.id,type:row.component_type,ean:row.ean,name:row.product_name,
            supplier:row.supplier,quantity:row.quantity || 1,price:row.price},customProperties:cp};
    }
    const matches = (read.data || []).filter(row => purchaseSameComponent(row, e));
    // Una richiesta interrotta può essere ripresa con la stessa identità. Non
    // scade automaticamente: una risposta lenta non può scrivere sotto uno
    // snapshot d'acquisto confermato nel frattempo.
    if(intent){
        const already=(read.data||[]).find(c=>String(c.id)===String(intent.componentId)&&c.component_type===e.type&&
            c.ean===String(r.ean)&&c.supplier===String(r.supplier)&&c.product_name===String(r.name)&&
            Number(c.quantity||1)===Number(r.quantity||e.quantity||1)&&c.price==null);
        if(already){
            const properties=await dbReleasePurchaseIntent(shopifyOrderId,intent.token,true);
            return {component:{id:already.id,type:already.component_type,ean:already.ean,name:already.product_name,supplier:already.supplier,quantity:already.quantity||1,price:already.price},customProperties:properties};
        }
    }
    if (matches.length !== 1) throw new Error('Il componente è cambiato o ambiguo: ricarica prima di sostituire');
    const old = matches[0];
    const prior = purchaseForRow(cp,old);
    if (old.price != null || prior && (!receipt || prior.stato !== 'ordinato' || prior.il !== receipt.precedente))
        throw new Error('Pezzo già ordinato o pagato: componente protetto');
    if (receipt && !prior && receipt.precedente) throw new Error('Acquisto cambiato: ricarica il registro');
    const esclusione = (['allocation_plan','manuale'].includes(plan.source) || receipt) && cp._esclusioni_acquisto_gestionale?.[plan.chiaveAcquisto];
    const soloCosto = costoOrdine && old.ean === r.ean && old.supplier === r.supplier && old.product_name === r.name;
    if (!soloCosto && (esclusione?.escluso || esclusione?.excluded) && !esclusione.personalizzato && esclusione.componentId != null &&
        purchaseSameComponent(old, {id:esclusione.componentId,type:esclusione.tipo,ean:esclusione.ean,
            supplier:esclusione.fornitore,quantity:esclusione.quantita}))
        throw new Error('Componente escluso dagli acquisti: ricalcola il riepilogo');
    // Secondo controllo dopo la lettura dei componenti: non usare una scheda
    // diventata finalizzata o confermata mentre il Buyer Desk era aperto.
    const fresh = await dbPurchaseOrder(shopifyOrderId);
    if (fresh.cp._acquisto_confermato_gestionale || fresh.order.updated_at !== order.updated_at)
        throw new Error('La scheda è cambiata: ricarica prima di sostituire');
    // La scelta intenzionale sopravvive ai ricalcoli basati sulle proprietà
    // Shopify originali. È valida soltanto se coincide con la riga effettiva:
    // se il successivo UPDATE perde il confronto, il backend ignora l'intento.
    let customProperties={...cp};
    if (plan.source !== 'allocation_plan') {
        const key = JSON.stringify([old.id,String(r.ean),String(r.supplier),Number(r.quantity || e.quantity || 1)]);
        customProperties = { ...cp, _scelte_acquisto_gestionale: { ...(cp._scelte_acquisto_gestionale || {}), [key]: {
            tipo:e.type, ean:String(r.ean), fornitore:String(r.supplier), componentId:old.id,
            quantita:Number(r.quantity || e.quantity || 1), descrizione:String(r.name), fonte:plan.source || 'buyer_desk',
            esplicita:true, il:new Date().toISOString()
        } } };
    }
    if(!intent){
        intent={key:intentKey,token:`${Date.now()}-${Math.random().toString(36).slice(2)}`,componentId:old.id,
            expected:{...e},replacement:{ean:String(r.ean),supplier:String(r.supplier),name:String(r.name),quantity:Number(r.quantity||e.quantity||1)},
            source:plan.source||'buyer_desk',il:new Date().toISOString()};
        if (registrazione) { intent.registrazione=registrazione; intent.originalName=old.product_name; }
        if (costoOrdine) intent.costoOrdine=costoOrdine;
        customProperties._modifica_distinta_gestionale=intent;
        let metadata = supabase.from('processed_orders').update({custom_properties:customProperties,updated_at:purchaseWriteTime(order.updated_at)}).eq('id',order.id)
            .is('custom_properties->>_modifica_distinta_gestionale',null)
            .is('custom_properties->>_acquisto_confermato_gestionale',null);
        metadata = order.stato==null?metadata.is('stato',null):metadata.eq('stato',order.stato);
        metadata = order.updated_at == null ? metadata.is('updated_at',null) : metadata.eq('updated_at',order.updated_at);
        const saved = await metadata.select('id');
        if (saved.error) throw saved.error;
        if (saved.data?.length !== 1) throw new Error('La scheda è cambiata: ricarica prima di sostituire');
    }
    let update = supabase.from('processed_order_components').update({ ean: String(r.ean),
        product_name: String(r.name), supplier: String(r.supplier), quantity: Number(r.quantity || e.quantity || 1) })
        .eq('id', old.id).eq('order_id', order.id).eq('component_type', old.component_type).is('price', null)
        .or('is_custom.is.null,is_custom.eq.0');
    for (const field of ['ean','supplier','quantity'])
        update = old[field] == null ? update.is(field, null) : update.eq(field, old[field]);
    const written = await update.select('id,component_type,ean,product_name,supplier,quantity,price');
    if (written.error) throw written.error;
    if (written.data?.length !== 1) {
        await dbReleasePurchaseIntent(shopifyOrderId,intent.token);
        throw new Error('Componente cambiato durante la conferma: ricarica');
    }
    const c = written.data[0];
    customProperties=await dbReleasePurchaseIntent(shopifyOrderId,intent.token,true);
    return { component: { id:c.id, type:c.component_type, ean:c.ean, name:c.product_name,
        supplier:c.supplier, quantity:Number(c.quantity || 1), price:c.price }, customProperties };
}

// Esclusione reversibile dalla lista DA ORDINARE. Non scrive mai sui componenti,
// sui prezzi pagati o sul magazzino. CAS delle proprietà evita di perdere altre
// esclusioni o aggiornamenti salvati contemporaneamente da un altro operatore.
async function dbSetProcurementExclusion(shopifyOrderId, voce) {
    if (!voce?.key || typeof voce.key !== 'string' || voce.key.length > 1000 ||
        !voce.tipo || !voce.ean || typeof voce.excluded !== 'boolean' ||
        !Number.isInteger(Number(voce.quantita)) || Number(voce.quantita) < 1 ||
        !Number.isInteger(Number(voce.foglio)) || Number(voce.foglio) < 1 || Number(voce.foglio) > 4)
        throw new Error('Esclusione acquisto non valida');
    const { order, cp } = await dbPurchaseOrder(shopifyOrderId);
    if (Number(order.foglio_di_lavoro || 1) !== Number(voce.foglio))
        throw new Error('La scheda è stata spostata: ricarica il riepilogo');
    const entries = { ...(cp._esclusioni_acquisto_gestionale || {}) };
    if (voce.excluded && !voce.personalizzato) {
        const read = await supabase.from('processed_order_components')
            .select('id,component_type,ean,supplier,quantity').eq('order_id', order.id)
            .eq('component_type', voce.tipo).or('is_custom.is.null,is_custom.eq.0');
        if (read.error) throw read.error;
        const matches = (read.data || []).filter(row => purchaseSameComponent(row, {
            id:voce.componentId, type:voce.tipo, ean:voce.ean, supplier:voce.fornitore, quantity:voce.quantita }));
        if (matches.length !== 1) throw new Error('Il componente è cambiato o ambiguo: ricarica il riepilogo');
        voce = {...voce,componentId:matches[0].id};
    }
    if (voce.excluded) {
        entries[voce.key] = { tipo:voce.tipo, ean:voce.ean, fornitore:voce.fornitore || '',
            componentId:voce.componentId ?? null, quantita:Number(voce.quantita), foglio:Number(voce.foglio),
            ...(voce.personalizzato ? {personalizzato:true} : {}), escluso:true, il:new Date().toISOString() };
    } else {
        if (!Object.hasOwn(entries, voce.key)) throw new Error('Esclusione già cambiata: ricarica il riepilogo');
        delete entries[voce.key];
    }
    const next = { ...cp, _esclusioni_acquisto_gestionale: entries };
    let update = supabase.from('processed_orders').update({custom_properties:next, updated_at:new Date().toISOString()}).eq('id', order.id);
    update = order.updated_at == null ? update.is('updated_at', null) : update.eq('updated_at', order.updated_at);
    const written = await update.select('id');
    if (written.error) throw written.error;
    if (written.data?.length !== 1) throw new Error('La scheda è cambiata: ricarica prima di aggiornare la lista acquisti');
    return next;
}

// PATCH: aggiorna o inserisce UN singolo componente (per type)
// Replica del PATCH del PHP api-processed-orders.php
async function dbUpsertSingleComponent(shopifyOrderId, componentType, ean, productName, supplier) {
    const desired={ean:ean || null,name:productName || null,supplier:supplier || null};
    const key=JSON.stringify(['legacy_component',componentType,desired.ean,desired.name,desired.supplier]);
    const recovered=await dbRecoverCompletedPurchaseIntent(shopifyOrderId);
    if(recovered?.key===key)return recovered.legacyResult;
    const {order,cp}=await dbPurchaseOrder(shopifyOrderId);
    if(cp._acquisto_confermato_gestionale)throw new Error('Acquisto confermato: distinta e costi protetti');
    let intent=cp._modifica_distinta_gestionale;
    if(intent && (intent.key!==key || intent.kind!=='legacy_component'))throw new Error('Altra modifica in corso: completa o riprova la stessa operazione');
    const resumed=!!intent;
    if(!intent){
        const read=await supabase.from('processed_order_components').select('id,ean,product_name,supplier,quantity,price')
            .eq('order_id',order.id).eq('component_type',componentType).or('is_custom.is.null,is_custom.eq.0').maybeSingle();
        if(read.error)throw read.error;
        const old=read.data;
        if(old?.price!=null || old && purchaseForRow(cp,{...old,component_type:componentType}))throw new Error('Pezzo ordinato o pagato: componente protetto');
        intent={kind:'legacy_component',key,token:`${Date.now()}-${Math.random().toString(36).slice(2)}`,type:componentType,
            operation:old?'update':'insert',desired:{...desired,quantity:old?.quantity || 1},
            expected:old?{id:old.id,type:componentType,ean:old.ean,supplier:old.supplier,quantity:old.quantity,price:old.price}:null,
            il:new Date().toISOString()};
        await dbAcquireLegacyPurchaseIntent(shopifyOrderId,order,cp,intent);
    }
    if(intent.operation==='insert'){
        // Never issue a second INSERT while the first response is uncertain.
        // A later retry first recovers a completed insert by its exact identity.
        if(resumed)throw new Error('Inserimento in verifica: riprova la stessa operazione per controllarne il completamento');
        const result=await supabase.from('processed_order_components').insert({order_id:order.id,component_type:intent.type,
            ean:intent.desired.ean,product_name:intent.desired.name,supplier:intent.desired.supplier,quantity:intent.desired.quantity,is_custom:0})
            .select('id');
        if(result.error)throw result.error;
        if(result.data?.length!==1)throw new Error('Inserimento non verificato: riprova la stessa operazione');
    }else{
        const e=intent.expected;
        let update=supabase.from('processed_order_components').update({ean:intent.desired.ean,product_name:intent.desired.name,
            supplier:intent.desired.supplier}).eq('id',e.id).eq('order_id',order.id).eq('component_type',e.type).is('price',null)
            .or('is_custom.is.null,is_custom.eq.0');
        for(const field of ['ean','supplier','quantity'])update=e[field]==null?update.is(field,null):update.eq(field,e[field]);
        const written=await update.select('id');
        if(written.error)throw written.error;
        if(written.data?.length!==1){
            const completed=await dbRecoverCompletedPurchaseIntent(shopifyOrderId);
            if(completed?.key===key)return completed.legacyResult;
            await dbReleasePurchaseIntent(shopifyOrderId,intent.token);
            throw new Error('Il componente è cambiato: ricarica prima di salvare');
        }
    }
    const checked=await dbInspectLegacyPurchaseIntent(order,intent);
    if(!checked.complete)throw new Error('Salvataggio da verificare: riprova la stessa operazione');
    await dbReleasePurchaseIntent(shopifyOrderId,intent.token);
    return intent.operation;
}

// Legacy prices retain exact row identity and hold the parent intent throughout
// the entire batch. A retry may finish a partial batch; it cannot change a newly
// substituted component or write underneath a confirmed purchase snapshot.
async function dbSetComponentPrices(shopifyOrderId, prezzi) {
    const requested=(prezzi || []).filter(p=>p?.type).map(p=>({type:p.type,ean:p.ean || '',price:p.price===null || p.price===undefined || p.price==='' ? null : Math.round(Number(p.price)*100)/100}))
        .filter(p=>p.price===null || Number.isFinite(p.price));
    const key=JSON.stringify(['legacy_prices',requested.map(p=>[p.type,p.ean,p.price]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))]);
    const recovered=await dbRecoverCompletedPurchaseIntent(shopifyOrderId);
    if(recovered?.key===key)return recovered.legacyResult;
    const {order,cp}=await dbPurchaseOrder(shopifyOrderId);
    if(cp._acquisto_confermato_gestionale)throw new Error('Acquisto o ordine finalizzato: storico protetto');
    let intent=cp._modifica_distinta_gestionale;
    if(intent && (intent.key!==key || intent.kind!=='legacy_prices'))throw new Error('Altra modifica in corso: completa o riprova la stessa operazione prima di confermare i prezzi');
    if(!intent){
        const read=await supabase.from('processed_order_components').select('id,component_type,ean,supplier,quantity,price')
            .eq('order_id',order.id).or('is_custom.is.null,is_custom.eq.0');
        if(read.error)throw read.error;
        const selected=new Map();
        for(const p of requested){
            const rows=(read.data || []).filter(c=>c.component_type===p.type && (!p.ean || String(c.ean)===String(p.ean)));
            if(!rows.length || !p.ean && rows.length!==1)throw new Error('Il componente del costo è cambiato o ambiguo: ricarica la scheda');
            for(const row of rows){
                if(purchaseForRow(cp,row)) throw new Error('Pezzo ordinato o pagato: usa lo storico acquisti');
                const prior=selected.get(row.id);
                if(prior && !legacyPriceEqual(prior.price,p.price))throw new Error('Prezzi discordanti per lo stesso componente: correggi la richiesta');
                selected.set(row.id,{expected:{id:row.id,type:row.component_type,ean:row.ean,supplier:row.supplier,quantity:row.quantity,price:row.price},price:p.price});
            }
        }
        if(!selected.size)return 0;
        intent={kind:'legacy_prices',key,token:`${Date.now()}-${Math.random().toString(36).slice(2)}`,entries:[...selected.values()],il:new Date().toISOString()};
        await dbAcquireLegacyPurchaseIntent(shopifyOrderId,order,cp,intent);
    }
    const checked=await dbInspectLegacyPurchaseIntent(order,intent);
    for(const item of intent.entries){
        const e=item.expected,row=checked.rows.find(c=>String(c.id)===String(e.id));
        if(!legacyIntentIdentity(row,e))throw new Error('Il componente del costo è cambiato: ricarica e verifica la scheda');
        if(legacyPriceEqual(row.price,item.price))continue;
        let update=supabase.from('processed_order_components').update({price:item.price}).eq('id',e.id).eq('order_id',order.id)
            .eq('component_type',e.type).or('is_custom.is.null,is_custom.eq.0');
        for(const field of ['ean','supplier','quantity','price'])update=e[field]==null?update.is(field,null):update.eq(field,e[field]);
        const written=await update.select('id');
        if(written.error)throw written.error;
        if(written.data?.length!==1)throw new Error('Il componente o il prezzo è cambiato: ricarica prima di confermare il costo');
    }
    const completed=await dbRecoverCompletedPurchaseIntent(shopifyOrderId);
    if(completed?.key!==key)throw new Error('Conferma dei prezzi da verificare: riprova la stessa operazione');
    return intent.entries.length;
}

async function dbDeleteProcessedOrder(shopifyOrderId) {
    // Le righe in processed_order_components hanno ON DELETE CASCADE? Per sicurezza cancello a mano:
    const { data: orderRow } = await supabase
        .from('processed_orders').select('id')
        .eq('shopify_order_id', String(shopifyOrderId)).maybeSingle();
    if (orderRow) {
        await supabase.from('processed_order_components').delete().eq('order_id', orderRow.id);
    }
    const { error } = await supabase.from('processed_orders')
        .delete().eq('shopify_order_id', String(shopifyOrderId));
    if (error) throw error;
}

// ============================================================
// CUSTOM ITEMS PER ORDINE
// (voci aggiuntive a specifici ordini, salvate con is_custom=1)
// Replica fedele di processed_orders_service/api-custom-items.php
// ============================================================
async function dbGetCustomItemsByOrder(shopifyOrderId) {
    const { data: orderRow, error: orderError } = await supabase
        .from('processed_orders').select('id')
        .eq('shopify_order_id', String(shopifyOrderId)).maybeSingle();
    if (orderError) throw orderError;
    if (!orderRow) return [];
    const { data, error } = await supabase
        .from('processed_order_components')
        .select('id, component_type, product_name, supplier, ean, price, quantity')
        .eq('order_id', orderRow.id)
        .eq('is_custom', 1)
        .order('id', { ascending: true });
    if (error) throw error;
    return (data || []).map(it => ({
        id: it.id,
        name: it.component_type,
        value: it.product_name,
        supplier: it.supplier || '',
        ean: it.ean || '',
        price: it.price,
        quantity: it.quantity || 1
    }));
}

async function dbSaveCustomItemsForOrder(shopifyOrderId, customItems) {
    if (!Array.isArray(customItems)) customItems = [];
    if (customItems.length > 5) customItems = customItems.slice(0, 5);

    // Upsert "stub" dell'ordine se non esiste
    const { data: existing } = await supabase
        .from('processed_orders').select('id')
        .eq('shopify_order_id', String(shopifyOrderId)).maybeSingle();
    let internalId;
    if (existing) {
        internalId = existing.id;
    } else {
        const { data: created, error } = await supabase
            .from('processed_orders')
            .insert({ shopify_order_id: String(shopifyOrderId), stato: 'elaborati', foglio_di_lavoro: 1 })
            .select('id').single();
        if (error) throw error;
        internalId = created.id;
    }

    // Cancello i custom esistenti e re-inserisco
    await supabase.from('processed_order_components')
        .delete().eq('order_id', internalId).eq('is_custom', 1);

    if (customItems.length > 0) {
        const rows = customItems.map(it => ({
            order_id: internalId,
            component_type: it.name || '',
            product_name: it.value || '',
            supplier: it.supplier || '',
            ean: it.ean || '',
            quantity: 1,
            is_custom: 1
        }));
        const { error } = await supabase.from('processed_order_components').insert(rows);
        if (error) throw error;
    }
    return true;
}

async function dbDeleteCustomItemsForOrder(shopifyOrderId) {
    const { data: orderRow } = await supabase
        .from('processed_orders').select('id')
        .eq('shopify_order_id', String(shopifyOrderId)).maybeSingle();
    if (!orderRow) return 0;
    const { error, count } = await supabase
        .from('processed_order_components')
        .delete({ count: 'exact' })
        .eq('order_id', orderRow.id).eq('is_custom', 1);
    if (error) throw error;
    return count || 0;
}

// ============================================================
// ARTICOLI AGGIUNTI (catalogo riutilizzabile)
// Replica di components_service/api-custom-items.php
// ============================================================
async function dbSearchArticoliAggiunti(search, type) {
    let query = supabase.from('articoli_aggiunti').select('*');
    if (search) query = query.or(`nome.ilike.%${search}%,ean.ilike.%${search}%`);
    if (type) query = query.eq('categoria', type);
    const { data, error } = await query.order('created_at', { ascending: false }).limit(100);
    if (error) return [];
    return data || [];
}

async function dbInsertArticoloAggiunto(nome, ean, categoria, fornitore, prezzo) {
    if (!nome) throw new Error('Nome obbligatorio');
    if (!ean) throw new Error('EAN obbligatorio');
    // Check duplicato EAN
    const { data: dup } = await supabase
        .from('articoli_aggiunti').select('id').eq('ean', ean).maybeSingle();
    if (dup) throw new Error('EAN già esistente');
    const { data, error } = await supabase
        .from('articoli_aggiunti')
        .insert({ nome, ean, categoria: categoria || null, fornitore: fornitore || null, prezzo: parseFloat(prezzo) || 0, quantita: 999 })
        .select('id').single();
    if (error) throw error;
    return data.id;
}

async function dbDeleteArticoloAggiunto({ id, ean }) {
    let q = supabase.from('articoli_aggiunti').delete({ count: 'exact' });
    if (id) q = q.eq('id', id);
    else if (ean) q = q.eq('ean', ean);
    else throw new Error('ID o EAN richiesto');
    const { error, count } = await q;
    if (error) throw error;
    return count || 0;
}

// ============================================================
// COMPONENTS (ricerca per EAN o testo)
// ============================================================
const commercialCatalog = new Map();
async function dbGetCommercialComponent(tipo, codice, fornitore) {
    const config = {
        CPU:['CPU',true], GPU:['GPU',true], RAM:['RAM',false,'colore_dissipatore'], SSD:['SSD',true],
        HDD:['HDD'], PSU:['Alimentatore',true], MOBO:['Scheda_Madre',true],
        CASE:['Case_PC',true,'colore'], COOLER:['Dissipatore',true,'colore']
    }[tipo];
    if (!/^[A-Z0-9._+\/-]{2,80}$/i.test(codice || '')) return null;
    const [table, scoped, color] = config || [];
    const supplier = String(fornitore || '').trim().toUpperCase();
    const gtin = /^(?:\d{8}|\d{12,14})$/.test(codice) && [...codice].reverse()
        .reduce((sum,digit,index) => sum + Number(digit) * (index % 2 === 0 ? 1 : 3),0) % 10 === 0;
    const key = JSON.stringify([tipo,codice,supplier]);
    if (!commercialCatalog.has(key)) {
        commercialCatalog.set(key, (async () => {
            const M = window.MontaggioExport;
            if (table && (scoped ? supplier || gtin : !/^\d{1,7}$/.test(codice))) {
                let query = supabase.from(table).select(color ? 'nome,' + color : 'nome').eq('ean',codice);
                if (scoped && supplier && !gtin) query = query.eq('fornitore',supplier);
                const {data,error} = await query.limit(16);
                if (error) throw error;
                const labels = new Map((data || []).filter(r=>M?.nomeCommerciale?.(r.nome,codice)).map(r=>[
                    JSON.stringify([r.nome.trim().toUpperCase(),String(r[color] || '').trim().toUpperCase()]),
                    {nome:r.nome,colore:r[color]}
                ]));
                if (labels.size === 1 && data.length < 16) return labels.values().next().value;
            }
            if (!supplier && !gtin) return null;
            let history = supabase.from('processed_order_components')
                .select('product_name').eq('component_type',tipo).eq('ean',codice).not('product_name','is',null);
            if (!gtin) history = history.eq('supplier',supplier);
            const {data,error} = await history.limit(500);
            if (error) throw error;
            const names = new Map((data || []).map(r=>M?.nomeCommerciale?.(r.product_name,codice))
                .filter(Boolean).map(nome=>[nome.toUpperCase(),nome]));
            return names.size === 1 && data.length < 500 ? {nome:names.values().next().value} : null;
        })().catch(() => { commercialCatalog.delete(key); return null; }));
    }
    return commercialCatalog.get(key);
}

async function dbGetComponentByEan(ean, supplier = null) {
    // Skip se l'ean è palesemente non valido (vuoto o troppo "strano")
    if (!ean || typeof ean !== 'string' || ean.trim() === '') return null;
    const eanClean = ean.trim();

    // Normalizza il fornitore: trim + uppercase per fare match consistente
    const supplierNorm = (supplier && typeof supplier === 'string')
        ? supplier.trim().toUpperCase()
        : null;
    const useSupplierFilter = supplierNorm && supplierNorm !== '' && supplierNorm !== 'N/D' && supplierNorm !== '--' && supplierNorm !== 'FORNITORE';

    // 1. Cerca prima in custom_amazon_components
    try {
        let q = supabase.from('custom_amazon_components').select('*').eq('ean', eanClean);
        if (useSupplierFilter) q = q.eq('fornitore', supplierNorm);
        const { data } = await q.limit(1);
        if (data && data.length > 0) return { ...data[0], _table: 'custom_amazon_components' };
    } catch(e) {}

    // 2. Cerca in articoli_aggiunti
    try {
        const { data } = await supabase.from('articoli_aggiunti').select('*').eq('ean', eanClean).limit(1);
        if (data && data.length > 0) return { ...data[0], _table: 'articoli_aggiunti' };
    } catch(e) {}

    // 3. Itera sulle tabelle catalogo MAIUSCOLE
    for (const table of CATALOG_TABLES) {
        try {
            let q = supabase.from(table).select('*').eq('ean', eanClean);
            // Applica il filtro fornitore SOLO sulle tabelle che hanno quella colonna
            if (useSupplierFilter && TABLES_WITH_FORNITORE.has(table)) {
                q = q.eq('fornitore', supplierNorm);
            }
            const { data, error } = await q.limit(1);
            if (error) continue;
            if (data && data.length > 0) return { ...data[0], _table: table };
        } catch(e) {}
    }
    return null;
}

async function dbSearchComponents(searchText, categoria = '') {
    const results = [];
    const tables = categoria && CATALOG_TABLES.includes(categoria) ? [categoria] : CATALOG_TABLES_SEARCH;
    for (const table of tables) {
        try {
            let query = supabase.from(table).select('id, ean, nome, fornitore, prezzo, quantita').gt('quantita', 0);
            if (searchText) query = query.ilike('nome', `%${searchText}%`);
            const { data, error } = await query.limit(10);
            if (error) continue;
            if (data) results.push(...data.map(r => ({ ...r, _table: table })));
        } catch(e) {}
    }
    return results;
}

// ============================================================
// GPO MAPPINGS
// ============================================================
async function dbGetGpoMappings() {
    const { data, error } = await supabase.from('gpo_mapping').select('*');
    if (error) throw error;
    return data || [];
}
async function dbSaveGpoMapping(mappingData) {
    const { data, error } = await supabase.from('gpo_mapping').insert(mappingData).select();
    if (error) throw error;
    return data[0]?.id;
}
async function dbUpdateGpoMapping(id, fields) {
    const { error } = await supabase.from('gpo_mapping').update(fields).eq('id', id);
    if (error) throw error;
}
async function dbDeleteGpoMapping(id) {
    const { error } = await supabase.from('gpo_mapping').delete().eq('id', id);
    if (error) throw error;
}

// ============================================================
// STANDARD CONFIGS
// ============================================================
// v33 (25/09/2026): la distinta base si legge a pagine da 1000 righe.
//      Supabase restituisce al massimo 1000 righe per richiesta: con 2.312 righe
//      in standard_config_components 35 configurazioni risultavano VUOTE (tutte
//      le nuove build Minimal, 13 MSI, i due SETUP, SINNER, MADAME, MIRAGE e il
//      bundle RTX 5070), quindi gli ordini di quelle build non avevano componenti.
//      Inoltre il 20/09 ogni distinta e' stata salvata 4 volte (righe anche
//      mescolate): le copie identiche si contano una volta sola.
//      Nessuna riga viene cancellata dal database.
async function dbFetchAllRows(table, columns = '*', orderBy = 'id') {
    const PAGE_SIZE = 1000;
    const rows = [];
    for (let from = 0; from <= 100000; from += PAGE_SIZE) {
        const { data, error } = await supabase.from(table).select(columns)
            .order(orderBy, { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
        if (error) throw error;
        if (!data || data.length === 0) break;
        rows.push(...data);
        if (data.length < PAGE_SIZE) break;
    }
    return rows;
}

// Distinta salvata N volte (anche con le righe mescolate, come il 20/09):
// ogni riga compare lo stesso numero di volte. Si divide per il massimo comun
// divisore delle occorrenze e si tengono le righe nell'ordine della prima comparsa.
// [A,B,A,B,A,B] -> [A,B]; [A,F,F,A,F,F] -> [A,F,F]; [A,B,B] resta com'e'.
function dbCollapseCopies(list, keyOf) {
    const counts = new Map();
    list.forEach(item => counts.set(keyOf(item), (counts.get(keyOf(item)) || 0) + 1));
    if (counts.size < 2) return list;
    const gcd = (a, b) => (b ? gcd(b, a % b) : a);
    const copies = [...counts.values()].reduce(gcd);
    if (copies < 2) return list;
    const kept = new Map();
    return list.filter(item => {
        const key = keyOf(item);
        const n = kept.get(key) || 0;
        if (n >= counts.get(key) / copies) return false;
        kept.set(key, n + 1);
        return true;
    });
}

async function dbGetConfigs() {
    const { data: configs } = await supabase.from('standard_configs').select('*');
    const components = await dbFetchAllRows('standard_config_components');
    const byConfig = {};
    components.forEach(c => { (byConfig[c.config_id] = byConfig[c.config_id] || []).push(c); });
    const rowKey = c => [c.component_type || '', c.ean_value || '', c.supplier || ''].join('\u0001');
    const result = {};
    if (configs) {
        configs.forEach(cfg => {
            const cfgComponents = dbCollapseCopies(byConfig[cfg.id] || [], rowKey)
                .map(c => ({
                    type: c.component_type || '',
                    value: c.ean_value || '',
                    supplier: c.supplier || ''
                }));
            result[cfg.config_name] = {
                fullName: cfg.full_name || cfg.config_name,
                components: cfgComponents
            };
        });
    }
    return result;
}
async function dbSaveConfig(configName, configData) {
    const { data, error } = await supabase.from('standard_configs')
        .upsert({ config_name: configName, full_name: configData.fullName, updated_at: new Date().toISOString() }, { onConflict: 'config_name' })
        .select();
    if (error) throw error;
    const configId = data[0].id;
    if (configData.components) {
        await supabase.from('standard_config_components').delete().eq('config_id', configId);
        const comps = configData.components
            .filter(c => c && c.type)
            .map(c => ({
                config_id: configId,
                component_type: c.type,
                ean_value: c.value || '',
                supplier: c.supplier || null
            }));
        if (comps.length > 0) await supabase.from('standard_config_components').insert(comps);
    }
}
async function dbDeleteConfig(configName) {
    const { data } = await supabase.from('standard_configs').select('id').eq('config_name', configName).single();
    if (data) {
        await supabase.from('standard_config_components').delete().eq('config_id', data.id);
        await supabase.from('standard_configs').delete().eq('id', data.id);
    }
}

// ============================================================
// ORDER STATUSES
// ============================================================
async function dbGetOrderStatuses() {
    const { data } = await supabase.from('order_statuses').select('*');
    const result = {};
    (data || []).forEach(row => { result[row.shopify_order_id] = row.status; });
    return result;
}
async function dbSaveOrderStatus(orderId, status) {
    const { error } = await supabase.from('order_statuses')
        .upsert({ shopify_order_id: String(orderId), status, updated_at: new Date().toISOString() }, { onConflict: 'shopify_order_id' });
    if (error) throw error;
}

// ============================================================
// OPERATOR ASSIGNMENTS
// ============================================================
async function dbGetOperatorAssignments() {
    const { data } = await supabase.from('operator_assignments').select('*');
    const result = {};
    (data || []).forEach(row => { result[row.shopify_order_id] = row.operator; });
    return result;
}
async function dbSaveOperatorAssignment(orderId, operator) {
    const { error } = await supabase.from('operator_assignments')
        .upsert({ shopify_order_id: String(orderId), operator, updated_at: new Date().toISOString() }, { onConflict: 'shopify_order_id' });
    if (error) throw error;
}
async function dbDeleteOperatorAssignment(orderId) {
    const { error } = await supabase.from('operator_assignments').delete().eq('shopify_order_id', String(orderId));
    if (error) throw error;
}

// ============================================================
// HIDDEN ORDERS
// ============================================================
async function dbGetHiddenOrders() {
    const { data } = await supabase.from('hidden_orders').select('shopify_order_id');
    return (data || []).map(r => r.shopify_order_id);
}
async function dbHideOrder(orderId) {
    await supabase.from('hidden_orders').upsert({ shopify_order_id: String(orderId) }, { onConflict: 'shopify_order_id' });
}
async function dbRestoreHiddenOrder(orderId) {
    await supabase.from('hidden_orders').delete().eq('shopify_order_id', String(orderId));
}

// ============================================================
// ORDERED IDS (Finalizzati)
// ============================================================
async function dbGetOrderedIds() {
    const { data } = await supabase.from('ordered_ids').select('shopify_order_id');
    return (data || []).map(r => r.shopify_order_id);
}
async function dbAddOrderedId(orderId) {
    await supabase.from('ordered_ids').upsert({ shopify_order_id: String(orderId) }, { onConflict: 'shopify_order_id' });
}
async function dbRemoveOrderedId(orderId) {
    await supabase.from('ordered_ids').delete().eq('shopify_order_id', String(orderId));
}

// ============================================================
// MONTHLY COUNTER (gestione robusta: niente errori 406 se manca la riga)
// ============================================================
async function dbGetMonthlyCounter() {
    const now = new Date();
    const monthYear = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    // .maybeSingle() restituisce null se la riga non c'è (no 406)
    const { data } = await supabase.from('monthly_counter')
        .select('counter_value').eq('month_year', monthYear).maybeSingle();
    return data?.counter_value || 0;
}
async function dbIncrementMonthlyCounter(amount = 1) {
    const now = new Date();
    const monthYear = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const current = await dbGetMonthlyCounter();
    const newValue = current + amount;
    await supabase.from('monthly_counter').upsert(
        { month_year: monthYear, counter_value: newValue, last_reset: new Date().toISOString() },
        { onConflict: 'month_year' }
    );
    return newValue;
}

// ============================================================
// INVENTORY
// ============================================================
async function dbGetInventory() {
    const { data } = await supabase.from('warehouse_inventory').select('*');
    return data || [];
}
async function dbSaveInventoryItem(ean, name, quantity) {
    await supabase.from('warehouse_inventory')
        .upsert({ ean, name, quantity, updated_at: new Date().toISOString() }, { onConflict: 'ean' });
}
async function dbDeleteInventoryItem(ean) {
    await supabase.from('warehouse_inventory').delete().eq('ean', ean);
}

// ============================================================
// MESSAGE TEMPLATES
// ============================================================
async function dbGetMessageTemplateConfig() {
    const { data } = await supabase.from('message_template_configs')
        .select('config_json').order('id', { ascending: false }).limit(1);
    if (data && data.length > 0) {
        try { return JSON.parse(data[0].config_json); } catch { return null; }
    }
    return null;
}
async function dbSaveMessageTemplateConfig(config) {
    const { data: existing } = await supabase.from('message_template_configs').select('id').limit(1);
    const json = JSON.stringify(config);
    if (existing && existing.length > 0) {
        await supabase.from('message_template_configs')
            .update({ config_json: json, updated_at: new Date().toISOString() })
            .eq('id', existing[0].id);
    } else {
        await supabase.from('message_template_configs')
            .insert({ id: 1, config_json: json, updated_at: new Date().toISOString() });
    }
}

// ============================================================
// CUSTOM AMAZON COMPONENTS
// ============================================================
async function dbGetCustomAmazonComponents() {
    const { data } = await supabase.from('custom_amazon_components').select('*');
    return data || [];
}
async function dbSaveCustomAmazonComponent(compData) {
    const { data, error } = await supabase.from('custom_amazon_components').insert(compData).select();
    if (error) throw error;
    return data[0]?.id;
}
async function dbUpdateCustomAmazonComponent(id, fields) {
    await supabase.from('custom_amazon_components').update(fields).eq('id', id);
}
async function dbDeleteCustomAmazonComponent(id) {
    await supabase.from('custom_amazon_components').delete().eq('id', id);
}

// ============================================================
// SUPPLIER LOGS
// ============================================================
async function dbGetSupplierLogs() {
    const { data } = await supabase.from('supplier_logs').select('*')
        .order('created_at', { ascending: false }).limit(20);
    return data || [];
}
async function dbSaveSupplierLog(orderIds, supplierData) {
    const { data } = await supabase.from('supplier_logs')
        .insert({ order_count: orderIds.length })
        .select();
    return data?.[0]?.id;
}
async function dbDeleteSupplierLog(id) {
    await supabase.from('supplier_logs').delete().eq('id', id);
}

// ============================================================
// SHOPIFY ORDERS CACHE (DISABILITATA - sempre via Edge Function)
// ============================================================
async function dbSaveShopifyOrders(orders) { return; }
async function dbGetShopifyOrders() { return []; }

// ============================================================
// SHOPIFY API via Edge Function
// ============================================================
async function fetchShopifyOrders(apiKey) {
    const edgeFunctionUrl = 'https://nulkachuhjdzohkzwvly.supabase.co/functions/v1/shopify-proxy';
    const response = await fetch(edgeFunctionUrl);
    if (!response.ok) throw new Error(`Shopify HTTP ${response.status}`);
    const data = await response.json();
    const orders = data.orders || [];
    orders.forEach(order => {
        if (order.line_items) {
            order.line_items.forEach(item => {
                if (item.properties && item.properties.length > 0) {
                    const metafields = {};
                    const skipKeys = ['_gpo_product_group','_gpo_personalize','gpo_field_name','gpo_parent_product_group','_gpo_field_name','_gpo_parent_product_group'];
                    item.properties.forEach(prop => {
                        const name = String(prop.name || '').trim();
                        if (name && !skipKeys.includes(name)) metafields[name] = prop.value || '';
                    });
                    item.custom_properties = metafields;
                }
            });
        }
    });
    return orders;
}

// ============================================================
// EXPORT GLOBALE
// ============================================================
window.SupabaseDB = {
    supabase,
    verifyPassword,
    fetchShopifyOrders,
    // Processed orders
    getProcessedOrders: dbGetProcessedOrders,
    saveProcessedOrder: dbSaveProcessedOrder,
    updateProcessedOrder: dbUpdateProcessedOrder,
    deleteProcessedOrder: dbDeleteProcessedOrder,
    upsertSingleComponent: dbUpsertSingleComponent,
    replacePurchaseComponent: dbReplacePurchaseComponent,
    setProcurementExclusion: dbSetProcurementExclusion,
    reconcileOrderAccessories: dbReconcileOrderAccessories,
    saveOrderCost: dbSaveOrderCost,
    saveManualSale: dbSaveManualSale,
    getProductCostCorrections: dbGetProductCostCorrections,
    getProductReplacements: dbGetProductReplacements,
    saveProductReplacement: dbSaveProductReplacement,
    confirmOrderPurchase: dbConfirmOrderPurchase,
    savePartialPurchases: dbSavePartialPurchases,
    setComponentPrices: dbSetComponentPrices,
    // Custom items per ordine
    getCustomItemsByOrder: dbGetCustomItemsByOrder,
    saveCustomItemsForOrder: dbSaveCustomItemsForOrder,
    deleteCustomItemsForOrder: dbDeleteCustomItemsForOrder,
    // Articoli aggiunti (catalogo)
    searchArticoliAggiunti: dbSearchArticoliAggiunti,
    insertArticoloAggiunto: dbInsertArticoloAggiunto,
    deleteArticoloAggiunto: dbDeleteArticoloAggiunto,
    // Components
    getComponentByEan: dbGetComponentByEan,
    getCommercialComponent: dbGetCommercialComponent,
    searchComponents: dbSearchComponents,
    // GPO
    getGpoMappings: dbGetGpoMappings,
    saveGpoMapping: dbSaveGpoMapping,
    updateGpoMapping: dbUpdateGpoMapping,
    deleteGpoMapping: dbDeleteGpoMapping,
    // Configs
    getConfigs: dbGetConfigs,
    saveConfig: dbSaveConfig,
    deleteConfig: dbDeleteConfig,
    // Statuses
    getOrderStatuses: dbGetOrderStatuses,
    saveOrderStatus: dbSaveOrderStatus,
    // Operators
    getOperatorAssignments: dbGetOperatorAssignments,
    saveOperatorAssignment: dbSaveOperatorAssignment,
    deleteOperatorAssignment: dbDeleteOperatorAssignment,
    // Hidden
    getHiddenOrders: dbGetHiddenOrders,
    hideOrder: dbHideOrder,
    restoreHiddenOrder: dbRestoreHiddenOrder,
    // Ordered
    getOrderedIds: dbGetOrderedIds,
    addOrderedId: dbAddOrderedId,
    removeOrderedId: dbRemoveOrderedId,
    // Counter
    getMonthlyCounter: dbGetMonthlyCounter,
    incrementMonthlyCounter: dbIncrementMonthlyCounter,
    // Inventory
    getInventory: dbGetInventory,
    saveInventoryItem: dbSaveInventoryItem,
    deleteInventoryItem: dbDeleteInventoryItem,
    // Templates
    getMessageTemplateConfig: dbGetMessageTemplateConfig,
    saveMessageTemplateConfig: dbSaveMessageTemplateConfig,
    // Amazon components
    getCustomAmazonComponents: dbGetCustomAmazonComponents,
    saveCustomAmazonComponent: dbSaveCustomAmazonComponent,
    updateCustomAmazonComponent: dbUpdateCustomAmazonComponent,
    deleteCustomAmazonComponent: dbDeleteCustomAmazonComponent,
    // Supplier logs
    getSupplierLogs: dbGetSupplierLogs,
    saveSupplierLog: dbSaveSupplierLog,
    deleteSupplierLog: dbDeleteSupplierLog,
    // Shopify cache (no-op)
    saveShopifyOrders: dbSaveShopifyOrders,
    getShopifyOrders: dbGetShopifyOrders,
};
