import { readProviderRefundState } from './paymentRefundState.js';
import { isTotalReversal } from './reservationPaymentReversal.js';

// Decide qué hace un pago de Mercado Pago con la reserva que referencia. Es pura: no lee
// ni escribe. El servicio aplica la decisión dentro de la transacción que bloquea la reserva.
//
// Regla central: un pago aprobado solo confirma una reserva pendiente, con la retención
// vigente, pagada por el empleado, por el importe y la moneda exactos y sin reembolsos.
// Cualquier otro pago aprobado se devuelve: cobrarlo sin dar el lugar es el peor resultado.

const CENTAVOS = (value) => Math.round(Number(value) * 100);
const ESTADOS_SIN_RESERVA_VALIDA = ['pendiente_pago', 'expirada', 'cancelada'];
const NEGATIVOS_FINALES = ['rejected', 'cancelled', 'charged_back'];

function montoCoincide(pago, reserva) {
  const pagado = CENTAVOS(pago.transaction_amount);
  const reservado = CENTAVOS(reserva.importe_estimado);
  return Number.isFinite(pagado) && Number.isFinite(reservado) && pagado === reservado;
}

function motivoDeDevolucion(pago, reserva, retencionVigente) {
  if (reserva.estado_reserva === 'pendiente_pago' && !retencionVigente) return 'pago_fuera_de_retencion';
  if (reserva.estado_reserva !== 'pendiente_pago') return 'reserva_no_pendiente';
  if (reserva.responsable_pago !== 'empleado') return 'responsable_no_empleado';
  if (!montoCoincide(pago, reserva)) return 'monto_no_coincide';
  if (pago.currency_id !== 'ARS') return 'moneda_no_coincide';
  return 'pago_con_reembolsos_previos';
}

export function decidirPagoReserva({ reserva, pago, ahora = new Date() }) {
  if (!reserva || !pago) return { accion: 'ninguna' };

  const retencionVigente = reserva.estado_reserva === 'pendiente_pago' &&
    reserva.retencion_pago_hasta != null && new Date(reserva.retencion_pago_hasta) > ahora;

  if (reserva.estado_reserva === 'confirmada') {
    // Contracargo o reembolso total: el pago ya no respalda la reserva.
    return isTotalReversal(pago) ? { accion: 'liberar' } : { accion: 'ninguna' };
  }

  if (pago.status !== 'approved') {
    return reserva.estado_reserva === 'pendiente_pago' && !retencionVigente && NEGATIVOS_FINALES.includes(pago.status)
      ? { accion: 'expirar' }
      : { accion: 'ninguna' };
  }

  const sinReembolsos = readProviderRefundState(pago).classification === 'none';
  if (reserva.estado_reserva === 'pendiente_pago' && retencionVigente && reserva.responsable_pago === 'empleado' &&
      montoCoincide(pago, reserva) && pago.currency_id === 'ARS' && sinReembolsos) {
    return { accion: 'confirmar' };
  }

  if (!ESTADOS_SIN_RESERVA_VALIDA.includes(reserva.estado_reserva)) return { accion: 'ninguna' };
  return {
    accion: 'reembolsar',
    // Un pago tardío deja la reserva vencida. Si el monto no coincide con una retención
    // todavía vigente, la reserva sigue pendiente para que el empleado pague de nuevo.
    expirar: reserva.estado_reserva === 'pendiente_pago' && !retencionVigente,
    motivo: motivoDeDevolucion(pago, reserva, retencionVigente),
  };
}
