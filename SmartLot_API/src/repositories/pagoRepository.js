// SQL de pagos de Mercado Pago, de las reservas que pagan y de los eventos del webhook.
// Los errores de la base se propagan; devolver null queda reservado a "no hay filas".

function metadataActual(valor) {
  let objeto = valor;
  if (typeof valor === 'string') {
    try { objeto = JSON.parse(valor); } catch { objeto = null; }
  }
  return objeto && typeof objeto === 'object' && !Array.isArray(objeto) ? objeto : {};
}

// Bloquea la reserva antes de tocar cualquier fila que dependa de ella. Todo camino que
// escribe pagos y reservas toma este lock primero, para que no haya deadlocks entre
// el webhook, la verificación desde el retorno y la creación de preferencias.
export async function bloquearReserva(db, idReserva) {
  const { rows } = await db.query(
    `SELECT r.*, u.id_empresa FROM reservas r
       JOIN usuarios u ON u.id = r.id_usuario
      WHERE r.id = $1 FOR UPDATE OF r`,
    [idReserva]
  );
  return rows[0] ?? null;
}

export async function bloquearReservaPropia(db, idReserva, idUsuario) {
  const { rows } = await db.query(
    `SELECT r.* FROM reservas r
      WHERE r.id=$1 AND r.id_usuario=$2 AND r.responsable_pago='empleado'
      FOR UPDATE`,
    [idReserva, idUsuario]
  );
  const reserva = rows[0] ?? null;
  // Una reserva borrada (o liberada por la retención) ya no admite pago.
  return reserva && reserva.Borrado !== true ? reserva : null;
}

export async function expirarReservaPropia(db, idReserva, idUsuario) {
  const { rowCount } = await db.query(
    `UPDATE reservas SET estado_reserva='expirada'
      WHERE id=$1 AND id_usuario=$2 AND responsable_pago='empleado'
        AND estado_reserva='pendiente_pago' AND retencion_pago_hasta<=NOW()
      RETURNING id`,
    [idReserva, idUsuario]
  );
  return rowCount > 0;
}

export async function confirmarReserva(db, idReserva) {
  await db.query(
    `UPDATE reservas SET estado_reserva='confirmada', retencion_pago_hasta=NULL WHERE id=$1`,
    [idReserva]
  );
}

export async function expirarReservaPendiente(db, idReserva) {
  await db.query(
    `UPDATE reservas SET estado_reserva='expirada' WHERE id=$1 AND estado_reserva='pendiente_pago'`,
    [idReserva]
  );
}

export async function preferenciaDeReserva(db, idReserva) {
  const { rows } = await db.query(
    `SELECT mp_preference_id FROM pagos
      WHERE id_reserva=$1 AND mp_preference_id IS NOT NULL
      ORDER BY id DESC LIMIT 1`,
    [idReserva]
  );
  return rows[0] ?? null;
}

export async function insertarPreferenciaReserva(db, { idReserva, orderId, preferenceId, monto, idEmpresa }) {
  await db.query(
    `INSERT INTO pagos (id_orden_externa, mp_preference_id, monto, moneda, descripcion, id_empresa, metadata, id_reserva)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (mp_preference_id) DO NOTHING`,
    [orderId, preferenceId, monto, 'ARS', `Reserva ${orderId}`, idEmpresa, JSON.stringify({ id_reserva: idReserva }), idReserva]
  );
}

