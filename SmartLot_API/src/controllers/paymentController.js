import { Router } from 'express';
import { cancelarOrdenesEmpresariales, createEnterprisePreference } from '../services/enterprisePaymentService.js';
import { verifySignature } from '../services/mpService.js';
import { prepararPagoReserva, procesarNotificacion } from '../services/pagoService.js';
import { executeManualRefund } from '../services/manualRefundService.js';
import {
  getAuthorizedPayment,
  listAuthorizedPayments,
  listWebhookEvents,
  verifyAuthorizedPayment,
  verifyAuthorizedPaymentsByReference
} from '../services/paymentReadService.js';
import { isValidId } from '../helpers/validatorHelper.js';
import { requireRole } from '../middlewares/rolesMiddleware.js';
import { throwError } from '../helpers/httpError.js';
import { BAD_REQUEST, FORBIDDEN, SERVICE_UNAVAILABLE, UNAUTHORIZED } from '../helpers/httpStatus.js';

// Capa HTTP: valida la entrada y responde. La lógica de pagos vive en pagoService y en
// paymentReadService; el acceso a datos, en pagoRepository.
const router = Router();

router.post('/preference', requireRole(1, 2, 4), async (req, res) => {
  const { backUrls, idReserva } = req.body;

  // Sin idReserva es un pago empresarial de consumos.
  if (idReserva == null) {
    return res.status(201).json(await createEnterprisePreference(req.usuario, req.body));
  }
  if (Number(req.usuario?.id_rol) !== 2) throwError('Solo empleados pueden pagar reservas propias.', FORBIDDEN);
  if (!isValidId(String(idReserva))) throwError('idReserva inválido.', BAD_REQUEST);

  // El importe de la reserva sale de la base; el cliente no envía montos.
  const { reutilizada, respuesta } = await prepararPagoReserva(req.usuario, Number(idReserva), backUrls);
  res.status(reutilizada ? 200 : 201).json(respuesta);
});

// Acción: libera los consumos de órdenes empresariales que nunca se pagaron. El alcance
// (empresa o sede) lo resuelve el servicio con authorizeWrite; los empleados no pueden cancelar.
router.post('/ordenes-empresariales/cancelar', requireRole(1, 4), async (req, res) => {
  res.json(await cancelarOrdenesEmpresariales(req.usuario, req.body));
});

router.get('/webhook-events', requireRole(4), async (req, res) => {
  res.json(await listWebhookEvents(req.query));
});

// Acción: sincroniza con Mercado Pago los pagos de una referencia (escribe en `pagos`).
router.post('/verificar', requireRole(1, 2, 4), async (req, res) => {
  res.json(await verifyAuthorizedPaymentsByReference(req.usuario, req.body));
});

// Lectura pura del estado local; la verificación contra Mercado Pago es POST /:paymentId/verificar.
router.get('/:paymentId', requireRole(1, 2, 4), async (req, res) => {
  res.json(await getAuthorizedPayment(req.usuario, req.params.paymentId));
});

// Acción: consulta el pago en Mercado Pago y sincroniza el registro local, confirmando la
// reserva si el pago la respalda (escribe en `pagos` y `reservas`).
router.post('/:paymentId/verificar', requireRole(1, 2, 4), async (req, res) => {
  res.json(await verifyAuthorizedPayment(req.usuario, req.params.paymentId, req.body));
});

router.post('/webhook', async (req, res) => {
  // Sin secreto no hay forma de autenticar la notificación: el endpoint falla cerrado.
  if (!process.env.MP_WEBHOOK_SECRET?.trim()) {
    throwError('Webhook no disponible temporalmente.', SERVICE_UNAVAILABLE);
  }
  if (!verifySignature(req)) {
    console.error('[MP] Firma de webhook inválida');
    throwError('Firma de webhook inválida.', UNAUTHORIZED);
  }
  await procesarNotificacion(req.body);
  res.status(200).json({ received: true });
});

router.post('/:paymentId/refund', requireRole(4), async (req, res) => {
  const { paymentId } = req.params;
  const body = req.body || {};
  const { amount, motivo } = body;
  const result = await executeManualRefund({
    paymentId,
    amount,
    amountProvided: Object.prototype.hasOwnProperty.call(body, 'amount'),
    motivo,
    actorUserId: req.usuario.id
  });
  res.status(result.httpStatus).json(result.body);
});

router.get('/', requireRole(1, 2, 4), async (req, res) => {
  res.json(await listAuthorizedPayments(req.usuario, req.query));
});

export default router;
