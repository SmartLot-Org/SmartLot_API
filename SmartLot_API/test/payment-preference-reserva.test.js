import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';

process.env.MP_WEBHOOK_SECRET = 'secreto-de-prueba';

const state = {
  queries: [],
  preferences: [],
  options: [],
  onQuery: async () => ({ rows: [], rowCount: 0 }),
};

mock.module('../src/services/mpService.js', {
  namedExports: {
    createPreference: async (items, orderId, backUrls, metadata, opciones) => {
      state.preferences.push(orderId);
      state.options.push(opciones);
      return { id: 'pref-1', init_point: 'https://init.example/pref-1', sandbox_init_point: 'https://sandbox.example/pref-1' };
    },
    getPreference: async (id) => ({ id, init_point: `https://init.example/${id}`, sandbox_init_point: `https://sandbox.example/${id}` }),
    getPayment: async () => ({}), getMerchantOrder: async () => ({}), verifySignature: () => true,
    refundPayment: async () => ({}), searchPayments: async () => ({ results: [] }), isSandbox: () => false,
  },
});

const dbQuery = async (sql, params = []) => {
  state.queries.push({ sql, params });
  return state.onQuery(sql, params);
};
mock.module('../src/database/db.js', {
  defaultExport: { query: dbQuery, connect: async () => ({ query: dbQuery, release() {} }) },
});

const { default: controller } = await import('../src/controllers/paymentController.js');
const { default: errorHandler } = await import('../src/middlewares/errorHandler.js');

const empleado = { id: 7, id_rol: 2 };
const app = express();
app.use(express.json());
app.use((req, res, next) => { req.usuario = empleado; next(); });
app.use(controller);
app.use(errorHandler);

const enMinutos = (minutos) => new Date(Date.now() + minutos * 60_000);
const reservaPendiente = (extra = {}) => ({
  id: 5, id_usuario: 7, responsable_pago: 'empleado', estado_reserva: 'pendiente_pago',
  importe_estimado: '1000.00', retencion_pago_hasta: enMinutos(5), ...extra,
});

// Enruta las consultas que toca el flujo de preferencia; cualquier otra devuelve vacío.
function escenario({ reserva = reservaPendiente(), preferencia = null, vencida = false } = {}) {
  state.onQuery = async (sql) => {
    if (sql.includes("SET estado_reserva='expirada'")) {
      return vencida ? { rows: [{ id: 5 }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes('SELECT r.* FROM reservas r')) {
      return reserva ? { rows: [reserva], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes('mp_preference_id FROM pagos')) {
      return preferencia ? { rows: [{ mp_preference_id: preferencia }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  };
}

test.beforeEach(() => {
  state.queries.length = 0;
  state.preferences.length = 0;
  state.options.length = 0;
  escenario();
});

test('una reserva con la retención vencida responde 409 RESERVATION_HOLD_EXPIRED', async () => {
  escenario({ vencida: true });
  const res = await request(app).post('/preference').send({ idReserva: 5 });

  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'RESERVATION_HOLD_EXPIRED');
  assert.equal(state.preferences.length, 0);
});

test('solo se expira una reserva propia: el UPDATE filtra por el empleado', async () => {
  await request(app).post('/preference').send({ idReserva: 5 });
  const update = state.queries.find((q) => q.sql.includes("SET estado_reserva='expirada'"));

  assert.match(update.sql, /id_usuario=\$2/);
  assert.deepEqual(update.params, [5, 7]);
});

test('una reserva inexistente o ajena responde 404 sin revelar cuál de las dos es', async () => {
  escenario({ reserva: null });
  const res = await request(app).post('/preference').send({ idReserva: 5 });

  assert.equal(res.status, 404);
  assert.equal(res.body.message, 'La reserva no existe.');
});

test('una reserva propia ya pagada responde 409', async () => {
  escenario({ reserva: reservaPendiente({ estado_reserva: 'confirmada' }) });
  const res = await request(app).post('/preference').send({ idReserva: 5 });

  assert.equal(res.status, 409);
  assert.equal(res.body.message, 'La reserva no está pendiente de pago.');
});

test('el checkout se crea bajo el lock de la reserva, vence con la retención y excluye medios offline', async () => {
  const reserva = reservaPendiente();
  escenario({ reserva });
  const res = await request(app).post('/preference').send({ idReserva: 5 });

  assert.equal(res.status, 201);
  assert.equal(res.body.preferenceId, 'pref-1');
  assert.equal(res.body.initPoint, 'https://init.example/pref-1');
  assert.equal(state.preferences.length, 1);
  assert.deepEqual(state.options[0], { expiraEn: reserva.retencion_pago_hasta, excluirMediosOffline: true });

  const sqls = state.queries.map((q) => q.sql);
  const lock = sqls.findIndex((sql) => sql.includes('SELECT r.* FROM reservas r') && sql.includes('FOR UPDATE'));
  const insert = sqls.findIndex((sql) => sql.includes('INSERT INTO pagos'));
  assert.ok(sqls.indexOf('BEGIN') < lock, 'la reserva se bloquea dentro de la transacción');
  assert.ok(lock < insert, 'la preferencia se registra después de bloquear la reserva');
  assert.ok(insert < sqls.indexOf('COMMIT'), 'la fila local se confirma con la transacción');
});

test('reintentar reutiliza la preferencia existente y devuelve su enlace de pago', async () => {
  escenario({ preferencia: 'pref-old' });
  const res = await request(app).post('/preference').send({ idReserva: 5 });

  assert.equal(res.status, 200);
  assert.equal(res.body.preferenceId, 'pref-old');
  assert.equal(res.body.initPoint, 'https://init.example/pref-old');
  assert.equal(res.body.reused, true);
  assert.equal(state.preferences.length, 0, 'no crea una segunda preferencia pagable');
});

test('una reserva sin importe no genera preferencia de $0', async () => {
  escenario({ reserva: reservaPendiente({ importe_estimado: '0.00' }) });
  const res = await request(app).post('/preference').send({ idReserva: 5 });

  assert.equal(res.status, 409);
  assert.equal(res.body.message, 'La reserva no requiere pago.');
  assert.equal(state.preferences.length, 0);
});

test('una reserva liberada (Borrado) no admite pago', async () => {
  escenario({ reserva: reservaPendiente({ Borrado: true }) });
  const res = await request(app).post('/preference').send({ idReserva: 5 });

  assert.equal(res.status, 404);
  assert.equal(state.preferences.length, 0);
});

test('una retención ya vencida que la base todavía no expiró no crea preferencia', async () => {
  escenario({ reserva: reservaPendiente({ retencion_pago_hasta: enMinutos(-1) }) });
  const res = await request(app).post('/preference').send({ idReserva: 5 });

  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'RESERVATION_HOLD_EXPIRED');
  assert.equal(state.preferences.length, 0);
});
