import test from 'node:test';
import assert from 'node:assert/strict';
import { decidirPagoReserva } from '../src/services/reservationPaymentDecision.js';
import { estadoLocalPago, resumenPagoProveedor } from '../src/services/pagoResumen.js';

const AHORA = new Date('2026-12-05T12:00:00.000Z');
const VIGENTE = new Date('2026-12-05T12:05:00.000Z');
const VENCIDA = new Date('2026-12-05T11:55:00.000Z');

const reserva = (extra = {}) => ({
  id: 5, estado_reserva: 'pendiente_pago', responsable_pago: 'empleado',
  importe_estimado: '1000.00', retencion_pago_hasta: VIGENTE, ...extra,
});
const pago = (extra = {}) => ({
  id: 900, status: 'approved', transaction_amount: 1000, currency_id: 'ARS', transaction_amount_refunded: 0, ...extra,
});
const decidir = (r, p) => decidirPagoReserva({ reserva: r, pago: p, ahora: AHORA });

test('un pago aprobado por el importe exacto confirma la reserva pendiente con retención vigente', () => {
  assert.deepEqual(decidir(reserva(), pago()), { accion: 'confirmar' });
});

test('un pago aprobado fuera de la retención se devuelve y la reserva vence', () => {
  assert.deepEqual(decidir(reserva({ retencion_pago_hasta: VENCIDA }), pago()),
    { accion: 'reembolsar', expirar: true, motivo: 'pago_fuera_de_retencion' });
});

test('un pago aprobado sobre una reserva ya expirada o cancelada se devuelve sin tocar la reserva', () => {
  assert.deepEqual(decidir(reserva({ estado_reserva: 'expirada' }), pago()),
    { accion: 'reembolsar', expirar: false, motivo: 'reserva_no_pendiente' });
  assert.deepEqual(decidir(reserva({ estado_reserva: 'cancelada' }), pago()),
    { accion: 'reembolsar', expirar: false, motivo: 'reserva_no_pendiente' });
});

test('un monto distinto no confirma: se devuelve y la reserva sigue pendiente con retención vigente', () => {
  assert.deepEqual(decidir(reserva(), pago({ transaction_amount: 900 })),
    { accion: 'reembolsar', expirar: false, motivo: 'monto_no_coincide' });
});

test('una moneda distinta de ARS no confirma', () => {
  assert.equal(decidir(reserva(), pago({ currency_id: 'USD' })).motivo, 'moneda_no_coincide');
});

test('una reserva que no paga el empleado no se confirma con un pago', () => {
  assert.equal(decidir(reserva({ responsable_pago: 'empresa' }), pago()).motivo, 'responsable_no_empleado');
});

test('un pago con reembolsos previos no confirma la reserva', () => {
  const decision = decidir(reserva(), pago({ transaction_amount_refunded: 100 }));
  assert.equal(decision.accion, 'reembolsar');
  assert.equal(decision.motivo, 'pago_con_reembolsos_previos');
});

test('un reembolso total o un contracargo libera una reserva confirmada', () => {
  assert.deepEqual(decidir(reserva({ estado_reserva: 'confirmada' }),
    pago({ status: 'refunded', transaction_amount_refunded: 1000 })), { accion: 'liberar' });
  assert.deepEqual(decidir(reserva({ estado_reserva: 'confirmada' }), pago({ status: 'charged_back' })), { accion: 'liberar' });
});

test('un reembolso parcial no libera una reserva confirmada', () => {
  assert.deepEqual(decidir(reserva({ estado_reserva: 'confirmada' }),
    pago({ transaction_amount_refunded: 300 })), { accion: 'ninguna' });
});

test('un reenvío del pago que ya confirmó la reserva no la toca', () => {
  assert.deepEqual(decidir(reserva({ estado_reserva: 'confirmada' }), pago()), { accion: 'ninguna' });
});

