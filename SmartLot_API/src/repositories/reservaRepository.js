// reservaRepository.js
import pool from '../database/db.js';
import { ACTIVE_RESERVATION_SQL, reservationPolicy, enforceReservationLimit } from '../helpers/reservationPolicy.js';
import { getTenantCondition } from '../helpers/tenantFilter.js';
import { writeTenantFilter } from '../helpers/writeTenantFilter.js';

const withoutQrToken = (row) => {
    if (!row) return row;
    const { qr_token, qr_salida_token, ...safeRow } = row;
    return safeRow;
};

const withoutQrTokens = (rows) => rows.map(withoutQrToken);

// Solo una reserva del empleado con importe positivo espera un pago. Con importe 0, la
// preferencia de Mercado Pago sería de $0 (rechazada) y la reserva quedaría retenida sin salida.
const requierePagoReserva = (responsable, importe) => responsable === 'empleado' && Number(importe) > 0;

export default class ReservaRepository {
    constructor() {
        console.log('Estoy en: ReservaRepository.constructor()');
    }

    expirePendingAsync = async (client = pool, id = null) => (await client.query(
        `UPDATE reservas SET estado_reserva='expirada'
          WHERE estado_reserva='pendiente_pago' AND retencion_pago_hasta<=NOW()
            AND ($1::bigint IS NULL OR id=$1) RETURNING id`, [id]
    )).rowCount;

    // Cotización: trato, cupo, quién paga, tarifa e importe. Es la misma regla para
    // crear y para editar (excludeId deja afuera a la reserva que se está editando),
    // así una edición no puede conservar el importe de otro horario, garage o vehículo.
    _quoteWithClientAsync = async (entity, client, { lockUser = true, enforceLimit = false, excludeId = null } = {}) => {
        const user = (await client.query(
            `SELECT u.id,u.id_sede,u.limite_reservas_activas,COALESCE(u.id_empresa,s.id_empresa) AS id_empresa
               FROM usuarios u
               LEFT JOIN sedes s ON s.id=u.id_sede AND COALESCE(s."Borrado",false)=false
              WHERE u.id=$1 AND COALESCE(u.activo,true)=true
                AND COALESCE(u."Borrado",false)=false ${lockUser ? 'FOR UPDATE OF u' : ''}`,
            [entity.id_usuario]
        )).rows[0];
        if (!user) throw Object.assign(new Error('El empleado no existe o esta inactivo.'), { statusCode: 403 });
        // Una consulta separada después del bloqueo ve los inserts ya confirmados
        // por la petición anterior (READ COMMITTED).
        const current = await this.countActiveByUserAsync(user.id, client, excludeId);
        const politicaReservas = reservationPolicy(user.limite_reservas_activas, current);
        if (enforceLimit) enforceReservationLimit(user.limite_reservas_activas, current);
        if (!user.id_sede) throw Object.assign(new Error('El empleado no tiene una sede asignada.'), { statusCode: 409 });
        if (!user.id_empresa) throw Object.assign(new Error('La sede del empleado no pertenece a una empresa activa.'), { statusCode: 409 });
        const vehicle = (await client.query(`SELECT id,tipo_vehiculo::text tipo_vehiculo FROM vehiculos WHERE id=$1 AND id_usuario=$2 AND COALESCE("Borrado",false)=false`, [entity.id_vehiculo,user.id])).rows[0];
        if (!vehicle) throw Object.assign(new Error('El vehiculo no pertenece al empleado autenticado.'), { statusCode: 403 });
        const garage = (await client.query(`SELECT id,capacidad,estado FROM garages WHERE id=$1 AND COALESCE("Borrado",false)=false FOR UPDATE`, [entity.id_garage])).rows[0];
        if (!garage || garage.estado === false) throw Object.assign(new Error('El garage no existe o no esta activo.'), { statusCode: 404 });
        const trato = (await client.query(`SELECT * FROM trato_empresa_garage WHERE id_sede=$1 AND id_garage=$2 AND COALESCE("Borrado",false)=false FOR UPDATE`, [user.id_sede,entity.id_garage])).rows[0];
        if (!trato) throw Object.assign(new Error('No existe un trato activo para la sede y el garage.'), { statusCode: 409 });
        // Las columnas fecha_entrada/fecha_salida son timestamp SIN zona horaria
        // y guardan hora local de Argentina. Comparar naive-vs-naive (los casts
        // ::timestamptz promueven el naive usando el timezone de la sesion de
        // Supabase (UTC) y corrian los solapes 3 horas).
        const active = `COALESCE("Borrado",false)=false AND (estado_reserva='confirmada' OR (estado_reserva='pendiente_pago' AND retencion_pago_hasta>NOW())) AND fecha_entrada<$2::timestamp AND fecha_salida>$1::timestamp AND ($5::bigint IS NULL OR id<>$5)`;
        if ((await client.query(`SELECT 1 FROM reservas WHERE (id_usuario=$3 OR id_vehiculo=$4) AND ${active} LIMIT 1`, [entity.fecha_entrada,entity.fecha_salida,user.id,vehicle.id,excludeId])).rowCount) throw Object.assign(new Error('El empleado o vehiculo ya tiene una reserva en ese intervalo.'), { statusCode: 409 });
        // El cupo lo ocupan las reservas dentro del cupo; las "extra" ya lo excedieron y no lo consumen.
        const counts = (await client.query(`SELECT COUNT(*) FILTER (WHERE id_trato=$4 AND tipo_cupo IS DISTINCT FROM 'extra')::int trato,COUNT(*)::int garage FROM reservas WHERE id_garage=$3 AND ${active}`, [entity.fecha_entrada,entity.fecha_salida,entity.id_garage,trato.id,excludeId])).rows[0];
        if (Number(counts.garage)>=Number(garage.capacidad)) throw Object.assign(new Error('El garage no tiene capacidad general disponible.'), { statusCode: 409 });
        const tipoCupo = Number(counts.trato)<Number(trato.cantidad_cocheras)?'dentro_cupo':'extra';
        const responsable = trato.modalidad_pago==='empresa_cubre_cupo'&&tipoCupo==='dentro_cupo'?'empresa':'empleado';
        const column = {auto:'precio_auto',moto:'precio_moto',pickup:'precio_pickup'}[vehicle.tipo_vehiculo];
        const tarifa = Number(trato[column]);
        if (!column||!Number.isFinite(tarifa)||tarifa<0) throw Object.assign(new Error('El trato no tiene una tarifa valida para el vehiculo.'), { statusCode: 409 });
        const minutos=Math.round((new Date(entity.fecha_salida)-new Date(entity.fecha_entrada))/60000);
        const importe=Number((tarifa*minutos/60).toFixed(2));
        return { user, vehicle, trato, tipoCupo, responsable, tarifa, minutos, importe, politicaReservas };
    };

