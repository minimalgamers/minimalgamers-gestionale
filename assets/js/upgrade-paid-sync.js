/* Paid upgrades stay attached to their original physical PC. No order/database writes. */
(function () {
    'use strict';
    const norm = v => String(v || '').trim().toUpperCase();
    const id = v => String(v || '').split('/').pop();
    const props = li => Array.isArray(li.properties) ? Object.fromEntries(li.properties.map(p => [p.name, p.value])) : li.properties || {};
    const pc = li => !/^OPZIONI\b/i.test(li.name || li.title || '') &&
        (/\bPC\s+GAMING\b/i.test(li.name || li.title || '') || props(li)._has_gpo);
    const quantity = li => Number(li.current_quantity ?? li.quantity);

    // Ordini supplementari creati a mano in Shopify, senza i metadati del configuratore.
    function daTitolo(li, nomi, ePc) {
        const titolo = String(li.title || li.name || '').trim();
        if (!/^(?:UPGRADE|INTEGRAZIONE|AGGIORNAMENTO ORDINE|WI-?FI|PACCHETTO UFFICIO|EXPRESS|SPEDIZIONE)\b/i.test(titolo)
            || (titolo.match(/#\s*\d+/g) || []).length !== 1) return null;
        const numero = titolo.match(/#\s*(\d{3,})\b(?![./-]\d)/);
        const ordine = numero && nomi.get('#' + numero[1]);
        if (!ordine) return null;
        const pcs = (ordine.line_items || []).filter(ePc);
        if (pcs.length !== 1 || Number(pcs[0].quantity) !== 1 || !pcs[0].id) return null;
        const valore = titolo.replace(numero[0], '').replace(/^AGGIORNAMENTO ORDINE\s*[—:-]?\s*/i, '').trim();
        const tipo = /\bRAM\b/i.test(valore) ? 'RAM' : /\b(?:SSD|NVME)\b/i.test(valore) ? 'SSD'
            : /STRIMMER|STRIMER/i.test(valore) ? 'CAVI SLEEVE RGB' : /WI-?FI/i.test(valore) ? 'WIFI'
            : /EXPRESS|SPEDIZIONE|PACCHETTO UFFICIO/i.test(valore) ? 'SERVIZIO' : 'UPGRADE';
        return {_upgrade_ordine_id:ordine.id, _upgrade_linea_id:pcs[0].id, _upgrade_chiave:tipo, _upgrade_valore:valore};
    }

    function riferimenti(ordini, opzioni = {}) {
        const nomi = new Map();
        for (const o of ordini || []) if (o.name) nomi.set(o.name, nomi.has(o.name) ? null : o);
        const originali = new Map((ordini || []).map(o => [String(o.id), o]));
        const out = new Map();
        for (const o of ordini || []) {
            if (o.cancelled_at || !['paid', 'partially_refunded'].includes(o.financial_status)) continue;
            const lines = o.line_items || [];
            if (o.financial_status === 'partially_refunded') {
                const total = Number(o.current_total_price);
                const remaining = lines.reduce((n, li) => n + Number(li.price || 0) * quantity(li) -
                    (li.discount_allocations || []).reduce((t, d) => t + Number(d.amount || 0), 0) * quantity(li) / Number(li.quantity || 1), 0);
                if (o.current_total_price == null || !Number.isFinite(total) || total + .01 < remaining) continue;
            }
            lines.forEach((li, indice) => {
                const raw = props(li);
                const manuale = opzioni.titoli && !Object.keys(raw).some(k => k.startsWith('_upgrade_'))
                    ? daTitolo(li, nomi, opzioni.ePc || pc) : null;
                const p = manuale || raw, original = originali.get(String(p._upgrade_ordine_id || ''));
                if (original === o) return;
                if (!original || original.cancelled_at || (!opzioni.ancheSpediti && original.fulfillment_status === 'fulfilled') || quantity(li) <= 0 ||
                    !p._upgrade_chiave || !p._upgrade_valore || (!p._upgrade_linea_id && !opzioni.ancheSpediti)) return;
                const pcs = (original.line_items || []).filter(opzioni.ePc || pc);
                const legacyIndex = p._upgrade_riga == null || p._upgrade_riga === '' ? null : Number(p._upgrade_riga);
                const legacyTarget = legacyIndex === null ? (pcs.length === 1 ? pcs[0] : null) :
                    (Number.isInteger(legacyIndex) && legacyIndex >= 0 ? original.line_items[legacyIndex] : null);
                const target = p._upgrade_linea_id ? pcs.find(l => id(l.id) === id(p._upgrade_linea_id)) :
                    (pcs.includes(legacyTarget) ? legacyTarget : null);
                const unit = p._upgrade_unita == null || p._upgrade_unita === '' ? 0 : Number(p._upgrade_unita);
                if (!target || !Number.isInteger(unit) || unit < 0 || unit >= quantity(target) ||
                    quantity(target) !== Number(target.quantity)) return;
                // Older records without a unit never extend one purchase to two identical PCs.
                if ((p._upgrade_unita == null || p._upgrade_unita === '') && target.quantity > 1) return;
                const totalPc = pcs.reduce((n, l) => n + Number(l.quantity), 0);
                const number = pcs.slice(0, pcs.indexOf(target)).reduce((n, l) => n + Number(l.quantity), 0) + unit + 1;
                const key = `${o.id}:${li.id || indice}`;
                const prezzo = Number(li.price) * quantity(li) - (li.discount_allocations || [])
                    .reduce((t,d) => t + Number(d.amount || 0),0) * quantity(li) / Number(li.quantity || 1);
                if (!Number.isFinite(prezzo) || prezzo < 0) return;
                out.set(key, { key, id_upgrade: String(o.id), ordine_upgrade: o.name,
                    originale: String(original.id), scheda: String(original.id) + (totalPc > 1 ? '.' + number : ''),
                    linea_id: id(target.id), unita: unit, categoria: p._upgrade_categoria || p._upgrade_chiave,
                    ...(opzioni.titoli ? {manuale:!!manuale, tipo:p._upgrade_chiave, quantita:quantity(li)} : {}),
                    valore: p._upgrade_valore, prezzo: Math.round(prezzo * 100) / 100 });
            });
        }
        return [...out.values()];
    }

    function inAttesa(events, dati, A) {
        return events.filter(e => {
            const p = A.pcAutomatico(dati, e.scheda);
            if (!p || id(p.linea_id) !== e.linea_id || p.unita !== e.unita) return true;
            return !(p.upgrade_pagati || []).some(u =>
                (u.id_upgrade ? String(u.id_upgrade) === e.id_upgrade : u.ordine_upgrade === e.ordine_upgrade) &&
                norm(u.valore) === norm(e.valore));
        });
    }

    function monitor(config) {
        let running = null, lastRequest = -Infinity, lastSignature = null, previous = [], withdrawn = [];
        let runningFresh = false, ordiniVerificati = null;
        const now = config.now || Date.now;
        function tick(initial) {
            const fresh = initial == null;
            if (running) return fresh && !runningFresh ? running.then(() => tick()) : running;
            runningFresh = fresh;
            running = (async () => {
                if (config.attivo && !config.attivo()) return { ok: false };
                const orders = fresh ? await config.leggiOrdini() : initial;
                if (!Array.isArray(orders)) throw new Error('ordini_non_verificabili');
                if (fresh) ordiniVerificati = Object.freeze([...orders]);
                const events = riferimenti(orders);
                const manuali = incassi(orders).filter(e => e.manuale);
                if (!events.length && !manuali.length && lastSignature === null) return { ok: true, pagati: 0, in_attesa: 0 };
                const dati = await config.caricaDati();
                if (!dati?.generato) throw new Error('catalogo_non_verificabile');
                const pending = inAttesa(events, dati, config.A);
                withdrawn = [...new Map([...withdrawn, ...previous.filter(e => !events.some(n => n.key === e.key))].map(e => [e.key,e])).values()]
                    .filter(e => !events.some(n => n.key === e.key) && inAttesa([e], dati, config.A).length === 0);
                previous = events;
                config.A.upgradeInAttesa([...pending, ...withdrawn.map(e => ({...e, ritirato:true}))]);
                const signature = JSON.stringify([dati.generato, events, pending, withdrawn, manuali]);
                if (signature !== lastSignature) {
                    await config.ridisegna();
                    lastSignature = signature;
                }
                if ((pending.length || withdrawn.length) && now() - lastRequest >= 5 * 60 * 1000) {
                    lastRequest = now();
                    // La richiesta può fallire senza invalidare la lettura: i PC in attesa restano bloccati.
                    try { await config.richiediAggiornamento(); } catch { config.errore?.(); }
                }
                return { ok: true, pagati: events.length, in_attesa: pending.length };
            })().catch(() => {
                config.errore?.();
                return { ok: false };
            }).finally(() => { running = null; });
            return running;
        }
        return { tick, ordiniRecenti: () => ordiniVerificati };
    }
    let singleton;
    function avvia(config, ordini) {
        if (!singleton) {
            singleton = monitor(config);
            setInterval(() => singleton.tick(), 60 * 1000);
            document.addEventListener('visibilitychange', () => { if (!document.hidden) singleton.tick(); });
        }
        return singleton.tick(ordini);
    }
    // La spedizione chiude il lavoro operativo, non cancella il ricavo storico.
    const incassi = (ordini, opzioni = {}) => riferimenti(ordini, {...opzioni, ancheSpediti:true, titoli:true});
    const api = { riferimenti, incassi, inAttesa, monitor, avvia,
        verifica: () => singleton?.tick() ?? Promise.resolve({ ok: false }),
        ordiniRecenti: () => singleton?.ordiniRecenti() ?? null };
    if (typeof window !== 'undefined') window.UpgradePaidSync = api;
    if (typeof module !== 'undefined') module.exports = api;
})();
