import { randomBytes } from 'node:crypto';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import request from 'supertest';

// Cancelación administrativa de órdenes empresariales sobre SQL real (PGlite). Mercado Pago
// está simulado: la suite comprueba la base, los triggers, el alcance y el pago tardío.
process.env.MP_WEBHOOK_SECRET = randomBytes(32).toString('hex');

const db = new PGlite();
let tail = Promise.resolve();
let provider = {};
let calls = [];
let refundCalls = [];
const pool = {
  query: (sql, params) => db.query(sql, params),
  connect: async () => {
    const previous = tail;
    let release;
    tail = new Promise(resolve => { release = resolve; });
    await previous;
    return { query: (sql, params) => db.query(sql, params), release };
  }
};
mock.module('../src/database/db.js', { defaultExport: pool });
mock.module('../src/services/mpService.js', { namedExports: {
  createPreference: async (items, reference) => {
    calls.push({ items, reference });
    return { id: `pref-${reference}`, init_point: 'https://checkout.test', sandbox_init_point: 'https://sandbox.test' };
  },
  refundPayment: async (id, amount, key) => {
    refundCalls.push({ id: String(id), amount, key });
    return { id: `refund-${id}`, status: 'approved', amount: provider.transaction_amount ?? amount };
  },
  getPayment: async () => structuredClone(provider),
  getMerchantOrder: async () => null,
  searchPayments: async () => ({ results: [], paging: { total: 0 } }),
  isSandbox: () => true,
  verifySignature: () => true
} });
const { createEnterprisePreference, syncEnterprisePayment } = await import('../src/services/enterprisePaymentService.js');
const { default: Controller } = await import('../src/controllers/paymentController.js');
const { default: AccountService } = await import('../src/services/cuentaCorrienteService.js');

const admin = { id: 1, id_rol: 1, id_empresa: 10, id_sede: null };
const adminSede = { id: 2, id_rol: 1, id_empresa: 10, id_sede: 101 };
const adminOtraEmpresa = { id: 3, id_rol: 1, id_empresa: 20, id_sede: null };
const superadmin = { id: 4, id_rol: 4 };

const app = express();
app.use(express.json());
app.use((req, res, next) => { req.usuario = req.headers.actor ? JSON.parse(req.headers.actor) : admin; next(); });
app.use(Controller);
app.use((error, req, res, next) => res.status(error.statusCode || 500).json({ message: error.message }));

const cancelar = (consumosIds, actor) => {
  const peticion = request(app).post('/ordenes-empresariales/cancelar');
  if (actor) peticion.set('actor', JSON.stringify(actor));
  return peticion.send({ consumosIds });
};
const account = () => new AccountService().getAdminAsync({}, admin);
const movimiento = async id => (await account()).items.flatMap(g => g.movimientos).find(m => m.idConsumo === id);
const aprobado = order => ({ id: '900', status: 'approved', transaction_amount: order.amount, currency_id: 'ARS',
  transaction_amount_refunded: 0, external_reference: order.orderId, preference_id: order.preferenceId });
const ordenes = async () => (await db.query('SELECT reference,settled,accepted_payment_id,cancelled_at,cancelled_by,reconciliation_issue FROM enterprise_payment_orders ORDER BY reference')).rows;

