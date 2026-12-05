import pool from '../database/db.js';
import * as mp from './mpService.js';
import * as repo from '../repositories/pagoRepository.js';
import { decidirPagoReserva } from './reservationPaymentDecision.js';
import { releaseReservationAfterReversal } from './reservationPaymentReversal.js';
import { estadoLocalPago, resumenPagoProveedor } from './pagoResumen.js';
import { syncEnterprisePayment } from './enterprisePaymentService.js';
import { readProviderRefundState } from './paymentRefundState.js';
import { throwError } from '../helpers/httpError.js';
import { BAD_GATEWAY, BAD_REQUEST, CONFLICT, NOT_FOUND } from '../helpers/httpStatus.js';

const ACCIONES_DE_PAGO = ['payment.created', 'payment.updated', 'payment.refunded'];
const FORMATO_ACCION = /^[a-z][a-z0-9_.-]*$/;

// Pagos de Mercado Pago sobre reservas: preferencia, webhook y verificación desde el retorno.
// Las decisiones viven en reservationPaymentDecision.js; aquí solo se orquesta y se aplica
// todo dentro de la misma transacción, con la reserva bloqueada.

// Un reembolso informado sin acumulado consistente no puede guardarse como total ni parcial.
function estadoTrasReembolso(payment) {
  const state = readProviderRefundState(payment);
  if (!state.known || !state.valid || state.classification === 'none') {
    throwError('Mercado Pago no informo un acumulado de reembolsos consistente.', CONFLICT, 'inconsistent_provider_refund_state');
  }
  return state.classification === 'partial' ? 'partially_refunded' : 'refunded';
}

export function validarNotificacion(body) {
  const { id: mpEventId, type: tipoEvento, action, data } = body || {};
  const validEventId = typeof mpEventId === 'string'
    ? mpEventId.trim().length > 0
    : Number.isSafeInteger(mpEventId) && mpEventId > 0;
  if (!validEventId || typeof tipoEvento !== 'string' || !FORMATO_ACCION.test(tipoEvento) ||
      data?.id === undefined || data?.id === null) {
    throwError('Payload de webhook inválido.', BAD_REQUEST);
  }
  // Contrato oficial: type es el tópico; action distingue la operación.
  // Compatibilidad explícita con los antiguos type=payment.created/updated/refunded.
  const accion = tipoEvento === 'payment' ? action
    : ACCIONES_DE_PAGO.includes(tipoEvento) ? tipoEvento : null;
  if ((action !== undefined && (typeof action !== 'string' || !FORMATO_ACCION.test(action))) ||
      (tipoEvento === 'payment' && !ACCIONES_DE_PAGO.includes(action)) ||
      (ACCIONES_DE_PAGO.includes(tipoEvento) && action !== undefined && action !== tipoEvento)) {
    throwError('Payload de webhook inválido.', BAD_REQUEST);
  }
  return { id: mpEventId, accion, paymentId: String(data.id) };
}

async function obtenerPagoVerificado(paymentId) {
  const payment = await mp.getPayment(paymentId);
  if (!payment || String(payment.id) !== paymentId) {
    throwError('Identidad de pago contradictoria en el proveedor.', CONFLICT);
  }
  return payment;
}

async function reembolsarSinServicio(client, { pago, payment, motivo }) {
  // La clave de idempotencia hace seguro reintentar: si el reembolso ya se hizo, Mercado Pago
  // devuelve el mismo y no se devuelve dos veces.
  const clave = `smartlot-reembolso-automatico:${payment.id}`;
  const refund = await mp.refundPayment(String(payment.id), undefined, clave);
  if (!refund?.id || String(refund.status || '').toLowerCase() !== 'approved') {
    throwError('Mercado Pago no confirmó el reembolso automático.', BAD_GATEWAY, 'refund_not_confirmed');
  }
  await repo.registrarReembolso(client, {
    idPago: pago.id,
    refund,
    monto: refund.amount ?? payment.transaction_amount,
    moneda: payment.currency_id,
    motivo,
    clave,
  });
  await repo.marcarPagoReembolsado(client, pago.id, 'refunded', {
    lastRefundId: String(refund.id),
    reembolsoAutomatico: motivo,
    lastRefundAt: new Date().toISOString(),
  });
}

async function aplicarDecision(client, { reserva, pago, payment }) {
  const decision = decidirPagoReserva({ reserva, pago: payment });
  switch (decision.accion) {
    case 'confirmar':
      return repo.confirmarReserva(client, reserva.id);
    case 'liberar':
      await releaseReservationAfterReversal(client, reserva.id);
      return undefined;
    case 'expirar':
      return repo.expirarReservaPendiente(client, reserva.id);
    case 'reembolsar':
      if (decision.expirar) await repo.expirarReservaPendiente(client, reserva.id);
      return reembolsarSinServicio(client, { pago, payment, motivo: decision.motivo });
    default:
      return undefined;
  }
}

