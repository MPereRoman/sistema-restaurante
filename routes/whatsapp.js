// API para el bot de WhatsApp (pedidos que toma la IA y se imprimen como comanda).
// Autenticación: header "Authorization: Bearer <WHATSAPP_BOT_TOKEN>".
// Si WHATSAPP_BOT_TOKEN no está definido (o es corto), la API queda apagada.
// Relacionado con:
// - server.js (montada en /api/whatsapp, fuera de la sesión de usuarios)
// - services/comandas.js (impresión en cocina/barra)
// - services/variant-pricing.js (mismas reglas de precio que en Mesas)
// - routes/mesas.js (los pedidos quedan en mesas virtuales WA1, WA2... y se cobran normal)
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../db');
const { calculateVariantPricing } = require('../services/variant-pricing');
const { imprimirComanda } = require('../services/comandas');

const MODALIDADES = ['para llevar', 'comer aquí', 'domicilio'];

function requireBotToken(req, res, next) {
    const esperado = String(process.env.WHATSAPP_BOT_TOKEN || '');
    if (esperado.length < 16) return res.status(503).json({ error: 'API de WhatsApp deshabilitada' });
    const recibido = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    // Hash para comparar en tiempo constante sin importar la longitud.
    const a = crypto.createHash('sha256').update(recibido).digest();
    const b = crypto.createHash('sha256').update(esperado).digest();
    if (!crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Token inválido' });
    next();
}

const texto = (v, max) => String(v ?? '').trim().slice(0, max);

// Valida y normaliza el cuerpo de POST /pedidos. Lanza Error con mensaje para el bot.
function validarPedido(body) {
    const b = body || {};
    const cliente = texto(b.cliente, 60);
    const telefono = String(b.telefono ?? '').replace(/\D/g, '').slice(0, 20);
    const modalidad = texto(b.modalidad, 20);
    if (!cliente) throw new Error('cliente requerido');
    if (!MODALIDADES.includes(modalidad)) throw new Error(`modalidad debe ser: ${MODALIDADES.join(', ')}`);
    const items = Array.isArray(b.items) ? b.items : [];
    if (items.length < 1 || items.length > 30) throw new Error('items debe tener entre 1 y 30 productos');
    return {
        cliente,
        telefono,
        modalidad,
        hora: texto(b.hora, 40) || 'lo antes posible',
        direccion: modalidad === 'domicilio' ? texto(b.direccion, 200) || null : null,
        items: items.map((it, i) => {
            const productoId = Number(it?.producto_id);
            const cantidad = Number(it?.cantidad);
            if (!Number.isInteger(productoId) || productoId <= 0) throw new Error(`items[${i}].producto_id inválido`);
            if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 50) throw new Error(`items[${i}].cantidad inválida`);
            return {
                producto_id: productoId,
                cantidad,
                nota: texto(it?.nota, 200) || null,
                variantes: Array.isArray(it?.variantes) ? it.variantes : []
            };
        })
    };
}

function notasPedido(p) {
    return [`WhatsApp: ${p.cliente}`, `${p.modalidad.toUpperCase()} ${p.hora}`, p.direccion, p.telefono && `Tel ${p.telefono}`]
        .filter(Boolean).join(' · ');
}

// Un pedido a la vez: evita que dos pedidos simultáneos tomen la misma mesa WA.
// shortcut: cola en memoria, válida mientras el POS corra en un solo proceso; con varias réplicas usar GET_LOCK de MySQL.
let cola = Promise.resolve();
function enCola(fn) {
    const r = cola.then(fn);
    cola = r.catch(() => {});
    return r;
}

// Mesa virtual libre WA1, WA2...; crea la siguiente si todas tienen pedido activo.
async function tomarMesaWhatsApp(connection) {
    const [libres] = await connection.query(
        `SELECT m.id, m.numero
         FROM mesas m
         WHERE m.numero LIKE 'WA%' AND m.activa = 1
           AND NOT EXISTS (
               SELECT 1 FROM pedidos p
               WHERE p.mesa_id = m.id AND p.estado NOT IN ('cerrado','cancelado','rechazado'))
         ORDER BY CAST(SUBSTRING(m.numero, 3) AS UNSIGNED)
         LIMIT 1`
    );
    if (libres.length) return libres[0];
    const [todas] = await connection.query(`SELECT numero FROM mesas WHERE numero LIKE 'WA%'`);
    const n = Math.max(0, ...todas.map(m => Number(String(m.numero).slice(2)) || 0)) + 1;
    const numero = `WA${n}`;
    const [ins] = await connection.query(
        `INSERT INTO mesas (numero, descripcion, estado) VALUES (?, 'Pedidos de WhatsApp', 'libre')`,
        [numero]
    );
    return { id: ins.insertId, numero };
}

router.use(requireBotToken);