    quoteAndCreateWithClientAsync = async (entity, client, insert = true) => {
        await this.expirePendingAsync(client);
        const { user, vehicle, trato, tipoCupo, responsable, tarifa, minutos, importe, politicaReservas } =
            await this._quoteWithClientAsync(entity, client, { lockUser: insert, enforceLimit: insert });
        const requierePago = requierePagoReserva(responsable, importe);
        const snap={id_trato:trato.id,modalidad_pago_aplicada:trato.modalidad_pago,tipo_cupo:tipoCupo,responsable_pago:responsable,tarifa_hora_aplicada:tarifa,importe_estimado:importe,estado_reserva:requierePago?'pendiente_pago':'confirmada',retencion_pago_hasta:requierePago?new Date(Date.now()+600000):null};
        if (!insert) return {idTrato:trato.id,modalidadPago:trato.modalidad_pago,tipoCupo,responsablePago:responsable,tipoVehiculo:vehicle.tipo_vehiculo,tarifaHora:tarifa,minutos,importe,requierePago,politicaReservas};
        return withoutQrToken((await client.query(
            `INSERT INTO reservas
                (id_usuario,id_garage,id_vehiculo,fecha_entrada,fecha_salida,entro,salio,dia,
                 id_trato,modalidad_pago_aplicada,tipo_cupo,responsable_pago,
                 tarifa_hora_aplicada,importe_estimado,estado_reserva,retencion_pago_hasta)
             VALUES
                ($1,$2,$3,$4,$5,false,false,$6,$7,$8,$9,$10,$11,$12,
                 $13::estado_reserva_enum,$14)
             RETURNING *`,
            [
                user.id,
                entity.id_garage,
                vehicle.id,
                entity.fecha_entrada,
                entity.fecha_salida,
                entity.dia,
                snap.id_trato,
                snap.modalidad_pago_aplicada,
                snap.tipo_cupo,
                snap.responsable_pago,
                snap.tarifa_hora_aplicada,
                snap.importe_estimado,
                snap.estado_reserva,
                snap.retencion_pago_hasta,
            ]
        )).rows[0]);
    };