// Guarda el pago del proveedor. Si la preferencia ya tiene su fila local (pago todavía sin
// id), se completa esa fila para conservar los consumos vinculados; si no, se hace upsert por
// el id del pago. Solo se guarda el resumen del pago, nunca sus datos personales.
export async function guardarPago(db, { payment, estado, resumen, idEmpresa = null }) {
  const mpPreferenceId = payment.preference_id || null;
  const orderId = payment.external_reference || null;

  if (mpPreferenceId || orderId) {
    const { rows: [previa] } = await db.query(
      `SELECT id, metadata, mp_payment_id, mp_preference_id, id_orden_externa FROM pagos
        WHERE (mp_preference_id = $1 OR id_orden_externa = $2) AND mp_payment_id IS NULL LIMIT 1`,
      [mpPreferenceId, orderId]
    );
    // Solo se completa una preferencia que realmente tenga preference_id.
    if (previa?.mp_preference_id) {
      const { rows } = await db.query(
        `UPDATE pagos SET
           mp_payment_id = $1,
           mp_payment_status = $2,
           mp_payment_type = $3,
           monto = COALESCE($4, monto),
           moneda = COALESCE($5, moneda),
           descripcion = COALESCE($6, descripcion),
           fecha_aprobacion = COALESCE($7, fecha_aprobacion),
           metadata = $8,
           fecha_actualizacion = NOW()
         WHERE id = $9
         RETURNING *`,
        [
          payment.id,
          estado,
          payment.payment_type_id ?? null,
          payment.transaction_amount ?? null,
          payment.currency_id ?? null,
          payment.description ?? null,
          payment.date_approved ? new Date(payment.date_approved) : null,
          JSON.stringify({ ...metadataActual(previa.metadata), _mp_payment_summary: resumen }),
          previa.id,
        ]
      );
      if (rows[0]) return rows[0];
    }
  }

  const { rows } = await db.query(
    `INSERT INTO pagos (
       id_reserva, id_orden_externa, mp_preference_id, mp_payment_id, mp_payment_status,
       mp_payment_type, monto, moneda, descripcion, fecha_aprobacion, metadata, id_empresa
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (mp_payment_id) DO UPDATE SET
       mp_payment_status = EXCLUDED.mp_payment_status,
       mp_payment_type = EXCLUDED.mp_payment_type,
       fecha_aprobacion = EXCLUDED.fecha_aprobacion,
       metadata = COALESCE(pagos.metadata, '{}'::jsonb) || EXCLUDED.metadata::jsonb,
       fecha_actualizacion = NOW()
     RETURNING *`,
    [
      payment.metadata?.id_reserva || null,
      orderId,
      mpPreferenceId,
      payment.id,
      estado,
      payment.payment_type_id ?? null,
      payment.transaction_amount ?? null,
      payment.currency_id ?? null,
      payment.description ?? null,
      payment.date_approved ? new Date(payment.date_approved) : null,
      JSON.stringify({ _mp_payment_summary: resumen }),
      idEmpresa,
    ]
  );
  return rows[0];
}

// Actualiza un pago identificado por el id de Mercado Pago (pagos sin reserva).
export async function actualizarEstadoPagoProveedor(db, mpPaymentId, status, metadata = {}) {
  const { rows } = await db.query(
    `UPDATE pagos
        SET mp_payment_status = $1,
            metadata = metadata || $2,
            fecha_actualizacion = NOW()
      WHERE mp_payment_id = $3
      RETURNING *`,
    [status, JSON.stringify(metadata), mpPaymentId]
  );
  return rows[0] ?? null;
}

export async function marcarPagoReembolsado(db, idPago, status, metadata) {
  await db.query(
    `UPDATE pagos
        SET mp_payment_status = $1,
            metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
            fecha_actualizacion = NOW()
      WHERE id = $3`,
    [status, JSON.stringify(metadata), idPago]
  );
}

export async function registrarReembolso(db, { idPago, refund, monto, moneda, motivo, clave }) {
  await db.query(
    `INSERT INTO reembolsos (id_pago, mp_refund_id, monto, moneda, estado, motivo, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (mp_refund_id) DO NOTHING`,
    [
      idPago,
      String(refund.id),
      monto,
      moneda,
      String(refund.status).toLowerCase(),
      motivo,
      JSON.stringify({ ...refund, smartlot: { origen: 'automatico', claveIdempotencia: clave, motivo } }),
    ]
  );
}

export async function registrarEventoWebhook(db, evento) {
  await db.query(
    `INSERT INTO webhook_eventos (mp_event_id, tipo_evento, mp_payment_id, payload, firma_valida)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (mp_event_id) DO NOTHING
     RETURNING *`,
    [evento.id, evento.type, evento.data?.id ?? null, JSON.stringify(evento), true]
  );
}

export async function marcarEventoProcesado(db, mpEventId, error = null) {
  await db.query(
    `UPDATE webhook_eventos
        SET procesado = TRUE,
            fecha_procesamiento = NOW(),
            error_procesamiento = $1
      WHERE mp_event_id = $2`,
    [error, mpEventId]
  );
}