test.before(async () => {
  await db.exec(`
    CREATE TABLE empresas(id integer PRIMARY KEY);
    CREATE TABLE sedes(id integer PRIMARY KEY,id_empresa integer,nombre text);
    CREATE TABLE garages(id integer PRIMARY KEY,nombre text);
    CREATE TABLE usuarios(id integer PRIMARY KEY,id_empresa integer);
    CREATE TABLE reservas(id integer PRIMARY KEY,id_usuario integer,estado_reserva text DEFAULT 'pendiente_pago');
    CREATE TABLE consumos_reserva(id bigint PRIMARY KEY,id_reserva integer,id_empresa integer,id_sede integer,id_garage integer,
      responsable_pago text,importe_generado numeric(12,2),fecha_inicio timestamp,fecha_fin timestamp,tipo_vehiculo text,
      minutos_facturados integer,tarifa_hora_aplicada numeric);
    CREATE TABLE pagos(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),id_reserva integer,id_empresa integer,id_orden_externa varchar(100),
      mp_preference_id varchar(100) UNIQUE,mp_payment_id varchar(100) UNIQUE,mp_payment_status text DEFAULT 'pending',mp_payment_type text,
      monto numeric(12,2),moneda text,descripcion text,fecha_aprobacion timestamptz,fecha_creacion timestamptz DEFAULT now(),fecha_actualizacion timestamptz,
      metadata jsonb DEFAULT '{}');
    CREATE TABLE reembolsos(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),id_pago uuid REFERENCES pagos(id),
      mp_refund_id text UNIQUE,monto numeric,moneda text,estado text,motivo text,metadata jsonb,fecha_creacion timestamptz DEFAULT now());
    CREATE TABLE webhook_eventos(id uuid DEFAULT gen_random_uuid(),mp_event_id text UNIQUE,tipo_evento text,mp_payment_id text,payload jsonb,
      firma_valida boolean,procesado boolean,fecha_procesamiento timestamptz,error_procesamiento text);
    INSERT INTO empresas VALUES(10),(20);
    INSERT INTO sedes VALUES(101,10,'A'),(102,10,'B'),(201,20,'C');
    INSERT INTO garages VALUES(1,'Garage');
    INSERT INTO usuarios VALUES(1,10),(2,10),(3,20),(4,NULL);
  `);
  await db.exec(await readFile(new URL('../migrations/20261022123341_seg03_enterprise_payment_orders.sql', import.meta.url), 'utf8'));
  await db.exec(await readFile(new URL('../migrations/20261022130158_seg03_enterprise_payment_attempts.sql', import.meta.url), 'utf8'));
  await db.exec(await readFile(new URL('../migrations/20261205100000_seg03_enterprise_order_cancellation.sql', import.meta.url), 'utf8'));
});
test.beforeEach(async () => {
  calls = []; refundCalls = []; provider = {};
  await db.exec(`TRUNCATE enterprise_payment_consumptions,enterprise_payment_orders,pagos,consumos_reserva,reservas,webhook_eventos CASCADE;
    INSERT INTO reservas VALUES(1,2,'pendiente_pago'),(2,2,'pendiente_pago'),(3,2,'pendiente_pago'),(4,2,'pendiente_pago');
    INSERT INTO consumos_reserva(id,id_reserva,id_empresa,id_sede,id_garage,responsable_pago,importe_generado,fecha_inicio,fecha_fin,minutos_facturados,tarifa_hora_aplicada) VALUES
    (1,1,10,101,1,'empresa',120.15,'2026-10-01','2026-10-02',60,120.15),
    (2,2,10,101,1,'empresa',30.25,'2026-10-01','2026-10-02',60,30.25),
    (3,3,10,102,1,'empresa',50,'2026-10-01','2026-10-02',60,50),
    (4,4,20,201,1,'empresa',50,'2026-10-01','2026-10-02',60,50);
  `);
});
test.after(() => db.close());

test('cancelar una orden sin pago libera sus consumos, conserva el historial y registra al responsable', async () => {
  const orden = await createEnterprisePreference(admin, { consumosIds: [1, 2] });
  const res = await cancelar(['1', '2']);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { canceladas: [{ orderId: orden.orderId, amount: 150.4, consumosIds: ['1', '2'] }] });
  const [fila] = await ordenes();
  assert.equal(fila.settled, false);
  assert.ok(fila.cancelled_at instanceof Date);
  assert.equal(fila.cancelled_by, 1);
  const claims = (await db.query('SELECT consumption_id, released_at FROM enterprise_payment_consumptions ORDER BY consumption_id')).rows;
  assert.deepEqual(claims.map(c => c.consumption_id), [1, 2]);
  assert.ok(claims.every(c => c.released_at instanceof Date));
  assert.equal((await db.query('SELECT mp_payment_status FROM pagos')).rows[0].mp_payment_status, 'cancelled');
});

test('la cuenta corriente exige regularizacion antes de cancelar y no la muestra despues', async () => {
  await createEnterprisePreference(admin, { consumosIds: [1] });
  assert.equal((await movimiento(1)).requiereRegularizacion, true);
  assert.equal((await cancelar(['1'])).status, 200);
  const despues = await movimiento(1);
  assert.equal(despues.pagado, false);
  assert.equal(despues.requiereRegularizacion, false);
});

