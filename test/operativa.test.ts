import { describe, expect, it } from 'vitest';
import { SELF, env } from 'cloudflare:test';

const BASE = 'https://gas-station.test';

function encode(data: Record<string, string | string[]>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, item);
    } else {
      params.append(key, value);
    }
  }
  return params.toString();
}

async function post(
  path: string,
  data: Record<string, string | string[]>,
  cookie?: string,
) {
  return SELF.fetch(BASE + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(cookie ? { cookie } : {}),
    },
    body: encode(data),
    redirect: 'manual',
  });
}

async function get(path: string, cookie?: string) {
  return SELF.fetch(BASE + path, {
    headers: cookie ? { cookie } : {},
    redirect: 'manual',
  });
}

function sessionCookie(res: Response): string {
  const found = res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0] ?? '')
    .find((c) => c.startsWith('gs_session='));
  if (!found) throw new Error('no se recibió cookie de sesión');
  return found;
}

let seq = 0;
function uniqueEmail(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now()}-${seq}@test.com`;
}

async function register(nombre: string, email: string): Promise<string> {
  const res = await post('/registro', {
    nombre,
    email,
    password: 'supersecret1',
    password2: 'supersecret1',
  });
  expect(res.status).toBe(302);
  return sessionCookie(res);
}

async function registerAs(
  nombre: string,
  email: string,
  role: string,
): Promise<string> {
  const cookie = await register(nombre, email);
  await env.DB.prepare('update users set role = ? where email = ?')
    .bind(role, email)
    .run();
  return cookie;
}

async function count(table: string): Promise<number> {
  const row = await env.DB.prepare(
    `select count(*) as n from ${table}`,
  ).first<{ n: number }>();
  return row?.n ?? 0;
}

function formatArs(cents: number): string {
  return new Intl.NumberFormat('es-AR', {
    style: 'currency',
    currency: 'ARS',
  }).format(cents / 100);
}

describe('operativa', () => {
  it('/operativa responde 200 logueado y redirige a login sin sesión', async () => {
    const sinSesion = await get('/operativa');
    expect(sinSesion.status).toBe(302);
    expect(sinSesion.headers.get('location')).toBe('/login');

    const cookie = await registerAs(
      'Admin Operativa',
      uniqueEmail('admin-op'),
      'admin',
    );
    const conSesion = await get('/operativa', cookie);
    expect(conSesion.status).toBe(200);
    const html = await conSesion.text();
    expect(html).toContain('Caja diaria');
    expect(html).toContain('Resumen diario');
    expect(html).toContain('/operativa/caja');
    expect(html).not.toContain('Stock de lubricantes');
    expect(html).not.toContain('Resumen de ventas');
    expect(html).toContain('Rendición de turno');
    expect(html).not.toContain('Sorteo');
    expect(html).not.toContain('/operativa/sorteo');
  });

  it('home del admin no muestra links a sorteo ni a cargar ventas', async () => {
    const cookie = await registerAs(
      'Admin Home Limpio',
      uniqueEmail('admin-home-limpio'),
      'admin',
    );
    const res = await get('/operativa', cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('/operativa/sorteo');
    expect(html).not.toContain('/operativa/ventas/nuevo');
    expect(html).not.toContain('/operativa/rendicion/nuevo');
    // El playero sigue viendo su única carga: la rendición del turno.
    const playero = await registerAs(
      'Playero Home',
      uniqueEmail('playero-home'),
      'store_manager',
    );
    const homePlayero = await get('/operativa', playero);
    expect(homePlayero.status).toBe(200);
    const htmlPlayero = await homePlayero.text();
    expect(htmlPlayero).toContain('Rendición de turno');
    expect(htmlPlayero).toContain('/operativa/rendicion');
    expect(htmlPlayero).not.toContain('/operativa/sorteo');
    expect(htmlPlayero).not.toContain('/operativa/caja');
  });

  it('gestor: /operativa/ordenes redirige a /operativa y el filtro por fecha filtra el historial', async () => {
    const email = uniqueEmail('gestor-ordenes-filtro');
    const gestor = await registerAs(
      'Gestor Ordenes Filtro',
      email,
      'store_manager',
    );
    const userRow = await env.DB.prepare('select id from users where email = ?')
      .bind(email)
      .first<{ id: number }>();
    const uid = userRow!.id;

    // 1. La ruta (plan 4/12) redirige a la vista unificada conservando filtros
    const redir = await get('/operativa/ordenes?tienda=1&fecha=2026-12-03', gestor);
    expect(redir.status).toBe(302);
    expect(redir.headers.get('location')).toBe('/operativa?tienda=1&fecha=2026-12-03');

    // 2. Dos órdenes en días distintos
    const n1 = `GS-FILTRO-${Date.now()}-1`;
    const n2 = `GS-FILTRO-${Date.now()}-2`;
    await env.DB.prepare(
      `insert into orders (number, user_id, store_id, payment_method, subtotal_cents, total_cents, created_at)
       values (?, ?, 1, 'efectivo', 1000, 1000, ?),
              (?, ?, 1, 'efectivo', 2000, 2000, ?)`,
    )
      .bind(n1, uid, Date.UTC(2026, 11, 2), n2, uid, Date.UTC(2026, 11, 3))
      .run();

    // 3. Sin filtro: muestra todas (decisión reunión 4/12)
    const todas = await get('/operativa', gestor);
    expect(todas.status).toBe(200);
    const htmlTodas = await todas.text();
    expect(htmlTodas).toContain(n1);
    expect(htmlTodas).toContain(n2);

    // 4. Con filtro: solo ese día
    const filtrada = await get('/operativa?fecha=2026-12-02', gestor);
    expect(filtrada.status).toBe(200);
    const htmlFiltrada = await filtrada.text();
    expect(htmlFiltrada).toContain(n1);
    expect(htmlFiltrada).not.toContain(n2);
    expect(htmlFiltrada).toContain('value="2026-12-02"');

    // 5. Fecha inválida → 422
    const invalida = await get('/operativa?fecha=31/12/2026', gestor);
    expect(invalida.status).toBe(422);
  });

  it('gestor: la orden nueva se guarda con la fecha elegida y el redirect conserva el filtro', async () => {
    const gestor = await registerAs(
      'Gestor Ordenes Fecha',
      uniqueEmail('gestor-ordenes-fecha'),
      'store_manager',
    );
    const clienteEmail = uniqueEmail('cliente-ordenes-fecha');
    await register('Cliente Ordenes Fecha', clienteEmail);
    const clienteRow = await env.DB.prepare(
      'select id from users where email = ?',
    )
      .bind(clienteEmail)
      .first<{ id: number }>();

    const slug = `producto-fecha-${Date.now()}`;
    const prod = await env.DB.prepare(
      "insert into products (name, slug, description, price_cents, stock) values (?, ?, '', 500000, 10)",
    )
      .bind(`Producto Fecha ${Date.now()}`, slug)
      .run();
    const productId = Number(prod.meta.last_row_id);

    // 1. Con fecha elegida: se guarda con ese día y el redirect la conserva
    const creada = await post(
      '/operativa/ordenes',
      {
        tienda: '1',
        userId: String(clienteRow!.id),
        turno: 'morning',
        pago: 'efectivo',
        fecha: '2026-12-01',
        [`qty_${productId}`]: '1',
      },
      gestor,
    );
    expect(creada.status).toBe(302);
    expect(creada.headers.get('location')).toBe(
      '/operativa?aviso=nueva&fecha=2026-12-01',
    );

    const row = await env.DB.prepare(
      'select number, created_at, paid_at, shift from orders order by id desc limit 1',
    ).first<{ number: string; created_at: number; paid_at: number; shift: string }>();
    // 00:00 UTC del 1/12: mismo criterio que los filtros y que reportDate
    expect(row!.created_at).toBe(Date.UTC(2026, 11, 1));
    expect(row!.paid_at).toBe(row!.created_at);
    // El turno elegido en el form se guarda (lo usa la rendición)
    expect(row!.shift).toBe('morning');

    // 2. Aparece bajo el filtro de ese día y no bajo el siguiente
    const eseDia = await get('/operativa?fecha=2026-12-01', gestor);
    expect(eseDia.status).toBe(200);
    expect(await eseDia.text()).toContain(row!.number);
    const otroDia = await get('/operativa?fecha=2026-12-02', gestor);
    expect(otroDia.status).toBe(200);
    expect(await otroDia.text()).not.toContain(row!.number);

    // 3. Sin fecha: se crea con la fecha actual (comportamiento previo)
    const sinFecha = await post(
      '/operativa/ordenes',
      {
        tienda: '1',
        userId: String(clienteRow!.id),
        turno: 'evening',
        pago: 'efectivo',
        [`qty_${productId}`]: '1',
      },
      gestor,
    );
    expect(sinFecha.status).toBe(302);
    expect(sinFecha.headers.get('location')).toBe('/operativa?aviso=nueva');
    const hoy = await env.DB.prepare(
      'select created_at, shift from orders order by id desc limit 1',
    ).first<{ created_at: number; shift: string }>();
    expect(Math.abs(hoy!.created_at - Date.now())).toBeLessThan(60_000);
    expect(hoy!.shift).toBe('evening');

    // 4. Fecha inválida → 422 y no crea la orden
    const antes = await count('orders');
    const invalida = await post(
      '/operativa/ordenes',
      {
        tienda: '1',
        userId: String(clienteRow!.id),
        turno: 'morning',
        pago: 'efectivo',
        fecha: '2026-13-45',
        [`qty_${productId}`]: '1',
      },
      gestor,
    );
    expect(invalida.status).toBe(422);
    expect(await invalida.text()).toContain('fecha válida');
    expect(await count('orders')).toBe(antes);
  });

  it('gestor: órdenes tienen botón Ver, detalle, edición (stock/total/puntos) e impresión', async () => {
    const gestor = await registerAs(
      'Gestor Orden Detalle',
      uniqueEmail('gestor-orden-detalle'),
      'store_manager',
    );
    const clienteEmail = uniqueEmail('cliente-orden-detalle');
    await register('Cliente Orden Detalle', clienteEmail);
    const clienteRow = await env.DB.prepare(
      'select id from users where email = ?',
    )
      .bind(clienteEmail)
      .first<{ id: number }>();
    const clienteId = clienteRow!.id;

    const ts = Date.now();
    const productName = `Producto Detalle ${ts}`;
    const prod = await env.DB.prepare(
      "insert into products (name, slug, description, price_cents, stock) values (?, ?, '', 500000, 10)",
    )
      .bind(productName, `producto-detalle-${ts}`)
      .run();
    const productId = Number(prod.meta.last_row_id);

    const creada = await post(
      '/operativa/ordenes',
      {
        tienda: '1',
        userId: String(clienteId),
        turno: 'evening',
        pago: 'efectivo',
        fecha: '2026-12-04',
        notas: 'nota original',
        [`qty_${productId}`]: '2',
      },
      gestor,
    );
    expect(creada.status).toBe(302);
    const row = await env.DB.prepare(
      'select id, number from orders order by id desc limit 1',
    ).first<{ id: number; number: string }>();
    const orderId = row!.id;

    // Puntos acreditados por la orden original (1.000.000 cents => 1000 puntos)
    const puntosAntes = await env.DB.prepare(
      'select points from users where id = ?',
    )
      .bind(clienteId)
      .first<{ points: number }>();
    expect(puntosAntes!.points).toBe(1000);

    // Listado gestor: columna Detalle con botón Ver conservando el filtro
    const listado = await get('/operativa?fecha=2026-12-04', gestor);
    expect(listado.status).toBe(200);
    const htmlListado = await listado.text();
    expect(htmlListado).toContain('>Detalle<');
    expect(htmlListado).toContain(
      `href="/operativa/ordenes/${orderId}?fecha=2026-12-04"`,
    );
    expect(htmlListado).toContain('>Ver<');

    // Detalle: Volver al listado, Editar, Imprimir + datos de la orden
    const detalle = await get(
      `/operativa/ordenes/${orderId}?fecha=2026-12-04`,
      gestor,
    );
    expect(detalle.status).toBe(200);
    const htmlDetalle = await detalle.text();
    expect(htmlDetalle).toContain('Volver al listado');
    expect(htmlDetalle).toContain('href="/operativa?fecha=2026-12-04"');
    expect(htmlDetalle).toContain('Editar');
    expect(htmlDetalle).toContain(
      `/operativa/ordenes/${orderId}/editar?fecha=2026-12-04`,
    );
    expect(htmlDetalle).toContain(`/operativa/ordenes/${orderId}/print`);
    expect(htmlDetalle).toContain('>Imprimir<');
    expect(htmlDetalle).toContain(row!.number);
    expect(htmlDetalle).toContain(productName);
    expect(htmlDetalle).toContain('Tarde');
    expect(htmlDetalle).toContain(formatArs(1000000));

    // Edición GET
    const editar = await get(
      `/operativa/ordenes/${orderId}/editar?fecha=2026-12-04`,
      gestor,
    );
    expect(editar.status).toBe(200);
    const htmlEditar = await editar.text();
    expect(htmlEditar).toContain(`action="/operativa/ordenes/${orderId}/editar"`);
    expect(htmlEditar).toContain(`name="qty_${productId}"`);
    expect(htmlEditar).toContain('value="2"');

    // Edición POST: bajar cantidad 2 → 1 (stock 8 → 9, total $5.000, puntos 1000 → 500)
    const guardada = await post(
      `/operativa/ordenes/${orderId}/editar`,
      {
        userId: String(clienteId),
        pago: 'mercadopago',
        turno: 'night',
        fecha: '2026-12-05',
        notas: 'nota editada',
        volverFecha: '2026-12-04',
        [`qty_${productId}`]: '1',
      },
      gestor,
    );
    expect(guardada.status).toBe(302);
    expect(guardada.headers.get('location')).toBe(
      `/operativa/ordenes/${orderId}?aviso=ok&fecha=2026-12-04`,
    );

    const after = await env.DB.prepare(
      'select subtotal_cents, total_cents, payment_method, shift, notes, created_at, paid_at from orders where id = ?',
    )
      .bind(orderId)
      .first<{
        subtotal_cents: number;
        total_cents: number;
        payment_method: string;
        shift: string;
        notes: string;
        created_at: number;
        paid_at: number;
      }>();
    expect(after!.subtotal_cents).toBe(500000);
    expect(after!.total_cents).toBe(500000);
    expect(after!.payment_method).toBe('mercadopago');
    expect(after!.shift).toBe('night');
    expect(after!.notes).toBe('nota editada');
    expect(after!.created_at).toBe(Date.UTC(2026, 11, 5));
    expect(after!.paid_at).toBe(Date.UTC(2026, 11, 5));

    const stockRow = await env.DB.prepare('select stock from products where id = ?')
      .bind(productId)
      .first<{ stock: number }>();
    expect(stockRow!.stock).toBe(9);

    const itemRow = await env.DB.prepare(
      'select qty from order_items where order_id = ? and product_id = ?',
    )
      .bind(orderId, productId)
      .first<{ qty: number }>();
    expect(itemRow!.qty).toBe(1);

    const puntosDespues = await env.DB.prepare(
      'select points from users where id = ?',
    )
      .bind(clienteId)
      .first<{ points: number }>();
    expect(puntosDespues!.points).toBe(500);
    const logRow = await env.DB.prepare(
      "select points from point_logs where reason = 'order' and reference_type = 'order' and reference_id = ?",
    )
      .bind(orderId)
      .first<{ points: number }>();
    expect(logRow!.points).toBe(500);

    // Detalle aviso de guardado
    const detalleOk = await get(
      `/operativa/ordenes/${orderId}?aviso=ok&fecha=2026-12-04`,
      gestor,
    );
    expect(detalleOk.status).toBe(200);
    expect(await detalleOk.text()).toContain('Cambios guardados.');

    // Imprimir PDF
    const pdf = await get(`/operativa/ordenes/${orderId}/print`, gestor);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    expect(pdf.headers.get('content-disposition')).toContain(
      `orden-${row!.number}.pdf`,
    );
    const pdfBuf = new Uint8Array(await pdf.arrayBuffer());
    expect(
      String.fromCharCode(
        pdfBuf[0] ?? 0,
        pdfBuf[1] ?? 0,
        pdfBuf[2] ?? 0,
        pdfBuf[3] ?? 0,
      ),
    ).toBe('%PDF');
    expect(pdfBuf.byteLength).toBeGreaterThan(500);

    // Validaciones de edición: sin productos → 422; stock insuficiente → 422
    const sinProductos = await post(
      `/operativa/ordenes/${orderId}/editar`,
      {
        userId: String(clienteId),
        pago: 'efectivo',
        turno: 'evening',
        fecha: '2026-12-05',
        [`qty_${productId}`]: '0',
      },
      gestor,
    );
    expect(sinProductos.status).toBe(422);
    const stockInsuf = await post(
      `/operativa/ordenes/${orderId}/editar`,
      {
        userId: String(clienteId),
        pago: 'efectivo',
        turno: 'evening',
        fecha: '2026-12-05',
        [`qty_${productId}`]: '20',
      },
      gestor,
    );
    expect(stockInsuf.status).toBe(422);
    const stockRow2 = await env.DB.prepare('select stock from products where id = ?')
      .bind(productId)
      .first<{ stock: number }>();
    expect(stockRow2!.stock).toBe(9);

    // Permisos: cliente 403, sin sesión 302, inexistente 404
    const clienteSesion = await register(
      'Otro Cliente Detalle',
      uniqueEmail('otro-cliente-detalle'),
    );
    expect((await get(`/operativa/ordenes/${orderId}`, clienteSesion)).status).toBe(403);
    const sinSesion = await get(`/operativa/ordenes/${orderId}`);
    expect(sinSesion.status).toBe(302);
    expect(sinSesion.headers.get('location')).toBe('/login');
    const inexistente = await get('/operativa/ordenes/99999999', gestor);
    expect(inexistente.status).toBe(404);
  });

  it('caja: crear, listar y cerrar con diferencia calculada en el servidor', async () => {
    const cookie = await registerAs(
      'Caja Admin',
      uniqueEmail('caja-admin'),
      'admin',
    );
    const antes = await count('cash_days');

    const creada = await post(
      '/operativa/caja',
      { fecha: '2026-11-02', apertura: '1500.50', notas: 'arranque del día' },
      cookie,
    );
    expect(creada.status).toBe(302);
    expect(creada.headers.get('location')).toBe('/operativa/caja?aviso=1');
    expect(await count('cash_days')).toBe(antes + 1);

    const row = await env.DB.prepare(
      'select * from cash_days where report_date = ? order by id desc limit 1',
    )
      .bind(Date.UTC(2026, 10, 2))
      .first<{
        id: number;
        status: string;
        opening_cents: number;
        store_id: number;
        difference_cents: number | null;
        closed_by: number | null;
      }>();
    expect(row).toBeTruthy();
    expect(row!.status).toBe('open');
    expect(row!.opening_cents).toBe(150050);
    expect(row!.difference_cents).toBeNull();

    const listado = await get('/operativa/caja?fecha=2026-11-02', cookie);
    expect(listado.status).toBe(200);
    const listHtml = await listado.text();
    expect(listHtml).toContain('Abierta');
    expect(listHtml).toContain('1.500,50');

    const cerrada = await post(
      `/operativa/caja/${row!.id}/cerrar`,
      { declarado: '1600', contado: '1580.75', notas: 'cierre de noche' },
      cookie,
    );
    expect(cerrada.status).toBe(302);

    const after = await env.DB.prepare(
      'select * from cash_days where id = ?',
    )
      .bind(row!.id)
      .first<{
        status: string;
        closing_declared_cents: number;
        closing_counted_cents: number;
        difference_cents: number;
        closed_by: number | null;
        closed_at: number | null;
      }>();
    expect(after!.status).toBe('closed');
    expect(after!.closing_declared_cents).toBe(160000);
    expect(after!.closing_counted_cents).toBe(158075);
    expect(after!.difference_cents).toBe(158075 - 160000);
    expect(after!.closed_by).toBeTruthy();
    expect(after!.closed_at).toBeTruthy();

    const doble = await post(
      `/operativa/caja/${row!.id}/cerrar`,
      { declarado: '1', contado: '1' },
      cookie,
    );
    expect(doble.status).toBe(422);

    const duplicate = await post(
      '/operativa/caja',
      { fecha: '2026-11-02', apertura: '100' },
      cookie,
    );
    expect(duplicate.status).toBe(422);
    expect(await count('cash_days')).toBe(antes + 1);
  });

  it('caja: resumen en papel con líneas de entradas, salidas y totales', async () => {
    const cookie = await registerAs(
      'Caja Papel',
      uniqueEmail('caja-papel'),
      'admin',
    );
    const fecha = '2026-11-09';
    const dia = Date.UTC(2026, 10, 9);

    // 1. Abrir caja con apertura = 200
    const abierta = await post('/operativa/caja', { fecha, apertura: '200' }, cookie);
    expect(abierta.status).toBe(302);

    // 2. Cargar los 3 turnos del día (rendiciones en shift_reports, como en producción)
    await env.DB.prepare(`
      insert into shift_reports (store_id, report_date, shift, shift_start, shift_end, total_sales_cents, notes)
      values (1, ?, 'morning', ?, ?, 100000, 'test'),
             (1, ?, 'evening', ?, ?, 200000, 'test'),
             (1, ?, 'night', ?, ?, 50000, 'test')
    `).bind(
      dia, dia, dia + 8 * 3600_000,
      dia, dia, dia + 8 * 3600_000,
      dia, dia, dia + 8 * 3600_000,
    ).run();

    // 3. Guardar movimientos manuales vía nueva pantalla
    const guardado = await post(
      '/operativa/caja/movimientos',
      {
        fecha,
        entrada_d: ['Banco', 'Monedas'],
        entrada_i: ['1500', '50'],
        entrada_t: ['banco', 'banco'],
        entrada_s: ['0', '1'],
        salida_d: ['ARCA', 'Uniformes'],
        salida_i: ['1000', '200'],
        salida_t: ['referencia', 'movimiento'],
        salida_s: ['0', '1'],
      },
      cookie,
    );
    expect(guardado.status).toBe(302);
    expect(guardado.headers.get('location')).toBe(
      '/operativa/caja/movimientos?fecha=2026-11-09&aviso=1',
    );

    // Verificar que se guardaron 4 líneas (2 entradas + 2 salidas)
    const filas = await env.DB.prepare(
      'select count(*) as n from cash_lines where report_date = ?',
    )
      .bind(dia)
      .first<{ n: number }>();
    expect(filas?.n).toBe(4);

    // 4. Ver el resumen (solo lectura)
    const vista = await get(`/operativa/caja?fecha=${fecha}`, cookie);
    expect(vista.status).toBe(200);
    const html = await vista.text();

    // Verificar estructura del resumen
    expect(html).toContain('>Entradas<');
    expect(html).toContain('>Salidas<');
    expect(html).toContain('Total Entradas');
    expect(html).toContain('Total Salidas');
    expect(html).toContain('Total Neto');
    expect(html).toContain('Total del día');
    expect(html).toContain('SALDO DÍA ANTERIOR');
    expect(html).toContain('TURNO MAÑANA');
    expect(html).toContain('TURNO TARDE');
    expect(html).toContain('TURNO NOCHE');
    expect(html).toContain('TOTAL TURNOS');
    // Ya no existe "BANCO (Mercado Pago)" - se usa "SALDO ANTERIOR BANCO M. PAGO"
    expect(html).toContain('SALDO ANTERIOR BANCO M. PAGO');
    // MONEDAS ya no existe como categoría separada
    expect(html).toContain('ARCA (ref.)');
    expect(html).toContain('UNIFORMES');

    // Fórmulas NUEVAS:
    // prevOpening = 200
    // totalTurnos = 1000 + 2000 + 500 = 3500
    // totalBanco (MP auto) = 0 (no hay órdenes MP en este test)
    // entradasManuales = 0
    // totalEntradas = 200 + 3500 + 0 = 3700 (Banco NO suma a entradas)
    // salidasManuales = 200 (solo Uniformes, 'movimiento')
    // totalSalidas = 200 (ARCA es 'referencia', no suma)
    // totalDia = 3700 - 200 = 3500
    // totalNeto = totalDia - totalBanco = 3500 - 0 = 3500
    expect(html).toContain('3.700,00'); // Total Entradas
    expect(html).toContain('200,00');   // Total Salidas
    expect(html).toContain('3.500,00'); // Total del día
    expect(html).toContain('3.500,00'); // Total Neto (efectivo)

    // 5. Reemplazo total (borra y vuelve a insertar)
    const reemplazo = await post(
      '/operativa/caja/movimientos',
      {
        fecha,
        entrada_d: ['Nuevo Banco'],
        entrada_i: ['500'],
        entrada_t: ['banco'],
        entrada_s: ['0'],
        salida_d: [''],
        salida_i: [''],
        salida_t: [''],
        salida_s: [''],
      },
      cookie,
    );
    expect(reemplazo.status).toBe(302);
    const despues = await env.DB.prepare(
      'select count(*) as n from cash_lines where report_date = ?',
    )
      .bind(dia)
      .first<{ n: number }>();
    expect(despues?.n).toBe(1);

    // 6. Validaciones
    const sinDetalle = await post(
      '/operativa/caja/movimientos',
      { fecha, entrada_d: [''], entrada_i: ['10'] },
      cookie,
    );
    expect(sinDetalle.status).toBe(422);
    const sigueUno = await env.DB.prepare(
      'select count(*) as n from cash_lines where report_date = ?',
    )
      .bind(dia)
      .first<{ n: number }>();
    expect(sigueUno?.n).toBe(1);

    const negativo = await post(
      '/operativa/caja/movimientos',
      { fecha, entrada_d: ['x'], entrada_i: ['-1'] },
      cookie,
    );
    expect(negativo.status).toBe(422);

    const fechaMala = await post(
      '/operativa/caja/movimientos',
      { fecha: 'no-es-fecha', entrada_d: ['x'], entrada_i: ['1'] },
      cookie,
    );
    expect(fechaMala.status).toBe(422);

    // 7. 403 para cliente en la pantalla de movimientos
    const cookieCliente = await registerAs(
      'Cliente Caja',
      uniqueEmail('cliente-caja'),
      'customer',
    );
    const movAntes = await count('cash_lines');
    const mov403 = await post(
      '/operativa/caja/movimientos',
      { fecha: '2026-11-10', entrada_d: ['x'], entrada_i: ['10'] },
      cookieCliente,
    );
    expect(mov403.status).toBe(403);
    expect(await count('cash_lines')).toBe(movAntes);
  });

  it('caja: guardar tipo "banco" y fila con sort vacío no falla (regresión)', async () => {
    const cookie = await registerAs(
      'Caja Banco Regresion',
      uniqueEmail('caja-banco-reg'),
      'admin',
    );

    // Caso A: tipo "banco" (antes: 422 "Tipo banco inválido" — la validación seguía con 'cuenta')
    const rA = await post(
      '/operativa/caja/movimientos',
      {
        fecha: '2026-12-06',
        entrada_d: ['Banco MP'],
        entrada_i: ['1500'],
        entrada_t: ['banco'],
        entrada_s: ['0'],
        salida_d: ['x'],
        salida_i: ['100'],
        salida_t: ['movimiento'],
        salida_s: ['0'],
      },
      cookie,
    );
    expect(rA.status).toBe(302);
    const banco = await env.DB.prepare(
      `select count(*) as n from cash_lines where kind = 'banco' and report_date = ?`,
    )
      .bind(Date.UTC(2026, 11, 6))
      .first<{ n: number }>();
    expect(banco?.n).toBe(1);

    // Caso B: sort vacío en fila clonada con "+ Agregar fila" (antes: 500 "error interno" por NaN en sort NOT NULL)
    const rB = await post(
      '/operativa/caja/movimientos',
      {
        fecha: '2026-12-07',
        entrada_d: ['a', 'b'],
        entrada_i: ['100', '200'],
        entrada_t: ['movimiento', 'movimiento'],
        entrada_s: ['0', ''],
        salida_d: ['x'],
        salida_i: ['100'],
        salida_t: ['movimiento'],
        salida_s: ['0'],
      },
      cookie,
    );
    expect(rB.status).toBe(302);
    const dia7 = await env.DB.prepare(
      'select count(*) as n from cash_lines where report_date = ?',
    )
      .bind(Date.UTC(2026, 11, 7))
      .first<{ n: number }>();
    expect(dia7?.n).toBe(3); // 2 entradas + 1 salida

    // El sort inválido quedó saneado con el índice de fila (0, 1)
    const sorts = await env.DB.prepare(
      'select sort from cash_lines where report_date = ? order by side, sort',
    )
      .bind(Date.UTC(2026, 11, 7))
      .all<{ sort: number }>();
    expect(sorts.results.map((r) => r.sort)).toEqual([0, 1, 0]);
  });

  it('caja: salida tipo "banco" se traslada a Banco (Mercado Pago) y desaparece Control de caja', async () => {
    const cookie = await registerAs(
      'Caja Traslado Banco',
      uniqueEmail('caja-traslado'),
      'admin',
    );
    const fecha = '2026-12-11';

    // Apertura manual en 0 para aislar el test de días previos cargados.
    const apertura = await post('/operativa/caja', { fecha, apertura: '0' }, cookie);
    expect(apertura.status).toBe(302);

    // 1 entrada movimiento + 1 salida banco (venta MP) + 1 salida movimiento
    const r = await post(
      '/operativa/caja/movimientos',
      {
        fecha,
        entrada_d: ['Alquiler'],
        entrada_i: ['1000'],
        entrada_t: ['movimiento'],
        entrada_s: ['0'],
        salida_d: ['Venta M. Pago', 'Viaticos'],
        salida_i: ['400', '50'],
        salida_t: ['banco', 'movimiento'],
        salida_s: ['0', '1'],
      },
      cookie,
    );
    expect(r.status).toBe(302);

    const vista = await get(`/operativa/caja?fecha=${fecha}`, cookie);
    expect(vista.status).toBe(200);
    const html = await vista.text();

    // La venta MP se lista en Salidas en negrita, pero NO suma en ese total...
    expect(html).toContain('VENTA M. PAGO');
    expect(html).toMatch(
      /<tr style="font-weight:700;"[^>]*>\s*<td[^>]*>VENTA M\. PAGO<\/td>/,
    );
    expect(html).toContain('VIATICOS');
    expect(html).toContain('ALQUILER');
    // Ya NO existe la fila "BANCO (Mercado Pago)" - se usa solo "SALDO ANTERIOR BANCO M. PAGO"
    expect(html).not.toContain('BANCO (Mercado Pago)');
    expect(html).toContain('SALDO ANTERIOR BANCO M. PAGO');
    // El saldo MP actual = 0 - 40000 (salida banco) = -40000
    expect(html).toContain(formatArs(-40000));

    // Totales: Entradas = 0 + 0 + 100000 · Salidas = 5000 · Día = 95000
    expect(html).toContain(formatArs(100000));
    expect(html).toContain(formatArs(5000));
    expect(html).toContain(formatArs(95000));
    // Total Neto = Total del día - SALDO ANTERIOR BANCO M. PAGO
    //            = 95000 - (-40000) = 135000
    expect(html).toContain(formatArs(135000));

    // Control de caja (formulario "Abrí la caja") ya no existe en la pantalla
    expect(html).not.toContain('Control de caja');
    expect(html).not.toContain('Abrí la caja');

    // Formulario: muestra solo las filas cargadas (sin relleno a 6)
    const form = await get(`/operativa/caja/movimientos?fecha=${fecha}`, cookie);
    const htmlForm = await form.text();
    expect((htmlForm.match(/name="entrada_d"/g) ?? []).length).toBe(1); // Alquiler
    expect((htmlForm.match(/name="salida_d"/g) ?? []).length).toBe(2); // Venta MP + Viaticos

    // Día sin líneas: 1 sola fila vacía por columna (no 6)
    const formVacio = await get('/operativa/caja/movimientos?fecha=2026-12-12', cookie);
    const htmlFormVacio = await formVacio.text();
    expect((htmlFormVacio.match(/name="entrada_d"/g) ?? []).length).toBe(1);
    expect((htmlFormVacio.match(/name="salida_d"/g) ?? []).length).toBe(1);
  });

  it('caja: saldos editables, arrastre automático y Banco MP con ajuste acumulativo', async () => {
    const cookie = await registerAs(
      'Caja Saldos MP',
      uniqueEmail('caja-saldos-mp'),
      'admin',
    );
    const previa = '2027-01-09';
    const fecha = '2027-01-10';
    const siguiente = '2027-01-11';
    const diaPrevia = Date.UTC(2027, 0, 9);
    const dia = Date.UTC(2027, 0, 10);

    const fila = (html: string, label: string): string => {
      const row = html
        .split('</tr>')
        .find((part) => part.includes(`>${label}<`));
      expect(row, `No se encontró la fila ${label}`).toBeTruthy();
      return row!;
    };

    // Día anterior: $1.000 de apertura. Saldo MP explícito en 0.
    const aperturaPrevia = await post(
      '/operativa/caja',
      { fecha: previa, apertura: '1000' },
      cookie,
    );
    expect(aperturaPrevia.status).toBe(302);
    const cajaPrevia = await env.DB.prepare(
      'select id from cash_days where report_date = ?',
    )
      .bind(diaPrevia)
      .first<{ id: number }>();
    const mpInicial = await post(
      '/operativa/caja/saldos',
      { fecha: previa, tienda: '1', campo: 'mp_actual', importe: '0' },
      cookie,
    );
    expect(mpInicial.status).toBe(302);
    // Salida tipo banco de $200 el día anterior: reduce el saldo MP a -200
    await post(
      '/operativa/caja/movimientos',
      {
        fecha: previa,
        salida_d: ['Venta MP inicial'],
        salida_i: ['200'],
        salida_t: ['banco'],
        salida_s: ['0'],
      },
      cookie,
    );
    const cierre = await post(
      `/operativa/caja/${cajaPrevia!.id}/cerrar`,
      { declarado: '800', contado: '750' },
      cookie,
    );
    expect(cierre.status).toBe(302);

    // Día actual: $100 de entrada, $300 de salida banco y $150 de gasto.
    await post(
      '/operativa/caja/movimientos',
      {
        fecha,
        entrada_d: ['Extra'],
        entrada_i: ['100'],
        entrada_t: ['movimiento'],
        entrada_s: ['0'],
        salida_d: ['Vta. x M. Pago', 'Gasto'],
        salida_i: ['300', '150'],
        salida_t: ['banco', 'movimiento'],
        salida_s: ['0', '1'],
      },
      cookie,
    );
    const inicial = await get(`/operativa/caja?fecha=${fecha}`, cookie);
    const htmlInicial = await inicial.text();
    // Arrastre: SALDO DÍA ANTERIOR = Total del día anterior ($1.000), aunque
    // el día anterior tenga cierre contado. Saldo MP arrastra: 0 - 200 = -200.
    // Hoy hay salida banco de $300 → saldo MP actual = -200 - 300 = -500.
    expect(fila(htmlInicial, 'SALDO DÍA ANTERIOR')).toContain(formatArs(100000));
    expect(fila(htmlInicial, 'SALDO ANTERIOR BANCO M. PAGO')).toContain(formatArs(-50000));
    // Ya NO existe la fila "BANCO (Mercado Pago)"
    expect(htmlInicial).not.toContain('BANCO (Mercado Pago)');
    expect(fila(htmlInicial, 'VTA. X M. PAGO')).toContain('font-weight:700');
    expect(fila(htmlInicial, 'VTA. X M. PAGO')).toContain(formatArs(30000));
    // Total del día = 1000 + 100 - 150 = 950.
    // Total Neto = Total del día - saldo MP = 950 - (-500) = 1450.
    expect(htmlInicial).toContain(
      `Total Neto: <strong>${formatArs(145000)}</strong>`,
    );
    // Los campos tienen editor inline y comportamiento de doble clic.
    expect(htmlInicial).toContain('data-campo="apertura"');
    expect(htmlInicial).toContain('data-campo="mp_actual"');
    expect(htmlInicial).toContain("addEventListener('dblclick'");

    // Se paga con el disponible MP: el saldo real pasa de -$500 a -$450.
    // Debe guardarse un ajuste de +$50.
    const ajustado = await post(
      '/operativa/caja/saldos',
      { fecha, tienda: '1', campo: 'mp_actual', importe: '-450' },
      cookie,
    );
    expect(ajustado.status).toBe(302);
    const conAjuste = await env.DB.prepare(
      'select opening_cents, mp_opening_cents, mp_adjustment_cents from cash_days where report_date = ?',
    )
      .bind(dia)
      .first<{
        opening_cents: number;
        mp_opening_cents: number | null;
        mp_adjustment_cents: number;
      }>();
    expect(conAjuste!.opening_cents).toBe(100000);
    expect(conAjuste!.mp_opening_cents).toBeNull(); // se usa arrastre automático
    // mpAdjustmentCents = nuevoValor - mpOpeningCents + salidasBancosCents
    // mpOpeningCents (arrastrado) = -200, salidasBancosCents = 300
    // => ajuste = -450 - (-200) + 300 = +50
    expect(conAjuste!.mp_adjustment_cents).toBe(5000);

    // Nueva venta MP de $25 DESPUÉS del ajuste: saldo MP = -200 - 325 + 50 = -475.
    await post(
      '/operativa/caja/movimientos',
      {
        fecha,
        entrada_d: ['Extra'],
        entrada_i: ['100'],
        entrada_t: ['movimiento'],
        entrada_s: ['0'],
        salida_d: ['Vta. x M. Pago', 'Gasto', 'Otra venta MP'],
        salida_i: ['300', '150', '25'],
        salida_t: ['banco', 'movimiento', 'banco'],
        salida_s: ['0', '1', '2'],
      },
      cookie,
    );
    const posterior = await get(`/operativa/caja?fecha=${fecha}`, cookie);
    const htmlPosterior = await posterior.text();
    // Saldo MP = -200 (arrastrado) - 325 (salidas banco hoy) + 50 (ajuste) = -475
    expect(fila(htmlPosterior, 'SALDO ANTERIOR BANCO M. PAGO')).toContain(formatArs(-47500));

    // Corrección manual del saldo MP actual a $400.
    await post(
      '/operativa/caja/saldos',
      { fecha, tienda: '1', campo: 'mp_actual', importe: '400' },
      cookie,
    );
    // Corrección del saldo de efectivo a $900.
    await post(
      '/operativa/caja/saldos',
      { fecha, tienda: '1', campo: 'apertura', importe: '900' },
      cookie,
    );
    const corregida = await get(`/operativa/caja?fecha=${fecha}`, cookie);
    const htmlCorregida = await corregida.text();
    expect(fila(htmlCorregida, 'SALDO DÍA ANTERIOR')).toContain(formatArs(90000));
    expect(fila(htmlCorregida, 'SALDO ANTERIOR BANCO M. PAGO')).toContain(formatArs(40000));
    // Ya NO existe fila "BANCO (Mercado Pago)"
    expect(htmlCorregida).not.toContain('BANCO (Mercado Pago)');
    // Total del día = 900 + 100 - 150 = 850.
    // Total Neto = 850 - 400 = 450.
    expect(htmlCorregida).toContain(
      `Total Neto: <strong>${formatArs(45000)}</strong>`,
    );

    // Al día siguiente, SALDO DÍA ANTERIOR = Total del día anterior ($850),
    // y el saldo MP se arrastra ($400).
    const diaSiguiente = await get(`/operativa/caja?fecha=${siguiente}`, cookie);
    const htmlSiguiente = await diaSiguiente.text();
    expect(fila(htmlSiguiente, 'SALDO DÍA ANTERIOR')).toContain(formatArs(85000));
    expect(fila(htmlSiguiente, 'SALDO ANTERIOR BANCO M. PAGO')).toContain(formatArs(40000));
    expect(htmlSiguiente).not.toContain('BANCO (Mercado Pago)');

    // La fórmula sigue existiendo aunque pasen días sin caja cargada:
    // 11/01 no tiene movimientos → su Total del día es $850 y el 12/01
    // también arranca con SALDO DÍA ANTERIOR = $850.
    const dosDiasDespues = '2027-01-12';
    const htmlDosDias = await (
      await get(`/operativa/caja?fecha=${dosDiasDespues}`, cookie)
    ).text();
    expect(fila(htmlDosDias, 'SALDO DÍA ANTERIOR')).toContain(formatArs(85000));
    expect(fila(htmlDosDias, 'SALDO ANTERIOR BANCO M. PAGO')).toContain(formatArs(40000));

    // La impresión usa el mismo modelo y genera el PDF con las filas MP.
    const pdf = await get(`/operativa/caja/print?fecha=${fecha}`, cookie);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toContain('application/pdf');
    expect((await pdf.arrayBuffer()).byteLength).toBeGreaterThan(1000);
  });

  it('ventas: crear, listar y editar recalculando el total', async () => {
    const cookie = await registerAs(
      'Ventas Admin',
      uniqueEmail('ventas-admin'),
      'admin',
    );
    const antes = await count('sales_summaries');

    const creada = await post(
      '/operativa/ventas',
      {
        fecha: '2026-11-03',
        turno: 'morning',
        efectivo: '1000',
        tarjeta: '500',
        transferencia: '250',
        fiado: '100',
        notas: 'ensobrado mañana',
      },
      cookie,
    );
    expect(creada.status).toBe(302);
    expect(await count('sales_summaries')).toBe(antes + 1);

    const row = await env.DB.prepare(
      'select * from sales_summaries where report_date = ? limit 1',
    )
      .bind(Date.UTC(2026, 10, 3))
      .first<{
        id: number;
        cash_cents: number;
        card_cents: number;
        transfer_cents: number;
        credit_cents: number;
        total_cents: number;
        shift: string;
      }>();
    expect(row).toBeTruthy();
    expect(row!.cash_cents).toBe(100000);
    expect(row!.card_cents).toBe(50000);
    expect(row!.transfer_cents).toBe(25000);
    expect(row!.credit_cents).toBe(10000);
    expect(row!.total_cents).toBe(185000);
    expect(row!.shift).toBe('morning');

    const listado = await get('/operativa/ventas?fecha=2026-11-03', cookie);
    expect(listado.status).toBe(200);
    expect(await listado.text()).toContain('1.850,00');

    const editada = await post(
      `/operativa/ventas/${row!.id}/editar`,
      {
        efectivo: '900',
        tarjeta: '400',
        transferencia: '200',
        fiado: '50',
        notas: 'recuento',
      },
      cookie,
    );
    expect(editada.status).toBe(302);

    const after = await env.DB.prepare(
      'select * from sales_summaries where id = ?',
    )
      .bind(row!.id)
      .first<{ cash_cents: number; total_cents: number; notes: string }>();
    expect(after!.cash_cents).toBe(90000);
    expect(after!.total_cents).toBe(90000 + 40000 + 20000 + 5000);
    expect(after!.notes).toBe('recuento');
  });

  it('rendición: crea el turno con lecturas y suma totales calculados', async () => {
    const cookie = await registerAs(
      'Rendicion Admin',
      uniqueEmail('rendicion-admin'),
      'admin',
    );
    const antes = await count('shift_reports');

    const response = await post(
      '/operativa/rendicion',
      {
        fecha: '2026-11-04',
        turno: 'evening',
        puente_entrante: '1000.25',
        puente_saliente: '900.75',
        notas: 'turno tarde',
        lubricantes_sales: '0',
        varios_qty: '0',
        varios_price: '0',
        // 6 filas fijas: mangueras 1-6, todas GNC
        // Solo enviamos lecturas para mangueras 1 y 2 (índices 0 y 1)
        r0_apertura: '1000.5',
        r0_cierre: '1250.5',
        r1_apertura: '500',
        r1_cierre: '625.5',
      },
      cookie,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toMatch(
      /^\/operativa\/rendicion\/\d+\?aviso=1$/,
    );
    expect(await count('shift_reports')).toBe(antes + 1);

    const report = await env.DB.prepare(
      'select * from shift_reports where report_date = ? limit 1',
    )
      .bind(Date.UTC(2026, 10, 4))
      .first<{
        id: number;
        shift: string;
        puente_entrante: number;
        puente_saliente: number;
        cashier_id: number | null;
        gnc_qty: number;
        price_cents: number;
      }>();
    expect(report).toBeTruthy();
    expect(report!.shift).toBe('evening');
    expect(report!.puente_entrante).toBeCloseTo(1000.25, 5);
    expect(report!.puente_saliente).toBeCloseTo(900.75, 5);
    expect(report!.cashier_id).toBeTruthy();
    // gnc_qty calculado automáticamente = suma (cierre - apertura) = 250 + 125.5 = 375.5
    expect(report!.gnc_qty).toBeCloseTo(375.5, 5);
    // price_cents: 0 si no hay producto GNC en la BD de test (se usa body.gnc_price que no se envía)
    expect(report!.price_cents).toBeGreaterThanOrEqual(0);

    const readings = await env.DB.prepare(
      'select * from shift_report_readings where report_id = ? order by manguera',
    )
      .bind(report!.id)
      .all<{
        manguera: number;
        product: string;
        opening_reading: number;
        closing_reading: number;
        volume: number;
        total_cents: number;
      }>();
    expect(readings.results.length).toBe(2);
    const m1 = readings.results[0]!;
    expect(m1.manguera).toBe(1);
    expect(m1.product).toBe('gnc');
    expect(m1.volume).toBe(250);
    expect(m1.total_cents).toBe(0); // precio 0 en BD de test => total 0
    const m2 = readings.results[1]!;
    expect(m2.manguera).toBe(2);
    expect(m2.product).toBe('gnc');
    expect(m2.volume).toBeCloseTo(125.5, 5);
    expect(m2.total_cents).toBe(0); // precio 0 en BD de test => total 0

    const detalle = await get(
      `/operativa/rendicion/${report!.id}`,
      cookie,
    );
    expect(detalle.status).toBe(200);
    const html = await detalle.text();
    // Sin producto GNC en BD de test, price_cents = 0 => ventas GNC = $0,00
    expect(html).toContain('0,00');
  });

  it('sorteo: registro crea participación automática', async () => {
    const antes = await count('raffle_coupons');
    const email = uniqueEmail('sorteo-reg');
    const cookie = await registerAs('Sorteo Registro', email, 'customer');
    expect(await count('raffle_coupons')).toBe(antes + 1);
    const rows = await env.DB.prepare(
      'select * from raffle_coupons where holder_email = ?',
    ).bind(email).all();
    expect(rows.results.length).toBe(1);
    const row0 = rows.results[0];
    expect(row0).toBeTruthy();
    expect(row0!.code).toMatch(/^[A-Z2-9]{8}$/);
    expect(row0!.holder_name).toBe('Sorteo Registro');
    expect(row0!.winning).toBe(0);
  });

  it('sorteo: alta en checkout crea participación automática', async () => {
    const antes = await count('raffle_coupons');
    const email = uniqueEmail('checkout-reg');
    const cookie = await registerAs('Checkout Usuario', email, 'customer');
    // Crear producto activo si no existe
    const prod = await env.DB.prepare(
      'select id from products where active = 1 limit 1'
    ).first();
    let pid;
    if (prod) {
      pid = prod.id;
    } else {
      const slug = 'producto-test-' + Date.now();
      const ins = await env.DB.prepare(
        'insert into products (name, slug, price_cents, active, category) values (?, ?, ?, 1, ?)'
      ).bind('Producto Test', slug, 1000, 'general').run();
      pid = ins.meta.last_row_id;
    }
    const postBody = { ['qty_' + pid]: '1', cupon: '', comprobante: '', metodo: 'transferencia' };
    const checkout = await post('/checkout', postBody, cookie);
    expect(checkout.status).toBe(302);
    expect(await count('raffle_coupons')).toBe(antes + 1);
  });

  it('sorteo: listado muestra inscriptos y permite marcar ganador', async () => {
    const cookie = await registerAs(
      'Sorteo Admin List',
      uniqueEmail('sorteo-admin-list'),
      'admin',
    );
    await registerAs('Sorteo User 1', uniqueEmail('sorteo-user1'), 'customer');
    await registerAs('Sorteo User 2', uniqueEmail('sorteo-user2'), 'customer');
    const listado = await get('/operativa/sorteo', cookie);
    expect(listado.status).toBe(200);
    const html = await listado.text();
    expect(html).toContain('Inscripto');
    expect(html).toContain('Marcar ganador');
    const rows = await env.DB.prepare(
      'select * from raffle_coupons order by id desc limit 2'
    ).all();
    expect(rows.results.length).toBe(2);
    const r0 = rows.results[0];
    expect(r0).toBeTruthy();
    const ganador = await post(
      '/operativa/sorteo/' + r0!.id + '/ganador',
      {},
      cookie,
    );
    expect(ganador.status).toBe(302);
    const after = await env.DB.prepare(
      'select * from raffle_coupons where id = ?',
    ).bind(r0!.id).first();
    expect(after).toBeTruthy();
    expect(after!.winning).toBe(1);
    expect(after!.drawn_at).toBeTruthy();
  });

  it('sorteo: marcar ganador dos veces devuelve 422', async () => {
    const cookie = await registerAs(
      'Sorteo Admin 2',
      uniqueEmail('sorteo-admin-2'),
      'admin',
    );
    await registerAs('Sorteo User 3', uniqueEmail('sorteo-user3'), 'customer');
    const rows = await env.DB.prepare(
      'select * from raffle_coupons order by id desc limit 1'
    ).all();
    const r0 = rows.results[0];
    expect(r0).toBeTruthy();
    await post('/operativa/sorteo/' + r0!.id + '/ganador', {}, cookie);
    const repetido = await post('/operativa/sorteo/' + r0!.id + '/ganador', {}, cookie);
    expect(repetido.status).toBe(422);
  });

  it('validación: datos inválidos devuelven 422 y no crean registros', async () => {
    const cookie = await registerAs(
      'Validacion Admin',
      uniqueEmail('valid-admin'),
      'admin',
    );

    const cajas = await count('cash_days');
    const cajaMala = await post(
      '/operativa/caja',
      { fecha: 'no-es-fecha', apertura: '100' },
      cookie,
    );
    expect(cajaMala.status).toBe(422);
    expect(await count('cash_days')).toBe(cajas);

    const cajaMontoMalo = await post(
      '/operativa/caja',
      { fecha: '2026-11-06', apertura: 'abc' },
      cookie,
    );
    expect(cajaMontoMalo.status).toBe(422);
    expect(await count('cash_days')).toBe(cajas);

    const ventas = await count('sales_summaries');
    const ventaMala = await post(
      '/operativa/ventas',
      {
        fecha: '2026-11-06',
        turno: 'mediodia',
        efectivo: '10',
        tarjeta: '0',
        transferencia: '0',
        fiado: '0',
      },
      cookie,
    );
    expect(ventaMala.status).toBe(422);
    expect(await count('sales_summaries')).toBe(ventas);

    const ventaMontoMalo = await post(
      '/operativa/ventas',
      {
        fecha: '2026-11-06',
        turno: 'night',
        efectivo: '-5',
        tarjeta: '0',
        transferencia: '0',
        fiado: '0',
      },
      cookie,
    );
    expect(ventaMontoMalo.status).toBe(422);
    expect(await count('sales_summaries')).toBe(ventas);
  });

  it('permiso: un customer recibe 403 en el alta y no crea registros', async () => {
    const cookie = await register('Cliente Común', uniqueEmail('customer-op'));
    const cajas = await count('cash_days');
    const ventas = await count('sales_summaries');

    const indice = await get('/operativa', cookie);
    expect(indice.status).toBe(403);

    const alta = await post(
      '/operativa/caja',
      { fecha: '2026-11-07', apertura: '500' },
      cookie,
    );
    expect(alta.status).toBe(403);
    expect(await count('cash_days')).toBe(cajas);

    const lineasAntes = await count('cash_lines');
    const lineas = await post(
      '/operativa/caja/lineas',
      { fecha: '2026-11-07', entrada_d: ['x'], entrada_i: ['10'] },
      cookie,
    );
    expect(lineas.status).toBe(403);
    expect(await count('cash_lines')).toBe(lineasAntes);

    const altaVenta = await post(
      '/operativa/ventas',
      {
        fecha: '2026-11-07',
        turno: 'morning',
        efectivo: '1',
        tarjeta: '0',
        transferencia: '0',
        fiado: '0',
      },
      cookie,
    );
    expect(altaVenta.status).toBe(403);
    expect(await count('sales_summaries')).toBe(ventas);
  });

  it('rendición ampliada: ventas por rubro, ensobrada, puente y observaciones', async () => {
    const cookie = await registerAs(
      'Rendicion Ampliada',
      uniqueEmail('rendicion-amp'),
      'admin',
    );
    const creada = await post(
      '/operativa/rendicion',
      {
        fecha: '2026-11-05',
        turno: 'morning',
        puente_entrante: '1000.5',
        puente_saliente: '900.25',
        // Estos inputs manuales ya NO se usan: los rubros los calcula el
        // servidor con las órdenes del turno (plan 11/12).
        lubricantes_sales: '10000',
        varios_qty: '2',
        varios_price: '800',
        sobre1_importe: '5000',
        sobre2_importe: '3500',
        notas: 'observación del turno',
        // 6 mangueras fijas GNC
        r0_apertura: '100',
        r0_cierre: '200',
        r1_apertura: '200',
        r1_cierre: '300',
        r2_apertura: '300',
        r2_cierre: '400',
        r3_apertura: '400',
        r3_cierre: '500',
        r4_apertura: '500',
        r4_cierre: '600',
        r5_apertura: '600',
        r5_cierre: '700',
      },
      cookie,
    );
    expect(creada.status).toBe(302);
    const loc = creada.headers.get('location') ?? '';
    expect(loc).toMatch(/^\/operativa\/rendicion\/\d+\?aviso=1$/);
    const id = Number(/rendicion\/(\d+)/.exec(loc)?.[1]);

    const row = await env.DB.prepare(
      'select * from shift_reports where id = ?',
    )
      .bind(id)
      .first<{
        shift: string;
        gnc_qty: number;
        price_cents: number;
        gnc_sales_cents: number;
        lubricantes_sales_cents: number;
        varios_sales_cents: number;
        total_sales_cents: number;
        sobre_1_hora: string | null;
        sobre_1_importe_cents: number;
        sobre_2_hora: string | null;
        sobre_2_importe_cents: number;
        total_ensobrado_cents: number;
        puente_entrante: number;
        puente_saliente: number;
        fondo_cambio_saliente_cents: number | null;
        vales_empleados_cents: number | null;
        opening_cents: number | null;
        observaciones: string | null;
      }>();
    expect(row).toBeTruthy();
    expect(row!.shift).toBe('morning');
    // gnc_qty = suma volúmenes 6 mangueras = 100*6 = 600
    expect(row!.gnc_qty).toBe(600);
    // price_cents: 0 si no hay producto GNC en la BD de test
    expect(row!.price_cents).toBeGreaterThanOrEqual(0);
    expect(row!.gnc_sales_cents).toBe(row!.gnc_qty * row!.price_cents);
    // Lubricantes/Varios salen SOLO de las órdenes del turno: este turno no
    // tiene órdenes, así que quedan en 0 (el input manual se ignora).
    expect(row!.lubricantes_sales_cents).toBe(0);
    expect(row!.varios_sales_cents).toBe(0);
    expect(row!.total_sales_cents).toBe(row!.gnc_qty * row!.price_cents);
    // sobres sin hora (columnas dropeadas en migración 0013)
    expect(row!.sobre_1_hora).toBeUndefined();
    expect(row!.sobre_1_importe_cents).toBe(500000);
    expect(row!.sobre_2_hora).toBeUndefined();
    expect(row!.sobre_2_importe_cents).toBe(350000);
    expect(row!.total_ensobrado_cents).toBe(850000);
    expect(row!.puente_entrante).toBeCloseTo(1000.5, 5);
    expect(row!.puente_saliente).toBeCloseTo(900.25, 5);
    expect(row!.fondo_cambio_saliente_cents).toBeUndefined();
    expect(row!.vales_empleados_cents).toBeUndefined();
    expect(row!.opening_cents).toBeUndefined();
    expect(row!.observaciones).toBe('observación del turno');

    const detalle = await get(`/operativa/rendicion/${id}`, cookie);
    expect(detalle.status).toBe(200);
    const html = await detalle.text();
    expect(html).toContain('Ventas del turno');
    expect(html).toContain('Recaudación ensobrada');
    expect(html).toContain('Puente de medición');
    expect(html).toContain('1000.500 m³');
    expect(html).not.toContain('Fondo de cambio transferido');
    expect(html).not.toContain('Vales de empleados');
    expect(html).toContain('observación del turno');
    // Sin órdenes ni producto GNC: total = $0,00 (antes sumaba los inputs
    // manuales de lubricantes/varios).
    expect(row!.total_sales_cents).toBe(0);
    expect(html).not.toContain(
      new Intl.NumberFormat('es-AR', {
        style: 'currency',
        currency: 'ARS',
      }).format(11600),
    );

    const listado = await get('/operativa/rendicion', cookie);
    expect(listado.status).toBe(200);
    const htmlListado = await listado.text();
    expect(htmlListado).toContain('Ventas');
    expect(htmlListado).toContain('Ensobrado');
    expect(htmlListado).toContain('Puente entr.');
    expect(htmlListado).toContain(formatArs(850000));
  });

  it('rendición: unifica las órdenes del turno en el total de ventas', async () => {
    const cookie = await registerAs(
      'Rendicion Unifica Ordenes',
      uniqueEmail('rendicion-unifica'),
      'store_manager',
    );
    const clienteEmail = uniqueEmail('cliente-unifica');
    await register('Cliente Unifica', clienteEmail);
    const clienteRow = await env.DB.prepare(
      'select id from users where email = ?',
    )
      .bind(clienteEmail)
      .first<{ id: number }>();

    const ts = Date.now();
    const prodLub = await env.DB.prepare(
      "insert into products (name, slug, description, price_cents, stock, category) values (?, ?, '', 1000000, 50, 'lubricantes')",
    )
      .bind(`Aceite Unifica ${ts}`, `aceite-unifica-${ts}`)
      .run();
    const pidLub = Number(prodLub.meta.last_row_id);
    const prodVar = await env.DB.prepare(
      "insert into products (name, slug, description, price_cents, stock, category) values (?, ?, '', 500000, 50, 'varios')",
    )
      .bind(`Vario Unifica ${ts}`, `vario-unifica-${ts}`)
      .run();
    const pidVar = Number(prodVar.meta.last_row_id);

    // Orden del turno TARDE del 5/12: 2 lubricantes ($20.000) + 1 varios ($5.000)
    const o1 = await post(
      '/operativa/ordenes',
      {
        tienda: '1',
        userId: String(clienteRow!.id),
        turno: 'evening',
        pago: 'efectivo',
        fecha: '2026-12-05',
        [`qty_${pidLub}`]: '2',
        [`qty_${pidVar}`]: '1',
      },
      cookie,
    );
    expect(o1.status).toBe(302);

    // Mismo día pero turno MAÑANA: no debe contar en la rendición de la tarde
    const o2 = await post(
      '/operativa/ordenes',
      {
        tienda: '1',
        userId: String(clienteRow!.id),
        turno: 'morning',
        pago: 'efectivo',
        fecha: '2026-12-05',
        [`qty_${pidLub}`]: '1',
      },
      cookie,
    );
    expect(o2.status).toBe(302);

    // Turno TARDE pero otro día: tampoco cuenta
    const o3 = await post(
      '/operativa/ordenes',
      {
        tienda: '1',
        userId: String(clienteRow!.id),
        turno: 'evening',
        pago: 'efectivo',
        fecha: '2026-12-06',
        [`qty_${pidLub}`]: '3',
      },
      cookie,
    );
    expect(o3.status).toBe(302);

    // Rendición del 5/12 turno tarde
    const creada = await post(
      '/operativa/rendicion',
      {
        fecha: '2026-12-05',
        turno: 'evening',
        puente_entrante: '100',
        puente_saliente: '150',
        r0_apertura: '100',
        r0_cierre: '150',
      },
      cookie,
    );
    expect(creada.status).toBe(302);
    const id = Number(
      /rendicion\/(\d+)/.exec(creada.headers.get('location') ?? '')?.[1],
    );
    expect(id).toBeGreaterThan(0);

    const row = await env.DB.prepare(
      'select lubricantes_sales_cents, varios_sales_cents, gnc_sales_cents, total_sales_cents from shift_reports where id = ?',
    )
      .bind(id)
      .first<{
        lubricantes_sales_cents: number;
        varios_sales_cents: number;
        gnc_sales_cents: number;
        total_sales_cents: number;
      }>();
    // Solo la orden de la tarde: 2 × $10.000 = 2.000.000 cents
    expect(row!.lubricantes_sales_cents).toBe(2000000);
    // 1 × $5.000 = 500.000 cents
    expect(row!.varios_sales_cents).toBe(500000);
    // Total unificado = GNC + órdenes del turno
    expect(row!.total_sales_cents).toBe(
      row!.gnc_sales_cents + 2000000 + 500000,
    );

    // El form de /operativa muestra la sección Total estimado (GNC)
    // El mapa ORDENES ya no se incluye en la vista embebida; lubricantes/varios
    // se calculan en servidor y se ven en la rendición guardada.
    const pagina = await get('/operativa?fecha=2026-12-05', cookie);
    expect(pagina.status).toBe(200);
    const htmlPagina = await pagina.text();
    expect(htmlPagina).toContain('Total estimado del turno (GNC)');
  });

  it('resumen diario: solo admin lo ve y puede guardar observaciones', async () => {
    const cliente = await register(
      'Cliente Resumen',
      uniqueEmail('resumen-cliente'),
    );
    expect((await get('/operativa/resumen-diario', cliente)).status).toBe(403);

    const gestor = await registerAs(
      'Gestor Resumen',
      uniqueEmail('resumen-gestor'),
      'store_manager',
    );
    expect((await get('/operativa/resumen-diario', gestor)).status).toBe(403);

    const admin = await registerAs(
      'Admin Resumen',
      uniqueEmail('resumen-admin'),
      'admin',
    );
    const pagina = await get('/operativa/resumen-diario', admin);
    expect(pagina.status).toBe(200);
    const html = await pagina.text();
    expect(html).toContain('Resumen diario de actividades');
    expect(html).toContain('TOTAL RECAUDACIÓN');
    expect(html).toContain('Mañana');
    expect(html).toContain('Tarde');
    expect(html).toContain('Noche');

    const guardado = await post(
      '/operativa/resumen-diario/observaciones',
      { fecha: '2026-11-05', observaciones: 'todo en orden' },
      admin,
    );
    expect(guardado.status).toBe(302);

    const tras = await get('/operativa/resumen-diario?fecha=2026-11-05', admin);
    expect(tras.status).toBe(200);
    expect(await tras.text()).toContain('todo en orden');
  });

  it('resumen diario: lub/varios desde la rendición, facturado playeros y facturación manual', async () => {
    const admin = await registerAs(
      'Admin Resumen Calculo',
      uniqueEmail('resumen-calc'),
      'admin',
    );
    const fecha = '2026-11-12';
    const dia = Date.UTC(2026, 10, 12);

    // Actividad turno mañana: ingreso 1000 m³, cierre 1200 m³, ventas 1180 m³, GNC $17.700
    await env.DB.prepare(
      `
      insert into daily_activities (store_id, report_date, shift, gnc_opening, gnc_closing, gnc_volume, gnc_sales_cents)
      values (1, ?, 'morning', 1000, 1200, 1180, 1770000)
    `,
    )
      .bind(dia)
      .run();

    // Rendición turno mañana: lubricantes $3.000 + varios $2.000
    await env.DB.prepare(
      `
      insert into shift_reports (store_id, report_date, shift, shift_start, shift_end, lubricantes_sales_cents, varios_sales_cents)
      values (1, ?, 'morning', ?, ?, 300000, 200000)
    `,
    )
      .bind(dia, dia, dia + 8 * 3600_000)
      .run();

    const pagina = await get(`/operativa/resumen-diario?fecha=${fecha}`, admin);
    expect(pagina.status).toBe(200);
    const html = await pagina.text();

    // Columna de totales del día
    expect(html).toContain('TOTALES');
    // Imp. lubricantes y varios = $3.000 + $2.000 (NO el total por medios de pago)
    expect(html).toContain(formatArs(500000));
    // Facturado playeros = GNC $17.700 + lub/varios $5.000 = $22.700
    expect(html).toContain(formatArs(2270000));

    // Verificar que ya no hay campos de facturación servicios/mini mercado
    const tras = await get(`/operativa/resumen-diario?fecha=${fecha}`, admin);
    expect(tras.status).toBe(200);
    const html2 = await tras.text();
    expect(html2).not.toContain('name="servicios_morning"');
    expect(html2).not.toContain('name="mini_morning"');
    expect(html2).not.toContain('Facturación servicios/materiales');
    expect(html2).not.toContain('Facturación mini mercado');
    // Total recaudación = facturado playeros (sin servicios ni mini mercado)
    expect(html2).toContain('TOTAL RECAUDACIÓN');
  });

  it('ventas: la pantalla queda de solo lectura (sin carga ni edición inline)', async () => {
    const cookie = await registerAs(
      'Ventas Solo Lectura',
      uniqueEmail('ventas-solo-lectura'),
      'admin',
    );
    const res = await get('/operativa/ventas', cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Resumen de ventas');
    expect(html).toContain('Total');
    expect(html).not.toContain('/operativa/ventas/nuevo');
    expect(html).not.toContain('Cargá un turno');
    expect(html).not.toContain('<details');
    // Las rutas siguen vivas: el alta directa por POST sigue funcionando.
    const alta = await post(
      '/operativa/ventas',
      {
        fecha: '2026-11-21',
        turno: 'night',
        efectivo: '10',
        tarjeta: '0',
        transferencia: '0',
        fiado: '0',
      },
      cookie,
    );
    expect(alta.status).toBe(302);
    const nuevo = await get('/operativa/ventas/nuevo', cookie);
    expect(nuevo.status).toBe(200);
  });

  it('actividades: sin botón de carga y con botón Imprimir', async () => {
    const cookie = await registerAs(
      'Actividades Sin Carga',
      uniqueEmail('actividades-sin-carga'),
      'admin',
    );
    const res = await get('/operativa/actividades', cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Resumen diario de actividades');
    expect(html).not.toContain('/operativa/actividades/nuevo');
    expect(html).not.toContain('Cargá un turno');
    expect(html).toContain('/operativa/actividades/print');
    // El formulario de alta sigue disponible por URL.
    const nuevo = await get('/operativa/actividades/nuevo', cookie);
    expect(nuevo.status).toBe(200);
  });

  it('rendición: el alta la ve solo el playero, no el admin', async () => {
    const admin = await registerAs(
      'Rendicion Admin Oculta',
      uniqueEmail('rendicion-admin-oculta'),
      'admin',
    );
    const listadoAdmin = await get('/operativa/rendicion', admin);
    expect(listadoAdmin.status).toBe(200);
    expect(await listadoAdmin.text()).not.toContain('Cargá una rendición');

    const playero = await registerAs(
      'Playero Rendicion',
      uniqueEmail('playero-rendicion'),
      'store_manager',
    );
    const listadoPlayero = await get('/operativa/rendicion', playero);
    expect(listadoPlayero.status).toBe(200);
    expect(await listadoPlayero.text()).toContain('Cargá una rendición');
  });

  it('rendición: al guardar se actualiza la planilla del resumen diario', async () => {
    const cookie = await registerAs(
      'Rendicion Planilla',
      uniqueEmail('rendicion-planilla'),
      'admin',
    );
    const creada = await post(
      '/operativa/rendicion',
      {
        fecha: '2026-11-23',
        turno: 'evening',
        inicio: '2026-11-23T14:00',
        fin: '2026-11-23T22:00',
        puente_entrante: '500',
        puente_saliente: '480',
        gnc_qty: '120',
        gnc_price: '1400',
        r0_surtidor: '1',
        r0_producto: 'gnc',
        r0_apertura: '1000',
        r0_cierre: '1070',
        r1_surtidor: '2',
        r1_producto: 'gnc',
        r1_apertura: '2000',
        r1_cierre: '2050',
      },
      cookie,
    );
    expect(creada.status).toBe(302);

    const fila = await env.DB
      .prepare(
        `select gnc_opening, gnc_closing, gnc_volume, gnc_sales_cents, pump_check, notes
         from daily_activities
         where report_date = ? and shift = 'evening'`,
      )
      .bind(Date.UTC(2026, 10, 23))
      .first<{
        gnc_opening: number;
        gnc_closing: number;
        gnc_volume: number;
        gnc_sales_cents: number;
        pump_check: number;
        notes: string | null;
      }>();
    expect(fila).toBeTruthy();
    expect(fila!.gnc_opening).toBe(3000);
    expect(fila!.gnc_closing).toBe(3120);
    expect(fila!.gnc_volume).toBe(120);
    expect(fila!.gnc_sales_cents).toBe(120 * 140000);
    // No se pisan los datos que se cargan a mano.
    expect(fila!.pump_check).toBe(0);
    expect(fila!.notes).toBeNull();
  });

  it('rendición: el precio GNC sale del producto de la tienda y si no hay, del formulario', async () => {
    const cookie = await registerAs(
      'Rendicion Precio GNC',
      uniqueEmail('rendicion-precio-gnc'),
      'admin',
    );

    // Sin producto GNC: se muestra el input editable y manda body.gnc_price.
    const sinProducto = await get('/operativa/rendicion/nuevo', cookie);
    expect(sinProducto.status).toBe(200);
    const htmlSin = await sinProducto.text();
    expect(htmlSin).toContain('name="gnc_price"');
    expect(htmlSin).toContain('type="number"');

    // Con producto GNC: se muestra el precio de la tienda y el input queda oculto.
    await env.DB.prepare(
      `insert into products (name, slug, price_cents, active, category)
       values ('GNC Común', 'gnc-comun-test', 130000, 1, 'gnc')`,
    ).run();
    try {
      const conProducto = await get('/operativa/rendicion/nuevo', cookie);
      expect(conProducto.status).toBe(200);
      const htmlCon = await conProducto.text();
      expect(htmlCon).toContain('Precio GNC (desde Tienda)');
      expect(htmlCon).toContain('name="gnc_price" type="hidden"');
      expect(htmlCon).toContain('value="1300.00"');

      // El POST prioriza el precio del producto de la tienda (130000 cents).
      const creada = await post(
        '/operativa/rendicion',
        {
          fecha: '2026-11-22',
          turno: 'morning',
          inicio: '2026-11-22T06:00',
          fin: '2026-11-22T14:00',
          puente_entrante: '1000',
          puente_saliente: '990',
          gnc_qty: '10',
          gnc_price: '999',
          r0_surtidor: '1',
          r0_producto: 'gnc',
          r0_apertura: '0',
          r0_cierre: '10',
        },
        cookie,
      );
      expect(creada.status).toBe(302);
      const id = Number(/rendicion\/(\d+)/.exec(creada.headers.get('location') ?? '')?.[1]);
      const row = await env.DB
        .prepare('select price_cents, gnc_sales_cents from shift_reports where id = ?')
        .bind(id)
        .first<{ price_cents: number; gnc_sales_cents: number }>();
      expect(row?.price_cents).toBe(130000);
      expect(row?.gnc_sales_cents).toBe(10 * 130000);
    } finally {
      // No dejar el producto GNC puesto: rompería los otros tests de rendición.
      await env.DB.prepare(`delete from products where slug = 'gnc-comun-test'`).run();
    }
  });
});

describe('impresión PDF (endpoints /print)', () => {
  async function expectPdf(res: Response, filename: string) {
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toContain(filename);
    const buf = new Uint8Array(await res.arrayBuffer());
    const magic = String.fromCharCode(buf[0] ?? 0, buf[1] ?? 0, buf[2] ?? 0, buf[3] ?? 0);
    expect(magic).toBe('%PDF');
    expect(buf.byteLength).toBeGreaterThan(500);
  }

  it('GET /operativa/actividades/print devuelve PDF (landscape) para admin', async () => {
    const cookie = await registerAs('Admin Print Act', uniqueEmail('admin-print-act'), 'admin');
    const res = await get('/operativa/actividades/print?fecha=2026-11-18', cookie);
    await expectPdf(res, 'resumen-diario-2026-11-18.pdf');
  });

  it('GET /operativa/caja/print devuelve PDF (portrait) para admin', async () => {
    const cookie = await registerAs('Admin Print Caja', uniqueEmail('admin-print-caja'), 'admin');
    const res = await get('/operativa/caja/print?fecha=2026-11-18', cookie);
    await expectPdf(res, 'caja-diaria-2026-11-18.pdf');
  });

  it('GET /operativa/actividades/print sin sesión redirige a login', async () => {
    const res = await get('/operativa/actividades/print?fecha=2026-11-18');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/login');
  });

  it('GET /operativa/caja/print sin sesión redirige a login', async () => {
    const res = await get('/operativa/caja/print?fecha=2026-11-18');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/login');
  });

  it('GET /operativa/actividades/print con rol playero devuelve 403', async () => {
    const cookie = await registerAs('Playero Print', uniqueEmail('playero-print'), 'store_manager');
    const res = await get('/operativa/actividades/print?fecha=2026-11-18', cookie);
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain('No tenés permiso');
  });

  it('GET /operativa/caja/print con rol cliente devuelve 403', async () => {
    const cookie = await registerAs('Cliente Print', uniqueEmail('cliente-print'), 'customer');
    const res = await get('/operativa/caja/print?fecha=2026-11-18', cookie);
    expect(res.status).toBe(403);
  });

  async function crearRendicion(cookie: string, fecha: string): Promise<number> {
    // Crear producto GNC para que el PDF tenga precio válido (evita NaN en pdfmake)
    await env.DB.prepare(
      `INSERT INTO products (name, category, slug, price_cents, stock, active, description, sort)
       VALUES ('G.N.C', 'G.N.C', 'gnc', 69900, 0, 1, 'GNC principal', 0)
       ON CONFLICT(slug) DO UPDATE SET price_cents = 69900`
    ).run();

    const res = await post(
      '/operativa/rendicion',
      {
        fecha,
        puente_entrante: '1000.5',
        puente_saliente: '999.25',
        lubricantes_sales: '2000',
        varios_qty: '1',
        varios_price: '800',
        sobre1_importe: '3000',
        notas: 'turno de prueba para imprimir',
        r0_apertura: '100',
        r0_cierre: '150',
        r1_apertura: '200',
        r1_cierre: '240',
      },
      cookie,
    );
    expect(res.status).toBe(302);
    const id = Number(/rendicion\/(\d+)/.exec(res.headers.get('location') ?? '')?.[1]);
    expect(id).toBeGreaterThan(0);
    return id;
  }

  it('GET /operativa/rendicion/:id/print devuelve PDF para admin y para playero', async () => {
    const admin = await registerAs('Admin Print Rend', uniqueEmail('admin-print-rend'), 'admin');
    const id = await crearRendicion(admin, '2026-11-19');

    const paraAdmin = await get(`/operativa/rendicion/${id}/print`, admin);
    await expectPdf(paraAdmin, 'rendicion-2026-11-19.pdf');

    const playero = await registerAs('Playero Print Rend', uniqueEmail('playero-print-rend'), 'store_manager');
    const paraPlayero = await get(`/operativa/rendicion/${id}/print`, playero);
    await expectPdf(paraPlayero, 'rendicion-2026-11-19.pdf');
  });

  it('GET /operativa/rendicion/:id/print sin sesión redirige a login', async () => {
    const res = await get('/operativa/rendicion/1/print');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/login');
  });

  it('GET /operativa/rendicion/:id/print con rol cliente devuelve 403', async () => {
    const admin = await registerAs('Admin Print Rend 2', uniqueEmail('admin-print-rend-2'), 'admin');
    const id = await crearRendicion(admin, '2026-11-20');
    const cliente = await registerAs('Cliente Print Rend', uniqueEmail('cliente-print-rend'), 'customer');
    const res = await get(`/operativa/rendicion/${id}/print`, cliente);
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain('No tienes permiso');
  });

  it('las pantallas de caja y resumen muestran el botón Imprimir', async () => {
    const admin = await registerAs('Admin Boton Imprimir', uniqueEmail('admin-boton-imprimir'), 'admin');

    const caja = await get('/operativa/caja?fecha=2026-11-18', admin);
    expect(caja.status).toBe(200);
    const htmlCaja = await caja.text();
    expect(htmlCaja).toContain('/operativa/caja/print?fecha=2026-11-18');
    expect(htmlCaja).toContain('>Imprimir<');

    const resumen = await get('/operativa/resumen-diario?fecha=2026-11-18', admin);
    expect(resumen.status).toBe(200);
    expect(await resumen.text()).toContain('/operativa/actividades/print?fecha=2026-11-18');

    const detalle = await get('/operativa/rendicion', admin);
    expect(detalle.status).toBe(200);
  });

  it('el detalle de la rendición enlaza al PDF con el botón Imprimir', async () => {
    const admin = await registerAs('Admin Detalle Print', uniqueEmail('admin-detalle-print'), 'admin');
    const id = await crearRendicion(admin, '2026-11-24');
    const detalle = await get(`/operativa/rendicion/${id}`, admin);
    expect(detalle.status).toBe(200);
    const html = await detalle.text();
    expect(html).toContain(`/operativa/rendicion/${id}/print`);
    expect(html).toContain('>Imprimir<');
  });

  it('gestor: el detalle de rendición calcula Total = Volumen (m³) × Precio/m³', async () => {
    const gestor = await registerAs(
      'Gestor Rend Total',
      uniqueEmail('gestor-rend-total'),
      'store_manager',
    );
    const id = await crearRendicion(gestor, '2026-11-25');

    const detalle = await get(`/operativa/rendicion/${id}`, gestor);
    expect(detalle.status).toBe(200);
    const html = await detalle.text();
    // Precio GNC de la tienda: 69900 cents ($699,00) por m³.
    // Manguera 1: 50 m³ × $699,00 = $34.950,00
    // Manguera 2: 40 m³ × $699,00 = $27.960,00
    // Suma del detalle: 90 m³ × $699,00 = $62.910,00
    expect(html).toContain(formatArs(3495000));
    expect(html).toContain(formatArs(2796000));
    expect(html).toContain(formatArs(6291000));

    const readings = await env.DB.prepare(
      'select total_cents from shift_report_readings where report_id = ? order by manguera',
    )
      .bind(id)
      .all<{ total_cents: number }>();
    expect(readings.results.map((r) => r.total_cents)).toEqual([3495000, 2796000]);
  });
});
