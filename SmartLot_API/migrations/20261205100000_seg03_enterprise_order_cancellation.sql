BEGIN;

-- Cancelación administrativa de una orden que nunca se pagó. Nada se borra: la orden y sus
-- asociaciones quedan como historial, con fecha y responsable de la cancelación y con la
-- asociación liberada, lo que permite volver a cobrar esos consumos.
ALTER TABLE enterprise_payment_orders
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN cancelled_by integer REFERENCES usuarios(id);

ALTER TABLE enterprise_payment_consumptions
  ADD COLUMN released_at timestamptz;

-- La PK por consumo impedía una nueva asociación aun con la anterior liberada. Ahora el
-- historial se identifica por orden y consumo, y un índice parcial garantiza una sola
-- asociación activa por consumo.
ALTER TABLE enterprise_payment_consumptions DROP CONSTRAINT enterprise_payment_consumptions_pkey;
ALTER TABLE enterprise_payment_consumptions ADD PRIMARY KEY (reference, consumption_id);
CREATE UNIQUE INDEX enterprise_payment_consumptions_una_activa
  ON enterprise_payment_consumptions (consumption_id) WHERE released_at IS NULL;

-- Reembolso automático de un pago que llega después de cancelar su orden.
ALTER TABLE enterprise_payment_attempts ADD COLUMN refund_snapshot jsonb;

CREATE OR REPLACE FUNCTION protect_enterprise_payment_expectation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'enterprise_payment_consumptions' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'No se elimina la trazabilidad de una orden';
    END IF;
    -- Lo único que puede cambiar una asociación es su liberación al cancelar la orden.
    IF OLD.released_at IS NULL AND NEW.released_at IS NOT NULL
       AND (NEW.reference, NEW.consumption_id, NEW.expected_amount)
           IS NOT DISTINCT FROM (OLD.reference, OLD.consumption_id, OLD.expected_amount) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Las asociaciones e importes de una orden son inmutables';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'No se elimina la trazabilidad de una orden';
  END IF;
  IF (NEW.reference, NEW.id_empresa, NEW.id_sede, NEW.expected_amount, NEW.currency)
     IS DISTINCT FROM (OLD.reference, OLD.id_empresa, OLD.id_sede, OLD.expected_amount, OLD.currency)
     OR (OLD.preference_id IS NOT NULL AND NEW.preference_id IS DISTINCT FROM OLD.preference_id)
     OR (OLD.accepted_payment_id IS NOT NULL AND
         (NEW.accepted_payment_id IS DISTINCT FROM OLD.accepted_payment_id
          OR NEW.payment_id IS DISTINCT FROM OLD.payment_id))
     OR (NEW.accepted_payment_id IS NOT NULL AND NEW.payment_id IS DISTINCT FROM NEW.accepted_payment_id)
     OR (OLD.cancelled_at IS NOT NULL AND
         (NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
          OR NEW.cancelled_by IS DISTINCT FROM OLD.cancelled_by)) THEN
    RAISE EXCEPTION 'La expectativa y el pago aceptado de una orden son inmutables';
  END IF;
  -- Una orden cancelada no puede liquidarse ni aceptar un pago en ninguna escritura posterior.
  IF NEW.cancelled_at IS NOT NULL
     AND (NEW.settled OR NEW.accepted_payment_id IS NOT NULL OR NEW.payment_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Una orden cancelada no puede tener pago ni liquidacion';
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
