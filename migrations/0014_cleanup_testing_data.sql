-- Migración 0014: Limpieza datos testing pre-lunes 1° diciembre
-- Ejecutar en D1 prod ANTES del arranque real (domingo 30/11 noche o lunes 1/12 temprano)
-- Borra rendiciones, cajas, resúmenes, órdenes de prueba. NO toca schema ni usuarios ni productos.

-- 1. Borrar líneas de caja (cash_lines) de días de testing
DELETE FROM cash_lines
WHERE date(report_date / 1000, 'unixepoch') IN ('2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27');

-- 2. Borrar cajas (cash_days) de días de testing
DELETE FROM cash_days
WHERE date(report_date / 1000, 'unixepoch') IN ('2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27');

-- 3. Borrar lecturas de rendiciones (shift_report_readings) de testing
DELETE FROM shift_report_readings
WHERE report_id IN (
  SELECT id FROM shift_reports
  WHERE date(report_date / 1000, 'unixepoch') IN ('2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27')
);

-- 4. Borrar rendiciones (shift_reports) de testing
DELETE FROM shift_reports
WHERE date(report_date / 1000, 'unixepoch') IN ('2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27');

-- 5. Borrar actividades diarias (daily_activities) de testing
DELETE FROM daily_activities
WHERE date(report_date / 1000, 'unixepoch') IN ('2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27');

-- 6. Borrar resúmenes diarios (daily_activity_summary) de testing
DELETE FROM daily_activity_summary
WHERE date(report_date / 1000, 'unixepoch') IN ('2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27');

-- 7. Borrar items de órdenes (order_items) de órdenes de testing
DELETE FROM order_items
WHERE order_id IN (
  SELECT id FROM orders
  WHERE date(created_at / 1000, 'unixepoch') >= '2026-11-24' AND date(created_at / 1000, 'unixepoch') < '2026-11-28'
);

-- 8. Borrar órdenes (orders) de testing
DELETE FROM orders
WHERE date(created_at / 1000, 'unixepoch') >= '2026-11-24' AND date(created_at / 1000, 'unixepoch') < '2026-11-28';

-- 9. Opcional: Borrar logs de puntos (point_logs) de testing
DELETE FROM point_logs
WHERE date(created_at / 1000, 'unixepoch') >= '2026-11-24' AND date(created_at / 1000, 'unixepoch') < '2026-11-28';

-- 10. Opcional: Borrar logs de auditoría (audit_logs) de testing
-- DESCOMENTAR SOLO SI SE QUIERE LIMPIAR AUDITORÍA TAMBIÉN
-- DELETE FROM audit_logs
-- WHERE date(created_at / 1000, 'unixepoch') >= '2026-11-24' AND date(created_at / 1000, 'unixepoch') < '2026-11-28';

-- Verificación post-limpieza
-- SELECT 'cash_lines' as tabla, count(*) as rows FROM cash_lines
-- UNION ALL SELECT 'cash_days', count(*) FROM cash_days
-- UNION ALL SELECT 'shift_report_readings', count(*) FROM shift_report_readings
-- UNION ALL SELECT 'shift_reports', count(*) FROM shift_reports
-- UNION ALL SELECT 'daily_activities', count(*) FROM daily_activities
-- UNION ALL SELECT 'daily_activity_summary', count(*) FROM daily_activity_summary
-- UNION ALL SELECT 'order_items', count(*) FROM order_items
-- UNION ALL SELECT 'orders', count(*) FROM orders
-- UNION ALL SELECT 'point_logs', count(*) FROM point_logs;