// GET /api/whatsapp/productos - catálogo activo con precios y variantes (fuente de verdad para el bot)
router.get('/productos', async (req, res) => {
    try {
        const [productos] = await db.query(
            `SELECT id, nombre, precio_unidad, tipo_preparacion FROM productos WHERE activo = 1 ORDER BY nombre`
        );
        const [variantes] = await db.query(
            `SELECT id, producto_padre_id, nombre, costo_extra FROM producto_hijos_items ORDER BY orden, id`
        );
        const porPadre = new Map();
        for (const v of variantes) {
            const lista = porPadre.get(v.producto_padre_id) || [];
            lista.push({ key: `i_${v.id}`, nombre: v.nombre, costo_extra: Number(v.costo_extra || 0) });
            porPadre.set(v.producto_padre_id, lista);
        }
        res.json(productos.map(p => ({
            id: p.id,
            nombre: p.nombre,
            precio: Number(p.precio_unidad || 0),
            tipo: p.tipo_preparacion,
            variantes: porPadre.get(p.id) || []
        })));
    } catch (error) {
        console.error('WhatsApp: error al listar productos:', error);
        res.status(500).json({ error: 'Error al listar productos' });
    }
});

// POST /api/whatsapp/pedidos - crea el pedido, lo manda a cocina/barra e imprime la comanda
router.post('/pedidos', async (req, res) => {
    let pedido;
    try {
        pedido = validarPedido(req.body);
    } catch (error) {
        return res.status(400).json({ error: error.message });
    }

    try {
        const creado = await enCola(async () => {
            const connection = await db.getConnection();
            try {
                await connection.beginTransaction();
                const [cfgRows] = await connection.query(
                    'SELECT cocina_auto_listo_comanda, barra_auto_listo_comanda FROM configuracion_impresion LIMIT 1'
                );
                const autoListo = {
                    alimento: Number(cfgRows?.[0]?.cocina_auto_listo_comanda || 0) === 1,
                    bebida: Number(cfgRows?.[0]?.barra_auto_listo_comanda || 0) === 1
                };

                const mesa = await tomarMesaWhatsApp(connection);
                const [insPedido] = await connection.query(
                    `INSERT INTO pedidos (mesa_id, mesero_nombre, numero_personas, estado, total, notas)
                     VALUES (?, 'WhatsApp', 1, 'abierto', 0, ?)`,
                    [mesa.id, notasPedido(pedido)]
                );
                const pedidoId = insPedido.insertId;

                const items = [];
                for (const it of pedido.items) {
                    const [prod] = await connection.query(
                        'SELECT id, nombre, precio_unidad, tipo_preparacion FROM productos WHERE id = ? AND activo = 1 LIMIT 1',
                        [it.producto_id]
                    );
                    if (!prod.length) throw Object.assign(new Error(`Producto ${it.producto_id} no existe o está archivado`), { status: 400 });
                    const [disponibles] = await connection.query(
                        'SELECT id, costo_extra FROM producto_hijos_items WHERE producto_padre_id = ?',
                        [it.producto_id]
                    );
                    let pricing;
                    try {
                        pricing = calculateVariantPricing(prod[0].precio_unidad, it.cantidad, disponibles, it.variantes);
                    } catch (e) {
                        throw Object.assign(new Error(`${prod[0].nombre}: ${e.message}`), { status: 400 });
                    }
                    const tipo = prod[0].tipo_preparacion === 'bebida' ? 'bebida' : 'alimento';
                    const estado = autoListo[tipo] ? 'listo' : 'enviado';
                    const [insItem] = await connection.query(
                        `INSERT INTO pedido_items (pedido_id, producto_id, cantidad, unidad_medida, precio_unitario, subtotal, estado, nota, enviado_at, listo_at)
                         VALUES (?, ?, ?, 'UND', ?, ?, ?, ?, NOW(), ${estado === 'listo' ? 'NOW()' : 'NULL'})`,
                        [pedidoId, it.producto_id, it.cantidad, pricing.precioUnitario, pricing.subtotal, estado, it.nota]
                    );
                    items.push({ id: insItem.insertId, nombre: prod[0].nombre, cantidad: it.cantidad, subtotal: pricing.subtotal, nota: it.nota });
                }

                await connection.query(
                    `UPDATE mesas SET estado = 'ocupada' WHERE id = ? AND estado IN ('libre','ocupada')`,
                    [mesa.id]
                );
                await connection.commit();
                return { pedidoId, mesa: mesa.numero, items };
            } catch (error) {
                await connection.rollback();
                throw error;
            } finally {
                connection.release();
            }
        });

        // La impresión va fuera de la transacción: si falla, el pedido ya quedó en el POS.
        let impresion = null;
        let errorImpresion = null;
        try {
            impresion = await imprimirComanda(creado.pedidoId, creado.items.map(i => i.id));
        } catch (error) {
            console.error('WhatsApp: pedido creado pero no se imprimió la comanda:', error);
            errorImpresion = String(error?.message || error);
        }

        const total = Math.round(creado.items.reduce((s, i) => s + i.subtotal, 0) * 100) / 100;
        res.status(201).json({
            pedido_id: creado.pedidoId,
            mesa: creado.mesa,
            total,
            items: creado.items.map(({ id, ...resto }) => resto),
            impreso: !!impresion?.printed,
            error_impresion: errorImpresion
        });
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ error: error.message });
        console.error('WhatsApp: error al crear pedido:', error);
        res.status(500).json({ error: 'Error al crear pedido' });
    }
});

router.validarPedido = validarPedido; // para pruebas
router.requireBotToken = requireBotToken; // para pruebas
module.exports = router;
