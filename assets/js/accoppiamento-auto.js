// ============================================================
// ACCOPPIAMENTO AUTOMATICO v4 (26/09/2026, pezzi migliori all'elaborazione 30/09)
// ------------------------------------------------------------
// Due pagine separate (Antonio 26/09):
//   * «Ordini» (manuale): resta com'e'. Sotto ogni build c'e' il riquadro dell'utile con i
//     costi dei pezzi manuali e gli avvisi quando l'ordine non corrisponde alla distinta.
//   * «Automatico»: per ogni ordine da spedire tutti i pezzi scelti dal motore dei listini
//     (fornitori con le regole di GPU Watch, scelte del cliente e titolo del SUO ordine sempre
//     rispettati, alimentatore deciso dalla scheda video), costi, utile e riepilogo fornitori.
//
// I dati arrivano cifrati dal sito dei listini (accoppiamento.bin, ogni 30 minuti con il
// Buyer Desk) e si aprono con la password del gestionale. La pagina Automatico non cambia gli
// ordini e non ordina nulla. L'unica scrittura e' il magazzino (tabella dell'Inventario), e solo
// quando Antonio conferma «Prendi dal magazzino», «Annulla» o la quantita' dei pezzi a terra.
// ============================================================
(function () {
    'use strict';

    const URL_DATI = 'https://minimal-gamers-listini.pages.dev/accoppiamento.bin';
    const IVA = 1.22;
    const COMMISSIONI = 0.045;
    const QUOTA_SRL = 0.70;
    const K_COSTI = 'accoppiamento_costi_manuali'; // { 'TIPO|CODICE': 12.3 } costi netti inseriti a mano
    const K_FISSI = 'accoppiamento_costi_fissi';   // { id costo fisso | 'TIPO|testo': 12.3 }
    const K_FILTRO = 'accoppiamento_filtro';
    const K_ESCLUSI = 'accoppiamento_esclusi_riepilogo';

    // Tipi del gestionale -> tipi del motore (stessa tabella di accoppiamento/motore.py)
    const TIPI = {
        GPU: 'GPU', CPU: 'CPU', RAM: 'RAM', SSD: 'SSD', 'SSD ADDON': 'SSD_EXTRA', 'SSD AGGIUNTIVO': 'SSD_EXTRA', MOBO: 'MOBO',
        'SCHEDA MADRE': 'MOBO', PSU: 'PSU', ALIMENTATORE: 'PSU', COOLER: 'COOLER', DISSIPATORE: 'COOLER',
        CASE: 'CASE', MONITOR: 'MONITOR',
        // 30/09: righe accessori della scheda (kit dei bundle, sedia, scrivania) = pezzi ACCESSORIO dell'automatico
        'KIT GAMING': 'ACCESSORIO', KIT: 'ACCESSORIO', SEDIA: 'ACCESSORIO', SCRIVANIA: 'ACCESSORIO'
    };
    const CHIAVI_TECNICHE = ['_acquisto_confermato_gestionale', '_costi_netti_gestionale', '_iva_vendita_gestionale', '_sostituzioni_componenti',
        '_scelte_acquisto_gestionale', '_esclusioni_acquisto_gestionale', '_modifica_distinta_gestionale', '_acquisti_parziali_gestionale', '_has_gpo', '_gpo_product_group', '_gpo_personalize', 'gpo_field_name',
        'gpo_parent_product_group', '_gpo_field_name', '_gpo_parent_product_group'];

    const stato = { dati: null, errore: null, promessa: null, caricatoIl: 0, inCorso: false, upgradeAttesi: [] };
    const contesti = {};   // orderId -> { configKey, variants, allItems }

    // ---------------------------------------------------------------- utilita'
    const leggiLS = (k, def) => { try { return JSON.parse(localStorage.getItem(k) || '') || def; } catch (e) { return def; } };
    const scriviLS = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage pieno o bloccato */ } };
    const eur = (x) => (x == null || isNaN(x)) ? '—' : Number(x).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const tonda = (x) => Math.round(x * 100) / 100;

    function chiave(x) {
        return String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+/, '');
    }

    function password() {
        try { if (typeof apiKey !== 'undefined' && apiKey) return apiKey; } catch (e) { /* non ancora definita */ }
        const s = leggiLS('shopify_session', null);
        return s && s.apiKey ? s.apiKey : null;
    }

    function b64(s) {
        const bin = atob(s);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    }

    async function decifra(p, pwd, sottile) {
        const versione = p.v ?? 1;
        const aad = versione === 1 ? (p.aad || '') : 'accoppiamento-v2-gzip';
        if (![1, 2].includes(versione) || (versione === 2 && p.aad !== aad)) throw new Error('formato cifrato non supportato');
        const s = sottile || (globalThis.crypto && globalThis.crypto.subtle);
        const enc = new TextEncoder();
        const base = await s.importKey('raw', enc.encode(pwd), 'PBKDF2', false, ['deriveKey']);
        const key = await s.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: b64(p.salt), iterations: p.iter },
            base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
        let chiaro = await s.decrypt({ name: 'AES-GCM', iv: b64(p.iv), additionalData: enc.encode(aad) },
            key, b64(p.dati));
        const maxChiaro = 128 * 1024 * 1024;
        if (versione === 2) {
            if (typeof DecompressionStream !== 'function') throw new Error('aggiorna il browser per leggere i dati automatici');
            const lettore = new Blob([chiaro]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
            const blocchi = [];
            let totale = 0;
            try {
                while (true) {
                    const { done, value } = await lettore.read();
                    if (done) break;
                    totale += value.byteLength;
                    if (totale > maxChiaro) throw new Error('dati automatici troppo grandi');
                    blocchi.push(value);
                }
            } finally { await lettore.cancel(); }
            const unito = new Uint8Array(totale);
            let posizione = 0;
            for (const blocco of blocchi) { unito.set(blocco, posizione); posizione += blocco.byteLength; }
            chiaro = unito;
        }
        if (chiaro.byteLength > maxChiaro) throw new Error('dati automatici troppo grandi');
        return JSON.parse(new TextDecoder().decode(chiaro));
    }

    async function richiediJson(url, options = {}, timeout = 45000) {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        let timer;
        const richiesta = (async () => {
            const r = await fetch(url, { ...options, ...(controller ? { signal: controller.signal } : {}) });
            if (!r.ok) {
                let dettaglio;
                try { dettaglio = await r.json(); } catch { /* errore HTTP senza risposta JSON */ }
                const messaggio = dettaglio?.stato === 'errore' && typeof dettaglio.messaggio === 'string'
                    ? dettaglio.messaggio.slice(0, 240) : null;
                throw new Error(messaggio || (r.status === 404 ? 'dati automatici non ancora pubblicati' : `errore HTTP ${r.status}`));
            }
            return await r.json();
        })();
        try {
            return await Promise.race([richiesta, new Promise((_, reject) => {
                timer = setTimeout(() => {
                    controller?.abort();
                    reject(new Error('il servizio non risponde: riprova tra poco'));
                }, timeout);
            })]);
        } finally { clearTimeout(timer); }
    }

    async function carica(forza) {
        const vecchio = Date.now() - stato.caricatoIl > 10 * 60 * 1000;
        if (stato.inCorso && stato.promessa) return stato.promessa;
        if (stato.promessa && !forza && !vecchio) return stato.promessa;
        stato.inCorso = true;
        stato.promessa = (async () => {
            const pwd = password();
            if (!pwd) throw new Error('accedi al gestionale per vedere l\'automatico');
            const pacchetto = await richiediJson(URL_DATI, { cache: 'no-store' });
            const dati = annota(await decifra(pacchetto, pwd));
            stato.dati = dati;
            stato.errore = null;
            stato.caricatoIl = Date.now();
            return dati;
        })().catch(err => {
            stato.errore = err && err.message ? err.message : String(err);
            stato.promessa = null;
            throw err;
        }).finally(() => { stato.inCorso = false; });
        return stato.promessa;
    }

    // ---------------------------------------------------------------- magazzino (Antonio 26/09)
    // Le quantita' dei pezzi a terra stanno nella tabella dell'Inventario, alla riga con il codice
    // della giacenza (es. MAG-DARKCAVE-NERO). Si scalano solo quando Antonio conferma «Prendi dal
    // magazzino»: un pezzo in meno e una riga MAG-USO-<ordine>-<pc>-<giacenza> che ricorda per quale
    // ordine (la pagina Inventario non la mostra). «Annulla» fa il contrario. Nei conti dell'utile
    // il pezzo preso costa quanto e' stato pagato (o il prezzo di oggi, se non e' stato inserito).
    const URL_INV = 'api_gateway/db_bridge/inventory_service/endpoint/api-inventory.php';
    const PREFISSO_USO = 'MAG-USO-';
    const inv = { righe: null, errore: null, promessa: null, caricatoIl: 0 };

    const chiaveUso = (idOrdine, nPc, idGiacenza) => `${PREFISSO_USO}${idOrdine}-${nPc}-${idGiacenza}`;

    // Collega ogni pezzo con giacenza alla sua riga d'uso e alla definizione del magazzino
    function annota(dati) {
        const defs = {};
        for (const g of (dati && dati.magazzino) || []) defs[g.id] = g;
        for (const [id, o] of Object.entries({...((dati && dati.conti_spediti) || {}),...((dati && dati.ordini) || {})})) {
            (o.pc || []).forEach((pc, i) => {
                const cache = typeof processedOrdersCache !== 'undefined' ? processedOrdersCache : {};
                const idPc = cache[`${id}.${i + 1}`] ? `${id}.${i + 1}` : (i === 0 && cache[id] ? id : `${id}.${i + 1}`);
                for (const p of pc.pezzi || []) {
                    const m = p.auto || p.manuale || {};
                    p.costo_inserito = costoInseritoOrdine(idPc, p.tipo, m.codice, m.fornitore, m.quantita || 1, pc)
                        ?? costoInseritoOrdine(idPc, p.tipo, m.codice || chiaveFisso(p), p.fisso?.fornitore || m.fornitore, m.quantita || 1, pc)
                        ?? (() => { const n=costoHardwareFisso(p.tipo,m.codice,p.fisso?.fornitore || m.fornitore,dati);
                            return n == null ? null : tonda(n * (Number(m.quantita) || 1)); })();
                    if (p.giacenza && defs[p.giacenza] && defs[p.giacenza].codice) {
                        Object.defineProperty(p, 'mag', { value: { def: defs[p.giacenza], uso: chiaveUso(id, i + 1, p.giacenza), ordine: o.nome }, enumerable: false, configurable: true });
                    }
                }
            });
        }
        return dati;
    }

    async function rispostaInv(r) {
        const d = r && r.ok ? await r.json() : null;
        if (!d || !d.success) throw new Error((d && d.error) || 'inventario non raggiungibile');
        return d;
    }

    async function leggiInventario() {
        if (inv.promessa) return inv.promessa;
        inv.promessa = (async () => {
            try {
                const d = await rispostaInv(await fetch(URL_INV, { cache: 'no-store' }));
                const righe = {};
                for (const x of d.inventory || []) righe[x.ean] = x;
                inv.righe = righe;
                inv.errore = null;
                inv.caricatoIl = Date.now();
                return inv.righe;
            } catch (e) {
                inv.errore = e && e.message ? e.message : String(e);
                throw e;
            }
        })();
        try { return await inv.promessa; } finally { inv.promessa = null; }
    }

    const scriviRiga = async (ean, name, quantity) => rispostaInv(await fetch(URL_INV, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ean, name, quantity })
    }));
    const cancellaRiga = async (ean) => rispostaInv(await fetch(`${URL_INV}?ean=${encodeURIComponent(ean)}`, { method: 'DELETE' }));

    // pezzi a terra di quella giacenza: numero, oppure null se Antonio non l'ha ancora inserito
    function quantitaMagazzino(def) {
        const r = inv.righe && def ? inv.righe[def.codice] : null;
        return r ? (parseInt(r.quantity, 10) || 0) : null;
    }

    const pezzoPreso = (p) => !!(p && p.mag && inv.righe && inv.righe[p.mag.uso]);

    function avvisa(testo, tipo) {
        if (typeof showNotification === 'function') showNotification(testo, tipo || 'info');
        else console.log('[ACCOPPIAMENTO] ' + testo);
    }

    function pezzoDaUso(dati, uso) {
        for (const o of Object.values((dati && dati.ordini) || {})) {
            for (const pc of o.pc || []) for (const p of pc.pezzi || []) if (p.mag && p.mag.uso === uso) return p;
        }
        return null;
    }

    // «Prendi dal magazzino»: chiede conferma, poi un pezzo in meno e la riga d'uso per l'ordine.
    // Ritorna true se il magazzino e' cambiato.
    async function prendiDalMagazzino(dati, uso, conferma) {
        const p = pezzoDaUso(dati, uso);
        if (!p) return false;
        const { def, ordine } = p.mag;
        const q = Math.max(1, Number(p.mag.quantita) || 1);
        await leggiInventario();
        if (inv.righe[uso]) { avvisa(`${def.descrizione}: già preso dal magazzino per ${ordine}.`); return false; }
        const n = quantitaMagazzino(def);
        if (!n || n < q) {
            avvisa(`Nel magazzino non risultano pezzi di ${def.descrizione}: inserisci la quantità in alto nella pagina.`, 'warning');
            return false;
        }
        const ok = (conferma || confirm)(`Prendere ${q} × ${def.descrizione} dal magazzino per l'ordine ${ordine}?\n\n` +
            `Nel magazzino restano ${n - q} pezzi. Nell'utile resta il prezzo pagato.`);
        if (!ok) return false;
        await scriviRiga(uso, JSON.stringify({nome:`Magazzino → ordine ${ordine}: ${def.descrizione}`, unitario:def.costo, quantita:q}), q);
        try {
            await scriviRiga(def.codice, inv.righe[def.codice].name || def.descrizione, n - q);
        } catch (e) {
            await cancellaRiga(uso).catch(() => {});
            throw e;
        }
        await leggiInventario();
        if (!inv.righe[uso] || quantitaMagazzino(def) !== n - q) throw new Error('il magazzino non si è aggiornato: ricarica la pagina e controlla l\'Inventario');
        avvisa(`${def.descrizione} preso dal magazzino per ${ordine}: ne restano ${n - q}.`, 'success');
        return true;
    }

    // «Annulla»: il pezzo torna nel magazzino e l'ordine torna al fornitore
    async function annullaDalMagazzino(dati, uso, conferma) {
        const p = pezzoDaUso(dati, uso);
        if (!p) return false;
        const { def, ordine } = p.mag;
        await leggiInventario();
        if (!inv.righe[uso]) return false;
        const n = quantitaMagazzino(def) || 0;
        const q = Math.max(1, Number(inv.righe[uso].quantity) || 1);
        const ok = (conferma || confirm)(`Annullare? ${def.descrizione} torna nel magazzino (${n + q} pezzi) ` +
            `e per l'ordine ${ordine} si torna al fornitore.`);
        if (!ok) return false;
        await scriviRiga(def.codice, (inv.righe[def.codice] && inv.righe[def.codice].name) || def.descrizione, n + q);
        await cancellaRiga(uso);
        await leggiInventario();
        avvisa(`${def.descrizione} rimesso nel magazzino: ora sono ${quantitaMagazzino(def)}.`, 'success');
        return true;
    }

    // Quantita' dei pezzi a terra, inserita da Antonio (vale come la pagina Inventario)
    async function impostaQuantita(def, quantita) {
        const n = parseInt(quantita, 10);
        if (!def || isNaN(n) || n < 0) return false;
        await scriviRiga(def.codice, def.descrizione, n);
        await leggiInventario();
        return true;
    }

    // ---------------------------------------------------------------- ricerca voce (pagina manuale)
    function lineaDi(dati, configKey) {
        if (dati && dati.linee && dati.linee[configKey]) return dati.linee[configKey];
        const s = typeof resolveGpoLineScope === 'function' ? resolveGpoLineScope(configKey) : null;
        return s || 'MINIMAL';
    }

    // come findGpoMapping (gpo-manager.js) ma restituisce l'id della riga
    function idMappatura(variabile, valore, configKey) {
        const cache = (typeof gpoMappingsCache !== 'undefined' && Array.isArray(gpoMappingsCache)) ? gpoMappingsCache : [];
        if (!cache.length || typeof normalizeGpoVariantValue !== 'function') return null;
        const scopeLinea = typeof resolveGpoLineScope === 'function' ? resolveGpoLineScope(configKey) : null;
        const normVar = typeof normalizeGpoVariableName === 'function'
            ? normalizeGpoVariableName(splitGpoScopedVariable(variabile).base) : String(variabile).toUpperCase();
        const normVal = normalizeGpoVariantValue(valore);
        const scopeBuild = scopeLinea && typeof normalizeGpoScopeName === 'function' ? normalizeGpoScopeName(configKey) : null;
        const tentativi = scopeLinea ? [...new Set([scopeBuild, scopeLinea, null])] : [null];
        for (const voluto of tentativi) {
            const righe = cache.filter(m => {
                const parti = splitGpoScopedVariable(m.variable);
                if (parti.scope !== voluto) return false;
                const base = typeof normalizeGpoVariableName === 'function' ? normalizeGpoVariableName(parti.base) : parti.base;
                return base === normVar && normalizeGpoVariantValue(m.variant_value) === normVal;
            });
            if (!righe.length) continue;
            righe.sort((a, b) => {
                const ta = new Date(a.updated_at || a.created_at || 0).getTime();
                const tb = new Date(b.updated_at || b.created_at || 0).getTime();
                return tb !== ta ? tb - ta : (parseInt(b.id, 10) || 0) - (parseInt(a.id, 10) || 0);
            });
            return righe[0].id;
        }
        return null;
    }

    // Scelte del cliente che riguardano un tipo di riga: [{variabile, valore}]
    function scelteCliente(tipoRiga, variants) {
        const out = [];
        for (const [k, v] of Object.entries(variants || {})) {
            if (!['string', 'number'].includes(typeof v) || !v || CHIAVI_TECNICHE.includes(k)) continue;
            if (typeof isGpoBaseNoComponentValue === 'function' && isGpoBaseNoComponentValue(v)) continue;
            const combinata = typeof splitRAMandSSD === 'function' ? splitRAMandSSD(v) : null;
            if (combinata && combinata.ram && combinata.ssd) {
                if (tipoRiga === 'RAM' || tipoRiga === 'SSD') out.push({ variabile: tipoRiga, valore: v });
                continue;
            }
            const r = typeof resolveVariantTypeFromKeyAndValue === 'function' ? resolveVariantTypeFromKeyAndValue(k, v) : null;
            if (!r || !r.componentType) continue;
            if (r.baseComponentType === tipoRiga || r.componentType === tipoRiga) out.push({ variabile: r.gpoSearchType, valore: v });
        }
        return out;
    }

    function voceAutomatica(dati, ctx, tipoRiga, ean, fornitore) {
        if (!dati) return null;
        const voce = (i) => (i == null ? null : dati.voci[i]);
        // 1) opzione scelta dal cliente
        for (const sc of scelteCliente(tipoRiga, ctx.variants)) {
            const id = idMappatura(sc.variabile, sc.valore, ctx.configKey);
            if (id != null && dati.varianti[String(id)] != null) return { ...voce(dati.varianti[String(id)]), origine: 'opzione' };
        }
        // 2) distinta base della build, se il pezzo e' ancora quello della distinta
        const d = dati.distinte[ctx.configKey];
        if (d && d[tipoRiga] != null) {
            const v = voce(d[tipoRiga]);
            if (v && (chiave(v.manuale.codice) === chiave(ean) || (v.auto && chiave(v.auto.codice) === chiave(ean)))) {
                return { ...v, origine: 'distinta' };                  // (30/09: anche il pezzo migliore gia' messo)
            }
        }
        return vocePerCodice(dati, ctx, tipoRiga, ean, fornitore);
    }

    // Voce del pezzo com'e' scritto nella scheda, senza guardare le scelte del cliente (30/09: se la scheda ha un
    // pezzo diverso da quello dell'opzione, per esempio il case ATX al posto del Minimal Case, conta il suo costo)
    function vocePerCodice(dati, ctx, tipoRiga, ean, fornitore) {
        if (!dati || !chiave(ean)) return null;
        const voce = (i) => (i == null ? null : dati.voci[i]);
        // 3) il pezzo com'e' scritto nell'ordine
        const tipo = TIPI[tipoRiga] || tipoRiga;
        const k = `${lineaDi(dati, ctx.configKey)}|${tipo}|${chiave(ean)}|${String(fornitore || '').toUpperCase()}`;
        if (dati.per_valore[k] != null) return { ...voce(dati.per_valore[k]), origine: 'pezzo' };
        // 4) lo stesso pezzo in un'altra linea o da un altro fornitore (29/09: la scheda di un ordine gia'
        //    elaborato puo' avere un pezzo che la sua linea non usa, ma il costo nei listini c'e')
        const altrove = cercaPerCodice(dati, tipo, ean, fornitore);
        if (altrove != null) return { ...voce(altrove), origine: 'pezzo' };
        // 5) un pezzo che l'automatico sceglie oggi per qualche voce (30/09: pezzi migliori messi nella scheda)
        const scelto = cercaPerScelta(dati, tipo, ean, fornitore);
        if (scelto != null) return { ...voce(scelto), origine: 'scelta' };
        return null;
    }

    // Pezzo dell'automatico di quest'ordine che corrisponde alla riga della scheda: stesso tipo e stesso pezzo di
    // partenza (distinta, opzione o regola del gestionale, es. «CASE ATX BLACK») o stesso pezzo scelto; per gli
    // accessori e il monitor basta la stessa famiglia (kit, sedia, scrivania, mouse + tastiera, monitor).
    const FAMIGLIA_ACCESSORIO = /KIT|SEDIA|SCRIVANIA|G61|K61|MONITOR/;
    function pezzoDellaRiga(auto, tipo, ean) {
        if (!auto || !Array.isArray(auto.pezzi)) return null;
        const t = TIPI[tipo] || tipo;
        const c = chiaveIdentitaCosto(ean);
        const stessi = auto.pezzi.filter(x => x.tipo === t);
        if (!stessi.length || !c) return null;
        // stesso codice, anche con una nota in piu' (es. «ASIN B0G39F6MQH» e «ASIN B0G39F6MQH (nero)»)
        const simile = (k) => !!k && (k === c || (Math.min(k.length, c.length) >= 8 && (k.startsWith(c) || c.startsWith(k))));
        const uguale = stessi.find(x => simile(chiaveIdentitaCosto(x.manuale && x.manuale.codice))) ||
            stessi.find(x => x.auto && simile(chiaveIdentitaCosto(x.auto.codice)));
        if (uguale) return uguale;
        if (t !== 'ACCESSORIO' && t !== 'MONITOR') return null;
        const fam = (String(ean).toUpperCase().match(FAMIGLIA_ACCESSORIO) || [])[0] || (t === 'MONITOR' ? 'MONITOR' : '');
        const simili = stessi.filter(x => {
            const testo = `${x.manuale && x.manuale.codice || ''} ${x.cliente || ''} ${x.fisso && x.fisso.descrizione || ''}`.toUpperCase();
            return fam && (testo.includes(fam) || (fam === 'MONITOR' && t === 'MONITOR'));
        });
        return simili.length === 1 ? simili[0] : null;
    }

    function cercaPerScelta(dati, tipo, ean, fornitore) {
        if (!dati.__perScelta) {
            const idx = {};
            for (const [k, i] of Object.entries(dati.per_valore || {})) {
                const a = dati.voci[i] && dati.voci[i].auto;
                if (!a || !a.codice) continue;
                const t = k.split('|')[1];
                const c = chiave(a.codice);
                const f = String(a.fornitore || '').toUpperCase();
                if (idx[`${t}|${c}|${f}`] == null) idx[`${t}|${c}|${f}`] = i;
                if (idx[`${t}|${c}`] == null) idx[`${t}|${c}`] = i;
            }
            Object.defineProperty(dati, '__perScelta', { value: idx, enumerable: false, configurable: true });
        }
        const c = chiave(ean);
        if (!c) return null;
        const i = dati.__perScelta[`${tipo}|${c}|${String(fornitore || '').toUpperCase()}`];
        return i != null ? i : (dati.__perScelta[`${tipo}|${c}`] != null ? dati.__perScelta[`${tipo}|${c}`] : null);
    }

    function cercaPerCodice(dati, tipo, ean, fornitore) {
        if (!dati.__perCodice) {
            const idx = {};
            for (const [k, i] of Object.entries(dati.per_valore || {})) {
                const [, t, cod, forn] = k.split('|');
                if (idx[`${t}|${cod}|${forn}`] == null) idx[`${t}|${cod}|${forn}`] = i;
                if (idx[`${t}|${cod}`] == null) idx[`${t}|${cod}`] = i;
            }
            Object.defineProperty(dati, '__perCodice', { value: idx, enumerable: false, configurable: true });
        }
        const c = chiave(ean);
        if (!c) return null;
        const f = String(fornitore || '').toUpperCase();
        const i = dati.__perCodice[`${tipo}|${c}|${f}`];
        return i != null ? i : (dati.__perCodice[`${tipo}|${c}`] != null ? dati.__perCodice[`${tipo}|${c}`] : null);
    }

    // ---------------------------------------------------------------- vendita e utile
    function utile(prezzo, costo, vendita = null) {
        const netto = Number.isFinite(vendita?.imponibile) ? vendita.imponibile : prezzo / IVA;
        const lordo = netto - COMMISSIONI * prezzo - costo;
        return { lordo: tonda(lordo), srl: tonda(lordo > 0 ? QUOTA_SRL * lordo : lordo) };
    }

    function costoCurved(tipo, testo) {
        return tipo === 'CASE' && /DARK\s*CAVE\s+(?:AKU\s+)?CURVED\b|\bITGCADCC[BW]\b|\b(?:B07L9NM6WZ|B07L9Y9PMC)\b/i.test(testo || '') ? 49.18 : null;
    }

    function ivaVendita(orderId, ordine, auto) {
        const manuale = proprietaOrdine(orderId)._iva_vendita_gestionale;
        const valido = v => typeof v?.aliquota === 'number' && Number.isFinite(v.aliquota) && v.aliquota >= 0 && v.aliquota <= 1;
        if (valido(manuale)) return {...manuale,fonte:'confermata utente'};
        if (valido(auto?.prezzo?.iva_vendita) && auto.prezzo.iva_vendita.fonte==='confermata utente') return auto.prezzo.iva_vendita;
        // Regola operativa confermata dall'utente: 18% riservato all'IVA 4%.
        // Copre anche le opzioni non scontate dello stesso ordine se tutti i PC
        // hanno la rettifica comune. L'incasso resta quello effettivo Shopify.
        const righe = (ordine?.line_items || []).filter(l=>Number(l.current_quantity ?? l.quantity ?? 1)>0 && Number(l.price)>0);
        const sconto18 = l=>{
            const ds=l.discount_allocations || [];
            if(ds.length!==1 || ds[0].discount_application_index==null)return false;
            const base=Number(l.price)*Math.max(1,Number(l.quantity)||1);
            return Math.abs(Number(ds[0].amount)-Math.round(base*.18*100)/100)<.011;
        };
        const pc=righe.filter(l=>/\bPC GAMING\b|^MSI\s|^\[PC\+/i.test(l.title || l.name || ''));
        const scontate=righe.filter(l=>l.discount_allocations?.length);
        const intero=righe.length && righe.every(sconto18);
        const tuttiPc=pc.length && pc.every(sconto18);
        if((intero || tuttiPc) && scontate.every(sconto18) && new Set(scontate.map(l=>l.discount_allocations[0].discount_application_index)).size===1)
            return {aliquota:.04,fonte:'regola interna sconto 18%'};
        const rates = [...new Set((ordine?.line_items || []).filter(l=>Number(l.current_quantity ?? l.quantity ?? 1)>0 && Array.isArray(l.tax_lines) && l.tax_lines.length)
            .map(l=>l.tax_lines.reduce((s,t)=>s+Number(t.rate||0),0)).filter(r=>Number.isFinite(r)&&r>=0&&r<=1))];
        if(rates.length===1)return {aliquota:rates[0],fonte:'Shopify'};
        if(rates.length>1)return {aliquota:.22,fonte:'Shopify',da_verificare:true};
        return valido(auto?.prezzo?.iva_vendita) ? auto.prezzo.iva_vendita : {aliquota:.22,fonte:'standard'};
    }

    const K_COSTI_ORDINE = '_costi_netti_gestionale';
    const K_VENDITA_MANUALE = '_vendita_manuale_gestionale';
    function proprietaOrdine(orderId) {
        let cp = typeof processedOrdersCache !== 'undefined' ? processedOrdersCache[orderId]?.customProperties || processedOrdersCache[orderId]?.custom_properties : null;
        if (typeof cp === 'string') { try { cp = JSON.parse(cp); } catch { cp = null; } }
        return cp || {};
    }
    function sceltaEsplicitaAcquisto(orderId, r, salvati = componentiSalvati(orderId)) {
        const stessi = (salvati || []).filter(c => c && !c.isCustom && c.type === r.tipo && chiave(c.ean) === chiave(r.ean) &&
            String(c.supplier || '').toUpperCase().trim() === String(r.fornitore || '').toUpperCase().trim());
        if (stessi.length !== 1) return null;
        const c = stessi[0];
        return Object.values(proprietaOrdine(orderId)._scelte_acquisto_gestionale || {}).find(x => x?.esplicita === true &&
            String(x.componentId) === String(c.id) && x.tipo === c.type && chiave(x.ean) === chiave(c.ean) &&
            String(x.fornitore || '').toUpperCase().trim() === String(c.supplier || '').toUpperCase().trim() &&
            Number(x.quantita || 1) === Number(c.quantity || 1)) || null;
    }
    function pianoRispettaSceltaEsplicita(orderId, r, p, salvati) {
        const scelta = sceltaEsplicitaAcquisto(orderId,r,salvati);
        if (!scelta) return true;
        const m=p?.manuale;
        const stessaReferenza = a => chiave(a?.codice) === chiave(scelta.ean) &&
            String(a?.fornitore || '').toUpperCase().trim() === String(scelta.fornitore || '').toUpperCase().trim() &&
            Number(a?.quantita || 1) === Number(scelta.quantita || 1);
        return p?.scelta_esplicita === true && String(p.componente_gestionale_id) === String(scelta.componentId) &&
            stessaReferenza(m) && stessaReferenza(p.auto);
    }
    const nomeSceltaManuale = scelta => scelta?.fonte === 'manuale' ? scelta.descrizione : '';
    const acquistoSnapshot = orderId => proprietaOrdine(orderId)._acquisto_confermato_gestionale || pcAutomatico(stato.dati,orderId)?.snapshot_acquisto || null;
    function chiaveCostoOrdine(tipo, ean, fornitore) {
        return `${TIPI[tipo] || tipo}|${chiave(ean)}|${String(fornitore || '').toUpperCase().trim()}`;
    }
    // La nota del canale non cambia il prodotto; colore, misura e modello restano nell'identità.
    const chiaveIdentitaCosto = codice => chiave(String(codice || '').replace(/\(\s*AMAZON\s*\)/gi, ''));

    function quotazioneScelta(d) {
        if (d?.prezzo == null || d.prezzo === '') return {};
        const n = Number(d.prezzo);
        if (!Number.isFinite(n) || n < 0) return {};
        const out = { costo_unitario: tonda(n), prezzo_il: new Date().toISOString() };
        if (d.prezzo_listino != null && d.prezzo_listino !== '' && Number.isFinite(Number(d.prezzo_listino)) && Number(d.prezzo_listino) >= 0)
            out.prezzo_listino = tonda(Number(d.prezzo_listino));
        return out;
    }
    function costoSostituzione(tipo, ean, fornitore, quantita = 1, regole = sostituzioniProdotto()) {
        const k = chiaveCostoOrdine(tipo, ean, fornitore);
        const candidati = Object.values(regole).filter(r => !r.conflitto && chiaveCostoOrdine(r.tipo, r.a?.codice, r.a?.fornitore) === k &&
            Number.isFinite(r.a?.costo_unitario) && r.a.costo_unitario >= 0);
        const locale = leggiLS(K_COSTI, {})[k];
        if (locale?.fonte === 'buyer_desk' && Number.isFinite(locale.unitario) && locale.unitario >= 0)
            candidati.push({ a: { costo_unitario: locale.unitario, prezzo_il: locale.il } });
        candidati.sort((a,b) => (Date.parse(b.a.prezzo_il || b.il) || 0) - (Date.parse(a.a.prezzo_il || a.il) || 0));
        const primo = candidati[0];
        if (!primo || candidati.some(r => (r.a.prezzo_il || r.il) === (primo.a.prezzo_il || primo.il) && r.a.costo_unitario !== primo.a.costo_unitario)) return null;
        return { costo: tonda(primo.a.costo_unitario * quantita), il: primo.a.prezzo_il || primo.il };
    }

    // Le correzioni restano registrate con l'ordine d'origine, ma valgono per il prodotto.
    // Le voci personalizzate sono spese specifiche dell'ordine, senza identità di catalogo.
    function indiceCostiProdotto(registri) {
        const padre = new Map(), eventi = [];
        const radice = k => { if (!padre.has(k)) padre.set(k, k); const p = padre.get(k); if (p !== k) padre.set(k, radice(p)); return padre.get(k); };
        for (const registro of registri || []) for (const [k, v] of Object.entries(registro || {})) {
            const [tipo, codice, forn] = k.split('|');
            if (!codice || forn === undefined || tipo === 'PERSONALIZZATO' || v?.ambito === 'ordine') continue;
            const valido = Number.isFinite(v?.unitario) && v.unitario >= 0;
            if (!valido && !(v?.annullato && v.unitario === null)) continue;
            const alias = [k, ...(Array.isArray(v.alias) ? v.alias : []).filter(a => typeof a === 'string' && a.split('|').length === 3 && a.split('|')[0] === tipo && a.split('|')[2] === forn && a.split('|')[1])];
            for (const a of alias) padre.set(radice(a), radice(k));
            eventi.push({k, v, quando: Date.parse(v.il) || 0});
        }
        const gruppi = new Map(), out = {};
        for (const e of eventi) {
            const k = radice(e.k), prima = gruppi.get(k);
            if (!prima || e.quando > prima.quando) gruppi.set(k, { ...e });
            else if (e.quando === prima.quando && (e.v.unitario !== prima.v.unitario || !!e.v.annullato !== !!prima.v.annullato)) prima.conflitto = true;
        }
        for (const k of padre.keys()) {
            const e = gruppi.get(radice(k));
            if (e) out[k] = e.conflitto ? { unitario: null, il: e.v.il, conflitto: true } : e.v;
        }
        return out;
    }
    function indiceSostituzioni(registri) {
        const out = {};
        for (const m of registri || []) for (const [k,v] of Object.entries(m || {})) {
            if (!v?.tipo || !v.da?.ean || !v.a?.codice || !v.a?.fornitore || !v.a?.descrizione ||
                k !== chiaveCostoOrdine(v.tipo,v.da.ean,v.da.fornitore)) continue;
            const old = out[k], quando = Date.parse(v.il) || 0;
            if (!old || quando > (Date.parse(old.il)||0)) out[k] = v;
            else if (quando === (Date.parse(old.il)||0) && ['codice','fornitore','descrizione','costo_unitario','prezzo_listino'].some(f=>v.a[f] !== old.a[f])) out[k] = {...old,conflitto:true};
        }
        return out;
    }
    function sostituzioniProdotto() {
        const locali = typeof processedOrdersCache === 'undefined' ? [] : Object.keys(processedOrdersCache).map(id=>proprietaOrdine(id)._sostituzioni_componenti);
        return indiceSostituzioni([...locali,...(stato.sostituzioniRemote || []),stato.dati?.sostituzioni_condivise]);
    }
    function sostituzioneDefinitiva(c, regole = sostituzioniProdotto()) {
        const visti = new Set(), originale = c;
        let corrente = c;
        for (let i=0;i<20;i++) {
            const k = chiaveCostoOrdine(corrente.type,corrente.ean,corrente.supplier);
            if (visti.has(k)) return null;
            visti.add(k);
            const r = regole[k];
            if (!r) return corrente === originale ? null : corrente;
            if (r.conflitto) return null;
            corrente = {...corrente,ean:r.a.codice,supplier:r.a.fornitore,name:r.a.descrizione};
        }
        return null;
    }
    async function aggiornaSostituzioni() {
        if (window.SupabaseDB?.getProductReplacements) stato.sostituzioniRemote = await window.SupabaseDB.getProductReplacements();
    }
    async function salvaSostituzioneDefinitiva(orderId,r,d) {
        verificaCategoriaAcquisto(r.tipo, d);
        const scaduta = motivoScadenzaOfferta(d);
        if (scaduta) throw new Error(scaduta);
        if (!window.SupabaseDB?.saveProductReplacement) throw new Error('Salvataggio sostituzioni non disponibile');
        if (((TIPI[r.tipo]||r.tipo) === 'CASE' || (TIPI[r.tipo]||r.tipo) === 'COOLER' && /LIQUID|\b(?:240|360|420)\s*MM/i.test(r.ean)) &&
            !coloreRispettato(`${r.ean} ${r.nome || ''}`,`${d.codice} ${d.descrizione || ''}`))
            throw new Error('Mantieni il colore del case o del dissipatore a liquido scelto dal cliente');
        const regole = sostituzioniProdotto();
        const key = chiaveCostoOrdine(r.tipo,r.ean,r.fornitore);
        const regola = {tipo:r.tipo,da:{ean:r.ean,fornitore:r.fornitore || ''},a:{codice:d.codice,fornitore:d.fornitore,descrizione:d.descrizione,...quotazioneScelta(d)},il:new Date().toISOString()};
        if (!sostituzioneDefinitiva({type:r.tipo,ean:r.ean,supplier:r.fornitore},{...regole,[key]:regola}))
            throw new Error('La sostituzione crea un ciclo o un conflitto: scegli un altro prodotto');
        const cp = await window.SupabaseDB.saveProductReplacement(orderId,regola);
        if (typeof processedOrdersCache !== 'undefined' && processedOrdersCache[orderId]) {
            processedOrdersCache[orderId].customProperties=cp;processedOrdersCache[orderId].custom_properties=cp;
        }
        stato.sostituzioniRemote=[...(stato.sostituzioniRemote || []),cp._sostituzioni_componenti];
    }
    let cacheIndiceCosti = null;
    function costiProdotto() {
        const ordini = typeof processedOrdersCache !== 'undefined' ? processedOrdersCache : null;
        if (cacheIndiceCosti?.ordini === ordini && cacheIndiceCosti?.dati === stato.dati && cacheIndiceCosti?.remoti === stato.correzioniProdotto) return cacheIndiceCosti.indice;
        const registri = Object.keys(ordini || {}).map(id => proprietaOrdine(id)[K_COSTI_ORDINE]);
        const indice = indiceCostiProdotto([...registri, ...(stato.correzioniProdotto || []), stato.dati?.costi_condivisi]);
        cacheIndiceCosti = { ordini, dati: stato.dati, remoti: stato.correzioniProdotto, indice };
        return indice;
    }
    function aliasCostoProdotto(voce) {
        const k = chiaveCostoOrdine(voce.tipo, voce.ean, voce.fornitore);
        const off = offertaDelPezzo(stato.dati, voce.ean, voce.fornitore);
        const sch = costoScheda(stato.dati, voce.ean, voce.fornitore);
        const esatta = off || (sch?.fonte === 'listino' ? sch : null);
        return [...new Set([k, ...[esatta?.codice, esatta?.ean, esatta?.mpn].filter(Boolean).map(c => chiaveCostoOrdine(voce.tipo, c, voce.fornitore))])];
    }
    function costoInseritoOrdine(orderId, tipo, ean, fornitore, quantita = 1, auto = null) {
        const cp = proprietaOrdine(orderId);
        const mappa = cp?.[K_COSTI_ORDINE] || auto?.costi_inseriti || {};
        const k = chiaveCostoOrdine(tipo, ean, fornitore);
        const locale = mappa[k];
        const v = tipo === 'PERSONALIZZATO' || locale?.ambito === 'ordine' ? locale : (costiProdotto()[k] || locale);
        return v && Number.isFinite(v.unitario) && v.unitario >= 0 ? tonda(v.unitario * quantita) : null;
    }

    function numeroCosto(valore) {
        let s = String(valore ?? '').trim().replace(/\s|€/g, '');
        if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
        if (!/^\d+(?:\.\d{1,2})?$/.test(s)) return null;
        const n = Number(s);
        return Number.isFinite(n) && n >= 0 ? n : null;
    }

    async function salvaCostoInserito(orderId, voce, unitario) {
        if (unitario !== null && (!Number.isFinite(unitario) || unitario < 0)) throw new Error('Inserisci un costo netto valido');
        if (!window.SupabaseDB?.saveOrderCost) throw new Error('Salvataggio costi non disponibile');
        const ambito = voce.tipo === 'PERSONALIZZATO' ? 'ordine' : (voce.ambito || 'prodotto');
        if (!['ordine','prodotto'].includes(ambito)) throw new Error('Ambito costo non valido');
        if (ambito === 'ordine' && voce.magazzino) throw new Error('La giacenza richiede la conferma del costo per il prodotto');
        const cp = await window.SupabaseDB.saveOrderCost(orderId, {
            tipo: voce.tipo, ean: voce.ean, fornitore: voce.fornitore || '', unitario,
            chiave: chiaveCostoOrdine(voce.tipo, voce.ean, voce.fornitore), extra: !!voce.extra,
            ambito, alias: aliasCostoProdotto(voce), magazzino:voce.magazzino
        });
        if (typeof processedOrdersCache !== 'undefined' && processedOrdersCache[orderId]) {
            processedOrdersCache[orderId].customProperties = cp;
            processedOrdersCache[orderId].custom_properties = cp;
        }
        cacheIndiceCosti = null;
        const condivisi = Object.fromEntries(Object.entries(cp[K_COSTI_ORDINE] || {})
            .filter(([k,v]) => k.split('|')[0] !== 'PERSONALIZZATO' && v?.ambito !== 'ordine'));
        stato.correzioniProdotto = [...(stato.correzioniProdotto || []), condivisi];
        if (stato.dati) annota(stato.dati);
        await ridisegnaContiAperti();
        return cp;
    }

    async function salvaConfermaCompleta(orderId, righe, spese) {
        for (const r of righe) verificaCategoriaAcquisto(r.tipo, r);
        if (!righe.length || righe.some(r => !Number.isFinite(r.costo) || r.costo < 0)) throw new Error('Completa tutti i costi');
        if (!window.SupabaseDB?.confirmOrderPurchase) throw new Error('Conferma acquisto non disponibile');
        const cp = await window.SupabaseDB.confirmOrderPurchase(orderId, { righe, spese });
        if (typeof processedOrdersCache !== 'undefined' && processedOrdersCache[orderId]) {
            processedOrdersCache[orderId].customProperties = cp;
            processedOrdersCache[orderId].custom_properties = cp;
        }
        return cp;
    }

    function nettoPagato(valore, ivaInclusa) {
        const n = numeroCosto(valore);
        return n == null ? null : tonda(ivaInclusa ? n / IVA : n);
    }
    function magazzinoDellaRiga(orderId, r, dati = stato.dati, auto = pcAutomatico(dati, orderId)) {
        const reg = costiProdotto()[chiaveCostoOrdine(r.tipo,r.ean,r.fornitore)];
        const p = pezzoDellaRiga(auto,r.tipo,r.ean);
        let def = reg?.magazzino || p?.mag?.def;
        const [base,n] = String(orderId).split('.');
        if (!def) {
            const fallback = identitaScorta(r);
            if (!inv.righe?.[chiaveUso(base,Number(n)||1,fallback.id)]) return null;
            def = fallback;
        }
        def = {...def, costo:Number.isFinite(reg?.unitario) ? reg.unitario : def.costo};
        const uso = chiaveUso(base,Number(n)||1,def.id), preso = inv.righe?.[uso];
        if (preso && p?.mag?.def?.id === def.id) {
            let storico = null;
            try { storico = JSON.parse(preso.name || 'null'); } catch { /* registro precedente */ }
            if (!Number.isFinite(storico?.unitario)) def.costo = p.mag.def.costo;
        }
        return {tipo:r.tipo,manuale:{codice:r.ean,fornitore:r.fornitore},mag:{def,uso:chiaveUso(base,Number(n)||1,def.id),
            ordine:(dati?.ordini?.[base]?.nome || `#${orderId}`),quantita:Math.max(1,Number(r.quantita)||1)}};
    }
    function definizioneScorta(orderId, r) {
        const esistente = magazzinoDellaRiga(orderId,r)?.mag?.def;
        if (esistente) return esistente;
        return identitaScorta(r);
    }
    function identitaScorta(r) {
        const k = chiaveCostoOrdine(r.tipo,r.ean,r.fornitore);
        let hash = 2166136261;
        for (const c of k) hash = Math.imul(hash ^ c.charCodeAt(0),16777619);
        const id = `PROD-${TIPI[r.tipo] || r.tipo}-${chiave(r.ean).slice(0,70)}-${(hash>>>0).toString(16)}`;
        return {id,codice:`MAG-${id}`,tipo:r.tipo,descrizione:r.descrizione || r.nome || r.ean};
    }
    function costoDelPrelievo(p) {
        if (!p?.mag) return null;
        const uso = inv.righe?.[p.mag.uso];
        try {
            const v = JSON.parse(uso?.name || 'null');
            if (Number.isFinite(v?.unitario) && v.unitario >= 0) return tonda(v.unitario * (Number(uso.quantity)||1));
        } catch { /* prelievi precedenti: costo registrato nella definizione */ }
        return p.mag.def.costo == null ? null : tonda(p.mag.def.costo * (Number(p.mag.quantita)||1));
    }
    async function prelevaRiga(orderId, r) {
        if (acquistoConfermato(orderId)) throw new Error('Acquisto confermato: storico protetto');
        const p = magazzinoDellaRiga(orderId,r);
        if (!p || !Number.isFinite(p.mag.def.costo)) throw new Error('Registra prima il costo pagato del prodotto');
        await prendiDalMagazzino({ordini:{riga:{pc:[{pezzi:[p]}]}}},p.mag.uso);
        await ridisegnaContiAperti();
    }
    function apriCosto(orderId, voce) {
        stile();
        const ov = document.createElement('div');
        ov.className = 'acc-finestra';
        ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-label', 'Inserisci costo componente');
        const q = Math.max(1, Number(voce.quantita) || 1);
        const g = definizioneScorta(orderId,voce), mag = magazzinoDellaRiga(orderId,voce);
        const correzione = costiProdotto()[chiaveCostoOrdine(voce.tipo,voce.ean,voce.fornitore)];
        const locale = proprietaOrdine(orderId)?.[K_COSTI_ORDINE]?.[chiaveCostoOrdine(voce.tipo,voce.ean,voce.fornitore)];
        const attuale = costoInizialeEditor(voce, locale?.ambito === 'ordine' ? locale : correzione);
        ov.innerHTML = `<form class="acc-finestra-box"><h3>Costo di ${esc(voce.tipo)}</h3><div class="acc-finestra-corpo">` +
            `<p><b>${esc(voce.descrizione || voce.nome || voce.ean)}</b><br>${esc(voce.fornitore || '')} · ${esc(voce.ean)} · quantità ${q}</p>` +
            `<label>Costo per un pezzo<input name="costo" inputmode="decimal" required value="${attuale}"></label>` +
            `<label>Importo inserito<select name="iva"><option value="netto">IVA esclusa</option><option value="inclusa">IVA inclusa</option></select></label>` +
            (voce.tipo === 'PERSONALIZZATO' ? '' : '<label>Applica questo costo<select name="ambito"><option value="ordine" selected>Solo questo ordine</option><option value="prodotto">Stesso prodotto negli altri ordini e futuri</option></select></label>') +
            `<p data-netto>Il conto usa il costo netto, IVA esclusa.</p>` +
            (voce.tipo === 'PERSONALIZZATO' ? '' : `<label><input type="checkbox" name="magazzino"${mag ? ' checked' : ''}> Abbiamo questo prodotto in magazzino</label>` +
                `<label data-giacenza${mag ? '' : ' hidden'}>Pezzi ancora a magazzino<input name="quantita" type="number" min="0" step="1" value="${quantitaMagazzino(g) ?? ''}" placeholder="Da contare"></label>`) +
            '<p data-ambito>Vale solo per questo ordine. Non conferma acquisti o prelievi e non aggiorna la giacenza.</p><p role="status" data-errore></p></div>' +
            `<div class="acc-finestra-bottoni"><button type="button" data-annulla>Annulla</button><button type="button" data-auto>Usa costo automatico</button><button type="submit">Salva costo</button></div></form>`;
        document.body.appendChild(ov);
        const salva = async (unitario,scorta=false) => {
            const bottoni = ov.querySelectorAll('button'); bottoni.forEach(b => b.disabled = true);
            try {
                const ambito = ov.querySelector('[name=ambito]')?.value || 'ordine';
                if (scorta && ambito !== 'prodotto') throw new Error('La giacenza richiede la conferma del costo per il prodotto');
                const qt = ov.querySelector('[name=quantita]')?.value.trim() || '';
                if (scorta && qt && (!/^\d+$/.test(qt) || !Number.isSafeInteger(Number(qt)))) throw new Error('Inserisci una quantità intera valida');
                await salvaCostoInserito(orderId, {...voce,ambito,magazzino:scorta ? g : null}, unitario);
                if (scorta && qt) {
                    try { await impostaQuantita(g,Number(qt)); }
                    catch { throw new Error('Costo salvato. Quantità non salvata: controlla la giacenza e riprova.'); }
                    await ridisegnaContiAperti();
                }
                ov.remove();
            }
            catch (e) { ov.querySelector('[data-errore]').textContent = e.message; bottoni.forEach(b => b.disabled = false); }
        };
        ov.querySelector('form').addEventListener('submit', e => {
            e.preventDefault(); const n = nettoPagato(ov.querySelector('[name=costo]').value,ov.querySelector('[name=iva]').value === 'inclusa');
            if (n === null) { ov.querySelector('[data-errore]').textContent = 'Inserisci un importo valido, per esempio 28,69'; return; }
            salva(n,ov.querySelector('[name=ambito]')?.value === 'prodotto' && !!ov.querySelector('[name=magazzino]')?.checked);
        });
        ov.querySelector('[data-auto]').addEventListener('click', () => salva(null));
        ov.querySelector('[data-annulla]').addEventListener('click', () => ov.remove());
        const aggiornaAmbito = () => {
            const prodotto = ov.querySelector('[name=ambito]')?.value === 'prodotto';
            const checkbox = ov.querySelector('[name=magazzino]'),quantita = ov.querySelector('[name=quantita]');
            if (checkbox) checkbox.disabled = !prodotto;
            if (quantita) quantita.disabled = !prodotto || !checkbox?.checked;
            const giacenza = ov.querySelector('[data-giacenza]');
            if (giacenza) giacenza.hidden = !prodotto || !checkbox?.checked;
            ov.querySelector('[data-ambito]').textContent = prodotto
                ? 'Vale per lo stesso prodotto e fornitore negli ordini non acquistati, anche futuri e sugli altri dispositivi. I prezzi già confermati restano invariati. La quantità, se inserita, aggiorna la giacenza; non conferma acquisti o prelievi.'
                : 'Vale solo per questo ordine. Non conferma acquisti o prelievi e non aggiorna la giacenza.';
        };
        ov.querySelector('[name=ambito]')?.addEventListener('change',aggiornaAmbito);
        ov.querySelector('[name=magazzino]')?.addEventListener('change',aggiornaAmbito);
        aggiornaAmbito();
        const anteprima = () => {
            const n = nettoPagato(ov.querySelector('[name=costo]').value,ov.querySelector('[name=iva]').value === 'inclusa');
            ov.querySelector('[data-netto]').textContent = n == null ? 'Inserisci il costo reale pagato.' : `Costo netto usato nel conto: ${eur(n)} per pezzo.`;
        };
        ov.querySelector('[name=costo]').addEventListener('input',anteprima);
        ov.querySelector('[name=iva]').addEventListener('change',anteprima);
        ov.querySelector('input').focus();
    }
    function costoInizialeEditor(voce, correzione) {
        return Number.isFinite(correzione?.unitario) ? correzione.unitario :
            Number.isFinite(voce?.costo) ? tonda(voce.costo / Math.max(1, Number(voce.quantita) || 1)) : '';
    }

    function apriTotaleVenditaManuale(orderId, pulsante) {
        const db = window.SupabaseDB;
        if (!db?.saveManualSale) {
            avvisa('Salvataggio del totale non disponibile. Ricarica il gestionale.', 'error');
            return;
        }
        const totaleAtteso = prezzoVendita(orderId)?.totale ?? null;
        const valore = totaleAtteso == null ? '' : totaleAtteso.toFixed(2).replace('.', ',');
        const titolo = totaleAtteso == null ? 'Inserisci totale vendita' : 'Modifica totale vendita';
        const ov = document.createElement('div');
        ov.className = 'acc-finestra';
        ov.setAttribute('role','dialog');
        ov.setAttribute('aria-modal','true');
        ov.setAttribute('aria-label',titolo);
        ov.innerHTML = `<form class="acc-finestra-box"><h3>${titolo}</h3><div class="acc-finestra-corpo">` +
            `<label>Totale vendita PC (€ IVA inclusa)<input name="costo" inputmode="decimal" maxlength="24" value="${valore}" required></label>` +
            '<p data-errore role="alert"></p></div>' +
            '<div class="acc-finestra-bottoni"><button type="button" data-annulla>Annulla</button>' +
            '<button type="submit" data-si>Salva totale vendita</button></div></form>';
        document.body.appendChild(ov);
        const campo = ov.querySelector('input');
        const annulla = ov.querySelector('[data-annulla]');
        const salva = ov.querySelector('[data-si]');
        const errore = ov.querySelector('[data-errore]');
        annulla.onclick = () => { ov.remove(); pulsante?.focus(); };
        ov.addEventListener('keydown', e => {
            if (e.key === 'Escape' && !annulla.disabled) annulla.click();
        });
        ov.querySelector('form').addEventListener('submit',async e=>{
            e.preventDefault();
            if (salva.disabled) return;
            const totale = numeroCosto(campo.value);
            if (totale == null) {
                errore.textContent = 'Inserisci un totale di vendita valido, per esempio 1.499,90.';
                return;
            }
            campo.disabled = annulla.disabled = salva.disabled = true;
            errore.textContent = '';
            try {
                const cp = await db.saveManualSale(orderId,{totale,totaleAtteso});
                const ordine = typeof processedOrdersCache === 'undefined' ? null : processedOrdersCache[orderId];
                if (ordine) ordine.customProperties = ordine.custom_properties = cp;
            } catch (e) {
                errore.textContent = e.message || 'Salvataggio non riuscito. Riprova.';
                campo.disabled = annulla.disabled = salva.disabled = false;
                return;
            }
            ov.remove();
            try {
                await aggiornaOrdine(orderId);
                box(orderId)?.querySelector('[data-glass-sale]')?.focus();
                avvisa('Totale di vendita salvato', 'success');
            } catch (e) {
                avvisa('Totale salvato. Ricarica la scheda per vedere l’utile aggiornato.', 'warning');
            }
        });
        campo.focus();
    }

    function pannelloCostiRiferimento(righe) {
        if (!righe.length) return '';
        return `<div class="acc-nota acc-costi-riferimento"><strong>Costi di riferimento già inclusi nel conto:</strong> ` +
            righe.map(r => `${esc(r.tipo)} ${eur(r.costo)} <button type="button" data-costo-riga="${r.i}">Modifica</button>`).join(' · ') +
            '<br><small>Importi previsti o ultimo prezzo scelto. Puoi aggiornarli; la quantità in magazzino si gestisce separatamente.</small></div>';
    }

    function pannelloCostiMancanti(voci) {
        if (!voci.length) return '';
        return `<div class="acc-costi-mancanti" role="status"><strong>Costi da verificare per calcolare l’utile</strong>` + voci.map((v, i) =>
            `<div><span><b>${esc(v.tipo)}</b>: ${esc(v.descrizione || v.nome || v.ean)}${v.quantita > 1 ? ` ×${v.quantita}` : ''}` +
            `${v.fornitore ? ` <small>(${esc(v.fornitore)})</small>` : ''}` +
            (v.offertaAlternativa ? `<br><small>Prezzo ${esc(v.fornitore)} assente nel listino attuale. Stesso modello da <b>${esc(v.offertaAlternativa.fornitore)}</b>: ` +
                `<b>${eur(v.offertaAlternativa.costo_unitario)} netti/pezzo</b> · ${esc(v.offertaAlternativa.disponibilita || 'disponibilità da verificare')}. ` +
                `Il fornitore della scheda resta ${esc(v.fornitore)} fino alla tua conferma.</small>` : '') +
            `</span>` + (v.offertaAlternativa ? `<button type="button" data-offerta-mancante="${i}">Valuta offerta</button>` : '') +
            `<button type="button" data-costo-mancante="${i}">${v.offertaAlternativa ? 'Inserisci costo pagato' : 'Inserisci costo'}</button></div>`).join('') + '</div>';
    }

    // ---------------------------------------------------------------- obiettivo e prezzo (Antonio 29/09)
    // «L'utile va calcolato in base a quanto lo abbiamo venduto … e capire se quel PC è in target con l'utile in
    // base ai costi d'acquisto dei componenti». L'obiettivo è la colonna «Target utile» dell'Excel (utile SRL),
    // lo stesso del GPU Watch; arriva con i dati automatici. Entro 5 € dall'obiettivo l'ordine è in target.
    const TOLLERANZA_OBIETTIVO = 5;

    function valutaObiettivo(srl, obiettivo) {
        if (obiettivo == null || srl == null || isNaN(Number(obiettivo)) || isNaN(Number(srl))) return null;
        const scarto = tonda(Number(srl) - Number(obiettivo));
        return { obiettivo: Number(obiettivo), scarto, inTarget: scarto >= -TOLLERANZA_OBIETTIVO };
    }

    function rigaObiettivo(srl, obiettivo) {
        const v = valutaObiettivo(srl, obiettivo);
        if (!v) return '';
        return v.inTarget
            ? `<div class="riga acc-excel-ok"><span>🎯 Obiettivo utile SRL ${eur(v.obiettivo)}</span><span>✅ in target${v.scarto >= 1 ? ` (+${eur(v.scarto)})` : ''}</span></div>`
            : `<div class="riga acc-excel-sopra"><span>🎯 Obiettivo utile SRL ${eur(v.obiettivo)}</span><span>🔻 sotto di ${eur(-v.scarto)}</span></div>`;
    }

    const dataBreve = (x) => {
        const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(x || ''));
        return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
    };

    // «Venduto il 27/09/2026 a …» e, se oggi la build ha un altro prezzo sul sito, di quanto
    function righeVendita(vendita, data, listinoOggi) {
        const quando = dataBreve(data);
        let html = `<div class="riga"><span>Venduto${quando ? ` il ${quando}` : ''} a (IVA incl.)</span><span>${eur(vendita.totale)}` +
            `${vendita.opzioni || vendita.accessori || vendita.spedizione || vendita.sconti ? ` <small>(${dettaglioVendita(vendita)})</small>` : ''}</span></div>`;
        if (listinoOggi != null && !isNaN(Number(listinoOggi)) && Math.abs(Number(listinoOggi) - vendita.pc) >= 1) {
            const d = tonda(Number(listinoOggi) - vendita.pc);
            html += `<div class="riga"><small>Oggi la build è a ${eur(Number(listinoOggi))} sul sito ` +
                `(${d > 0 ? '+' : ''}${eur(d)} rispetto al prezzo di questo ordine)</small></div>`;
        }
        return html;
    }

    // Antonio 29/09: «avere un'idea chiara se ciò che sto ordinando mi permette di stare in profitto o in
    // negativo». Una riga in testa al riquadro, calcolata sui pezzi della scheda (quello che si ordina).
    function rigaEsito(u, nMancanti, obiettivo) {
        if (nMancanti > 0) {
            return `<div class="acc-esito incompleto">🟠 DA COMPLETARE · ${nMancanti === 1 ? 'manca 1 costo' : `mancano ${nMancanti} costi`}</div>`;
        }
        if (u.lordo < 0) return `<div class="acc-esito neg">🔴 IN PERDITA · ${eur(u.lordo)}</div>`;
        // 01/10: il numero in testa e' l'utile SRL, quello che resta in tasca alla SRL al netto di tutto
        const v = valutaObiettivo(u.srl, obiettivo);
        if (v && !v.inTarget) return `<div class="acc-esito basso">🟡 UTILE SRL ${eur(u.srl)} · sotto obiettivo di ${eur(-v.scarto)}</div>`;
        return `<div class="acc-esito pos">🟢 UTILE SRL ${eur(u.srl)}${v ? ' · in target' : ''}</div>`;
    }

    // 01/10 (#4812, #4822): il cliente ha tolto dal carrello la riga OPZIONI di una scelta a pagamento.
    // Il file dell'automatico porta per ogni PC «non_pagate» (guardia_opzioni dei listini): riga rossa in testa.
    // 07/10: upgrade pagati dal cliente sulla sua pagina personale (ordine «AGGIORNAMENTO ORDINE #xxxx»): l'automatico li
    // ha gia' messi nei pezzi e nel prezzo di questo PC
    // 10/10: «ESPERIENZA ASSEMBLAGGIO IN LIVE» pagata (al checkout o con la pagina upgrade). L'automatico la mette tra i
    // servizi del PC solo se il supplemento è davvero pagato: il team deve concordare data e ora con il cliente.
    function rigaAssemblaggioLive(pc) {
        const s = (pc && Array.isArray(pc.servizi)) ? pc.servizi : [];
        if (!s.some(x => x && x.categoria === 'ASSEMBLAGGIO_LIVE')) return '';
        return `<div class="acc-esito pos acc-live" title="Servizio pagato dal cliente: nessun appuntamento è prenotato in automatico.">` +
            `🎥 ASSEMBLAGGIO IN LIVE PAGATO — concordare data e ora con il cliente prima di montare</div>`;
    }

    function rigaUpgradePagati(pc) {
        const live = rigaAssemblaggioLive(pc);
        const up = (pc && Array.isArray(pc.upgrade_pagati)) ? pc.upgrade_pagati : [];
        if (!up.length) return live;
        const ordini = [...new Set(up.map(u => u.ordine_upgrade).filter(Boolean))].join(', ');
        const voci = up.map(u => `${esc(u.valore)}${u.prezzo != null && !isNaN(Number(u.prezzo)) ? ` (+${eur(Number(u.prezzo))})` : ''}`);
        return live + `<div class="acc-esito pos acc-upgrade-pagati" title="Upgrade pagati dal cliente sulla sua pagina personale (ordine ${esc(ordini)}): sono già nei pezzi e nel prezzo di questo PC. Compra i pezzi nuovi.">` +
            `⬆ UPGRADE PAGATI ${esc(ordini)} · ${voci.join(' · ')}</div>`;
    }

    function rigaNonPagate(pc) {
        const np = (pc && Array.isArray(pc.non_pagate)) ? pc.non_pagate : [];
        if (!np.length) return rigaUpgradePagati(pc);
        const voci = np.map(v => `${esc(v.menu)} ${esc(v.scelta)}${v.prezzo != null && !isNaN(Number(v.prezzo)) ? ` (+${eur(Number(v.prezzo))})` : ''}` +
            (v.pc > 1 ? ` <small>pagata per ${Number(v.pagate) || 0} PC su ${Number(v.pc)}</small>` : ''));
        return rigaUpgradePagati(pc) + `<div class="acc-esito neg acc-non-pagata" title="Il cliente ha tolto dal carrello la riga OPZIONI: la scelta è scritta nell'ordine ma non è pagata. Decidi tu se montare il pezzo di serie o chiedere la differenza.">` +
            `🔴 OPZIONE NON PAGATA · ${voci.join(' · ')}</div>`;
    }

    // Alimentatore della scheda diverso da quello che va comprato oggi (Antonio 29/09, ordine MSI LEVIATHAN
    // elaborato con la regola vecchia: DeepCool 600W al posto di MSI 850W). Si confronta solo l'alimentatore,
    // per potenza e per marca MSI: gli altri pezzi hanno nomi diversi tra scheda e listini (codici Tier One,
    // descrizioni Amazon…) e un confronto per codice darebbe falsi allarmi su quasi tutti gli ordini.
    function wattAlimentatore(x) {
        const s = String(x || '').toUpperCase();
        if (!/[A-Z]/.test(s)) return null;                 // codice solo numerico (Tier One, EAN): non si sa
        const w = /(?<!\d)(\d{3,4})\s*W\b/.exec(s);
        if (w) return Number(w[1]);
        const n = (s.match(/(?<!\d)\d{3,4}(?!\d)/g) || []).map(Number).filter(v => v >= 400 && v <= 1600);
        return n.length ? n[0] : null;
    }
    const alimentatoreMsi = (x) => /\bMSI\b|\bMAG\b|\bMPG\b|\bMEG\b/.test(String(x || '').toUpperCase());

    function pezziDiversi(righeScheda, auto) {
        if (!auto || !Array.isArray(auto.pezzi)) return [];
        const p = auto.pezzi.find(x => x.tipo === 'PSU');
        if (!p || p.fisso) return [];
        const giustoNome = [p.manuale && p.manuale.codice, p.manuale && p.manuale.descrizione,
            p.auto && p.auto.codice, p.auto && p.auto.descrizione].filter(Boolean).join(' ');
        const wGiusto = wattAlimentatore(giustoNome);
        const out = [];
        for (const r of righeScheda) {
            if (['MONITOR','TASTIERA','MOUSE','CUFFIE','KIT GAMING'].includes(r.tipo)) continue;
            if ((TIPI[r.tipo] || r.tipo) !== 'PSU' || !r.ean) continue;
            const wScheda = wattAlimentatore(r.ean);
            const pocaPotenza = wGiusto != null && wScheda != null && wScheda < wGiusto;
            const nonMsi = alimentatoreMsi(giustoNome) && /[A-Z]/i.test(r.ean) && !alimentatoreMsi(r.ean);
            if (!pocaPotenza && !nonMsi) continue;
            const m = p.manuale || {};
            const giusto = `${m.codice || (p.auto && p.auto.codice) || ''}` +
                `${p.auto && p.auto.costo != null ? ` (oggi ${eur(p.auto.costo)} da ${p.auto.fornitore})` : ''}`;
            out.push({ tipo: p.nome_tipo || 'Alimentatore', scheda: r.ean, giusto,
                costoGiusto: p.auto && p.auto.costo != null ? p.auto.costo : null,
                motivo: pocaPotenza ? `${wScheda}W invece di ${wGiusto}W` : 'serve un alimentatore MSI' });
        }
        return out;
    }

    // Utile se si compra il pezzo giusto al posto di quello della scheda (null se manca un costo)
    function utileConPezziGiusti(prezzo, costo, diversi, costiRiga, vendita = null) {
        if (!diversi.length) return null;
        let delta = 0;
        for (const d of diversi) {
            const r = (costiRiga || []).find(x => (TIPI[x.tipo] || x.tipo) === 'PSU' && x.ean === d.scheda);
            if (!r || r.costo == null || d.costoGiusto == null) return null;
            delta += d.costoGiusto - r.costo;
        }
        return utile(prezzo, costo + delta, vendita);
    }

    function righePezziDiversi(lista, uGiusto) {
        if (!lista.length) return '';
        return `<div class="acc-avvisi">⚠ Alimentatore da cambiare:<br>` +
            lista.map(x => `<b>${esc(x.tipo)}</b>: nella scheda ${esc(x.scheda)} → da ordinare ${esc(x.giusto)}` +
                (x.motivo ? ` <small>(${esc(x.motivo)})</small>` : '')).join('<br>') +
            (uGiusto ? `<br>Con l'alimentatore giusto: utile ${eur(uGiusto.lordo)} · SRL ${eur(uGiusto.srl)}` : '') +
            `<br><small>Se non è ancora stato comprato, cambialo nella scheda.</small></div>`;
    }

    // Costo di oggi del pezzo com'e' scritto nella scheda (dati automatici «per_codice», 29/09): serve per i
    // pezzi presi fuori da distinte e mappature, per esempio il processore di TIER ONE col suo codice.
    function costoScheda(dati, ean, fornitore) {
        const c = chiave(ean);
        if (!dati || !dati.per_codice || !c) return null;
        return dati.per_codice[`${String(fornitore || '').toUpperCase().trim()}|${c}`] || null;
    }

    // Antonio 02/10 (#4821: «nella scheda l'assemblatore vede solo MONLG-GAM0046»): il monitor venduto a parte entra
    // nella scheda con lo SKU di Shopify, che e' il codice del fornitore (MONLG-GAM0046 = LG 34G630A-B di ACTION), e
    // senza fornitore. Se un listino ha proprio quel codice, il pezzo e' quello: fornitore, nome e costo di listino.
    function pezzoDelCodice(dati, codice) {
        const s = costoScheda(dati, codice, '');
        return s && s.fornitore && chiave(s.codice) && chiave(s.codice) === chiave(codice) ? s : null;
    }

    // Nome leggibile di un codice della scheda: la riga dell'ordine Shopify con quello SKU (es. «LG 34G630A-B -
    // Monitor gaming 34" UltraWide QHD»), altrimenti la descrizione del listino con lo stesso codice.
    function nomeDaCodice(dati, codice, ordine, tipo = null) {
        const k = chiave(codice);
        if (!k) return null;
        const pezzo = pezzoDelCodice(dati, codice);
        const righe = ordine && Array.isArray(ordine.line_items) ? ordine.line_items : [];
        const li = righe.find(l => chiave(l && l.sku) === k);
        // Il codice di un PC non e' mai il nome di un suo componente.
        // Per MONITOR estraiamo quello incluso; gli altri tipi restano da risolvere.
        const pc = li && (window.MontaggioExport?.rigaPc(li) || /\bPC\s+GAMING\b|^\s*(?:BUNDLE|SETUP)\b/i.test(li.name || li.title || ''));
        if (pc) {
            if (String(tipo || '').toUpperCase() !== 'MONITOR') return null;
            const nome = typeof getMonitorDisplayValue === 'function' ? getMonitorDisplayValue(li)
                : window.MontaggioExport?.monitorIncluso(li);
            return nome && nome !== 'Generico (AMAZON)' ? { nome, fornitore: '', fonte: 'monitor_incluso' } : null;
        }
        const nome = li ? String(li.name || li.title || '').trim() : '';
        if (nome) return { nome, fornitore: pezzo ? pezzo.fornitore : '', fonte: 'ordine' };
        if (pezzo && pezzo.descrizione && chiave(pezzo.descrizione)!==k) return {nome:pezzo.descrizione,fornitore:pezzo.fornitore,fonte:'listino'};
        // Identità documentate: ACTION del 15/09/2026 (F186/R166), ABACO DPAG300.
        // Solo etichetta: nessun recupero di prezzi, stock o offerta storici.
        const nomiStorici={
            VGAASUATI0472:{nome:'Asus Dual RX 7800 XT 16G graphics card',fornitore:'ACTION'},
            DPAG300:{nome:'DeepCool AG300 AIR (R-AG300-BKNNMN-G)',fornitore:'ABACO'}
        };
        if (nomiStorici[k]) return {...nomiStorici[k],fonte:'identita_storica'};
        return null;
    }

    // Ultima stima: il pezzo dello stesso tipo che l'automatico sceglie oggi per quest'ordine (stesso chip)
    function costoEquivalente(auto, tipo, salvati) {
        if (!auto || !Array.isArray(auto.pezzi)) return null;
        const t = TIPI[tipo] || tipo;
        const p = auto.pezzi.find(x => x.tipo === t);
        return p ? costoPezzo(p, salvati || {}).costo : null;
    }

    // Antonio 29/09: «le nuovissime varianti GPO che ci stanno sull'Excel non ci sono sul gestionale?». Le
    // opzioni nuove (connettivita' Wi-Fi, ventole RGB, scatole, Office…) non hanno una riga nella scheda:
    // l'automatico le conosce (pezzi fissi con il loro costo). Si mostrano sotto la scheda come pezzi da
    // comprare o preparare e il loro costo entra nell'utile dell'ordine.
    const TIPI_EXTRA = ['WIFI', 'VENTOLE', 'SERVIZIO', 'SOFTWARE', 'ACCESSORIO', 'SSD_EXTRA'];
    const TIPO_SCHEDA_EXTRA = { 'KIT GAMING': 'ACCESSORIO', KIT: 'ACCESSORIO', SEDIA: 'ACCESSORIO', SCRIVANIA: 'ACCESSORIO' };
    const VOCE_PERSONALIZZATA = { WIFI: /WI-?FI|BLUETOOTH/i, VENTOLE: /VENTOL/i, SERVIZIO: /SCATOL/i,
        SOFTWARE: /OFFICE|SOFTWARE|WINDOWS/i, ACCESSORIO: /KIT|SEDIA|SCRIVANIA|MOUSE|TASTIERA/i };
    const ICONA_EXTRA = { WIFI: '📶', VENTOLE: '🌀', SERVIZIO: '📦', SOFTWARE: '💿', ACCESSORIO: '🎮' };

    function extraOrdine(auto, tipiScheda, vociPersonalizzate, salvati) {
        if (!auto || !Array.isArray(auto.pezzi)) return [];
        const presenti = new Set((tipiScheda || []).map(t => TIPO_SCHEDA_EXTRA[t] || TIPI[t] || t));
        return auto.pezzi.filter(p => TIPI_EXTRA.includes(p.tipo) && !presenti.has(p.tipo)).map(p => {
            const re = VOCE_PERSONALIZZATA[p.tipo];
            const f = p.fisso || {};
            return {
                tipo: p.tipo, nome: p.nome_tipo || p.tipo,
                descrizione: f.descrizione || p.cliente || (p.manuale && p.manuale.codice) || '',
                fornitore: f.fornitore || (p.auto && p.auto.fornitore) || '',
                costo: costoPezzo(p, salvati || {}).costo, chiave: chiaveFisso(p),
                personalizzata: Boolean(re) && (vociPersonalizzate || []).some(v => re.test(`${v.name || ''} ${v.value || ''}`)),
                // 01/10: per la riga nella scheda: cosa ha scelto il cliente e se l'automatico ha trovato il pezzo
                scelta: p.cliente || f.descrizione || (p.manuale && p.manuale.codice) || '',
                pezzo: f.descrizione || (p.auto && (p.auto.descrizione || p.auto.codice)) || '',
                codice: (p.auto && p.auto.codice) || '', accoppiata: Boolean(p.fisso || p.auto)
            };
        });
    }

    function righeExtra(lista) {
        if (!lista.length) return '';
        return `<div class="acc-extra"><div><b>➕ Opzioni del cliente fuori scheda</b> <small>(da comprare o preparare)</small></div>` +
            lista.map((x, i) => `<div class="riga"><span>${ICONA_EXTRA[x.tipo] || '•'} <b>${esc(x.nome)}</b>: ${esc(x.descrizione)}` +
                `${x.fornitore ? ` <small>· ${esc(x.fornitore)}</small>` : ''}` +
                `${x.personalizzata ? ' <small>· già tra le voci personalizzate</small>' : ''}</span><span>` +
                (x.costo == null ? `<a data-extra="${i}" class="acc-incompleto" title="Inserisci il costo netto (vale per tutti gli ordini)">costo da inserire</a>`
                    : (x.costo === 0 ? 'nessun costo' : eur(x.costo))) + `</span></div>`).join('') + `</div>`;
    }

    // Distinta da montare != distinta acquistata. Nessuna scrittura di componenti/stock:
    // il pagamento riconciliato per linea e unità è la fonte comune per tutti gli operatori.
    const TIPI_UPGRADE_MONTAGGIO = {
        DISSIPATORE: 'COOLER', CONNETTIVITA: 'WIFI', VENTOLERGB: 'VENTOLE',
        ARCHIVIAZIONEAGGIUNTIVA: 'SSD_EXTRA', SOFTWARE: 'SOFTWARE'
    };
    const montaggiDOM = new WeakMap();

    function requisitoUpgradeUguale(tipo, descrizione, scelta) {
        if (tipo !== 'COOLER') return chiave(descrizione) === chiave(scelta);
        const s = String(scelta || '').toUpperCase(), d = String(descrizione || '').toUpperCase();
        const mm = /(?:240|360)\s*MM/.exec(s);
        if (mm) return d.replace(/\s/g, '').includes(mm[0].replace(/\s/g, '')) &&
            (!/DISPLAY|LED|LCD/.test(s) || /DISPLAY|LED|LCD/.test(d));
        return /AK400/.test(s) && /AK400/.test(d) && /DIGITAL|DISPLAY|LCD/.test(d);
    }

    function upgradePagatiDellUnita(auto) {
        const out = [];
        for (const u of (auto && auto.upgrade_pagati) || []) {
            if (!u || !u.ordine_upgrade || !u.valore) continue;
            if (u.unita != null && Number(u.unita) !== Number(auto.unita || 0)) continue;
            if (u.unita == null && Number(auto.pc_totale || auto.quantita || 1) > 1) continue;
            if (u.linea_id && auto.linea_id && String(u.linea_id).split('/').pop() !== String(auto.linea_id).split('/').pop()) continue;
            out.push(u);
        }
        return out;
    }

    function scelteUpgradeMontaggio(auto) {
        const ultime = new Map();
        for (const u of upgradePagatiDellUnita(auto)) {
            const k = s => chiave(String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
            const tipo = TIPI_UPGRADE_MONTAGGIO[k(u.categoria)] || TIPI_UPGRADE_MONTAGGIO[k(u.chiave)];
            if (tipo) ultime.set(tipo, u); // elenco cronologico già riconciliato dal motore
        }
        return ultime;
    }

    function pianoMontaggioUpgrade(auto, righeScheda, salvati) {
        const out = [];
        const ultime = scelteUpgradeMontaggio(auto);
        for (const [tipo, u] of ultime) {
            const precedenti = (righeScheda || []).filter(r => (TIPI[r.tipo] || r.tipo) === tipo);
            if (precedenti.length !== 1) continue; // le aggiunte assenti restano nel percorso extraOrdine
            const r = precedenti[0];
            if (requisitoUpgradeUguale(tipo, `${r.ean || ''} ${r.nome || r.descrizione || ''}`, u.valore)) continue;
            const p = (auto.pezzi || []).find(x => x.tipo === tipo &&
                (chiave(x.cliente) === chiave(u.valore) || requisitoUpgradeUguale(tipo, x.cliente, u.valore)));
            const colori = window.MontaggioExport;
            const liquido = tipo === 'COOLER' && /LIQUID|\bAIO\b/i.test(u.valore);
            const coloreCase = liquido && colori
                ? colori.coloreCase(righeScheda.map(riga => ({
                    ...riga, nome: riga.nome || riga.descrizione
                })))
                : '';
            const colore = (liquido && colori?.colore(u.valore)) ||
                (['BLACK', 'WHITE'].includes(coloreCase) ? coloreCase : '');
            const a = p && p.auto;
            const testoModello = a ? `${a.descrizione || ''} ${a.codice || ''}` : '';
            const modelloValido = a && a.codice && requisitoUpgradeUguale(tipo, testoModello, u.valore) &&
                (!colore || colori.colore(testoModello) === colore);
            const costo = p && (!a || modelloValido) ? costoPezzo(p, salvati || {}).costo : null;
            const nome = modelloValido ? a.descrizione || a.codice : u.valore;
            const descrizione = colore && !colori.colore(nome) ? `${nome} — ${colori.nomeColore(colore)}` : nome;
            out.push({ tipo, precedente: { ...r }, scelta: u.valore, ordine: u.ordine_upgrade,
                codice: modelloValido ? a.codice : u.valore,
                descrizione, colore,
                fornitore: modelloValido ? a.fornitore || '' : (p && p.fisso && p.fisso.fornitore) || '',
                costo: costo == null ? null : costo, stimato: true,
                ...(p?.riferimento_costo && p.costo_inserito == null ? {fonte:p.riferimento_costo.fonte,riferimento:p.riferimento_costo} : {}),
                modelloDaConfermare: !modelloValido });
        }
        return out;
    }

    function mostraMontaggioUpgrade(orderId, lista) {
        for (const row of righe(orderId)) {
            const span = row.querySelector('.component-name-display'), badge = row.querySelector('.supplier-badge-clickable');
            if (!span) continue;
            const prima = montaggiDOM.get(row);
            if (prima) {
                span.textContent = prima.nome; span.dataset.ean = prima.ean; span.title = prima.title;
                if (badge) { badge.dataset.supplier = prima.fornitore; badge.textContent = prima.ab; badge.style.cssText = prima.stile; }
                delete row.dataset.accPaid; delete row.dataset.accAuto;
                delete span.dataset.manEan; delete span.dataset.manName;
                if (badge) delete badge.dataset.manSupplier;
                montaggiDOM.delete(row);
            }
            const x = (lista || []).find(x => x.tipo === (TIPI[row.dataset.componentType] || row.dataset.componentType));
            if (!x) continue;
            montaggiDOM.set(row, { ...manualeDellaRiga(row), title: span.title,
                ab: badge ? badge.textContent : '', stile: badge ? badge.style.cssText : '' });
            span.dataset.manEan = span.dataset.ean; span.dataset.manName = span.textContent;
            if (badge) badge.dataset.manSupplier = badge.dataset.supplier || '';
            row.dataset.accAuto = '1'; row.dataset.accPaid = '1';
            span.dataset.ean = x.codice; span.textContent = x.descrizione;
            span.title = `Da montare: ${x.colore ? x.descrizione : x.scelta}\nUpgrade pagato ${x.ordine}\nModello/acquisto da confermare. Distinta acquistata conservata.`;
            if (badge) {
                badge.dataset.supplier = x.fornitore;
                badge.textContent = x.fornitore ? (typeof getSupplierAbbreviation === 'function' ? getSupplierAbbreviation(x.fornitore) : x.fornitore.slice(0, 2)) : '--';
                badge.style.background = 'rgba(46,204,113,.15)'; badge.style.color = '#237847'; badge.style.borderColor = '#9bd4af';
            }
            if (!row.dataset.accPaidGuard) {
                row.dataset.accPaidGuard = '1';
                row.addEventListener('click', ev => {
                    if (row.dataset.accPaid !== '1') return;
                    ev.preventDefault(); ev.stopImmediatePropagation();
                    avvisa('Upgrade pagato: distinta di montaggio separata. L’acquisto precedente resta nello storico; verifica il nuovo pezzo nel riquadro Upgrade.', 'info');
                }, true);
            }
        }
    }

    function dettagliMontaggioUpgrade(lista) {
        return (lista || []).map(x => `<div class="acc-upgrade-montaggio"><b>DA MONTARE · ${esc(x.tipo)}</b>` +
            `<div>${esc(x.colore ? x.descrizione : x.scelta)} <small>· pagato ${esc(x.ordine)}</small></div>` +
            `<div><small>${x.modelloDaConfermare ? 'Modello e disponibilità da confermare' : `Proposta: ${esc(x.fornitore)} ${esc(x.codice)}`}` +
            ` · costo ${x.costo == null ? 'da verificare' : `stimato ${eur(x.costo)} netti, non acquisto confermato`}</small></div>` +
            `<div><b>NON MONTARE:</b> ${esc(x.precedente.descrizione || x.precedente.nome || x.precedente.ean)}` +
            `<br><small>${x.precedente.fonte === 'acquistato' ? `Acquisto conservato (${eur(x.precedente.costo)} netti). Pezzo in più per il magazzino; ricezione da verificare.` : 'Distinta precedente conservata. Se già acquistato, pezzo in più per il magazzino; acquisto e ricezione da verificare.'}</small></div></div>`).join('') +
            `<div class="acc-nota">Il conto conserva il costo del pezzo precedente e aggiunge il costo stimato del nuovo. È provvisorio: nessun accredito automatico per il surplus e nessuna variazione delle giacenze.</div>`;
    }

    // Antonio 01/10: «tutte le varianti che sceglie il cliente devono sempre vedersi nella scheda prodotto, esattamente
    // come gli altri componenti, così che possa vedere rapidamente che l'accoppiamento ha funzionato». Le opzioni senza
    // una riga nella scheda (Wi-Fi, ventole, scatole, Office…) diventano righe uguali ai componenti, con il fornitore del
    // pezzo trovato; «⚠ senza pezzo» se l'automatico non l'ha trovato. Solo vista: non vanno nel database.
    function righeOpzioniScheda(orderId, lista) {
        const cont = typeof document !== 'undefined' ? document.getElementById(`components-${orderId}`) : null;
        if (!cont) return 0;
        cont.querySelectorAll('.acc-riga-opzione').forEach(x => x.remove());
        let n = 0;
        for (const x of lista || []) {
            if (x.personalizzata) continue;                       // c'e' gia' come voce personalizzata
            const forn = String(x.fornitore || '').toUpperCase().trim();
            const ab = forn ? (typeof getSupplierAbbreviation === 'function' ? getSupplierAbbreviation(forn) : forn.slice(0, 2)) : '--';
            const col = COLORI[forn] || '#95a5a6';
            const riga = document.createElement('div');
            riga.className = 'acc-riga-opzione';
            riga.dataset.exportType = x.tipo;
            riga.dataset.exportValue = x.scelta || x.pezzo || '';
            riga.title = [`Scelta del cliente: ${x.scelta}`, x.pezzo ? `Pezzo: ${x.pezzo}` : 'Nessun pezzo trovato dall\'automatico',
                forn ? `Fornitore: ${forn}` : '', x.costo == null ? 'Costo da inserire' : (x.costo === 0 ? 'Nessun costo' : `Costo netto ${eur(x.costo)}`)].filter(Boolean).join('\n');
            riga.innerHTML = `<div class="acc-opz-testo"><strong>${esc(String(x.nome || x.tipo).toUpperCase())}:</strong>` +
                `<span>${esc(x.scelta || x.pezzo)}</span>${x.accoppiata ? '' : '<em class="acc-incompleto">⚠ senza pezzo</em>'}</div>` +
                `<span class="acc-opz-forn" style="background:${col}33;color:${forn ? col : '#95a5a6'};border-color:${col}66">${esc(ab)}</span>`;
            cont.appendChild(riga);
            n++;
        }
        return n;
    }

    // Pezzo della scheda che e' quello a magazzino (es. DeepCool PN850-D, non piu' a listino): prezzo pagato
    function costoMagazzino(auto, tipo, ean) {
        if (!auto || !Array.isArray(auto.pezzi)) return null;
        const t = TIPI[tipo] || tipo;
        const p = auto.pezzi.find(x => x.tipo === t);
        if (!p || !p.mag || !p.mag.def || p.mag.def.costo == null) return null;
        return chiave(p.manuale && p.manuale.codice) === chiave(ean) ? costoDelPrelievo(p) : null;
    }

    // Pezzo che l'automatico consiglia oggi per quel tipo (piu' economico o disponibile): {costo, fornitore, descrizione}
    function consigliato(auto, tipo, salvati) {
        if (!auto || !Array.isArray(auto.pezzi)) return null;
        const t = TIPI[tipo] || tipo;
        const p = auto.pezzi.find(x => x.tipo === t);
        if (!p || !p.auto) return null;
        const c = costoPezzo(p, salvati || {}).costo;
        return c == null ? null : { costo: c, fornitore: p.auto.fornitore || '', descrizione: p.auto.descrizione || p.auto.codice || '' };
    }

    // Antonio 30/09: «ste schermate sono troppo confusionarie, non capisco». Il conto dell'ordine come uno
    // scontrino, dall'alto in basso. 01/10: «il nostro utile è quello che rimane nelle tasche della SRL già al netto di
    // tutto»: pagato, meno IVA, commissioni e costi = utile prima delle tasse; meno il 30% = UTILE SRL, l'ultima riga.
    function contoOrdine(vendita, costi, nMancanti, obiettivo) {
        const p = vendita.totale;
        const iva = tonda(p - (Number.isFinite(vendita.imponibile) ? vendita.imponibile : p / IVA)), comm = tonda(p * COMMISSIONI);
        const riga = (testo, valore, classe) => `<div class="riga${classe ? ' ' + classe : ''}"><span>${testo}</span><span class="val">${valore}</span></div>`;
        let h = riga(`Pagato dal cliente${dataBreve(vendita.data) ? ` il ${dataBreve(vendita.data)}` : ''}`, eur(p), 'pagato') +
            (vendita.opzioni || vendita.accessori || vendita.spedizione || vendita.sconti ? `<div class="riga nota"><span>${dettaglioVendita(vendita)}</span></div>` : '') +
            ((vendita.altri || []).length ? `<div class="riga nota"><span>⚠ Nell'ordine anche: ${vendita.altri.map(a => `${esc(a.nome)} (${eur(a.prezzo)})`).join(', ')} — non contati qui: il costo non è nella scheda</span></div>` : '') +
            (vendita.rimborsato ? `<div class="riga nota"><span>⚠ Ordine con un rimborso su Shopify: controlla l'importo</span></div>` : '') +
            riga(`− IVA ${vendita.iva_vendita ? Math.round(vendita.iva_vendita.aliquota*100)+'%' : '22%'}${vendita.iva_vendita?.fonte==='confermata utente' ? ' · confermata da te' : ''}`, eur(-iva), 'meno') +
            riga('− Scalapay e commissioni 4,5%', eur(-comm), 'meno');
        for (const c of costi) if (c.valore || c.sempre) h += riga(`− ${c.testo}`, eur(-c.valore), 'meno');
        if (nMancanti > 0) {
            return h + riga('= Utile SRL', `<span class="acc-incompleto">da calcolare: ${vendita.iva_vendita?.da_verificare ? 'verifica le aliquote IVA dell’ordine' : nMancanti === 1 ? 'manca 1 costo' : `mancano ${nMancanti} costi`}</span>`, 'finale');
        }
        const u = utile(p, costi.reduce((t, c) => t + (c.valore || 0), 0), vendita);
        h += riga('= Utile prima delle tasse', eur(u.lordo), 'sub');
        if (u.lordo > 0) h += riga(`− Tasse ${Math.round((1 - QUOTA_SRL) * 100)}%`, eur(tonda(u.srl - u.lordo)), 'meno');
        h += riga(vendita.provvisorio ? '= UTILE SRL PREVISTO <small>costi da confermare</small>' : '= UTILE SRL <small>in tasca, al netto di tutto</small>', `<span class="${u.srl >= 0 ? 'acc-pos' : 'acc-neg'}">${eur(u.srl)}</span>`, 'finale');
        const v = valutaObiettivo(u.srl, obiettivo);
        if (v) h += riga(`🎯 Obiettivo ${eur(v.obiettivo)}`, v.inTarget ? `✅ in target${v.scarto >= 1 ? ` (+${eur(v.scarto)})` : ''}`
            : `<span class="acc-neg">🔻 sotto di ${eur(-v.scarto)}</span>`, 'obiettivo');
        return h;
    }

    const NOME_FONTE = { acquistato: 'prezzo pagato (acquisto confermato)', listino: '', inserito: 'inserito da te', fisso: 'budget previsto', magazzino: 'a magazzino: prezzo pagato', riferimento_magazzino: 'costo pagato di riferimento; prelievo da confermare', riferimento_sostituzione: 'ultimo prezzo scelto: quotazione corrente da verificare',
        budget:'budget previsto, prezzo effettivo da confermare', riferimento_excel:'riferimento Excel, non quotazione attuale', riferimento_altro:'stima da altro fornitore, cambio da confermare',
        altro: 'stimato: stesso pezzo, prezzo di un altro fornitore',
        stima: 'stimato col pezzo consigliato: questo non ha un prezzo di listino' };

    // Come si paga un pezzo (Antonio 02/10: «il prezzo qua è iva esclusa o iva inclusa in base a se intermediario o
    // meno»). Il costo nei conti e' sempre netto (IVA esclusa), con le regole di GPU Watch: ACTION, OMEGA, TIER ONE e
    // CASEKING tramite l'intermediario = listino + 10% pagato IVA inclusa (netto = pagato / 1,22); le loro CPU dirette
    // in reverse charge (art. 17) = listino; i distributori italiani = listino + IVA 22% detraibile.
    const CANALE_INT = ['ACTION', 'OMEGA', 'TIER ONE', 'CASEKING'];
    const CANALE_DIST = ['ABACO', 'RUNNER', 'ESPRINET', 'BREVI', 'FOCELDA', 'NAVY BLUE'];
    function comeSiPaga(fornitore, tipo, netto) {
        const f = String(fornitore || '').toUpperCase().trim();
        if (netto == null || isNaN(Number(netto))) return '';
        const n = Number(netto);
        if (CANALE_INT.includes(f)) {
            if ((TIPI[tipo] || tipo) === 'CPU') return `${f}: CPU diretta, costo netto uguale al listino`;
            const pagato = tonda(n * IVA);
            return `costo netto d’acquisto ${eur(n)}; listino fornitore ${eur(tonda(pagato / 1.10))}; intermediario +10% = ${eur(pagato)} IVA inclusa`;
        }
        if (CANALE_DIST.includes(f)) return `${f}: costo netto uguale al listino (${eur(n)})`;
        return '';
    }

    // Pezzo per pezzo (aperto a richiesta): quanto costa oggi, da dove viene il numero e se c'e' di meglio
    function corpoPezzi(righeConto, confermato, conCambio) {
        if (!righeConto.length) return '<div class="acc-nota">Nessun pezzo nella scheda.</div>';
        return `<div class="acc-nota">${confermato ? 'Prezzi netti pagati' : 'Prezzi netti di oggi'} (IVA esclusa), pezzo per pezzo</div>` +
            righePezziConto(righeConto, conCambio && !confermato);
    }

    function dettaglioPezzi(righeConto, confermato) {
        if (!righeConto.length) return '';
        const corpo = righePezziConto(righeConto);
        return `<details class="acc-dettaglio"><summary>🔍 Pezzo per pezzo (${confermato ? 'prezzi netti pagati' : 'prezzi netti di oggi'})</summary>${corpo}</details>`;
    }

    function righePezziConto(righeConto, conCambio) {
        return righeConto.map((r, i) => {
            const nome = r.descrizione || r.nome || r.ean || '';
            const val = r.costo == null ? '<span class="acc-incompleto">manca</span>' : `${r.fonte === 'stima' || r.fonte === 'altro' ? '≈ ' : ''}${eur(r.costo)}`;
            const info = [r.ean && chiave(r.ean) !== chiave(nome) ? `codice ${esc(r.ean)}` : '',
                r.fonte === 'listino' ? esc(comeSiPaga(r.fornitore, r.tipo, r.costo)) : ''].filter(Boolean).join(' · ');
            let sotto = [info, NOME_FONTE[r.fonte] ? esc(NOME_FONTE[r.fonte]) +
                (r.fonte === 'riferimento_sostituzione' && r.prezzo_il ? ` · scelto il ${esc(dataBreve(r.prezzo_il))}` : '') : ''].filter(Boolean).map(x => `<small>${x}</small>`).join('<br>');
            const c = r.consigliato;
            if (c && r.costo != null && r.costo - c.costo >= 1 && r.fonte !== 'stima') {
                const d = String(c.descrizione || '');
                sotto += `${sotto ? '<br>' : ''}<small>💡 consigliato: ${esc(c.fornitore)} ${esc(d.length > 48 ? d.slice(0, 47) + '…' : d)} a ${eur(c.costo)} ` +
                    `(<b>−${eur(tonda(r.costo - c.costo))}</b>)</small>`;
            }
            const cambia = conCambio && r.ean && !SENZA_PEZZO.test(String(r.ean).trim()) && r.fonte !== 'acquistato'
                ? `<button type="button" class="acc-cambia" data-cambia="${i}" title="Scegli un altro pezzo dal Buyer Desk: per questo ordine o anche per gli altri con lo stesso pezzo">🔁 Cambia</button>` : '';
            const costoEditabile = r.fonte !== 'acquistato' && r.ean
                ? `<button type="button" class="acc-cambia" data-costo-riga="${i}">${r.costo == null ? 'Inserisci costo' : 'Modifica costo'}</button>` : '';
            return `<div class="acc-pezzo"><div class="riga"><span><b>${esc(r.tipo)}</b> · ${esc(r.fornitore || '')} ${esc(nome)}</span><span>${val}</span></div>` +
                `${sotto || cambia || costoEditabile ? `<div class="acc-pezzo-sotto"><div>${sotto}</div>` +
                    `<div class="acc-azioni-pezzo" role="group" aria-label="Azioni ${esc(r.tipo)}">${cambia}${costoEditabile}</div></div>` : ''}</div>`;
        }).join('');
    }

    // L'utile si scrive solo se ci sono i costi di tutti i pezzi: con costi mancanti sarebbe gonfiato (29/09)
    function rigaUtile(u, nMancanti) {
        if (nMancanti > 0) {
            return `<div class="riga forte"><span>Utile</span><span class="acc-incompleto">da calcolare: ` +
                `${nMancanti === 1 ? 'manca 1 costo' : `mancano ${nMancanti} costi`}</span></div>`;
        }
        return `<div class="riga forte"><span>Utile</span><span class="${u.lordo >= 0 ? 'acc-pos' : 'acc-neg'}">${eur(u.lordo)} · SRL ${eur(u.srl)}</span></div>`;
    }

    function proprieta(li) {
        const out = {};
        for (const p of (Array.isArray(li.properties) ? li.properties : [])) out[p.name] = p.value;
        return out;
    }

    // Quanto ha pagato davvero il cliente per questo PC (IVA inclusa). Antonio 02/10 (#4821: «vedi su Shopify a quanto è
    // stato realmente venduto»): riga del PC + righe «OPZIONI» collegate, meno gli sconti; + kit gaming e monitor che il
    // gestionale mette nella scheda di questo PC (stessa regola di multi-order-handler: un PC prende tutti, piu' PC
    // uno a testa); + spedizione pagata dal cliente (diviso tra i PC dell'ordine). Gli altri articoli dell'ordine non
    // entrano: il loro costo non e' nella scheda (si elencano per non perderli di vista).
    function prezzoVendita(orderId, ordini, auto, ordiniRecenti) {
        if (String(orderId).startsWith('MANUAL_')) {
            const vendita = proprietaOrdine(orderId)[K_VENDITA_MANUALE];
            const totale = vendita?.totale;
            if (!Number.isFinite(totale) || totale < 0) return null;
            const regime = ivaVendita(orderId, null, null);
            return { totale, pc: totale, imponibile: totale / (1 + regime.aliquota),
                iva_vendita: regime, data: vendita.il, manuale: true };
        }
        const [idBase, n] = String(orderId).split('.');
        const ord = (ordini || []).find(o => String(o.id) === idBase);
        if (!ord || !Array.isArray(ord.line_items)) return null;
        const nomeLi = (li) => li.name || li.title || '';
        const ePc = (li) => {
            const nome = nomeLi(li);
            if (/^OPZIONI\b/i.test(nome)) return false;
            if (nome.toUpperCase().includes('PC GAMING')) return true;
            return typeof identifyPCConfig === 'function' && identifyPCConfig(nome, true, li.product_id ?? li.productId) !== null;
        };
        const quante = (li) => typeof shopifyItemQuantity === 'function' ? shopifyItemQuantity(li)
            : Math.max(0, Number(li.current_quantity ?? li.quantity ?? 1));
        const sconto = (li) => (Array.isArray(li.discount_allocations) ? li.discount_allocations : [])
            .reduce((t, d) => t + (parseFloat(d.amount) || 0), 0) * quante(li) / Math.max(1, Number(li.quantity) || 1);
        const lordo = (li) => (parseFloat(li.price) || 0) * quante(li);
        const netto = (li) => lordo(li) - sconto(li);                                         // riga intera, sconti tolti
        const pcs = [];
        for (const li of ord.line_items) if (ePc(li)) for (let i = 0; i < quante(li); i++) pcs.push(li);
        const indice = (parseInt(n, 10) || 1) - 1;
        const pc = pcs[indice];
        if (!pc) return null;
        const usate = new Set(pcs);
        const gruppo = proprieta(pc)._gpo_product_group;
        let opzioni = 0, sconti = sconto(pc) / (quante(pc) || 1);
        const righeOpzioni = [];
        for (const li of ord.line_items) {
            const padre = proprieta(li)._gpo_parent_product_group;
            if (padre) usate.add(li);
            if (!gruppo || li === pc || padre !== gruppo) continue;
            const q = 1 / (quante(pc) || 1);                                            // quota di un PC
            opzioni += lordo(li) * q;
            sconti += sconto(li) * q;
            righeOpzioni.push(nomeLi(li));
        }
        // Stesse unità e stesse assegnazioni della distinta (tastiera e mouse restano distinti).
        const eKit = (li) => !ePc(li) && !proprieta(li)._gpo_parent_product_group && (typeof isKitGamingLineItem === 'function'
            ? isKitGamingLineItem(nomeLi(li), li.product_id ?? li.productId) : /\bKIT\s+GAMING\b/i.test(nomeLi(li)));
        const eMonitor = (li) => !ePc(li) && !eKit(li) && !proprieta(li)._gpo_parent_product_group && (typeof isMonitorLineItem === 'function'
            ? isMonitorLineItem(li) : /\bMONITOR\b/i.test(nomeLi(li)));
        let accessori = 0;
        const righeAccessori = [];
        if (typeof shopifyAccessoryAssignments === 'function') {
            const mie = shopifyAccessoryAssignments(ord)[indice] || [];
            for (const a of mie) {
                const li = ord.line_items.find((l, i) => String(l.id || `line-${i}`) === String(a.sourceLineId));
                if (!li) continue;
                usate.add(li);
                if (proprieta(li)._gpo_parent_product_group) continue;
                accessori += (parseFloat(li.price) || 0) * a.quantity;
                sconti += sconto(li) / Math.max(1, quante(li)) * a.quantity;
                righeAccessori.push(nomeLi(li));
            }
            for (const li of ord.line_items) if (typeof shopifyAccessoryType === 'function' && shopifyAccessoryType(li)) usate.add(li);
        } else for (const tipo of [eKit, eMonitor]) {
            const unitaAcc = [];
            for (const li of ord.line_items) if (tipo(li)) { usate.add(li); for (let i = 0; i < quante(li); i++) unitaAcc.push(li); }
            const mie = pcs.length === 1 ? unitaAcc : (unitaAcc[indice] ? [unitaAcc[indice]] : []);
            for (const li of mie) { accessori += parseFloat(li.price) || 0; sconti += sconto(li) / (quante(li) || 1); righeAccessori.push(nomeLi(li)); }
        }
        // spedizione (e altri costi dell'ordine pagati dal cliente): totale dell'ordine meno le righe
        const totaleOrdine = parseFloat(ord.current_total_price ?? ord.total_price);
        const righeTot = ord.line_items.reduce((t, li) => t + netto(li), 0);
        const residuo = !isNaN(totaleOrdine) ? tonda(totaleOrdine - righeTot) : 0;
        const ripartisci = n => (Math.floor(Math.round(n * 100) / pcs.length) +
            (indice < Math.round(n * 100) % pcs.length ? 1 : 0)) / 100;
        const spedizione = residuo > 0.005 ? ripartisci(residuo) : 0;
        if (residuo < -0.005) {
            // Sconto di ordine non allocato sulle righe: quota proporzionale al venduto attribuito.
            const quota = righeTot > 0 ? ((parseFloat(pc.price) || 0) + opzioni + accessori - sconti) / righeTot : 0;
            sconti += -residuo * quota;
        }
        const altri = ord.line_items.filter(li => !usate.has(li) && quante(li) > 0).map(li => ({ nome: nomeLi(li), prezzo: tonda(netto(li)) }));
        const base = parseFloat(pc.price) || 0;
        // Gli upgrade sono pagati con un altro ordine Shopify, ma appartengono soltanto a questo PC.
        // L'originale non viene riscritto: si leggono i pagamenti Shopify, unità per unità;
        // il Buyer Desk resta il riferimento per gli upgrade non presenti nella lettura Shopify.
        const letturaUpgrade = Array.isArray(ordiniRecenti) && ordiniRecenti.some(o => String(o.id) === idBase) ? ordiniRecenti : ordini;
        const incassiDiretti = typeof window.UpgradePaidSync?.incassi === 'function'
            ? window.UpgradePaidSync.incassi(letturaUpgrade, {ePc}).filter(e => e.scheda === String(orderId) ||
                (e.scheda === idBase && indice === 0)) : null;
        const ordiniLetti = new Set((letturaUpgrade || []).flatMap(o => [String(o.id),String(o.name)]));
        // Se Shopify contiene l'ordine di upgrade, prevale il suo pagamento attuale sul file dei listini.
        // La stessa riga resta nell'incasso anche dopo la spedizione, senza avviare montaggi o acquisti.
        const upgradeIncassati = incassiDiretti === null ? (auto?.upgrade_pagati || []) : [
            ...(auto?.upgrade_pagati || []).filter(u => !ordiniLetti.has(String(u.id_upgrade)) && !ordiniLetti.has(String(u.ordine_upgrade))),
            ...incassiDiretti
        ];
        let upgradeLordo = 0, upgradeNetto = 0;
        for (const u of upgradeIncassati) {
            if (ord.line_items.some(li => proprieta(li)._upgrade_pagato === u.ordine_upgrade)) continue;
            const p = Number(u.prezzo);
            if (!Number.isFinite(p) || p <= 0) continue;
            opzioni += p;
            upgradeLordo += p;
            const ordineUpgrade = (letturaUpgrade || []).find(o=>String(o.id)===String(u.id_upgrade)||o.name===u.ordine_upgrade);
            upgradeNetto += p/(1+ivaVendita('',ordineUpgrade,null).aliquota);
            righeOpzioni.push(`UPGRADE ${u.ordine_upgrade || ''} — ${u.valore || ''}`);
        }
        const rimborsato = ord.current_total_price != null && parseFloat(ord.current_total_price) < parseFloat(ord.total_price) - 0.005;
        const totale = tonda(base + opzioni + accessori + spedizione - sconti);
        const regime = ivaVendita(orderId,ord,auto);
        return { totale, imponibile:(totale-upgradeLordo)/(1+regime.aliquota)+upgradeNetto, iva_vendita:regime, pc: tonda(base), opzioni: tonda(opzioni),
            accessori: tonda(accessori), spedizione: tonda(spedizione), sconti: tonda(sconti), righeOpzioni, righeAccessori, altri,
            rimborsato, data: ord.created_at || '' };
    }

    // «PC 1197,00 € + opzioni 113,00 € + kit e monitor 570,90 € + spedizione 24,90 € − sconti 7,00 €»
    function dettaglioVendita(v) {
        const parti = [`PC ${eur(v.pc)}`];
        if (v.opzioni) parti.push(`opzioni ${eur(v.opzioni)}`);
        if (v.accessori) parti.push(`${(v.righeAccessori || []).length === 1 ? 'accessorio' : 'kit/monitor'} ${eur(v.accessori)}`);
        if (v.spedizione) parti.push(`spedizione ${eur(v.spedizione)}`);
        let t = parti.join(' + ');
        if (v.sconti) t += ` − sconti ${eur(v.sconti)}`;
        return t;
    }

    const costoManualeSalvato = (tipo, ean) => leggiLS(K_COSTI, {})[`${tipo}|${chiave(ean)}`];

    // ---------------------------------------------------------------- stile
    const COLORI = { PROKS: '#e74c3c', OMEGA: '#9b59b6', 'TIER ONE': '#3498db', AMAZON: '#f39c12', NOUA: '#2ecc71',
        INTEGRATA: '#7f8c8d', MSI: '#d35400', ACTION: '#1abc9c', ABACO: '#16a085', RUNNER: '#e67e22',
        CASEKING: '#c0392b', FOCELDA: '#8e44ad', 'NAVY BLUE': '#2c3e50', ESPRINET: '#2980b9', BREVI: '#27ae60',
        MEEMO: '#f1c40f', ALTRO: '#95a5a6', 'FORNITORE LOCALE': '#bdc3c7', MAGAZZINO: '#27ae60',
        // 10/11: fornitori nuovi del Buyer Desk (prima restavano grigi)
        'TD SYNNEX': '#0e7490', EPTIMO: '#b45309', 'COMPUTER GROSS': '#be123c', QWERTY: '#6d28d9',
        'ED SYSTEM': '#4d7c0f', '100MEGA': '#0369a1', TRADERBAR: '#a21caf', 'INGRAM MICRO': '#1d4ed8' };

    function stile() {
        if (document.getElementById('accoppiamento-auto-style')) return;
        const st = document.createElement('style');
        st.id = 'accoppiamento-auto-style';
        st.textContent = `
.acc-utile{margin-top:10px;padding:8px 10px;border-radius:6px;font-size:.82em;line-height:1.6;background:rgba(0,0,0,.25);border:1px solid rgba(255,255,255,.12);color:#fff}
.acc-costi-mancanti{margin:10px 0;padding:10px;border:1px solid #d8ad79;border-radius:9px;background:#fff4e7;color:#713f18;line-height:1.5}
.acc-costi-mancanti>div{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:7px}.acc-costi-mancanti>div>span{flex:1 1 240px;min-width:0;overflow-wrap:anywhere}
.acc-costi-mancanti button{flex:none;background:#fff;border:1px solid #a9783e;border-radius:6px;padding:5px 7px;color:#713f18;cursor:pointer;font-weight:600}
.acc-finestra input[name=costo],.acc-finestra input[name=quantita],.acc-finestra select[name=iva]{box-sizing:border-box;display:block;width:100%;margin-top:8px;padding:10px;border:1px solid #999;border-radius:6px;font:inherit}
.acc-finestra-corpo>label{display:block;margin-top:12px}.acc-finestra label[hidden]{display:none!important}
.acc-utile.pos{border-color:rgba(46,204,113,.6);background:rgba(46,204,113,.10)}
.acc-utile.neg{border-color:rgba(231,76,60,.7);background:rgba(231,76,60,.12)}
.acc-utile.incompleto{border-color:rgba(241,196,15,.7);background:rgba(241,196,15,.08)}
.acc-incompleto{color:#f5b041;font-weight:700}
.acc-esito{font-weight:800;font-size:1.08em;letter-spacing:.2px;margin:0 0 6px;padding:4px 8px;border-radius:6px}
.acc-esito.pos{background:rgba(46,204,113,.22);color:#abebc6}
.acc-esito.basso{background:rgba(241,196,15,.18);color:#f9e79f}
.acc-esito.neg{background:rgba(231,76,60,.25);color:#f5b7b1}
.acc-esito.incompleto{background:rgba(245,176,65,.18);color:#f5b041}
.acc-conto .riga.meno span:first-child{padding-left:6px;opacity:.85}
.acc-conto .riga.sub{border-top:1px solid rgba(255,255,255,.18);font-weight:600}
.acc-conto .riga.forte{border-top:1px solid rgba(255,255,255,.35);margin-top:2px}
.acc-dettaglio{margin:6px 0}.acc-dettaglio summary{cursor:pointer;font-weight:600}
.acc-pezzo{padding:3px 0;border-bottom:1px dashed rgba(255,255,255,.12)}
.acc-pezzo-sotto{display:flex;justify-content:space-between;align-items:flex-start;gap:6px}
.acc-cambia{flex:none;font-size:.85em;padding:1px 6px;border-radius:5px;border:1px solid rgba(52,152,219,.6);background:rgba(52,152,219,.18);color:#fff;cursor:pointer}
.acc-azioni-pezzo{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;flex:none;min-width:0}
.acc-consiglio{margin:6px 0;padding:5px 8px;border-radius:6px;background:rgba(46,204,113,.12);border:1px solid rgba(46,204,113,.35)}
.acc-barra{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding:8px 10px;border-radius:10px;background:rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.15)}
.acc-barra button{padding:9px 14px;border-radius:8px;font-weight:800;cursor:pointer;border:1px solid rgba(255,255,255,.35);color:#fff;background:rgba(52,152,219,.35)}
.acc-barra button.acc-btn-conferma{background:rgba(46,204,113,.35)}
.acc-barra button:disabled{opacity:.5;cursor:wait}
.acc-barra-stato{color:#fff;font-size:.9em;opacity:.9}
.acc-acquistato{margin:6px 0;padding:5px 8px;border-radius:6px;background:rgba(46,204,113,.16);border:1px solid rgba(46,204,113,.45)}
.acc-finestra{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:10050;display:flex;align-items:center;justify-content:center}
.acc-finestra-box{background:#15181d;color:#fff;border:1px solid rgba(255,255,255,.2);border-radius:12px;padding:18px;width:min(760px,94vw);max-height:86vh;display:flex;flex-direction:column}
.acc-finestra-box h3{margin:0 0 10px}
.acc-finestra-corpo{overflow:auto;font-size:.9em;line-height:1.5}
.acc-finestra-bottoni{display:flex;gap:10px;justify-content:flex-end;margin-top:12px}
.acc-finestra-bottoni button{padding:9px 16px;border-radius:8px;font-weight:700;cursor:pointer;border:1px solid rgba(255,255,255,.3);background:rgba(255,255,255,.12);color:#fff}
.acc-finestra-bottoni button[data-si]{background:rgba(46,204,113,.45)}
.acc-fin-ordine{margin:8px 0;padding:6px 8px;border-radius:8px;background:rgba(255,255,255,.05)}
.acc-fin-riga{display:flex;justify-content:space-between;gap:10px;padding:3px 0;border-bottom:1px dashed rgba(255,255,255,.1)}
.acc-finestra-bottoni button:disabled{opacity:.5;cursor:not-allowed}
.acc-prop-comandi{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:8px 0}
.acc-prop-comandi button,.acc-prop-azioni button{padding:4px 10px;border-radius:6px;border:1px solid rgba(255,255,255,.3);background:rgba(255,255,255,.1);color:inherit;cursor:pointer;font-size:.85em;white-space:nowrap}
.acc-prop-corpo{flex:1;min-width:0}
.acc-prop-azioni{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}
.acc-prop-somma{margin-left:auto;font-weight:700}
.acc-prop-testa{display:flex;align-items:center;gap:8px;margin-bottom:2px}
.acc-prop{align-items:flex-start;padding:6px 0}
.acc-prop>input{flex:none;width:18px;height:18px;margin:3px 0 0}
.acc-prop-testo{display:block;cursor:pointer}
.acc-prop-lato{flex:none;display:flex;flex-direction:column;align-items:flex-end;gap:4px;text-align:right}
.acc-prop-bd-tag{font-size:.75em;padding:1px 7px;border-radius:999px;background:rgba(52,152,219,.25);white-space:nowrap}
.acc-prop-resta{display:none;font-size:.8em;font-weight:700}
.acc-prop-lasciato .acc-prop-testo,.acc-prop-lasciato [data-prop-diff]{opacity:.45}
.acc-prop-lasciato .acc-prop-resta{display:inline}
.acc-prop-lasciato .acc-prop-azioni{display:none}
.acc-prop [hidden]{display:none!important}
.acc-prezzo{width:90px;padding:3px 6px;border-radius:6px;border:1px solid rgba(255,255,255,.3);background:rgba(255,255,255,.1);color:#fff;text-align:right}
.acc-extra{margin:6px 0;padding:5px 8px;border-radius:6px;background:rgba(52,152,219,.14);border:1px solid rgba(52,152,219,.35)}
.acc-utile .riga{display:flex;justify-content:space-between;gap:8px}
.acc-utile .forte{font-weight:700;font-size:1.1em}
.acc-pos{color:#2ecc71}.acc-neg{color:#e74c3c}
.acc-utile .mancanti,.acc-avvisi{color:#f1c40f;margin-top:4px}
.acc-utile .mancanti a,.acc-link{color:#f1c40f;cursor:pointer;text-decoration:underline}
.acc-avvisi{font-size:.85em;line-height:1.5}
#automatico-container.tab-content{grid-template-columns:1fr;gap:0;padding:12px 16px}
#automatico-container.tab-content.active{display:block}
.acc-pagina{color:#fff;max-width:1500px}
.acc-testa{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-bottom:12px}
.acc-testa h2{margin:0;font-size:1.3em}
.acc-testa .acc-info{color:rgba(255,255,255,.75);font-size:.85em;flex:1;min-width:220px}
.acc-btn{background:rgba(255,255,255,.18);border:1px solid rgba(255,255,255,.35);color:#fff;border-radius:8px;padding:6px 12px;cursor:pointer;font-weight:600;font-size:.85em}
.acc-btn.attivo{background:rgba(46,204,113,.3);border-color:rgba(46,204,113,.7)}
.acc-cerca{background:rgba(0,0,0,.3);border:1px solid rgba(255,255,255,.3);color:#fff;border-radius:8px;padding:6px 10px;font-size:.85em;width:110px}
.acc-totali{display:flex;flex-wrap:wrap;gap:10px;margin:0 0 14px}
.acc-totale{background:rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.15);border-radius:10px;padding:8px 14px;min-width:150px}
.acc-totale small{display:block;color:rgba(255,255,255,.65);font-size:.75em}
.acc-totale b{font-size:1.15em}
.acc-ordine{background:rgba(0,0,0,.38);border:1px solid rgba(255,255,255,.15);border-radius:12px;padding:12px 14px;margin-bottom:14px;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}
.acc-ordine-testa{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:6px}
.acc-ordine-testa .num{font-weight:700;font-size:1.05em}
.acc-badge{font-size:.72em;padding:2px 8px;border-radius:10px;border:1px solid rgba(255,255,255,.3)}
.acc-badge.fatto{background:rgba(52,152,219,.25);border-color:rgba(52,152,219,.6)}
.acc-badge.da-fare{background:rgba(46,204,113,.2);border-color:rgba(46,204,113,.6)}
.acc-pc-titolo{color:rgba(255,255,255,.85);font-size:.85em;margin:6px 0}
.acc-tabella{width:100%;border-collapse:collapse;font-size:.8em}
.acc-tabella th{text-align:left;color:rgba(255,255,255,.6);font-weight:600;border-bottom:1px solid rgba(255,255,255,.2);padding:4px 6px}
.acc-tabella td{border-bottom:1px solid rgba(255,255,255,.08);padding:5px 6px;vertical-align:top}
.acc-tabella td.num{text-align:right;white-space:nowrap}
.acc-forn{display:inline-block;font-size:.8em;font-weight:700;padding:1px 6px;border-radius:5px;border:1px solid}
.acc-cod{font-family:monospace;font-size:.95em;color:rgba(255,255,255,.8);cursor:copy}
.acc-descr{color:#fff}
.acc-nota{color:rgba(255,255,255,.55);font-size:.9em}
.acc-riga-fisso td{color:rgba(255,255,255,.85)}
.acc-riga-vuota td{color:#f5b041}
.acc-riga-magazzino td{color:#d5f5e3}
.acc-mag{margin-top:4px;color:rgba(255,255,255,.6);font-size:.95em}
.acc-mag.si{color:#abebc6}
.acc-btn.acc-btn-mini{padding:2px 8px;font-size:.85em;border-radius:6px}
.acc-disp-ok{color:#2ecc71}.acc-disp-conf{color:#f1c40f}.acc-disp-arr{color:#5dade2}
.acc-riepilogo{background:rgba(0,0,0,.4);border:1px solid rgba(255,255,255,.18);border-radius:12px;padding:12px 14px;margin-top:18px}
.acc-riepilogo h3{margin:0 0 8px;font-size:1.05em}
.acc-forn-blocco{margin:10px 0}
.acc-forn-blocco .testa{display:flex;align-items:center;gap:8px;margin-bottom:4px}
.acc-vuoto{color:rgba(255,255,255,.75);padding:20px;background:rgba(0,0,0,.3);border-radius:10px}
.acc-tabella td.acc-sopra{color:#ff8a80;font-weight:700}.acc-tabella td.acc-sotto{color:#82e0aa}
.acc-tabella td.col-excel{white-space:normal;min-width:64px}.acc-tabella td.col-excel small{font-weight:400;display:block}
.acc-excel-sopra{color:#ff8a80;font-weight:700}.acc-excel-ok{color:#82e0aa}
@media (max-width:760px){.acc-tabella .col-cliente,.acc-tabella .col-disp{display:none}.acc-tabella td.col-excel,.acc-tabella th.col-excel{font-size:.9em;max-width:78px}}
.acc-menu{display:flex;flex-wrap:wrap;gap:5px;margin:2px 0 4px}
.acc-menu button{background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.25);color:#fff;border-radius:7px;padding:3px 8px;font-size:.92em;font-weight:600;cursor:pointer;line-height:1.4}
.acc-menu button:hover{background:rgba(255,255,255,.2)}
.acc-menu button.attivo{background:rgba(52,152,219,.5);border-color:#5dade2}
.acc-menu button.allerta{border-color:#f1c40f;color:#f9e79f}
.acc-sez{margin-top:6px;padding-top:6px;border-top:1px solid rgba(255,255,255,.15)}
.acc-sez[hidden]{display:none}
.acc-conto .riga{align-items:baseline}
.acc-conto .riga .val{white-space:nowrap;font-variant-numeric:tabular-nums;text-align:right}
.acc-conto .riga.pagato{font-weight:700}
.acc-conto .riga.nota span{font-size:.88em;opacity:.7;padding-left:6px}
.acc-conto .riga.finale{border-top:2px solid rgba(255,255,255,.45);margin-top:3px;padding-top:2px;font-weight:800;font-size:1.12em}
.acc-conto .riga.finale small{font-weight:400;font-size:.72em;opacity:.75}
.acc-conto .riga.obiettivo{font-size:.95em}
.acc-acquistati-mini{font-size:.85em;color:#abebc6;margin:-2px 0 4px}
.acc-riga-opzione{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}
.acc-opz-testo{flex:1;overflow:hidden;display:flex;align-items:center;flex-wrap:nowrap;min-width:0}
.acc-opz-testo strong{color:#5dade2;font-size:.9em;white-space:nowrap}
.acc-opz-testo span{color:rgba(255,255,255,.95);padding:2px 4px;font-size:.88em;font-weight:600;margin-left:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.acc-opz-testo em{font-style:normal;font-size:.8em;margin-left:6px;white-space:nowrap}
.acc-opz-forn{padding:2px 4px;border-radius:4px;font-size:.75em;font-weight:600;border:1px solid;min-width:28px;text-align:center;display:inline-block;flex-shrink:0}
.acc-rf-modi{display:flex;gap:8px;margin:14px 0 6px}
.acc-rf-modi button{flex:1;background:rgba(255,255,255,.12);border:1px solid rgba(255,255,255,.3);color:#fff;border-radius:10px;padding:8px 6px;cursor:pointer;font-weight:700;font-size:.9em;line-height:1.25}
.acc-rf-modi button small{display:block;font-weight:400;font-size:.8em;color:rgba(255,255,255,.75)}
.acc-rf-modi button.attivo{background:rgba(52,152,219,.55);border-color:#5dade2;box-shadow:0 0 0 2px rgba(93,173,226,.35)}
.acc-rf-scrivania{font-weight:700;font-size:1.05em;margin:6px 0}
.acc-rf-lato{text-align:left;margin-top:12px;font-size:.9em}
.acc-rf-tot{background:rgba(0,0,0,.25);border-radius:10px;padding:8px 10px;margin-bottom:8px}
.acc-rf-tot small{display:block;color:rgba(255,255,255,.7)}.acc-rf-tot b{font-size:1.4em}
.acc-rf-forn-riga{display:flex;align-items:center;gap:6px;padding:4px 0;border-bottom:1px solid rgba(255,255,255,.1)}
.acc-rf-forn-riga>span:not(.acc-forn){flex:1;color:#fff}
.acc-rf-forn-riga .acc-forn,.acc-rf-forn .acc-forn{flex:none}
.acc-rf-forn{margin:10px 0 2px;padding-bottom:3px;border-bottom:1px solid rgba(255,255,255,.2)}
.acc-rf-forn small{color:rgba(255,255,255,.8);font-size:.85em}
.acc-rf-forn:first-child{margin-top:0}
.acc-rf-costo{margin-left:auto;font-weight:700;white-space:nowrap;color:#fff}
#riepilogo-auto .acc-nota{color:rgba(255,255,255,.65)}
@media (max-width:900px){#suppliers-container.active{flex-direction:column;align-items:stretch}#suppliers-container .suppliers-section-header{max-width:none}}
.acc-rf-cambio{color:#f7dc6f;font-size:.82em;margin-top:3px}
.acc-rf-avviso{color:#ff8a80;font-size:.82em;font-weight:700;margin-top:3px}
.acc-rf-copia{width:100%;background:rgba(255,255,255,.15);border:1px solid rgba(255,255,255,.3);color:#fff;padding:9px 14px;border-radius:8px;cursor:pointer;font-weight:600;font-size:.9em;margin-top:8px}
.acc-rf-copia:hover{background:rgba(255,255,255,.25)}
.acc-rf-copia.acc-rf-mini{width:auto;padding:2px 8px;margin:0;font-size:.8em}
.acc-rf-viste{display:flex;gap:6px;margin:8px 0}
.acc-rf-viste button{flex:1;background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.28);color:#fff;border-radius:8px;padding:6px;cursor:pointer;font-weight:700;font-size:.88em}
.acc-rf-viste button.attivo{background:rgba(46,204,113,.35);border-color:rgba(46,204,113,.8)}
.acc-rf-nome{background:none;border:0;padding:0;cursor:pointer}
.acc-rf-nome:hover .acc-forn{filter:brightness(1.25);text-decoration:underline}
.acc-rf-forn-riga.scelto{background:rgba(255,255,255,.1);border-radius:6px}
.acc-rf-cat{font-size:.72em;font-weight:700;padding:1px 6px;border-radius:5px;background:rgba(255,255,255,.15);color:#fff;white-space:nowrap}
.acc-rf-azioni{display:flex;flex-wrap:wrap;gap:6px;margin-top:5px}
.acc-rf-azione{display:inline-block;background:rgba(255,255,255,.12);border:1px solid rgba(255,255,255,.3);color:#fff;border-radius:6px;padding:2px 8px;font-size:.78em;font-weight:600;cursor:pointer;text-decoration:none}
.acc-rf-azione:hover{background:rgba(255,255,255,.25)}
#riepilogo-auto .supplier-item-name{margin-top:2px}
.component-row.acc-riga-indisponibile{flex-wrap:wrap;gap:6px;padding:8px;background:#fff0f1!important;border-left:3px solid #c74453;border-radius:6px}
.component-row.acc-riga-indisponibile .component-name-display,.component-row.acc-riga-indisponibile strong{color:#8b2332!important}
.component-row.acc-riga-informativa{--acc-disponibilita-colore:#536578;flex-wrap:wrap;gap:6px;padding:8px;background:#f2f5f8!important;border-left:3px solid #8a9bad;border-radius:6px}
.component-row.acc-riga-avviso{--acc-disponibilita-colore:#855815;flex-wrap:wrap;gap:6px;padding:8px;background:#fff5e6!important;border-left:3px solid #b37a28;border-radius:6px}
.component-row.acc-riga-informativa .acc-disponibilita-riga{color:#536578}
.component-row.acc-riga-informativa .acc-sostituisci-riga{color:#536578;border-color:#abb9c6}
.component-row.acc-riga-avviso .acc-disponibilita-riga{color:#855815}
.component-row.acc-riga-avviso .acc-sostituisci-riga{color:#855815;border-color:#c9aa7e}
.acc-disponibilita-riga,body.mg-ios #processed-container .component-row>.acc-disponibilita-riga{flex:0 0 100%;display:flex!important;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;min-width:0;color:var(--acc-disponibilita-colore,#8b2332);font-size:.82em;line-height:1.4}
.acc-disponibilita-testo{flex:1 1 180px;min-width:0;overflow-wrap:anywhere}
.acc-sostituisci-riga{flex:none;min-height:36px;padding:6px 10px;border:1px solid #c74453;border-radius:6px;background:#fff;color:#8b2332;font-weight:700;cursor:pointer}
.supplier-item.acc-rf-indisponibile{background:#fff0f1!important;border-left:3px solid #c74453!important}
.supplier-item.acc-rf-informativo{background:#f2f5f8!important;border-left:3px solid #8a9bad!important}
.supplier-item.acc-rf-informativo .acc-rf-avviso{color:#536578}
.acc-esito.acc-provvisorio{background:#fff1dc!important;color:#8b510d!important}
.acc-upgrade-montaggio{display:flex;flex-direction:column;gap:8px;padding:14px 0;margin:6px 0;border-bottom:1px solid rgba(127,127,127,.25);font-size:.95em;line-height:1.5;text-align:left;min-width:0}
.acc-upgrade-montaggio>*{min-width:0;max-width:100%;white-space:normal;overflow-wrap:anywhere}`;
        document.head.appendChild(st);
    }

    // ================================================================ PAGINA MANUALE
    function righe(orderId) {
        return Array.from(document.querySelectorAll(`.component-row[data-order-id="${orderId}"]`));
    }

    function manualeDellaRiga(row) {
        const originale = montaggiDOM.get(row);
        if (originale) return { ean: originale.ean, fornitore: originale.fornitore, nome: originale.nome };
        const span = row.querySelector('.component-name-display');
        const badge = row.querySelector('.supplier-badge-clickable');
        return { ean: span ? span.dataset.ean : '', fornitore: badge ? badge.dataset.supplier : '',
            nome: span ? String(span.textContent || '').trim() : '' };
    }

    function box(orderId) {
        const cont = document.getElementById(`custom-items-${orderId}`) || document.getElementById(`components-${orderId}`);
        if (!cont) return null;
        let el = cont.parentNode.querySelector(`.acc-utile[data-order-id="${orderId}"]`);
        if (!el) {
            el = document.createElement('div');
            el.className = 'acc-utile';
            el.dataset.orderId = orderId;
            cont.parentNode.insertBefore(el, cont.nextSibling);
        }
        return el;
    }

    // 30/09 «a scalare»: un ordine con piu' PC uguali puo' prendere un pezzo da piu' fornitori (auto_parti: quanti PC
    // da ognuno, nell'ordine in cui si prendono). Il PC numero «unita» (da 0) prende la sua parte.
    function parteDellUnita(p, unita) {
        if (!p || !Array.isArray(p.auto_parti) || !p.auto_parti.length) return p;
        let primo = 0;
        for (const parte of p.auto_parti) {
            const k = Math.max(1, parseInt(parte.pc, 10) || 1);
            if (unita < primo + k) {
                const { pc, ...a } = parte;
                return { ...p, auto: { ...(p.auto || {}), ...a }, costo: parte.costo != null ? parte.costo : p.costo,
                    allocazione_unita: { indice: unita, coperta: true, quantita: Math.max(1, Number(a.quantita) || 1) } };
            }
            primo += k;
        }
        // Una copertura parziale non può riutilizzare l'offerta assegnata alle unità precedenti.
        return { ...p, auto: null, costo: null, allocazione_unita: { indice: unita, coperta: false }, quantita_non_coperta: 1 };
    }

    // PC accoppiato dall'automatico per questo ordine (orderId «123» o «123.2» per il secondo PC)
    function pcAutomatico(dati, orderId) {
        if (!dati || !dati.ordini) return null;
        const [idBase, n] = String(orderId).split('.');
        const o = dati.ordini[idBase];
        if (!o || !o.pc) return null;
        // 30/09: il gestionale fa un PC per unita' (riga con quantita' 2 -> .1 e .2), l'automatico una voce per riga
        const indice = (parseInt(n, 10) || 1) - 1;
        let primo = 0;
        for (const pc of o.pc) {
            const q = Math.max(1, parseInt(pc.quantita, 10) || 1);
            if (indice < primo + q) {
                const offset = indice - primo;
                const unita = (Number.isInteger(pc.unita) ? pc.unita : 0) + offset;
                const riferimento = { ...pc, unita, pc_numero: indice + 1,
                    pc_totale: o.pc.reduce((n, p) => n + Math.max(1, parseInt(p.quantita, 10) || 1), 0) };
                return (pc.pezzi || []).some(x => x && Array.isArray(x.auto_parti) && x.auto_parti.length)
                    ? { ...riferimento, pezzi: pc.pezzi.map(x => parteDellUnita(x, offset)) } : riferimento;
            }
            primo += q;
        }
        return null;
    }

    // Riepiloghi separati dalle proposte di acquisto e dallo stock assegnato agli ordini aperti.
    function pcContabile(dati, orderId) {
        return pcAutomatico(dati,orderId) || pcAutomatico({ordini:dati?.conti_spediti},orderId);
    }

    // Costo di oggi quando il pezzo della scheda e' proprio quello scelto dall'automatico (voce o ordine)
    function sceltaUguale(v, auto, tipo, ean, fornitore) {
        const c = chiave(ean);
        if (!c) return null;
        const stessoFornitore = a => !fornitore || String(a.fornitore || '').toUpperCase() === String(fornitore).toUpperCase();
        if (v && v.auto && v.auto.costo != null && chiave(v.auto.codice) === c && stessoFornitore(v.auto)) return v.auto.costo;
        const t = TIPI[tipo] || tipo;
        const p = auto && Array.isArray(auto.pezzi)
            ? auto.pezzi.find(x => x.tipo === t && x.auto && x.auto.costo != null && chiave(x.auto.codice) === c && stessoFornitore(x.auto)) : null;
        return p ? p.auto.costo : null;
    }

    // A publication is immutable. Index its offer array once, then retain the original
    // offer objects so price/stock corrections are still read at the time of use.
    const indiciOfferte = new WeakMap();
    const OFFERTE_VUOTE = [];
    function indiceOfferte(dati) {
        if (!dati || !Array.isArray(dati.offerte_ordinabili)) return null;
        const lista=dati.offerte_ordinabili;
        const precedente=indiciOfferte.get(dati);
        if (precedente?.lista === lista && precedente.lunghezza === lista.length) return precedente;
        const indice={lista,lunghezza:lista.length,perFornitore:new Map(),perAlias:new Map(),perMpn:new Map()};
        const aggiungi=(m,k,a)=>{if(!k)return;const valori=m.get(k);if(valori)valori.push(a);else m.set(k,[a]);};
        for (const a of lista) {
            const forn=String(a.fornitore || '').toUpperCase();
            for (const codice of new Set([a.codice,a.ean,a.mpn].map(chiave).filter(Boolean))) {
                aggiungi(indice.perFornitore,`${forn}|${codice}`,a);
                aggiungi(indice.perAlias,codice,a);
            }
            aggiungi(indice.perMpn,chiave(a.mpn),a);
        }
        indiciOfferte.set(dati,indice);
        return indice;
    }
    function invalidaIndiceOfferte(dati) { if (dati) indiciOfferte.delete(dati); }
    function offertaDelPezzo(dati, codice, fornitore) {
        const k = chiave(codice);
        if (!k || !fornitore) return null;
        const lista=indiceOfferte(dati)?.perFornitore.get(`${String(fornitore).toUpperCase()}|${k}`) || OFFERTE_VUOTE;
        // Sort only this product's small bucket. Stable ties and the original
        // minimum-price rule remain unchanged; never sort the published array.
        return lista.length ? [...lista].sort((a,b)=>a.costo_unitario-b.costo_unitario)[0] : null;
    }

    function mpnEsplicito(nome) {
        const codici = [...new Set(Array.from(String(nome || '').toUpperCase().matchAll(/\bMPN\s*[:=]?\s*([A-Z0-9][A-Z0-9._-]{4,})\b/g), m => m[1]))];
        return codici.length === 1 ? codici[0] : null;
    }

    function quotazioniDellaRiga(dati, r) {
        const diretto = offertaDelPezzo(dati, r.ean, r.fornitore);
        const scheda = costoScheda(dati, r.ean, r.fornitore);
        const mpn = mpnEsplicito(r.nome || r.descrizione);
        const fornitore = String(r.fornitore || '').trim().toUpperCase();
        const perMpn = mpn ? indiceOfferte(dati)?.perMpn.get(chiave(mpn)) || OFFERTE_VUOTE : OFFERTE_VUOTE;
        const proprio = diretto || perMpn.find(a => String(a.fornitore || '').trim().toUpperCase() === fornitore) || null;
        const altre = [...perMpn, ...(scheda?.fonte?.startsWith('listino ') ? [{...scheda, costo_unitario:scheda.costo}] : [])]
            .filter(a => a.fornitore && String(a.fornitore).trim().toUpperCase() !== fornitore &&
                Number.isFinite(a.costo_unitario) && a.costo_unitario >= 0);
        // Il costo di un altro fornitore non entra nel conto del fornitore originale.
        const alternativa = altre.sort((a,b) => Number(!offertaOrdinabile({...a,costo:a.costo_unitario,quantita:r.quantita || 1})) -
            Number(!offertaOrdinabile({...b,costo:b.costo_unitario,quantita:r.quantita || 1})) || a.costo_unitario-b.costo_unitario)[0] || null;
        return {proprio, alternativa};
    }

    // Disponibilità del prodotto scritto nella scheda: il costo noto e un'alternativa
    // proposta non rendono acquistabile quel prodotto da quel fornitore.
    function disponibilitaRiga(dati, auto, r, confermato = false) {
        if (!dati || confermato || !r || r.fonte === 'acquistato' || r.fonte === 'magazzino' ||
            !r.ean || SENZA_PEZZO.test(String(r.ean).trim())) return null;
        const q = Math.max(1, Number(r.quantita) || 1);
        const forn = String(r.fornitore || '').toUpperCase().trim();
        const p = pezzoDellaRiga(auto, r.tipo, r.ean);
        const mag = r.magazzino ? {mag:r.magazzino} : p;
        const a = quotazioniDellaRiga(dati, r).proprio;
        const uguale = x => x && String(x.fornitore || '').toUpperCase().trim() === forn &&
            [x.codice, x.ean, x.mpn].filter(Boolean).map(chiave).includes(chiave(r.ean));
        const scaduta = motivoScadenzaOfferta(a || (uguale(p?.auto) ? p.auto : null));
        if (scaduta) return {stato:'non_ordinabile',testo:scaduta};
        if (p && uguale(p.manuale) && p.quantita_non_coperta > 0) {
            return { stato: 'quantita', testo: 'Quantità insufficiente dopo gli altri ordini: sostituisci o verifica il fornitore.' };
        }
        if (p && uguale(p.manuale) && !uguale(p.auto) && p.disponibilita_ordini)
            return { stato: 'da_verificare', testo: 'Disponibilità da verificare dopo le assegnazioni agli altri ordini.' };
        if (a && offertaOrdinabile({ ...a, quantita: q, costo: (a.costo_unitario ?? a.costo) * q })) return null;
        if (p && uguale(p.auto) && offertaOrdinabile({ ...p.auto, quantita: q })) return null;
        const off = costoScheda(dati, r.ean, forn);
        const n = pezziDisponibili(off?.disponibilita);
        const stock = a?.stock ?? pezziDisponibili(a?.disponibilita);
        if (!Array.isArray(dati.offerte_ordinabili) && n != null && n >= q) return null;
        if ((stock != null && Number(stock) < q) || (n != null && n < q))
            return { stato: 'quantita', testo: 'Quantità disponibile insufficiente per questa riga.' };
        if (a || (off && /riservat|in arrivo|da confermare|non (?:ordinabile|disponibile)/i.test(off.disponibilita || '')))
            return { stato: 'non_ordinabile', testo: 'Non ordinabile da questo fornitore: sostituisci o verifica la disponibilità.' };
        if ((dati.fornitori_esclusi || []).some(f => String(f).toUpperCase().startsWith(forn + ':')))
            return { stato: 'da_verificare', testo: 'Disponibilità da verificare: listino del fornitore non aggiornato.' };
        if (mag?.mag && !pezzoPreso(mag)) {
            const n = quantitaMagazzino(mag.mag.def);
            return { stato: n == null || inv.errore ? 'da_verificare' : n >= q ? 'magazzino' : 'magazzino_insufficiente', testo: inv.errore ?
                'Inventario non raggiungibile: giacenza da verificare.' : n == null ?
                'Giacenza da verificare: quantità in magazzino non registrata.' : n >= q ?
                `In magazzino: ${n} pezzi. Non ancora prelevato per questo ordine.` :
                `Giacenza insufficiente: ${n} pezzi per ${q} richiesti.` };
        }
        if (p?.fisso || r.fonte === 'fisso')
            return { stato: 'fuori_listino', testo: 'Acquisto fuori listino: disponibilità da verificare.' };
        if (Array.isArray(dati.offerte_ordinabili))
            return { stato: 'assente', testo: 'Non disponibile nei listini: sostituisci o verifica il prodotto.' };
        return null; // dati incompleti/offline: nessuna disponibilità inventata
    }

    function statoAvvisoComponente(r, avviso) {
        if (!avviso) return {livello:null,testo:''};
        const confermato = Number.isFinite(r?.costo) && ['inserito','magazzino','acquistato'].includes(r.fonte);
        const incerto = ['da_verificare','fuori_listino'].includes(avviso.stato);
        const livello = avviso.stato === 'magazzino' || confermato && incerto ? 'info' : incerto ? 'avviso' : 'errore';
        const costo = confermato ? `Costo confermato: ${eur(r.costo)} netti. ` : '';
        const testo = confermato && r.magazzino && avviso.stato === 'da_verificare' && !inv.errore && quantitaMagazzino(r.magazzino.def) == null ?
            costo + 'Quantità in magazzino da contare; il conto usa già questo costo.' : costo + avviso.testo;
        return {livello,testo};
    }
    function segnaDisponibilitaRiga(row, orderId, r, avviso, cambia = apriCambioPezzo) {
        const statoRiga = statoAvvisoComponente(r,avviso);
        row.classList.toggle('acc-riga-indisponibile', statoRiga.livello === 'errore');
        row.classList.toggle('acc-riga-informativa', statoRiga.livello === 'info');
        row.classList.toggle('acc-riga-avviso', statoRiga.livello === 'avviso');
        let box = row.querySelector('.acc-disponibilita-riga');
        if (!avviso) { if (box) box.remove(); delete row.dataset.accDisponibilita; return; }
        row.dataset.accDisponibilita = avviso.stato;
        if (!box) {
            box = document.createElement('div');
            box.className = 'acc-disponibilita-riga';
            const label = document.createElement('span');
            label.className = 'acc-disponibilita-testo';
            label.setAttribute('role', 'status');
            const button = document.createElement('button');
            button.type = 'button'; button.className = 'acc-sostituisci-riga'; button.textContent = 'Sostituisci';
            const costo = document.createElement('button');
            costo.type = 'button'; costo.className = 'acc-costo-magazzino acc-sostituisci-riga'; costo.textContent = 'Costo e magazzino';
            box.appendChild(label); box.appendChild(button); box.appendChild(costo); row.appendChild(box);
        }
        box.querySelector('.acc-disponibilita-testo').textContent = statoRiga.testo;
        const button = box.querySelector('button');
        button.setAttribute('aria-label', `Sostituisci ${r.tipo}: ${r.descrizione || r.nome || r.ean}`);
        button.onclick = ev => { ev.preventDefault(); ev.stopPropagation(); cambia(orderId, r); };
        const costo = box.querySelector('.acc-costo-magazzino');
        costo.textContent = r.fonte === 'inserito' ? (r.magazzino ? 'Gestisci magazzino' : 'Modifica costo') : 'Costo e magazzino';
        costo.onclick = ev => { ev.preventDefault(); ev.stopPropagation(); apriCosto(orderId,r); };
        const pm = magazzinoDellaRiga(orderId,r);
        let preleva = box.querySelector('.acc-preleva-riga');
        if (pm && quantitaMagazzino(pm.mag.def) >= (r.quantita || 1) && !pezzoPreso(pm)) {
            if (!preleva) { preleva = document.createElement('button'); preleva.type='button'; preleva.className='acc-preleva-riga acc-sostituisci-riga'; preleva.textContent='Prendi dal magazzino'; box.appendChild(preleva); }
            preleva.onclick = async ev => { ev.preventDefault();ev.stopPropagation();preleva.disabled=true;
                try { await prelevaRiga(orderId,r); } catch(e) { avvisa(e.message,'error'); } finally { preleva.disabled=false; } };
        } else if (preleva) preleva.remove();
    }

    function costoHardwareFisso(tipo, ean, fornitore, dati = stato.dati) {
        if (!['PSU','COOLER'].includes(tipo)) return null;
        for (const f of new Set([String(fornitore || '').toUpperCase().trim(),''])) {
            const n = dati?.costi_hardware_fissi?.[`${tipo}|${chiave(ean)}|${f}`]?.unitario;
            if (Number.isFinite(n) && n >= 0) return n;
        }
        return null;
    }

    function costoRigaVerificato({ tipo, nome, ean, fornitore, quantita = 1, pagato, inserito, mag, magPreso = true, offerta, sch, vStesso, scelto,
        pRiga, salvato, delCodice, salvati = {}, riferimentoSostituzione }) {
        const risultato = (costo, fonte) => ({ costo, fonte });
        const stessaRiga = p => p?.manuale && chiaveIdentitaCosto(p.manuale.codice) === chiaveIdentitaCosto(ean) &&
            (!fornitore || String(p.manuale.fornitore || '').toUpperCase() === String(fornitore).toUpperCase() ||
                !p.manuale.fornitore && p.fisso && String(p.fisso.fornitore || '').toUpperCase() === String(fornitore).toUpperCase());
        if (pagato != null) return risultato(pagato, 'acquistato');
        if (mag != null && magPreso) return risultato(mag, 'magazzino');
        if (inserito != null) return risultato(inserito, 'inserito');
        const fissoHardware = costoHardwareFisso(tipo, ean, fornitore);
        if (fissoHardware != null) return risultato(tonda(fissoHardware * quantita), 'fisso_utente');
        const fissoCurved = costoCurved(tipo, [ean,nome,offerta?.descrizione].filter(Boolean).join(' '));
        if (fissoCurved != null) return risultato(tonda(fissoCurved * quantita), 'inserito');
        if (offerta?.costo_unitario != null) return risultato(tonda(offerta.costo_unitario * quantita), 'listino');
        if (sch?.costo != null && sch.fonte === 'listino') return risultato(tonda(sch.costo * quantita), 'listino');
        for (const p of [vStesso, pRiga]) {
            if (stessaRiga(p) && p.manuale.costo != null) return risultato(p.manuale.costo, 'listino');
        }
        if (scelto != null) return risultato(scelto, 'listino');
        if (salvato != null) return risultato(salvato, 'inserito');
        for (const p of [pRiga, vStesso]) {
            if (stessaRiga(p) && !p.auto && p.fisso?.costo != null)
                return risultato(tonda(costoPezzo(p, salvati).costo * quantita / (Number(p.manuale.quantita) || 1)), 'fisso');
        }
        if (delCodice?.costo != null && delCodice.fonte === 'listino') return risultato(tonda(delCodice.costo * quantita), 'listino');
        // Un prezzo già pagato è un riferimento, non la prova del prelievo per questo PC.
        if (mag != null) return risultato(mag, 'riferimento_magazzino');
        if (riferimentoSostituzione?.costo != null) return { ...risultato(riferimentoSostituzione.costo, 'riferimento_sostituzione'), prezzo_il: riferimentoSostituzione.il };
        const refPart = [pRiga,vStesso].find(p=>stessaRiga(p) && p.riferimento_costo);
        const ref = sch?.stima || (sch?.riferimento_costo ? sch : refPart?.riferimento_costo);
        if (ref && ['budget','riferimento_excel','riferimento_altro'].includes(ref.fonte) && Number.isFinite(ref.costo) && ref.costo >= 0)
            return {costo:tonda(ref.costo * quantita / (ref === sch || ref === sch?.stima ? 1 : Number(refPart?.manuale?.quantita)||1)),fonte:ref.fonte,riferimento:ref};
        return risultato(null, null);
    }

    async function aggiornaOrdine(orderId) {
        const ctx = contesti[orderId];
        if (!ctx) return;
        stile();
        let dati = null;
        try { dati = await carica(); } catch (e) { /* mostrato nel riquadro */ }
        if ((dati?.magazzino?.length || Object.values(costiProdotto()).some(x=>x.magazzino)) && Date.now() - inv.caricatoIl > 60000)
            try { await leggiInventario(); } catch (e) { /* senza verifica non si considera il pezzo già prelevato */ }
        const conti = { man: 0, mancanti: [], stime: 0, righe: [] };
        const auto = pcContabile(dati, orderId);
        const salvati = leggiLS(K_FISSI, {});
        const risoluzioniCommerciali = [];
        for (const row of righe(orderId)) {
            const tipo = row.dataset.componentType;
            const man = manualeDellaRiga(row);
            const v = dati ? voceAutomatica(dati, ctx, tipo, man.ean, man.fornitore) : null;
            const sch = costoScheda(dati, man.ean, man.fornitore);
            // scheda senza fornitore ma con il codice di un fornitore (es. monitor MONLG-GAM0046 di ACTION): e' quel pezzo
            const delCodice = fornitoreVago(man.fornitore) ? pezzoDelCodice(dati, man.ean) : null;
            const componente = componenteDistinta(orderId, {tipo,...man});
            const acquistato = acquistoParziale(componente, proprietaOrdine(orderId)[K_ACQUISTI_PARZIALI]);
            const pagato = acquistato?.stato === 'pagato' ? acquistato.costo : prezzoAcquisto(orderId, tipo, man.ean);
            // 30/09 (Antonio: «il gestionale mi ha detto di non sapere il costo del kit»): conta sempre il pezzo scritto
            // nella scheda. La voce dell'opzione del cliente vale solo se la scheda ha proprio quel pezzo; altrimenti
            // vale la voce del pezzo della scheda (per codice) o il pezzo dell'automatico per quella riga (case ATX
            // della regola del gestionale, kit e monitor dei bundle, dissipatore del colore del case).
            const scelto = sceltaUguale(v, auto, tipo, man.ean, man.fornitore);
            const vStesso = v && v.manuale && chiave(v.manuale.codice) === chiave(man.ean) ? v : vocePerCodice(dati, ctx, tipo, man.ean, man.fornitore);
            const pRiga = pezzoDellaRiga(auto, tipo, man.ean);
            const quantita = Math.max(1, Number(row.dataset.quantity) || Number(componentiSalvati(orderId).find(c => c.type === tipo && chiave(c.ean) === chiave(man.ean))?.quantity) || 1);
            const pMag = magazzinoDellaRiga(orderId,{tipo,...man,quantita},dati,auto);
            const mag = costoDelPrelievo(pMag);
            const inserito = acquistato?.stato === 'ordinato' && Number.isFinite(acquistato.costo_previsto)
                ? acquistato.costo_previsto : costoInseritoOrdine(orderId, tipo, man.ean, man.fornitore, quantita, auto);
            const quotazioni = quotazioniDellaRiga(dati, { ...man, quantita });
            const offertaAttuale = quotazioni.proprio;
            const {costo, fonte, prezzo_il, riferimento} = costoRigaVerificato({ tipo, nome:man.nome, ean: man.ean, fornitore: man.fornitore, quantita, pagato, inserito, mag, magPreso: pezzoPreso(pMag),
                offerta: offertaAttuale, sch, vStesso, scelto, pRiga, salvato: costoManualeSalvato(tipo, man.ean), delCodice, salvati,
                riferimentoSostituzione: costoSostituzione(tipo, man.ean, man.fornitore, quantita) });
            // 02/10 (Antonio: «nei pezzi non vedo i nomi precisi dei componenti»): nome esatto del prodotto (listino o
            // scheda); la scheda dell'assemblatore resta generica (chipset), qui serve a chi compra
            const stessoCodice = (m) => m && m.descrizione && chiave(m.codice) === chiave(man.ean) ? m.descrizione : '';
            const salvatoRiga = componentiSalvati(orderId).find(x => x.type === tipo && chiave(x.ean) === chiave(man.ean));
            // Il codice del case base identifica la distinta. Un nome recuperato per somiglianza non lo sostituisce.
            const nomeCaseBase = tipo === 'CASE' && /^(?:CASE ATX|NOUA (?:FLOW|VITRA|VISION))(?: (?:WHITE|BLACK|BIANCO|NERO))?$/i.test(String(man.ean || '').trim()) ? man.ean : '';
            const descrizione = nomeSceltaManuale(sceltaEsplicitaAcquisto(orderId,{tipo,...man})) ||
                nomeCaseBase || stessoCodice(vStesso && vStesso.manuale) || stessoCodice(pRiga && pRiga.manuale) ||
                (sch && sch.descrizione) || (delCodice && delCodice.descrizione) || (salvatoRiga && salvatoRiga.name) || man.nome;
            const M = window.MontaggioExport;
            const nomeCommerciale = M?.nomeCommercialeVerificato?.(tipo, man.fornitore, man.ean) || [descrizione, salvatoRiga?.name, man.nome, man.ean]
                .map(nome => M?.nomeCommerciale?.(nome, man.ean)).find(Boolean);
            const sceltaColore = proprietaOrdine(orderId)._colori_componenti?.[tipo];
            const coloreSalvato = sceltaColore && String(sceltaColore.codice || '').trim().toUpperCase() === String(man.ean || '').trim().toUpperCase()
                && String(sceltaColore.fornitore || '').trim().toUpperCase() === String(man.fornitore || '').trim().toUpperCase()
                && (man.ean || sceltaColore.nome === salvatoRiga?.name) ? sceltaColore.colore : '';
            const coloreProdotto = M?.coloreCommerciale?.(tipo, descrizione, man.ean)
                || M?.coloreCommerciale?.(tipo, salvatoRiga?.name || man.nome, man.ean, coloreSalvato);
            const ref = componente?.id != null && identitaAcquisto({id:orderId}, {tipo,...man,quantita}, componente);
            const esclusa = !!ref && esclusioneAcquisto(ref, proprietaOrdine(orderId)[K_ESCLUSIONI_ACQUISTO]);
            // La fonte del prezzo non cambia l'identità salvata della riga (né la chiave del costo manuale).
            const riga = { tipo, quantita, ean: man.ean, fornitore: man.fornitore,
                nome: man.nome, descrizione, nomeCommerciale, coloreProdotto, costo, fonte, prezzo_il, riferimento, magazzino:pMag?.mag, consigliato: consigliato(auto, tipo, salvati),
                componentId:componente?.id, acquistato, esclusa,
                ...((costo == null || fonte==='riferimento_altro') && quotazioni.alternativa ? {offertaAlternativa:quotazioni.alternativa} : {}) };
            conti.righe.push(riga);
            if(M && window.SupabaseDB?.getCommercialComponent && (!nomeCommerciale || (!coloreProdotto && ['CASE','COOLER'].includes(tipo)))){
                risoluzioniCommerciali.push(window.SupabaseDB.getCommercialComponent(tipo, man.ean, man.fornitore).then(prodotto => {
                    if(!prodotto) return;
                    riga.nomeCommerciale ||= M.nomeCommerciale(prodotto.nome, man.ean);
                    riga.coloreProdotto ||= M.coloreCommerciale(tipo, prodotto.nome, man.ean, prodotto.colore);
                }));
            }
            if (costo == null) conti.mancanti.push(conti.righe[conti.righe.length - 1]);
            else conti.man += costo;
        }
        await Promise.allSettled(risoluzioniCommerciali);
        conti.confermato = acquistoConfermato(orderId);
        const precedenteUpgrade = (ultimiConti[orderId] && ultimiConti[orderId].montaggioUpgrade) || [];
        // Offline non autorizza a rimontare il pezzo base. Un rimborso verificato richiede controllo fisico.
        conti.montaggioUpgrade = dati ? pianoMontaggioUpgrade(auto, conti.righe, salvati) : precedenteUpgrade;
        conti.upgradeRitirati = dati && precedenteUpgrade.some(x => !scelteUpgradeMontaggio(auto).has(x.tipo)) ||
            !!(ultimiConti[orderId] && ultimiConti[orderId].upgradeRitirati);
        mostraMontaggioUpgrade(orderId, conti.montaggioUpgrade);
        for (const row of righe(orderId)) {
            const m = manualeDellaRiga(row);
            const r = conti.righe.find(x => x.tipo === row.dataset.componentType && chiave(x.ean) === chiave(m.ean) &&
                String(x.fornitore || '').toUpperCase() === String(m.fornitore || '').toUpperCase());
            const avviso = row.dataset.accPaid === '1' || !r || r.acquistato || r.esclusa ? null : disponibilitaRiga(dati, auto, r, conti.confermato || auto?.solo_contabile);
            if (r) r.verificaDisponibilita = avviso;
            segnaDisponibilitaRiga(row, orderId, r, avviso);
        }
        ultimiConti[orderId] = conti;
        await mostraUtile(orderId, conti, dati);
    }

    async function mostraUtile(orderId, conti, dati) {
        const el = box(orderId);
        if (!el) return;
        let ordini = [];
        try { ordini = JSON.parse(sessionStorage.getItem('shopify_orders') || '[]'); } catch (e) { ordini = []; }
        const auto = pcContabile(dati, orderId);
        const recenti = window.UpgradePaidSync?.ordiniRecenti?.() || ordini;
        const extraShopify = (window.UpgradePaidSync?.incassi?.(recenti) || []).filter(u =>
            u.scheda === String(orderId) && !(auto?.upgrade_pagati || []).some(a =>
                a.ordine_upgrade === u.ordine_upgrade && a.valore === u.valore));
        const avvisoShopify = extraShopify.length ? `<div class="acc-esito pos acc-upgrade-pagati">⬆ UPGRADE SHOPIFY PAGATI · ${extraShopify.map(u =>
            esc(u.ordine_upgrade) + ' · ' + esc(u.valore) + (u.quantita > 1 ? ' × ' + u.quantita : '')).join(' · ')}</div>` : '';
        const vendita = prezzoVendita(orderId, ordini, auto, window.UpgradePaidSync?.ordiniRecenti?.());
        const riepilogoSpeditoMancante = !auto && ordini.some(o => String(o.id)===String(orderId).split('.')[0] && o.fulfillment_status==='fulfilled');
        const congelato = acquistoSnapshot(orderId);
        let extra = 0, vociPers = [], personalizzatiMancanti = [], erroreVoci = false;
        try {
            const voci = congelato ? [] : (window.SupabaseDB?.getCustomItemsByOrder
                ? await window.SupabaseDB.getCustomItemsByOrder(orderId)
                : (typeof loadCustomItemsFromDB === 'function' ? await loadCustomItemsFromDB(orderId) : []));
            vociPers = voci || [];
            for (const it of voci || []) {
                const q = Math.max(1,Number(it.quantity ?? it.quantita)||1);
                const codice = `CUSTOM-${it.id}`;
                const manuale = costoInseritoOrdine(orderId,'PERSONALIZZATO',codice,'',q);
                const raw = it.price ?? it.prezzo;
                const p = raw == null || raw === '' ? NaN : Number(raw);
                if (manuale != null) extra += manuale;
                else if (Number.isFinite(p) && p >= 0) extra += p * q;
                else personalizzatiMancanti.push({tipo:'PERSONALIZZATO',ean:codice,descrizione:it.value || it.name || 'Voce personalizzata',quantita:q,extra:true});
            }
        } catch (e) { erroreVoci = true; }
        // 02/10: mentre la scheda si ridisegna (cambio di scrivania) le righe dei pezzi possono non esserci ancora:
        // senza pezzi il conto darebbe tutto il pagato come utile (es. #4821 «1002,81 € in target» per qualche secondo)
        if (!(conti && conti.righe && conti.righe.length) && !vociPers.length) {
            el.className = 'acc-utile';
            el.innerHTML = '<div class="riga"><span>⏳ Conto in calcolo…</span></div>';
            return;
        }
        const serviziLista = congelato?.spese?.servizi || serviziPc(auto);
        const servizi = tonda(serviziLista.reduce((t, x) => t + (x.costo || 0), 0));
        const extraLista = congelato?.spese?.opzioni || extraOrdine(auto, righe(orderId).map(row => row.dataset.componentType), vociPers, leggiLS(K_FISSI, {}));
        if (congelato?.spese) extra = congelato.spese.personalizzati;
        try { righeOpzioniScheda(orderId, extraLista); } catch (e) { console.warn('[ACCOPPIAMENTO] opzioni', e); }
        const costoExtra = tonda(extraLista.filter(x => !x.personalizzata).reduce((t, x) => t + (x.costo || 0), 0));
        const fissatiMontaggio = congelato?.spese?.montaggio || [];
        const montaggio = [...fissatiMontaggio, ...(conti.montaggioUpgrade || []).filter(x => !fissatiMontaggio.some(f => f.ordine === x.ordine && f.tipo === x.tipo))];
        const costoMontaggio = tonda(montaggio.reduce((t, x) => t + (x.costo || 0), 0));
        const costo = conti.man + extra + servizi + costoExtra + costoMontaggio;
        const avvisi = auto && auto.avvisi && auto.avvisi.length
            ? `<div class="acc-avvisi">⚠ ${auto.avvisi.map(esc).join('<br>⚠ ')}<br><small>L'ordine è stato comprato così: controlla la distinta prima di ordinare.</small></div>` : '';
        const ordineManuale = String(orderId).startsWith('MANUAL_');
        const venditaManualeMancante = !vendita && ordineManuale;
        if (!vendita && !venditaManualeMancante) {
            el.className = 'acc-utile';
            el.innerHTML = avvisoShopify + rigaNonPagate(auto) + `<div class="riga"><span>Costo pezzi (manuale)</span><span class="forte">${eur(costo)}</span></div>` +
                `<div class="mancanti">Prezzo di vendita non trovato per questo ordine: utile non calcolabile.</div>` + avvisi;
            return;
        }
        const lista = conti.mancanti;
        const vociMancanti = [...lista, ...(congelato ? [] : personalizzatiMancanti), ...extraLista.filter(x => !x.personalizzata && x.costo == null).map(x => ({
            ...x, ean: x.codice || x.chiave, quantita: 1, extra: true
        })), ...montaggio.filter(x => x.costo == null).map(x => ({ tipo: x.tipo, ean: x.codice || x.scelta,
            descrizione: x.scelta, fornitore: x.fornitore || '', quantita: 1, extra: true }))];
        const nMancanti = vociMancanti.length + (erroreVoci ? 1 : 0) + (riepilogoSpeditoMancante ? 1 : 0) + (vendita?.iva_vendita?.da_verificare ? 1 : 0);
        conti.nMancantiExtra = nMancanti - lista.length;
        const obiettivoConto = congelato ? congelato.spese.obiettivo : auto?.obiettivo;
        conti.spese = { servizi: serviziLista, opzioni: extraLista.filter(x => !x.personalizzata), personalizzati: extra, montaggio,
            obiettivo: obiettivoConto ?? null };
        const montaConto = (u, avvisiConto, nota) => {
            if (!window.MGOrderGlass) return;
            const original = ordini.find(o => String(o.id) === String(orderId).split('.')[0]);
            const cliente = [original?.customer?.first_name, original?.customer?.last_name].filter(Boolean).join(' ') || original?.customerName || '';
            const custom = vociPers.map(it => {
                const q = Math.max(1,Number(it.quantity ?? it.quantita)||1);
                const manuale = costoInseritoOrdine(orderId,'PERSONALIZZATO',`CUSTOM-${it.id}`,'',q);
                const raw = it.price ?? it.prezzo;
                const n = raw == null || raw === '' ? NaN : Number(raw);
                return {...it,costo:manuale ?? (Number.isFinite(n) && n>=0 ? n*q : null)};
            });
            if (congelato && extra > 0 && !custom.length) custom.push({id:'CONFERMATI',name:'Extra personalizzati già confermati',costo:extra,locked:true});
            window.MGOrderGlass.mount(el,{orderId,verifica:proprietaOrdine(orderId)._verifica_montaggio,conti,auto,vendita,venditaManualeMancante,modificaVendita:ordineManuale,cliente,costo,nMancanti,utile:u,obiettivo:obiettivoConto,
                extraLista:extraLista.map(x=>({...x,locked:!!congelato})),custom,montaggio,servizi:serviziLista,generato:dati?.generato,listini:dati?.listini,
                paidTypes:[...scelteUpgradeMontaggio(auto).keys()],
                proposte:vendita && dati?.politica_acquisto==='cpu-tutti-primari-v2' ? proposteOrdine(dati,orderId,conti.righe) : [],
                noticeHtml:nota,
                avvisi:[...avvisiConto,
                    ...(riepilogoSpeditoMancante ? ['Riepilogo costi della scheda spedita non disponibile: utile da verificare.'] : []),
                    ...(erroreVoci ? ['Voci personalizzate non leggibili: ricarica prima di confermare acquisti.'] : [])]}, {
                change:r=>apriCambioPezzo(orderId,r), cost:r=>apriCosto(orderId,r),
                sale:pulsante=>apriTotaleVenditaManuale(orderId,pulsante),
                manual:r=>apriModificaManuale(orderId,r).catch(e=>avvisa(e.message,'error')),
                exclude:r=>escludiDallaScheda(orderId,r).catch(e=>avvisa(e.message,'error')),
                purchase:r=>registraDallaScheda(orderId,r).catch(e=>avvisa(e.message,'error')),
                plan:()=>aggiornaScrivania(scrivaniaAttiva(),document.querySelector('#processed-container .acc-barra') || el.querySelector('.mg-glass-account'),[String(orderId)]),
                refresh:async()=>{await carica(true);await aggiornaOrdine(orderId);},
                confirm:section=>confermaScrivania(scrivaniaAttiva(),section,[String(orderId)])
            });
        };
        if (venditaManualeMancante) {
            el.className = 'acc-utile incompleto';
            el.innerHTML = `<p>Prezzo di vendita da inserire per calcolare l’utile.</p>`;
            montaConto(null, auto?.avvisi || [], '');
            return;
        }
        const u = utile(vendita.totale, costo, vendita);
        el.className = 'acc-utile ' + (nMancanti ? 'incompleto' : (u.lordo < 0 ? 'neg' : 'pos'));
        const perche = !auto && stato.errore
            ? ` I costi dei pezzi arrivano dai dati automatici (${esc(stato.errore)}): appena ci sono l'utile si calcola da solo.`
            : '';
        const mancanti = lista.length
            ? `<div class="mancanti">Mancano i costi di: ${lista.map((m, i) =>
                `<a data-i="${i}" title="Inserisci il costo netto di questo pezzo">${esc(m.tipo)}</a>`).join(', ')} <small>(clic sul nome per inserire il costo netto)</small>.${perche}</div>`
            : '';
        let acquistato = '', consiglio = '';
        if (conti.confermato) {
            const senzaPrezzo = conti.righe.filter(r => r.fonte !== 'acquistato').length;
            acquistato = `<div class="acc-acquistato">✅ Pezzi acquistati: nei conti ci sono i prezzi pagati` +
                (senzaPrezzo ? ` <small>(${senzaPrezzo === 1 ? '1 pezzo cambiato dopo, a prezzo di oggi' : `${senzaPrezzo} pezzi cambiati dopo, a prezzo di oggi`})</small>` : '') +
                (congelato ? ' · costi di componenti, opzioni e servizi fissati alla conferma</div>'
                    : ` · <a class="acc-link" data-sblocca="1" title="I prezzi pagati si cancellano e si torna ai prezzi di oggi">annulla conferma</a></div>`);
        } else if (auto && !nMancanti) {
            // 02/10 (#4821): si confronta pezzo per pezzo con lo stesso incasso, non con il conto dell'Automatico (che non ha
            // kit, monitor e voci della scheda): prima diceva +195 € su un ordine col monitor
            const risparmio = tonda(conti.righe.reduce((t, r) => t + (r.consigliato && r.costo != null && r.fonte !== 'stima'
                && r.costo - r.consigliato.costo >= 1 ? r.costo - r.consigliato.costo : 0), 0));
            const uAlt = utile(vendita.totale, costo - risparmio, vendita);
            if (risparmio && uAlt.srl - u.srl >= 5) {
                consiglio = `<div class="acc-consiglio">💡 Con i pezzi consigliati dall'Automatico l'utile SRL sarebbe <b>${eur(uAlt.srl)}</b> ` +
                    `(+${eur(tonda(uAlt.srl - u.srl))}), se non li hai ancora comprati: «AGGIORNA PREZZI PRODOTTO» li propone</div>`;
            }
        }
        const nonDisponibile = !auto && stato.errore && !conti.mancanti.length
            ? `<div class="riga"><small>Automatico non disponibile: ${esc(stato.errore)}</small></div>` : '';
        const diversi = auto?.solo_contabile ? [] : pezziDiversi(righe(orderId).map(row => ({ tipo: row.dataset.componentType, ean: manualeDellaRiga(row).ean })), auto);
        const firmaGW = dati?.riferimento_gpu_watch;
        const riferimentoGW = firmaGW && !congelato ? `<div class="riga nota"><span>${firmaGW.allineato_excel
            ? `Excel GPU Watch allineato · versione ${esc(String(firmaGW.impronta || '').slice(0, 12))}`
            : 'Riferimenti Excel GPU Watch da aggiornare: il conto usa il prezzo di questo ordine'}</span></div>` : '';
        const scartoRif = auto?.riferimento_gpu_watch?.scostamento_distinta;
        const avvisoRif = scartoRif && !congelato ? `<div class="acc-costi-mancanti">Riferimenti della build da riconciliare: ` +
            `distinta Excel ${eur(scartoRif.costo_distinta)}, costo approvato GPU Watch ${eur(scartoRif.costo_riferimento)}. ` +
            `Differenza ${eur(scartoRif.differenza)}: non aggiunta automaticamente al costo di questo ordine.</div>` : '';
        const oggi = !congelato && auto && auto.listino_oggi != null && Math.abs(Number(auto.listino_oggi) - vendita.pc) >= 1
            ? `<div class="riga nota"><span>Oggi la build è a ${eur(Number(auto.listino_oggi))} sul sito</span></div>` : '';
        const costi = [
            { testo: conti.confermato ? 'Pezzi acquistati <small>(prezzi pagati)</small>'
                : `Pezzi della scheda <small>(prezzi di oggi${conti.stime ? `, ${conti.stime} stimati` : ''})</small>`, valore: tonda(conti.man + extra), sempre: true },
            { testo: `Opzioni fuori scheda <small>(${esc(extraLista.map(x => x.nome).join(', '))})</small>`, valore: costoExtra },
            { testo: 'Montaggio e spedizione', valore: servizi, sempre: true },
            { testo: 'Nuovi pezzi upgrade <small>(costi stimati, acquisto da confermare)</small>', valore: costoMontaggio },
        ];
        // 01/10: «il riquadretto … suddividerlo per menu: dei pulsanti che ci clicchi e si apre la parte interessata»
        const avvisiAuto = (auto && auto.avvisi) || [];
        const opzioniSenzaCosto = extraLista.filter(x => x.costo == null).map(x => x.nome);
        const mancantiOpzioni = opzioniSenzaCosto.length
            ? `<div class="mancanti">Manca il costo di: ${esc(opzioniSenzaCosto.join(', '))} <small>(inseriscilo in «➕ Opzioni»)</small></div>` : '';
        const costiDaConfermare = conti.confermato ? [] : conti.righe.map((r,i)=>({...r,i})).filter(r=>['fisso','budget','riferimento_excel','riferimento_altro','riferimento_magazzino','riferimento_sostituzione','stima','altro'].includes(r.fonte));
        const nAvvisi = lista.length + opzioniSenzaCosto.length + diversi.length + avvisiAuto.length + (consiglio ? 1 : 0);
        const sezioni = [
            { id: 'conto', nome: '💶 Conto', html: `<div class="acc-conto">${contoOrdine({ ...vendita, provvisorio:!!costiDaConfermare.length, data: vendita.data || (auto && auto.data) }, costi, nMancanti, obiettivoConto)}${oggi}${riferimentoGW}${avvisoRif}</div>` + acquistato },
            { id: 'pezzi', nome: '🔍 Pezzi', html: corpoPezzi(conti.righe, conti.confermato, true) + nonDisponibile },
            montaggio.length ? { id: 'upgrade', nome: `⬆ Upgrade (${montaggio.length})`, html: dettagliMontaggioUpgrade(montaggio) } : null,
            extraLista.length ? { id: 'opzioni', nome: `➕ Opzioni (${extraLista.length})`, html: righeExtra(extraLista) } : null,
            nAvvisi ? { id: 'avvisi', nome: `⚠ Avvisi (${nAvvisi})`, allerta: lista.length + opzioniSenzaCosto.length + diversi.length + avvisiAuto.length > 0,
                html: mancanti + mancantiOpzioni + righePezziDiversi(diversi, nMancanti ? null : utileConPezziGiusti(vendita.totale, costo, diversi, conti.righe, vendita)) + avvisi + consiglio } : null
        ].filter(Boolean);
        const aperta = sezioni.some(x => x.id === sezioniAperte[orderId]) ? sezioniAperte[orderId] : null;
        el.innerHTML =
            rigaUpgradeAttesa(orderId) + avvisoShopify + rigaNonPagate(auto) +
            (riepilogoSpeditoMancante ? '<div class="acc-esito" role="alert">Riepilogo costi della scheda spedita non disponibile: utile da verificare.</div>' : '') +
            (conti.upgradeRitirati ? '<div class="acc-esito" role="status">⚠ Pagamento upgrade modificato o ritirato: verificare cosa è stato acquistato e montato. Nessun movimento di magazzino automatico.</div>' : '') +
            (montaggio.length ? '<div class="acc-esito" role="status">⬆ Distinta di montaggio aggiornata · conto provvisorio, nuovi pezzi da verificare</div>' : '') +
            (montaggio.length && !nMancanti ? `<div class="acc-esito">UTILE SRL STIMATO · ${eur(u.srl)} · include il pezzo sostituito</div>` :
                costiDaConfermare.length && !nMancanti ? `<div class="acc-esito acc-provvisorio" role="status">UTILE STIMATO ${eur(u.srl)} · ${costiDaConfermare.length} costi di riferimento</div>` :
                rigaEsito(u, nMancanti, obiettivoConto)) + (conti.confermato ? '<div class="acc-acquistati-mini">✅ acquisti precedenti conservati</div>' : '') +
            pannelloCostiMancanti(vociMancanti) +
            pannelloCostiRiferimento(costiDaConfermare) +
            (erroreVoci ? '<div class="acc-costi-mancanti" role="alert">Voci personalizzate non leggibili: impossibile verificare i loro costi. Ricarica la scheda prima di confermare l’acquisto.</div>' : '') +
            `<div class="acc-menu">` + sezioni.map(x => `<button type="button" data-sez="${x.id}" class="${x.id === aperta ? 'attivo' : ''}${x.allerta ? ' allerta' : ''}">${x.nome}</button>`).join('') +
            `<button type="button" data-ordine-cliente="1" title="Gira la scheda: cosa ha comprato il cliente su Shopify">🧾 Ordine cliente</button>` +
            (auto ? `<button type="button" data-vai="${esc(String(orderId).split('.')[0])}" title="Apri quest'ordine nella Panoramica">↗ Panoramica</button>` : '') + `</div>` +
            sezioni.map(x => `<div class="acc-sez" data-sez="${x.id}"${x.id === aperta ? '' : ' hidden'}>${x.html}</div>`).join('');
        el.querySelectorAll('[data-costo-mancante]').forEach(b => b.addEventListener('click', e => {
            e.stopPropagation(); apriCosto(orderId, vociMancanti[Number(b.dataset.costoMancante)]);
        }));
        el.querySelectorAll('[data-offerta-mancante]').forEach(b => b.addEventListener('click', e => {
            e.stopPropagation(); const r = vociMancanti[Number(b.dataset.offertaMancante)];
            if (r) apriCambioPezzo(orderId, {...r, ricerca:r.offertaAlternativa.mpn || r.offertaAlternativa.codice});
        }));
        el.querySelectorAll('[data-costo-riga]').forEach(b => b.addEventListener('click', e => {
            e.stopPropagation(); apriCosto(orderId, conti.righe[Number(b.dataset.costoRiga)]);
        }));
        el.querySelectorAll('.acc-menu [data-sez]').forEach(b => b.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const id = b.dataset.sez;
            const giaAperta = sezioniAperte[orderId] === id;
            sezioniAperte[orderId] = giaAperta ? null : id;
            el.querySelectorAll('.acc-menu [data-sez]').forEach(x => x.classList.toggle('attivo', !giaAperta && x.dataset.sez === id));
            el.querySelectorAll('.acc-sez').forEach(x => { x.hidden = giaAperta || x.dataset.sez !== id; });
        }));
        el.querySelectorAll('[data-ordine-cliente]').forEach(b => b.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const giro = el.closest('.flip-container');
            if (giro) giro.classList.add('flipped');
        }));
        el.querySelectorAll('.mancanti a').forEach(a => a.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const m = lista[parseInt(a.dataset.i, 10)];
            if (m) apriCosto(orderId, m);
        }));
        el.querySelectorAll('[data-sblocca]').forEach(a => a.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            if (!confirm('Annullare la conferma di acquisto di questo PC?\nI prezzi pagati si cancellano e l\'utile torna ai prezzi di oggi.')) return;
            try {
                await salvaPrezzi(orderId, conti.righe.map(r => ({ type: r.tipo, ean: r.ean, price: null })));
                avvisa('Conferma di acquisto annullata', 'success');
            } catch (e) { avvisa('Conferma non annullata: ' + (e && e.message ? e.message : e), 'error'); }
            aggiornaOrdine(orderId);
        }));
        el.querySelectorAll('[data-extra]').forEach(a => a.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const x = extraLista[parseInt(a.dataset.extra, 10)];
            if (x) apriCosto(orderId, { ...x, ean: x.codice || x.chiave, quantita: 1, extra: true });
        }));
        el.querySelectorAll('[data-vai]').forEach(a => a.addEventListener('click', (ev) => {
            ev.stopPropagation();
            apriAutomatico(a.dataset.vai);
        }));
        el.querySelectorAll('[data-cambia]').forEach(b => b.addEventListener('click', (ev) => {
            ev.stopPropagation();
            apriCambioPezzo(orderId, conti.righe[parseInt(b.dataset.cambia, 10)]);
        }));
        montaConto(u, [...avvisiAuto,...diversi.map(x=>`${x.tipo}: ${x.motivo || `nella scheda ${x.scheda}; da verificare ${x.giusto}`}`)],
            rigaUpgradeAttesa(orderId)+avvisoShopify + rigaNonPagate(auto)+avvisoRif+
            (conti.upgradeRitirati ? '<div class="mg-glass-warnings" role="alert">Pagamento upgrade modificato o ritirato: verifica i pezzi acquistati e da montare.</div>' : ''));
    }

    // Chiamata dopo che l'operatore ha cambiato a mano un pezzo: si ricalcola l'utile
    function pezzoModificato(orderId) {
        if (contesti[orderId]) aggiornaOrdine(orderId).catch(() => {});
    }

    function upgradeInAttesa(events) { stato.upgradeAttesi = events || []; }
    function upgradeDaAllineare(orderId) { return stato.upgradeAttesi.some(e => e.scheda === String(orderId)); }
    function rigaUpgradeAttesa(orderId) {
        const events = stato.upgradeAttesi.filter(e => e.scheda === String(orderId));
        if (!events.length) return '';
        return `<div class="acc-esito" role="status">⏳ ${events.some(e => e.ritirato) ? 'PAGAMENTO MODIFICATO · verifica pezzi in corso' : 'UPGRADE PAGATO · aggiornamento pezzi in corso'}: ` +
            events.map(e => `${esc(e.valore)} (${esc(e.ordine_upgrade)})`).join(', ') +
            `. La scheda si aggiornerà automaticamente. Non rielaborare l’ordine.</div>`;
    }
    async function aggiornaSchedeUpgrade() {
        await Promise.all(Object.keys(contesti).map(id => aggiornaOrdine(id).catch(() => {})));
        if (riepilogo.modo === 'auto' && !riepilogo.inCaricamento && document.querySelector('#suppliers-container.active'))
            await renderRiepilogoAuto(false, false, Boolean(riepilogo.ultimo));
    }

    // Chiamata da loadComponentsForOrder quando le righe dell'ordine sono pronte
    let timerEconomico = null;
    async function ridisegnaContiAperti() {
        if (typeof document === 'undefined') return;
        await Promise.all(Object.keys(contesti).filter(id => !acquistoConfermato(id) && document.getElementById(`components-${id}`)).map(id => aggiornaOrdine(id)));
        if (document.getElementById('automatico-container')?.classList.contains('active')) await renderPagina();
    }
    async function aggiornaCorrezioniProdotto() {
        if (!window.SupabaseDB?.getProductCostCorrections) return false;
        const prima = JSON.stringify(costiProdotto());
        stato.correzioniProdotto = await window.SupabaseDB.getProductCostCorrections();
        if (JSON.stringify(costiProdotto()) === prima) return false;
        if (stato.dati) annota(stato.dati);
        await ridisegnaContiAperti();
        return true;
    }
    async function aggiornaEconomiaAperta() {
        if (typeof document === 'undefined' || document.hidden || !password() || stato.inCorso) return false;
        let correzioni = false;
        try { correzioni = await aggiornaCorrezioniProdotto(); } catch { /* il listino si verifica comunque */ }
        const precedente = { dati: stato.dati, caricatoIl: stato.caricatoIl };
        const prima = precedente.dati?.generato;
        let verificato = false;
        try {
            const dati = verificaListini(await carica(true));
            verificato = true;
            if (dati.generato === prima) return correzioni;
            await ridisegnaContiAperti();
            return true;
        } catch {
            if (!verificato) {
                stato.dati = precedente.dati;
                stato.caricatoIl = precedente.caricatoIl;
                stato.promessa = null;
            }
            return correzioni;
        }
    }
    function avviaAggiornamentoEconomico() {
        if (timerEconomico || typeof setInterval !== 'function') return;
        timerEconomico = setInterval(aggiornaEconomiaAperta, 60000);
    }

    function decora(orderId, ctx) {
        avviaAggiornamentoEconomico();
        contesti[orderId] = { configKey: ctx.configKey, variants: ctx.variants || {}, allItems: ctx.allItems || [] };
        try { barraScrivania(); } catch (e) { console.warn('[ACCOPPIAMENTO] barra', e); }
        aggiornaOrdine(orderId).catch(err => console.warn('[ACCOPPIAMENTO] ', err));
    }

    // ================================================================ SCRIVANIE E1–E4 (Antonio 30/09)
    // «Due pulsanti per ogni scrivania: AGGIORNA PREZZI PRODOTTO, che aggiorna in tempo reale i pezzi che
    // servono attraverso i nostri fornitori con le regole che conosci, e CONFERMA ACQUISTO PEZZI, quando
    // abbiamo comprato i pezzi dei PC di quella scrivania: fino ad allora si aggiorna quante volte si vuole.»
    const URL_AGGIORNA_LISTINI = 'https://minimal-gamers-listini-scheduler.theminimalgamers.workers.dev/aggiorna-listini';
    // The full supplier acquisition may use the backend's 30-minute limit,
    // followed by catalog publication. Do not fail a healthy run after 9 minutes.
    const ATTESA_LISTINI_MS = 35 * 60 * 1000;
    const ultimiConti = {};                      // orderId -> conti dell'ultimo calcolo del riquadro
    const sezioniAperte = {};                    // orderId -> sezione aperta nel riquadro (conto, pezzi, opzioni, avvisi)

    function componentiSalvati(orderId) {
        try {
            return (typeof processedOrdersCache !== 'undefined' && processedOrdersCache && processedOrdersCache[orderId]
                && processedOrdersCache[orderId].components) || [];
        } catch (e) { return []; }
    }

    // Prezzo pagato di un pezzo (colonna price, scritta da «CONFERMA ACQUISTO PEZZI»)
    function prezzoAcquisto(orderId, tipo, ean) {
        const fissato = acquistoSnapshot(orderId)?.righe?.find(r => r.tipo === tipo && chiave(r.ean) === chiave(ean));
        if (fissato && Number.isFinite(fissato.costo)) return fissato.costo;
        const c = componentiSalvati(orderId).find(x => x.type === tipo && chiave(x.ean) === chiave(ean));
        if (!c || c.price === null || c.price === undefined || c.price === '') return null;
        const n = Number(c.price);
        return isNaN(n) ? null : n;
    }

    const acquistoConfermato = (orderId) => !!acquistoSnapshot(orderId)?.righe?.length || componentiSalvati(orderId).some(x => x.price !== null && x.price !== undefined && x.price !== '');

    async function salvaPrezzi(orderId, prezzi) {
        const db = typeof window !== 'undefined' ? window.SupabaseDB : null;
        if (!db || typeof db.setComponentPrices !== 'function') throw new Error('database non pronto');
        await db.setComponentPrices(orderId, prezzi);
        for (const p of prezzi) {                  // stessa cosa nella copia in memoria del gestionale
            const c = componentiSalvati(orderId).find(x => x.type === p.type && chiave(x.ean) === chiave(p.ean));
            if (c) c.price = p.price === null || p.price === undefined || p.price === '' ? null : Math.round(Number(p.price) * 100) / 100;
        }
    }

    function scrivaniaAttiva() {
        const t = document.querySelector('.tab-button.active');
        return ({ processed: 1, 'processed-e2': 2, 'processed-e3': 3, 'processed-e4': 4 })[t ? t.dataset.tab : ''] || null;
    }

    function ordiniScrivania() {
        return Array.from(document.querySelectorAll('#processed-container .order-card[data-order-id]'))
            .map(c => c.dataset.orderId).filter(id => contesti[id]);
    }

    function barraScrivania() {
        const cont = document.getElementById('processed-container');
        const n = scrivaniaAttiva();
        if (!cont || !n) return;
        const vecchia = cont.querySelector('.acc-barra');
        if (vecchia && vecchia.dataset.scrivania === String(n)) return;
        if (vecchia) vecchia.remove();
        stile();
        const b = document.createElement('div');
        b.className = 'acc-barra';
        b.dataset.scrivania = String(n);
        b.innerHTML = `<button type="button" class="acc-btn-aggiorna" title="Listini dei fornitori di adesso e pezzi migliori con le regole di sempre, per i PC non ancora acquistati">🔄 AGGIORNA PREZZI PRODOTTO</button>` +
            `<button type="button" class="acc-btn-conferma" title="Hai comprato i pezzi dei PC di questa scrivania: i prezzi pagati restano nei conti">✅ CONFERMA ACQUISTO PEZZI</button>` +
            '<button type="button" class="acc-btn-inventra" title="Sincronizza tutti gli ordini di questa scrivania">Invia a INVENTRA</button>' +
            `<span class="acc-barra-stato">Scrivania E${n}</span>`;
        cont.insertBefore(b, cont.firstChild);
        b.querySelector('.acc-btn-aggiorna').addEventListener('click', () => aggiornaScrivania(n, b));
        b.querySelector('.acc-btn-conferma').addEventListener('click', () => confermaScrivania(n, b));
        b.querySelector('.acc-btn-inventra').addEventListener('click', () => {
            window.open(`https://inventra.minimalgamers.it/#collega-scrivania=${n}`, '_blank', 'noopener,noreferrer');
        });
    }

    // Finestra con due pulsanti; risolve con il contenitore se si preme il primo, con null altrimenti
    function finestra(titolo, corpo, si, no, prepara) {
        return new Promise(resolve => {
            stile();
            const ov = document.createElement('div');
            ov.className = 'acc-finestra';
            ov.innerHTML = `<div class="acc-finestra-box"><h3>${titolo}</h3><div class="acc-finestra-corpo">${corpo}</div>` +
                `<div class="acc-finestra-bottoni"><button type="button" data-no>${no}</button><button type="button" data-si>${si}</button></div></div>`;
            document.body.appendChild(ov);
            const chiudi = (ok) => { const c = ov.querySelector('.acc-finestra-corpo'); ov.remove(); resolve(ok ? c : null); };
            ov.querySelector('[data-si]').addEventListener('click', () => chiudi(true));
            ov.querySelector('[data-no]').addEventListener('click', () => chiudi(false));
            prepara?.(ov.querySelector('.acc-finestra-corpo'));
        });
    }

    const oraBreve = (iso) => {
        const d = new Date(iso || '');
        return isNaN(d) ? '' : d.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Rome' });
    };

    // ================================================================ PEZZI MIGLIORI (Antonio 30/09)
    // «In background i pezzi esatti da ordinare ordine per ordine: per ogni build i modelli più vantaggiosi
    // economicamente, seguendo sempre tutte le regole, allineati all'Excel madre e alle varianti GPO. Nelle build
    // Minimal importa solo il chipset, il brand no; nelle MSI e DeepCool il brand preciso.»
    // Il pezzo dell'automatico (listini di oggi, fornitori con le regole del GPU Watch, scelte del cliente,
    // alimentatore per la scheda video) prende il posto di quello scritto nella scheda solo se rispetta anche:
    //   * il colore: pezzo bianco (o rosa) solo dove la scheda o il cliente lo vogliono, e viceversa
    //     (es. case bianco -> dissipatore bianco, regola del gestionale);
    //   * la marca della linea: build MSI -> scheda video MSI sempre; scheda madre, dissipatore, case e
    //     alimentatore MSI quando quello della scheda e' MSI o non si capisce di che marca e'; build DeepCool ->
    //     case, dissipatore e alimentatore DeepCool alle stesse condizioni. Minimal: il brand non conta;
    //   * la stessa quantita' (la scheda dell'assemblatore non mostra le quantita');
    //   * alimentatore mai meno potente di quello della scheda (regole del gestionale, es. doppio EPS).
    // All'assemblatore resta il chipset: scheda video, SSD e scheda madre si mostrano generici come sempre.
    const RE_BIANCO = /\b(WHITE|BIANC[OA]|SNOW)\b|-WH\b|\bWH\b/i;
    const RE_ROSA = /\b(PINK|ROSA)\b/i;
    const RE_MSI = /\bMSI\b|\bMAG\b(?!-)|\bMPG\b|\bMEG\b|\bVENTUS\b|\bINSPIRE\b|\bSUPRIM\b|\bSHADOW\s+\dX\b|\bGAMING\s+(X\s+)?TRIO\b|\bTOMAHAWK\b|\bMORTAR\b/i;
    const RE_DEEPCOOL = /DEEP\s*COOL/i;
    const RE_ALTRE_MARCHE = new RegExp('\\b(ASUS|ROG|TUF|GIGABYTE|AORUS|ASROCK|ZOTAC|PALIT|PNY|INNO3D|SAPPHIRE|POWERCOLOR|XFX|' +
        'GAINWARD|KFA2|GALAX|ARCTIC|NOCTUA|CORSAIR|NZXT|BE ?QUIET|THERMALRIGHT|COOLER ?MASTER|LIAN ?LI|ENDORFY|MARS ?GAMING|' +
        'KOLINK|THERMALTAKE|FRACTAL|PHANTEKS|MONTECH|SEASONIC|ANTEC|ID-?COOLING|XIGMATEK|ITEK|AEROCOOL|SHARKOON|NOUA|' +
        'DARK ?CAVE|ENERMAX|SILVERSTONE|FSP|SUPER ?FLOWER|HYTE|JONSBO|ZALMAN|COUGAR|SCYTHE|RAIJINTEK)\\b', 'i');
    const MARCA_LINEA = {
        MSI: { re: RE_MSI, sempre: ['GPU'], seSua: ['MOBO', 'COOLER', 'CASE', 'PSU'] },
        DEEPCOOL: { re: RE_DEEPCOOL, sempre: [], seSua: ['COOLER', 'CASE', 'PSU'] }
    };

    function coloreTesto(t) {
        const s = String(t || '');
        return RE_BIANCO.test(s) ? 'BIANCO' : (RE_ROSA.test(s) ? 'ROSA' : null);
    }

    const coloreRispettato = (scheda, nuovo) => coloreTesto(scheda) === coloreTesto(nuovo);

    function marcaRispettata(linea, tipo, scheda, nuovo) {
        const m = MARCA_LINEA[String(linea || '').toUpperCase()];
        if (!m) return true;                                        // Minimal: conta solo il chipset
        const serve = m.sempre.includes(tipo) ||
            (m.seSua.includes(tipo) && (m.re.test(scheda) || !RE_ALTRE_MARCHE.test(scheda)));
        return !serve || m.re.test(nuovo);
    }

    const stessaQuantita = (a, b) => (parseInt(a, 10) || 1) === (parseInt(b, 10) || 1);

    function rispettaScheda(linea, tipo, scheda, a, quantita, ripiegoGpuMsi = false) {
        const nuovo = [a.descrizione, a.codice, a.mpn].filter(Boolean).join(' ');
        const coloreConta = tipo === 'CASE' || (tipo === 'COOLER' && /LIQUID|AIO|CORE\s*LIQUID|KRAKEN|\bL[STEC]\d{3}\b/i.test(scheda + ' ' + nuovo));
        if (coloreConta && !coloreRispettato(scheda, nuovo)) return false;
        if (!ripiegoGpuMsi && !marcaRispettata(linea, tipo, scheda, nuovo)) return false;
        if (!stessaQuantita(a.quantita, quantita)) return false;
        if (tipo === 'PSU') {
            const wScheda = wattAlimentatore(scheda), wNuovo = wattAlimentatore(nuovo);
            if (wScheda != null && (wNuovo == null || wNuovo < wScheda)) return false;
        }
        return true;
    }

    function offertaOrdinabile(a) {
        if (!a || motivoScadenzaOfferta(a) || a.ordinabile === false || a.da_confermare || /riservat|in arrivo|da confermare|non (?:ordinabile|disponibile)/i.test(a.disponibilita || '')) return false;
        const stock = a.stock ?? (/\b(\d+)\s*pz\b/i.exec(a.disponibilita || '') || [])[1];
        return Number(stock) >= Math.max(1, Number(a.quantita) || 1) && Number(a.costo) > 0;
    }

    function motivoScadenzaOfferta(a, now = Date.now()) {
        for (const [campo, nome] of [['stock_valid_until','Disponibilità'],['price_valid_until','Quotazione']]) {
            if (a?.[campo] == null) continue; // Legacy offers without a TTL keep their existing validation.
            const fine = Date.parse(a[campo]);
            if (!Number.isFinite(fine) || fine <= now) return `${nome} scaduta o non verificabile: aggiorna il confronto prima di ordinare.`;
        }
        return '';
    }

    // Pezzo dell'automatico di quest'ordine da mettere al posto della riga r {tipo, ean, fornitore, nome,
    // quantita}, oppure null. «stessoPezzo»: solo se la riga e' ancora il pezzo di distinta/opzione che
    // l'automatico ha valutato (all'elaborazione: non si disfano le regole del gestionale sulla scheda).
    function sostitutoDaOrdine(auto, r, stessoPezzo) {
        if (!auto || !Array.isArray(auto.pezzi)) return null;
        const p = auto.pezzi.find(x => x.tipo === (TIPI[r.tipo] || r.tipo));
        if (!p) return null;
        const m = p.manuale || {};
        if (p.mag && chiave(m.codice) === chiave(r.ean)) return null;         // pezzo a magazzino: resta
        if (stessoPezzo && chiave(m.codice) !== chiave(r.ean)) return null;
        if (p.tipo === 'CASE' && auto.linea !== 'MSI' && auto.linea !== 'DEEPCOOL' &&
            (/^(?:CASE ATX|NOUA FLOW)(?: (?:WHITE|BLACK|BIANCO|NERO))?$/i.test(String(m.codice || '').trim()) ||
            /\bregola case Minimal\b/i.test(p.origine || ''))) return null;
        if (!p.auto || !p.auto.codice || p.fisso || !offertaOrdinabile(p.auto)) return null;
        const codici = [p.auto.codice, p.auto.mpn].filter(Boolean).map(chiave);
        const stessoFornitore = String(r.fornitore || '').toUpperCase().trim() === String(p.auto.fornitore || '').toUpperCase().trim();
        if (codici.includes(chiave(r.ean)) && stessoFornitore) return null;
        const scheda = [r.ean, r.nome, p.cliente, chiave(m.codice) === chiave(r.ean) ? m.descrizione : '']
            .filter(Boolean).join(' ');
        const ripiegoGpuMsi = auto.linea === 'MSI' && p.tipo === 'GPU' && p.auto.ripiego_gpu_msi === true;
        if (ripiegoGpuMsi && stessoPezzo) return null; // Il cambio marca si rivede tra le proposte dell'ordine.
        return rispettaScheda(auto.linea, p.tipo, scheda, p.auto, r.quantita, ripiegoGpuMsi) ? p : null;
    }

    // Stessa cosa quando l'ordine non e' ancora nei dati automatici (arrivato dopo l'ultimo aggiornamento):
    // la voce della distinta o dell'opzione GPO scelta dal cliente, per i pezzi dove conta il modello
    // equivalente (chipset e caratteristiche). Case e alimentatore restano quelli decisi dal gestionale.
    const TIPI_VOCE_MIGLIORE = ['GPU', 'CPU', 'RAM', 'SSD', 'SSD_EXTRA', 'MOBO', 'COOLER'];

    function sostitutoDaVoce(dati, ctx, c) {
        const tipo = TIPI[c.type] || c.type;
        if (!TIPI_VOCE_MIGLIORE.includes(tipo)) return null;
        const v = voceAutomatica(dati, ctx, c.type, c.ean, c.supplier);
        if (!v || !v.auto || !v.auto.codice || v.fisso || !offertaOrdinabile(v.auto)) return null;
        const m = v.manuale || {};
        if (chiave(m.codice) !== chiave(c.ean)) return null;               // la voce non parla di questo pezzo
        const codici = [v.auto.codice, v.auto.mpn].filter(Boolean).map(chiave);
        const stessoFornitore = String(c.supplier || '').toUpperCase().trim() === String(v.auto.fornitore || '').toUpperCase().trim();
        if (codici.includes(chiave(c.ean)) && stessoFornitore) return null;
        const cliente = scelteCliente(c.type, ctx.variants).map(s => s.valore).join(' ');
        const scheda = [c.ean, c.name, cliente, m.descrizione].filter(Boolean).join(' ');
        return rispettaScheda(lineaDi(dati, ctx.configKey), tipo, scheda, v.auto, c.quantity) ? v.auto : null;
    }

    // Chiamata dal gestionale quando elabora un ordine, prima di salvare la scheda: cambia sul posto codice,
    // fornitore e nome dei pezzi. Se i dati automatici non arrivano in 8 secondi la scheda resta com'e'.
    // Ritorna i cambi fatti: [{ tipo, da: {ean, fornitore}, a: {codice, fornitore, descrizione} }].
    async function pezziMigliori(componenti, ctx, orderId) {
        const cambi = [];
        if (!Array.isArray(componenti) || !componenti.length || !ctx || !ctx.configKey) return cambi;
        try { await aggiornaSostituzioni(); } catch { /* regole già lette, se disponibili */ }
        const definitivi = new Set();
        for (const c of componenti) {
            if (c.price != null || c.isCustom || c.is_custom) continue;
            const nuovo = sostituzioneDefinitiva(c);
            if (!nuovo) continue;
            cambi.push({tipo:c.type,da:{ean:c.ean,fornitore:c.supplier || ''},a:{codice:nuovo.ean,fornitore:nuovo.supplier,descrizione:nuovo.name}});
            Object.assign(c,nuovo);definitivi.add(c);
        }
        let dati = null, timer = null;
        try {
            dati = await Promise.race([carica(), new Promise((_, no) => { timer = setTimeout(() => no(new Error('tempo scaduto')), 8000); })]);
        } catch (e) {
            return cambi;
        } finally {
            if (timer) clearTimeout(timer);
        }
        if (!dati) return cambi;
        try { verificaListini(dati); } catch { return cambi; }
        const variants = ctx.variants || {};
        const auto = orderId != null ? pcAutomatico(dati, orderId) : null;
        const autoGiusto = auto && Array.isArray(auto.pezzi) && (!auto.build || auto.build === ctx.configKey) ? auto : null;
        let ordine = null;
        try {
            const idBase = String(orderId).split('.')[0];
            ordine = (JSON.parse(sessionStorage.getItem('shopify_orders') || '[]') || []).find(o => String(o.id) === idBase) || null;
        } catch (e) { ordine = null; }
        for (const c of componenti) {
            if (definitivi.has(c)) continue;
            const tipo = TIPI[c.type] || c.type;
            // 02/10 (#4821): monitor venduto a parte col codice del fornitore come SKU e senza fornitore: nella scheda
            // vanno il fornitore del listino e il nome del prodotto, cosi' l'assemblatore sa quale monitor spedire
            if (tipo === 'MONITOR' && !c.isCustom && !c.is_custom && fornitoreVago(c.supplier)) {
                const pezzo = pezzoDelCodice(dati, c.ean);
                const n = nomeDaCodice(dati, c.ean, ordine, 'MONITOR');
                if (pezzo) c.supplier = pezzo.fornitore;
                if (n && n.nome && !c.name) c.name = n.nome;
            }
            if (!tipo || TIPI_EXTRA.includes(tipo) || tipo === 'MONITOR' || c.isCustom || c.is_custom) continue;
            let a = null;
            if (autoGiusto) {
                const p = sostitutoDaOrdine(autoGiusto, { tipo: c.type, ean: c.ean, fornitore: c.supplier, nome: c.name,
                    quantita: c.quantity }, true);
                a = p ? p.auto : null;
            } else {
                a = sostitutoDaVoce(dati, { configKey: ctx.configKey, variants }, c);
            }
            if (!a) continue;
            if (orderId != null && !pianoRispettaSceltaEsplicita(orderId,{tipo:c.type,ean:c.ean,fornitore:c.supplier},autoGiusto?.pezzi?.find(p=>p.tipo === tipo),componenti)) continue;
            cambi.push({ tipo: c.type, da: { ean: c.ean, fornitore: c.supplier || '' },
                a: { codice: a.codice, fornitore: a.fornitore, descrizione: a.descrizione || '' } });
            c.ean = a.codice;
            c.supplier = a.fornitore || c.supplier;
            c.name = a.descrizione || c.name || null;
        }
        return cambi;
    }

    // Pezzi della scheda da cambiare con quelli che l'automatico sceglie oggi (regole di sempre: fornitori
    // prioritari, marca MSI/DeepCool, alimentatore per la scheda video, RAM, scelte del cliente…). Restano come
    // sono i pezzi a magazzino, quelli a budget fisso (case, Amazon…) e quelli senza una scelta automatica.
    function proposteOrdine(dati, orderId, righeScheda) {
        const auto = pcAutomatico(dati, orderId);
        if (!auto || !Array.isArray(auto.pezzi)) return [];
        const out = [];
        for (const r of righeScheda) {
            if (r.acquistato || r.esclusa || acquistoConfermato(orderId) || ['PSU','COOLER'].includes(TIPI[r.tipo] || r.tipo) ||
                ['acquistato','magazzino','inserito','fisso_utente'].includes(r.fonte)) continue;
            const salvato = componentiSalvati(orderId).find(x => x.type === r.tipo && chiave(x.ean) === chiave(r.ean));
            // nome salvato, non quello mostrato (la scheda aggiunge il colore del case a scheda video e madre)
            const p = sostitutoDaOrdine(auto, { tipo: r.tipo, ean: r.ean, fornitore: r.fornitore,
                nome: salvato ? salvato.name : '', quantita: salvato ? salvato.quantity : 1 });
            if (!p || !pianoRispettaSceltaEsplicita(orderId,r,p)) continue;
            out.push({ orderId, ordine: (dati.ordini[String(orderId).split('.')[0]] || {}).nome || `#${orderId}`,
                tipo: r.tipo, quantita: Math.max(1, Number(salvato?.quantity) || 1), da: { ean: r.ean, fornitore: r.fornitore, nome: r.nome, costo: r.costo, fonte: r.fonte },
                a: { codice: p.auto.codice, fornitore: p.auto.fornitore, descrizione: p.auto.descrizione || p.auto.codice,
                    costo: p.auto.costo, quantita: p.auto.quantita, stock: p.auto.stock, ordinabile: p.auto.ordinabile,
                    disponibilita: p.auto.disponibilita, daConfermare: !!p.auto.da_confermare } });
        }
        return out;
    }

    function tabellaProposte(proposte) {
        const perOrdine = {};
        for (const x of proposte) (perOrdine[x.ordine] = perOrdine[x.ordine] || []).push(x);
        let risparmio = 0;
        const html = Object.entries(perOrdine).map(([nome, lista]) => `<div class="acc-fin-ordine"><b>${esc(nome)}</b>` +
            lista.map(x => {
                let d = x.da.costo != null && x.a.costo != null ? tonda(x.da.costo - x.a.costo) : null;
                if (d != null && Math.abs(d) < 0.005) d = null;
                if (d != null) risparmio += d;
                return `<div class="acc-fin-riga"><span><b>${esc(x.tipo)}</b>: ${esc(x.da.fornitore || '')} ${esc(x.da.nome || x.da.ean)}` +
                    `${x.da.costo != null ? ` (${x.da.fonte === 'stima' ? '≈ ' : ''}${eur(x.da.costo)})` : ''}<br>→ ${esc(x.a.fornitore)} ${esc(x.a.descrizione)} ` +
                    `<b>${eur(x.a.costo)}</b> <small>${esc(x.a.disponibilita || '')}</small></span>` +
                    `<span class="${d != null && d > 0 ? 'acc-pos' : (d != null && d < 0 ? 'acc-neg' : '')}">${d == null ? '' : (d > 0 ? `−${eur(d)}` : `+${eur(-d)}`)}</span></div>`;
            }).join('') + `</div>`).join('');
        return { html, risparmio: tonda(risparmio) };
    }

    // ================================================================ SCELTA PEZZO PER PEZZO (Antonio 05/10)
    // «Poter scegliere un'alternativa dal Buyer Desk per ogni pezzo, e non cambiarli per forza tutti insieme
    // massivamente (anche l'opzione massiva ci deve essere) ma poter anche scegliere se lasciare qualcuno come sta.»
    // Nella finestra di «AGGIORNA PREZZI PRODOTTO» ogni pezzo ha la sua spunta (tolta = resta com'e'), ogni ordine
    // ha la spunta per tutti i suoi pezzi e ogni pezzo ha «Altro dal Buyer Desk»: l'offerta scelta li' prende il posto
    // di quella proposta (in quella riga, o anche nelle righe con lo stesso cambio). In fondo: «Lascia così»,
    // «Cambia tutti» e «Cambia i selezionati».

    // Ricerca breve per il Buyer Desk, che vuole tutte le parole: il modello che conta, non il nome intero del listino
    function ricercaProposta(x) {
        const tipo = String((x && x.tipo) || '').toUpperCase();
        const testo = `${(x && x.a && x.a.descrizione) || ''} ${(x && x.da && x.da.nome) || ''}`.toUpperCase().replace(/[_/]+/g, ' ');
        let m = null;
        if (tipo === 'GPU' && (m = /\b(RTX|GTX|RX|ARC)\s*([A-Z]?\d{3,4})\s*(XTX|XT|TI|SUPER|GRE)?\b/.exec(testo))) {
            const vram = /\b(\d{1,2})\s*GB\b/.exec(testo);
            return [m[1], m[2], m[3], vram ? `${vram[1]}GB` : ''].filter(Boolean).join(' ');
        }
        if (tipo === 'CPU' && (m = /\b(\d{4,5}(?:X3D|[A-Z]{1,3})?|\d{3}[A-Z]{1,2})\b/.exec(testo))) return m[1];
        if (tipo === 'COOLER' && (m = /\b(A[GKA]\d{2,3}|L[TESC]\d{3}|WRAITH\s+[A-Z]+|CORE\s*FROZR\s+[A-Z0-9]+|CORE\s*LIQUID\s+[A-Z0-9]+)/.exec(testo))) return m[1];
        if (tipo === 'MOBO' && (m = /\b([ABHXZ]\d{3})/.exec(testo))) return m[1];
        if (tipo === 'PSU' && (m = /\b(\d{3,4})\s*W\b/.exec(testo))) return `${m[1]}W`;
        if (tipo === 'RAM' && (m = /\b(\d{1,3})\s*GB\b/.exec(testo))) {
            const ddr = /\bDDR([345])/.exec(testo);
            return `${m[1]}GB${ddr ? ` DDR${ddr[1]}` : ''}`;
        }
        if (/^SSD/.test(tipo) && (m = /\b(\d+(?:[.,]\d+)?)\s*(TB|GB)\b/.exec(testo))) return `${m[1].replace(',', '.')}${m[2]}${/NVME/.test(testo) ? ' NVMe' : ''}`;
        const nome = String((x && x.a && x.a.descrizione) || (x && x.da && x.da.nome) || (x && x.da && x.da.ean) || '');
        return nome.replace(/\b(WHITE|BLACK|BIANCO|BIANCA|NERO|NERA)\b/gi, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 4).join(' ').slice(0, 60);
    }

    const bersaglio = (x) => (x && x.scelta) || (x && x.a) || {};
    const stessoBersaglio = (a, b) => !!a && !!b && chiave(a.codice) === chiave(b.codice) &&
        String(a.fornitore || '').toUpperCase().trim() === String(b.fornitore || '').toUpperCase().trim();

    // Differenza col pezzo della scheda: positiva = si spende meno
    function differenzaProposta(x) {
        const t = bersaglio(x);
        if (!x || !x.da || x.da.costo == null || t.costo == null || isNaN(Number(t.costo))) return null;
        const d = tonda(Number(x.da.costo) - Number(t.costo));
        return Math.abs(d) < 0.005 ? null : d;
    }
    const htmlDifferenza = (d) => d == null ? '' : `<span class="${d > 0 ? 'acc-pos' : 'acc-neg'}">${d > 0 ? `−${eur(d)}` : `+${eur(-d)}`}</span>`;

    function htmlNuovoProposta(x) {
        const t = bersaglio(x);
        return `${esc(t.fornitore)} ${esc(t.descrizione || t.codice)} <b>${eur(t.costo)}</b> <small>${esc(t.disponibilita || '')}</small>` +
            (x && x.scelta ? ' <span class="acc-prop-bd-tag">scelto dal Buyer Desk</span>' : '');
    }

    // L'offerta mandata dal Buyer Desk («Scegli»), col prezzo netto se e' confrontabile
    function sceltaDaBuyerDesk(d, quantita = 1) {
        const prezzo = d && d.prezzo != null && d.prezzo !== '' ? Number(d.prezzo) : NaN;
        return { codice: String(d.codice), fornitore: String(d.fornitore), descrizione: String(d.descrizione || d.codice),
            costo: !isNaN(prezzo) && prezzo > 0 ? tonda(prezzo * quantita) : null, quantita,
            stock: d.stock, ordinabile: d.ordinabile, da_confermare: d.da_confermare,
            disponibilita: String(d.disponibilita || ''), daBuyerDesk: true };
    }

    // Le altre righe con lo stesso cambio (stesso tipo, stesso pezzo nella scheda, stessa proposta)
    function righeUguali(proposte, i) {
        const x = proposte[i];
        if (!x) return [];
        const out = [];
        proposte.forEach((y, j) => {
            if (j !== i && y.tipo === x.tipo && chiave(y.da.ean) === chiave(x.da.ean) && stessoBersaglio(y.a, x.a)) out.push(j);
        });
        return out;
    }

    // Quanti pezzi si cambiano e quanto si risparmia (negativo = si spende di piu')
    function sommaScelte(proposte, spunte) {
        let n = 0, diff = 0;
        proposte.forEach((x, i) => {
            if (!spunte[i]) return;
            n++;
            const d = differenzaProposta(x);
            if (d != null) diff += d;
        });
        return { n, risparmio: tonda(diff) };
    }

    function testoSomma(s, totale) {
        const soldi = Math.abs(s.risparmio) < 0.005 ? '' : (s.risparmio > 0
            ? ` · <span class="acc-pos">${eur(s.risparmio)} in meno</span>` : ` · <span class="acc-neg">${eur(-s.risparmio)} in più</span>`);
        return `${s.n} di ${totale} da cambiare${soldi}`;
    }

    function rigaPropostaScelta(x, i, k) {
        return `<div class="acc-fin-riga acc-prop" data-prop-riga="${i}">` +
            `<input type="checkbox" id="acc-prop-${i}" data-prop="${i}" data-prop-di="${k}" checked aria-label="Cambia ${esc(x.tipo)} di ${esc(x.ordine)}">` +
            `<div class="acc-prop-corpo"><label class="acc-prop-testo" for="acc-prop-${i}"><b>${esc(x.tipo)}</b>: ${esc(x.da.fornitore || '')} ${esc(x.da.nome || x.da.ean)}` +
            `${x.da.costo != null ? ` (${x.da.fonte === 'stima' ? '≈ ' : ''}${eur(x.da.costo)})` : ''}<br>→ <span data-prop-nuovo="${i}">${htmlNuovoProposta(x)}</span></label>` +
            `<div class="acc-prop-azioni"><button type="button" class="acc-prop-bd" data-prop-bd="${i}"${x.riparazioneAccessori ? ' hidden disabled' : ''} title="Cerca un'alternativa nel Buyer Desk: l'offerta che scegli va al posto di questa proposta">🔁 Altro dal Buyer Desk</button>` +
            `<button type="button" data-prop-auto="${i}" hidden title="Rimetti il pezzo proposto dall'automatico">↩ Proposta</button>` +
            `<button type="button" data-prop-copia="${i}" hidden></button></div></div>` +
            `<span class="acc-prop-lato"><span data-prop-diff="${i}">${htmlDifferenza(differenzaProposta(x))}</span>` +
            `<span class="acc-prop-resta">resta com'è</span></span></div>`;
    }

    function htmlProposteScelta(proposte) {
        const gruppi = [];
        proposte.forEach((x, i) => {
            let g = gruppi.find(o => o.nome === x.ordine);
            if (!g) gruppi.push(g = { nome: x.ordine, righe: [] });
            g.righe.push(i);
        });
        const comandi = `<div class="acc-prop-comandi"><button type="button" data-prop-tutti="1">Seleziona tutti</button>` +
            `<button type="button" data-prop-tutti="0">Nessuno</button><span class="acc-prop-somma" data-prop-somma>` +
            `${testoSomma(sommaScelte(proposte, proposte.map(() => true)), proposte.length)}</span></div>`;
        // la spunta dell'ordine serve solo con piu' pezzi (con uno basta quella del pezzo)
        return comandi + gruppi.map((g, k) => `<div class="acc-fin-ordine"><div class="acc-prop-testa">` + (g.righe.length > 1
            ? `<input type="checkbox" id="acc-prop-o${k}" data-prop-ordine="${k}" checked aria-label="Tutti i pezzi di ${esc(g.nome)}">` +
              `<label for="acc-prop-o${k}"><b>${esc(g.nome)}</b> <small>${g.righe.length} pezzi</small></label>`
            : `<b>${esc(g.nome)}</b>`) + `</div>` +
            g.righe.map(i => rigaPropostaScelta(proposte[i], i, k)).join('') + `</div>`).join('');
    }

    // Finestra della scrivania: risolve null («Lascia così») o { modo: 'tutti' | 'selezionati', scelte: [proposte] }
    function finestraProposte(titolo, intro, proposte) {
        return new Promise(resolve => {
            stile();
            const ov = document.createElement('div');
            ov.className = 'acc-finestra acc-finestra-proposte';
            ov.innerHTML = `<div class="acc-finestra-box"><h3>${titolo}</h3><div class="acc-finestra-corpo">${intro}${htmlProposteScelta(proposte)}</div>` +
                `<div class="acc-finestra-bottoni"><button type="button" data-no>Lascia così</button>` +
                `<button type="button" data-prop-cambia="tutti" title="Cambia tutti i pezzi dell'elenco, anche quelli senza spunta">Cambia tutti (${proposte.length})</button>` +
                `<button type="button" data-si data-prop-cambia="selezionati">Cambia i selezionati (${proposte.length})</button></div></div>`;
            document.body.appendChild(ov);
            const q = (s) => ov.querySelector(s);
            const qq = (s) => Array.from(ov.querySelectorAll(s));
            const spunte = () => proposte.map((_, i) => { const c = q(`input[data-prop="${i}"]`); return !!(c && c.checked); });
            const aggiorna = () => {
                const s = spunte();
                const somma = sommaScelte(proposte, s);
                qq('[data-prop-riga]').forEach(r => r.classList.toggle('acc-prop-lasciato', !s[parseInt(r.dataset.propRiga, 10)]));
                qq('input[data-prop-ordine]').forEach(o => {
                    const mie = qq(`input[data-prop-di="${o.dataset.propOrdine}"]`);
                    const su = mie.filter(c => c.checked).length;
                    o.checked = su === mie.length;
                    o.indeterminate = su > 0 && su < mie.length;
                });
                const sp = q('[data-prop-somma]');
                if (sp) sp.innerHTML = testoSomma(somma, proposte.length);
                const b = q('[data-prop-cambia="selezionati"]');
                if (b) { b.textContent = `Cambia i selezionati (${somma.n})`; b.disabled = !somma.n; }
            };
            const ridisegna = (i) => {
                const x = proposte[i];
                q(`[data-prop-nuovo="${i}"]`).innerHTML = htmlNuovoProposta(x);
                q(`[data-prop-diff="${i}"]`).innerHTML = htmlDifferenza(differenzaProposta(x));
                q(`[data-prop-auto="${i}"]`).hidden = !x.scelta;
                const copia = q(`[data-prop-copia="${i}"]`);
                const altre = x.scelta ? righeUguali(proposte, i).filter(j => !stessoBersaglio(proposte[j].scelta, x.scelta)) : [];
                copia.hidden = !altre.length;
                copia.textContent = altre.length ? `Anche negli altri ${altre.length} uguali` : '';
            };
            const spunta = (i, si) => { const c = q(`input[data-prop="${i}"]`); if (c) c.checked = si; };
            const chiudi = (esito) => {
                if (cambio.riga?.proposta === true) cambio.riga = null;
                ov.remove();
                resolve(esito);
            };
            ov.addEventListener('change', (ev) => {
                const o = ev.target.closest('input[data-prop-ordine]');
                if (o) qq(`input[data-prop-di="${o.dataset.propOrdine}"]`).forEach(c => { c.checked = o.checked; });
                aggiorna();
            });
            ov.addEventListener('click', (ev) => {
                const b = ev.target.closest('button');
                if (!b) return;
                if (b.dataset.propTutti !== undefined) {
                    qq('input[data-prop]').forEach(c => { c.checked = b.dataset.propTutti === '1'; });
                    aggiorna();
                } else if (b.dataset.propBd !== undefined) {
                    const i = parseInt(b.dataset.propBd, 10);
                    const x = proposte[i];
                    apriCambio({ proposta: true, codice: x.da.ean, descrizione: `${x.da.nome || ''} (${x.ordine})`,
                        pezzi: [{ tipo: x.tipo, nome: ricercaProposta(x) }],
                        applica: (d) => {
                            if (!ov.isConnected) return;
                            x.scelta = sceltaDaBuyerDesk(d, x.quantita || 1);
                            spunta(i, true);
                            ridisegna(i);
                            aggiorna();
                            avvisa(`${x.ordine} · ${x.tipo}: ${x.scelta.fornitore} ${x.scelta.codice} al posto della proposta`, 'success');
                        } });
                } else if (b.dataset.propAuto !== undefined) {
                    const i = parseInt(b.dataset.propAuto, 10);
                    delete proposte[i].scelta;
                    ridisegna(i);
                    aggiorna();
                } else if (b.dataset.propCopia !== undefined) {
                    const i = parseInt(b.dataset.propCopia, 10);
                    const uguali = righeUguali(proposte, i);
                    for (const j of uguali) {
                        proposte[j].scelta = { ...proposte[i].scelta };
                        spunta(j, true);
                    }
                    [i, ...uguali].forEach(ridisegna);
                    aggiorna();
                } else if (b.dataset.propCambia) {
                    const tutti = b.dataset.propCambia === 'tutti';
                    const s = spunte();
                    chiudi({ modo: tutti ? 'tutti' : 'selezionati', confermaAccessori: true, scelte: proposte.filter((_, i) => tutti || s[i]) });
                } else if (b.hasAttribute('data-no')) {
                    chiudi(null);
                }
            });
            aggiorna();
        });
    }

    // Salva i pezzi scelti nelle schede (come prima); il costo netto del Buyer Desk resta come costo inserito
    // se i dati automatici non lo conoscono ancora (come «Cambia» del riquadro)
    async function salvaProposte(scelte, consenso = {}) {
        const attuali = verificaListini(await carica(true), 5 * 60 * 1000, Date.now(), scelte.map(x => x.orderId));
        validaScelte(attuali, scelte.filter(x => !x.riparazioneAccessori));
        if (scelte.some(x => x.riparazioneAccessori) && consenso.confermaAccessori !== true)
            throw new Error('Conferma prima il confronto degli articoli Shopify');
        for (const x of scelte.filter(x => x.riparazioneAccessori)) {
            const corrente = proposteAccessori([x.orderId], attuali).find(p => p.orderId === x.orderId);
            if (!corrente || JSON.stringify(corrente.riparazioneAccessori) !== JSON.stringify(x.riparazioneAccessori))
                throw new Error('Gli articoli Shopify sono cambiati: ricarica il confronto prima di confermare');
        }
        let fatti = 0;
        const costi = leggiLS(K_COSTI, {});
        let nuoviCosti = false;
        for (const x of scelte) {
            if (x.riparazioneAccessori) {
                if (acquistoConfermato(x.orderId)) throw new Error('Acquisto già confermato: storico protetto');
                const backups = leggiLS('accoppiamento_backup_accessori', []);
                backups.push({ orderId: x.orderId, il: new Date().toISOString(), piano: x.riparazioneAccessori });
                // Se il browser non conserva il backup, la rettifica non parte.
                localStorage.setItem('accoppiamento_backup_accessori', JSON.stringify(backups));
                if (!window.SupabaseDB?.reconcileOrderAccessories) throw new Error('Salvataggio accessori non disponibile');
                await window.SupabaseDB.reconcileOrderAccessories(x.orderId, x.riparazioneAccessori);
                fatti++;
                continue;
            }
            const t = bersaglio(x);
            const salvato = typeof updateProcessedOrderComponent === 'function'
                ? await updateProcessedOrderComponent(x.orderId, x.tipo, t.codice, t.descrizione || t.codice, t.fornitore) : false;
            if (!salvato) continue;
            fatti++;
            pulisciModificheLocali(x.orderId, x.tipo);
            if (x.scelta && x.scelta.costo != null && x.scelta.costo > 0) {
                const k = `${x.tipo}|${chiave(t.codice)}`;
                if (costi[k] == null) { costi[k] = tonda(x.scelta.costo); nuoviCosti = true; }
            }
        }
        if (nuoviCosti) scriviLS(K_COSTI, costi);
        return fatti;
    }

    // Le modifiche fatte a mano in questo browser (ean_modifications / supplier_modifications di app.js)
    // coprirebbero il pezzo nuovo appena salvato: per quel pezzo si tolgono.
    function pulisciModificheLocali(orderId, tipo) {
        for (const k of ['ean_modifications', 'supplier_modifications']) {
            const m = leggiLS(k, {});
            if (m && m[orderId] && m[orderId][tipo] !== undefined) {
                delete m[orderId][tipo];
                scriviLS(k, m);
            }
        }
    }

    function verificaListini(dati, maxEta = 24 * 60 * 60 * 1000, now = Date.now(), ids = []) {
        if (dati?.regole_acquisto !== 'buyerdesk-netto-stock-v1') throw new Error('il motore aggiornato non è ancora disponibile');
        for (const t of [dati.listini, dati.generato]) {
            const age = now - Date.parse(t || '');
            const limite = t === dati.listini && maxEta < 24 * 60 * 60 * 1000 ? maxEta + 10 * 60 * 1000 : maxEta;
            if (!Number.isFinite(age) || age < -60000 || age > limite) throw new Error('i listini non sono aggiornati: nessun cambio proposto');
        }
        if (!dati.ordini || !Array.isArray(dati.offerte_ordinabili)) throw new Error('dati di acquisto incompleti');
        if (ids.some(id => !pcAutomatico(dati, id)))
            throw new Error('dati degli ordini incompleti: ricarica Shopify e riprova. Nessun cambio effettuato');
        return dati;
    }

    function proposteAccessori(ids, dati) {
        if (typeof shopifyAccessoryRepairPlan !== 'function') return [];
        let orders = [];
        try { orders = JSON.parse(sessionStorage.getItem('shopify_orders') || '[]'); } catch (e) { return []; }
        const out = [], descrivi = cs => cs.map(c => `${c.type}: ${c.name || c.ean} ×${Number(c.quantity) || 1}`).join(' · ') || 'Nessun articolo registrato';
        for (const id of ids) {
            const [base, n] = String(id).split('.');
            const order = orders.find(o => String(o.id) === base);
            if (!order || acquistoConfermato(id)) continue;
            const pc = dati ? pcAutomatico(dati, id) : null;
            if (dati && !pc) continue;
            const extras = pc ? (pc.pezzi || []).filter(p => p.origine === 'articolo Shopify').map(p => ({
                type: p.tipo, ean: p.manuale?.codice || '', name: p.cliente || p.manuale?.descrizione || '',
                supplier: p.manuale?.fornitore || null, quantity: Number(p.manuale?.quantita) || 1,
                sourceLineId: p.source_line_id })) : null;
            const plan = shopifyAccessoryRepairPlan(order, (Number(n) || 1) - 1, componentiSalvati(id), extras);
            if (!plan?.changed) continue;
            out.push({ orderId: id, ordine: order.name || `#${id}`, tipo: 'Articoli Shopify', riparazioneAccessori: plan,
                da: { nome: descrivi(plan.previous), costo: null }, a: { descrizione: descrivi(plan.components), costo: null,
                    disponibilita: 'Rettifica di nomi e quantità: non conferma un acquisto o una disponibilità' } });
        }
        return out;
    }

    function validaScelte(dati, scelte) {
        const offKey = a => `${String(a.fornitore || '').toUpperCase()}|${chiave(a.codice)}`;
        const offerte = new Map((dati.offerte_ordinabili || []).map(a => [offKey(a), a]));
        const selected = new Set(scelte.map(x => `${String(x.orderId).split('.')[0]}.${String(x.orderId).split('.')[1] || 1}|${TIPI[x.tipo] || x.tipo}`));
        const usati = new Map();
        const riserva = (a, q) => usati.set(offKey(a), (usati.get(offKey(a)) || 0) + q);
        for (const [id, order] of Object.entries(dati.ordini || {})) {
            if (order.elaborato?.acquistato || order.elaborato?.stato === 'finalizzati') continue;
            const n = (order.pc || []).reduce((s, pc) => s + (Number(pc.quantita) || 1), 0);
            for (let i = 1; i <= n; i++) {
                for (const p of pcAutomatico(dati, `${id}.${i}`)?.pezzi || []) {
                    if (p.auto && !selected.has(`${id}.${i}|${p.tipo}`) && !motivoCategoriaAcquisto(p.tipo, p.auto, dati))
                        riserva(p.auto, Number(p.auto.quantita) || 1);
                }
            }
        }
        for (const x of scelte) {
            if (acquistoConfermato(x.orderId)) throw new Error(`${x.ordine}: acquisto già confermato`);
            const t = bersaglio(x), q = Number(x.quantita || t.quantita) || 1;
            const off = offerte.get(offKey(t));
            if (!off || !offertaOrdinabile(off)) throw new Error(`${x.ordine} · ${x.tipo}: offerta non più disponibile`);
            verificaCategoriaAcquisto(x.tipo, off, dati);
            if (tonda(Number(t.costo)) !== tonda(Number(off.costo_unitario) * q)) throw new Error(`${x.ordine} · ${x.tipo}: prezzo cambiato, aggiorna il confronto`);
            const p = pcAutomatico(dati, x.orderId)?.pezzi?.find(p => p.tipo === (TIPI[x.tipo] || x.tipo));
            const compatibili = [p?.auto, ...(p?.alternative || [])].filter(Boolean);
            if (!compatibili.some(a => offKey(a) === offKey(t) && Number(a.quantita || 1) === q))
                throw new Error(`${x.ordine} · ${x.tipo}: il pezzo non corrisponde alla scelta Shopify`);
            riserva(off, q);
        }
        for (const [key, q] of usati) {
            const off = offerte.get(key);
            if (off && q > Number(off.stock)) throw new Error(`Quantità insufficiente per ${off.fornitore} ${off.codice}: aggiorna il confronto`);
        }
        return true;
    }

    async function attendiListini(esito, prima, opzioni = {}) {
        const leggi = opzioni.leggi || (() => carica(true));
        const now = opzioni.now || Date.now;
        const pausa = opzioni.pausa || (ms => new Promise(r => setTimeout(r, ms)));
        const scrivi = opzioni.scrivi || (() => {});
        if (esito?.stato === 'recente') return verificaListini(await leggi(), 5 * 60 * 1000, now());
        if (!['avviato', 'in_corso'].includes(esito?.stato)) throw new Error('aggiornamento dei fornitori non riuscito: riprova');
        const inizio = now();
        const timeout = opzioni.timeout ?? ATTESA_LISTINI_MS;
        const attesa = () => {
            const secondi = Math.max(0, Math.floor((now() - inizio) / 1000));
            return `${Math.floor(secondi / 60)}:${String(secondi % 60).padStart(2, '0')}`;
        };
        while (now() - inizio < timeout) {
            scrivi(`Listini in aggiornamento dai fornitori · ${attesa()} trascorsi, attesa massima ${Math.ceil(timeout / 60000)} min. ` +
                'La raccolta completa può richiedere 20–30 minuti: attendo la nuova pubblicazione…');
            await pausa(Math.min(20000, timeout - (now() - inizio)));
            if (now() - inizio >= timeout) break;
            let dati;
            try { dati = await leggi(); } catch (e) { continue; }
            if (Date.parse(dati?.listini || '') > Date.parse(prima?.listini || '') &&
                Date.parse(dati?.generato || '') > Date.parse(prima?.generato || '')) return verificaListini(dati, 5 * 60 * 1000, now());
        }
        throw new Error(`i nuovi listini non sono ancora arrivati entro ${Math.ceil(timeout / 60000)} min. ` +
            'Nessun cambio effettuato: verifica l’elaborazione in corso e riprova tra poco');
    }

    async function aggiornaScrivania(n, barra, soloOrdini = null) {
        const navigation = typeof window !== "undefined" ? window.MGNavigation?.current() : undefined;
        const scrivi = (t) => { const s = barra.querySelector('.acc-barra-stato'); if (s) s.textContent = t; };
        const bottoni = Array.from(barra.querySelectorAll('button'));
        bottoni.forEach(x => { x.disabled = true; });
        try {
            const ids = ordiniScrivania().filter(id => !acquistoConfermato(id) && (!soloOrdini || soloOrdini.includes(String(id))));
            if (!ids.length) { scrivi(`E${n}: i PC di questa scrivania hanno già i pezzi acquistati.`); return; }
            const prima = await carica(true);
            let dati = null;
            try { dati=verificaListini(prima,5*60*1000,Date.now(),ids); } catch { /* richiedi dati recenti o ordini mancanti */ }
            // 1) listini dei fornitori di adesso (lo stesso aggiornamento che parte da solo ogni mezz'ora)
            if (!dati) {
            scrivi(`E${n}: richiedo un confronto aggiornato al Buyer Desk…`);
            let esito = null;
            try {
                esito = await richiediJson(URL_AGGIORNA_LISTINI, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: password() || '' }) });
            } catch (e) { throw new Error(`richiesta dei nuovi listini non riuscita (${e.message}). Nessun cambio effettuato`); }
            dati = await attendiListini(esito, prima, { scrivi });
            }
        if (navigation !== undefined && !window.MGNavigation.valid(navigation)) return;
            verificaListini(dati, 5 * 60 * 1000, Date.now(), ids);
            const quando = oraBreve(dati && dati.generato);
            const nota = '';
            const mancanti = ids.reduce((tot, id) => tot + (pcAutomatico(dati, id)?.pezzi || []).filter(p => !p.auto && !p.fisso && !pezzoPreso(p)).length, 0);
            const disponibilitaNota = mancanti ? ` ${mancanti} righe senza offerta disponibile: controlla la Panoramica.` : '';
            // 2) prezzi di adesso in ogni riquadro
            for (const id of ids) await aggiornaOrdine(id);
            // 3) pezzi migliori di oggi
            const proposte = [];
            for (const id of ids) proposte.push(...proposteOrdine(dati, id, (ultimiConti[id] && ultimiConti[id].righe) || []));
            proposte.push(...proposteAccessori(ids, dati));
            if (!proposte.length) {
                scrivi(`E${n}: confronto aggiornato con i listini delle ${quando}. Nessun cambio disponibile da proporre.${disponibilitaNota}`);
                return;
            }
            const intro = `<p>Listini delle ${esc(quando)}${esc(nota)}.${esc(disponibilitaNota)} Queste sono le offerte disponibili al costo d’acquisto più basso che rispettano le scelte del cliente. ` +
                `Togli la spunta ai pezzi che vuoi lasciare come sono; con «🔁 Altro dal Buyer Desk» scegli un'altra offerta per quel pezzo.</p>` +
                `<p><small>I PC con i pezzi già acquistati non si toccano. Se un pezzo l'hai già comprato, togli la spunta e poi premi «CONFERMA ACQUISTO PEZZI».</small></p>` +
                `<p>Le righe «Articoli Shopify» mostrano prima e dopo la rettifica degli accessori. Si applicano soltanto confermando qui; il browser conserva una copia dei dati precedenti.</p>`;
            if (navigation !== undefined && !window.MGNavigation.valid(navigation)) return;
            const scelta = await finestraProposte(`🔄 Scrivania E${n}: ${proposte.length === 1 ? '1 pezzo da cambiare' : `${proposte.length} pezzi da cambiare`}`, intro, proposte);
            if (!scelta || !scelta.scelte.length) { scrivi(`E${n}: prezzi aggiornati con i listini delle ${quando}${nota}. Pezzi lasciati come sono.`); return; }
            const fatti = await salvaProposte(scelta.scelte, { confermaAccessori: scelta.confermaAccessori });
            const lasciati = proposte.length - scelta.scelte.length;
            const daBd = scelta.scelte.filter(x => x.scelta).length;
            scrivi(`E${n}: ${fatti} di ${scelta.scelte.length} pezzi cambiati${daBd ? ` (${daBd} scelti dal Buyer Desk)` : ''}` +
                `${lasciati ? `, ${lasciati} lasciati come sono` : ''}, listini delle ${quando}. Ricarico le schede…`);
            if (typeof loadProcessedOrdersFromDB === 'function') await loadProcessedOrdersFromDB();
            if (typeof renderProcessedOrders === 'function' && typeof getFilteredProcessedOrdersMap === 'function'
                && typeof processedOrdersMap !== 'undefined' && typeof getActiveWorksheetTab === 'function') {
                await renderProcessedOrders(getFilteredProcessedOrdersMap(processedOrdersMap, getActiveWorksheetTab()));
            }
            avvisa(`E${n}: ${fatti} pezzi aggiornati${fatti < scelta.scelte.length ? ` (${scelta.scelte.length - fatti} non salvati: riprova)` : ''}` +
                `${lasciati ? `, ${lasciati} lasciati come sono` : ''}`, fatti === scelta.scelte.length ? 'success' : 'error');
        } catch (e) {
            scrivi(`E${n}: aggiornamento non riuscito (${e && e.message ? e.message : e}). Riprova.`);
        } finally {
            bottoni.forEach(x => { x.disabled = false; });
        }
    }

    function ambitoConferma(ids, soloOrdini = null) {
        return soloOrdini == null ? ids : ids.filter(id => soloOrdini.includes(String(id)));
    }
    const prezzoConferma = r => ['riferimento_altro','riferimento_excel'].includes(r.fonte) ? '' : r.costo == null ? '' : String(r.costo).replace('.', ',');

    async function confermaScrivania(n, barra, soloOrdini = null) {
        const navigation = typeof window !== "undefined" ? window.MGNavigation?.current() : undefined;
        const scrivi = (t) => { const s = barra.querySelector('.acc-barra-stato'); if (s) s.textContent = t; };
        const ids = ambitoConferma(ordiniScrivania().filter(id => !acquistoConfermato(id)), soloOrdini);
        if (!ids.length) { scrivi(`E${n}: non ci sono PC da confermare (sono già tutti acquistati).`); return; }
        for (const id of ids) await aggiornaOrdine(id);
        let dati = null;
        try { dati = await carica(); } catch (e) { /* nomi dal gestionale */ }
        if (navigation !== undefined && !window.MGNavigation.valid(navigation)) return;
        const blocchi = ids.map(id => {
            const conti = ultimiConti[id];
            if (!conti || !conti.righe.length) return '';
            const nome = nomeOrdineScrivania(id, dati);
            const incompatibili = conti.righe.map(r => motivoCategoriaAcquisto(r.tipo,r,dati)).filter(Boolean);
            return `<div class="acc-fin-ordine"><label><input type="checkbox" data-ordine="${esc(id)}" ${conti.nMancantiExtra || incompatibili.length ? 'disabled' : 'checked'}> <b>${esc(nome)}</b></label>` +
                (conti.nMancantiExtra ? '<p>Completa prima i costi delle opzioni e degli upgrade nella scheda.</p>' : '') +
                incompatibili.map(m => `<p>${esc(m)} Correggi il componente nella distinta prima di confermare.</p>`).join('') +
                conti.righe.map((r, i) => `<div class="acc-fin-riga"><span><b>${esc(r.tipo)}</b>: ${esc(r.fornitore || '')} ${esc(r.nomeCommerciale || window.MontaggioExport?.specificaComponente?.(r.tipo,r.ean) || 'Nome commerciale da verificare')}${r.quantita > 1 ? ` ×${esc(r.quantita)}` : ''}` +
                    `${r.coloreProdotto || r.ean ? ` <small>${[r.coloreProdotto ? 'Colore: ' + r.coloreProdotto : '', r.ean].filter(Boolean).map(esc).join(' · ')}</small>` : ''}` +
                    `${['stima','altro','budget','riferimento_altro','riferimento_excel'].includes(r.fonte) ? ' <small class="acc-incompleto">≈ riferimento: conferma il prezzo effettivamente pagato al fornitore di questa riga</small>' : ''}</span>` +
                    `<span><input type="text" inputmode="decimal" class="acc-prezzo" data-ordine="${esc(id)}" data-i="${i}" value="${prezzoConferma(r)}"${r.acquistato?.stato === 'pagato' ? ' readonly' : ''}> €</span></div>`).join('') +
                `</div>`;
        }).join('');
        const corpo = `<p>Prezzi <b>netti (IVA esclusa), totali della riga</b>: con quantità maggiori di uno inserisci il totale pagato per tutti i pezzi della riga. Sono già scritti quelli di oggi, correggi quelli diversi. ` +
            `Da qui in poi l'utile di questi PC usa i prezzi pagati e «AGGIORNA PREZZI PRODOTTO» non li tocca più.</p>${blocchi}`;
        const c = await finestra(`✅ Scrivania E${n}: conferma acquisto pezzi`, corpo, 'Confermo: pezzi acquistati', 'Annulla');
        if (!c) return;
        const scelti = Array.from(c.querySelectorAll('input[type=checkbox][data-ordine]')).filter(x => x.checked).map(x => x.dataset.ordine);
        let fatti = 0, errori = 0;
        const piani = [];
        for (const id of scelti) {
            const conti = ultimiConti[id];
            const prezzi = Array.from(c.querySelectorAll(`input.acc-prezzo[data-ordine="${CSS.escape(String(id))}"]`))
                .map(inp => ({ r: conti.righe[parseInt(inp.dataset.i, 10)], v: numeroCosto(inp.value) }));
            if (prezzi.length !== conti.righe.length || prezzi.some(x => !x.r || x.v === null) || conti.nMancantiExtra) { errori++; continue; }
            const righePagate = prezzi.map(x => ({ ...x.r, costo: x.v }));
            piani.push({id,righePagate,spese:conti.spese});
        }
        if (errori) { scrivi(`E${n}: nessun acquisto confermato. Completa tutti gli importi dei PC selezionati.`); return; }
        for (const {id,righePagate,spese} of piani) {
            try { await salvaConfermaCompleta(id, righePagate, spese); fatti++; } catch (e) { errori++; }
            aggiornaOrdine(id);
        }
        scrivi(`E${n}: acquisto confermato per ${fatti === 1 ? '1 PC' : `${fatti} PC`}${errori ? `, ${errori} non salvati (riprova)` : ''}.`);
        avvisa(`E${n}: acquisto confermato per ${fatti} PC${errori ? `, ${errori} non salvati` : ''}`, errori ? 'error' : 'success');
    }

    // ================================================================ PAGINA AUTOMATICO
    // costo di un pezzo nella pagina automatica (automatico, fisso, inserito a mano)
    function chiaveFisso(p) {
        return p.fisso && p.fisso.id ? p.fisso.id : `${p.tipo}|${chiave((p.fisso && p.fisso.descrizione) || p.cliente || p.manuale.codice)}`;
    }

    function costoPezzo(p, salvati) {
        if (p.acquistato) return { costo: p.costo, fonte: 'acquistato' };
        if (pezzoPreso(p)) {                         // preso dal magazzino: il prezzo pagato resta nei conti
            const pagato = costoDelPrelievo(p);
            const oggi = p.auto && p.auto.costo != null ? p.auto.costo : (p.fisso ? p.fisso.costo : null);
            const costo = pagato != null ? pagato : oggi;
            return { costo: costo != null ? costo : null, fonte: 'magazzino' };
        }
        if (p.costo_inserito != null) return { costo: p.costo_inserito, fonte: 'inserito' };
        const fissoCurved = costoCurved(p.tipo, [p.cliente,p.auto?.codice,p.auto?.descrizione,p.manuale?.codice,p.manuale?.descrizione].filter(Boolean).join(' '));
        if (fissoCurved != null) return {costo:tonda(fissoCurved * (p.auto?.quantita || p.manuale?.quantita || 1)),fonte:'inserito'};
        // 30/09: pezzo diviso tra piu' fornitori per i PC della riga: costo medio per PC calcolato dall'automatico
        if (p.auto && Array.isArray(p.auto_parti) && p.auto_parti.length && p.costo != null) return { costo: p.costo, fonte: 'auto' };
        if (p.auto && p.auto.costo != null) return { costo: p.auto.costo, fonte: 'auto' };
        const k = chiaveFisso(p);
        if (salvati && salvati[k] != null) return { costo: salvati[k], fonte: 'inserito' };
        if (p.fisso && p.fisso.costo != null) return { costo: p.fisso.costo, fonte: 'fisso' };
        if (p.manuale && p.manuale.costo != null) return { costo: p.manuale.costo, fonte: 'manuale' };
        if (p.riferimento_costo && Number.isFinite(p.riferimento_costo.costo) && p.riferimento_costo.costo >= 0)
            return {costo:p.riferimento_costo.costo,fonte:p.riferimento_costo.fonte};
        return { costo: null, fonte: null };
    }

    // montaggio e spedizione che l'Excel delle build conta in ogni PC
    const SERVIZI_BASE = [{ nome: 'Montaggio e collaudo', costo: 32.79 }, { nome: 'Spedizione BRT', costo: 11 }];
    const serviziPc = (pc) => (pc && Array.isArray(pc.servizi) ? pc.servizi : SERVIZI_BASE);
    const TOLLERANZA_EXCEL = 1;                     // sotto 1 € di differenza il pezzo e' «in linea» con l'Excel

    function contiPc(pc, salvati) {
        let costo = 0, excel = 0;
        const mancanti = [], senzaExcel = [], sopra = [];
        for (const p of pc.pezzi) {
            const c = costoPezzo(p, salvati);
            if (c.costo == null) mancanti.push(p);
            else costo += c.costo;
            if (p.excel && p.excel.costo != null) {
                excel += p.excel.costo;
                if (c.costo != null && c.costo > p.excel.costo + TOLLERANZA_EXCEL) sopra.push(p);
            } else if (!p.senza_costo) senzaExcel.push(p);
        }
        const servizi = serviziPc(pc).reduce((t, x) => t + (x.costo || 0), 0);
        costo = tonda(costo + servizi);
        excel = tonda(excel + servizi);
        return { costo, mancanti, utile: utile(pc.prezzo.totale, costo, pc.prezzo),
            excel: { costo: excel, utile: utile(pc.prezzo.totale, excel, pc.prezzo), senza: senzaExcel, sopra } };
    }

    // cella «nei conti dell'Excel» accanto al costo del pezzo: rossa se oggi costa di piu'
    function cellaExcel(p, costo) {
        if (!p.excel || p.excel.costo == null) return `<td class="num col-excel"><span class="acc-nota" title="L'Excel non ha il costo di questa scelta">—</span></td>`;
        const e = p.excel.costo;
        const d = costo == null ? null : tonda(costo - e);
        // 03/10: nei PC del configuratore il confronto e' con il costo di quando il cliente ha comprato
        const titolo = esc(p.origine === 'configuratore' ? `Costo quando il cliente ha comprato: ${eur(e)}`
            : `Nei conti dell'Excel: ${eur(e)} (${p.excel.fonte || ''})`);
        if (d != null && d > TOLLERANZA_EXCEL) {
            const mag = p.mag && !pezzoPreso(p) ? ' · a magazzino costa meno' : '';
            return `<td class="num col-excel acc-sopra" title="${titolo}">${eur(e)}<br><small>▲ +${eur(d)}${esc(mag)}</small></td>`;
        }
        if (d != null && d < -TOLLERANZA_EXCEL) return `<td class="num col-excel acc-sotto" title="${titolo}">${eur(e)}<br><small>▼ ${eur(d)}</small></td>`;
        return `<td class="num col-excel" title="${titolo}">${eur(e)}</td>`;
    }

    // Riepilogo per fornitore degli ordini scelti: { FORNITORE: [{codice, descrizione, quantita, costo, ordini}] }
    // I pezzi senza offerta ordinabile oggi finiscono sotto «DA DECIDERE». Un ordine con piu' PC uguali conta i pezzi
    // di tutti i suoi PC; un pezzo diviso tra piu' fornitori (30/09, «a scalare») va da ognuno con i suoi pezzi.
    function riepilogoFornitori(dati, idOrdini, salvati) {
        const out = {};
        const aggiungi = (o, forn, codice, descr, q, costo) => {
            const lista = out[forn] = out[forn] || [];
            const k = `${chiave(codice)}|${codice ? '' : descr}`;
            let r = lista.find(x => x.k === k);
            if (!r) { r = { k, codice, descrizione: descr, quantita: 0, costo: 0, ordini: [], senzaCosto: false }; lista.push(r); }
            r.quantita += q;
            if (costo == null) r.senzaCosto = true; else r.costo = tonda(r.costo + costo);
            if (!r.ordini.includes(o.nome)) r.ordini.push(o.nome);
        };
        const per = (costo, n) => (costo == null ? null : tonda(costo * n));
        for (const id of idOrdini) {
            const o = dati.ordini[id];
            if (!o) continue;
            for (const pc of o.pc) {
                const n = Math.max(1, parseInt(pc.quantita, 10) || 1);
                for (const p of pc.pezzi) {
                    if (pezzoPreso(p)) {                                  // preso dal magazzino: non si ordina
                        aggiungi(o, 'MAGAZZINO', '', p.mag.def.descrizione, 1, costoPezzo(p, salvati).costo);
                    } else if (p.auto && Array.isArray(p.auto_parti) && p.auto_parti.length) {
                        for (const a of p.auto_parti) {
                            const k = Math.max(1, parseInt(a.pc, 10) || 1);
                            aggiungi(o, a.fornitore, a.codice, a.descrizione, (a.quantita || 1) * k, per(a.costo, k));
                        }
                    } else if (p.auto) {
                        aggiungi(o, p.auto.fornitore, p.auto.codice, p.auto.descrizione, (p.auto.quantita || 1) * n, per(p.auto.costo, n));
                    } else if (p.fisso) {
                        if (p.fisso.costo === 0) continue;                 // incluso o servizio senza costo
                        aggiungi(o, p.fisso.fornitore || 'FUORI LISTINO', '', p.fisso.descrizione, n, per(costoPezzo(p, salvati).costo, n));
                    } else {
                        aggiungi(o, 'DA DECIDERE', p.manuale.codice || '', `${p.nome_tipo}: ${p.cliente || p.manuale.descrizione || ''}`,
                            n, per(costoPezzo(p, salvati).costo, n));
                    }
                }
            }
        }
        return out;
    }

    function disponibilita(a) {
        const t = String(a.disponibilita || '');
        const cls = a.da_confermare ? 'acc-disp-conf' : (/arriv/i.test(t) ? 'acc-disp-arr' : 'acc-disp-ok');
        return `<span class="${cls}">${esc(t)}${a.da_confermare && !/confermare/i.test(t) ? ' · da confermare' : ''}</span>`;
    }

    function badgeFornitore(f) {
        const col = COLORI[f] || '#95a5a6';
        return `<span class="acc-forn" style="color:#fff;border-color:${col};background:${col}cc">${esc(f || '—')}</span>`;
    }

    function rigaPezzo(p, salvati) {
        const c = costoPezzo(p, salvati);
        const cliente = p.cliente ? esc(p.cliente) : `<span class="acc-nota">${esc(p.origine === 'distinta' ? 'di serie' : p.origine)}</span>`;
        const note = [p.requisito ? `Requisito: ${p.requisito}` : '', p.regola, p.nota].filter(Boolean).join(' · ');
        const man = p.manuale && p.manuale.codice
            ? `Manuale: ${p.manuale.fornitore || '—'} ${p.manuale.codice}${p.manuale.costo != null ? ' · ' + eur(p.manuale.costo) : ''}` : '';
        const titolo = esc([note, man].filter(Boolean).join('\n'));
        if (pezzoPreso(p)) {
            const d = p.mag.def;
            const poi = p.auto ? `se annulli: ${p.auto.fornitore} ${p.auto.codice} · ${eur(p.auto.costo)}` : '';
            const prezzo = d.costo != null ? 'prezzo pagato' : 'prezzo pagato non inserito: vale quello di oggi';
            return `<tr class="acc-riga-magazzino" title="${titolo}"><td>${esc(p.nome_tipo)}</td><td class="col-cliente">${cliente}</td>` +
                `<td>${badgeFornitore('MAGAZZINO')} ${esc(d.descrizione)} <span class="acc-nota">(preso dal magazzino · ${esc(prezzo)})</span>` +
                ` <button class="acc-btn acc-btn-mini" data-annulla="${esc(p.mag.uso)}">Annulla</button>` +
                `${poi ? `<br><span class="acc-nota">${esc(poi)}</span>` : ''}</td>` +
                `<td class="num">${eur(c.costo)}</td>${cellaExcel(p, c.costo)}<td class="col-disp"><span class="acc-disp-ok">a terra</span></td></tr>`;
        }
        const mag = lineaMagazzino(p);
        if (p.auto) {
            const a = p.auto;
            return `<tr title="${titolo}"><td>${esc(p.nome_tipo)}</td><td class="col-cliente">${cliente}</td>` +
                `<td>${badgeFornitore(a.fornitore)} <span class="acc-cod" data-copia="${esc(a.codice)}" title="Copia il codice">${esc(a.codice)}</span>` +
                `${a.quantita > 1 ? ` <b>×${a.quantita}</b>` : ''}<br><span class="acc-descr">${esc(a.descrizione)}</span>` +
                `${p.nota ? `<br><span class="acc-nota">${esc(p.nota)}</span>` : ''}${mag}</td>` +
                `<td class="num">${eur(c.costo)}</td>${cellaExcel(p, c.costo)}<td class="col-disp">${disponibilita(a)}</td></tr>`;
        }
        if (p.fisso) {
            const f = p.fisso;
            const costo = c.costo != null ? eur(c.costo) + (c.fonte === 'inserito' ? ' <small>(inserito)</small>' : '')
                : `<a class="acc-link" data-costo="${esc(chiaveFisso(p))}" data-nome="${esc(f.descrizione)}">inserisci costo</a>`;
            return `<tr class="acc-riga-fisso" title="${titolo}"><td>${esc(p.nome_tipo)}</td><td class="col-cliente">${cliente}</td>` +
                `<td>${badgeFornitore(f.fornitore || 'FUORI LISTINO')} ${esc(f.descrizione)}<br><span class="acc-nota">${esc(p.nota || 'fuori dai listini')}</span>${mag}</td>` +
                `<td class="num">${costo}</td>${cellaExcel(p, c.costo)}<td class="col-disp"></td></tr>`;
        }
        const costo = c.costo != null ? eur(c.costo) + ' <small>(manuale)</small>'
            : `<a class="acc-link" data-costo="${esc(chiaveFisso(p))}" data-nome="${esc(p.nome_tipo)}">inserisci costo</a>`;
        return `<tr class="acc-riga-vuota" title="${titolo}"><td>${esc(p.nome_tipo)}</td><td class="col-cliente">${cliente}</td>` +
            `<td>Nessun pezzo ordinabile oggi nei listini<br><span class="acc-nota">${esc(p.nota || '')}${man ? ' · ' + esc(man) : ''}</span>${mag}</td>` +
            `<td class="num">${costo}</td>${cellaExcel(p, c.costo)}<td class="col-disp"></td></tr>`;
    }

    function righeServizi(pc) {
        return serviziPc(pc).map(x => `<tr class="acc-riga-fisso"><td>Servizio</td><td class="col-cliente"></td>` +
            `<td>${esc(x.nome)} <span class="acc-nota">(come nei conti dell'Excel)</span></td>` +
            `<td class="num">${eur(x.costo)}</td><td class="num col-excel">${eur(x.costo)}</td><td class="col-disp"></td></tr>`).join('');
    }

    // sotto un pezzo che potrebbe uscire dal magazzino: quanti ce ne sono e il pulsante per prenderlo
    function lineaMagazzino(p) {
        if (!p.mag) return '';
        const d = p.mag.def;
        if (inv.errore || !inv.righe) return `<div class="acc-mag">Magazzino (${esc(d.descrizione)}) non leggibile ora${inv.errore ? ': ' + esc(inv.errore) : ''}</div>`;
        const n = quantitaMagazzino(d);
        if (n == null) return `<div class="acc-mag">Magazzino: quantità di ${esc(d.descrizione)} non ancora inserita (in alto nella pagina)</div>`;
        if (n <= 0) return `<div class="acc-mag">Magazzino: 0 pezzi di ${esc(d.descrizione)}</div>`;
        return `<div class="acc-mag si">In magazzino: <b>${n}</b> ${n === 1 ? 'pezzo' : 'pezzi'} · ` +
            `<button class="acc-btn acc-btn-mini" data-prendi="${esc(p.mag.uso)}">Prendi dal magazzino</button></div>`;
    }

    function schedaOrdine(id, o, salvati, esclusi) {
        const fatto = o.elaborato && o.elaborato.stato;
        const badge = fatto
            ? `<span class="acc-badge fatto">elaborato${o.elaborato.foglio ? ' E' + esc(o.elaborato.foglio) : ''}${o.elaborato.stato === 'finalizzati' ? ' · finalizzato' : ''}</span>`
            : `<span class="acc-badge da-fare">da elaborare</span>`;
        let html = `<div class="acc-ordine" data-ordine="${esc(id)}"><div class="acc-ordine-testa">` +
            `<span class="num">${esc(o.nome)}</span><span class="acc-nota">${esc(o.data)}</span>${badge}` +
            `<label class="acc-nota" style="margin-left:auto;cursor:pointer"><input type="checkbox" data-riepilogo="${esc(id)}" ${esclusi[id] ? '' : 'checked'}> nel riepilogo fornitori</label></div>`;
        for (const pc of o.pc) {
            const c = contiPc(pc, salvati);
            const cls = c.mancanti.length ? 'incompleto' : (c.utile.lordo < 0 ? 'neg' : 'pos');
            // 03/10 (Antonio): MSI rosse, DeepCool ciano, PC del configuratore viola con l'etichetta
            const linea = pc.configuratore ? 'CONFIGURATORE' : String(pc.linea || '').toUpperCase();
            const tag = linea === 'CONFIGURATORE' ? `<span class="mg-tag-linea configuratore">🧩 BUILD CONFIGURATORE</span>`
                : (linea === 'MSI' || linea === 'DEEPCOOL' ? `<span class="mg-tag-linea ${linea.toLowerCase()}">${linea}</span>` : '');
            if (tag && window.BuildConfiguratore) window.BuildConfiguratore.stile();
            html += `<div class="acc-pc-titolo${linea === 'CONFIGURATORE' || linea === 'MSI' || linea === 'DEEPCOOL' ? ' mg-titolo-' + linea.toLowerCase() : ''}">` +
                `<b>${esc(pc.configuratore ? 'PC ' + (pc.nome_build || 'PERSONALIZZATO') : pc.build)}</b>${tag} · ${esc(pc.titolo)}` +
                `${pc.gpu && !pc.configuratore ? ` · alimentatore per ${esc(pc.gpu)}` : ''}</div>` + rigaNonPagate(pc);
            if (pc.avvisi && pc.avvisi.length) {
                html += `<div class="acc-avvisi">⚠ ${pc.avvisi.map(esc).join('<br>⚠ ')}<br><small>L'automatico segue quello che il cliente ha comprato.</small></div>`;
            }
            html += `<table class="acc-tabella"><thead><tr><th>Pezzo</th><th class="col-cliente">Scelto dal cliente</th><th>Da ordinare</th><th class="num">Costo netto</th><th class="num col-excel">${pc.configuratore ? 'Quando ha comprato' : 'Nei conti Excel'}</th><th class="col-disp">Disponibilità</th></tr></thead><tbody>` +
                pc.pezzi.map(p => rigaPezzo(p, salvati)).join('') + righeServizi(pc) + `</tbody></table>`;
            html += `<div class="acc-utile ${cls}">` +
                rigaEsito(c.utile, c.mancanti.length, pc.obiettivo) +
                righeVendita(pc.prezzo, o.data, pc.listino_oggi) +
                `<div class="riga"><span>Costo automatico (pezzi + montaggio e spedizione)</span><span>${eur(c.costo)}</span></div>` +
                rigaUtile(c.utile, c.mancanti.length) +
                (c.mancanti.length ? '' : rigaObiettivo(c.utile.srl, pc.obiettivo)) +
                rigaConfrontoExcel(c, pc) +
                (c.mancanti.length ? `<div class="mancanti">Mancano i costi di: ${c.mancanti.map(p => esc(p.nome_tipo)).join(', ')}: inseriscili qui sopra e l'utile si calcola.</div>` : '') +
                `</div>`;
        }
        return html + '</div>';
    }

    // confronto con i conti dell'Excel delle build (stessi pezzi, costo che l'Excel mette in conto)
    function rigaConfrontoExcel(c, pc) {
        const e = c.excel;
        if (!e) return '';
        const d = tonda(c.costo - e.costo);
        if (pc && pc.configuratore) {
            // 03/10: PC del configuratore, confronto con i costi di quando il cliente ha comprato (stessi pezzi)
            const esitoConf = d > TOLLERANZA_EXCEL
                ? `<div class="riga acc-excel-sopra"><span>▲ Oggi i pezzi costano ${eur(d)} più di quando il cliente ha comprato${e.sopra.length ? ` (${e.sopra.map(p => esc(p.nome_tipo)).join(', ')})` : ''}</span></div>`
                : `<div class="riga acc-excel-ok"><span>✓ In linea con i costi di quando il cliente ha comprato${d < -TOLLERANZA_EXCEL ? ` (${eur(-d)} in meno)` : ''}</span></div>`;
            return `<div class="riga"><span>Quando il cliente ha comprato</span><span>${eur(e.costo)} · utile ${eur(e.utile.lordo)} · SRL ${eur(e.utile.srl)}</span></div>` + esitoConf;
        }
        const senza = e.senza.length ? ` <small class="acc-nota">(senza ${e.senza.map(p => esc(p.nome_tipo)).join(', ')}: l'Excel non ne ha il costo)</small>` : '';
        const esito = d > TOLLERANZA_EXCEL
            ? `<div class="riga acc-excel-sopra"><span>▲ Oggi costa ${eur(d)} più dei conti dell'Excel${e.sopra.length ? ` (${e.sopra.map(p => esc(p.nome_tipo)).join(', ')})` : ''}</span></div>`
            : `<div class="riga acc-excel-ok"><span>✓ In linea con i conti dell'Excel${d < -TOLLERANZA_EXCEL ? ` (${eur(-d)} in meno)` : ''}</span></div>`;
        return `<div class="riga"><span>Nei conti dell'Excel${senza}</span><span>${eur(e.costo)} · utile ${eur(e.utile.lordo)} · SRL ${eur(e.utile.srl)}</span></div>` + esito;
    }

    function renderRiepilogo(dati, ids, salvati) {
        const r = riepilogoFornitori(dati, ids, salvati);
        const fornitori = Object.keys(r).sort((a, b) => a.localeCompare(b));
        if (!fornitori.length) return `<div class="acc-riepilogo"><h3>Riepilogo fornitori</h3><div class="acc-nota">Nessun ordine selezionato.</div></div>`;
        let html = `<div class="acc-riepilogo"><h3>Riepilogo fornitori <small class="acc-nota">(${ids.length} ordini selezionati; solo consultazione, non ordina nulla)</small></h3>`;
        for (const f of fornitori) {
            const righe = r[f];
            const tot = tonda(righe.reduce((s, x) => s + x.costo, 0));
            html += `<div class="acc-forn-blocco"><div class="testa">${badgeFornitore(f)} <b>${eur(tot)}</b>` +
                (f === 'MAGAZZINO' ? ' <small class="acc-nota">già a terra: da non ordinare (il costo resta nei conti)</small>' : '') +
                `${righe.some(x => x.senzaCosto) ? ' <small class="acc-nota">+ pezzi senza costo</small>' : ''}` +
                ` <button class="acc-btn" data-copia-forn="${esc(f)}">Copia elenco</button></div>` +
                `<table class="acc-tabella"><thead><tr><th>Codice</th><th>Prodotto</th><th class="num">Q.tà</th><th class="num">Costo</th><th>Ordini</th></tr></thead><tbody>` +
                righe.map(x => `<tr><td><span class="acc-cod" data-copia="${esc(x.codice)}">${esc(x.codice || '—')}</span></td><td>${esc(x.descrizione)}</td>` +
                    `<td class="num">${x.quantita}</td><td class="num">${x.senzaCosto && !x.costo ? '—' : eur(x.costo)}</td><td class="acc-nota">${esc(x.ordini.join(', '))}</td></tr>`).join('') +
                `</tbody></table></div>`;
        }
        return html + '</div>';
    }

    // riquadro in alto: pezzi a terra, quanti sono gia' presi per gli ordini da spedire, quantita' da inserire
    function boxMagazzino(dati) {
        const defs = dati.magazzino || [];
        if (!defs.length) return '';
        const presi = {}, possibili = {};
        for (const o of Object.values(dati.ordini || {})) for (const pc of o.pc) for (const p of pc.pezzi) {
            if (!p.mag) continue;
            const k = p.mag.def.id;
            if (pezzoPreso(p)) presi[k] = (presi[k] || 0) + 1; else possibili[k] = (possibili[k] || 0) + 1;
        }
        const nota = `<div class="acc-nota" style="margin:-6px 0 6px">Magazzino: si scala solo quando premi «Prendi dal magazzino» e confermi. ` +
            `Le quantità sono le stesse della pagina Inventario.${inv.errore ? ` <b class="acc-neg">Inventario non leggibile: ${esc(inv.errore)}</b>` : ''}</div>`;
        return nota + `<div class="acc-totali">` + defs.map(d => {
            const n = quantitaMagazzino(d);
            const prezzo = d.costo != null ? `costo netto pagato ${eur(d.costo)}` : 'prezzo pagato da inserire: intanto vale quello di oggi';
            return `<div class="acc-totale"><small>Magazzino · ${esc(d.descrizione)}</small>` +
                `<b>${n == null ? 'quantità da inserire' : `${n} ${n === 1 ? 'pezzo' : 'pezzi'}`}</b> ` +
                `<button class="acc-btn acc-btn-mini" data-quantita="${esc(d.id)}" ${inv.righe ? '' : 'disabled'}>${n == null ? 'Inserisci' : 'Cambia'}</button>` +
                `<small>presi per ordini da spedire: ${presi[d.id] || 0} · possibili: ${possibili[d.id] || 0}<br>${esc(prezzo)}</small></div>`;
        }).join('') + `</div>`;
    }

    function copia(testo) {
        try { navigator.clipboard.writeText(testo); } catch (e) { /* appunti non disponibili */ }
        if (typeof showNotification === 'function') showNotification('Copiato negli appunti', 'success');
    }

    async function renderPagina(forza) {
        avviaAggiornamentoEconomico();
        const cont = document.getElementById('automatico-container');
        if (!cont) return;
        const cerca = String((document.getElementById('acc-cerca') || {}).value || '').replace(/\D/g, '');
        stile();
        if (forza || !stato.dati) cont.innerHTML = `<div class="acc-pagina"><div class="acc-vuoto">Carico la Panoramica…</div></div>`;
        let dati;
        try {
            dati = await carica(forza);
        } catch (e) {
            cont.innerHTML = `<div class="acc-pagina"><div class="acc-testa"><h2>Panoramica</h2></div>` +
                `<div class="acc-vuoto">Panoramica non disponibile: ${esc(stato.errore)}.<br><small>I dati si preparano con l'aggiornamento dei listini, ogni 30 minuti.</small></div></div>`;
            return;
        }
        if ((dati.magazzino || []).length) {
            try { await leggiInventario(); } catch (e) { /* mostrato accanto ai pezzi */ }
        }
        const filtro = leggiLS(K_FILTRO, 'da-fare');
        const esclusi = leggiLS(K_ESCLUSI, {});
        const salvati = leggiLS(K_FISSI, {});
        const tutti = Object.entries(dati.ordini || {}).sort((a, b) =>
            String(b[1].data).localeCompare(String(a[1].data)) || String(b[1].nome).localeCompare(String(a[1].nome)));
        const visibili = tutti.filter(([, o]) => (filtro === 'tutti' || !(o.elaborato && o.elaborato.stato))
            && (!cerca || String(o.nome).replace(/\D/g, '').includes(cerca)));
        let venduto = 0, costo = 0, mancanti = 0, perdita = 0, sopraExcel = 0, costoExcel = 0, utileCompleti = 0, completi = 0, incompleti = 0;
        for (const [, o] of visibili) for (const pc of o.pc) {
            const c = contiPc(pc, salvati);
            venduto += pc.prezzo.totale; costo += c.costo; mancanti += c.mancanti.length;
            costoExcel += c.excel.costo;
            if (c.costo > c.excel.costo + TOLLERANZA_EXCEL) sopraExcel++;
            if (c.mancanti.length) incompleti++;
            else { completi++; utileCompleti += c.utile.srl; if (c.utile.lordo < 0) perdita++; }
        }
        const quando = (x) => { try { return new Date(x).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' }); } catch (e) { return x; } };
        const selezionati = visibili.map(([id]) => id).filter(id => !esclusi[id]);
        const magazzino = boxMagazzino(dati);
        cont.innerHTML = `<div class="acc-pagina">` +
            `<div class="acc-testa"><h2>Panoramica</h2>` +
            `<span class="acc-info">Accoppiamento automatico · listini del ${esc(quando(dati.listini))} · preparato il ${esc(quando(dati.generato))} · ordini da spedire: ${tutti.length}</span>` +
            `<button class="acc-btn ${filtro !== 'tutti' ? 'attivo' : ''}" data-filtro="da-fare">Da elaborare</button>` +
            `<button class="acc-btn ${filtro === 'tutti' ? 'attivo' : ''}" data-filtro="tutti">Tutti da spedire</button>` +
            `<input id="acc-cerca" class="acc-cerca" placeholder="# ordine" value="${esc(cerca)}">` +
            `<button class="acc-btn" data-aggiorna="1">Aggiorna</button></div>` +
            `<div class="acc-totali">` +
            `<div class="acc-totale"><small>Ordini mostrati</small><b>${visibili.length}</b></div>` +
            `<div class="acc-totale"><small>Venduto (IVA incl.)</small><b>${eur(venduto)}</b></div>` +
            `<div class="acc-totale"><small>${mancanti ? 'Costi noti · totale parziale' : 'Costo automatico (con montaggio e spedizione)'}</small><b>${eur(costo)}</b></div>` +
            `<div class="acc-totale"><small>Nei conti dell'Excel</small><b>${eur(costoExcel)}</b><small>PC che oggi costano di più: <b class="${sopraExcel ? 'acc-neg' : 'acc-pos'}">${sopraExcel}</b></small></div>` +
            `<div class="acc-totale"><small>Utile SRL · PC con costi completi</small><b class="${utileCompleti >= 0 ? 'acc-pos' : 'acc-neg'}">${completi ? eur(tonda(utileCompleti)) : 'Da calcolare'}</b><small>${completi} completi · ${incompleti} da completare</small></div>` +
            `<div class="acc-totale"><small>PC in perdita / costi mancanti</small><b>${perdita} / ${mancanti}</b></div></div>` +
            magazzino +
            (visibili.length ? visibili.map(([id, o]) => schedaOrdine(id, o, salvati, esclusi)).join('')
                : `<div class="acc-vuoto">Nessun ordine ${filtro === 'tutti' ? 'da spedire' : 'da elaborare'}${cerca ? ' con questo numero' : ''}.</div>`) +
            renderRiepilogo(dati, selezionati, salvati) + `</div>`;

        cont.querySelectorAll('[data-filtro]').forEach(b => b.addEventListener('click', () => { scriviLS(K_FILTRO, b.dataset.filtro); renderPagina(); }));
        cont.querySelectorAll('[data-aggiorna]').forEach(b => b.addEventListener('click', () => renderPagina(true)));
        const campo = cont.querySelector('#acc-cerca');
        if (campo) campo.addEventListener('change', () => renderPagina());
        cont.querySelectorAll('[data-riepilogo]').forEach(ch => ch.addEventListener('change', () => {
            const e = leggiLS(K_ESCLUSI, {});
            if (ch.checked) delete e[ch.dataset.riepilogo]; else e[ch.dataset.riepilogo] = true;
            scriviLS(K_ESCLUSI, e);
            renderPagina();
        }));
        cont.querySelectorAll('[data-costo]').forEach(a => a.addEventListener('click', () => {
            const val = prompt(`Costo netto (IVA esclusa) di ${a.dataset.nome}:\n(vale per tutti gli ordini con questo pezzo)`);
            const num = parseFloat(String(val || '').replace(',', '.'));
            if (!isNaN(num) && num >= 0) {
                const s = leggiLS(K_FISSI, {});
                s[a.dataset.costo] = num;
                scriviLS(K_FISSI, s);
                renderPagina();
            }
        }));
        // magazzino: ogni scrittura parte solo da un clic di Antonio, con conferma
        const agisci = async (fn, bottone) => {
            if (bottone) bottone.disabled = true;
            let cambiato = false;
            try { cambiato = await fn(); } catch (e) { avvisa('Magazzino: ' + (e && e.message ? e.message : e), 'error'); cambiato = true; }
            if (cambiato) renderPagina(); else if (bottone) bottone.disabled = false;
        };
        cont.querySelectorAll('[data-prendi]').forEach(b => b.addEventListener('click', () => agisci(() => prendiDalMagazzino(dati, b.dataset.prendi), b)));
        cont.querySelectorAll('[data-annulla]').forEach(b => b.addEventListener('click', () => agisci(() => annullaDalMagazzino(dati, b.dataset.annulla), b)));
        cont.querySelectorAll('[data-quantita]').forEach(b => b.addEventListener('click', () => {
            const d = (dati.magazzino || []).find(x => x.id === b.dataset.quantita);
            if (!d) return;
            const attuale = quantitaMagazzino(d);
            const val = prompt(`Quanti pezzi di ${d.descrizione} hai a terra adesso?`, attuale == null ? '' : String(attuale));
            if (val == null || String(val).trim() === '') return;
            if (!/^\d+$/.test(String(val).trim())) { avvisa('Scrivi un numero intero, per esempio 5.', 'warning'); return; }
            agisci(() => impostaQuantita(d, String(val).trim()), b);
        }));
        cont.querySelectorAll('[data-copia]').forEach(el => el.addEventListener('click', () => { if (el.dataset.copia) copia(el.dataset.copia); }));
        cont.querySelectorAll('[data-copia-forn]').forEach(b => b.addEventListener('click', () => {
            const righe = riepilogoFornitori(dati, selezionati, salvati)[b.dataset.copiaForn] || [];
            copia(righe.map(x => `${x.codice || x.descrizione} x${x.quantita}`).join('\n'));
        }));
    }

    // ================================================================ RIEPILOGO FORNITORI DELLA SCRIVANIA (Antonio 30/09)
    // «La pagina di riepilogo fornitori deve essere associata ad ogni scrivania, con la doppia modalità: quella
    // manuale che già ci sta e divide i pezzi per categorie con i nomi generici (quelli del PDF per i ragazzi che
    // assemblano) e quella automatica, che serve a me per fare l'ordine: diviso per ogni categoria, quali sono i pezzi
    // che realisticamente devo acquistare, categoria per categoria e fornitore per fornitore.»
    // Il riepilogo conta i pezzi presenti nelle schede, anche se non disponibili. Le alternative
    // Il piano mostra anche le proposte da confermare; copia e bozze contengono soltanto le righe pronte.
    // I PC con l'acquisto gia' confermato non contano. In piu' le opzioni del cliente fuori scheda e le
    // voci personalizzate. Il magazzino resta a parte: pezzi gia' a terra, da non ordinare.
    const K_MODO_RIEPILOGO = 'riepilogo_fornitori_modo';
    const ORDINE_CATEGORIE = ['CPU', 'GPU', 'MOBO', 'RAM', 'SSD', 'SSD ADDON', 'HDD', 'PSU', 'COOLER', 'CASE', 'MONITOR',
        'KIT GAMING', 'SEDIA', 'SCRIVANIA', 'WI-FI', 'VENTOLE', 'SOFTWARE', 'SCATOLE', 'ACCESSORI'];
    const CATEGORIA_EXTRA = { WIFI: 'WI-FI', VENTOLE: 'VENTOLE', SOFTWARE: 'SOFTWARE', SERVIZIO: 'SCATOLE', ACCESSORIO: 'ACCESSORI' };
    const COLORI_CATEGORIA = { CPU: '#3498db', GPU: '#9b59b6', MOBO: '#e67e22', RAM: '#f39c12', SSD: '#1abc9c',
        'SSD ADDON': '#16a085', HDD: '#16a085', PSU: '#e74c3c', COOLER: '#2980b9', CASE: '#2ecc71', MONITOR: '#8e44ad',
        'KIT GAMING': '#d35400', SEDIA: '#c0392b', SCRIVANIA: '#8e6e53' };
    const SENZA_PEZZO = /^(GENERICO|INTEGRATA|N\/?A|-)?$/i;          // come il riepilogo manuale: righe senza un pezzo
    const riepilogo = { n: null, ids: [], nomi: {}, modo: null, token: 0, ultimo: null, quando: '', solo: null, fase: 'pronti',
        inCaricamento: false, verificaInCorso: false, riletturaIl: 0 };

    function categoriaScheda(tipo) {
        const t = String(tipo || '').toUpperCase().trim();
        const alias = { 'SSD AGGIUNTIVO': 'SSD ADDON', 'SCHEDA MADRE': 'MOBO', ALIMENTATORE: 'PSU', DISSIPATORE: 'COOLER' };
        return alias[t] || t || 'ALTRO';
    }

    function categoriaVoce(v) {
        const testo = `${v.name || ''} ${v.value || ''}`;
        for (const [tipo, re] of Object.entries(VOCE_PERSONALIZZATA)) if (re.test(testo)) return CATEGORIA_EXTRA[tipo];
        return String(v.name || '').toUpperCase().trim() || 'ALTRO';
    }

    const pezziDisponibili = (t) => { const m = /^\s*(\d+)\s*pz/i.exec(String(t || '')); return m ? Number(m[1]) : null; };
    const posizione = (c) => { const i = ORDINE_CATEGORIE.indexOf(c); return i < 0 ? ORDINE_CATEGORIE.length : i; };

    // Antonio 01/10: «vedo un sacco di prodotti senza fornitore chiaro». Fornitore vuoto, «ALTRO» o «FUORI LISTINO»
    // vuol dire che il pezzo non e' nei listini e va scelto (budget del costo fisso): nel riepilogo si chiama
    // «DA SCEGLIERE», con la spiegazione del budget e il link di ricerca su Amazon.
    const DA_SCEGLIERE = 'DA SCEGLIERE';
    const FORNITORI_VAGHI = ['', 'ALTRO', 'FUORI LISTINO', 'SENZA FORNITORE', DA_SCEGLIERE];
    const fornitoreVago = (f) => FORNITORI_VAGHI.includes(String(f || '').toUpperCase().trim());

    // «Smart url» verso Amazon per i pezzi che non prendiamo dai fornitori: ASIN -> pagina del prodotto; altrimenti una
    // ricerca fatta per quel pezzo (archiviazione aggiuntiva dal prezzo piu' basso). Ritorna null se non serve.
    function linkAmazon(codice, descrizione, categoria) {
        const testo = `${codice || ''} ${descrizione || ''}`;
        const asin = /\b(B0[A-Z0-9]{8})\b/i.exec(testo);
        if (asin) return { url: `https://www.amazon.it/dp/${asin[1].toUpperCase()}`, testo: 'Apri su Amazon' };
        const T = testo.toUpperCase();
        const colore = /WHITE|BIANC/.test(T) ? ' bianco' : (/BLACK|NERO|NERA/.test(T) ? ' nero' : '');
        const cerca = (q, perPrezzo) => ({ url: `https://www.amazon.it/s?k=${encodeURIComponent(q)}${perPrezzo ? '&s=price-asc-rank' : ''}`,
            testo: perPrezzo ? 'Cerca su Amazon (dal prezzo più basso)' : 'Cerca su Amazon' });
        const tb = /(\d+)\s*TB/.exec(T);
        if (/HDD|HARD ?DISK/.test(T) || (categoria === 'SSD ADDON' && /AGGIUNTIV/.test(T))) return cerca(`hard disk 2,5 pollici ${tb ? tb[1] + 'TB' : '1TB'} SATA interno`, true);
        if (/240\s*MM/.test(T)) return cerca(`dissipatore a liquido 240mm ARGB${colore}`);
        if (/360\s*MM/.test(T)) {
            const variante = /\b(?:DISPLAY|LCD)\b/.test(T) ? 'con display LCD' : 'ARGB';
            return cerca(`dissipatore a liquido 360mm ${variante}${colore}`);
        }
        if (/MONITOR/.test(T)) {
            const pollici = /(\d{2})\s*('|"|POLLICI)/.exec(T), hz = /(\d{3})\s*HZ/.exec(T);
            return cerca(`monitor gaming${pollici ? ' ' + pollici[1] + ' pollici' : ''}${hz ? ' ' + hz[1] + 'Hz' : ''}${/2K|QHD|1440/.test(T) ? ' QHD' : ' Full HD'}`);
        }
        if (/KIT|4IN1|4 IN 1/.test(T)) return cerca(`kit gaming 4 in 1 mouse tastiera cuffie tappetino${colore}`);
        if (/VENTOL/.test(T)) return cerca('ventole 120mm ARGB kit');
        if (/CASE ATX/.test(T)) return cerca(`case ATX 4 ventole ARGB vetro temperato${colore}`);
        if (/DARK ?CAVE/.test(T)) return cerca(`Dark Cave Curved${colore}`);
        if (categoria === 'CASE' || categoria === 'COOLER' || categoria === 'MONITOR') return cerca(String(codice || descrizione || '').slice(0, 80));
        return null;
    }

    const K_ESCLUSIONI_ACQUISTO = '_esclusioni_acquisto_gestionale';
    const K_ACQUISTI_PARZIALI = '_acquisti_parziali_gestionale';

    function componenteDistinta(orderId,r) {
        const cs = componentiSalvati(orderId).filter(c=>c.type===r.tipo && chiave(c.ean)===chiave(r.ean) &&
            String(c.supplier || '').toUpperCase()===String(r.fornitore || '').toUpperCase());
        return cs.length===1 ? cs[0] : null;
    }

    function acquistoParziale(c,mappa) {
        if (c?.id == null) return null;
        const p = mappa?.[c.id];
        return p && ['ordinato','pagato'].includes(p.stato) && p.type === c.type &&
            String(p.ean || '') === String(c.ean || '') && String(p.supplier || '') === String(c.supplier || '') &&
            Number(p.quantity) === Number(c.quantity || 1) ? p : null;
    }
    // L'identità contiene il singolo PC (anche gli ID .2), mai soltanto lo SKU o la scrivania.
    function identitaAcquisto(s, r, salvato, indice = 0) {
        const p = { id: String(s.id), tipo: r.tipo, ean: r.ean || '', fornitore: r.fornitore || '',
            nome: r.nome || r.descrizione || salvato?.name || '', ordine: s.nome || `#${s.id}`,
            quantita: Math.max(1, Number(salvato?.quantity ?? r.quantita) || 1),
            componentId: salvato?.id ?? null, indice, foglio: Number(s.foglio || riepilogo.n) || null,
            personalizzato: !!r.personalizzato };
        p.chiaveAcquisto = JSON.stringify([p.id, p.tipo, chiave(p.ean), String(p.fornitore).toUpperCase().trim(),
            r.personalizzato ? `extra:${indice}` : r.ambigua ? (p.componentId == null ? `riga:${indice}` : `id:${p.componentId}`) : 'unica']);
        return p;
    }
    function esclusioneAcquisto(p, mappa) {
        const v = mappa?.[p.chiaveAcquisto];
        if (!v || !(v.excluded === true || v.escluso === true) || v.tipo !== p.tipo ||
            chiave(v.ean) !== chiave(p.ean) || String(v.fornitore || '').toUpperCase().trim() !== String(p.fornitore || '').toUpperCase().trim() ||
            Number(v.quantita) !== Number(p.quantita) || !!v.personalizzato !== !!p.personalizzato) return false;
        // Stessa sigla non significa stessa riga: dopo reinserimenti o cambi di quantità la vecchia esclusione decade.
        return p.personalizzato && v.componentId == null && p.componentId == null ||
            v.componentId != null && p.componentId != null && String(v.componentId) === String(p.componentId);
    }
    function nomeAcquisto(codice, candidati, categoria) {
        const nome = (candidati || []).map(x => String(x || '').trim()).find(x => x && chiave(x) !== chiave(codice));
        return nome || `${categoria || 'Prodotto'} — nome prodotto da verificare`;
    }
    const CATEGORIE_ACQUISTO = new Set(['CPU','GPU','RAM','SSD','MOBO','PSU','COOLER','CASE','MONITOR','ACCESSORIO']);
    function categoriaAcquisto(tipo) {
        const cat = categoriaScheda(tipo);
        const t = cat === 'SSD ADDON' || cat === 'SSD_EXTRA' ? 'SSD' : (TIPI[cat] || cat);
        return CATEGORIE_ACQUISTO.has(t) ? t : '';
    }
    function categoriaReferenzaAcquisto(a) {
        if (!a) return '';
        const nome = String(a.descrizione || a.nome || a.name || '').trim();
        const sku = String(a.codice || a.ean || '').trim();
        // Il listino storico non esportava la categoria. Riconosci soltanto codici o titoli inequivocabili.
        if (/^PRO(?:AMDRYZ|INTCI[3579])\d+$/i.test(sku)) return 'CPU';
        const tipo = categoriaAcquisto(a.categoria || a.category);
        if (tipo) return tipo;
        if (/^(?:CPU\s+|PROCESSOR\s+)?(?:AMD\s+RYZEN\s+(?:[3579]\s+)?\d{4}[A-Z0-9]*|INTEL\s+CORE\s+(?:I[3579][ -]*\d{4,5}[A-Z]*|ULTRA\s+[3579]\s+\d{3}[A-Z]*))\b/i.test(nome) &&
            !/\b(?:BUNDLE|KIT|LAPTOP|NOTEBOOK|DESKTOP|MINI\s*PC|SCHEDA MADRE|MOTHERBOARD|COOLER|DISSIPATORE)\b/i.test(nome)) return 'CPU';
        if (/^(?:VGA\s|GRAPHICS CARD\b|SCHEDA VIDEO\b)/i.test(nome) &&
            /\b(?:RTX|GTX|RX|ARC)[\s-]*[A-Z]?\d{3,4}\b|\bRADEON\b|\bGEFORCE\b/i.test(nome)) return 'GPU';
        return '';
    }
    function motivoCategoriaAcquisto(tipo, a, dati) {
        const attesa = categoriaAcquisto(tipo);
        if (!attesa || !a) return '';
        const codice = a.codice || a.ean;
        const offerte = indiceOfferte(dati)?.perFornitore.get(`${testoStockAcquisto(a.fornitore)}|${chiave(codice)}`) || OFFERTE_VUOTE;
        const esatta = offerte.find(o => testoStockAcquisto(o.codice) === testoStockAcquisto(codice));
        const trovata = categoriaReferenzaAcquisto(esatta) || categoriaReferenzaAcquisto(a);
        return trovata && trovata !== attesa ? `Categoria incompatibile: ${codice || a.descrizione} è ${trovata}, la distinta richiede ${attesa}.` : '';
    }
    function verificaCategoriaAcquisto(tipo, a, dati = stato.dati) {
        const motivo = motivoCategoriaAcquisto(tipo, a, dati);
        if (motivo) throw new Error(motivo);
    }
    function rigaOrdinabile(r) {
        const {codice, descrizione} = r;
        return !r.esclusa && !r.daApplicare && !r.daDecidere && !r.nonDisponibile && !r.daVerificare && r.poco == null &&
            !r.senzaCosto && !r.daConfermare && r.fornitore !== 'MAGAZZINO' && r.fornitore !== DA_SCEGLIERE &&
            !r.categoriaIncoerente && !motivoCategoriaAcquisto(r.categoria, {codice, descrizione}) &&
            !motivoCategoriaAcquisto(r.categoria, r.proposta) &&
            !motivoScadenzaOfferta(r.proposta) && !(r.scadenze || []).some(x => motivoScadenzaOfferta(x));
    }
    const propostaConfermabile = r => !!(r?.daApplicare && r.proposta && r.pezzi?.length && rigaOrdinabile({...r, daApplicare:false}));
    function propostaAcquisto(p, r, quantita) {
        if (!p || p.fisso || r.fonte === 'acquistato' || r.fonte === 'magazzino') return null;
        if (p.allocazione_unita?.coperta === false || !p.auto && p.allocazione?.pc_mancanti > 0) return { mancante: true, requisito: p.requisito || '', motivo: p.nota || '' };
        const a = p.auto;
        if (!a?.codice || !a.fornitore) return null;
        const q = Math.max(1, Number(a.quantita) || quantita);
        return { ...a, quantita: q, requisito: p.requisito || '',
            politica: p.allocazione?.politica || p.regola_acquisto || '',
            motivo: p.nota || p.motivo || '', allocazione: p.allocazione || null,
            diversa: chiave(a.codice) !== chiave(r.ean) || String(a.fornitore).toUpperCase().trim() !== String(r.fornitore || '').toUpperCase().trim() || q !== quantita };
    }

    const testoStockAcquisto = valore => String(valore || '').trim().toUpperCase();
    const chiaveStockAcquisto = (fornitore, codice) => `${testoStockAcquisto(fornitore)}|${testoStockAcquisto(codice)}`;
    const idUnitaAcquisto = id => String(id).includes('.') ? String(id) : `${id}.1`;

    function offertaSceltaSalvata(dati, r, quantita) {
        const offerte = indiceOfferte(dati)?.perFornitore.get(`${testoStockAcquisto(r.fornitore)}|${chiave(r.ean)}`) || OFFERTE_VUOTE;
        const offerta = offerte.find(a => testoStockAcquisto(a.codice) === testoStockAcquisto(r.ean));
        if (!offerta) return null;
        const pubblicazione = Date.parse(dati.listini || '');
        const scadenzaListino = Number.isFinite(pubblicazione) && pubblicazione <= Date.now() + 60000
            ? new Date(pubblicazione + 24 * 60 * 60 * 1000).toISOString() : null;
        const a = { ...offerta, quantita, costo: tonda(Number(offerta.costo_unitario ?? offerta.costo) * quantita),
            stock_valid_until: offerta.stock_valid_until ?? scadenzaListino,
            price_valid_until: offerta.price_valid_until ?? scadenzaListino };
        return Number.isFinite(a.costo) && a.stock_valid_until && a.price_valid_until && offertaOrdinabile(a) ? a : null;
    }

    function riservaAltreScrivanie(dati, ids, riserva) {
        const cache = typeof processedOrdersCache === 'undefined' ? {} : processedOrdersCache;
        // Riserva le scelte già salvate anche se il piano pubblicato è ancora precedente al cambio.
        const scelte = new Map();
        for (const [id, scheda] of Object.entries(cache || {})) {
            const unita = idUnitaAcquisto(id);
            const elaborato = dati.ordini?.[id.split('.')[0]]?.elaborato;
            if (ids.has(unita) || scheda.stato === 'finalizzati' || elaborato?.acquistato ||
                elaborato?.stato === 'finalizzati' || acquistoConfermato(id)) continue;
            const auto = pcAutomatico(dati, unita);
            for (const c of scheda.components || []) {
                const r = {tipo:c.type, ean:c.ean, fornitore:c.supplier};
                const parte = pezzoAutoDelTipo(auto, c.type);
                if (pianoRispettaSceltaEsplicita(id, r, parte, scheda.components)) continue;
                if (motivoCategoriaAcquisto(c.type, {...r, nome:c.name}, dati)) continue;
                const p = identitaAcquisto({id}, r, c);
                if (esclusioneAcquisto(p, proprietaOrdine(id)[K_ESCLUSIONI_ACQUISTO]) || pezzoPreso(magazzinoDellaRiga(id, r, dati))) continue;
                riserva(c.supplier, c.ean, p.quantita);
                const k = `${unita}|${TIPI[c.type] || c.type}`;
                scelte.set(k, (scelte.get(k) || 0) + 1);
            }
        }
        for (const [id, ordine] of Object.entries(dati.ordini || {})) {
            if (ordine.elaborato?.acquistato || ordine.elaborato?.stato === 'finalizzati') continue;
            const n = (ordine.pc || []).reduce((q, pc) => q + (Number(pc.quantita) || 1), 0);
            for (let i = 1; i <= n; i++) {
                const unita = `${id}.${i}`;
                const idScheda = cache?.[unita] ? unita : i === 1 ? id : unita;
                if (ids.has(unita) || cache?.[idScheda]?.stato === 'finalizzati' || acquistoConfermato(idScheda)) continue;
                const pezzi = pcAutomatico(dati, unita)?.pezzi || [];
                for (const p of pezzi) {
                    if (!p.auto || motivoCategoriaAcquisto(p.tipo, p.auto, dati)) continue;
                    const sostituito = scelte.get(`${unita}|${p.tipo}`) === 1 && pezzi.filter(x => x.tipo === p.tipo).length === 1;
                    if (sostituito) continue;
                    riserva(p.auto.fornitore, p.auto.codice, Number(p.auto.quantita) || 1);
                }
            }
        }
    }

    // Pezzi da comprare per i PC di una scrivania. schede: [{ id, nome, confermato, righe: [{tipo, ean, fornitore, nome,
    // costo, fonte}] (le righe del riquadro dell'utile), salvati: componenti della scheda nel database, voci: voci
    // personalizzate [{name, value, supplier, ean}] }]. Ritorna le categorie con i loro fornitori e il totale per fornitore.
    function daOrdinare(dati, schede, salvatiFissi, bozzaAcquisti) {
        const out = { pc: 0, esclusi: [], esclusioni: [], giaAcquistati: [], registrati: [], cambi: 0, senzaCosto: 0, totale: 0, prontoTotale: 0, pronti: 0, daApplicare: 0, pezzi: 0, categorie: [], fornitori: [], righe: [] };
        out.bozzaAcquisti = bozzaAcquisti;
        const cat = Object.create(null);                          // CATEGORIA -> FORNITORE -> codice -> riga
        const richiesti = new Map(), scelteSalvate = [];
        const riserva = (fornitore, codice, quantita) => {
            if (!codice || fornitoreVago(fornitore) || fornitore === 'MAGAZZINO') return;
            const k = chiaveStockAcquisto(fornitore, codice);
            richiesti.set(k, (richiesti.get(k) || 0) + quantita);
        };
        const aggiungi = (categoria, x, ordine) => {
            const p = x.pezzo;
            if (p && esclusioneAcquisto(p, p.esclusioni)) {
                out.esclusioni.push({ ...x, categoria, ordini: [ordine], pezzi: [p], esclusa: true, n: out.esclusioni.length });
                return;
            }
            if (p) p.costoProposto=x.senzaCosto ? null : x.costo;
            const incompatibile = motivoCategoriaAcquisto(categoria, x.offerta, dati) || motivoCategoriaAcquisto(categoria, x, dati);
            if (incompatibile) {
                raggruppa(categoria, {...x, daApplicare:false, proposta:null, costo:null, categoriaIncoerente:incompatibile}, ordine);
                return;
            }
            riserva(x.fornitore, x.offerta?.codice || x.codice, x.quantita);
            if (x.sceltaSalvata) {
                scelteSalvate.push({categoria, x, ordine});
                return;
            }
            raggruppa(categoria, x, ordine);
        };
        const raggruppa = (categoria, x, ordine) => {
            const forn = fornitoreVago(x.fornitore) ? DA_SCEGLIERE : String(x.fornitore).toUpperCase().trim();
            const c = cat[categoria] || (cat[categoria] = Object.create(null));
            const f = c[forn] || (c[forn] = Object.create(null));
            const k = x.idManuale ? `manuale:${x.idManuale}` : (testoStockAcquisto(x.codice) || `~${testoStockAcquisto(x.descrizione)}`) + (x.daApplicare ? '|proposta' : '') +
                (x.daDecidere ? '|mancante' : '') + (x.sceltaSalvata && x.daConfermare ? '|scelta-da-verificare' : '') +
                (x.categoriaIncoerente ? '|categoria-incoerente' : '') + (x.colore ? `|${x.colore}` : '');
            const r = f[k] || (f[k] = { codice: x.codice || '', ean: '', mpn: '', descrizione: x.descrizione || x.codice || '', quantita: 0, costo: 0,
                senzaCosto: false, stimato: false, disponibilita: '', daConfermare: false, ordini: [], scheda: [], pezzi: [],
                fornitore: forn, categoria, categoriaIncoerente:x.categoriaIncoerente || '', idManuale:x.idManuale,
                daApplicare: !!x.daApplicare, daDecidere: !!x.daDecidere, proposta: x.proposta || null, scadenze: [], motivi: [], requisiti: [], politiche: [], stock: [], listini: [],
                link: forn === 'AMAZON' || forn === DA_SCEGLIERE ? linkAmazon(x.codice, x.descrizione, categoria) : null });
            if (x.pezzo) r.pezzi.push(x.daApplicare ? {...x.pezzo, proposta:x.proposta} : x.pezzo);
            if (x.offerta) r.scadenze.push({stock_valid_until:x.offerta.stock_valid_until,price_valid_until:x.offerta.price_valid_until});
            for (const [campo, valore] of [['motivi',x.motivo],['requisiti',x.requisito],['politiche',x.politica]])
                if (valore && !r[campo].includes(valore)) r[campo].push(valore);
            if (x.stock && !r.stock.some(z => JSON.stringify(z) === JSON.stringify(x.stock))) r.stock.push(x.stock);
            if (Number.isFinite(x.prezzoListino) && !r.listini.includes(x.prezzoListino)) r.listini.push(x.prezzoListino);
            if (!r.ean && x.ean) r.ean = String(x.ean).trim();          // 02/10: per l'ordine via email
            if (!r.mpn && x.mpn) r.mpn = String(x.mpn).trim();
            // la spiegazione piu' chiara vince sul solo codice (es. «CASE ATX BLACK» -> budget del case ATX)
            if (x.descrizione && x.descrizione !== x.codice && (!r.descrizione || r.descrizione === r.codice || /— nome prodotto da verificare$/.test(r.descrizione))) r.descrizione = x.descrizione;
            r.quantita += x.quantita;
            (r.costiVista || (r.costiVista=[])).push({quantita:x.quantita,
                unitario:Number.isFinite(x.costo)&&x.quantita>0?tonda(x.costo/x.quantita):null,stimato:!!x.stimato});
            if (x.costo == null) r.senzaCosto = true; else r.costo = tonda(r.costo + x.costo);
            if (x.stimato) r.stimato = true;
            if (x.daConfermare) r.daConfermare = true;
            if (x.verificaDisponibilita && !r.verificaDisponibilita) r.verificaDisponibilita = x.verificaDisponibilita;
            const peso = v => ({info:1,avviso:2,errore:3}[v?.livello] || 0);
            if (peso(x.statoVisivo) > peso(r.statoVisivo)) r.statoVisivo = x.statoVisivo;
            if (!r.disponibilita && x.disponibilita) r.disponibilita = x.disponibilita;
            if (ordine && !r.ordini.includes(ordine)) r.ordini.push(ordine);
            if (x.scheda && !r.scheda.includes(x.scheda)) r.scheda.push(x.scheda);
        };
        for (const s of schede || []) {
            const auto = pcAutomatico(dati, s.id);
            const montaggio = pianoMontaggioUpgrade(auto, s.righe || [], salvatiFissi);
            const sceltePagate = scelteUpgradeMontaggio(auto);
            const extraPagati = extraOrdine(auto, (s.righe || []).map(r => r.tipo), s.voci, salvatiFissi)
                .filter(x => sceltePagate.has(x.tipo) && !x.personalizzata && x.costo !== 0);
            const sostituitiDaUpgrade = new Set(montaggio.map(x => x.tipo));
            const chiuso = s.confermato && !montaggio.length && !extraPagati.length;
            if (chiuso) out.esclusi.push(s.nome); else out.pc++;
            for (const x of montaggio) {
                // Gli acquisti congelati non riappaiono: solo il nuovo pezzo della scelta pagata.
                // Nessuna sostituzione generale e nessun pulsante Cambia sullo storico.
                aggiungi(categoriaScheda(x.tipo), { fornitore: x.fornitore, codice: x.codice,
                    descrizione: x.descrizione, colore: x.colore, quantita: 1, costo: x.costo, stimato: true,
                    daConfermare: true, disponibilita: 'upgrade pagato: acquisto e disponibilità da confermare' }, s.nome);
            }
            const salvati = s.salvati || [];
            let indiceRiga = -1;
            for (const r of s.righe || []) {
                indiceRiga++;
                if (SENZA_PEZZO.test(String(r.ean || '').trim())) continue;
                const categoria = categoriaScheda(r.tipo);
                const salvatiUguali = salvati.filter(x => x.type === r.tipo && chiave(x.ean) === chiave(r.ean) && (!r.fornitore || String(x.supplier || '').toUpperCase() === String(r.fornitore).toUpperCase()));
                const salvato = r.componentId != null
                    ? salvatiUguali.find(c => String(c.id) === String(r.componentId)) || null
                    : salvatiUguali.length === 1 ? salvatiUguali[0] : null;
                const quantita = Math.max(1, parseInt(salvato?.quantity ?? r.quantita, 10) || 1);
                const registrato = acquistoParziale(salvato, s.acquisti || proprietaOrdine(s.id)[K_ACQUISTI_PARZIALI]);
                if (registrato) {
                    out.registrati.push({...identitaAcquisto(s,r,salvato,indiceRiga),nome:r.descrizione || salvato.name || r.ean,
                        registrato,congelato:s.confermato});
                    continue;
                }
                // Un pagamento del cliente non prova l'acquisto dei componenti.
                // Solo la categoria sostituita esce: CPU e altri pezzi aperti restano.
                if (s.confermato || sostituitiDaUpgrade.has(TIPI[r.tipo] || r.tipo)) continue;
                if (r.fonte === 'acquistato' || salvato && salvato.price !== null && salvato.price !== undefined && salvato.price !== '') {
                    out.giaAcquistati.push({id:s.id,nome:s.nome,tipo:r.tipo,ean:r.ean,quantita});
                    continue;
                }
                const pezzo = identitaAcquisto(s, { ...r, ambigua: salvatiUguali.length > 1 }, salvato, indiceRiga);
                pezzo.esclusioni = s.esclusioni || proprietaOrdine(s.id)[K_ESCLUSIONI_ACQUISTO] || {};
                // il pezzo della scheda resta: nome e disponibilita' dai listini (pezzo dell'automatico con lo stesso
                // codice e fornitore, altrimenti il costo di oggi del pezzo della scheda)
                const forn = String(r.fornitore || '').toUpperCase().trim();
                const uguale = auto && Array.isArray(auto.pezzi) ? auto.pezzi.find(x => x.tipo === (TIPI[r.tipo] || r.tipo) && x.auto &&
                    [x.auto.codice, x.auto.mpn].filter(Boolean).map(chiave).includes(chiave(r.ean)) &&
                    String(x.auto.fornitore || '').toUpperCase().trim() === forn) : null;
                const delCodice = pezzoDelCodice(dati, r.ean);           // 02/10: monitor #4821 (scheda senza fornitore)
                const sch = costoScheda(dati, r.ean, r.fornitore) ||
                    (delCodice && String(delCodice.fornitore).toUpperCase().trim() === String(r.fornitore || '').toUpperCase().trim() ? delCodice : null);
                const listino = sch && (sch.fonte === 'listino' || sch === delCodice) ? sch : null;
                const aTerra = r.fonte === 'magazzino';
                // pezzo fuori dai listini (costo fisso dell'automatico): fornitore e spiegazione del budget, se la scheda
                // non ha un fornitore chiaro (es. dissipatore 240mm bianco -> AMAZON; CASE ATX -> da scegliere)
                const pr = auto ? pezzoDellaRiga(auto, r.tipo, r.ean) : null;
                const fisso = pr && !pr.auto && pr.fisso ? pr.fisso : null;
                const vago = fornitoreVago(r.fornitore);
                const automatico = pezzoAutoDelTipo(auto, r.tipo);
                const sceltaEsplicita = sceltaEsplicitaAcquisto(s.id,r,salvati);
                const nomeManuale = nomeSceltaManuale(sceltaEsplicita);
                const pianoSuperato = !!sceltaEsplicita && !pianoRispettaSceltaEsplicita(s.id,r,automatico,salvati);
                if ((nomeManuale || pianoSuperato) && !aTerra) {
                    const a = offertaSceltaSalvata(dati, r, quantita);
                    aggiungi(categoria, { sceltaSalvata:true, fornitore:r.fornitore, codice:r.ean, quantita, offerta:a,
                        ean:a?.ean, mpn:a?.mpn, prezzoListino:a?.prezzo_listino,
                        descrizione:nomeManuale || nomeAcquisto(r.ean,[a?.descrizione,salvato?.name,sceltaEsplicita.descrizione,r.nome],categoria),
                        requisito:sceltaEsplicita.descrizione, costo:a?.costo ?? r.costo ?? null, stimato:!a,
                        disponibilita:a?.disponibilita || '', pezzo }, s.nome);
                    continue;
                }
                const acquistato = salvato && salvato.price !== null && salvato.price !== undefined && salvato.price !== '';
                // Il piano usa le allocazioni reali. Una diversa referenza resta una proposta fino alla conferma mirata.
                const piano = !acquistato && !pianoSuperato ? propostaAcquisto(automatico, r, quantita) : null;
                if (piano && !aTerra) {
                    if (piano.mancante) {
                        aggiungi(categoria, { fornitore: DA_SCEGLIERE, codice: r.ean, quantita, costo: null, daDecidere: true,
                            descrizione: nomeAcquisto(r.ean,[salvato?.name,r.descrizione,r.nome,automatico?.manuale?.descrizione,automatico?.requisito],categoria),
                            requisito: piano.requisito, motivo: 'Quantità non coperta da stock libero verificato. Nessun altro fornitore è stato inventato.',
                            disponibilita: 'nessuna unità assegnata disponibile', pezzo }, s.nome);
                    } else {
                        aggiungi(categoria, { fornitore: piano.fornitore, codice: piano.codice, ean: piano.ean, mpn: piano.mpn,
                            descrizione: nomeAcquisto(piano.codice,[piano.descrizione,salvato?.name,r.descrizione,r.nome],categoria),
                            quantita: piano.quantita, costo: Number.isFinite(piano.costo) ? piano.costo : null,
                            prezzoListino: piano.prezzo_listino ?? piano.listino ?? null,
                            disponibilita: piano.disponibilita || '', daConfermare: !!piano.da_confermare,
                            daApplicare: piano.diversa, proposta: piano, offerta: piano, requisito: piano.requisito, politica: piano.politica,
                            motivo: piano.motivo || (piano.diversa ? 'Offerta allocata secondo le regole dei fornitori; distinta da confermare.' : 'Referenza della distinta confermata nel piano dei listini.'),
                            stock: { disponibile: piano.stock_libero_prima ?? piano.disponibili ?? pezziDisponibili(piano.disponibilita),
                                allocati: piano.quantita, richiesti: piano.allocazione?.pc_richiesti ?? null,
                                coperti: piano.allocazione?.pc_coperti ?? null, mancanti: piano.allocazione?.pc_mancanti ?? null },
                            pezzo }, s.nome);
                    }
                    continue;
                }
                aggiungi(categoria, { fornitore: aTerra ? 'MAGAZZINO' : (vago && fisso && fisso.fornitore ? fisso.fornitore : r.fornitore), codice: r.ean,
                    ean: (uguale && uguale.auto.ean) || (sch && sch.ean) || (/^\d{8,14}$/.test(String(r.ean || '').trim()) ? String(r.ean).trim() : ''),
                    mpn: (uguale && uguale.auto.mpn) || (sch && sch.mpn) || '',
                    descrizione: nomeAcquisto(r.ean,[(uguale && uguale.auto.descrizione),(listino && listino.descrizione),
                         (vago && fisso && fisso.descrizione),salvato?.name,r.descrizione,r.nome,pr?.manuale?.descrizione,pr?.cliente,automatico?.requisito],categoria),
                    prezzoListino: listino?.prezzo_listino ?? null, requisito: automatico?.requisito || '',
                    politica: automatico?.regola_acquisto || '', motivo: aTerra ? 'Prelievo di magazzino già registrato.' : 'Referenza salvata nella distinta; nessuna sostituzione automatica applicata.',
                    quantita, costo: r.costo != null ? r.costo : null, stimato: r.fonte === 'stima' || r.fonte === 'altro',
                    disponibilita: aTerra ? 'a terra' : (uguale && uguale.auto.disponibilita) || (listino && listino.disponibilita) || '',
                    verificaDisponibilita: disponibilitaRiga(dati, auto, { ...r, quantita }),
                    statoVisivo: statoAvvisoComponente(r,disponibilitaRiga(dati, auto, { ...r, quantita })),
                    daConfermare: !!(uguale && uguale.auto.da_confermare),
                    offerta: offertaDelPezzo(dati,r.ean,r.fornitore) || uguale?.auto || listino, pezzo }, s.nome);
            }
            for (const x of (s.confermato ? extraPagati : extraOrdine(auto, (s.righe || []).map(r => r.tipo), s.voci, salvatiFissi))) {
                if (x.personalizzata || x.costo === 0) continue;          // gia' tra le voci personalizzate o senza costo
                aggiungi(CATEGORIA_EXTRA[x.tipo] || x.tipo, { fornitore: x.fornitore || 'FUORI LISTINO', codice: '',
                    descrizione: x.descrizione || x.nome, quantita: 1, costo: x.costo,
                    pezzo: { ...identitaAcquisto(s,{tipo:`EXTRA:${x.tipo}`,ean:x.descrizione || x.nome,nome:x.descrizione || x.nome,fornitore:x.fornitore,personalizzato:true},null),
                        esclusioni: s.esclusioni || proprietaOrdine(s.id)[K_ESCLUSIONI_ACQUISTO] || {} } }, s.nome);
            }
            let indiceVoce = -1;
            for (const v of s.voci || []) {
                indiceVoce++;
                if (s.confermato) continue;
                const q = Math.max(1, parseInt(v.quantity != null ? v.quantity : v.quantita, 10) || 1);
                const prezzo = parseFloat(v.price != null ? v.price : v.prezzo);
                aggiungi(categoriaVoce(v), { fornitore: v.supplier, codice: v.ean || '', descrizione: v.value || v.name || v.ean,
                    quantita: q, costo: isNaN(prezzo) ? null : tonda(prezzo * q),
                    pezzo: { ...identitaAcquisto(s,{tipo:`PERSONALIZZATO:${v.name || ''}`,ean:v.ean || v.value || v.name,fornitore:v.supplier,nome:v.value || v.name,quantita:q,personalizzato:true},v,indiceVoce),
                        esclusioni: s.esclusioni || proprietaOrdine(s.id)[K_ESCLUSIONI_ACQUISTO] || {} } }, s.nome);
            }
        }
        if (scelteSalvate.some(({x}) => x.offerta)) {
            riservaAltreScrivanie(dati, new Set((schede || []).map(s => idUnitaAcquisto(s.id))), riserva);
        }
        for (const {categoria, x, ordine} of scelteSalvate) {
            const a = x.offerta;
            const richiestiSku = richiesti.get(chiaveStockAcquisto(x.fornitore, x.codice));
            const disponibili = a?.stock ?? pezziDisponibili(a?.disponibilita);
            x.daConfermare = !a || richiestiSku > disponibili;
            x.motivo = !a ? 'Cambio salvato. Il listino deve ancora confermare codice, prezzo e disponibilità per la bozza.' :
                x.daConfermare ? `Cambio salvato. Stock insufficiente per tutti gli ordini (${disponibili} disponibili, ${richiestiSku} richiesti).` :
                'Cambio salvato. Codice, prezzo e quantità verificati nel listino per la bozza.';
            raggruppa(categoria, x, ordine);
        }
        for (const p of bozzaAcquisti?.prodotti || []) {
            raggruppa(p.categoria, {...p, costo:p.unitario == null ? null : tonda(p.unitario * p.quantita),
                daConfermare:!p.disponibile, disponibilita:p.disponibile ? 'Disponibilità confermata a mano' : 'Disponibilità da confermare'});
        }
        const forn = Object.create(null);
        for (const nome of Object.keys(cat).sort((a, b) => posizione(a) - posizione(b) || a.localeCompare(b))) {
            const c = { nome, pezzi: 0, costo: 0, fornitori: [] };
            for (const [f, righe] of Object.entries(cat[nome])) {
                const lista = Object.values(righe).sort((a, b) => b.quantita - a.quantita || a.descrizione.localeCompare(b.descrizione));
                for (const r of lista) {
                    r.n = out.righe.length;                        // numero della riga (pulsanti «Cambia»)
                    out.righe.push(r);
                    if (r.daApplicare) out.daApplicare += r.quantita;
                    const n = pezziDisponibili(r.disponibilita);
                    if (f !== 'MAGAZZINO' && n != null && r.quantita > n) r.poco = n;
                    if (f !== 'MAGAZZINO' && /^non disponibile/i.test(r.disponibilita)) r.nonDisponibile = true;
                    if (f !== 'MAGAZZINO' && r.verificaDisponibilita) {
                        if (['assente','non_ordinabile','quantita','magazzino_insufficiente'].includes(r.verificaDisponibilita.stato)) r.nonDisponibile = true;
                        else r.daVerificare = true;
                    }
                    if (f !== 'MAGAZZINO' && rigaOrdinabile(r)) { out.pronti += r.quantita; out.prontoTotale = tonda(out.prontoTotale + r.costo); }
                }
                const pezzi = lista.reduce((t, r) => t + r.quantita, 0);
                const costo = tonda(lista.reduce((t, r) => t + r.costo, 0));
                c.fornitori.push({ nome: f, pezzi, costo, righe: lista });
                const g = forn[f] || (forn[f] = { nome: f, pezzi: 0, costo: 0, senzaCosto: 0, righe: [] });
                g.pezzi += pezzi;
                g.costo = tonda(g.costo + costo);
                for (const r of lista) {
                    g.righe.push({ categoria: nome, ...r });
                    if (r.senzaCosto) g.senzaCosto++;
                }
                if (f === 'MAGAZZINO') continue;
                c.pezzi += pezzi;
                c.costo = tonda(c.costo + costo);
            }
            // magazzino in fondo, poi i fornitori con piu' pezzi
            c.fornitori.sort((a, b) => (a.nome === 'MAGAZZINO') - (b.nome === 'MAGAZZINO') || b.pezzi - a.pezzi || a.nome.localeCompare(b.nome));
            out.categorie.push(c);
            out.pezzi += c.pezzi;
            out.totale = tonda(out.totale + c.costo);
        }
        const peso = (n) => (n === 'MAGAZZINO' ? 2 : (n === DA_SCEGLIERE ? 1 : 0));        // da scegliere e magazzino in fondo
        out.fornitori = Object.values(forn).sort((a, b) => peso(a.nome) - peso(b.nome) || b.costo - a.costo || a.nome.localeCompare(b.nome));
        out.senzaCosto = out.fornitori.filter(f => f.nome !== 'MAGAZZINO').reduce((t, f) => t + f.senzaCosto, 0);
        return out;
    }

    // Testo da incollare nell'ordine al fornitore (stesso formato del riepilogo manuale)
    function testoOrdineFornitore(f) {
        return f.righe.filter(rigaOrdinabile).map(r => `x${r.quantita} | ${r.codice || '—'} - ${r.descrizione}`).join('\n');
    }

    function testoCategoria(c) {
        return c.fornitori.filter(f => f.nome !== 'MAGAZZINO').map(f => f.righe.filter(rigaOrdinabile).map(r => `x${r.quantita} | ${f.nome} | ${r.codice || '—'} - ${r.descrizione}`).join('\n')).filter(Boolean).join('\n');
    }

    // ================================================================ ORDINI VIA EMAIL (Antonio 02/10)
    // «Un pulsante rapido che apra il nostro Outlook via Chrome (info@minimalgamers.it) che raggruppi EAN o ID o SKU di
    // ogni prodotto per fornitore (in maniera precisa e ordinata) e il quantitativo di pezzi che servono»: TIER ONE solo
    // CPU sempre al fornitore diretto. Per TIER ONE, OMEGA, ACTION e CASEKING il resto passa all'intermediario.
    // A chi scrivere sta in «contatti_ordini» del file cifrato (LISTINI accoppiamento/contatti_ordini.json),
    // non in questo repo pubblico. L'email si compone dall'ultimo riepilogo: se cambi un pezzo dal Buyer Desk, cambia anche
    // l'email. Il gestionale non manda niente: apre la bozza in Outlook e Antonio controlla e preme «Invia».
    const URL_OUTLOOK = 'https://outlook.office.com/mail/deeplink/compose';
    const MAX_URL_OUTLOOK = 7500;                          // oltre, il testo va incollato (resta negli appunti)

    function contattiOrdini(contatti) {
        const c = contatti || (stato.dati && stato.dati.contatti_ordini) || null;
        return c && Array.isArray(c.invii) ? c : null;
    }

    const contattoDelFornitore = (x, nome) => (x.fornitori || []).some(f => String(f).toUpperCase().trim() === nome);
    const contattoPerCategoria = (x, cat) => !(x.intermediario && cat === 'CPU') &&
        (!(x.solo_categorie || []).length || x.solo_categorie.includes(cat)) && !(x.escludi_categorie || []).includes(cat);

    // Righe del riepilogo divise per email: il primo invio che corrisponde (fornitore e categoria) vince
    function ordiniEmail(r, contatti) {
        const c = contattiOrdini(contatti);
        const invii = c ? c.invii.map(x => ({ ...x, gruppi: [], pezzi: 0, sospese: [], pezziSospesi: 0 })) : [];
        const senza = Object.create(null);
        for (const f of (r && r.fornitori) || []) {
            if (f.nome === 'MAGAZZINO' || f.nome === DA_SCEGLIERE) continue;
            for (const riga of righeBozzaAcquisti(f.righe, r.bozzaAcquisti)) {
                if (riga.esclusa) continue;
                const cat = riga.categoria || '';
                const x = invii.find(i => contattoDelFornitore(i, f.nome) && contattoPerCategoria(i, cat));
                if (!rigaOrdinabile(riga)) {
                    if (x) { x.sospese.push(riga); x.pezziSospesi += riga.quantita; }
                    continue;
                }
                if (!x) {
                    const z = senza[f.nome] || (senza[f.nome] = { nome: f.nome, pezzi: 0,
                        motivo: (c && c.senza_email && c.senza_email[f.nome]) || 'contatto da indicare' });
                    z.pezzi += riga.quantita;
                    continue;
                }
                let g = x.gruppi.find(y => y.nome === f.nome);
                if (!g) { g = { nome: f.nome, righe: [], pezzi: 0 }; x.gruppi.push(g); }
                g.righe.push(riga);
                g.pezzi += riga.quantita;
                x.pezzi += riga.quantita;
            }
        }
        return { contatti: c, invii: invii.filter(x => x.pezzi), incompleti: invii.filter(x => x.pezziSospesi), senza: Object.values(senza) };
    }

    function completezzaOrdine(x) {
        const sospese=(x.sospese || []).filter(r=>!r.esclusa);
        return {pronti:x.pezzi || 0, sospesi:sospese.reduce((n,r)=>n+r.quantita,0),
            confermabili:sospese.filter(propostaConfermabile), righe:sospese};
    }

    function rivediOrdineIncompleto(x) {
        const c=completezzaOrdine(x), proposte=c.confermabili.reduce((n,r)=>n+r.quantita,0);
        stile();
        return new Promise(resolve=>{
            const ov=document.createElement('div');ov.className='acc-finestra';
            const titolo = c.pronti ? 'Ordine incompleto' : 'Pezzi da verificare';
            ov.innerHTML=`<div class="acc-finestra-box" role="dialog" aria-label="${titolo}"><h3>${titolo} · ${esc(x.nome)}</h3>`+
                `<div class="acc-finestra-corpo"><p><strong>${c.pronti} ${c.pronti === 1 ? 'pezzo pronto' : 'pezzi pronti'} · ${c.sospesi} ${c.sospesi === 1 ? 'pezzo ancora escluso' : 'pezzi ancora esclusi'} dalla bozza</strong></p>`+
                (c.pronti ? '<p>Risolvi le righe qui sotto oppure prepara una bozza parziale con i soli pezzi pronti.</p>'
                    : '<p>Verifica le righe qui sotto prima di preparare una bozza.</p>')+
                c.righe.map(r=>`<p><strong>${r.quantita} × ${esc(r.descrizione || r.codice)}</strong><br>${esc(r.fornitore || '')} · ${esc(r.codice || '')}<br>`+
                    `${r.daApplicare?'Proposta da confermare nelle distinte':'Prezzo, disponibilità o quantità da verificare'}</p>`).join('')+
                '</div><div class="acc-finestra-bottoni"><button type="button" data-no>Annulla</button>'+
                (c.pronti ? `<button type="button" data-parziale>Prepara ${c.pronti} pezzi · ordine parziale</button>` : '')+
                (proposte?`<button type="button" data-rivedi>Rivedi e conferma ${proposte} ${proposte === 1 ? 'pezzo' : 'pezzi'}</button>`:'')+'</div></div>';
            document.body.appendChild(ov);
            const fine=azione=>{ov.remove();resolve(azione);};
            ov.querySelector('[data-no]').addEventListener('click',()=>fine('annulla'));
            ov.querySelector('[data-parziale]')?.addEventListener('click',()=>fine('parziale'));
            ov.querySelector('[data-rivedi]')?.addEventListener('click',()=>fine('rivedi'));
        });
    }

    function rigaEmail(r, lingua) {
        const k = chiave(r.codice);
        const cod = [r.codice ? `${lingua === 'en' ? 'code' : 'cod.'} ${r.codice}` : '', r.ean && chiave(r.ean) !== k ? `EAN ${r.ean}` : '',
            r.mpn && chiave(r.mpn) !== k && chiave(r.mpn) !== chiave(r.ean) ? `P/N ${r.mpn}` : ''].filter(Boolean).join(' · ');
        return `- ${r.quantita} x ${String(r.descrizione || r.codice || '').trim()}${cod ? ` — ${cod}` : ''}`;
    }

    // Pezzi di un fornitore, categoria per categoria (CPU, GPU, MOBO, ...) e per descrizione
    function sezioneEmail(g, lingua) {
        const cats = [];
        for (const r of g.righe) if (!cats.includes(r.categoria || '')) cats.push(r.categoria || '');
        cats.sort((a, b) => posizione(a) - posizione(b) || a.localeCompare(b));
        return cats.map(cat => {
            const righe = g.righe.filter(r => (r.categoria || '') === cat)
                .sort((a, b) => String(a.descrizione).localeCompare(String(b.descrizione)));
            return (cats.length > 1 && cat ? `${cat}\n` : '') + righe.map(r => rigaEmail(r, lingua)).join('\n');
        }).join('\n');
    }

    function condizioniEmail(x) {
        const righe = (x.gruppi || []).flatMap(g => g.righe || []);
        const noto = righe.length > 0 && righe.every(r => r.costo != null && Number.isFinite(Number(r.costo)) && Number(r.costo) >= 0);
        const totale = noto ? tonda(righe.reduce((n, r) => n + Number(r.costo), 0)) : null;
        const minimo = Number(x.minimo_ordine_eur) || 0;
        const sottoMinimo = minimo > 0 && (totale == null || totale < minimo);
        return { totale, minimo, sottoMinimo, richiesta: !!x.richiesta_quotazione || sottoMinimo };
    }

    function oggettoEmailFornitore(x, oggetto = '') {
        const referente = String(x.attenzione || '').trim();
        if (!referente) return oggetto;
        const attenzione = x.lingua === 'en' ? `Attn: ${referente}` : `All’attenzione di ${referente}`;
        return oggetto ? `${attenzione} — ${oggetto}` : attenzione;
    }

    function testoEmail(x, contatti, oggi) {
        const c = contattiOrdini(contatti) || {};
        const data = oggi || new Date().toLocaleDateString('it-IT', { timeZone: 'Europe/Rome' });
        const firma = c.firma || 'MINIMAL GAMERS S.R.L.';
        const condizioni = condizioniEmail(x);
        if (condizioni.richiesta) {
            const inglese = x.lingua === 'en';
            const minimo = condizioni.sottoMinimo
                ? (inglese ? `\nThe listed items do not yet meet the stated minimum order of EUR ${condizioni.minimo}. Please confirm whether they can be combined with other items or quoted separately.\n`
                    : `\nLe righe indicate non raggiungono ancora il minimo dichiarato di EUR ${condizioni.minimo}. Ci confermate se possono essere accorpate ad altri articoli o quotate separatamente?\n`) : '';
            return { a: (x.a || []).join('; '),
                oggetto: oggettoEmailFornitore(x, inglese ? `Availability and quotation request — Minimal Gamers — ${data}` : `Richiesta disponibilità e quotazione — Minimal Gamers — ${data}`),
                corpo: inglese
                    ? `Hello,\n\nplease confirm the current customer prices, available quantities and delivery time for:\n\n${x.gruppi.map(g => sezioneEmail(g, 'en')).join('\n')}\n${minimo}\nThis is a quotation request, not an order confirmation.\n\nThank you,\n${firma}`
                    : `Buongiorno,\n\nci confermate prezzi cliente attuali, quantità disponibili e tempi di consegna per:\n\n${x.gruppi.map(g => sezioneEmail(g)).join('\n')}\n${minimo}\nQuesta è una richiesta di quotazione, non una conferma d’ordine.\n\nGrazie,\n${firma}` };
        }
        if (x.lingua === 'en') {                           // 02/10: fornitori esteri (ACTION, OMEGA, CASEKING) in inglese
            return { a: (x.a || []).join('; '), oggetto: oggettoEmailFornitore(x, `Order Minimal Gamers — ${data}`),
                corpo: `Hello,\n\nplease find below our order:\n\n${x.gruppi.map(g => sezioneEmail(g, 'en')).join('\n')}\n\n` +
                    `Total: ${x.pezzi === 1 ? '1 pc' : `${x.pezzi} pcs`}.\n\nCould you please confirm availability and delivery time ` +
                    `and send us the proforma invoice?\n\nThank you,\n${firma}` };
        }
        const tot = `Totale: ${x.pezzi === 1 ? '1 pezzo' : `${x.pezzi} pezzi`}.`;
        const oggetto = `Ordine Minimal Gamers del ${data}` + (x.intermediario ? ` — ${x.gruppi.map(g => g.nome).join(', ')}` : '');
        const corpo = x.intermediario
            ? `Buongiorno,\n\nvi chiediamo di ordinare per nostro conto i seguenti prodotti, divisi per fornitore:\n\n` +
                x.gruppi.map(g => `${g.nome} — ${g.pezzi === 1 ? '1 pezzo' : `${g.pezzi} pezzi`}\n${sezioneEmail(g)}`).join('\n\n') +
                `\n\n${tot}\n\nCi confermate disponibilità e tempi di consegna?\n\nGrazie,\n${firma}`
            : `Buongiorno,\n\nvi inviamo il nostro ordine:\n\n${x.gruppi.map(sezioneEmail).join('\n')}\n\n${tot}\n\n` +
                `Ci confermate disponibilità e tempi di consegna?\n\nGrazie,\n${firma}`;
        return { a: (x.a || []).join('; '), oggetto: oggettoEmailFornitore(x, oggetto), corpo };
    }

    function urlOutlook(a, oggetto, corpo) {
        const base = `${URL_OUTLOOK}?to=${encodeURIComponent(a)}&subject=${encodeURIComponent(oggetto)}`;
        const pieno = `${base}&body=${encodeURIComponent(corpo)}`;
        if (pieno.length <= MAX_URL_OUTLOOK) return { url: pieno, incolla: false };
        return { url: `${base}&body=${encodeURIComponent("[Incolla qui l'elenco dei pezzi: Ctrl+V]")}`, incolla: true };
    }

    // La rubrica è consultabile anche per proposte e pezzi bloccati. Apre un messaggio vuoto.
    function htmlContattiFornitore(f, contatti, categoria, etichetta = 'Contatti commerciali') {
        if (f.nome === 'MAGAZZINO' || fornitoreVago(f.nome)) return '';
        const c = contattiOrdini(contatti);
        const rotte = (c?.invii || []).filter(x => contattoDelFornitore(x, f.nome))
            .map(x => ({ ...x, email: (x.a || []).filter(a => typeof a === 'string' && a.trim()).join('; ') }))
            .filter(x => x.email);
        const recapiti = rotte.map(x => {
            const nome = x.nome || f.nome;
            const link = urlOutlook(x.email, oggettoEmailFornitore(x), '').url;
            return `<p><strong>${esc(nome)}${x.intermediario ? ' · altro hardware' : ''}</strong><br>${esc(x.email)}` +
                `${x.da_confermare ? '<br><strong>Contatto da confermare</strong>' : ''}` +
                `${x.richiesta_quotazione ? '<br>Per richieste di quotazione' : ''}<br>` +
                `<a href="${esc(link)}" target="_blank" rel="noopener noreferrer" aria-label="Scrivi in Outlook a ${esc(nome)}">Scrivi in Outlook</a></p>`;
        });
        const mancano = f.righe.some(r => !rotte.some(x => contattoPerCategoria(x, categoria || r.categoria || '')));
        if (!rotte.length || mancano) {
            const nota = f.nome === 'AMAZON' ? 'Si compra sul sito' : c ? 'Recapito da indicare' : 'Rubrica fornitori non disponibile';
            const cpu = rotte.length && f.righe.some(r => (categoria || r.categoria) === 'CPU') &&
                !rotte.some(x => contattoPerCategoria(x, 'CPU'));
            recapiti.push(`<p>${cpu ? 'CPU · ' : ''}${nota}</p>`);
        }
        return `<details class="acc-rf-rationale"><summary>${esc(etichetta)}</summary>${recapiti.join('')}</details>`;
    }

    function htmlContattiLato(r, contatti) {
        const c = contattiOrdini(contatti);
        const scrivania = new Map(r.fornitori.map(f => [f.nome, f]));
        const altri = new Set([
            ...(c?.invii || []).flatMap(x => x.fornitori || []),
            ...Object.keys(c?.senza_email || {}),
        ].map(nome => String(nome).trim().toUpperCase()).filter(nome => !scrivania.has(nome)));
        const disegna = (nome, f = {nome, righe: []}) => htmlContattiFornitore(f, c, null, nome);
        const voci = [...scrivania].sort(([a], [b]) => a.localeCompare(b, 'it')).map(([nome, f]) => disegna(nome, f)).join('');
        const fuori = [...altri].sort((a, b) => a.localeCompare(b, 'it')).map(nome => disegna(nome)).join('');
        if (!voci && !fuori) return '';
        return `<section class="acc-rf-sidebar-contacts" aria-label="Contatti commerciali">` +
            '<div class="acc-nota" style="margin-top:12px"><strong>Contatti commerciali</strong><br>Disponibili anche per i pezzi in proposta.</div>' +
            voci + (fuori ? `<details class="acc-rf-rationale"><summary>Altri fornitori</summary>${fuori}</details>` : '') + '</section>';
    }

    // Avvisi da vedere prima di ordinare: pezzi non allineati alle schede, pochi pezzi, contatto da confermare
    function avvisiEmail(x, r) {
        const out = [];
        const condizioni = condizioniEmail(x);
        if (condizioni.minimo) out.push(`Minimo fornitore: ${eur(condizioni.minimo)}${x.minimo_negoziabile ? ' (negoziabile)' : ''}. Totale netto righe: ${condizioni.totale == null ? 'da verificare' : eur(condizioni.totale)}.`);
        if (condizioni.sottoMinimo) out.push('Minimo non raggiunto: viene preparata una richiesta di quotazione, non una conferma d’ordine.');
        else if (condizioni.richiesta) out.push('Bozza di richiesta disponibilità e quotazione al referente commerciale; non è una conferma d’ordine.');
        if (x.da_confermare) out.push(`Contatto da confermare: ${(x.a || []).join(', ')}`);
        const diversi = r?.daApplicare || r?.cambi || 0;
        if (diversi) out.push(`${diversi === 1 ? '1 pezzo è diverso' : `${diversi} pezzi sono diversi`} dalle schede: le proposte non confermate ` +
            `sono escluse da questa bozza. Usa «Applica proposta alle schede» sulle righe che vuoi ordinare.`);
        for (const g of x.gruppi) for (const riga of g.righe) {
            if (riga.nonDisponibile) out.push(`${g.nome} ${riga.codice}: oggi non disponibile`);
            else if (riga.poco != null) out.push(`${g.nome} ${riga.codice}: ne ha solo ${riga.poco} su ${riga.quantita}`);
            if (riga.daConfermare) out.push(`${g.nome} ${riga.codice}: disponibilità da confermare`);
        }
        return out;
    }

    function htmlEmailOrdini(r, contatti, fase, vista) {
        const em = ordiniEmail(r, contatti);
        if (!em.contatti) return '';
        const canali = fase === 'pronti' ? em.invii : fase === 'verifica' ? em.incompleti :
            [...em.invii,...em.incompleti.filter(x=>!em.invii.includes(x))];
        const senza = fase === 'verifica' ? [] : em.senza;
        if (!canali.length && !senza.length) return '';
        return `<details class="acc-rf-email"${!fase || window.matchMedia?.('(min-width: 761px)').matches ? ' open' : ''}><summary>Ordini via email</summary>` +
            canali.map(x => `<div class="acc-rf-email-row"><button type="button" class="acc-rf-copia" data-rf-email="${esc(x.id)}" title="${esc((x.a || []).join(', '))}">` +
                `✉️ ${x.pezziSospesi?'Rivedi ordine · ':condizioniEmail(x).richiesta ? 'Richiesta · ' : ''}${esc(x.nome)} · ${x.pezzi} pronti`+
                `${x.pezziSospesi?` · ${x.pezziSospesi} da risolvere`:''}${x.intermediario && x.gruppi.length ? ` <small>(${esc(x.gruppi.map(g => g.nome).join(', '))})</small>` : ''}` +
                `${x.da_confermare ? ' <small>· contatto da confermare</small>' : ''}</button>` +
                ((!fase || vista === 'categorie' || x.intermediario || x.solo_categorie?.length) && pezziPerRegistrazione(x).length
                    ? `<button type="button" class="acc-rf-azione" data-rf-registra="${esc(x.id)}" aria-label="Registra acquisto da ${esc(x.nome)}">Registra acquisto</button>` : '') +
                '</div>').join('') +
            (senza.length ? `<div class="acc-nota">Senza email: ${senza.map(z => `${esc(z.nome)} ${z.pezzi} pz (${esc(z.motivo)})`).join(' · ')}</div>` : '') +
            `</details>`;
    }

    async function apriEmailOrdine(id, r, {parziale=false}={}) {
        const em = ordiniEmail(r);
        const x = em.invii.find(i => i.id === id) || em.incompleti.find(i=>i.id===id);
        if (!x) return avvisa('Niente da ordinare per questo contatto', 'warning');
        if (salvataggioAcquisti) throw new Error('Attendi il salvataggio degli acquisti');
        if (x.pezziSospesi && !parziale) {
            const scelta=await rivediOrdineIncompleto(x);
            if (scelta==='annulla') return;
            if (scelta==='rivedi') {
                const esito=await confermaProposteFornitore({nome:x.nome,righe:completezzaOrdine(x).righe});
                if (!esito || esito.falliti?.length) return;
                return apriEmailOrdine(id,riepilogo.ultimo || r);
            }
            return apriEmailOrdine(id,r,{parziale:true});
        }
        if (!x.pezzi) return avvisa('Nessuna riga pronta: risolvi i pezzi indicati prima di preparare la bozza','warning');
        const token=riepilogo.token, navigation=window.MGNavigation?.current();
        if (typeof loadProcessedOrdersFromDB === 'function') {
            const ordini=await loadProcessedOrdersFromDB();
            if (token!==riepilogo.token || navigation!==undefined && !window.MGNavigation.valid(navigation)) return;
            if (pezziPerRegistrazione(x).some(p=>!pezzoAncoraDaOrdinare(p,ordini))) {
                await renderRiepilogoAuto();
                throw new Error('La lista acquisti è cambiata: apri la bozza aggiornata');
            }
        }
        stile();
        const t = testoEmail(x, em.contatti);
        if (x.pezziSospesi) {
            const inglese=x.lingua==='en';
            t.oggetto=(inglese?'PARTIAL ORDER — ':'ORDINE PARZIALE — ')+t.oggetto;
            t.corpo=(inglese?`PARTIAL ORDER: only the ${x.pezzi} listed items are requested.\n\n`:
                `ORDINE PARZIALE: vengono richiesti esclusivamente i ${x.pezzi} pezzi elencati.\n\n`)+t.corpo;
        }
        const avvisi = avvisiEmail(x, r);
        const ov = document.createElement('div');
        ov.className = 'acc-finestra';
        ov.innerHTML = `<div class="acc-finestra-box"><h3>✉️ ${condizioniEmail(x).richiesta ? 'Richiesta di quotazione' : 'Bozza ordine'} · ${esc(x.nome)} · ${x.pezzi} pz</h3><div class="acc-finestra-corpo">` +
            (avvisi.length ? `<div class="acc-rf-avviso">${avvisi.map(esc).join('<br>')}</div>` : '') +
            `<label class="acc-nota">A</label><input data-em-a type="text" style="width:100%;box-sizing:border-box;margin:2px 0 8px;padding:6px;border-radius:6px;border:1px solid rgba(255,255,255,.3);background:rgba(0,0,0,.3);color:#fff">` +
            `<label class="acc-nota">Oggetto</label><input data-em-oggetto type="text" style="width:100%;box-sizing:border-box;margin:2px 0 8px;padding:6px;border-radius:6px;border:1px solid rgba(255,255,255,.3);background:rgba(0,0,0,.3);color:#fff">` +
            `<label class="acc-nota">Testo (modificabile)</label><textarea data-em-corpo style="width:100%;box-sizing:border-box;min-height:46vh;margin-top:2px;padding:8px;border-radius:6px;border:1px solid rgba(255,255,255,.3);background:rgba(0,0,0,.3);color:#fff;font-family:monospace;font-size:.85em"></textarea>` +
            `</div><div class="acc-finestra-bottoni"><button type="button" data-no>Annulla</button><button type="button" data-copia-em>📋 Copia testo</button>` +
            `<button type="button" data-si>✉️ Apri in Outlook${x.pezziSospesi?' · ordine PARZIALE':''}</button></div></div>`;
        document.body.appendChild(ov);
        ov.querySelector('[data-em-a]').value = t.a;
        ov.querySelector('[data-em-oggetto]').value = t.oggetto;
        ov.querySelector('[data-em-corpo]').value = t.corpo;
        const valori = () => ({ a: ov.querySelector('[data-em-a]').value.trim(), oggetto: ov.querySelector('[data-em-oggetto]').value,
            corpo: ov.querySelector('[data-em-corpo]').value });
        ov.querySelector('[data-no]').addEventListener('click', () => ov.remove());
        const scadenza = () => x.gruppi.some(g => g.righe.some(r => motivoScadenzaOfferta(r.proposta) || (r.scadenze || []).some(a => motivoScadenzaOfferta(a))));
        ov.querySelector('[data-copia-em]').addEventListener('click', () => {
            if (scadenza()) return avvisa('Quotazione scaduta: chiudi e aggiorna il riepilogo prima di ordinare.','error');
            copia(valori().corpo);
        });
        ov.querySelector('[data-si]').addEventListener('click', () => {
            if (scadenza()) return avvisa('Quotazione scaduta: chiudi e aggiorna il riepilogo prima di ordinare.','error');
            const v = valori();
            try { navigator.clipboard.writeText(v.corpo); } catch (e) { /* appunti non disponibili */ }
            const u = urlOutlook(v.a, v.oggetto, v.corpo);
            const w = window.open(u.url, '_blank');
            if (!w) return avvisa('Il browser ha bloccato la finestra di Outlook: consenti i pop-up per il gestionale.', 'warning');
            avvisa(u.incolla ? 'Testo lungo: nella bozza di Outlook incolla l\'elenco con Ctrl+V (è negli appunti)'
                : 'Bozza aperta in Outlook (il testo è anche negli appunti): controlla e premi Invia', u.incolla ? 'warning' : 'success');
            ov.remove();
        });
    }

    // Presentation only: operational rows retain their readiness, allocation and exact PC identities.
    function raggruppaReferenzeAcquisto(righe, categoria = '') {
        const gruppi = new Map();
        for (const r of righe || []) {
            const cat = r.categoria || categoria;
            const codice = String(r.codice || '').trim();
            const k = !r.idManuale && codice && r.fornitore !== DA_SCEGLIERE && !fornitoreVago(r.fornitore) ? JSON.stringify([r.fornitore,cat,codice]) : r;
            if (!gruppi.has(k)) gruppi.set(k,[]);
            gruppi.get(k).push(r);
        }
        return [...gruppi.values()].map(v => {
            if (v.length === 1) return v[0];
            const unici = campo => [...new Set(v.flatMap(r=>r[campo] || []))];
            const pezzi = [...new Map(v.flatMap(r=>r.pezzi || []).map(p=>[p.chiaveAcquisto || JSON.stringify([p.id,p.tipo,p.ean,p.fornitore,p.componentId]),p])).values()];
            return {...v[0],vistaRighe:v,quantita:v.reduce((s,r)=>s+r.quantita,0),costo:tonda(v.reduce((s,r)=>s+r.costo,0)),
                senzaCosto:v.some(r=>r.senzaCosto),stimato:v.some(r=>r.stimato),ordini:unici('ordini'),pezzi,
                listini:unici('listini'),requisiti:unici('requisiti'),politiche:unici('politiche'),motivi:unici('motivi'),
                stock:v.flatMap(r=>r.stock || []),proposta:null,daApplicare:v.some(r=>r.daApplicare),
                nonDisponibile:false,daVerificare:false,daDecidere:false,poco:null,verificaDisponibilita:null,statoVisivo:null,disponibilita:''};
        });
    }

    function bersaglioReferenzaVista(riepilogo, indici) {
        const ns = String(indici).split(',').map(x=>/^\d+$/.test(x)?Number(x):NaN);
        if (!ns.length || ns.some(n=>!Number.isSafeInteger(n)) || new Set(ns).size !== ns.length) return null;
        const visuali = (riepilogo.fornitori || []).flatMap(f=>f.righe || []);
        const righe = ns.map(n=>visuali.find(r=>r.n===n) || riepilogo.righe.find(r=>r.n===n));
        if (righe.some(r=>!r)) return null;
        const gruppi = raggruppaReferenzeAcquisto(righe);
        return gruppi.length === 1 ? gruppi[0] : null;
    }

    const chiaveBozzaScrivania = foglio => `mg_bozza_acquisti_e${foglio}`;
    const leggiBozzaAcquisti = foglio => leggiLS(chiaveBozzaScrivania(foglio), {quantita:{}, prodotti:[]});
    const interoBozza = n => Number.isSafeInteger(n) && n >= 0;

    function chiaveQuantitaBozza(r) {
        return JSON.stringify([r.fornitore, r.categoria, r.codice, r.quantita, [...(r.ordini || [])].sort(),
            (r.pezzi || []).map(p=>JSON.stringify([p.id,p.componentId,p.quantita])).sort()]);
    }

    function limiteQuantitaBozza(r) {
        const membri = r.vistaRighe || [r];
        const numeri = membri.flatMap(x=>[pezziDisponibili(x.disponibilita), ...(x.stock || []).map(s=>s.disponibile)])
            .filter(interoBozza);
        return numeri.length ? Math.max(r.quantita, Math.min(...numeri)) : r.quantita;
    }

    function modificaBozzaDellaRiga(r, bozza) {
        if (r.idManuale || !r.codice || fornitoreVago(r.fornitore) || r.fornitore === 'MAGAZZINO' ||
            !(r.vistaRighe || [r]).every(rigaOrdinabile)) return null;
        const chiave = chiaveQuantitaBozza(r);
        const scelta = bozza?.quantita?.[chiave];
        if (!interoBozza(scelta) || scelta === r.quantita) return null;
        const limite = limiteQuantitaBozza(r);
        const prezzi = (r.vistaRighe || [r]).flatMap(x=>x.costiVista || [{quantita:x.quantita,unitario:x.costo/x.quantita}]);
        let residuo = scelta, costo = 0;
        for (const p of prezzi) {
            const q = Math.min(residuo,p.quantita);
            costo += q*p.unitario;
            residuo -= q;
        }
        if (residuo) costo += residuo * Math.max(...prezzi.map(p=>p.unitario));
        return {quantita:scelta, costo:tonda(costo), limite, daVerificare:scelta>limite};
    }

    function righeBozzaAcquisti(righe = [], bozza) {
        if (!Object.keys(bozza?.quantita || {}).length) return righe;
        const pronte = raggruppaReferenzeAcquisto(righe.filter(rigaOrdinabile));
        return righe.filter(r=>!rigaOrdinabile(r)).concat(pronte.flatMap(r=>{
            const m = modificaBozzaDellaRiga(r,bozza);
            if (!m) return r.vistaRighe || [r];
            if (!m.quantita) return [];
            return [{...r, ...m, quantitaFabbisogno:r.quantita}];
        }));
    }

    const COLORI_LT360_VISION = new Map([
        ['R-LT360VISION-BKAMMC-G-1', 'BLACK'], ['6933412730156', 'BLACK'],
        ['R-LT360VISION-WHAMMC-G-1', 'WHITE'], ['6933412730163', 'WHITE'],
        ['ABACO|DPLT360VISIONARGB', 'BLACK'], ['ACTION|CHLDECZEW0051', 'BLACK']
    ]);

    function descrizioneDissipatoreAcquisti(r) {
        const M = window.MontaggioExport;
        if (r.categoria !== 'COOLER' || !r.descrizione || !M) return r.descrizione;
        const mpnNelNome = r.descrizione.match(/\bR-LT360VISION-(?:BK|WH)AMMC-G-1\b/i)?.[0];
        const riferimenti = [r.mpn, r.ean, r.codice, mpnNelNome, `${r.fornitore}|${r.codice}`];
        const verificati = riferimenti.map(x => COLORI_LT360_VISION.get(String(x || '').trim().toUpperCase())).filter(Boolean);
        if (!verificati.length) return r.descrizione;
        const coloreNelNome = M.colore(r.descrizione);
        const colori = new Set(coloreNelNome ? [...verificati, coloreNelNome] : verificati);
        if (colori.size > 1) return `${r.descrizione} — colore da verificare`;
        return coloreNelNome ? r.descrizione : `${r.descrizione} — ${M.nomeColore(verificati[0])}`;
    }

    function htmlRigaDaOrdinare(r, colore, magazzino, categoria, compatta = false, bozza) {
        const membri = r.vistaRighe || [r], aggregata = membri.length > 1;
        const indici = membri.map(x=>x.n).join(',');
        const statoRiga = x => rigaOrdinabile(x) ? 'Pronti per la copia' : propostaConfermabile(x) ? 'Da confermare nelle distinte' : 'Bloccati: da verificare';
        const pronti = membri.filter(rigaOrdinabile).reduce((s,x)=>s+x.quantita,0);
        const pendenti = membri.filter(propostaConfermabile).reduce((s,x)=>s+x.quantita,0);
        const bloccati = r.quantita-pronti-pendenti;
        const disp = r.disponibilita ? `${r.disponibilita}${r.daConfermare && !/confermare/i.test(r.disponibilita) ? ' · da confermare' : ''}` : '';
        const scelta = modificaBozzaDellaRiga(r,bozza);
        const costo = r.senzaCosto && !r.costo ? 'costo —' : `${r.stimato ? '≈ ' : ''}${eur(scelta?.costo ?? r.costo)}${r.senzaCosto ? ' +' : ''}`;
        const nomeRiga = descrizioneDissipatoreAcquisti(r);
        const badgeQuantita = `class="supplier-item-quantity" style="background:${colore};box-shadow:0 2px 8px ${colore}40"`;
        const numero = scelta?.quantita ?? r.quantita;
        const cambiaQuantita = compatta && !magazzino && (r.idManuale || (r.codice && !fornitoreVago(r.fornitore) && membri.every(rigaOrdinabile)));
        const quantita = cambiaQuantita
            ? `<button type="button" ${badgeQuantita} data-rf-quantita="${indici}" aria-label="Modifica quantità di ${esc(nomeRiga)}" title="Modifica quantità">x${numero} ✎</button>`
            : `<span ${badgeQuantita}>x${numero}</span>`;
        const traccia = x => x.costiVista || [{quantita:x.quantita,unitario:!x.senzaCosto&&x.quantita>0?tonda(x.costo/x.quantita):null,stimato:x.stimato}];
        const prezzi = [...new Set(membri.flatMap(traccia).filter(x=>Number.isFinite(x.unitario)).map(x=>x.unitario))].sort((a,b)=>a-b);
        const unitario = prezzi.length ? prezzi.map(eur).join(' / ')+(r.senzaCosto?' · alcuni costi mancanti':'') : '—';
        const dettaglioCosto = x => {
            const valori = new Map();
            for(const p of traccia(x)){
                const k=JSON.stringify([p.unitario,!!p.stimato]);
                const precedente=valori.get(k);valori.set(k,{...p,quantita:p.quantita+(precedente?.quantita||0)});
            }
            return [...valori.values()].map(p=>p.unitario==null?`${p.quantita} ${p.quantita===1?'pezzo':'pezzi'} senza costo`:`${p.quantita} × ${p.stimato?'≈ ':''}${eur(p.unitario)}`).join(' + ');
        };
        const modificabili = (r.pezzi || []).filter(p => !p.personalizzato);
        const incompatibili = [...new Set(membri.map(x => x.categoriaIncoerente).filter(Boolean))];
        const proposte = membri.filter(x=>x.daApplicare).map(x=>`<button type="button" class="acc-rf-azione acc-rf-apply" data-rf-applica="${x.n}"${propostaConfermabile(x)?'':' disabled title="Verifica prima disponibilità e costo della proposta"'}>✓ Applica proposta alle schede${aggregata?` (${x.quantita} ${x.quantita===1?'pezzo':'pezzi'})`:''}</button>`).join('');
        const cambia = modificabili.length && !magazzino
            ? `<button type="button" class="acc-rf-azione" ${aggregata?`data-rf-cambia-gruppo="${indici}"`:`data-rf-cambia="${r.n}"`} title="Apri il Buyer Desk. La sostituzione si salva nelle distinte dei PC selezionati dopo la conferma.">🔁 ${compatta?'Cambia fornitore':'Cambia dal Buyer Desk'}</button>`
            : '';
        const altreAzioni = [
            !magazzino && modificabili.some(p=>p.componentId != null) ? `<button type="button" class="acc-rf-azione" data-rf-modifica-prodotto="${indici}">Modifica prodotto</button>` : '',
            r.link ? `<a class="acc-rf-azione" href="${esc(r.link.url)}" target="_blank" rel="noopener" title="${esc(r.link.url)}">🛒 ${esc(r.link.testo)}</a>` : '',
            r.idManuale ? `<button type="button" class="acc-rf-azione" data-rf-rimuovi-manuale="${esc(r.idManuale)}">Rimuovi dalla bozza</button>` : '',
            r.pezzi?.length && !magazzino ? `<button type="button" class="acc-rf-azione acc-rf-trash" ${aggregata?`data-rf-escludi-gruppo="${indici}"`:`data-rf-escludi="${r.n}"`} title="Esclude questi ${r.quantita} pezzi solo dagli acquisti. La distinta di montaggio resta invariata.">🗑 Escludi dagli acquisti</button>` : ''
        ].filter(Boolean).join('');
        const azioni = proposte + cambia + (compatta && altreAzioni
            ? `<details class="acc-rf-menu"><summary>Altre azioni</summary><div class="acc-rf-azioni">${altreAzioni}</div></details>`
            : altreAzioni);
        const info = r.statoVisivo?.livello === 'info' && !r.nonDisponibile && r.poco == null;
        const specifiche = [...(r.requisiti || []), ...(r.politiche || []), ...(r.motivi || [])].filter(Boolean);
        const quantitaStock = (r.stock || []).map(x => x.disponibile).filter(x => Number.isFinite(x));
        const stock = r.stock?.length ? (quantitaStock.length ? `Stock libero: ${Math.max(...quantitaStock)} pezzi (prima delle assegnazioni${aggregata?', stessa referenza: valori non sommati':''})` : 'Stock libero non quantificato') : '';
        const ordini = r.ordini || [];
        const nota = `<div class="acc-nota">${esc(ordini.join(' '))}${disp ? `${ordini.length ? ' · ' : ''}${esc(disp)}` : ''}</div>`;
        const dettaglioListino = r.listini?.length ? `Listino originale fornitore: ${r.listini.map(eur).join(' / ')}` : '';
        const motivi = specifiche.map(x => `<p>${esc(x)}</p>`).join('');
        const notaStock = stock ? `<div class="acc-rf-stock">${esc(stock)} · assegnati a questa riga: ${r.quantita}</div>` : '';
        const etichettaOrdini = ordini.length > 2 ? `${ordini.length} ordini` : ordini.join(', ');
        const dettagli = compatta && (ordini.length || disp || dettaglioListino || motivi || stock) ?
            `<details class="acc-rf-rationale acc-rf-dettagli"><summary>Dettagli${etichettaOrdini ? ' · ' + esc(etichettaOrdini) : ''}</summary>${nota}` +
            (dettaglioListino ? `<p>${dettaglioListino}</p>` : '') + notaStock + motivi + '</details>' : '';
        return `<div class="supplier-item${aggregata?' acc-rf-reference-group':''}${r.daApplicare ? ' acc-rf-pending' : ''}${!magazzino && info && !incompatibili.length ? ' acc-rf-informativo' : !magazzino && (incompatibili.length || r.nonDisponibile || r.daVerificare || r.poco != null || r.daDecidere) ? ' acc-rf-indisponibile' : ''}">` +
            '<div class="supplier-item-header">' + quantita +
            (categoria ? `<span class="acc-rf-cat">${esc(categoria)}</span>` : '') +
            `<span class="acc-cod acc-rf-code" data-copia="${esc(r.codice)}" title="Copia il codice">${esc(r.codice || '—')}</span>` +
            `<span class="acc-rf-costo">${magazzino ? '' : `${costo}<small>totale riga</small>`}</span></div>` +
            `<div class="supplier-item-name">${esc(nomeRiga)}</div>` +
            (r.idManuale ? '<div class="acc-nota">Prodotto aggiunto a mano · solo in bozza</div>' : '') +
            (scelta ? `<div class="acc-nota">Fabbisogno ${r.quantita} pz · ${numero < r.quantita ? `${r.quantita-numero} da coprire` : `${numero-r.quantita} extra`}</div>` : '') +
            (scelta?.daVerificare ? `<div class="acc-rf-avviso">Quantità in bozza oltre lo stock verificato. Riduci a ${scelta.limite} per includerla nell’ordine.</div>` : '') +
            (!magazzino ? `<div class="acc-rf-unit">${prezzi.length>1?'Prezzi netti unitari':'Acquisto netto unitario'}: <b>${unitario}</b>` +
                (!compatta && dettaglioListino ? ` · ${dettaglioListino}` : '') + `</div>` : '') +
            (compatta ? '' : nota) +
            (aggregata ? `<div class="acc-rf-state-summary"><span>${pronti} ${pronti===1?'pronto':'pronti'} per la copia</span><span>${pendenti} da confermare</span>${bloccati?`<span>${bloccati} bloccati</span>`:''}</div>` : '') +
            (aggregata || prezzi.length>1 || r.senzaCosto ? `<details class="acc-rf-state-detail"><summary>Dettaglio stati e costi</summary>` + membri.map(x=>`<div><b>${x.quantita} × ${esc(statoRiga(x))}</b> · ${x.senzaCosto&&!x.costo?'Costo non disponibile':`${x.stimato?'≈ ':''}${eur(x.costo)}${x.senzaCosto?' + costo mancante':''}`}` +
                    ` · ${dettaglioCosto(x)}<small>${esc((x.ordini || []).join(' '))}</small>` +
                    `${x.poco!=null?`<p>Stock verificato ${x.poco} / richiesti ${x.quantita}: quantità bloccata.</p>`:''}` +
                    `${x.verificaDisponibilita?`<p>${esc(x.statoVisivo?.testo || x.verificaDisponibilita.testo)}</p>`:x.nonDisponibile?'<p>Non disponibile da questo fornitore.</p>':''}` +
                    `${x.disponibilita?`<p>${esc(x.disponibilita)}</p>`:''}${x.daConfermare?'<p>Disponibilità da confermare.</p>':''}` +
                    `${motivoScadenzaOfferta(x.proposta)?`<p>${esc(motivoScadenzaOfferta(x.proposta))}</p>`:''}</div>`).join('') + '</details>' : '') +
            (compatta ? '' : notaStock + (motivi ? `<details class="acc-rf-rationale"><summary>Perché questo pezzo</summary>${motivi}</details>` : '')) +
            (r.daApplicare ? `<div class="acc-rf-split">${compatta
                ? (pendenti ? 'Proposta disponibile. Applicala alle schede per far passare i pezzi tra quelli pronti.' : 'Proposta bloccata. Verifica disponibilità e costo.')
                : `${aggregata?`${pendenti} pezzi da confermare nelle distinte${bloccati?' · verifica anche le quantità bloccate':''}`:`Proposta per ${r.pezzi.length} PC: da confermare nelle distinte`}. ${aggregata?'Le proposte non confermate sono escluse':'Esclusa'} da copia e bozze d’ordine fino alla conferma.`}</div>` : '') +
            (r.daDecidere ? `<div class="acc-rf-avviso">Quantità ancora da coprire: ${r.quantita}. Non inclusa nelle bozze d’ordine.</div>` : '') +
            incompatibili.map(m => `<div class="acc-rf-avviso">⚠ ${esc(m)} Riga esclusa da copia e bozze d’ordine.</div>`).join('') +
            (r.poco != null ? `<div class="acc-rf-avviso">${compatta
                ? `${r.poco} disponibili su ${r.quantita} richiesti. ${cambia ? 'Cambia fornitore per coprire i pezzi mancanti.' : 'Aggiorna il riepilogo per verificare lo stock.'}`
                : `Stock verificato ${r.poco} / richiesti ${r.quantita}: riga bloccata. Ricalcola per vedere le altre assegnazioni disponibili.`}</div>` : '') +
            (compatta && r.poco != null ? '' : r.verificaDisponibilita ? `<div class="acc-rf-avviso">${info ? 'ℹ' : '⚠'} ${esc(r.statoVisivo?.testo || r.verificaDisponibilita.testo)}</div>` :
                r.nonDisponibile ? `<div class="acc-rf-avviso">⚠ oggi non disponibile da questo fornitore</div>` : '') +
            (compatta && r.daConfermare && !r.verificaDisponibilita && r.poco == null && disp
                ? `<div class="acc-rf-avviso">${esc(disp)}</div>` : '') +
            (azioni ? `<div class="acc-rf-azioni">${azioni}</div>` : '') + dettagli + `</div>`;
    }

    function htmlEsclusioniAcquisto(r) {
        if (!r.esclusioni?.length) return '';
        return `<details class="acc-rf-excluded"><summary>Esclusi solo dagli acquisti (${r.esclusioni.reduce((n,x) => n+x.quantita,0)} pezzi)</summary>` +
            `<p>Restano nella distinta di montaggio. Nessun acquisto o prelievo di magazzino è stato registrato.</p>` +
            r.esclusioni.map((x,i) => `<div><b>${esc(x.ordini.join(' '))} · ${esc(x.categoria)}</b> x${x.quantita} ${esc(x.descrizione || x.codice)}` +
                `<button type="button" class="acc-rf-azione acc-rf-undo" data-rf-ripristina="${i}">↩ Reincludi negli acquisti</button></div>`).join('') + `</details>`;
    }

    function htmlApplicaProposteFornitore(f) {
        const quantita = f.righe.filter(propostaConfermabile).reduce((n, r) => n + r.quantita, 0);
        return quantita ? `<button type="button" class="acc-rf-copia" data-rf-applica-fornitore="${esc(f.nome)}">✓ Rivedi e applica le proposte (${quantita} pz)</button>` : '';
    }

    function fornitoriConStorico(r) {
        const perNome = new Map(r.fornitori.map(f => [f.nome, {...f, registrati:[], quantitaRegistrata:0}]));
        (r.registrati || []).forEach((p, indice) => {
            const nome = String(p.fornitore || '').trim().toUpperCase();
            if (!nome) return;
            if (!perNome.has(nome)) perNome.set(nome, {nome, righe:[], pezzi:0, costo:0, registrati:[], quantitaRegistrata:0});
            const fornitore = perNome.get(nome);
            fornitore.registrati.push({p, indice});
            fornitore.quantitaRegistrata += p.quantita;
        });
        return [...perNome.values()];
    }

    function htmlRegistratiFornitore(registrati, stato, etichetta) {
        const righe = registrati.filter(({p}) => p.registrato.stato === stato);
        if (!righe.length) return '';
        const totale = righe.reduce((n, {p}) => n + p.quantita, 0);
        return `<section class="acc-rf-registrati"><h3 class="acc-rf-stato-titolo">${etichetta} · ${totale} pz</h3>` +
            righe.map(({p, indice}) => htmlAcquistoRegistrato(p, indice)).join('') + '</section>';
    }

    // Vista «fornitore per fornitore» (Antonio 01/10: «per poter fare gli ordini rapidamente in fornitura»)
    function htmlFornitoriDaOrdinare(r, solo, contatti) {
        const lista = fornitoriConStorico(r).filter(f => !solo || f.nome === solo);
        if (!lista.length) return htmlCategorieDaOrdinare(r, contatti);
        return lista.map(f => {
            const col = COLORI[f.nome] || '#95a5a6';
            const mag = f.nome === 'MAGAZZINO';
            return `<div class="supplier-card"><div class="supplier-header" style="background:${col}"><span>${esc(f.nome)}</span>` +
                `<span class="supplier-count">${f.pezzi} pz${mag ? ' a terra' : (f.costo ? ' · ' + eur(f.costo) : '')}${f.quantitaRegistrata ? ' · ' + f.quantitaRegistrata + ' registrati' : ''}</span></div><div class="supplier-items-list">` +
                (mag ? '<div class="acc-nota">Già a terra: non si ordinano.</div>' : '') +
                (f.nome === DA_SCEGLIERE ? '<div class="acc-nota">Pezzi fuori dai listini: si scelgono col budget scritto sotto (link Amazon per trovarli in fretta).</div>' : '') +
                htmlContattiFornitore(f, contatti) +
                htmlApplicaProposteFornitore(f) +
                (pezziDaRegistrareFornitore(f, contatti).length
                    ? `<button type="button" class="acc-rf-copia" data-rf-registra-fornitore="${esc(f.nome)}">✓ Registra acquisto</button>`
                    : '') +
                (f.quantitaRegistrata && f.pezzi ? '<h3 class="acc-rf-stato-titolo">Da ordinare</h3>' : '') +
                (!f.pezzi ? '<p class="acc-nota">Nessun pezzo da ordinare.</p>' : '') +
                raggruppaReferenzeAcquisto(f.righe).map(x => htmlRigaDaOrdinare(x, col, mag, x.categoria)).join('') +
                htmlRegistratiFornitore(f.registrati, 'ordinato', 'Ordinati, da pagare') +
                htmlRegistratiFornitore(f.registrati, 'pagato', 'Acquistati e pagati') +
                `</div><div class="supplier-card-footer">${mag || !f.pezzi ? '' : `<button type="button" class="acc-rf-copia" data-rf-forn="${esc(f.nome)}"${f.righe.some(rigaOrdinabile) ? '' : ' disabled title="Nessuna riga pronta: conferma le proposte e verifica la disponibilità"'}>📋 ${f.nome === DA_SCEGLIERE ? 'Copia elenco' : `Copia ordine ${esc(f.nome)}`}</button>`}</div></div>`;
        }).join('');
    }

    function htmlCategorieDaOrdinare(r, contatti) {
        if (!r.categorie.length) {
            return `<div class="suppliers-empty-state"><h2>📦 Niente da ordinare</h2><p>${r.esclusi.length
                ? 'I PC di questa scrivania hanno già l\'acquisto dei pezzi confermato.' : r.esclusioni?.length ? 'Le voci sono escluse solo dagli acquisti: puoi reincluderle dal riepilogo a lato.' : 'Nessun pezzo nelle schede di questa scrivania.'}</p></div>`;
        }
        return r.categorie.map(c => {
            const col = COLORI_CATEGORIA[c.nome] || '#95a5a6';
            return `<div class="supplier-card"><div class="supplier-header" style="background:${col}"><span>${esc(c.nome)}</span>` +
                `<span class="supplier-count">${c.pezzi} pz${c.costo ? ' · ' + eur(c.costo) : ''}</span></div><div class="supplier-items-list">` +
                c.fornitori.map(f => `<div class="acc-rf-forn">${badgeFornitore(f.nome)} <small>${f.pezzi} pz` +
                    `${f.nome === 'MAGAZZINO' ? ' · già a terra, non si ordinano' : (f.costo ? ' · ' + eur(f.costo) : '')}</small></div>` +
                    htmlContattiFornitore(f, contatti, c.nome) +
                    raggruppaReferenzeAcquisto(f.righe,c.nome).map(x => htmlRigaDaOrdinare(x, col, f.nome === 'MAGAZZINO')).join('')).join('') +
                `</div><div class="supplier-card-footer"><button type="button" class="acc-rf-copia" data-rf-cat="${esc(c.nome)}"${c.fornitori.some(f => f.righe.some(rigaOrdinabile)) ? '' : ' disabled title="Nessuna riga pronta: conferma le proposte e verifica la disponibilità"'}>📋 Copia ${esc(c.nome)}</button></div></div>`;
        }).join('');
    }

    function htmlLatoDaOrdinare(r, n, quando, vista, solo, contatti) {
        const v = vista === 'fornitori' ? 'fornitori' : 'categorie';
        return htmlStatoConfermaProposte() + `<div class="acc-rf-tot"><small>Scrivania E${n} · Piano acquisti · netto IVA esclusa${quando ? ` · listini delle ${esc(quando)}` : ''}</small>` +
            `<b>${eur(r.totale)}</b><small>${r.pezzi === 1 ? '1 pezzo' : `${r.pezzi} pezzi`} per ${r.pc === 1 ? '1 PC' : `${r.pc} PC`}` +
            `${r.senzaCosto ? ` · ${r.senzaCosto === 1 ? '1 pezzo' : `${r.senzaCosto} pezzi`} senza costo` : ''}</small>` +
            `<small>Pronti per la copia: ${r.pronti === 1 ? '1 pezzo' : `${r.pronti || 0} pezzi`} · ${eur(r.prontoTotale || 0)}${r.daApplicare ? ` · ${r.daApplicare === 1 ? '1 pezzo da confermare' : `${r.daApplicare} pezzi da confermare`} nelle distinte` : ''}</small></div>` +
            `<div class="acc-rf-viste"><button type="button" data-rf-vista="categorie" class="${v === 'categorie' ? 'attivo' : ''}">📂 Per categoria</button>` +
            `<button type="button" data-rf-vista="fornitori" class="${v === 'fornitori' ? 'attivo' : ''}">🏷 Per fornitore</button></div>` +
            (r.righe.some(x => x.verificaDisponibilita || x.nonDisponibile || x.poco != null) ?
                `<div class="acc-nota">Il totale è il piano completo. Copia e bozze includono solo le righe pronte: le proposte non confermate e le quantità non disponibili restano bloccate.</div>` : '') +
            (r.esclusi.length ? `<div class="acc-nota">Non contati, acquisto già confermato: ${esc(r.esclusi.join(', '))}</div>` : '') +
            (r.giaAcquistati?.length ? `<div class="acc-nota">Righe già acquistate, escluse dagli ordini ai fornitori: ${esc(r.giaAcquistati.map(x=>`${x.nome} ${x.tipo}`).join(', '))}</div>` : '') +
            htmlEsclusioniAcquisto(r) +
            htmlAcquistiRegistrati(r) +
            `<div class="acc-nota" style="margin-top:6px">Apri un fornitore per vedere i suoi pezzi e i contatti commerciali.</div>` +
            fornitoriConStorico(r).map(f => `<div class="acc-rf-forn-riga${solo === f.nome ? ' scelto' : ''}">` +
                `<button type="button" class="acc-rf-nome" data-rf-vedi="${esc(f.nome)}" title="Vedi cosa compriamo da ${esc(f.nome)}">${badgeFornitore(f.nome)}</button> <span>${f.pezzi} pz` +
                `${f.nome === 'MAGAZZINO' ? ' a terra' : (f.senzaCosto && !f.costo ? ' · costo —' : f.pezzi ? ` · ${eur(f.costo)}${f.senzaCosto ? ' +' : ''}` : ' da ordinare')}${f.quantitaRegistrata ? ' · ' + f.quantitaRegistrata + ' registrati' : ''}</span>` +
                `${f.nome === 'MAGAZZINO' || !f.pezzi ? '' : `<button type="button" class="acc-rf-copia acc-rf-mini" data-rf-forn="${esc(f.nome)}" title="Copia solo le righe pronte per ${esc(f.nome)}"${f.righe.some(rigaOrdinabile) ? '' : ' disabled'}>📋 Copia</button>`}</div>` +
                (solo === f.nome ? htmlApplicaProposteFornitore(f) : '')).join('') +
            (solo ? `<button type="button" class="acc-rf-copia" data-rf-vedi="">↩ Tutti i fornitori</button>` : '') +
            htmlEmailOrdini(r, contatti) +
            htmlContattiLato(r, contatti) +
            `<button type="button" class="acc-rf-copia" data-rf-ricalcola="1">🔄 Ricalcola con gli ultimi dati</button>`;
    }

    function fasiAcquisti(r) {
        const totale = righe => righe.reduce((n, riga) => n + riga.quantita, 0);
        const attive = (r.righe || []).filter(x => x.fornitore !== 'MAGAZZINO' && !x.esclusa);
        const pronte = attive.filter(rigaOrdinabile);
        const visibili = new Set(pronte);
        return [
            {id:'pronti', nome:'Pronti da ordinare', numero:totale(pronte), righe:pronte},
            {id:'verifica', nome:'Da verificare', numero:totale(attive)-totale(pronte), righe:attive.filter(x => !visibili.has(x))},
            {id:'storico', nome:'Acquisti registrati', numero:totale(r.registrati || [])+totale(r.giaAcquistati || [])},
            {id:'esclusi', nome:'Fuori dagli acquisti', numero:totale(r.esclusioni || [])+totale((r.righe || []).filter(x => x.fornitore === 'MAGAZZINO'))}
        ];
    }

    function htmlFasiAcquisti(fasi, fase, r, quando) {
        const pronte = righeBozzaAcquisti(r.righe,r.bozzaAcquisti).filter(x=>x.fornitore !== 'MAGAZZINO' && rigaOrdinabile(x));
        const pezzi = pronte.reduce((n,x)=>n+x.quantita,0), netto = tonda(pronte.reduce((n,x)=>n+x.costo,0));
        const piano = pezzi !== r.pronti || netto !== r.prontoTotale;
        return `<section class="acc-rf-quadro" aria-label="Stati degli acquisti"><div class="acc-rf-fasi" role="group" aria-label="Mostra acquisti">` +
            fasi.map(x => `<button type="button" data-rf-fase="${x.id}" aria-pressed="${x.id === fase}"><span>${x.nome}</span><strong>${x.numero}</strong></button>`).join('') +
            `</div><p class="acc-rf-dati"><strong>${piano ? `${pezzi} pz in bozza · ${eur(netto)} netti` : `${eur(r.prontoTotale || 0)} netti pronti da ordinare`}</strong>${quando ? `<span>Listini delle ${esc(quando)}</span>` : ''}</p></section>`;
    }

    function htmlStoricoAcquisti(r) {
        const registrati = fornitoriConStorico(r).filter(f => f.registrati.length);
        const pagati = r.giaAcquistati || [];
        const schede = r.esclusi || [];
        const gruppi = registrati.map(f => `<details class="acc-rf-storico"><summary>${esc(f.nome)} <span>${f.quantitaRegistrata} pz</span></summary>` +
            htmlRegistratiFornitore(f.registrati,'ordinato','Ordinati, da pagare') +
            htmlRegistratiFornitore(f.registrati,'pagato','Acquistati e pagati') + '</details>').join('');
        return gruppi + (pagati.length ? `<details class="acc-rf-storico"><summary>Acquisti salvati nelle distinte <span>${pagati.length} righe</span></summary><ul>` +
            pagati.map(x => `<li>${esc(x.nome)} · ${esc(x.tipo)} · ${esc(x.ean)}</li>`).join('') + '</ul></details>' : '') +
            (schede.length ? `<details class="acc-rf-storico"><summary>PC con acquisto interamente confermato <span>${schede.length}</span></summary><p>${esc(schede.join(' '))}</p></details>` : '') ||
            '<p class="acc-rf-vuoto">Nessun acquisto registrato per questa scrivania.</p>';
    }

    function htmlFuoriAcquisti(r) {
        const magazzino = r.fornitori.find(f => f.nome === 'MAGAZZINO');
        return htmlEsclusioniAcquisto(r) + (magazzino ? '<h3>Già disponibili a magazzino</h3>' +
            raggruppaReferenzeAcquisto(magazzino.righe).map(x=>htmlRigaDaOrdinare(x,'#d8e8df',true,x.categoria,true)).join('') : '') ||
            '<p class="acc-rf-vuoto">Nessun pezzo fuori dagli acquisti.</p>';
    }

    function htmlAcquistiAttivi(r, selezione, fase, vista, solo) {
        const perCategoria = vista === 'categorie';
        const gruppi = new Map();
        for (const riga of selezione) {
            if (solo && riga.fornitore !== solo) continue;
            const nome = perCategoria ? riga.categoria : riga.fornitore;
            if (!gruppi.has(nome)) gruppi.set(nome, []);
            gruppi.get(nome).push(riga);
        }
        if (!gruppi.size) return `<p class="acc-rf-vuoto">${fase === 'pronti' ? 'Nessun pezzo pronto da ordinare.' : 'Nessun pezzo da verificare.'}</p>`;
        return [...gruppi].map(([nome, righe]) => {
            const pezzi = righe.reduce((n, x) => n + x.quantita, 0);
            const pezziBozza = righeBozzaAcquisti(righe,r.bozzaAcquisti).reduce((n,x)=>n+x.quantita,0);
            const fornitore = perCategoria ? null : r.fornitori.find(f => f.nome === nome);
            const complete = perCategoria ? r.categorie.find(x=>x.nome === nome)?.fornitori.flatMap(f=>righeBozzaAcquisti(f.righe,r.bozzaAcquisti)) :
                righeBozzaAcquisti(fornitore?.righe,r.bozzaAcquisti);
            const copia = fase === 'pronti' && complete?.length && complete.every(rigaOrdinabile)
                ? `<button type="button" class="acc-rf-copia" data-rf-${perCategoria?'cat':'forn'}="${esc(nome)}">Copia elenco</button>` : '';
            const registra = fornitore && pezziDaRegistrareFornitore({...fornitore, righe}).length
                ? `<button type="button" class="acc-rf-copia" data-rf-registra-fornitore="${esc(nome)}">Registra acquisto</button>` : '';
            const applica = fornitore && fase === 'verifica' ? htmlApplicaProposteFornitore({...fornitore, righe}) : '';
            return `<section class="acc-rf-gruppo"><header><h3>${esc(nome)} <span>${pezziBozza} pz${pezziBozza!==pezzi?' in bozza':''}</span></h3><div>${copia}${registra}${applica}</div></header><div class="acc-rf-articoli">` +
                raggruppaReferenzeAcquisto(righe,nome).map(x => htmlRigaDaOrdinare(x,COLORI[x.fornitore] || '#dce6f1',false,perCategoria ? x.fornitore : x.categoria,true,r.bozzaAcquisti)).join('') + '</div></section>';
        }).join('');
    }

    function htmlFiltriAcquisti(selezione, vista, solo) {
        const fornitori = new Map();
        for (const x of selezione) fornitori.set(x.fornitore, (fornitori.get(x.fornitore) || 0) + x.quantita);
        return `<div class="acc-rf-filtri"><label>Fornitore<select data-rf-filtro><option value="">Tutti i fornitori</option>` +
            [...fornitori].sort(([a],[b])=>a.localeCompare(b,'it')).map(([nome, q]) =>
                `<option value="${esc(nome)}"${solo === nome ? ' selected' : ''}>${esc(nome)} · ${q} pz</option>`).join('') +
            `</select></label><label>Raggruppa per<select data-rf-raggruppa><option value="fornitori"${vista === 'fornitori' ? ' selected' : ''}>Fornitore</option><option value="categorie"${vista === 'categorie' ? ' selected' : ''}>Categoria</option></select></label></div>`;
    }

    // PC visibili della scrivania aperta (stessi del riepilogo manuale: filtro operatore compreso)
    function catturaScrivania() {
        const n = scrivaniaAttiva();
        riepilogo.fase = 'pronti';
        riepilogo.solo = null;
        if (!n) {                                  // tab gia' cambiata: la scrivania che ha visto il riepilogo manuale
            let c = null;
            try { c = typeof lastSupplierSummaryContext !== 'undefined' ? lastSupplierSummaryContext : null; } catch (e) { c = null; }
            const m = c && ({ processed: 1, 'processed-e2': 2, 'processed-e3': 3, 'processed-e4': 4 })[c.sourceTabName];
            if (!m || !c.visibleProcessedOrderIds) return false;
            riepilogo.n = m;
            riepilogo.ids = Array.from(c.visibleProcessedOrderIds).map(String);
            riepilogo.nomi = {};
            return true;
        }
        const carte = window.MGOrderGlass?.purchaseScopeCards ? window.MGOrderGlass.purchaseScopeCards() : Array.from(document.querySelectorAll('#processed-container .order-card[data-order-id]')).filter(c => {
            const s = window.getComputedStyle(c);
            return s.display !== 'none' && s.visibility !== 'hidden';
        });
        riepilogo.n = n;
        riepilogo.solo = null;
        riepilogo.ids = carte.map(c => String(c.dataset.orderId).trim()).filter(Boolean);
        riepilogo.nomi = {};
        for (const c of carte) {
            const flip = c.querySelector('.order-id-flip');
            const t = flip ? String(flip.textContent || '').trim() : '';
            riepilogo.nomi[String(c.dataset.orderId).trim()] = t ? (t.startsWith('#') ? t : `#${t}`) : '';
        }
        return true;
    }

    function righeDaScheda(id, correnti) {
        const lette = ultimiConti[id]?.righe ||
            righe(id).map(row => ({ tipo: row.dataset.componentType, ...manualeDellaRiga(row), costo: null, fonte: null }));
        if (!correnti) return lette;
        const componenti = correnti.filter(c => !c.isCustom);
        // Su una scheda già aperta il DOM può mostrare il vecchio SKU.
        // Costi e dettagli sono riutilizzabili solo quando corrispondono alla distinta appena letta.
        return componenti.map(c => {
            const precedente = lette.find(r => r.tipo === c.type && chiave(r.ean) === chiave(c.ean) &&
                testoStockAcquisto(r.fornitore) === testoStockAcquisto(c.supplier) &&
                Number(r.quantita || 1) === Number(c.quantity || 1));
            return {...(precedente || {tipo:c.type, ean:c.ean, fornitore:c.supplier, nome:c.name,
                quantita:c.quantity, costo:null, fonte:null}), componentId:c.id};
        });
    }

    function vociDaScheda(id) {
        const cont = document.getElementById(`custom-items-${id}`);
        if (!cont) return [];
        return Array.from(cont.querySelectorAll('.custom-item-row')).map(row => {
            const strong = row.querySelector('strong');
            const span = row.querySelector('span');
            return { name: strong ? strong.textContent.replace(':', '').trim() : '', value: span ? span.textContent.trim() : '',
                supplier: row.dataset.supplier || '', ean: row.dataset.ean || '' };
        });
    }

    function barraRiepilogo() {
        const testa = document.getElementById('suppliers-header');
        if (!testa) return null;
        stile();
        let barra = testa.querySelector('.acc-rf-barra');
        if (!barra) {
            barra = document.createElement('div');
            barra.className = 'acc-rf-barra';
            barra.innerHTML = `<div class="acc-rf-scrivania"></div><div class="acc-rf-modi">` +
                `<button type="button" data-rf-modo="auto">Acquisti</button>` +
                `<button type="button" data-rf-modo="manuale">Montaggio</button></div>` +
                `<div class="acc-rf-lato"></div>`;
            const ora = testa.querySelector('.update-time');           // sotto il sottotitolo, prima dell'ora
            if (ora) testa.insertBefore(barra, ora); else testa.appendChild(barra);
            barra.querySelectorAll('[data-rf-modo]').forEach(b => b.addEventListener('click', () => mostraModo(b.dataset.rfModo)));
        }
        return barra;
    }

    function contenitoreAuto() {
        let el = document.getElementById('riepilogo-auto');
        const griglia = document.getElementById('suppliers-grid');
        if (!el && griglia) {
            el = document.createElement('div');
            el.id = 'riepilogo-auto';
            el.className = 'suppliers-grid';
            el.style.display = 'none';
            griglia.parentNode.insertBefore(el, griglia.nextSibling);
        }
        return el;
    }

    // «GENERA PDF» fa i PDF del riepilogo manuale: nella modalita' automatica non si mostra
    function sorvegliaPdf() {
        const b = document.getElementById('generate-orders-btn');
        if (!b || b.__accRf || typeof MutationObserver === 'undefined') return;
        b.__accRf = true;
        new MutationObserver(() => {
            if (riepilogo.modo === 'auto' && b.style.display !== 'none') b.style.display = 'none';
        }).observe(b, { attributes: true, attributeFilter: ['style'] });
    }

    function mostraModo(modo) {
        const m = modo === 'auto' ? 'auto' : 'manuale';
        riepilogo.modo = m;
        scriviLS(K_MODO_RIEPILOGO, m);
        const barra = barraRiepilogo();
        const griglia = document.getElementById('suppliers-grid');
        const auto = contenitoreAuto();
        sorvegliaPdf();
        if (barra) {
            barra.querySelectorAll('[data-rf-modo]').forEach(b => b.classList.toggle('attivo', b.dataset.rfModo === m));
            const s = barra.querySelector('.acc-rf-scrivania');
            if (s) s.textContent = riepilogo.n ? `Scrivania E${riepilogo.n} · ${riepilogo.ids.length === 1 ? '1 PC' : `${riepilogo.ids.length} PC`}` : '';
            const lato = barra.querySelector('.acc-rf-lato');
            if (lato) { lato.style.display = m === 'auto' ? '' : 'none'; if (m !== 'auto') lato.innerHTML = ''; }
        }
        const testa = document.getElementById('suppliers-header');
        testa?.parentElement.classList.toggle('acc-rf-layout', m === 'auto');
        const titolo = testa?.querySelector('h1');
        if (titolo) titolo.textContent = m === 'auto' ? 'Acquisti' : 'Riepilogo montaggio';
        const sotto = testa ? testa.querySelector('h1 ~ p') : null;
        if (sotto) {
            sotto.hidden = m === 'auto';
            sotto.textContent = 'Pezzi per categoria per chi assembla';
        }
        for (const sel of ['.suppliers-log-section', '.update-time']) {            // cronologia e ora del riepilogo manuale
            const el = testa ? testa.querySelector(sel) : null;
            if (el) el.style.display = m === 'auto' ? 'none' : '';
        }
        const pdf = document.getElementById('generate-orders-btn');
        if (griglia) griglia.style.display = m === 'auto' ? 'none' : '';
        if (auto) auto.style.display = m === 'auto' ? '' : 'none';
        if (m === 'auto') {
            if (pdf) pdf.style.display = 'none';
            return renderRiepilogoAuto(false, true);
        }
        riepilogo.token++;
        riepilogo.inCaricamento = false;
        const suTab = document.querySelector('.tab-button.active[data-tab="suppliers"]');
        if (pdf && suTab && typeof window !== 'undefined' && window.currentSupplierData && Object.keys(window.currentSupplierData).length) pdf.style.display = 'block';
        return Promise.resolve();
    }

    async function rendiCorrenteAcquisti() {
        if (typeof loadProcessedOrdersFromDB !== 'function' || !riepilogo.ids.length) return null;
        const ordini = await loadProcessedOrdersFromDB();
        if (!Object.keys(ordini || {}).length) throw new Error('Il registro acquisti non è disponibile. Riprova per rileggere gli stati salvati.');
        return ordini;
    }

    function pezzoAncoraDaOrdinare(p, ordini) {
        const c = componenteDistinta(p.id,p), cp = proprietaOrdine(p.id);
        return ordini?.[p.id] && Number(ordini[p.id].foglioDiLavoro || 1) === p.foglio &&
            c?.id != null && String(c.id) === String(p.componentId) && Number(c.quantity || 1) === p.quantita &&
            c.price == null && !acquistoConfermato(p.id) && !acquistoParziale(c,cp[K_ACQUISTI_PARZIALI]) &&
            !esclusioneAcquisto(p,cp[K_ESCLUSIONI_ACQUISTO]);
    }

    async function copiaAcquistiVerificati(righe, testo, button) {
        if (salvataggioAcquisti || riepilogo.inCaricamento) return;
        const token = riepilogo.token;
        button.disabled = true;
        try {
            const ordini = await rendiCorrenteAcquisti();
            if (token !== riepilogo.token || riepilogo.modo !== 'auto' || !button.isConnected) return;
            const pezzi = pezziPerRegistrazione({gruppi:[{righe}]});
            if (ordini && pezzi.some(p => !pezzoAncoraDaOrdinare(p,ordini))) {
                await renderRiepilogoAuto();
                avvisa('Gli acquisti sono cambiati. Controlla l’elenco aggiornato.', 'warning');
                return;
            }
            if (righe.every(rigaOrdinabile)) copia(testo());
            else avvisa('Prezzi o disponibilità da verificare. Aggiorna il riepilogo.', 'warning');
        } catch (e) { avvisa(e.message,'error'); }
        finally { button.disabled = false; }
    }

    async function renderRiepilogoAuto(forza, aggiornaAcquisti = !!forza, inBackground = false) {
        const box = contenitoreAuto();
        const barra = barraRiepilogo();
        const lato = barra ? barra.querySelector('.acc-rf-lato') : null;
        if (!box) return;
        const tok = inBackground ? riepilogo.token : ++riepilogo.token;
        if (!riepilogo.n) {
            box.innerHTML = `<div class="suppliers-empty-state"><h2>Apri il riepilogo da una scrivania</h2><p>Vai in E1, E2, E3 o E4 e premi il pulsante del riepilogo fornitori.</p></div>`;
            if (lato) lato.innerHTML = '';
            return;
        }
        if (!inBackground) {
            riepilogo.inCaricamento = true;
            box.setAttribute('aria-busy','true');
            box.innerHTML = '<div class="acc-rf-vuoto" role="status">Aggiornamento acquisti e listini…</div>';
            if (lato) lato.innerHTML = htmlStatoConfermaProposte();
        }
        if (aggiornaAcquisti) riepilogo.riletturaIl = Date.now();
        try {
            const [dati, ordini] = await Promise.all([carica(forza), aggiornaAcquisti ? rendiCorrenteAcquisti() : null]);
            if (tok !== riepilogo.token) return;
            const ids = ordini ? riepilogo.ids.filter(id => ordini[id] &&
                Number(ordini[id].foglioDiLavoro || 1) === riepilogo.n && ordini[id].stato !== 'finalizzati') : riepilogo.ids;
            riepilogo.ids = ids;
            const scrivania = barra?.querySelector('.acc-rf-scrivania');
            if (scrivania) scrivania.textContent = `Scrivania E${riepilogo.n} · ${ids.length} PC`;
            await Promise.all(ids.filter(id => contesti[id]).map(id => aggiornaOrdine(id).catch(() => {})));
            if (tok !== riepilogo.token) return;
            const schede = ids.map(id => {
                const cp = proprietaOrdine(id);
                const salvati = componentiSalvati(id);
                return {
                    id, foglio:riepilogo.n, esclusioni:cp[K_ESCLUSIONI_ACQUISTO] || {}, acquisti:cp[K_ACQUISTI_PARZIALI] || {},
                    confermato:acquistoConfermato(id), righe:righeDaScheda(id,salvati.length || ordini?.[id] ? salvati : null),
                    salvati, voci:vociDaScheda(id),
                    nome:riepilogo.nomi[id] || ((dati.ordini || {})[String(id).split('.')[0]] || {}).nome || `#${id}`
                };
            });
            const ultimo = daOrdinare(dati, schede, leggiLS(K_FISSI, {}), leggiBozzaAcquisti(riepilogo.n));
            const quando = oraBreve(dati.listini || dati.generato);
            if (inBackground && (!document.querySelector('#suppliers-container.active') ||
                salvataggioAcquisti || confermaFornitoreInCorso || document.querySelector('.acc-finestra') ||
                (quando === riepilogo.quando && JSON.stringify(ultimo) === JSON.stringify(riepilogo.ultimo)))) return;
            riepilogo.ultimo = ultimo;
            riepilogo.quando = quando;
            disegnaRiepilogo();
        } catch (e) {
            if (tok !== riepilogo.token || inBackground) return;
            riepilogo.ultimo = null;
            box.innerHTML = `<div class="acc-rf-vuoto" role="alert"><p>${esc(e?.message || e)}</p><button type="button" data-rf-riprova>Riprova</button></div>`;
            box.querySelector('[data-rf-riprova]').addEventListener('click', () => renderRiepilogoAuto(forza,true));
        } finally {
            if (tok === riepilogo.token && !inBackground) {
                riepilogo.inCaricamento = false;
                box.removeAttribute('aria-busy');
            }
        }
    }

    const K_VISTA_RIEPILOGO = 'riepilogo_fornitori_vista';

    function salvaBozzaAcquisti(foglio, aggiorna) {
        if (riepilogo.n !== foglio || riepilogo.modo !== 'auto') throw new Error('Riapri la bozza dalla scrivania corretta.');
        const bozza = leggiBozzaAcquisti(foglio);
        aggiorna(bozza);
        localStorage.setItem(chiaveBozzaScrivania(foglio),JSON.stringify(bozza));
        return bozza;
    }

    async function modificaQuantitaBozza(r) {
        const foglio = riepilogo.n;
        if (r.idManuale) return modificaProdottoInBozza(r.idManuale);
        const chiave = chiaveQuantitaBozza(r), limite = limiteQuantitaBozza(r);
        const valore = modificaBozzaDellaRiga(r,leggiBozzaAcquisti(foglio))?.quantita ?? r.quantita;
        const box = await finestra('Quantità da acquistare',
            `<p><b>${esc(r.descrizione)}</b> · ${esc(r.fornitore)}</p><p>Fabbisogno dei PC: ${r.quantita} pz · limite in bozza: ${limite} pz.</p>` +
            `<label>Quantità in bozza <input data-q-bozza type="number" step="1" min="0" max="${limite}" value="${valore}"></label>` +
            '<p>La quantità si applica alla copia e alla bozza per il fornitore. Inserisci 0 per saltare questa riga.</p>',
            'Salva quantità','Annulla');
        if (!box) return;
        const raw=box.querySelector('[data-q-bozza]').value, quantita=Number(raw);
        if (!raw || !interoBozza(quantita) || quantita > limite) throw new Error(`Inserisci un numero intero da 0 a ${limite}.`);
        riepilogo.ultimo.bozzaAcquisti=salvaBozzaAcquisti(foglio,bozza=>{
            if (quantita === r.quantita) delete bozza.quantita[chiave];
            else bozza.quantita[chiave] = quantita;
        });
        disegnaRiepilogo();
    }

    async function modificaProdottoInBozza(idManuale) {
        const foglio = riepilogo.n, riepilogoAttuale=riepilogo.ultimo;
        const p = leggiBozzaAcquisti(foglio).prodotti.find(x=>x.idManuale === idManuale);
        if (idManuale && !p) return;
        const fornitori = [...new Set([...(riepilogoAttuale.fornitori || []).map(x=>x.nome),
            ...(contattiOrdini()?.invii || []).flatMap(x=>x.fornitori || []), 'AMAZON'])]
            .filter(x=>!fornitoreVago(x) && x !== 'MAGAZZINO').sort((a,b)=>a.localeCompare(b,'it'));
        const box = await finestra(p ? 'Modifica prodotto in bozza' : 'Aggiungi prodotto fuori listino',
            `<label>Prodotto <input data-m-nome maxlength="180" value="${esc(p?.descrizione || '')}"></label>` +
            `<label>Fornitore <input data-m-forn maxlength="100" list="acc-bozza-fornitori" value="${esc(p?.fornitore || riepilogo.solo || '')}"></label>` +
            `<datalist id="acc-bozza-fornitori">${fornitori.map(f=>`<option value="${esc(f)}"></option>`).join('')}</datalist>` +
            `<label>Categoria <select data-m-cat>${['ALTRO',...ORDINE_CATEGORIE].map(c=>`<option${p?.categoria === c?' selected':''}>${esc(c)}</option>`).join('')}</select></label>` +
            `<label>Codice articolo (facoltativo) <input data-m-sku maxlength="100" value="${esc(p?.codice || '')}"></label>` +
            `<label>Quantità <input data-m-q type="number" min="1" step="1" value="${p?.quantita || 1}"></label>` +
            `<label>Costo unitario netto (€) <input data-m-prezzo type="text" inputmode="decimal" value="${p?.unitario == null?'':esc(String(p.unitario).replace('.',','))}"></label>` +
            `<label><input data-m-ok type="checkbox"${p?.disponibile?' checked':''}> Disponibilità verificata</label>`,
            'Salva in bozza','Annulla');
        if (!box) return;
        const val = campo => box.querySelector(`[data-m-${campo}]`).value.trim();
        const descrizione=val('nome'), fornitore=val('forn').toUpperCase(), quantita=Number(val('q'));
        const unitario=numeroCosto(val('prezzo')), disponibile=box.querySelector('[data-m-ok]').checked;
        if (!descrizione || fornitoreVago(fornitore) || fornitore === 'MAGAZZINO') throw new Error('Inserisci il nome del prodotto e il fornitore da cui acquistarlo.');
        if (!interoBozza(quantita) || quantita < 1) throw new Error('Inserisci una quantità intera maggiore di zero.');
        if (val('prezzo') && unitario == null) throw new Error('Inserisci un costo unitario netto valido.');
        const prodotto = {idManuale:idManuale || crypto.randomUUID(), descrizione, fornitore, quantita, unitario,
            disponibile, categoria:val('cat'), codice:val('sku')};
        salvaBozzaAcquisti(foglio,bozza=>{
            bozza.prodotti=bozza.prodotti.filter(x=>x.idManuale !== idManuale).concat(prodotto);
        });
        riepilogo.fase = disponibile && unitario != null ? 'pronti' : 'verifica';
        riepilogo.solo = fornitore;
        await renderRiepilogoAuto();
    }

    // Disegna l'ultimo calcolo nella vista scelta (per categoria o per fornitore, anche uno solo)
    function disegnaRiepilogo() {
        const r = riepilogo.ultimo;
        const box = contenitoreAuto();
        const barra = barraRiepilogo();
        const lato = barra ? barra.querySelector('.acc-rf-lato') : null;
        if (!r || !box) return;
        const vista = leggiLS(K_VISTA_RIEPILOGO, 'fornitori');
        const fasi = fasiAcquisti(r), fase = fasi.find(x=>x.id === riepilogo.fase) || fasi[0];
        const righe = fase.righe;
        if (!righe?.some(x=>x.fornitore === riepilogo.solo)) riepilogo.solo = null;
        const corpo = righe ? htmlFiltriAcquisti(righe,vista,riepilogo.solo) +
            htmlAcquistiAttivi(r,righe,fase.id,vista,riepilogo.solo)
            : fase.id === 'storico' ? htmlStoricoAcquisti(r) : htmlFuoriAcquisti(r);
        box.innerHTML = htmlFasiAcquisti(fasi,fase.id,r,riepilogo.quando) +
            `<section class="acc-rf-contenuto" aria-label="${fase.nome}">` +
            (righe ? '<div class="acc-rf-bozza"><button type="button" class="acc-rf-copia" data-rf-nuovo-prodotto>Aggiungi prodotto</button>' +
                '<small>Bozza salvata in questo browser per la scrivania.</small></div>' : '') + corpo + '</section>';
        if (lato) lato.innerHTML = htmlStatoConfermaProposte() +
            (righe ? htmlEmailOrdini(r,undefined,fase.id,vista) : '') +
            `<details class="acc-rf-contatti"><summary>Contatti commerciali</summary>${htmlContattiLato(r)}</details>
             <button type="button" class="acc-rf-copia" data-rf-ricalcola="1">Aggiorna riepilogo</button>`;
        aggiornaStatoConfermaProposte();
        const dove = [box, lato].filter(Boolean);
        const tutti = (sel) => dove.flatMap(x => Array.from(x.querySelectorAll(sel)));
        tutti('[data-rf-quantita]').forEach(b=>b.addEventListener('click',()=>{
            const riga=bersaglioReferenzaVista(r,b.dataset.rfQuantita);
            if(riga) modificaQuantitaBozza(riga).catch(e=>avvisa(e.message,'error'));
        }));
        tutti('[data-rf-nuovo-prodotto]').forEach(b=>b.addEventListener('click',()=>modificaProdottoInBozza().catch(e=>avvisa(e.message,'error'))));
        tutti('[data-rf-rimuovi-manuale]').forEach(b=>b.addEventListener('click',async()=>{
            const foglio=riepilogo.n;
            try {
                salvaBozzaAcquisti(foglio,bozza=>{ bozza.prodotti=bozza.prodotti.filter(x=>x.idManuale !== b.dataset.rfRimuoviManuale); });
                await renderRiepilogoAuto();
            } catch(e) { avvisa(e.message,'error'); }
        }));
        tutti('[data-copia]').forEach(el => el.addEventListener('click', () => { if (el.dataset.copia) copia(el.dataset.copia); }));
        tutti('[data-rf-cat]').forEach(b => b.addEventListener('click', async () => {
            const categoria = r.categorie.find(x => x.nome === b.dataset.rfCat);
            const c = categoria && {...categoria,fornitori:categoria.fornitori.map(f=>({...f,righe:righeBozzaAcquisti(f.righe,r.bozzaAcquisti)}))};
            if (c?.fornitori.some(f=>f.righe.some(row=>!row.esclusa && !rigaOrdinabile(row))))
                return avvisa('Elenco incompleto: prepara l’ordine dal relativo canale email per vedere e confermare le righe mancanti.','warning');
            if (c) await copiaAcquistiVerificati(c.fornitori.flatMap(f=>f.righe),()=>testoCategoria(c),b);
        }));
        tutti('[data-rf-forn]').forEach(b => b.addEventListener('click', async () => {
            const fornitore = r.fornitori.find(x => x.nome === b.dataset.rfForn);
            const f = fornitore && {...fornitore,righe:righeBozzaAcquisti(fornitore.righe,r.bozzaAcquisti)};
            if (f?.righe.some(row=>!row.esclusa && !rigaOrdinabile(row)))
                return avvisa('Ordine incompleto: usa il canale email del fornitore per rivedere le righe mancanti o scegliere un ordine parziale.','warning');
            if (f) await copiaAcquistiVerificati(f.righe,()=>testoOrdineFornitore(f),b);
        }));
        tutti('[data-rf-fase]').forEach(b => b.addEventListener('click', () => {
            riepilogo.fase = b.dataset.rfFase;
            riepilogo.solo = null;
            disegnaRiepilogo();
            box.querySelector(`[data-rf-fase="${riepilogo.fase}"]`)?.focus();
        }));
        tutti('[data-rf-filtro]').forEach(s => s.addEventListener('change', () => {
            riepilogo.solo = s.value || null;
            disegnaRiepilogo();
            box.querySelector('[data-rf-filtro]')?.focus();
        }));
        tutti('[data-rf-raggruppa]').forEach(s => s.addEventListener('change', () => {
            scriviLS(K_VISTA_RIEPILOGO,s.value);
            disegnaRiepilogo();
            box.querySelector('[data-rf-raggruppa]')?.focus();
        }));
        tutti('[data-rf-escludi]').forEach(b => b.addEventListener('click', () => modificaEsclusioneAcquisto(r.righe[Number(b.dataset.rfEscludi)], true).catch(e => avvisa(e.message,'error'))));
        tutti('[data-rf-escludi-gruppo]').forEach(b => b.addEventListener('click', () => {
            const gruppo=bersaglioReferenzaVista(r,b.dataset.rfEscludiGruppo);
            if(gruppo)modificaEsclusioneAcquisto(gruppo,true).catch(e=>avvisa(e.message,'error'));
        }));
        tutti('[data-rf-ripristina]').forEach(b => b.addEventListener('click', () => modificaEsclusioneAcquisto(r.esclusioni[Number(b.dataset.rfRipristina)], false).catch(e => avvisa(e.message,'error'))));
        tutti('[data-rf-applica]').forEach(b => b.addEventListener('click', () => confermaPropostaAcquisto(r.righe[Number(b.dataset.rfApplica)]).catch(e => avvisa(e.message,'error'))));
        tutti('[data-rf-applica-fornitore]').forEach(b => b.addEventListener('click', () => {
            const f = r.fornitori.find(x => x.nome === b.dataset.rfApplicaFornitore);
            confermaProposteFornitore(f).catch(e => avvisa(e.message, 'error'));
        }));
        tutti('[data-rf-cambia]').forEach(b => b.addEventListener('click', () => apriCambio(r.righe[parseInt(b.dataset.rfCambia, 10)])));
        tutti('[data-rf-cambia-gruppo]').forEach(b => b.addEventListener('click', () => {
            const gruppo=bersaglioReferenzaVista(r,b.dataset.rfCambiaGruppo);
            if(gruppo)apriCambio(gruppo);
        }));
        tutti('[data-rf-modifica-prodotto]').forEach(b => b.addEventListener('click', () => {
            const riga = bersaglioReferenzaVista(r,b.dataset.rfModificaProdotto);
            if (riga) modificaProdottoNelleDistinte(riga,riga.pezzi).catch(e=>avvisa(e.message,'error'));
        }));
        tutti('[data-rf-ricalcola]').forEach(b => b.addEventListener('click', () => renderRiepilogoAuto(true)));
        tutti('[data-rf-email]').forEach(b => b.addEventListener('click', async () => {
            b.disabled=true;
            try { await apriEmailOrdine(b.dataset.rfEmail,riepilogo.ultimo); }
            catch(e) { avvisa(e.message,'error'); }
            finally { b.disabled=false; }
        }));
        tutti('[data-rf-registra]').forEach(b => b.addEventListener('click', () => {
            const invio = ordiniEmail(riepilogo.ultimo).invii.find(x=>x.id===b.dataset.rfRegistra);
            if (invio) registraAcquisti(invio.nome,pezziPerRegistrazione(invio)).catch(e=>avvisa(e.message,'error'));
        }));
        tutti('[data-rf-registra-fornitore]').forEach(b => b.addEventListener('click', () => {
            const f = r.fornitori.find(x => x.nome === b.dataset.rfRegistraFornitore);
            if (f && righe) registraAcquisti(f.nome, pezziDaRegistrareFornitore({...f,righe:righe.filter(x=>x.fornitore===f.nome)},undefined,r.bozzaAcquisti)).catch(e => avvisa(e.message,'error'));
        }));
        tutti('[data-rf-paga]').forEach(b=>b.addEventListener('click',()=>{
            const p=r.registrati[Number(b.dataset.rfPaga)];
            if (p) registraAcquisti(p.registrato.canale,[p],true).catch(e=>avvisa(e.message,'error'));
        }));
        tutti('[data-rf-annulla-acquisto]').forEach(b=>b.addEventListener('click',async()=>{
            const p=r.registrati[Number(b.dataset.rfAnnullaAcquisto)];
            if (p && await finestra('Rimetti il pezzo da ordinare',
                `<p>${esc(p.ordine)} · ${esc(p.nome)} tornerà nella lista acquisti.</p>`,'Rimetti da ordinare','Annulla'))
                salvaRegistrazioni([{p,stato:'annullato'}]).catch(e=>avvisa(e.message,'error'));
        }));
    }

    // ================================================================ CAMBIA UN PEZZO DAL BUYER DESK (Antonio 01/10)
    // «modificare un pezzo: aprire listini.minimalgamers.it (buyer desk), cercare un prodotto da lì rapidamente e col clic
    // viene sostituito in automatico al posto di quello che voglio cambiare». Il Buyer Desk si apre in modalita' scelta
    // (?scegli=1): «Scegli» su un'offerta la manda qui (postMessage); qui si chiede conferma e si cambia il pezzo nelle
    // schede dei PC di quella riga (gli stessi salvataggi di «AGGIORNA PREZZI PRODOTTO»).
    const URL_BUYER_DESK = 'https://listini.minimalgamers.it/';
    const ORIGINI_BUYER_DESK = ['https://listini.minimalgamers.it', 'https://minimal-gamers-listini.pages.dev'];
    const cambio = { riga: null, aperto: 0 };
    if (typeof window !== 'undefined' && window.addEventListener)
        window.addEventListener('mg:navigate', () => { cambio.riga = null; });

    function ricercaPerCambio(riga) {
        if (riga.ricerca) return String(riga.ricerca).trim().slice(0, 100);
        const nome = (riga.pezzi || []).map(p => p.nome).find(Boolean) || riga.descrizione || riga.codice || '';
        return String(nome).replace(/\b(WHITE|BLACK|BIANCO|BIANCA|NERO|NERA)\b/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    }

    function apriCambio(riga) {
        if (!riga || !riga.pezzi || !riga.pezzi.length) return;
        cambio.riga = riga;
        cambio.aperto = Date.now();
        const url = `${URL_BUYER_DESK}?scegli=1&q=${encodeURIComponent(ricercaPerCambio(riga))}` +
            `&da=${encodeURIComponent(`${riga.codice || ''} ${riga.descrizione || ''}`.trim().slice(0, 120))}`;
        const w = window.open(url, '_blank');
        cambio.finestra = w;
        if (!w) {
            cambio.riga = null;
            avvisa('Il browser ha bloccato la finestra del Buyer Desk: consenti i pop-up per il gestionale.', 'warning');
        } else avvisa('Buyer Desk aperto: cerca il pezzo e premi «Scegli»', 'info');
    }

    function apriSceltaPerBozza(pezzo, ricerca, applica) {
        const riga = { codice: pezzo.ean, descrizione: pezzo.nome, pezzi: [pezzo], ricerca, proposta: true, applica };
        apriCambio(riga);
        return () => { if (cambio.riga === riga) cambio.riga = null; };
    }

    // Messaggio dal Buyer Desk: valido solo dalla sua origine, con un cambio chiesto da qui nell'ultima ora
    function sceltaValida(origine, d, finestra) {
        return ORIGINI_BUYER_DESK.includes(origine) && d && d.tipo === 'mg-buyer-scelta' && d.codice && d.fornitore &&
            !!cambio.riga && !!cambio.finestra && finestra === cambio.finestra && Date.now() - cambio.aperto < 60 * 60 * 1000;
    }

    // ================================================================ CAMBIO DAL RIQUADRO DI UN ORDINE (Antonio 02/10)
    // «cambiare un pezzo col BUYER DESK e poi, una volta scelto il pezzo, un popup che chiede se quel pezzo lo voglio
    // cambiare per tutti gli altri ordini che hanno lo stesso identico pezzo (o chipset corrispondente, cosi' facciamo
    // un cambio massivo rapido) oppure solo per quell'ordine; deve cambiare anche nell'elenco finale dei pezzi».
    // Equivalente = stesso requisito dell'Automatico (stesso chip e VRAM, stessa capacita', stesso processore, stessi
    // watt…, colore e marca compresi). Non si toccano i PC con il pezzo gia' acquistato o preso dal magazzino.
    function chiaveEquivalenza(p) {
        const r = String((p && p.requisito) || '').replace(/,?\s*CL qualsiasi \(venduta CL\d+\)/i, '').replace(/\s+/g, ' ').trim();
        return p && r && !/^stesso prodotto/i.test(r) ? `${p.tipo}|${r.toUpperCase()}` : '';
    }

    function pezzoAutoDelTipo(auto, tipo) {
        const t = TIPI[tipo] || tipo;
        return auto && Array.isArray(auto.pezzi) ? auto.pezzi.find(x => x.tipo === t) || null : null;
    }

    function nomeOrdineScrivania(id, dati) {
        const salvato = typeof processedOrdersCache === 'undefined' ? null : processedOrdersCache?.[id];
        return salvato?.orderIdFlip || salvato?.order_id_flip || dati?.ordini?.[String(id).split('.')[0]]?.nome || `#${id}`;
    }

    // PC elaborati nelle scrivanie E1–E4: solo gli ordini ancora da spedire, cioe' quelli caricati da Shopify (nella
    // cache ci sono anche centinaia di ordini vecchi gia' spediti, rimasti «elaborati»: quelli non si toccano)
    function schedeElaborate(ordiniShopify) {
        let cache = {}, aperti = [];
        try { cache = (typeof processedOrdersCache !== 'undefined' && processedOrdersCache) || {}; } catch (e) { cache = {}; }
        try { aperti = ordiniShopify || JSON.parse(sessionStorage.getItem('shopify_orders') || '[]') || []; } catch (e) { aperti = []; }
        const daSpedire = new Set(aperti.filter(o => !o.cancelled_at && o.fulfillment_status!=='fulfilled').map(o => String(o && o.id)));
        return Object.keys(cache).filter(id => daSpedire.has(String(id).split('.')[0])).map(id => {
            const o = cache[id] || {};
            return { id, nome: o.orderIdFlip || o.order_id_flip || `#${id}`, foglio: o.foglioDiLavoro || o.foglio_di_lavoro || 1,
                stato: o.stato || 'elaborati', components: Array.isArray(o.components) ? o.components : [] };
        }).filter(x => x.stato === 'elaborati');
    }

    // Gli altri PC con lo stesso pezzo (stesso codice) e quelli con un pezzo equivalente
    function pezziSimili(dati, origine, schede) {
        const k = chiave(origine.ean);
        const pO = pezzoAutoDelTipo(pcAutomatico(dati, origine.id), origine.tipo);
        const eq = chiaveEquivalenza(pO);
        const out = { uguali: [], equivalenti: [], requisito: eq ? String(pO.requisito || '') : '' };
        for (const s of schede || []) {
            if (String(s.id) === String(origine.id)) continue;
            const comp = (s.components || []).find(c => c && c.type === origine.tipo && !c.isCustom && c.ean);
            if (!comp) continue;
            const auto = pcAutomatico(dati, s.id);
            const uguale = chiave(comp.ean) === k && (origine.fornitore === undefined || String(comp.supplier || '').toUpperCase() === String(origine.fornitore || '').toUpperCase());
            if (!uguale && !(eq && chiaveEquivalenza(pezzoAutoDelTipo(auto, origine.tipo)) === eq)) continue;
            const acquistato = comp.price !== null && comp.price !== undefined && comp.price !== '';
            const magazzino = !acquistato && pezzoPreso(magazzinoDellaRiga(s.id,{tipo:origine.tipo,ean:comp.ean,fornitore:comp.supplier},dati,auto));
            (uguale ? out.uguali : out.equivalenti).push({ id: s.id, ordine: s.nome, foglio: s.foglio, tipo: comp.type, ean: comp.ean,
                fornitore: comp.supplier || '', nome: comp.name || '', bloccato: acquistato || magazzino,
                nota: acquistato ? 'già acquistato' : (magazzino ? 'a magazzino' : '') });
        }
        const ordina = (a, b) => (a.foglio - b.foglio) || String(a.ordine).localeCompare(String(b.ordine));
        out.uguali.sort(ordina);
        out.equivalenti.sort(ordina);
        return out;
    }

    function apriCambioPezzo(orderId, r) {
        if (!r || !r.ean) return;
        if (acquistoConfermato(orderId) || pezzoPreso(magazzinoDellaRiga(orderId,r))) {
            avvisa('Pezzo già acquistato o prelevato: lo storico resta protetto.','warning');return;
        }
        const nomeOrdine = nomeOrdineScrivania(orderId, stato.dati);
        apriCambio({ codice: r.ean, descrizione: r.descrizione || r.nome || r.ean, ricerca:r.ricerca,
            // la ricerca nel Buyer Desk parte dal nome generico della scheda (es. «RTX 5060 Ti 8GB»): tutte le marche
            pezzi: [{ id: orderId, tipo: r.tipo, ean: r.ean, fornitore: r.fornitore || '', nome: r.nome || r.descrizione || '', ordine: nomeOrdine }],
            origine: { id: orderId, tipo: r.tipo, ean: r.ean, fornitore: r.fornitore || '', ordine: nomeOrdine } });
    }

    function htmlSceltaScheda(riga, d, simili) {
        const o = riga.origine;
        const nuovo = `${esc(d.fornitore)} <b>${esc(d.codice)}</b> ${esc(d.descrizione || '')}${d.prezzo != null && !isNaN(Number(d.prezzo)) ? ` · <b>${eur(Number(d.prezzo))}</b> netti` : ''}` +
            `${d.disponibilita ? ` <small>${esc(d.disponibilita)}</small>` : ''}`;
        const voce = (p, gruppo, i) => `<div class="acc-fin-riga"><label><input type="checkbox" data-gruppo="${gruppo}" data-i="${i}"` +
            `${p.bloccato ? ' disabled' : ' checked'}> <b>${esc(p.ordine)}</b> <small>E${esc(p.foglio)}</small> · ${esc(p.fornitore)} ${esc(p.ean)}` +
            `${p.nota ? ` <small>(${esc(p.nota)})</small>` : ''}</label></div>`;
        const liberi = (l) => l.filter(p => !p.bloccato).length;
        return `<p>Al posto di <b>${esc(o.ean)}</b> ${esc(riga.descrizione || '')} <small>(${esc(o.ordine)})</small> metto:</p><p>${nuovo}</p>` +
            `<p><b>Dove lo cambio?</b></p>` +
            `<div class="acc-fin-riga"><label><input type="radio" name="acc-dove" value="solo" checked> Solo in <b>${esc(o.ordine)}</b></label></div>` +
            `<div class="acc-fin-riga"><label><input type="radio" name="acc-dove" value="definitivo"> Sostituzione definitiva: questi ordini con lo stesso prodotto e tutti i futuri</label></div>` +
            `<p><small>La regola definitiva resta salvata e condivisa tra dispositivi. Il prezzo scelto resta come riferimento; i listini correnti continuano ad aggiornare i costi. Puoi modificare il prezzo dalla riga del nuovo pezzo.</small></p>` +
            (simili.uguali.length ? `<div class="acc-fin-riga"><label><input type="radio" name="acc-dove" value="uguali"> Anche negli altri ordini con lo stesso pezzo ` +
                `<b>${esc(o.ean)}</b> (${liberi(simili.uguali)} PC)</label></div>` : '') +
            (simili.equivalenti.length ? `<div class="acc-fin-riga"><label><input type="radio" name="acc-dove" value="equivalenti"> Anche negli ordini con un pezzo equivalente ` +
                `<small>(${esc(simili.requisito)})</small> (${liberi(simili.uguali) + liberi(simili.equivalenti)} PC)</label></div>` : '') +
            `<div data-lista="uguali" hidden>${simili.uguali.length ? '<p><small>Stesso pezzo:</small></p>' : ''}${simili.uguali.map((p, i) => voce(p, 'uguali', i)).join('')}</div>` +
            `<div data-lista="equivalenti" hidden>${simili.equivalenti.length ? '<p><small>Pezzo equivalente:</small></p>' : ''}${simili.equivalenti.map((p, i) => voce(p, 'equivalenti', i)).join('')}</div>` +
            `<p><small>Togli la spunta ai PC che non vuoi cambiare. I PC con il pezzo già acquistato o preso dal magazzino restano come sono. ` +
            `Il riepilogo dei pezzi da ordinare si aggiorna da solo.</small></p>`;
    }

    // Quali PC cambiare secondo la scelta della finestra
    function pcDaCambiare(corpo, riga, simili) {
        const dove = (corpo.querySelector('input[name="acc-dove"]:checked') || {}).value || 'solo';
        const o = riga.origine;
        const scelti = [{ id: o.id, tipo: o.tipo, ean: o.ean, fornitore: o.fornitore, ordine: o.ordine }];
        const gruppi = dove === 'uguali' || dove === 'definitivo' ? ['uguali'] : (dove === 'equivalenti' ? ['uguali', 'equivalenti'] : []);
        for (const g of gruppi) {
            for (const x of Array.from(corpo.querySelectorAll(`input[data-gruppo="${g}"]`))) {
                const p = simili[g][parseInt(x.dataset.i, 10)];
                if (x.checked && p && !p.bloccato) scelti.push(p);
            }
        }
        return scelti;
    }

    async function applicaSceltaScheda(d, riga) {
        const navigation = window.MGNavigation?.current();
        let dati = null;
        try { dati = await carica(); } catch (e) { dati = null; }
        if (navigation !== undefined && !window.MGNavigation.valid(navigation)) return;
        const simili = pezziSimili(dati, riga.origine, schedeElaborate());
        const promessa = finestra(`🔁 Cambia ${esc(riga.origine.tipo)} ${esc(riga.origine.ordine)}`, htmlSceltaScheda(riga, d, simili), 'Cambia', 'Annulla');
        const ovs = document.querySelectorAll('.acc-finestra');
        const ov = ovs[ovs.length - 1];
        if (ov) {
            ov.querySelectorAll('input[name="acc-dove"]').forEach(r => r.addEventListener('change', () => {
                const v = (ov.querySelector('input[name="acc-dove"]:checked') || {}).value;
                const u = ov.querySelector('[data-lista="uguali"]'), e = ov.querySelector('[data-lista="equivalenti"]');
                if (u) u.hidden = v === 'solo';
                if (e) e.hidden = v !== 'equivalenti';
            }));
        }
        const c = await promessa;
        if (!c) { cambio.riga = null; return; }
        if (c.querySelector('input[name="acc-dove"]:checked')?.value === 'definitivo')
            await salvaSostituzioneDefinitiva(riga.origine.id,riga.origine,d);
        return salvaCambio(d, pcDaCambiare(c, riga, simili));
    }

    function bersaglioCambioPreciso(p, components) {
        const matches = (components || []).filter(c => c && !c.isCustom && c.type === p.tipo && chiave(c.ean) === chiave(p.ean) &&
            String(c.supplier || '').toUpperCase().trim() === String(p.fornitore || '').toUpperCase().trim() &&
            (p.componentId == null || String(c.id) === String(p.componentId)));
        if (matches.length !== 1) throw new Error('La riga è cambiata o non è univoca: ricarica prima di sostituirla');
        const c = matches[0];
        if (c.price !== null && c.price !== undefined && c.price !== '') throw new Error('Pezzo già acquistato: storico protetto');
        if (p.quantita != null && (Number(c.quantity) || 1) !== Number(p.quantita)) throw new Error('Quantità cambiata: ricarica la riga');
        return c;
    }

    async function sostituisciAcquisto(p, d, source = 'buyer_desk') {
        verificaCategoriaAcquisto(p.tipo, d);
        const scaduta = motivoScadenzaOfferta(d);
        if (scaduta) throw new Error(scaduta);
        if (!window.SupabaseDB?.replacePurchaseComponent) throw new Error('Salvataggio preciso non disponibile: ricarica il gestionale');
        if (p.personalizzato) throw new Error('Questa voce extra va modificata dalla relativa scheda');
        if (acquistoConfermato(p.id) || pezzoPreso(magazzinoDellaRiga(p.id,{tipo:p.tipo,ean:p.ean,fornitore:p.fornitore})))
            throw new Error('Acquisto o prelievo già confermato: storico protetto');
        const c = bersaglioCambioPreciso(p, componentiSalvati(p.id));
        if (acquistoParziale(c,proprietaOrdine(p.id)[K_ACQUISTI_PARZIALI]))
            throw new Error('Pezzo già ordinato: usa lo storico acquisti');
        const plan = { expected: { id: c.id ?? null, type:c.type, ean:c.ean, supplier:c.supplier || '', quantity:Number(c.quantity) || 1 },
            replacement: { ean:d.codice, name:d.descrizione || d.codice, supplier:d.fornitore, quantity:Math.max(1,Number(d.quantita) || Number(c.quantity) || 1) }, source };
        if (source === 'manuale' && d.costoUnitario != null) {
            plan.costoOrdine = {chiave:chiaveCostoOrdine(c.type,d.codice,d.fornitore), unitario:d.costoUnitario};
        }
        const ambito = ['allocation_plan','manuale'].includes(source) ? {foglio:p.foglio, chiaveAcquisto:p.chiaveAcquisto} : {};
        const result = await window.SupabaseDB.replacePurchaseComponent(String(p.id), {...plan,...ambito});
        if (!result?.component || chiave(result.component.ean) !== chiave(d.codice) ||
            String(result.component.supplier || '').toUpperCase() !== String(d.fornitore || '').toUpperCase() ||
            Number(result.component.quantity || 1) !== plan.replacement.quantity ||
            source === 'manuale' && result.component.name !== d.descrizione)
            throw new Error('La sostituzione non risulta confermata dal database');
        if (plan.costoOrdine) {
            const costoSalvato = result.customProperties?.[K_COSTI_ORDINE]?.[plan.costoOrdine.chiave];
            if (costoSalvato?.ambito !== 'ordine' || costoSalvato.unitario !== d.costoUnitario)
                throw new Error('Il costo non risulta confermato dal database: ricarica la distinta');
        }
        const lista = componentiSalvati(p.id), index = lista.indexOf(c);
        if (index >= 0) lista[index] = { ...c, ...result.component };
        if (result.customProperties && typeof processedOrdersCache !== 'undefined' && processedOrdersCache[p.id]) {
            processedOrdersCache[p.id].customProperties=result.customProperties;processedOrdersCache[p.id].custom_properties=result.customProperties;
        }
        pulisciModificheLocali(p.id,p.tipo);
        return result.component;
    }

    function salvaCambio(d, scelti, source = 'buyer_desk') {
        return salvaCambiAcquisto((scelti || []).filter(Boolean).map(p => ({p, d})), source);
    }

    async function ricaricaSchedeAcquisto() {
        if (typeof loadProcessedOrdersFromDB === 'function') await loadProcessedOrdersFromDB();
        const n = riepilogo.n || (typeof getActiveWorksheetTab === 'function' ? getActiveWorksheetTab() : null);
        if (typeof renderProcessedOrders === 'function' && typeof getFilteredProcessedOrdersMap === 'function' && typeof processedOrdersMap !== 'undefined' && n)
            await renderProcessedOrders(getFilteredProcessedOrdersMap(processedOrdersMap,n));
        const inizio = Date.now();
        while (Date.now()-inizio < 20000 && typeof isProcessedOrdersViewLoading === 'function' && isProcessedOrdersViewLoading())
            await new Promise(r => setTimeout(r,500));
    }

    async function salvaCambiAcquisto(cambi, source, aggiorna) {
        let fatti = 0; const falliti = [], riusciti = [];
        const unici = [...new Map(cambi.map(({p,d}) => [p.chiaveAcquisto || JSON.stringify([p.id,p.tipo,p.ean,p.fornitore,p.componentId]),{p,d}])).values()];
        aggiorna?.({fase:'salvataggio', totale:unici.length});
        for (const {p,d} of unici) {
            try { await sostituisciAcquisto(p,d,source); fatti++; riusciti.push({p,d}); }
            catch(e) { falliti.push(`${p.ordine || p.id} · ${p.tipo}: ${e.message}`); }
            aggiorna?.({fatti, falliti:falliti.length, elaborati:fatti+falliti.length});
        }
        const costi = leggiLS(K_COSTI, {});
        let costiAggiornati = false;
        for (const {p,d} of riusciti) {
            const q = quotazioneScelta(d);
            if (q.costo_unitario == null) continue;
            costi[chiaveCostoOrdine(p.tipo, d.codice, d.fornitore)] = { unitario:q.costo_unitario, il:q.prezzo_il, fonte:'buyer_desk' };
            costiAggiornati = true;
        }
        if (costiAggiornati) scriviLS(K_COSTI, costi);
        cambio.riga = null;
        const esito = `${fatti} di ${unici.length} componenti aggiornati${falliti.length ? ' · ' + falliti.join('; ') : ''}`;
        if (!aggiorna) avvisa(esito, falliti.length ? 'error' : 'success');
        if (!fatti && !aggiorna) return {fatti,falliti};
        aggiorna?.({fase:'aggiornamento'});
        try {
            await ricaricaSchedeAcquisto();
        } catch(e) { console.warn('[ACCOPPIAMENTO] ricarica schede',e); }
        if (riepilogo.modo === 'auto') await renderRiepilogoAuto();
        if (aggiorna) avvisa(esito, falliti.length ? 'error' : 'success');
        return {fatti,falliti};
    }

    async function modificaEsclusioneAcquisto(riga, excluded) {
        if (!riga?.pezzi?.length) return;
        if (!window.SupabaseDB?.setProcurementExclusion) throw new Error('Salvataggio esclusioni non disponibile: ricarica il gestionale');
        let fatti=0; const falliti=[];
        for (const p of riga.pezzi) {
            try {
                const cp = await window.SupabaseDB.setProcurementExclusion(String(p.id), { key:p.chiaveAcquisto,
                    tipo:p.tipo,ean:p.ean,fornitore:p.fornitore,componentId:p.componentId,quantita:p.quantita,
                    foglio:p.foglio || riepilogo.n,excluded, personalizzato:!!p.personalizzato });
                if (typeof processedOrdersCache !== 'undefined' && processedOrdersCache[p.id]) {
                    processedOrdersCache[p.id].customProperties=cp;processedOrdersCache[p.id].custom_properties=cp;
                }
                fatti++;
            } catch(e) { falliti.push(`${p.ordine || p.id}: ${e.message}`); }
        }
        avvisa(`${fatti} voci ${excluded ? 'escluse solo dagli acquisti' : 'reincluse negli acquisti'}. Distinte invariate.${falliti.length ? ' ' + falliti.join('; ') : ''}`,falliti.length ? 'error' : 'success');
        if (riepilogo.modo === 'auto') await renderRiepilogoAuto();
        return {fatti,falliti};
    }

    function bersaglioDallaScheda(id,r) {
        const componente = componenteDistinta(id,r);
        const foglio = scrivaniaAttiva();
        if (componente?.id == null || !foglio) throw new Error('Riga cambiata o ambigua: ricarica la scheda');
        return identitaAcquisto({id,foglio},r,componente);
    }

    async function apriModificaManuale(id,r) {
        return modificaProdottoNelleDistinte(r,[bersaglioDallaScheda(id,r)]);
    }

    async function modificaProdottoNelleDistinte(r, pezzi) {
        const candidati = pezzi.filter(p=>p.componentId != null && !p.personalizzato);
        if (!candidati.length) throw new Error('Riga cambiata o ambigua: aggiorna il riepilogo.');
        const singola = candidati.length === 1;
        const etichetta = p => `${esc(p.ordine)} · E${esc(p.foglio)} · ${p.quantita} × ${esc(p.nome || p.ean)}`;
        const elenco = singola ? `<p>${etichetta(candidati[0])}</p>` :
            '<p>Seleziona le distinte da aggiornare.</p>' + candidati.map((p,i)=>
                `<label class="acc-acq-pc"><input type="checkbox" data-modifica-pc="${i}"> ${etichetta(p)}</label>`).join('');
        const box = await finestra('Modifica prodotto',
            `<label>Descrizione <input data-nome maxlength="240" value="${esc(r.descrizione || r.nome)}"></label>` +
            `<label>Fornitore <input data-fornitore maxlength="100" value="${esc(r.fornitore)}"></label>` +
            '<label>Codice del prodotto (facoltativo) <input data-codice maxlength="180"></label>' +
            '<label>Prezzo pagato per pezzo (€) <input data-prezzo-pagato inputmode="decimal" maxlength="24"></label>' +
            '<label>Importo inserito <select data-iva-pagato aria-label="Importo inserito"><option value="netto">IVA esclusa</option><option value="inclusa">IVA inclusa</option></select></label>' +
            '<p>Il prezzo è facoltativo e aggiorna i conti delle sole distinte selezionate.</p><p data-netto-pagato role="status" hidden></p>' + elenco +
            '<p data-modifica-errore role="alert"></p>',
            'Salva modifica','Annulla', corpo=>{
                const prezzo = corpo.querySelector('[data-prezzo-pagato]');
                const iva = corpo.querySelector('[data-iva-pagato]');
                const netto = corpo.querySelector('[data-netto-pagato]');
                const errore = corpo.querySelector('[data-modifica-errore]');
                const aggiornaNetto = () => {
                    const unitario = nettoPagato(prezzo.value,iva.value === 'inclusa');
                    netto.hidden = unitario == null;
                    netto.textContent = unitario == null ? '' : `Costo netto nel conto: ${eur(unitario)} per pezzo.`;
                    errore.textContent = '';
                };
                prezzo.addEventListener('input',aggiornaNetto);
                iva.addEventListener('change',aggiornaNetto);
                corpo.closest('.acc-finestra-box').querySelector('[data-si]').addEventListener('click', e=>{
                    if (!corpo.querySelector('[data-nome]').value.trim() || !corpo.querySelector('[data-fornitore]').value.trim() ||
                        (!singola && !corpo.querySelector('[data-modifica-pc]:checked'))) {
                        errore.textContent = 'Inserisci descrizione e fornitore e seleziona almeno una distinta.';
                    } else if (prezzo.value.trim() && nettoPagato(prezzo.value,iva.value === 'inclusa') == null) {
                        errore.textContent = 'Inserisci un prezzo valido, per esempio 219,90.';
                    } else return;
                    e.stopImmediatePropagation();
                },true);
            });
        if (!box) return;
        const descrizione=box.querySelector('[data-nome]').value.trim();
        const fornitore=box.querySelector('[data-fornitore]').value.trim().toUpperCase();
        const codiceInserito=box.querySelector('[data-codice]').value.trim();
        const costoUnitario=nettoPagato(box.querySelector('[data-prezzo-pagato]').value,box.querySelector('[data-iva-pagato]').value === 'inclusa');
        const scelti = singola ? candidati : [...box.querySelectorAll('[data-modifica-pc]:checked')].map(b=>candidati[Number(b.dataset.modificaPc)]);
        return salvaCambiAcquisto(scelti.map(p=>{
            const salvato = componentiSalvati(p.id).find(c=>String(c.id) === String(p.componentId));
            const stessoProdotto = salvato?.name === descrizione && String(salvato.supplier || '').toUpperCase().trim() === fornitore;
            const codice = codiceInserito || (stessoProdotto ? p.ean : descrizione.slice(0,180));
            return {p,d:{codice,descrizione,fornitore,quantita:p.quantita,costoUnitario}};
        }),'manuale');
    }

    async function escludiDallaScheda(id,r) {
        const p = bersaglioDallaScheda(id,r);
        if (!r.esclusa && !await finestra('Escludi dagli acquisti',
            `<p>${esc(r.descrizione || r.ean)} resta nella distinta di montaggio. Puoi reincluderlo quando vuoi.</p>`,
            'Escludi dagli acquisti','Annulla')) return;
        await modificaEsclusioneAcquisto({pezzi:[p]},!r.esclusa);
        await aggiornaOrdine(id);
    }

    function pezziPerRegistrazione(invio) {
        return (invio?.gruppi || []).flatMap(g=>g.righe.flatMap(r=>(r.pezzi || [])
            .filter(p=>p.componentId != null && !p.personalizzato).map(p=>({...p,nome:r.descrizione,
                quantitaInBozzaModificata:r.quantitaFabbisogno != null}))));
    }

    function pezziDaRegistrareFornitore(f, contatti, bozza) {
        if (f.nome === 'MAGAZZINO' || f.nome === DA_SCEGLIERE) return [];
        const invii = contattiOrdini(contatti)?.invii || [];
        const unici = new Map();
        const modificate = new Set(raggruppaReferenzeAcquisto(f.righe.filter(rigaOrdinabile))
            .filter(r=>modificaBozzaDellaRiga(r,bozza)).flatMap(r=>r.vistaRighe || [r]));
        for (const r of f.righe) {
            if (r.daApplicare || r.daDecidere || r.categoriaIncoerente) continue;
            const canale = invii.find(x => contattoDelFornitore(x, f.nome) && contattoPerCategoria(x, r.categoria))?.nome || f.nome;
            for (const p of r.pezzi || []) {
                if (p.componentId == null || p.personalizzato || String(p.fornitore || '').trim().toUpperCase() !== f.nome) continue;
                unici.set(JSON.stringify([p.id, p.componentId]), {...p, nome:r.descrizione, canale,
                    quantitaInBozzaModificata:modificate.has(r)});
            }
        }
        return [...unici.values()];
    }

    async function registraDallaScheda(id,r) {
        const p = bersaglioDallaScheda(id,r);
        await registraAcquisti(r.fornitore,[{...p, costoProposto:r.costo, nome:r.descrizione || r.nome,
            registrato:r.acquistato}],!!r.acquistato);
    }

    let salvataggioAcquisti = false;
    async function salvaSostituzioneRegistrata(v) {
        const {p, sostituzione:d, stato, costo, canale, riferimento} = v;
        const result = await window.SupabaseDB.replacePurchaseComponent(String(p.id), {
            expected:{id:p.componentId,type:p.tipo,ean:p.ean,supplier:p.fornitore,quantity:p.quantita},
            replacement:{ean:d.codice,name:d.descrizione,supplier:d.fornitore,quantity:p.quantita},
            source:'registro_acquisti', foglio:p.foglio, chiaveAcquisto:p.chiaveAcquisto,
            registrazione:{stato,costo,canale,riferimento,precedente:p.registrato?.il || null}
        });
        const c = result?.component, registro = result?.customProperties?.[K_ACQUISTI_PARZIALI]?.[p.componentId];
        if (!c || String(c.id) !== String(p.componentId) || c.ean !== d.codice || c.name !== d.descrizione ||
            c.supplier !== d.fornitore || Number(c.quantity || 1) !== p.quantita || registro?.stato !== stato ||
            stato === 'pagato' && registro.costo !== costo)
            throw new Error('Sostituzione e acquisto da verificare: ricarica il riepilogo');
        const lista = componentiSalvati(p.id), indice = lista.findIndex(x => String(x.id) === String(p.componentId));
        if (indice >= 0) lista[indice] = {...lista[indice],...c};
        if (typeof processedOrdersCache !== 'undefined' && processedOrdersCache[p.id]) {
            processedOrdersCache[p.id].customProperties=result.customProperties;
            processedOrdersCache[p.id].custom_properties=result.customProperties;
        }
        pulisciModificheLocali(p.id,p.tipo);
    }

    async function salvaRegistrazioni(voci) {
        if (salvataggioAcquisti) throw new Error('Registrazione acquisti già in corso');
        const db=window.SupabaseDB;
        if (!db?.savePartialPurchases) throw new Error('Registrazione acquisti non disponibile: ricarica il gestionale');
        const gruppi = new Map();
        for (const v of voci) {
            if (!gruppi.has(v.p.id)) gruppi.set(v.p.id,[]);
            gruppi.get(v.p.id).push(v);
        }
        salvataggioAcquisti=true;
        let contate=0, sostituite=0; const errori=[];
        try {
            for (const [id,lista] of gruppi) {
                try {
                    for (const v of lista.filter(x => x.sostituzione)) {
                        await salvaSostituzioneRegistrata(v);
                        contate += v.p.quantita;
                        sostituite++;
                    }
                    const residue = lista.filter(x => !x.sostituzione);
                    if (!residue.length) continue;
                    const cp=await db.savePartialPurchases(id,residue.map(({p,stato,costo,canale,riferimento})=>({
                        id:p.componentId,type:p.tipo,ean:p.ean,supplier:p.fornitore,quantity:p.quantita,
                        stato,costo,canale,riferimento,precedente:p.registrato?.il
                    })),lista[0].p.foglio);
                    if (typeof processedOrdersCache !== 'undefined' && processedOrdersCache[id]) {
                        processedOrdersCache[id].customProperties=cp;
                        processedOrdersCache[id].custom_properties=cp;
                    }
                    contate+=residue.reduce((n,x)=>n+x.p.quantita,0);
                } catch(e) { errori.push(`#${id}: ${e.message}`); }
            }
            if (sostituite) {
                try { await ricaricaSchedeAcquisto(); }
                catch (e) { errori.push('Acquisti salvati, ricarica schede non riuscita: ' + e.message); }
            }
            avvisa(`${contate} pezzi aggiornati${sostituite ? ' · distinte aggiornate per ' + sostituite + ' righe' : ''}${errori.length?' · '+errori.join('; '):''}`,errori.length?'error':'success');
            if (riepilogo.modo==='auto' && riepilogo.ultimo && document.querySelector('.tab-button.active[data-tab="suppliers"]'))
                await renderRiepilogoAuto();
            else await Promise.all([...gruppi.keys()].map(id=>aggiornaOrdine(id)));
        } finally { salvataggioAcquisti=false; }
    }

    function stessoArticoloRegistrazione(a, b) {
        return a.tipo === b.tipo && chiave(a.ean) === chiave(b.ean) &&
            String(a.fornitore || '').trim().toUpperCase() === String(b.fornitore || '').trim().toUpperCase() &&
            a.foglio === b.foglio && b.componentId != null && !b.personalizzato && !b.congelato && b.registrato?.stato !== 'pagato';
    }

    function canaleSostituzioneRegistrata(p, d, canale, contatti) {
        if (d.fornitore === String(p.fornitore || '').trim().toUpperCase()) return p.canale || canale;
        return (contattiOrdini(contatti)?.invii || []).find(x => contattoDelFornitore(x,d.fornitore) &&
            contattoPerCategoria(x,categoriaScheda(p.tipo)))?.nome || d.fornitore;
    }

    async function modificaArticoloRegistrazione(body, pezzi, indice, sostituzioni) {
        const origine = pezzi[indice], attuale = sostituzioni.get(indice);
        const gruppo = pezzi.map((p,i) => ({p,i})).filter(({p}) => stessoArticoloRegistrazione(origine,p));
        const costo = numeroCosto(body.querySelector(`[data-acq-costo="${indice}"]`).value);
        const scelte = gruppo.map(({p,i}) => `<label class="acc-acq-pc"><input type="checkbox" data-sost-pc="${i}" checked> ` +
            `${esc(p.ordine)} · E${p.foglio} · ${p.quantita} × ${esc(p.nome || p.ean)}</label>`).join('');
        const editor = await finestra('Modifica articolo nelle distinte',
            `<p>Articolo attuale <b>${esc(origine.nome || origine.ean)}</b> · ${esc(origine.fornitore)} · ${esc(origine.ean)}</p>` +
            `<label>Nuovo componente <input data-sost-nome maxlength="240" required value="${esc(attuale?.descrizione || origine.nome)}"></label>` +
            `<label>Fornitore <input data-sost-fornitore maxlength="100" required value="${esc(attuale?.fornitore || origine.fornitore)}"></label>` +
            `<label>Codice nuovo articolo (facoltativo) <input data-sost-codice maxlength="180" value="${esc(attuale?.codice || '')}"></label>` +
            `<label>Costo unitario <input data-sost-costo type="text" inputmode="decimal" required value="${costo == null ? '' : esc(String(tonda(costo / origine.quantita)).replace('.',','))}"></label>` +
            '<label>Importo <select data-sost-iva><option value="1">Netto, IVA esclusa</option><option value="1.22">IVA 22% inclusa</option></select></label>' +
            `<p>Conferma i PC da aggiornare con questo componente e costo.</p>${scelte}` +
            '<p>Le distinte saranno aggiornate premendo «Registra selezionati» nel registro acquisti.</p><p data-sost-errore role="alert"></p>',
            'Conferma modifica per i PC selezionati','Annulla', box => {
                box.closest('.acc-finestra-box').querySelector('[data-si]').addEventListener('click', e => {
                    const valido = ['[data-sost-nome]','[data-sost-fornitore]'].every(s => box.querySelector(s).value.trim()) &&
                        numeroCosto(box.querySelector('[data-sost-costo]').value) != null && box.querySelector('[data-sost-pc]:checked');
                    if (!valido) {
                        e.stopImmediatePropagation();
                        box.querySelector('[data-sost-errore]').textContent = 'Inserisci nome, fornitore, costo e seleziona almeno un PC.';
                    }
                }, true);
            });
        if (!editor || !body.isConnected) return;
        const descrizione = editor.querySelector('[data-sost-nome]').value.trim();
        const d = {descrizione, fornitore:editor.querySelector('[data-sost-fornitore]').value.trim().toUpperCase(),
            codice:editor.querySelector('[data-sost-codice]').value.trim() || descrizione.slice(0,180)};
        const unitario = numeroCosto(editor.querySelector('[data-sost-costo]').value) / Number(editor.querySelector('[data-sost-iva]').value);
        for (const input of editor.querySelectorAll('[data-sost-pc]:checked')) {
            const i = Number(input.dataset.sostPc), p = pezzi[i];
            sostituzioni.set(i,d);
            body.querySelector(`[data-acq="${i}"]`).checked = true;
            body.querySelector(`[data-acq-nome="${i}"]`).textContent = `${d.descrizione} · ${d.fornitore} (era ${p.nome || p.ean})`;
            body.querySelector(`[data-acq-costo="${i}"]`).value = String(tonda(unitario * p.quantita)).replace('.',',');
        }
    }

    async function registraAcquisti(canale,pezzi,soloPagamento=false) {
        if (!pezzi.length || salvataggioAcquisti) return;
        const sostituzioni = new Map();
        const contenuto = pezzi.map((p, i) => {
            const costo = p.registrato?.costo ?? p.registrato?.costo_previsto ?? p.costoProposto;
            return `<div class="acc-fin-riga acc-acq-riga"><label><input type="checkbox" data-acq="${i}"${p.quantitaInBozzaModificata?'':' checked'}> ` +
                `<strong>${esc(p.ordine)}</strong> · ${p.quantita} × <span data-acq-nome="${i}">${esc(p.nome || p.ean)} · ${esc(p.fornitore)}</span></label>` +
                (!p.congelato && p.registrato?.stato !== 'pagato' ? `<button type="button" class="acc-acq-matita" data-acq-modifica="${i}" title="Modifica articolo e costo nelle distinte" aria-label="Modifica ${esc(p.nome || p.ean)} per ${esc(p.ordine)}">✎</button>` : '') +
                `<input type="text" inputmode="decimal" aria-label="Totale netto ${esc(p.ordine)} ${esc(p.tipo)}" data-acq-costo="${i}" value="${costo == null ? '' : esc(String(costo).replace('.',','))}"></div>`;
        }).join('');
        const statoInput = soloPagamento ? '<p>Registra gli importi netti pagati.</p>' :
            '<label>Stato <select data-stato><option value="pagato">Acquistato e pagato</option><option value="ordinato">Ordinato, da pagare</option></select></label>';
        const controlli=pezzi.length>1 ? '<div><button type="button" data-acq-tutti>Seleziona tutti</button> <button type="button" data-acq-nessuno>Deseleziona tutti</button></div>' : '';
        const box=await finestra(`Registra acquisto · ${esc(canale || 'fornitore')}`,
            `<p>Seleziona i pezzi che hai ordinato. Le righe registrate escono dalle prossime bozze e restano nello storico.</p>${statoInput}` +
            '<label>Riferimento ordine / fattura (facoltativo) <input data-riferimento maxlength="150"></label>' +
            '<p>Importi netti IVA esclusa, totali per riga. Controlla quelli proposti.</p>' +
            (pezzi.some(p=>p.quantitaInBozzaModificata) ? '<p>Se hai cambiato la quantità in bozza, spunta le singole distinte coperte dai pezzi acquistati.</p>' : '') + controlli + contenuto,
            'Registra selezionati','Annulla',body=>{
                const spunta = checked => body.querySelectorAll('[data-acq]').forEach(x=>x.checked=checked);
                body.querySelector('[data-acq-tutti]')?.addEventListener('click',()=>spunta(true));
                body.querySelector('[data-acq-nessuno]')?.addEventListener('click',()=>spunta(false));
                body.querySelectorAll('[data-acq-modifica]').forEach(b => b.addEventListener('click', async () => {
                    b.disabled=true;
                    try { await modificaArticoloRegistrazione(body,pezzi,Number(b.dataset.acqModifica),sostituzioni); }
                    catch(e) { avvisa(e.message,'error'); }
                    finally { b.disabled=false; }
                }));
            });
        if (!box) return;
        const stato=box.querySelector('[data-stato]')?.value || 'pagato';
        const voci=[...box.querySelectorAll('[data-acq]:checked')].map(b=>{
            const i=Number(b.dataset.acq);
            const d = sostituzioni.get(i);
            return {p:pezzi[i],sostituzione:d,stato,canale:d ? canaleSostituzioneRegistrata(pezzi[i],d,canale) : pezzi[i].canale || canale,riferimento:box.querySelector('[data-riferimento]').value.trim(),
                costo:numeroCosto(box.querySelector(`[data-acq-costo="${i}"]`).value)};
        });
        if (voci.some(v => (stato==='pagato' || v.sostituzione) && v.costo==null)) throw new Error('Inserisci l’importo netto per ogni riga selezionata');
        if (voci.length) await salvaRegistrazioni(voci);
    }

    function htmlAcquistiRegistrati(r) {
        if (!r.registrati?.length) return '';
        const n=r.registrati.reduce((tot,p)=>tot+p.quantita,0);
        return `<details class="acc-rf-excluded"><summary>Acquisti registrati (${n} pz)</summary>` +
            r.registrati.map(htmlAcquistoRegistrato).join('') + '</details>';
    }

    function htmlAcquistoRegistrato(p, i) {
        return `<div class="acc-rf-registrato"><b>${esc(p.ordine)} · ${esc(p.registrato.canale || p.fornitore)}</b> · ${p.quantita} × ${esc(p.nome)}` +
            `<small>${p.registrato.stato === 'pagato' ? 'Pagato · ' + eur(p.registrato.costo) : 'Ordinato, da pagare' + (Number.isFinite(p.registrato.costo_previsto) ? ' · concordato ' + eur(p.registrato.costo_previsto) : '')} · ${esc(dataBreve(p.registrato.il))}` +
            `${p.registrato.riferimento ? ' · ' + esc(p.registrato.riferimento) : ''}</small>` +
            (!p.congelato && p.registrato.stato === 'ordinato' ? `<button class="acc-rf-azione" type="button" data-rf-paga="${i}">Segna pagato</button>` : '') +
            (!p.congelato ? `<button class="acc-rf-azione" type="button" data-rf-annulla-acquisto="${i}">Rimetti da ordinare</button>` : '') + '</div>';
    }

    function cambiDaProposte(righe) {
        return righe.flatMap(r => r.pezzi.map(p => {
            const a = p.proposta || r.proposta;
            return {p, d:{...a, prezzo:a.quantita ? a.costo/a.quantita : a.costo}};
        }));
    }

    function riepilogoProposteDaApplicare(righe) {
        return righe.map(r => `<div class="acc-fin-riga"><div><strong>${r.quantita} × ${esc(r.descrizione)} · ${esc(r.codice)}</strong> · ${eur(r.costo)} netti` +
            `<details${r.pezzi.length <= 3 ? ' open' : ''}><summary>Distinte coinvolte (${r.pezzi.length})</summary>` +
            r.pezzi.map(p => `<p>${esc(p.ordine)} · ${esc(p.tipo)} · ${esc(p.ean)} → ${(p.proposta || r.proposta).quantita} × ${esc(r.codice)}</p>`).join('') +
            '</details></div></div>').join('');
    }

    let confermaFornitoreInCorso = null;
    let ultimoEsitoConfermaProposte = null;
    const statoConfermaProposte = () => confermaFornitoreInCorso ? {...confermaFornitoreInCorso} : null;

    function testoStatoConfermaProposte() {
        const s = confermaFornitoreInCorso;
        if (!s) return ultimoEsitoConfermaProposte?.foglio === riepilogo.n ? ultimoEsitoConfermaProposte?.testo || '' : '';
        if (s.fase === 'revisione') return `${s.fornitore} · In revisione`;
        if (s.fase === 'verifica') return `${s.fornitore} · Verifica prezzi e disponibilità in corso`;
        if (s.fase === 'aggiornamento') return `${s.fornitore} · Ricarico distinte e bozze`;
        return `${s.fornitore} · Salvataggio in corso · ${s.elaborati}/${s.totale} elaborati${s.falliti ? ` · ${s.falliti} da verificare` : ''}`;
    }

    function htmlStatoConfermaProposte() {
        const testo = testoStatoConfermaProposte();
        return `<p class="acc-nota acc-rf-progress" data-rf-progress role="status"${testo ? '' : ' hidden'}>${esc(testo)}</p>`;
    }

    function aggiornaStatoConfermaProposte() {
        if (typeof document === 'undefined' || !document.querySelectorAll) return;
        const s = confermaFornitoreInCorso;
        const testo = testoStatoConfermaProposte();
        for (const el of document.querySelectorAll('[data-rf-progress]')) {
            if (el.textContent !== testo) el.textContent = testo;
            el.hidden = !testo;
        }
        const selettore = '[data-rf-applica-fornitore],[data-rf-applica],[data-rf-cambia],[data-rf-cambia-gruppo],' +
            '[data-rf-modifica-prodotto],[data-rf-escludi],[data-rf-escludi-gruppo],[data-rf-ripristina],[data-rf-forn],[data-rf-cat],[data-rf-email],[data-rf-ricalcola],[data-rf-registra],[data-rf-registra-fornitore],[data-rf-paga],[data-rf-annulla-acquisto]';
        for (const b of document.querySelectorAll(selettore)) {
            if (s && !b.disabled) {
                b.disabled = true;
                b.dataset.rfBusy = '1';
            } else if (!s && b.dataset.rfBusy) {
                b.disabled = false;
                delete b.dataset.rfBusy;
            }
            if (s && b.dataset.rfApplicaFornitore) {
                b.dataset.rfEtichetta ||= b.textContent;
                const label = b.dataset.rfApplicaFornitore === s.fornitore ? testo : `Attendi ${s.fornitore}`;
                if (b.textContent !== label) b.textContent = label;
            } else if (!s && b.dataset.rfEtichetta) {
                b.textContent = b.dataset.rfEtichetta;
                delete b.dataset.rfEtichetta;
            }
        }
    }

    async function duranteConfermaProposte(fornitore, operazione) {
        if (confermaFornitoreInCorso) {
            avvisa(`Attendi: ${testoStatoConfermaProposte()}`, 'info');
            return;
        }
        const foglio = riepilogo.n;
        ultimoEsitoConfermaProposte = null;
        confermaFornitoreInCorso = {fornitore, fase:'revisione', totale:0, fatti:0, falliti:0, elaborati:0};
        const aggiorna = dati => {
            Object.assign(confermaFornitoreInCorso, dati);
            aggiornaStatoConfermaProposte();
        };
        try {
            aggiornaStatoConfermaProposte();
            const esito = await operazione(aggiorna);
            if (esito) {
                const totale = esito.fatti + esito.falliti.length;
                ultimoEsitoConfermaProposte = {foglio, testo:`${fornitore} · ${esito.fatti}/${totale} componenti aggiornati` +
                    (esito.falliti.length ? ` · ${esito.falliti.length} da verificare` : '')};
            }
            return esito;
        } catch (e) {
            ultimoEsitoConfermaProposte = {foglio, testo:`${fornitore} · ${e.message}`};
            throw e;
        } finally {
            confermaFornitoreInCorso = null;
            aggiornaStatoConfermaProposte();
        }
    }

    async function confermaPropostaAcquisto(riga) {
        if (!propostaConfermabile(riga)) return;
        const corpo = riepilogoProposteDaApplicare([riga]) + '<p>Salvi la proposta nella distinta. L’acquisto e l’invio della bozza sono passaggi separati.</p>';
        return duranteConfermaProposte(riga.fornitore, async aggiorna => {
            if (!await finestra('Conferma il piano acquisti',corpo,'Applica alle distinte','Annulla')) return;
            if (!propostaConfermabile(riga)) throw new Error('La proposta è cambiata o scaduta: ricalcola il riepilogo');
            return salvaCambiAcquisto(cambiDaProposte([riga]), 'allocation_plan', aggiorna);
        });
    }

    async function confermaProposteFornitore(f, leggi = () => carica(true)) {
        const righe = (f?.righe || []).filter(propostaConfermabile);
        if (!righe.length) return;
        const {token, n:foglio, modo} = riepilogo;
        const quantita = righe.reduce((n,r) => n+r.quantita, 0);
        const costo = righe.reduce((n,r) => n+r.costo, 0);
        const bloccate = f.righe.filter(r => r.daApplicare && !propostaConfermabile(r)).reduce((n,r) => n+r.quantita, 0);
        const corpo = `<p><strong>${quantita} pezzi · ${eur(costo)} netti</strong></p>` + riepilogoProposteDaApplicare(righe) +
            (bloccate ? `<p>Pezzi da verificare: ${bloccate}. Restano in attesa.</p>` : '') +
            '<p>Salvi le proposte nelle distinte. L’acquisto e l’invio delle bozze sono passaggi separati.</p>';
        return duranteConfermaProposte(f.nome, async aggiorna => {
            if (!await finestra(`Applica le proposte di ${esc(f.nome)}`,corpo,'Applica tutte alle distinte','Annulla')) return;
            const cambi = cambiDaProposte(righe);
            aggiorna({fase:'verifica', totale:cambi.length});
            const dati = verificaListini(await leggi());
            if (token !== riepilogo.token || foglio !== riepilogo.n || modo !== riepilogo.modo || !righe.every(propostaConfermabile))
                throw new Error('Il riepilogo è cambiato o la proposta è scaduta: ricalcola prima di confermare');
            const chiavi = new Set(), referenze = new Set();
            for (const {p,d} of cambi) {
                const k = JSON.stringify([p.id, p.componentId ?? p.chiaveAcquisto]);
                const attuale = pezzoAutoDelTipo(pcAutomatico(dati, p.id), p.tipo)?.auto;
                const ref = chiaveStockAcquisto(d.fornitore,d.codice);
                if (chiavi.has(k) || !attuale || chiaveStockAcquisto(attuale.fornitore,attuale.codice) !== ref ||
                    Number(attuale.quantita || 1) !== Number(d.quantita) || tonda(Number(attuale.costo)) !== tonda(Number(d.costo)))
                    throw new Error(`${p.ordine} · ${p.tipo}: proposta cambiata, ricalcola il riepilogo`);
                chiavi.add(k);
                referenze.add(ref);
            }
            // Valida costi e stock condiviso soltanto per le referenze da confermare.
            const offerte = dati.offerte_ordinabili.filter(a => referenze.has(chiaveStockAcquisto(a.fornitore,a.codice)));
            validaScelte({...dati, offerte_ordinabili:offerte}, cambi.map(({p,d}) =>
                ({orderId:p.id, ordine:p.ordine, tipo:p.tipo, quantita:d.quantita, a:d})));
            const perReferenza = new Map(offerte.map(a => [chiaveStockAcquisto(a.fornitore,a.codice), a]));
            for (const {d} of cambi) {
                const offerta = perReferenza.get(chiaveStockAcquisto(d.fornitore,d.codice));
                for (const campo of ['stock_valid_until', 'price_valid_until']) {
                    if (offerta?.[campo] && (!d[campo] || Date.parse(offerta[campo]) < Date.parse(d[campo])))
                        d[campo] = offerta[campo];
                }
            }
            return salvaCambiAcquisto(cambi, 'allocation_plan', aggiorna);
        });
    }

    async function applicaScelta(d) {
        const riga = cambio.riga;
        if (!riga) return;
        for (const tipo of new Set((riga.pezzi || []).map(p => p.tipo))) verificaCategoriaAcquisto(tipo, d);
        // The bulk-offer editor and the manual-order form apply the choice in their draft.
        // Purchase-summary rows carry an allocation object in `proposta`.
        if (riga.proposta === true) {
            if (typeof riga.applica !== 'function') throw new Error('Finestra proposte non più disponibile: riapri il confronto');
            cambio.riga = null;
            return riga.applica(d);
        }
        if (riga.origine) return applicaSceltaScheda(d, riga);
        const pezzi = riga.pezzi.filter(p => p && p.id && p.tipo && !p.personalizzato);
        const nuovo = `${esc(d.fornitore)} <b>${esc(d.codice)}</b> ${esc(d.descrizione || '')}${d.prezzo != null && !isNaN(Number(d.prezzo)) ? ` · <b>${eur(Number(d.prezzo))}</b> netti` : ''}` +
            `${d.disponibilita ? ` <small>${esc(d.disponibilita)}</small>` : ''}`;
        const corpo = `<p>Al posto di <b>${esc(riga.codice || '')}</b> ${esc(riga.descrizione || '')} metto:</p><p>${nuovo}</p>` +
            `<p>Nelle schede di questi PC:</p>` + pezzi.map((p, i) => `<div class="acc-fin-riga"><label><input type="checkbox" data-pc="${i}" checked> ` +
                `<b>${esc(p.ordine || p.id)}</b> · ${esc(p.tipo)}: ${esc(p.fornitore)} ${esc(p.ean)}</label></div>`).join('') +
            `<p><small>La sostituzione aggiorna la distinta di montaggio degli stessi PC nelle scrivanie. I pezzi già acquistati o prelevati sono protetti e non vengono sovrascritti.</small></p>`;
        const c = await finestra(`🔁 Cambia ${esc(riga.codice || 'pezzo')}`, corpo, 'Cambia nelle schede', 'Annulla');
        if (!c) { cambio.riga = null; return; }                // annullato: per cambiare si riparte da «Cambia»
        const scelti = Array.from(c.querySelectorAll('input[data-pc]')).filter(x => x.checked).map(x => pezzi[parseInt(x.dataset.pc, 10)]);
        return salvaCambio(d, scelti);
    }

    if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('message', (ev) => {
            if (!sceltaValida(ev.origin, ev.data, ev.source)) return;
            applicaScelta(ev.data).catch(e => avvisa('Cambio non riuscito: ' + (e && e.message ? e.message : e), 'error'));
        });
    }

    // Pulsante del riepilogo fornitori (E1–E4): la pagina si apre per quella scrivania, nella modalita' scelta l'ultima volta
    function collegaRiepilogo() {
        const b = document.getElementById('export-btn');
        if (!b || b.dataset.accRiepilogo) return;
        b.dataset.accRiepilogo = '1';
        // in fase di cattura: si legge la scrivania prima che il riepilogo manuale passi alla pagina dei fornitori
        b.addEventListener('click', () => {
            if (!catturaScrivania()) return;
            setTimeout(() => { mostraModo(leggiLS(K_MODO_RIEPILOGO, 'auto')).catch(e => console.warn('[ACCOPPIAMENTO] riepilogo', e)); }, 0);
        }, true);
    }

    async function aggiornaRiepilogoAlRitorno() {
        if (document.visibilityState !== 'visible' || riepilogo.modo !== 'auto' || riepilogo.inCaricamento ||
            !riepilogo.ultimo || riepilogo.verificaInCorso || Date.now() - riepilogo.riletturaIl < 30_000 ||
            salvataggioAcquisti || confermaFornitoreInCorso || document.querySelector('.acc-finestra') ||
            !document.querySelector('#suppliers-container.active')) return;
        riepilogo.verificaInCorso = true;
        try { await renderRiepilogoAuto(false, true, true); }
        finally { riepilogo.verificaInCorso = false; }
    }

    function apriAutomatico(idOrdine) {
        const btn = document.querySelector('.tab-button[data-tab="automatico"]');
        if (btn) btn.click();
        setTimeout(() => {
            const el = document.querySelector(`.acc-ordine[data-ordine="${CSS.escape(String(idOrdine))}"]`);
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 600);
    }

    function collegaTab() {
        const btn = document.querySelector('.tab-button[data-tab="automatico"]');
        if (!btn || btn.dataset.accCollegato) return;
        btn.dataset.accCollegato = '1';
        btn.addEventListener('click', () => setTimeout(() => renderPagina(), 0));
    }
    const collega = () => { collegaTab(); collegaRiepilogo(); };
    if (typeof document !== 'undefined' && document.addEventListener) {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', collega);
        else collega();
        document.addEventListener('visibilitychange', aggiornaRiepilogoAlRitorno);
    }

    // ================================================================ PAGINA UPGRADE DEL CLIENTE (Antonio 07/10)
    // «Piuttosto che mandargli un messaggio lunghissimo WhatsApp ... una landing page personalizzata per quel cliente,
    // con il suo numero d'ordine e il suo nome, con tutte le proposte selezionabili ... e alla fine un checkout
    // personalizzato con tutte le rate». Solo le famiglie che si aggiungono dopo l'ordine della merce: mai schede madri,
    // case (gia' ordinati), processori, schede video, RAM, SSD o alimentatori. Il servizio upgrade-clienti (Cloudflare)
    // salva l'offerta, mostra la pagina minimalgamers.it/pages/aggiornamento-ordine e crea la cassa Shopify.
    const URL_UPGRADE_CLIENTI = 'https://upgrade-clienti.theminimalgamers.workers.dev';
    // 10/10: nuovo GPO «ESPERIENZA ASSEMBLAGGIO IN LIVE» (servizio da 100 €, costo interno 0) anche dopo l'ordine,
    // come nel servizio upgrade-clienti (LISTINI #187): senza questa voce il gestionale lo toglieva dalle proposte.
    const UPGRADE_AMMESSI = ['CONNETTIVITÀ', 'DISSIPATORE', 'VENTOLE RGB', 'SCATOLE COMPONENTI', 'ARCHIVIAZIONE AGGIUNTIVA',
        'SOFTWARE', 'ESPERIENZA ASSEMBLAGGIO IN LIVE'];

    function upgradeAmmessi(lista) {
        return (Array.isArray(lista) ? lista : [])
            .filter(u => u && UPGRADE_AMMESSI.includes(String(u.categoria || '').trim().toUpperCase()));
    }

    // Tutte le alternative, non soltanto «consigliato». Stesse guardie del servizio upgrade:
    // prezzo positivo, utile noto e non negativo, vera chiave GPO. Nessuna scelta preselezionata.
    function propostePaginaUpgrade(lista) {
        return upgradeAmmessi(lista).filter(u => {
            const differenza = Math.round(Number(u.differenza) * 100) / 100;
            const utile = u.utile == null || u.utile === '' ? NaN : Number(u.utile);
            return differenza > 0 && differenza < 3000 && Number.isFinite(utile) && utile >= 0 &&
                String(u.chiave || '').trim() && String(u.scelta || '').trim();
        });
    }

    // ordini sdoppiati del gestionale: «#4824.2» -> «#4824», id «6100….2» -> «6100…»
    function ordineDiShopify(order) {
        return { id: String(order?.originalOrderId || order?.id || '').split('.')[0],
            nome: String(order?.name || '').split('.')[0] };
    }

    function nomeDelCliente(order) {
        const t = String(order?.customerName || order?.billingName || '').trim();
        const primo = /undefined|^N\/A$/i.test(t) ? '' : t.split(/\s+/)[0] || '';
        return primo ? primo.charAt(0).toUpperCase() + primo.slice(1).toLowerCase() : '';
    }

    function richiestaPaginaUpgrade(order, pc, scelti, fps, pwd) {
        const o = ordineDiShopify(order);
        return {
            password: pwd || '', fps: Boolean(fps),
            ordine: { id: o.id, nome_ordine: o.nome,
                nome_cliente: String(order?.customerName || order?.billingName || '').trim().replace(/\s+/g, ' '),
                build: pc && pc.build && pc.build !== 'CONFIGURATORE' ? pc.build : '',
                riga: pc && Number.isInteger(pc.riga_shopify) ? pc.riga_shopify : pc && Number.isInteger(pc.riga) ? pc.riga : null,
                linea_id: pc?.linea_id || null, unita: Number.isInteger(pc?.unita) ? pc.unita : null },
            proposte: upgradeAmmessi(scelti).map(u => ({ categoria: u.categoria, scelta: u.scelta, attuale: u.attuale,
                differenza: u.differenza, utile: u.utile, consigliato: u.consigliato, motivo: u.motivo, chiave: u.chiave,
                multipla: u.multipla }))
        };
    }

    function messaggioPaginaUpgrade(order, url, pc, canale = 'whatsapp') {
        const nome = nomeDelCliente(order);
        const o = ordineDiShopify(order);
        const evidenzia = testo => canale === 'email' ? testo : `*${testo}*`;
        return [`Ciao${nome ? ' ' + nome : ''}! 👋`,
            `Il tuo PC GAMING dell'ordine ${o.nome} è ${evidenzia('FINALMENTE')} nelle fasi finali dell'assemblaggio. ` +
            "In primis, cogliamo l'occasione per ringraziarti di tutta la pazienza che hai avuto: " +
            'la tua collaborazione ci ha permesso di lavorare con costanza la grossa mole di ordini con cui ci interfacciamo ogni giorno! ' +
            `Vogliamo darti un PC GAMING spaziale, perciò abbiamo preparato una ${evidenzia('pagina personale solo per te')} 👇`,
            '',
            url,
            '',
            ...(pc?.pc_totale > 1 ? [`Questa pagina riguarda solo il PC ${pc.pc_numero} di ${pc.pc_totale}. Gli altri PC hanno una pagina separata.`, ''] : []),
            `${evidenzia('Al montaggio pensiamo noi')}, tu non dovrai preoccuparti di nulla. ` +
            `Gli ${evidenzia('upgrade')} sono tutti facoltativi; ${evidenzia('paghi solo quelli selezionati')} ` +
            `e potrai valutare le ${evidenzia('rate disponibili al checkout')} per rendere la tua build ancora più ${evidenzia('premium e definitiva')}.`,
            evidenzia('CHI PARTECIPA AGLI UPGRADE AVRÀ PRIORITÀ ASSOLUTA PER NOI') + ' ' +
            "per prepararci all'ottimizzazione finale e alla spedizione della tua build nei prossimi giorni!",
            '',
            'Apri il link e ascolta la guida 🎧',
            'TI ASPETTIAMO <3'].join('\n');
    }

    function messaggioEmailPaginaUpgrade(order, url, pc) {
        const o = ordineDiShopify(order);
        return {
            subject: `Il tuo PC GAMING: upgrade personali per l'ordine ${o.nome}` +
                (pc?.pc_totale > 1 ? ` · PC ${pc.pc_numero} di ${pc.pc_totale}` : ''),
            body: messaggioPaginaUpgrade(order, url, pc, 'email')
        };
    }

    async function chiamaUpgradeClienti(percorso, corpo, fetchFn) {
        const f = fetchFn || (typeof fetch !== 'undefined' ? fetch : null);
        const r = await f(URL_UPGRADE_CLIENTI + percorso, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(corpo) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || d.stato !== 'ok') throw new Error(d.stato || `HTTP ${r.status}`);
        return d;
    }

    function creaPaginaUpgrade(order, pc, scelti, fps, fetchFn) {
        return chiamaUpgradeClienti('/api/crea', richiestaPaginaUpgrade(order, pc, scelti, fps, password()), fetchFn);
    }

    async function statoPaginaUpgrade(order, fetchFn, pc) {
        const o = ordineDiShopify(order);
        if (Number.isInteger(pc?.unita)) {
            const chiave = String(order?.id || o.id);
            const d = await chiamaUpgradeClienti('/api/stato', { password: password() || '', pcs: [{
                chiave, id: o.id, linea_id: pc.linea_id || null,
                riga: Number.isInteger(pc.riga_shopify) ? pc.riga_shopify : pc.riga, unita: pc.unita }] }, fetchFn);
            return (d.pcs || {})[chiave] || null;
        }
        const d = await chiamaUpgradeClienti('/api/stato', { password: password() || '', ordini: [o.id] }, fetchFn);
        return (d.ordini || {})[o.id] || null;
    }

    function testoStatoPaginaUpgrade(s) {
        if (!s) return '';
        const data = (x) => x ? new Date(x).toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit' }) : '';
        if (s.pagata) return `✅ Upgrade PAGATO${s.pagata.ordine ? ' (' + s.pagata.ordine + ')' : ''}: ` +
            `${(s.scelte || []).join(', ')}${s.totale ? ' · ' + eur(s.totale) : ''}`;
        const parti = [s.aperture ? `aperta ${s.aperture} ${s.aperture === 1 ? 'volta' : 'volte'} (prima il ${data(s.aperta_il)})`
            : 'non ancora aperta'];
        if (s.rifiutata) parti.push('il cliente ha detto «no grazie»');
        else if ((s.scelte || []).length) parti.push(`scelte: ${s.scelte.join(', ')}${s.totale ? ' · ' + eur(s.totale) : ''}` +
            ' (non ancora pagate)');
        if (s.stato === 'scaduta') parti.push('scaduta');
        else parti.push(`valida fino al ${data(s.scade)}`);
        return `🔗 Pagina personale: ${parti.join(' · ')}`;
    }

    const api = { decora, pezzoModificato, aggiornaOrdine, carica, decifra, voceAutomatica, prezzoVendita, utile, chiave, pcContabile,costoHardwareFisso,
        idMappatura, scelteCliente, stato, renderPagina, riepilogoFornitori, costoPezzo, contiPc, pcAutomatico, parteDellUnita, dettaglioVendita,
        annota, inv, leggiInventario, quantitaMagazzino, pezzoPreso, prendiDalMagazzino, annullaDalMagazzino,
        impostaQuantita, boxMagazzino, rigaPezzo, cellaExcel, rigaConfrontoExcel, serviziPc,
        valutaObiettivo, rigaObiettivo, righeVendita, rigaUtile, dataBreve, rigaEsito, pezziDiversi,
        righePezziDiversi, cercaPerCodice, wattAlimentatore, utileConPezziGiusti, costoScheda, costoEquivalente,
        extraOrdine, righeExtra, contoOrdine, dettaglioPezzi, consigliato, costoMagazzino, prezzoAcquisto,
        acquistoConfermato, proposteOrdine, tabellaProposte, salvaPrezzi, barraScrivania, aggiornaScrivania,
        confermaScrivania, nomeOrdineScrivania, ambitoConferma, ultimiConti, URL_AGGIORNA_LISTINI, pulisciModificheLocali, pezziMigliori, sostitutoDaOrdine,
        indiceOfferte, invalidaIndiceOfferte, offertaOrdinabile, motivoScadenzaOfferta, verificaListini, attendiListini, validaScelte, proposteAccessori, richiediJson,
        chiaveCostoOrdine, costoInseritoOrdine, numeroCosto, salvaCostoInserito, apriCosto, pannelloCostiMancanti, costoRigaVerificato, offertaDelPezzo, prezzoConferma, ivaVendita, K_VENDITA_MANUALE,
        indiceCostiProdotto, costiProdotto, aliasCostoProdotto, aggiornaCorrezioniProdotto,
        nettoPagato, magazzinoDellaRiga, definizioneScorta, costoDelPrelievo, prelevaRiga,
        indiceSostituzioni, sostituzioneDefinitiva, sostituzioniProdotto, salvaSostituzioneDefinitiva, costoSostituzione, quotazioneScelta,
        costoInizialeEditor, pannelloCostiRiferimento, mpnEsplicito, quotazioniDellaRiga,
        disponibilitaRiga, segnaDisponibilitaRiga, statoAvvisoComponente, stile,
        acquistoSnapshot, salvaConfermaCompleta,
        aggiornaEconomiaAperta,
        sostitutoDaVoce, rispettaScheda, coloreRispettato, marcaRispettata, cercaPerScelta, sceltaUguale, vocePerCodice,
        K_ESCLUSIONI_ACQUISTO, sceltaEsplicitaAcquisto, nomeSceltaManuale, pianoRispettaSceltaEsplicita, identitaAcquisto, esclusioneAcquisto, nomeAcquisto, rigaOrdinabile, propostaAcquisto,
        bersaglioCambioPreciso, sostituisciAcquisto, modificaEsclusioneAcquisto, htmlEsclusioniAcquisto, confermaPropostaAcquisto, confermaProposteFornitore, statoConfermaProposte,
        pezzoDellaRiga, daOrdinare, testoOrdineFornitore, testoCategoria, htmlCategorieDaOrdinare, htmlLatoDaOrdinare,
        categoriaScheda, categoriaVoce, catturaScrivania, mostraModo, renderRiepilogoAuto, riepilogo,
        fasiAcquisti, htmlFasiAcquisti, htmlAcquistiAttivi, htmlStoricoAcquisti, htmlFuoriAcquisti, chiaveQuantitaBozza, righeBozzaAcquisti,
        htmlFornitoriDaOrdinare, pezziDaRegistrareFornitore, stessoArticoloRegistrazione, canaleSostituzioneRegistrata, registraAcquisti, salvaSostituzioneRegistrata, htmlRigaDaOrdinare, raggruppaReferenzeAcquisto, bersaglioReferenzaVista, linkAmazon, disegnaRiepilogo, apriCambio, sceltaValida, applicaScelta,
        cambio, ricercaPerCambio, apriSceltaPerBozza, ordiniEmail, completezzaOrdine, testoEmail, rigaEmail, urlOutlook, avvisiEmail, htmlEmailOrdini, apriEmailOrdine,
        righeOpzioniScheda, corpoPezzi, sezioniAperte, rigaNonPagate, rigaUpgradePagati, fornitoreVago, mostraUtile, pezzoDelCodice, nomeDaCodice,
        comeSiPaga, righePezziConto, chiaveEquivalenza, pezziSimili, schedeElaborate, apriCambioPezzo, htmlSceltaScheda, pcDaCambiare, salvaCambio,
        ricercaProposta, differenzaProposta, sceltaDaBuyerDesk, righeUguali, sommaScelte, testoSomma, htmlProposteScelta,
        finestraProposte, salvaProposte, URL_UPGRADE_CLIENTI, UPGRADE_AMMESSI, upgradeAmmessi, ordineDiShopify, nomeDelCliente,
        propostePaginaUpgrade, richiestaPaginaUpgrade, messaggioPaginaUpgrade, messaggioEmailPaginaUpgrade, creaPaginaUpgrade, statoPaginaUpgrade, testoStatoPaginaUpgrade,
        upgradeInAttesa, upgradeDaAllineare, rigaUpgradeAttesa, aggiornaSchedeUpgrade,
        pianoMontaggioUpgrade, requisitoUpgradeUguale, mostraMontaggioUpgrade, dettagliMontaggioUpgrade, upgradePagatiDellUnita };
    if (typeof window !== 'undefined') window.AccoppiamentoAuto = api;
    if (typeof module !== 'undefined') module.exports = api;
})();