test('un consumo liberado admite una orden nueva; el historial no se borra y una segunda asociacion activa la rechaza la base', async () => {
  const primera = await createEnterprisePreference(admin, { consumosIds: [1] });
  assert.equal((await cancelar(['1'])).status, 200);
  const segunda = await createEnterprisePreference(admin, { consumosIds: [1] });
  assert.notEqual(segunda.orderId, primera.orderId);
  assert.equal(segunda.amount, 120.15);
  const claims = (await db.query('SELECT reference, released_at FROM enterprise_payment_consumptions WHERE consumption_id=1 ORDER BY released_at NULLS LAST')).rows;
  assert.equal(claims.length, 2);
  assert.equal(claims.filter(c => c.released_at === null).length, 1);
  await db.exec(`INSERT INTO enterprise_payment_orders(reference,id_empresa,expected_amount,currency) VALUES('EMP-otra',10,10,'ARS')`);
  await assert.rejects(
    db.query(`INSERT INTO enterprise_payment_consumptions(reference,consumption_id,expected_amount) VALUES('EMP-otra',1,10)`),
    { code: '23505' });
});

test('cancelar dos veces o una orden ya pagada responde 409 y no cambia nada', async () => {
  await createEnterprisePreference(admin, { consumosIds: [1] });
  assert.equal((await cancelar(['1'])).status, 200);
  assert.equal((await cancelar(['1'])).status, 409);

  const pagada = await createEnterprisePreference(admin, { consumosIds: [2] });
  await syncEnterprisePayment(aprobado(pagada));
  const res = await cancelar(['2']);
  assert.equal(res.status, 409);
  const fila = (await ordenes()).find(o => o.reference === pagada.orderId);
  assert.equal(fila.settled, true);
  assert.equal(fila.cancelled_at, null);
  assert.equal((await movimiento(2)).pagado, true);
});

test('un pago aprobado con importe incorrecto deja evidencia y bloquea la cancelacion', async () => {
  const orden = await createEnterprisePreference(admin, { consumosIds: [1] });
  await syncEnterprisePayment({ ...aprobado(orden), transaction_amount: 0.1 });
  assert.equal((await cancelar(['1'])).status, 409);
  assert.equal((await ordenes())[0].cancelled_at, null);
  assert.equal((await movimiento(1)).pagado, false);
});

test('una incidencia de conciliacion bloquea la cancelacion', async () => {
  await createEnterprisePreference(admin, { consumosIds: [1] });
  await db.exec(`UPDATE enterprise_payment_orders SET reconciliation_issue='multiple_approved_payments'`);
  assert.equal((await cancelar(['1'])).status, 409);
});

test('la cancelacion sigue el alcance: otra empresa y otra sede no ven ni cancelan la orden', async () => {
  await createEnterprisePreference(admin, { consumosIds: [1, 3] });
  assert.equal((await cancelar(['1'], adminOtraEmpresa)).status, 409);
  assert.equal((await cancelar(['1', '3'], adminSede)).status, 409);
  assert.equal((await ordenes())[0].cancelled_at, null);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM enterprise_payment_consumptions WHERE released_at IS NULL')).rows[0].n, 2);
});

test('un administrador de sede cancela las ordenes de su sede', async () => {
  const orden = await createEnterprisePreference(adminSede, { consumosIds: [2] });
  const res = await cancelar(['2'], adminSede);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.canceladas[0].orderId, orden.orderId);
  assert.equal((await ordenes())[0].cancelled_by, 2);
});

test('el superadmin cancela con alcance global', async () => {
  await createEnterprisePreference(admin, { consumosIds: [1, 3] });
  const res = await cancelar(['1', '3'], superadmin);
  assert.equal(res.status, 200, res.text);
  assert.equal((await ordenes())[0].cancelled_by, 4);
});

for (const [nombre, actor] of [
  ['empleado', { ...admin, id_rol: 2 }], ['garagista', { ...admin, id_rol: 3 }], ['dueno', { ...admin, id_rol: 5 }]
]) {
  test(`el rol ${nombre} no puede cancelar ordenes empresariales`, async () => {
    await createEnterprisePreference(admin, { consumosIds: [1] });
    assert.equal((await cancelar(['1'], actor)).status, 403);
    assert.equal((await ordenes())[0].cancelled_at, null);
  });
}