test('un pago rechazado con retención vencida expira la reserva pendiente', () => {
  assert.deepEqual(decidir(reserva({ retencion_pago_hasta: VENCIDA }), pago({ status: 'rejected' })), { accion: 'expirar' });
});

test('un pago rechazado con retención vigente no cambia nada: el empleado puede reintentar', () => {
  assert.deepEqual(decidir(reserva(), pago({ status: 'rejected' })), { accion: 'ninguna' });
});

test('un pago pendiente no confirma ni devuelve', () => {
  assert.deepEqual(decidir(reserva(), pago({ status: 'pending' })), { accion: 'ninguna' });
});

test('sin reserva o sin pago no hay decisión', () => {
  assert.deepEqual(decidir(null, pago()), { accion: 'ninguna' });
  assert.deepEqual(decidir(reserva(), null), { accion: 'ninguna' });
});

test('el resumen conserva lo que la conciliación compara y descarta datos del pagador y de la tarjeta', () => {
  const resumen = resumenPagoProveedor({
    id: 123, status: 'approved', status_detail: 'accredited', payment_type_id: 'credit_card', payment_method_id: 'visa',
    description: 'Reserva', transaction_amount: 1000, currency_id: 'ARS', transaction_amount_refunded: 0,
    date_created: '2026-12-05T12:00:00.000Z', date_last_updated: '2026-12-05T12:01:00.000Z',
    date_approved: '2026-12-05T12:01:00.000Z', external_reference: 'reserva-5', preference_id: 'pref-1',
    payer: { email: 'persona@example.com', identification: { type: 'DNI', number: '30111222' } },
    card: { first_six_digits: '450995', last_four_digits: '3704', cardholder: { name: 'Ana Ejemplo' } },
    metadata: { id_reserva: 5 },
    refunds: [{ id: 9, status: 'approved', amount: 0, date_created: '2026-12-05T12:02:00.000Z', payer: { email: 'x@example.com' } }],
  });

  assert.equal(resumen.id, '123');
  assert.equal(resumen.transaction_amount, 1000);
  assert.equal(resumen.date_last_updated, '2026-12-05T12:01:00.000Z');
  assert.equal(resumen.transaction_amount_refunded, 0);
  assert.deepEqual(resumen.refunds, [{ id: 9, status: 'approved', amount: 0, date_created: '2026-12-05T12:02:00.000Z' }]);
  for (const campo of ['payer', 'card', 'metadata']) assert.equal(Object.hasOwn(resumen, campo), false, campo);
  const texto = JSON.stringify(resumen);
  assert.equal(texto.includes('persona@example.com'), false);
  assert.equal(texto.includes('30111222'), false);
});

test('el resumen no inventa campos de reembolso que el proveedor no envió', () => {
  const resumen = resumenPagoProveedor({ id: 1, status: 'approved', transaction_amount: 10 });
  assert.equal(Object.hasOwn(resumen, 'transaction_amount_refunded'), false);
  assert.equal(Object.hasOwn(resumen, 'refunds'), false);
});

test('estadoLocalPago deriva el estado de la evidencia de reembolsos y no lo degrada', () => {
  assert.equal(estadoLocalPago({ status: 'approved', transaction_amount: 100, transaction_amount_refunded: 0 }), 'approved');
  assert.equal(estadoLocalPago({ status: 'approved', transaction_amount: 100, transaction_amount_refunded: 25 }), 'partially_refunded');
  assert.equal(estadoLocalPago({ status: 'approved', transaction_amount: 100, transaction_amount_refunded: 100 }), 'refunded');
  assert.equal(estadoLocalPago({ status: 'charged_back', transaction_amount: 100, transaction_amount_refunded: 0 }), 'charged_back');
  // Acumulado contradictorio: no se deriva nada y se conserva el status del proveedor.
  assert.equal(estadoLocalPago({ status: 'approved', transaction_amount: 100, transaction_amount_refunded: 101 }), 'approved');
});
