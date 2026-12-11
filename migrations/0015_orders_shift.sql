-- Migración 0015: turno de la orden
-- Las órdenes cargadas desde el gestor/admin eligen turno; la rendición
-- de turno unifica GNC + órdenes de ese turno en el total de ventas.
-- Nullable: las órdenes de la tienda online no tienen turno.
ALTER TABLE `orders` ADD COLUMN `shift` text;