test('la seleccion invalida responde 400 y una sin orden pendiente responde 409', async () => {
  assert.equal((await cancelar([])).status, 400);
  assert.equal((await cancelar(['x'])).status, 400);
  assert.equal((await cancelar(['1'])).status, 409);
});

test('dos cancelaciones simultaneas: una cancela y la otra recibe 409', async () => {
  await createEnterprisePreference(admin, { consumosIds: [1] });
  const [a, b] = await Promise.all([cancelar(['1']), cancelar(['1'])]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal((await ordenes()).filter(o => o.cancelled_at).length, 1);
});

test('un pago que llega despues de cancelar se reembolsa con clave idempotente y no liquida la orden', async () => {
  const orden = await createEnterprisePreference(admin, { consumosIds: [1] });
  assert.equal((await cancelar(['1'])).status, 200);
  provider = aprobado(orden);
  await syncEnterprisePayment(aprobado(orden));
  assert.deepEqual(refundCalls, [{ id: '900', amount: undefined, key: 'smartlot-reembolso-orden-cancelada:900' }]);
  const fila = (await ordenes())[0];
  assert.deepEqual([fila.settled, fila.accepted_payment_id, fila.reconciliation_issue],
    [false, null, 'approved_after_cancellation']);
  const intento = (await db.query('SELECT payment_id, refund_snapshot FROM enterprise_payment_attempts')).rows[0];
  assert.equal(intento.payment_id, '900');
  assert.equal(intento.refund_snapshot.id, 'refund-900');
  assert.equal((await movimiento(1)).pagado, false);

  // Reintento del mismo webhook: Mercado Pago devuelve el mismo reembolso por la misma clave.
  await syncEnterprisePayment(aprobado(orden));
  assert.deepEqual([...new Set(refundCalls.map(c => c.key))], ['smartlot-reembolso-orden-cancelada:900']);
});

test('cancelar con un solo consumo de una orden de dos libera ambos y los lista en la respuesta', async () => {
  await createEnterprisePreference(admin, { consumosIds: [1, 2] });
  const res = await cancelar(['2']);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body.canceladas.map(o => o.consumosIds), [['1', '2']]);
  const claims = (await db.query('SELECT released_at FROM enterprise_payment_consumptions')).rows;
  assert.equal(claims.length, 2);
  assert.ok(claims.every(c => c.released_at instanceof Date));
  assert.equal((await movimiento(1)).requiereRegularizacion, false);
});

test('un pago en proceso no bloquea la cancelacion; si luego se aprueba se reembolsa', async () => {
  const orden = await createEnterprisePreference(admin, { consumosIds: [1] });
  await syncEnterprisePayment({ ...aprobado(orden), status: 'in_process' });
  assert.equal((await cancelar(['1'])).status, 200);
  assert.equal(refundCalls.length, 0);
  await syncEnterprisePayment(aprobado(orden));
  assert.equal(refundCalls.length, 1);
  assert.equal((await ordenes())[0].settled, false);
});

test('una orden cancelada no puede liquidarse, borrarse ni cambiar sus asociaciones desde SQL', async () => {
  const orden = await createEnterprisePreference(admin, { consumosIds: [1] });
  assert.equal((await cancelar(['1'])).status, 200);
  await assert.rejects(db.query('UPDATE enterprise_payment_orders SET settled=true WHERE reference=$1', [orden.orderId]),
    /Una orden cancelada no puede tener pago/);
  await assert.rejects(db.query('UPDATE enterprise_payment_orders SET cancelled_at=NULL WHERE reference=$1', [orden.orderId]),
    /inmutables/);
  await assert.rejects(db.query('UPDATE enterprise_payment_consumptions SET released_at=NULL WHERE reference=$1', [orden.orderId]),
    /inmutables/);
  await assert.rejects(db.query('UPDATE enterprise_payment_consumptions SET expected_amount=1 WHERE reference=$1', [orden.orderId]),
    /inmutables/);
  await assert.rejects(db.query('DELETE FROM enterprise_payment_consumptions WHERE reference=$1', [orden.orderId]),
    /No se elimina la trazabilidad/);
});
