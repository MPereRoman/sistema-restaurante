const test = require('node:test');
const assert = require('node:assert/strict');
const whatsapp = require('../routes/whatsapp');
const { buildComandaSvg } = require('../services/ticket-renderer');

function correrMiddleware(token, header) {
    process.env.WHATSAPP_BOT_TOKEN = token;
    const res = { code: 200, status(c) { this.code = c; return this; }, json() { return this; } };
    let paso = false;
    whatsapp.requireBotToken({ headers: { authorization: header } }, res, () => { paso = true; });
    return paso ? 'ok' : res.code;
}

test('la API de WhatsApp exige token y se apaga sin él', () => {
    const token = 'x'.repeat(32);
    assert.equal(correrMiddleware('', `Bearer ${token}`), 503);
    assert.equal(correrMiddleware(token, 'Bearer otro'), 401);
    assert.equal(correrMiddleware(token, undefined), 401);
    assert.equal(correrMiddleware(token, `Bearer ${token}`), 'ok');
});

test('valida y normaliza pedidos del bot', () => {
    const p = whatsapp.validarPedido({
        cliente: ' Ana ', telefono: '+52 1 55 1234 5678', modalidad: 'domicilio', direccion: 'Calle 5 #10',
        items: [{ producto_id: 3, cantidad: 2, nota: 'sin cebolla' }]
    });
    assert.equal(p.cliente, 'Ana');
    assert.equal(p.telefono, '5215512345678');
    assert.equal(p.hora, 'lo antes posible');
    assert.equal(p.direccion, 'Calle 5 #10');
    assert.deepEqual(p.items, [{ producto_id: 3, cantidad: 2, nota: 'sin cebolla', variantes: [] }]);

    assert.equal(whatsapp.validarPedido({ cliente: 'A', modalidad: 'para llevar', direccion: 'x', items: [{ producto_id: 1, cantidad: 1 }] }).direccion, null);
    assert.throws(() => whatsapp.validarPedido({ modalidad: 'para llevar', items: [{ producto_id: 1, cantidad: 1 }] }), /cliente/);
    assert.throws(() => whatsapp.validarPedido({ cliente: 'A', modalidad: 'avión', items: [{ producto_id: 1, cantidad: 1 }] }), /modalidad/);
    assert.throws(() => whatsapp.validarPedido({ cliente: 'A', modalidad: 'para llevar', items: [] }), /items/);
    assert.throws(() => whatsapp.validarPedido({ cliente: 'A', modalidad: 'para llevar', items: [{ producto_id: 1, cantidad: 1.5 }] }), /cantidad/);
});

test('la comanda imprime las notas del pedido solo si existen', () => {
    const base = { pedido: { mesa_numero: 'WA1', mesero_nombre: 'WhatsApp', id: 7 }, items: [{ cantidad: 1, producto_nombre: 'Molletes' }] };
    assert.doesNotMatch(buildComandaSvg(base).svg, /PARA LLEVAR/);
    const conNotas = buildComandaSvg({ ...base, pedido: { ...base.pedido, notas: 'WhatsApp: Ana · PARA LLEVAR 14:30' } });
    assert.match(conNotas.svg, /PARA LLEVAR/);
    assert.match(conNotas.svg, /14:30/);
});
