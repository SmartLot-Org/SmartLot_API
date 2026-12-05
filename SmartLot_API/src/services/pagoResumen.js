import { readProviderRefundState } from './paymentRefundState.js';

// Lo que SmartLot guarda de un pago de Mercado Pago. Se excluyen los datos del pagador
// (email, documento, teléfono), de la tarjeta y del comprador: la base no los necesita
// (minimización de datos, Ley 25.326). Las fechas y los reembolsos se conservan porque la
// conciliación empresarial los compara entre observaciones.
export function resumenPagoProveedor(payment) {
  const resumen = {
    id: payment?.id === undefined || payment?.id === null ? null : String(payment.id),
    status: payment?.status ?? null,
    status_detail: payment?.status_detail ?? null,
    payment_type_id: payment?.payment_type_id ?? null,
    payment_method_id: payment?.payment_method_id ?? null,
    description: payment?.description ?? null,
    transaction_amount: payment?.transaction_amount ?? null,
    currency_id: payment?.currency_id ?? null,
    date_created: payment?.date_created ?? null,
    date_last_updated: payment?.date_last_updated ?? null,
    date_approved: payment?.date_approved ?? null,
    external_reference: payment?.external_reference ?? null,
    preference_id: payment?.preference_id ?? null,
  };
  // Estos campos solo existen si el proveedor los envió: su ausencia tiene otro significado
  // para readProviderRefundState, así que no se rellenan con null.
  if (Object.prototype.hasOwnProperty.call(payment || {}, 'transaction_amount_refunded')) {
    resumen.transaction_amount_refunded = payment.transaction_amount_refunded;
  }
  if (Array.isArray(payment?.refunds)) {
    resumen.refunds = payment.refunds.map((refund) => ({
      id: refund?.id ?? null,
      status: refund?.status ?? null,
      amount: refund?.amount ?? null,
      date_created: refund?.date_created ?? null,
    }));
  }
  return resumen;
}

// Estado que se guarda en `pagos`. Lo que dice la evidencia de reembolsos del proveedor
// manda sobre el status: un pago que MP sigue informando como `approved` con reembolso
// parcial no puede quedar guardado como aprobado a secas.
export function estadoLocalPago(payment) {
  if (payment?.status === 'charged_back') return 'charged_back';
  const state = readProviderRefundState(payment);
  if (state.known && state.valid && state.classification === 'total') return 'refunded';
  if (state.known && state.valid && state.classification === 'partial') return 'partially_refunded';
  return payment?.status ?? null;
}
