import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

// Flujo completo del webhook sobre pagos de reserva, con una base en memoria que respeta
// BEGIN/ROLLBACK: un fallo a mitad de transacción no debe dejar cambios a medias.

const mp = { provider: null, refundOk: true, refundCalls: [] };
mock.module('../src/services/mpService.js', {
  namedExports: {
    getPayment: async () => structuredClone(mp.provider),
    refundPayment: async (paymentId, amount, key) => {
      mp.refundCalls.push({ paymentId, amount, key });
      if (!mp.refundOk) throw Object.assign(new Error('proveedor caído'), { statusCode: 502, code: 'MP_UPSTREAM_ERROR' });
      return { id: `refund-${mp.refundCalls.length}`, status: 'approved', amount: 1000 };
    },
    createPreference: async () => { throw new Error('no esperado en el webhook'); },
    getPreference: async () => { throw new Error('no esperado en el webhook'); },
    getMerchantOrder: async () => null,
    searchPayments: async () => ({ results: [] }),
    verifySignature: () => true,
    isSandbox: () => false,
  },
});

const db = { reservas: {}, pagos: [], reembolsos: [], trace: [], siguiente: 1000 };
const eventos = new Map();
let instantanea = null;
const filas = (rows) => ({ rows, rowCount: rows.length });
const sinFilas = filas([]);
const clonar = () => structuredClone({ reservas: db.reservas, pagos: db.pagos, reembolsos: db.reembolsos });
const restaurar = (copia) => { db.reservas = copia.reservas; db.pagos = copia.pagos; db.reembolsos = copia.reembolsos; };
const metadata = (valor) => (typeof valor === 'string' ? JSON.parse(valor) : valor);

function consulta(sql, params = []) {
  const s = sql.replace(/\s+/g, ' ').trim();
  if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(s)) {
    db.trace.push(s);
    if (s === 'BEGIN') instantanea = clonar();
    if (s === 'ROLLBACK' && instantanea) restaurar(instantanea);
    if (s !== 'BEGIN') instantanea = null;
    return sinFilas;
  }
  if (s.includes('FROM enterprise_payment_orders')) return sinFilas;
  if (s.startsWith('INSERT INTO webhook_eventos')) { eventos.set(params[0], { procesado: false }); return sinFilas; }
  if (s.startsWith('UPDATE webhook_eventos')) {
    const evento = eventos.get(params[1]);
    if (evento) Object.assign(evento, { procesado: true, error: params[0] });
    return sinFilas;
  }
  if (s.includes('SELECT r.*, u.id_empresa FROM reservas r')) {
    const reserva = db.reservas[params[0]];
    return filas(reserva ? [{ ...reserva, id_empresa: 10 }] : []);
  }
  if (s.includes("SET estado_reserva='confirmada'")) {
    const reserva = db.reservas[params[0]];
    if (reserva) Object.assign(reserva, { estado_reserva: 'confirmada', retencion_pago_hasta: null });
    return sinFilas;
  }
  if (s.includes("SET estado_reserva='expirada' WHERE id=$1 AND estado_reserva='pendiente_pago'")) {
    const reserva = db.reservas[params[0]];
    if (reserva?.estado_reserva === 'pendiente_pago') reserva.estado_reserva = 'expirada';
    return sinFilas;
  }
  if (s.includes("SET estado_reserva = 'cancelada'")) {
    const reserva = db.reservas[params[0]];
    const cancelable = reserva && reserva.responsable_pago === 'empleado' && reserva.estado_reserva === 'confirmada' &&
      !reserva.entro && reserva.Borrado !== true;
    if (cancelable) Object.assign(reserva, { estado_reserva: 'cancelada', Borrado: true, retencion_pago_hasta: null });
    return cancelable ? filas([{ id: reserva.id }]) : sinFilas;
  }
  if (s.startsWith('SELECT id, metadata, mp_payment_id')) {
    const fila = db.pagos.find((p) => p.mp_payment_id == null &&
      ((params[0] && p.mp_preference_id === params[0]) || (params[1] && p.id_orden_externa === params[1])));
    return filas(fila ? [fila] : []);
  }
  if (s.startsWith('UPDATE pagos SET mp_payment_id = $1')) {
    const fila = db.pagos.find((p) => p.id === params[8]);
    if (!fila) return sinFilas;
    Object.assign(fila, {
      mp_payment_id: params[0], mp_payment_status: params[1], mp_payment_type: params[2],
      monto: params[3] ?? fila.monto, moneda: params[4] ?? fila.moneda, metadata: metadata(params[7]),
    });
    return filas([fila]);
  }
  if (s.startsWith('INSERT INTO pagos ( id_reserva')) {
    const existente = db.pagos.find((p) => String(p.mp_payment_id) === String(params[3]));
    if (existente) {
      Object.assign(existente, { mp_payment_status: params[4] });
      existente.metadata = { ...existente.metadata, ...metadata(params[10]) };
      return filas([existente]);
    }
    const fila = { id: db.siguiente++, id_reserva: params[0], id_orden_externa: params[1], mp_preference_id: params[2],
      mp_payment_id: params[3], mp_payment_status: params[4], monto: params[6], metadata: metadata(params[10]) };
    db.pagos.push(fila);
    return filas([fila]);
  }
  if (s.startsWith('INSERT INTO pagos (id_orden_externa')) {
    db.pagos.push({ id: db.siguiente++, id_orden_externa: params[0], mp_preference_id: params[1], id_reserva: params[7],
      mp_payment_id: null, mp_payment_status: null, metadata: metadata(params[6]) });
    return sinFilas;
  }
  if (s.startsWith('UPDATE pagos SET mp_payment_status = $1, metadata = metadata ||')) {
    const fila = db.pagos.find((p) => String(p.mp_payment_id) === String(params[2]));
    if (fila) Object.assign(fila, { mp_payment_status: params[0], metadata: { ...fila.metadata, ...metadata(params[1]) } });
    return fila ? filas([fila]) : sinFilas;
  }
  if (s.startsWith('UPDATE pagos SET mp_payment_status = $1, metadata = COALESCE')) {
    const fila = db.pagos.find((p) => p.id === params[2]);
    if (fila) Object.assign(fila, { mp_payment_status: params[0], metadata: { ...fila.metadata, ...metadata(params[1]) } });
    return sinFilas;
  }
  if (s.startsWith('INSERT INTO reembolsos')) {
    db.reembolsos.push({ id_pago: params[0], mp_refund_id: params[1], monto: params[2], estado: params[4], motivo: params[5], metadata: metadata(params[6]) });
    return sinFilas;
  }
  throw new Error(`SQL no previsto en el fixture: ${s.slice(0, 140)}`);
}

