-- Caja diaria: saldo anterior de Mercado Pago y ajuste manual del disponible.
-- mp_opening_cents NULL = arrastre automático desde el disponible del día anterior.
-- El ajuste permite editar el disponible actual sin frenar las ventas MP posteriores.
ALTER TABLE `cash_days` ADD COLUMN `mp_opening_cents` integer;
ALTER TABLE `cash_days` ADD COLUMN `mp_adjustment_cents` integer NOT NULL DEFAULT 0;
