-- Caja diaria: marcar si el SALDO DIA ANTERIOR se corrigio manualmente.
-- 0 = se calcula automaticamente como el Total del dia anterior.
-- 1 = correccion manual del saldo de apertura.
ALTER TABLE `cash_days` ADD COLUMN `opening_manual` integer NOT NULL DEFAULT 0;

-- Los datos existentes: la apertura mas antigua de cada tienda es la base
-- manual; los dias posteriores se calculan por arrastre del Total del dia.
UPDATE `cash_days`
SET `opening_manual` = 1
WHERE `report_date` = (
  SELECT MIN(`report_date`)
  FROM `cash_days` AS `c`
  WHERE `c`.`store_id` = `cash_days`.`store_id`
);