mock.module('../src/database/db.js', {
  defaultExport: {
    query: async (sql, params = []) => consulta(sql, params),
    connect: async () => ({ query: async (sql, params = []) => consulta(sql, params), release() {} }),
  },
});

const { procesarNotificacion } = await import('../src/services/pagoService.js');

const enMinutos = (minutos) => new Date(Date.now() + minutos * 60_000);
const pagoAprobado = (extra = {}) => ({
  id: 900, status: 'approved', status_detail: 'accredited', payment_type_id: 'credit_card',
  transaction_amount: 1000, transaction_amount_refunded: 0, currency_id: 'ARS',
  external_reference: 'reserva-5', preference_id: 'pref-5', description: 'Reserva SmartLot #5',
  date_created: '2026-12-05T12:00:00.000Z', date_approved: '2026-12-05T12:01:00.000Z',
  date_last_updated: '2026-12-05T12:01:00.000Z', metadata: { id_reserva: 5 }, ...extra,
});
const notificacion = (accion = 'payment.updated', id = 'evt-1') => ({ id, type: 'payment', action: accion, data: { id: '900' } });

function reservaPendiente(extra = {}) {
  return { id: 5, id_usuario: 7, responsable_pago: 'empleado', estado_reserva: 'pendiente_pago',
    importe_estimado: '1000.00', retencion_pago_hasta: enMinutos(5), entro: false, Borrado: false, ...extra };
}

function preferenciaLocal() {
  db.pagos.push({ id: 1, id_reserva: 5, id_orden_externa: 'reserva-5', mp_preference_id: 'pref-5', mp_payment_id: null,
    mp_payment_status: null, metadata: { id_reserva: 5 } });
}

test.beforeEach(() => {
  db.reservas = { 5: reservaPendiente() };
  db.pagos = [];
  db.reembolsos = [];
  db.trace = [];
  db.siguiente = 1000;
  eventos.clear();
  instantanea = null;
  mp.provider = pagoAprobado();
  mp.refundOk = true;
  mp.refundCalls = [];
  preferenciaLocal();
});

test('un pago aprobado dentro de la retención confirma la reserva y no se reembolsa', async () => {
  await procesarNotificacion(notificacion());

  assert.equal(db.reservas[5].estado_reserva, 'confirmada');
  assert.equal(db.reservas[5].retencion_pago_hasta, null);
  assert.deepEqual(mp.refundCalls, []);
  assert.equal(String(db.pagos[0].mp_payment_id), '900');
  assert.equal(db.pagos[0].mp_payment_status, 'approved');
  assert.equal(eventos.get('evt-1').procesado, true);
  assert.equal(eventos.get('evt-1').error, null);
});