// Escribe el pago y aplica la decisión sobre la reserva en una sola transacción. La reserva se
// bloquea antes de escribir: webhook y verificación se serializan y no pueden confirmar dos
// veces ni pisar un reembolso con un estado viejo.
export async function sincronizarPagoReserva({ idReserva, payment, escribirPago }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const reserva = Number.isInteger(idReserva) ? await repo.bloquearReserva(client, idReserva) : null;
    const pago = await escribirPago(client, reserva);
    if (reserva) await aplicarDecision(client, { reserva, pago, payment });
    await client.query('COMMIT');
    return pago;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function sincronizarPagoDeReserva(payment) {
  return sincronizarPagoReserva({
    idReserva: Number(payment.metadata.id_reserva),
    payment,
    escribirPago: (client, reserva) => repo.guardarPago(client, {
      payment,
      estado: estadoLocalPago(payment),
      resumen: resumenPagoProveedor(payment),
      idEmpresa: reserva?.id_empresa ?? null,
    }),
  });
}

async function procesarEventoDePago({ accion, paymentId }) {
  if (accion === 'payment.created' || accion === 'payment.updated') {
    const payment = await obtenerPagoVerificado(paymentId);
    // Orden empresarial verificada por sus asociaciones locales.
    if (await syncEnterprisePayment(payment)) return;
    if (payment?.metadata?.id_reserva) return sincronizarPagoDeReserva(payment);
    // Los pagos sin reserva (por ejemplo, de administración) se guardan para reflejar PAGADA
    // aunque no haya un webhook de reserva.
    await repo.guardarPago(pool, {
      payment,
      estado: estadoLocalPago(payment),
      resumen: resumenPagoProveedor(payment),
    });
    return undefined;
  }
  if (accion === 'payment.refunded') {
    const payment = await obtenerPagoVerificado(paymentId);
    if (await syncEnterprisePayment(payment)) return;
    const estado = estadoTrasReembolso(payment);
    if (payment?.metadata?.id_reserva) return sincronizarPagoDeReserva(payment);
    await repo.actualizarEstadoPagoProveedor(pool, paymentId, estado, { refundedAt: new Date().toISOString() });
  }
  return undefined;
}

// Procesa una notificación ya autenticada por la firma. Cada reenvío vuelve a consultar al
// proveedor y reaplica el mismo estado: el upsert y las decisiones son idempotentes.
export async function procesarNotificacion(body) {
  const evento = validarNotificacion(body);
  await repo.registrarEventoWebhook(pool, body);
  try {
    await procesarEventoDePago(evento);
    await repo.marcarEventoProcesado(pool, evento.id);
  } catch (error) {
    await repo.marcarEventoProcesado(pool, evento.id, error.message).catch(() => {});
    throw error;
  }
}

function respuestaCheckout(preference, extra = {}) {
  const sandbox = mp.isSandbox();
  return {
    preferenceId: preference.id,
    initPoint: sandbox ? preference.sandbox_init_point : preference.init_point,
    sandboxInitPoint: preference.sandbox_init_point,
    sandbox,
    ...extra,
  };
}

// Devuelve el checkout de la reserva. Una reserva tiene una sola preferencia: se crea bajo el
// lock de la reserva (dos pedidos simultáneos no pueden crear dos checkouts pagables) y los
// reintentos reutilizan esa misma preferencia, con su enlace de pago.
export async function prepararPagoReserva(usuario, idReserva, backUrls) {
  if (await repo.expirarReservaPropia(pool, idReserva, usuario.id)) {
    throwError('La retención de pago de la reserva venció. Volvé a reservar.', CONFLICT, 'RESERVATION_HOLD_EXPIRED');
  }

  const client = await pool.connect();
  let existente = null;
  let creada = null;
  try {
    await client.query('BEGIN');
    const reserva = await repo.bloquearReservaPropia(client, idReserva, usuario.id);
    // Una reserva ajena responde igual que una inexistente, para no revelar que existe.
    if (!reserva) throwError('La reserva no existe.', NOT_FOUND);
    if (reserva.estado_reserva !== 'pendiente_pago') throwError('La reserva no está pendiente de pago.', CONFLICT);
    if (!(new Date(reserva.retencion_pago_hasta) > new Date())) {
      throwError('La retención de pago de la reserva venció. Volvé a reservar.', CONFLICT, 'RESERVATION_HOLD_EXPIRED');
    }
    if (!(Number(reserva.importe_estimado) > 0)) throwError('La reserva no requiere pago.', CONFLICT);

    const previa = await repo.preferenciaDeReserva(client, idReserva);
    if (previa) {
      existente = previa.mp_preference_id;
    } else {
      const orderId = `reserva-${reserva.id}`;
      creada = await mp.createPreference(
        [{ title: `Reserva SmartLot #${reserva.id}`, quantity: 1, unit_price: Number(reserva.importe_estimado), currency_id: 'ARS' }],
        orderId,
        backUrls,
        { id_reserva: reserva.id },
        // El checkout vence con la retención y no admite pagos en efectivo, que se acreditan
        // días después, fuera de la retención.
        { expiraEn: reserva.retencion_pago_hasta, excluirMediosOffline: true }
      );
      await repo.insertarPreferenciaReserva(client, {
        idReserva: reserva.id,
        orderId,
        preferenceId: creada.id,
        monto: reserva.importe_estimado,
        idEmpresa: usuario.id_empresa ?? null,
      });
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  if (existente) {
    const preference = await mp.getPreference(existente);
    return { reutilizada: true, respuesta: respuestaCheckout(preference, { reused: true }) };
  }
  return { reutilizada: false, respuesta: respuestaCheckout(creada) };
}
