import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('ogni PC recupera i recapiti dal proprio ordine Shopify mantenendo la sua identità', () => {
    const ctx = { console, getPreferredCustomerPhone: o => o.shipping_address?.phone || 'N/A' };
    vm.createContext(ctx);
    vm.runInContext(readFileSync(new URL('../assets/js/multi-order-handler.js', import.meta.url), 'utf8'), ctx);
    const cards = new Map();
    const cache = {
        '123.1': { orderIdFlip: '#5038', customerEmail: 'N/A' },
        '123.2': { orderIdFlip: '#5038' },
        '124.1': { orderIdFlip: '#5040', customerPhone: '+390001' }
    };
    ctx.addSplitOrdersFromCache(cache, cards, [{ id: 123, email: 'cliente@example.test',
        shipping_address: { phone: '+393333333333' }, billing_address: { name: 'Alessio Di Rauso' } }]);
    for (const suffix of ['1', '2']) {
        const card = cards.get(`#5038.${suffix}`);
        assert.equal(card.id, `123.${suffix}`);
        assert.equal(card.phone, '+393333333333');
        assert.equal(card.email, 'cliente@example.test');
        assert.equal(card.billingName, 'Alessio Di Rauso');
    }
    assert.equal(cards.get('#5040.1').phone, '+390001');
    assert.equal(cards.get('#5040.1').email, 'N/A');
});