    countActiveByUserAsync = async (idUsuario, client = pool, excludeId = null) => {
        const result = await client.query(
            `SELECT COUNT(*)::int AS activas FROM reservas
              WHERE id_usuario=$1 AND ${ACTIVE_RESERVATION_SQL}
                AND ($2::bigint IS NULL OR id<>$2)`, [idUsuario, excludeId]
        );
        return result.rows[0].activas;
    };

    // Una edición mantiene su lugar aunque el administrador haya bajado el
    // límite. No permite cambiar titular ni reactivar reservas no vigentes, y
    // vuelve a cotizar con la regla del alta.
    updateWithLimitAsync = async (id, entity) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await this.expirePendingAsync(client);
            const user = (await client.query(
                'SELECT id FROM usuarios WHERE id=$1 FOR UPDATE', [entity.id_usuario]
            )).rows[0];
            if (!user) throw Object.assign(new Error('Empleado inexistente.'), { statusCode: 404 });
            const current = (await client.query(
                `SELECT *, (${ACTIVE_RESERVATION_SQL}) AS vigente FROM reservas WHERE id=$1 FOR UPDATE`, [id]
            )).rows[0];
            if (!current || Number(current.id_usuario) !== Number(entity.id_usuario) || !current.vigente || current.entro || current.salio) {
                throw Object.assign(new Error('La reserva ya no puede modificarse ni reactivarse.'), { statusCode: 409 });
            }
            const quote = await this._quoteWithClientAsync(entity, client, { lockUser: false, excludeId: id });
            const snap = await this._snapshotForEditAsync(current, quote, client);
            const result = await client.query(
                `UPDATE reservas SET id_garage=$1, id_vehiculo=$2, fecha_entrada=$3,
                    fecha_salida=$4, dia=$5, id_trato=$6, modalidad_pago_aplicada=$7,
                    tipo_cupo=$8, responsable_pago=$9, tarifa_hora_aplicada=$10,
                    importe_estimado=$11, estado_reserva=$12::estado_reserva_enum,
                    retencion_pago_hasta=$13
                  WHERE id=$14 RETURNING *`,
                [entity.id_garage, entity.id_vehiculo, entity.fecha_entrada, entity.fecha_salida, entity.dia,
                    snap.id_trato, snap.modalidad_pago_aplicada, snap.tipo_cupo, snap.responsable_pago,
                    snap.tarifa_hora_aplicada, snap.importe_estimado, snap.estado_reserva,
                    snap.retencion_pago_hasta, id]
            );
            await client.query('COMMIT');
            return withoutQrToken(result.rows[0]);
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally { client.release(); }
    };

    // Decide la "foto" económica de una reserva editada. Si ya se pagó, o si ya
    // tiene una preferencia de Mercado Pago emitida por su importe, el precio no
    // puede cambiar: el pago quedaría por otro monto. Lo mismo si la edición la
    // pasa a cargo del empleado estando confirmada sin pago. En esos casos se
    // cancela (o se libera la retención) y se vuelve a reservar.
    _snapshotForEditAsync = async (current, quote, client) => {
        const snap = {
            id_trato: quote.trato.id,
            modalidad_pago_aplicada: quote.trato.modalidad_pago,
            tipo_cupo: quote.tipoCupo,
            responsable_pago: quote.responsable,
            tarifa_hora_aplicada: quote.tarifa,
            importe_estimado: quote.importe,
        };
        const cambia = Number(current.id_trato) !== Number(snap.id_trato) ||
            current.modalidad_pago_aplicada !== snap.modalidad_pago_aplicada ||
            current.tipo_cupo !== snap.tipo_cupo ||
            current.responsable_pago !== snap.responsable_pago ||
            Number(current.tarifa_hora_aplicada) !== snap.tarifa_hora_aplicada ||
            Number(current.importe_estimado) !== snap.importe_estimado;
        const repricing = () => Object.assign(
            new Error('El cambio modifica el importe o quién paga la reserva. Cancelala y volvé a reservar.'),
            { statusCode: 409, code: 'RESERVATION_REPRICE_REQUIRED' }
        );

        if (current.estado_reserva === 'pendiente_pago') {
            if (cambia && (await client.query('SELECT 1 FROM pagos WHERE id_reserva=$1 LIMIT 1', [current.id])).rowCount) {
                throw repricing();
            }
            return requierePagoReserva(snap.responsable_pago, snap.importe_estimado)
                ? { ...snap, estado_reserva: 'pendiente_pago', retencion_pago_hasta: current.retencion_pago_hasta }
                : { ...snap, estado_reserva: 'confirmada', retencion_pago_hasta: null };
        }
        if (cambia && (current.responsable_pago === 'empleado' || snap.responsable_pago === 'empleado')) {
            throw repricing();
        }
        return { ...snap, estado_reserva: current.estado_reserva, retencion_pago_hasta: null };
    };

    getAllAsync = async (requestingUser = null) => {
        const tenant = getTenantCondition(requestingUser, 1, { sedeColumn: 'u.id_sede', empresaColumn: 'u.id_empresa', ownerColumn: 'r.id_usuario' });
        const result = await pool.query(
            `SELECT r.* FROM reservas r
             INNER JOIN usuarios u ON u.id = r.id_usuario
             WHERE COALESCE(r."Borrado", false) = false ${tenant.sql}
             ORDER BY r.id`,
            [...tenant.params]
        );
        return withoutQrTokens(result.rows);
    }

    getControlAccesoAsync = async (id_garage, fecha, requestingUser) => {
        // El acceso del garagista/dueño se valida por usuario_garage; el filtro
        // de tenant por sede/empresa sigue aplicando a los demas roles.
        const tenant = getTenantCondition(requestingUser, 3, { sedeColumn: 'u.id_sede', empresaColumn: 'u.id_empresa', garageColumn: 'r.id_garage' });
        const result = await pool.query(
            `SELECT r.*,
                    CONCAT_WS(' ', u.nombre, u.apellido) AS conductor,
                    v.patente,
                    mo.nombre AS modelo_nombre,
                    ma.nombre AS marca_nombre
               FROM reservas r
               INNER JOIN usuarios u ON u.id = r.id_usuario
               INNER JOIN vehiculos v ON v.id = r.id_vehiculo
               LEFT JOIN modelos mo ON mo.id = v.id_modelo
               LEFT JOIN marcas ma ON ma.id = mo.id_marca
               WHERE r.id_garage = $1
                 AND COALESCE(r."Borrado", false) = false
                 AND r.estado_reserva <> 'expirada'
                 AND (r.fecha_entrada::date = $2::date
                     OR (COALESCE(r.entro, false) = true AND COALESCE(r.salio, false) = false))
                ${tenant.sql}
              ORDER BY r.fecha_entrada`,
            [id_garage, fecha, ...tenant.params]
        );
        return withoutQrTokens(result.rows);
    }

    getByIdAsync = async (id, requestingUser = null) => {
        const tenant = getTenantCondition(requestingUser, 2, { sedeColumn: 'u.id_sede', empresaColumn: 'u.id_empresa', ownerColumn: 'r.id_usuario' });
        const result = await pool.query(
            `SELECT r.* FROM reservas r
             INNER JOIN usuarios u ON u.id = r.id_usuario
             WHERE r.id = $1 AND COALESCE(r."Borrado", false) = false ${tenant.sql}`,
            [id, ...tenant.params]
        );
        return withoutQrToken(result.rows[0] ?? null);
    }

    getQrByIdAsync = async (id) => {
        const result = await pool.query(
            `SELECT id, id_usuario, fecha_salida, entro, salio, "Borrado", estado_reserva, qr_token, qr_salida_token
               FROM reservas
              WHERE id = $1`,
            [id]
        );
        return result.rows[0] ?? null;
    }

    getByQrTokenAsync = async (qrToken, type = 'ingreso', client = pool) => {
        const column = type === 'salida' ? 'qr_salida_token' : 'qr_token';
        const result = await client.query(
            `SELECT r.id, v.patente
               FROM reservas r
               INNER JOIN vehiculos v ON v.id = r.id_vehiculo
              WHERE r.${column} = $1::uuid
                AND COALESCE(r."Borrado", false) = false`,
            [qrToken]
        );
        return result.rows[0] ?? null;
    }

    getByIdForUpdateWithClientAsync = async (id, client, includeQrTokens = false) => {
        const result = await client.query(
            `SELECT r.*, v.patente
               FROM reservas r
               INNER JOIN vehiculos v ON v.id = r.id_vehiculo
              WHERE r.id = $1 AND COALESCE(r."Borrado", false) = false
              FOR UPDATE OF r`,
            [id]
        );
        const row = result.rows[0] ?? null;
        return includeQrTokens ? row : withoutQrToken(row);
    }

    getByUsuarioAsync = async (id_usuario, requestingUser = null) => {
        const tenant = getTenantCondition(requestingUser, 2, { sedeColumn: 'u.id_sede', empresaColumn: 'u.id_empresa', ownerColumn: 'r.id_usuario' });
        const result = await pool.query(
            `SELECT r.* FROM reservas r
             INNER JOIN usuarios u ON u.id = r.id_usuario
             WHERE r.id_usuario = $1
               AND COALESCE(r."Borrado", false) = false ${tenant.sql}
             ORDER BY r.fecha_entrada`,
            [id_usuario, ...tenant.params]
        );
        return withoutQrTokens(result.rows);
    }

    getByUsuarioWithDetailsAsync = async (id_usuario, requestingUser = null) => {
        const tenant = getTenantCondition(requestingUser, 2, { sedeColumn: 'u.id_sede', empresaColumn: 'u.id_empresa', ownerColumn: 'r.id_usuario' });
        const result = await pool.query(
            `SELECT
                r.id,
                r.id_usuario,
                r.id_garage,
                r.id_vehiculo,
                to_char(r.fecha_entrada, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS fecha_entrada,
                to_char(r.fecha_salida, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS fecha_salida,
                to_char(r.fecha_entrada, 'YYYY-MM-DD') AS fecha,
                to_char(r.fecha_entrada, 'HH24:MI') AS hora_entrada,
                to_char(r.fecha_salida, 'HH24:MI') AS hora_salida,
                r.entro,
                r.salio,
                r.dia,
                r."Borrado",
                r.modalidad_pago_aplicada,
                r.tipo_cupo,
                r.responsable_pago,
                r.tarifa_hora_aplicada,
                r.importe_estimado,
                r.estado_reserva,
                r.retencion_pago_hasta,
                g.nombre AS garage_nombre,
                g.piso AS garage_piso,
                g.ubicacion AS garage_ubicacion,
                v.patente,
                mo.nombre AS modelo_nombre,
                ma.nombre AS marca_nombre
              FROM reservas r
              INNER JOIN usuarios u ON u.id = r.id_usuario
              LEFT JOIN garages g ON r.id_garage = g.id
              LEFT JOIN vehiculos v ON r.id_vehiculo = v.id
              LEFT JOIN modelos mo ON v.id_modelo = mo.id
              LEFT JOIN marcas ma ON mo.id_marca = ma.id
               WHERE r.id_usuario = $1 ${tenant.sql}
               ORDER BY r.fecha_entrada DESC`,
            [id_usuario, ...tenant.params]
        );
        return withoutQrTokens(result.rows);
    }

    getActivasByUsuarioAsync = async (id_usuario) => {
        const result = await pool.query(
            `SELECT * FROM reservas
             WHERE id_usuario = $1
               AND COALESCE(salio, false) = false
               AND COALESCE("Borrado", false) = false
             ORDER BY fecha_entrada`,
            [id_usuario]
        );
        return withoutQrTokens(result.rows);
    }

    getActivasByGarageAsync = async (id_garage) => {
        const result = await pool.query(
            `SELECT * FROM reservas
             WHERE id_garage = $1
               AND COALESCE(salio, false) = false
               AND COALESCE("Borrado", false) = false
             ORDER BY fecha_entrada`,
            [id_garage]
        );
        return withoutQrTokens(result.rows);
    }

    getOverlapByVehiculoAsync = async (id_vehiculo, fecha_entrada, fecha_salida, excludeId = null) => {
        const result = await pool.query(
            `SELECT * FROM reservas
              WHERE id_vehiculo = $1
                AND fecha_entrada::date = $2::timestamp::date
                AND (fecha_entrada < $3::timestamp AND fecha_salida > $2::timestamp)
               AND COALESCE(salio, false) = false
               AND COALESCE("Borrado", false) = false
               AND ($4::integer IS NULL OR id != $4)`,
            [id_vehiculo, fecha_entrada, fecha_salida, excludeId]
        );
        return withoutQrTokens(result.rows);
    }

    getOverlapByUsuarioAsync = async (id_usuario, fecha_entrada, fecha_salida, excludeId = null) => {
        const result = await pool.query(
            `SELECT * FROM reservas
              WHERE id_usuario = $1
                AND fecha_entrada::date = $2::timestamp::date
                AND (fecha_entrada < $3::timestamp AND fecha_salida > $2::timestamp)
               AND COALESCE(salio, false) = false
               AND COALESCE("Borrado", false) = false
               AND ($4::integer IS NULL OR id != $4)`,
            [id_usuario, fecha_entrada, fecha_salida, excludeId]
        );
        return withoutQrTokens(result.rows);
    }

    getOverlapByGarageAsync = async (id_garage, fecha_entrada, fecha_salida, excludeId = null) => {
        const result = await pool.query(
            `SELECT * FROM reservas
             WHERE id_garage = $1
               AND fecha_entrada::date = $2::timestamp::date
               AND (fecha_entrada < $3::timestamp AND fecha_salida > $2::timestamp)
              AND COALESCE(salio, false) = false
              AND COALESCE("Borrado", false) = false
              AND ($4::integer IS NULL OR id != $4)`,
            [id_garage, fecha_entrada, fecha_salida, excludeId]
        );
        return withoutQrTokens(result.rows);
    }

    createAsync = async (entity) => {
        const result = await pool.query(
            `INSERT INTO reservas (id_usuario, id_garage, id_vehiculo, fecha_entrada, fecha_salida, entro, salio, dia)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
            [entity.id_usuario, entity.id_garage, entity.id_vehiculo,
             entity.fecha_entrada, entity.fecha_salida, entity.entro, entity.salio, entity.dia]
        );
        return withoutQrToken(result.rows[0]);
    }

    updateAsync = async (id, entity) => {
        const result = await pool.query(
            `UPDATE reservas SET id_usuario=$1, id_garage=$2, id_vehiculo=$3,
             fecha_entrada=$4, fecha_salida=$5, entro=$6, salio=$7, dia=$8 WHERE id=$9 AND COALESCE("Borrado", false) = false RETURNING *`,
            [entity.id_usuario, entity.id_garage, entity.id_vehiculo,
             entity.fecha_entrada, entity.fecha_salida, entity.entro, entity.salio, entity.dia, id]
        );
        return withoutQrToken(result.rows[0] ?? null);
    }

    createWithClientAsync = async (entity, client) => {
        const result = await client.query(
            `INSERT INTO reservas (id_usuario, id_garage, id_vehiculo, fecha_entrada, fecha_salida, entro, salio, dia)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
            [entity.id_usuario, entity.id_garage, entity.id_vehiculo,
             entity.fecha_entrada, entity.fecha_salida, entity.entro, entity.salio, entity.dia]
        );
        return withoutQrToken(result.rows[0]);
    }

    getForCancellationAsync = async (id, scope, client) => {
        const filter = writeTenantFilter(scope, 2, { company: 'u.id_empresa', site: 'u.id_sede', owner: 'r.id_usuario' });
        // Bloquear tambien al titular impide que su empresa/sede cambie entre
        // autorizacion y escritura; usa el mismo orden que las altas de reservas.
        const owner = (await client.query(`SELECT id_usuario FROM reservas WHERE id=$1`, [id])).rows[0];
        if (!owner) return null;
        await client.query('SELECT id FROM usuarios WHERE id=$1 FOR UPDATE', [owner.id_usuario]);
        return withoutQrToken((await client.query(`SELECT r.* FROM reservas r
            JOIN usuarios u ON u.id=r.id_usuario WHERE r.id=$1
            AND COALESCE(r."Borrado",false)=false ${filter.sql} FOR UPDATE OF r,u`, [id, ...filter.params])).rows[0] ?? null);
    }

    cancelarWithClientAsync = async (id, client, scope) => {
        const filter = writeTenantFilter(scope, 2, { company: 'u.id_empresa', site: 'u.id_sede', owner: 'r.id_usuario' });
        const result = await client.query(
            `UPDATE reservas r SET "Borrado"=true FROM usuarios u WHERE r.id=$1
                AND u.id=r.id_usuario AND COALESCE(r."Borrado",false)=false ${filter.sql} RETURNING r.*`,
            [id, ...filter.params]
        );
        return withoutQrToken(result.rows[0] ?? null);
    }

    // Libera el lugar retenido por una reserva pendiente de pago (el usuario
    // abandono el checkout de Mercado Pago o cancelo el pago). Es el mismo
    // efecto que la expiracion por retencion vencida, pero iniciado por el
    // usuario y sin esperar el TTL.
    liberarRetencionWithClientAsync = async (id, client, scope) => {
        const filter = writeTenantFilter(scope, 2, { company: 'u.id_empresa', site: 'u.id_sede', owner: 'r.id_usuario' });
        const result = await client.query(
            `UPDATE reservas r
                SET "Borrado" = true,
                    retencion_pago_hasta = NULL
              FROM usuarios u WHERE r.id = $1 AND u.id=r.id_usuario
                AND r.estado_reserva = 'pendiente_pago'
                AND COALESCE(r."Borrado", false) = false ${filter.sql}
              RETURNING r.id`,
            [id, ...filter.params]
        );
        return result.rowCount > 0;
    }

    updateWithClientAsync = async (id, entity, client) => {
        const result = await client.query(
            `UPDATE reservas SET id_usuario=$1, id_garage=$2, id_vehiculo=$3,
             fecha_entrada=$4, fecha_salida=$5, entro=$6, salio=$7, dia=$8 WHERE id=$9 AND COALESCE("Borrado", false) = false RETURNING *`,
            [entity.id_usuario, entity.id_garage, entity.id_vehiculo,
             entity.fecha_entrada, entity.fecha_salida, entity.entro, entity.salio, entity.dia, id]
        );
        return withoutQrToken(result.rows[0] ?? null);
    }

    registrarIngresoWithClientAsync = async (id, client) => {
        const result = await client.query(
            'UPDATE reservas SET entro = true, qr_salida_token = gen_random_uuid() WHERE id = $1 AND COALESCE(entro, false) = false AND COALESCE(salio, false) = false AND COALESCE("Borrado", false) = false RETURNING *',
            [id]
        );
        return withoutQrToken(result.rows[0] ?? null);
    }

    registrarSalidaWithClientAsync = async (id, client) => {
        const result = await client.query(
            'UPDATE reservas SET salio = true, qr_salida_token = NULL WHERE id = $1 AND COALESCE(entro, false) = true AND COALESCE(salio, false) = false AND COALESCE("Borrado", false) = false RETURNING *',
            [id]
        );
        return withoutQrToken(result.rows[0] ?? null);
    }

    getOverlapByGarageAndDateAsync = async (id_garage, fecha) => {
        const result = await pool.query(
            `SELECT * FROM reservas
             WHERE id_garage = $1
               AND fecha_entrada::date = $2::date
               AND COALESCE(salio, false) = false
               AND COALESCE("Borrado", false) = false
             ORDER BY fecha_entrada`,
            [id_garage, fecha]
        );
        return withoutQrTokens(result.rows);
    }

    deleteAsync = async (id, scope, client = pool) => Boolean(await this.cancelarWithClientAsync(id, client, scope));

    cancelarAsync = async (id, scope, client = pool) => await this.deleteAsync(id, scope, client);
}
