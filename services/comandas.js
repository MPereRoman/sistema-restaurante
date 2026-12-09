// Impresión de comandas en el servidor (cocina/barra).
// Relacionado con:
// - routes/mesas.js (POST /mesas/pedidos/:pedidoId/comanda/imprimir-servidor)
// - routes/whatsapp.js (pedidos que llegan del bot de WhatsApp)
const db = require('../db');
const { resolvePrinterName } = require('./printer');
const { buildComandaSvg, printTicket } = require('./ticket-renderer');

// Imprime los items indicados que aún no tienen comanda impresa.
// Devuelve null si el pedido no existe.
async function imprimirComanda(pedidoId, ids) {
    const [cfgRows] = await db.query('SELECT * FROM configuracion_impresion LIMIT 1');
    const cfg         = cfgRows?.[0] || {};
    const printerCocina = String(cfg?.impresora_comandas || '').trim() || null;
    const printerBarra = String(cfg?.impresora_comandas_barra || cfg?.impresora_comandas || '').trim() || null;
    // Parámetros de papel — necesarios para System.Drawing.Printing (tamaño del rollo térmico)
    const anchoPapel  = Number(cfg?.ancho_papel || 80);
    const fontSize    = Number(cfg?.font_size   || 1);

    const [pedidos] = await db.query(
        `SELECT p.*, m.numero AS mesa_numero,
                (SELECT COUNT(*)
                 FROM pedidos p_semana
                 WHERE YEARWEEK(p_semana.created_at, 3) = YEARWEEK(p.created_at, 3)
                   AND p_semana.id <= p.id) AS numero_pedido_semanal
         FROM pedidos p
         JOIN mesas m ON m.id = p.mesa_id
         WHERE p.id = ?
         LIMIT 1`,
        [pedidoId]
    );
    if (!pedidos.length) return null;
    const pedido = pedidos[0];

    const [items] = await db.query(
        `SELECT i.*, pr.nombre AS producto_nombre, pr.tipo_preparacion
         FROM pedido_items i
         JOIN productos pr ON pr.id = i.producto_id
         WHERE i.pedido_id = ?
           AND i.id IN (?)
           AND i.comanda_impresa_at IS NULL
         ORDER BY i.created_at ASC, i.id ASC`,
        [pedidoId, ids]
    );
    if (!items.length) {
        return { printed: false, message: 'No hay items nuevos para imprimir' };
    }

    const grupos = [
        { tipo: 'alimento', area: 'COCINA', impresora: printerCocina, items: items.filter(it => String(it.tipo_preparacion || 'alimento') !== 'bebida') },
        { tipo: 'bebida', area: 'BARRA', impresora: printerBarra, items: items.filter(it => String(it.tipo_preparacion || 'alimento') === 'bebida') }
    ].filter(grupo => grupo.items.length > 0);

    const impresiones = [];
    for (const grupo of grupos) {
        const ticket = buildComandaSvg({
            pedido,
            items: grupo.items,
            negocio: cfg?.nombre_negocio || 'COMANDA',
            area: grupo.area,
            paperWidthMm: anchoPapel,
            fontSize
        });
        const idsGrupo = grupo.items.map(it => Number(it.id)).filter(n => Number.isInteger(n) && n > 0);
        const job = await printTicket(ticket, {
            printerName: grupo.impresora,
            jobPrefix: `comanda-${grupo.tipo}`,
            dedupeKey: `comanda:${pedidoId}:${grupo.tipo}:${idsGrupo.join(',')}`
        });
        await db.query(
            `UPDATE pedido_items SET comanda_impresa_at = COALESCE(comanda_impresa_at, NOW()) WHERE id IN (?)`,
            [idsGrupo]
        );
        impresiones.push({
            area: grupo.area,
            impresora: resolvePrinterName(grupo.impresora),
            total_items: idsGrupo.length,
            job_id: job?.job_id || null,
            duplicate_suppressed: !!job?.duplicate_suppressed
        });
    }

    const idsImpresos = impresiones.reduce((total, impresion) => total + Number(impresion.total_items || 0), 0);

    return {
        printed: true,
        impresiones,
        total_items: idsImpresos
    };
}

module.exports = { imprimirComanda };