test('un pago aprobado después de la retención se devuelve con clave de idempotencia y la reserva vence', async () => {
  db.reservas[5].retencion_pago_hasta = enMinutos(-1);
  await procesarNotificacion(notificacion());

  assert.equal(db.reservas[5].estado_reserva, 'expirada');
  assert.deepEqual(mp.refundCalls, [{ paymentId: '900', amount: undefined, key: 'smartlot-reembolso-automatico:900' }]);
  assert.equal(db.pagos[0].mp_payment_status, 'refunded');
  assert.equal(db.pagos[0].metadata.reembolsoAutomatico, 'pago_fuera_de_retencion');
  assert.equal(db.reembolsos.length, 1);
  assert.equal(db.reembolsos[0].motivo, 'pago_fuera_de_retencion');
});

test('si el reembolso falla no queda nada a medias y el reintento devuelve el pago con la misma clave', async () => {
  db.reservas[5].retencion_pago_hasta = enMinutos(-1);
  mp.refundOk = false;
  await assert.rejects(procesarNotificacion(notificacion()), (error) => error.code === 'MP_UPSTREAM_ERROR');

  assert.equal(db.reservas[5].estado_reserva, 'pendiente_pago', 'la expiración se revierte con la transacción');
  assert.equal(db.pagos[0].mp_payment_id, null, 'la fila de la preferencia vuelve a su estado previo');
  assert.equal(db.reembolsos.length, 0);
  assert.ok(eventos.get('evt-1').error, 'el evento queda marcado con el error');

  mp.refundOk = true;
  await procesarNotificacion(notificacion('payment.updated', 'evt-2'));

  assert.equal(mp.refundCalls.length, 2);
  assert.equal(mp.refundCalls[0].key, mp.refundCalls[1].key, 'el reintento usa la misma clave de idempotencia');
  assert.equal(db.reservas[5].estado_reserva, 'expirada');
  assert.equal(db.pagos[0].mp_payment_status, 'refunded');
});

test('un monto distinto no confirma: se devuelve y la reserva sigue pendiente mientras la retención vige', async () => {
  mp.provider = pagoAprobado({ transaction_amount: 900 });
  await procesarNotificacion(notificacion());

  assert.equal(mp.refundCalls.length, 1);
  assert.equal(db.reservas[5].estado_reserva, 'pendiente_pago');
  assert.equal(db.reembolsos[0].motivo, 'monto_no_coincide');
});

test('un reembolso total de una reserva confirmada la cancela y no se vuelve a cobrar', async () => {
  await procesarNotificacion(notificacion());
  assert.equal(db.reservas[5].estado_reserva, 'confirmada');

  mp.provider = pagoAprobado({ transaction_amount_refunded: 1000 });
  await procesarNotificacion(notificacion('payment.refunded', 'evt-refund'));

  assert.equal(db.reservas[5].estado_reserva, 'cancelada');
  assert.equal(db.reservas[5].Borrado, true);
  assert.equal(db.pagos[0].mp_payment_status, 'refunded');
  assert.deepEqual(mp.refundCalls, []);
});

test('un reembolso parcial deja la reserva confirmada y guarda el estado parcial', async () => {
  await procesarNotificacion(notificacion());

  mp.provider = pagoAprobado({ transaction_amount_refunded: 300 });
  await procesarNotificacion(notificacion('payment.refunded', 'evt-partial'));

  assert.equal(db.reservas[5].estado_reserva, 'confirmada');
  assert.equal(db.pagos[0].mp_payment_status, 'partially_refunded');
});

test('un reenvío del mismo pago confirmado no lo devuelve ni cambia la reserva', async () => {
  await procesarNotificacion(notificacion());
  await procesarNotificacion(notificacion('payment.updated', 'evt-repeat'));

  assert.equal(db.reservas[5].estado_reserva, 'confirmada');
  assert.deepEqual(mp.refundCalls, []);
  assert.equal(db.pagos.length, 1, 'el reenvío actualiza la misma fila local');
});

test('un pago rechazado con retención vencida expira la reserva sin reembolso', async () => {
  db.reservas[5].retencion_pago_hasta = enMinutos(-1);
  mp.provider = pagoAprobado({ status: 'rejected' });
  await procesarNotificacion(notificacion());

  assert.equal(db.reservas[5].estado_reserva, 'expirada');
  assert.deepEqual(mp.refundCalls, []);
});
