import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, like, lt, lte, or, sql } from 'drizzle-orm';
import type { AppEnv } from '../env';
import type { SessionUser } from '../lib/session';
import { dbOf, brandOf, requireAuth, requireRole } from '../middleware/auth';
import { page, escapeHtml } from '../lib/html';
import type { Db } from '../db';
import {
  FUEL_PRODUCT_VALUES,
  SHIFT_VALUES,
  SHIFT_LABELS,
  cashDays,
  cashLines,
  dailyActivities,
  dailyActivitySummary,
  orderItems,
  orders,
  pointLogs,
  products,
  raffleCoupons,
  salesSummaries,
  shiftReportReadings,
  shiftReports,
  stores,
  users,
} from '../db/schema';
import {
  decrementStockGuard,
  ensureDefaultStore,
  findAutoGestor,
  insertOrderItems,
  insertOrderWithRetry,
  mimeFromKey,
  orderPointsFor,
  restoreStock,
} from '../services/orders';
import pdfMake from 'pdfmake/build/pdfmake';
import pdfFonts from 'pdfmake/build/vfs_fonts';

// @ts-expect-error - pdfmake types don't match exactly
pdfMake.vfs = (pdfFonts as any).vfs;

export const operativaRoutes = new Hono<AppEnv>();

type Shift = (typeof SHIFT_VALUES)[number];
type Fuel = (typeof FUEL_PRODUCT_VALUES)[number];

const TH =
  'text-align:left;padding:0.5rem 0.75rem;border:1px solid var(--paper-border);font-weight:700;text-align:left;font-size:0.8rem;text-transform:uppercase;letter-spacing:0.05em;background:var(--paper-head)';
const TD =
  'padding:0.5rem 0.75rem;border:1px solid var(--paper-border);font-size:0.9rem;vertical-align:top';
const TD_NUM =
  'padding:0.5rem 0.75rem;border:1px solid var(--paper-border);font-size:0.9rem;vertical-align:top;text-align:right;font-variant-numeric:tabular-nums';
const SMALL_BTN = 'margin-top:0;padding:0.35rem 0.7rem';

const NO_DATA = 'Sin registros todavía.';

const FUEL_LABELS: Record<Fuel, string> = {
  nafta: 'Nafta',
  gasoil: 'Gasoil',
  diesel: 'Diesel',
  gnc: 'GNC',
};

const STATUS_LABELS: Record<string, string> = {
  pending: 'Pendiente',
  paid: 'Pagado',
  cancelled: 'Cancelado',
  refunded: 'Reembolsado',
};

const PAYMENT_LABELS: Record<string, string> = {
  efectivo: 'Efectivo',
  mercadopago: 'Mercado Pago',
};

const DAY_FMT = new Intl.DateTimeFormat('es-AR', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  timeZone: 'UTC',
});

const MOMENT_FMT = new Intl.DateTimeFormat('es-AR', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'America/Argentina/Buenos_Aires',
});

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function idFrom(v: unknown): number | null {
  const n = Number(str(v));
  return Number.isInteger(n) && n > 0 ? n : null;
}

function isShift(v: string): v is Shift {
  return (SHIFT_VALUES as readonly string[]).includes(v);
}

function isFuel(v: string): v is Fuel {
  return (FUEL_PRODUCT_VALUES as readonly string[]).includes(v);
}

function centsFrom(v: unknown, allowNegative = false): number | null {
  const s = str(v);
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  if (!allowNegative && n < 0) return null;
  return Math.round(n * 100);
}

function centsOr0(v: unknown): number | null {
  const s = str(v);
  if (s === '') return 0;
  return centsFrom(s);
}

function qtyFrom(v: unknown): number | null {
  const s = str(v);
  if (s === '') return 0;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

function floatFrom(v: unknown): number | null {
  const s = str(v);
  if (s === '') return 0;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function dayStart(raw: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const da = Number(m[3]);
  if (mo < 1 || mo > 12 || da < 1 || da > 31) return null;
  const d = new Date(Date.UTC(y, mo - 1, da));
  return Number.isNaN(d.getTime()) ? null : d;
}

function nextDay(d: Date): Date {
  return new Date(d.getTime() + 24 * 3600 * 1000);
}

function prevDay(d: Date): Date {
  return new Date(d.getTime() - 24 * 3600 * 1000);
}

function dtFrom(v: unknown): Date | null {
  const s = str(v);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function todayInput(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function fmtDay(d: Date): string {
  return DAY_FMT.format(d);
}

function fmtMoment(d: Date | null): string {
  return d ? MOMENT_FMT.format(d) : '—';
}

function formatArs(cents: number): string {
  return new Intl.NumberFormat('es-AR', {
    style: 'currency',
    currency: 'ARS',
  }).format(cents / 100);
}

function render(
  c: Context<AppEnv>,
  title: string,
  body: string,
  opts: {
    error?: string;
    notice?: string;
    status?: 200 | 403 | 404 | 422;
  } = {},
): Response {
  return c.html(
    page(
      {
        title,
        brand: brandOf(c),
        user: c.get('user'),
        error: opts.error,
        notice: opts.notice,
      },
      body,
    ),
    opts.status ?? (opts.error ? 422 : 200),
  );
}

function aviso(c: Context<AppEnv>, message: string): string | undefined {
  return c.req.query('aviso') ? message : undefined;
}

function fail(
  c: Context<AppEnv>,
  title: string,
  message: string,
  back: string,
): Response {
  return render(
    c,
    title,
    `<div class="card">
      <h1>No se pudo guardar</h1>
      <p class="muted">Revisá los datos que enviaste e intentá de nuevo.</p>
      <a class="btn secondary" href="${back}">Volver</a>
    </div>`,
    { error: message, status: 422 },
  );
}

function denied(c: Context<AppEnv>, message: string): Response {
  return render(
    c,
    'Sin permiso',
    `<div class="card">
      <h1>No podés operar esa tienda</h1>
      <p class="muted">Si creés que es un error, contactate con el administrador.</p>
      <a class="btn" href="/operativa">Volver a operativa</a>
    </div>`,
    { error: message, status: 403 },
  );
}

function notFound(c: Context<AppEnv>, title: string, back: string): Response {
  return render(
    c,
    title,
    `<div class="card">
      <h1>No encontrado</h1>
      <p class="muted">El registro pedido no existe.</p>
      <a class="btn secondary" href="${back}">Volver</a>
    </div>`,
    { error: 'No encontramos ese registro.', status: 404 },
  );
}

type StoreResult = { storeId: number } | { error: string };

async function resolveStore(
  _c: Context<AppEnv>,
  db: Db,
  _raw: unknown,
): Promise<StoreResult> {
  return { storeId: await ensureDefaultStore(db) };
}

async function canManageStore(
  _db: Db,
  user: SessionUser,
  _storeId: number,
): Promise<boolean> {
  return user.role === 'admin' || user.role === 'store_manager';
}

async function storeOptions(db: Db, selected: number): Promise<string> {
  const rows = await db
    .select({ id: stores.id, name: stores.name })
    .from(stores)
    .orderBy(asc(stores.name));
  return rows
    .map(
      (s) =>
        `<option value="${s.id}"${s.id === selected ? ' selected' : ''}>${escapeHtml(s.name)}</option>`,
    )
    .join('');
}

function shiftOptions(selected?: string): string {
  return SHIFT_VALUES.map(
    (s) =>
      `<option value="${s}"${s === selected ? ' selected' : ''}>${SHIFT_LABELS[s]}</option>`,
  ).join('');
}

type RubrosOrdenes = { lub: number; var: number };

// Clave "AAAA-MM-DD|turno" para agrupar las ventas de órdenes.
function claveTurno(fecha: Date, turno: Shift): string {
  return `${dateInput(fecha)}|${turno}`;
}

// Lubricantes = órdenes con categoría "lubricantes"; Varios = el resto.
// G.N.C se excluye: esa venta ya entra en la rendición por las lecturas
// de mangueras (evita doble conteo).
function sumarRubroOrden(
  categoria: string,
  total: number,
  rubros: RubrosOrdenes,
): void {
  if (categoria === 'lubricantes') rubros.lub += total;
  else if (categoria !== 'g.n.c' && categoria !== 'gnc') rubros.var += total;
}

// Ventas de las órdenes pagadas de la tienda, agrupadas por día y turno.
// La rendición unifica GNC + órdenes: los rubros Lubricantes/Varios se
// calculan SOLO en el servidor con esto (los inputs son de solo lectura).
async function ventasOrdenesPorTurno(
  db: Db,
  storeId: number,
): Promise<Map<string, RubrosOrdenes>> {
  const rows = await db
    .select({
      dia: sql<string>`date(${orders.createdAt} / 1000, 'unixepoch')`,
      turno: orders.shift,
      categoria: sql<string>`coalesce(lower(${products.category}), '')`,
      total: sql<number>`coalesce(sum(${orderItems.qty} * ${orderItems.unitPriceCents}), 0)`,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .leftJoin(products, eq(orderItems.productId, products.id))
    .where(
      and(
        eq(orders.storeId, storeId),
        eq(orders.status, 'paid'),
        isNotNull(orders.shift),
      ),
    )
    .groupBy(
      sql`date(${orders.createdAt} / 1000, 'unixepoch')`,
      orders.shift,
      sql`coalesce(lower(${products.category}), '')`,
    );
  const map = new Map<string, RubrosOrdenes>();
  for (const r of rows) {
    if (!r.turno) continue;
    const key = `${r.dia}|${r.turno}`;
    let slot = map.get(key);
    if (!slot) {
      slot = { lub: 0, var: 0 };
      map.set(key, slot);
    }
    sumarRubroOrden(r.categoria, r.total, slot);
  }
  return map;
}

// Precio único de GNC: se toma del producto GNC de la tienda (tabla products).
// Busca EXACTO: name = 'G.N.C' AND category = 'G.N.C' (blindado: solo precio editable).
async function findGncProduct(
  db: Db,
): Promise<{ name: string; priceCents: number } | undefined> {
  const exact = await db
    .select({ name: products.name, priceCents: products.priceCents })
    .from(products)
    .where(and(eq(products.name, 'G.N.C'), eq(products.category, 'G.N.C')))
    .limit(1);
  if (exact[0]) return exact[0];
  // Fallback por si el cliente renombra: busca por slug 'gnc'
  const bySlug = await db
    .select({ name: products.name, priceCents: products.priceCents })
    .from(products)
    .where(eq(products.slug, 'gnc'))
    .limit(1);
  if (bySlug[0]) return bySlug[0];
  // Último recurso: categoría 'gnc' exacta
  const byCat = await db
    .select({ name: products.name, priceCents: products.priceCents })
    .from(products)
    .where(eq(products.category, 'gnc'))
    .orderBy(asc(products.id))
    .limit(1);
  return byCat[0];
}

// Prefijos de columnas por turno en daily_activity_summary
const MANUAL_PREFIX: Record<Shift, 'manana' | 'tarde' | 'noche'> = {
  morning: 'manana',
  evening: 'tarde',
  night: 'noche',
};

// Facturación de servicios/minimercado: carga manual del admin en el resumen diario
function manualFacturacion(
  summary: typeof dailyActivitySummary.$inferSelect | undefined,
  shift: Shift,
  tipo: 'Servicios' | 'MiniMercado',
): number {
  if (!summary) return 0;
  const p = MANUAL_PREFIX[shift];
  if (tipo === 'Servicios') {
    if (p === 'manana') return summary.mananaFacturacionServicios;
    if (p === 'tarde') return summary.tardeFacturacionServicios;
    if (p === 'noche') return summary.nocheFacturacionServicios;
    return 0;
  }
  if (p === 'manana') return summary.mananaFacturacionMiniMercado;
  if (p === 'tarde') return summary.tardeFacturacionMiniMercado;
  if (p === 'noche') return summary.nocheFacturacionMiniMercado;
  return 0;
}

function fuelOptions(selected?: string): string {
  return FUEL_PRODUCT_VALUES.map(
    (f) =>
      `<option value="${f}"${f === selected ? ' selected' : ''}>${FUEL_LABELS[f]}</option>`,
  ).join('');
}

function filterBar(path: string, fecha: string, storesHtml: string): string {
  return `<form method="get" action="${path}" class="row">
    <input type="date" name="fecha" value="${escapeHtml(fecha)}" style="width:auto;margin-top:0" aria-label="Fecha">
    <select name="tienda" style="width:auto;margin-top:0" aria-label="Tienda">${storesHtml}</select>
    <button type="submit" style="${SMALL_BTN}">Filtrá</button>
  </form>`;
}

// El playero solo entra a /operativa y a la rendición del turno.
// Caja, ventas, actividades, sorteo y resumen diario son del admin.
async function playeroSoloRendicion(
  c: Context<AppEnv>,
  next: Next,
): Promise<Response | void> {
  const user = c.get('user');
  if (user?.role === 'store_manager') {
    const path = c.req.path;
    const allowed =
      path === '/operativa' ||
      path.startsWith('/operativa/rendicion') ||
      path.startsWith('/operativa/ordenes');
    if (!allowed) {
      return render(
        c,
        'Sin permiso',
        `<div class="card">
          <h1>No tenés permiso para ver esta sección</h1>
          <p class="muted">Tu rol actual: Playero. Esta sección es solo del administrador.</p>
          <a class="btn" href="/app">Volver al inicio</a>
        </div>`,
        { status: 403 },
      );
    }
  }
  await next();
}

operativaRoutes.use(
  '/operativa',
  requireAuth(),
  requireRole('admin', 'store_manager'),
  playeroSoloRendicion,
);
operativaRoutes.use(
  '/operativa/*',
  requireAuth(),
  requireRole('admin', 'store_manager'),
  playeroSoloRendicion,
);

operativaRoutes.get('/operativa', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  const storeId = access.storeId;
  const storeRows = await db
    .select({ name: stores.name })
    .from(stores)
    .where(eq(stores.id, storeId))
    .limit(1);
  const storeName = storeRows[0]?.name ?? '—';

  const isAdmin = user.role === 'admin';
  const isGestor = user.role === 'store_manager';

  // Admin: vista original con cards
  if (isAdmin) {
    const [cash, daily, shift] = await Promise.all([
      db
        .select()
        .from(cashDays)
        .where(eq(cashDays.storeId, storeId))
        .orderBy(desc(cashDays.reportDate), desc(cashDays.id))
        .limit(1),
      db
        .select()
        .from(dailyActivities)
        .where(eq(dailyActivities.storeId, storeId))
        .orderBy(desc(dailyActivities.reportDate), desc(dailyActivities.id))
        .limit(1),
      db
        .select()
        .from(shiftReports)
        .where(eq(shiftReports.storeId, storeId))
        .orderBy(desc(shiftReports.reportDate), desc(shiftReports.id))
        .limit(1),
    ]);

    const indexCard = (
      title: string,
      desc: string,
      href: string,
      summary: string,
    ): string => `<div class="card">
      <h2>${title}</h2>
      <p class="muted">${desc}</p>
      <p>${summary}</p>
      <a class="btn secondary" href="${href}" style="margin-top:0.25rem">Abrir módulo</a>
    </div>`;

    const rendicionCard = indexCard(
      'Rendición de turno',
      'Lecturas de mangueras y puente de medición.',
      '/operativa/rendicion',
      shift[0]
        ? `${fmtDay(shift[0].reportDate)} · Turno ${SHIFT_LABELS[shift[0].shift]} · Ventas ${formatArs(shift[0].totalSalesCents)}`
        : NO_DATA,
    );

    const cards = [
      indexCard(
        'Resumen diario',
        'Matriz de GNC, facturación y recaudación del día.',
        '/operativa/resumen-diario',
        daily[0]
          ? `${fmtDay(daily[0].reportDate)} · Turno ${SHIFT_LABELS[daily[0].shift] ?? daily[0].shift} · GNC ${daily[0].gncVolume} m³`
          : NO_DATA,
      ),
      indexCard(
        'Caja diaria',
        'Apertura y cierre de caja por día y tienda.',
        '/operativa/caja',
        cash[0]
          ? `${fmtDay(cash[0].reportDate)} · ${cash[0].status === 'open' ? 'Abierta' : 'Cerrada'} · Apertura ${formatArs(cash[0].openingCents)}${cash[0].differenceCents !== null ? ` · Diferencia ${formatArs(cash[0].differenceCents)}` : ''}`
          : NO_DATA,
      ),
      rendicionCard,
    ].join('');

    return render(
      c,
      'Operativa',
      `<div class="card">
        <h1>Operativa diaria</h1>
        <p class="muted">Resumen diario y caja del día. Tienda activa: <strong>${escapeHtml(storeName)}</strong>.</p>
        <a class="btn secondary" href="/app">Volver al inicio</a>
      </div>
      ${cards}`,
    );
  }

  // Gestor (store_manager): vista unificada Órdenes + Rendiciones
  // Filtro opcional por fecha (formulario "Filtrar" de la sección Órdenes)
  const fechaQ = str(c.req.query('fecha'));
  const diaFiltro = fechaQ ? dayStart(fechaQ) : null;
  if (fechaQ && !diaFiltro) {
    return fail(c, 'Operativa', 'Ingresá una fecha válida.', '/operativa');
  }

  // Cargar datos para ambas secciones
  const [ordenes, rendiciones] = await Promise.all([
    db
      .select({
        id: orders.id,
        number: orders.number,
        createdAt: orders.createdAt,
        userId: orders.userId,
        userName: users.name,
        userEmail: users.email,
        status: orders.status,
        paymentMethod: orders.paymentMethod,
        totalCents: orders.totalCents,
        shift: orders.shift,
      })
      .from(orders)
      .innerJoin(users, eq(orders.userId, users.id))
      .where(
        diaFiltro
          ? and(
              eq(orders.storeId, storeId),
              gte(orders.createdAt, diaFiltro),
              lt(orders.createdAt, nextDay(diaFiltro)),
            )
          : eq(orders.storeId, storeId),
      )
      .orderBy(desc(orders.createdAt), desc(orders.id))
      .limit(50),
    db
      .select()
      .from(shiftReports)
      .where(eq(shiftReports.storeId, storeId))
      .orderBy(desc(shiftReports.reportDate), desc(shiftReports.id))
      .limit(50),
  ]);

  // Productos activos para formulario de orden
  const productos = await db
    .select({ id: products.id, name: products.name, priceCents: products.priceCents, stock: products.stock })
    .from(products)
    .where(eq(products.active, true))
    .orderBy(asc(products.name), asc(products.id));

  // Clientes activos (playeros) para formulario de orden
  const clientes = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(and(eq(users.active, true), eq(users.role, 'customer')))
    .orderBy(asc(users.name), asc(users.id));

  const fechaQuery = fechaQ && diaFiltro ? `?fecha=${encodeURIComponent(fechaQ)}` : '';
  const ordenesHtml = ordenes
    .map(
      (o) => `<tr>
      <td style="${TD}">${fmtDay(o.createdAt)}</td>
      <td style="${TD}">${escapeHtml(o.userName)} · ${escapeHtml(o.userEmail)}</td>
      <td style="${TD}">${escapeHtml(o.number)}</td>
      <td style="${TD}">${o.shift ? SHIFT_LABELS[o.shift as Shift] : '—'}</td>
      <td style="${TD}">${escapeHtml(STATUS_LABELS[o.status] ?? o.status)}</td>
      <td style="${TD}">${escapeHtml(PAYMENT_LABELS[o.paymentMethod] ?? o.paymentMethod)}</td>
      <td style="${TD_NUM}">${formatArs(o.totalCents)}</td>
      <td style="${TD}"><a href="/operativa/ordenes/${o.id}${fechaQuery}">Ver</a></td>
    </tr>`,
    )
    .join('');

  const rendicionesHtml = rendiciones
    .map(
      (r) => `<tr>
      <td style="${TD}">${fmtDay(r.reportDate)}</td>
      <td style="${TD}">${SHIFT_LABELS[r.shift]}</td>
      <td style="${TD}">${MOMENT_FMT.format(r.shiftStart)}</td>
      <td style="${TD}">${MOMENT_FMT.format(r.shiftEnd)}</td>
      <td style="${TD_NUM}">${formatArs(r.totalSalesCents)}</td>
      <td style="${TD}"><a href="/operativa/rendicion/${r.id}">Ver</a></td>
    </tr>`,
    )
    .join('');

  const opcionesClientes = clientes
    .map((u) => `<option value="${u.id}">${escapeHtml(u.name)} · ${escapeHtml(u.email)}</option>`)
    .join('');

  const filasProductos = productos
    .map(
      (p) => `<tr>
      <td style="${TD}">${escapeHtml(p.name)}</td>
      <td style="${TD_NUM}">${formatArs(p.priceCents)}</td>
      <td style="${TD}">${p.stock === null ? 'Ilimitado' : p.stock}</td>
      <td style="${TD_NUM}">
        <input type="number" name="qty_${p.id}" form="orden-nueva-form" value="" placeholder="0" min="0" step="1" inputmode="numeric" style="max-width:6rem;text-align:right" aria-label="Cantidad de ${escapeHtml(p.name)}">
      </td>
    </tr>`,
    )
    .join('');

  const hoy = todayInput();
  const now = new Date();
  const hour = now.getHours();
  let currentShift: Shift;
  if (hour >= 6 && hour < 14) currentShift = 'morning';
  else if (hour >= 14 && hour < 22) currentShift = 'evening';
  else currentShift = 'night';

  // Ventas de órdenes por día+turno: se muestran en el form de rendición
  // y el POST las recalcula al guardar (unificación GNC + órdenes).
  const fechaOrdenes = fechaQ || hoy;
  const ordenesPorTurno = await ventasOrdenesPorTurno(db, storeId);
  const ventasOrdenes =
    ordenesPorTurno.get(
      claveTurno(dayStart(fechaOrdenes) ?? utcToday(), currentShift),
    ) ?? { lub: 0, var: 0 };

  const gncProduct = await findGncProduct(db);
  const gncPriceInfo = gncProduct
    ? `<p class="muted" style="margin:0 0 0.35rem">Precio GNC (desde Tienda): <strong>${formatArs(gncProduct.priceCents)}</strong> /m³</p>
        <input id="gnc_price" name="gnc_price" type="hidden" value="${(gncProduct.priceCents / 100).toFixed(2)}">`
    : `<input id="gnc_price" name="gnc_price" type="hidden" value="0">`;

  const storesHtml = await storeOptions(db, storeId);

  return render(
    c,
    'Operativa',
    `<div class="card">
      <h1>Operativa</h1>
      <p class="muted">Gestión de órdenes y rendiciones de turno. Tienda: <strong>${escapeHtml(storeName)}</strong>.</p>
    </div>

    <!-- SECCIÓN 1: ÓRDENES -->
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.5rem">
        <h2>Órdenes (Lubricantes / Varios)</h2>
        <button type="button" class="btn" onclick="toggleForm('orden-nueva')">+ Nueva orden</button>
      </div>
      <form method="get" action="/operativa/ordenes" class="row" style="gap:0.5rem;margin-bottom:0.5rem;align-items:center">
        <input type="hidden" name="tienda" value="${storeId}">
        <input type="date" name="fecha" value="${fechaQ || hoy}" style="width:auto">
        <button type="submit" style="${SMALL_BTN}">Filtrar</button>
      </form>
      <div style="overflow-x:auto">
      <table class="papel">
        <thead><tr>
          <th style="${TH}">Fecha</th>
          <th style="${TH}">Cliente</th>
          <th style="${TH}">Nº Orden</th>
          <th style="${TH}">Turno</th>
          <th style="${TH}">Estado</th>
          <th style="${TH}">Pago</th>
          <th style="${TH}">Total</th>
          <th style="${TH}">Detalle</th>
        </tr></thead>
        <tbody>${ordenesHtml || `<tr><td colspan="8" style="${TD}" class="muted">${NO_DATA}</td></tr>`}</tbody>
      </table>
      </div>

      <!-- Formulario nueva orden (colapsable) -->
      <div id="orden-nueva" class="card" style="display:none;margin-top:1rem">
        <h3>Nueva orden</h3>
        <p class="muted">Cargá una orden a mano. Se registra <strong>pagada</strong> al instante.</p>
        <form id="orden-nueva-form" method="post" action="/operativa/ordenes">
          <input type="hidden" name="tienda" value="${storeId}">
          <div class="grid" style="gap:0.75rem">
            <div>
              <label for="userId">Cliente (playa)</label>
              <select id="userId" name="userId" required>
                <option value="">Elegí un cliente…</option>
                ${opcionesClientes}
              </select>
            </div>
            <div>
              <label for="pago">Método de pago</label>
              <select id="pago" name="pago" required>
                <option value="efectivo">Efectivo</option>
                <option value="mercadopago">Mercado Pago</option>
              </select>
            </div>
            <div>
              <label for="turno">Turno</label>
              <select id="turno" name="turno" required>
                <option value="">Elegí un turno…</option>
                <option value="morning">Mañana (06:00–14:00)</option>
                <option value="evening">Tarde (14:00–22:00)</option>
                <option value="night">Noche (22:00–06:00)</option>
              </select>
            </div>
            <div>
              <label for="fecha-orden">Fecha</label>
              <input id="fecha-orden" name="fecha" type="date" required value="${fechaQ || hoy}">
            </div>
          </div>
          <div style="margin-top:0.5rem">
            <label for="notas">Notas (opcional)</label>
            <textarea id="notas" name="notas" rows="2" maxlength="500"></textarea>
          </div>
          <div class="card" style="margin-top:0.75rem">
            <h4>Productos</h4>
            <p class="muted">Poné la cantidad de cada producto. Los que quedan en 0 no se agregan.</p>
            <table class="papel">
              <thead><tr>
                <th style="${TH}">Producto</th>
                <th style="${TH}">Precio</th>
                <th style="${TH}">Stock</th>
                <th style="${TH}">Cantidad</th>
              </tr></thead>
              <tbody>${filasProductos || `<tr><td colspan="4" style="${TD}" class="muted">No hay productos activos.</td></tr>`}</tbody>
            </table>
          </div>
          <div style="margin-top:0.75rem">
            <button type="submit" class="btn">Creá la orden</button>
            <button type="button" class="btn secondary" onclick="toggleForm('orden-nueva')">Cancelar</button>
          </div>
        </form>
      </div>
    </div>

    <!-- SECCIÓN 2: RENDICIONES DE TURNO -->
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.5rem">
        <h2>Rendición de turno (GNC)</h2>
        <button type="button" class="btn" onclick="toggleForm('rendicion-nueva')">+ Nueva rendición</button>
      </div>
      <form method="get" action="/operativa/rendicion" class="row" style="gap:0.5rem;margin-bottom:0.5rem;align-items:center">
        ${filterBar('/operativa/rendicion', hoy, storesHtml)}
      </form>
      <div style="overflow-x:auto">
      <table class="papel">
        <thead><tr>
          <th style="${TH}">Fecha</th>
          <th style="${TH}">Turno</th>
          <th style="${TH}">Inicio</th>
          <th style="${TH}">Fin</th>
          <th style="${TH}">Ventas</th>
          <th style="${TH}">Detalle</th>
        </tr></thead>
        <tbody>${rendicionesHtml || `<tr><td colspan="6" style="${TD}" class="muted">${NO_DATA}</td></tr>`}</tbody>
      </table>
      </div>

      <!-- Formulario nueva rendición (colapsable) -->
      <div id="rendicion-nueva" class="card" style="display:none;margin-top:1rem">
        <h3>Nueva rendición de turno</h3>
        <p class="muted">Completá las lecturas de mangueras y puente. La venta de GNC se calcula automáticamente.</p>
        <form method="post" action="/operativa/rendicion" id="form-rendicion">
          <input type="hidden" name="tienda" value="${storeId}">
          <div class="grid" style="gap:0.75rem">
            <div>
              <label for="fecha">Fecha</label>
              <input id="fecha" name="fecha" type="date" required value="${hoy}">
            </div>
            <div>
              <label for="turno">Turno</label>
              <select id="turno" name="turno" required>
                <option value="morning"${currentShift === 'morning' ? ' selected' : ''}>Mañana (06:00–14:00)</option>
                <option value="evening"${currentShift === 'evening' ? ' selected' : ''}>Tarde (14:00–22:00)</option>
                <option value="night"${currentShift === 'night' ? ' selected' : ''}>Noche (22:00–06:00)</option>
              </select>
            </div>
            <div>
              <label for="operador">Operador</label>
              <input id="operador" name="operador" type="text" required value="${escapeHtml(user.name)}" readonly>
            </div>
          </div>

          <h4 style="margin-top:1.25rem">Lecturas de mangueras (GNC)</h4>
          <p class="muted">Completá una fila por manguera usada en el turno. La venta de GNC se calcula automáticamente (final - inicial) × precio.</p>
          ${readingsFormHtml()}

          <h4 style="margin-top:1.25rem">Puente de medición</h4>
          <p class="muted">Ingresá las lecturas del puente al inicio y al fin del turno (m³).</p>
          <div class="grid" style="gap:0.75rem">
            <div>
              <label for="puente_entrante">Puente entrante (m³)</label>
              <input id="puente_entrante" name="puente_entrante" type="number" step="0.001" min="0" value="" placeholder="0" inputmode="decimal" required>
            </div>
            <div>
              <label for="puente_saliente">Puente saliente (m³)</label>
              <input id="puente_saliente" name="puente_saliente" type="number" step="0.001" min="0" value="" placeholder="0" inputmode="decimal" required>
            </div>
          </div>

          <h4 style="margin-top:1.25rem">Recaudación ensobrada</h4>
          <p class="muted">Registrá el importe de cada sobre (máx. 6).</p>
          <div class="grid">
            <div>
              <label for="sobre1_importe">Sobre 1 - Importe (pesos)</label>
              <input id="sobre1_importe" name="sobre1_importe" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal">
            </div>
            <div>
              <label for="sobre2_importe">Sobre 2 - Importe (pesos)</label>
              <input id="sobre2_importe" name="sobre2_importe" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal">
            </div>
            <div>
              <label for="sobre3_importe">Sobre 3 - Importe (pesos)</label>
              <input id="sobre3_importe" name="sobre3_importe" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal">
            </div>
            <div>
              <label for="sobre4_importe">Sobre 4 - Importe (pesos)</label>
              <input id="sobre4_importe" name="sobre4_importe" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal">
            </div>
            <div>
              <label for="sobre5_importe">Sobre 5 - Importe (pesos)</label>
              <input id="sobre5_importe" name="sobre5_importe" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal">
            </div>
            <div>
              <label for="sobre6_importe">Sobre 6 - Importe (pesos)</label>
              <input id="sobre6_importe" name="sobre6_importe" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal">
            </div>
            <div style="grid-column:1/-1">
              <label for="total_ensobrado">Total ensobrado (pesos)</label>
              <input id="total_ensobrado" name="total_ensobrado" type="number" step="0.01" min="0" value="" placeholder="0" readonly style="background:#f4f4f5;font-weight:700">
            </div>
          </div>

          ${gncPriceInfo}
          <h4 style="margin-top:1.25rem">Total estimado del turno (GNC)</h4>
          <p class="muted">La venta de GNC se calcula desde las lecturas de mangueras. Lubricantes y Varios se suman automáticamente desde las órdenes del turno al guardar.</p>
          <div style="grid-column:1/-1">
            <label for="total_sales">Total estimado del turno (pesos)</label>
            <input id="total_sales" name="total_sales" type="number" step="0.01" min="0" value="" placeholder="0" readonly style="background:#f4f4f5;font-weight:700;font-size:1.1rem">
          </div>
          <div style="margin-top:1rem">
            <button type="submit" class="btn">Guardar rendición</button>
            <button type="button" class="btn secondary" onclick="toggleForm('rendicion-nueva')">Cancelar</button>
          </div>
        </form>
      </div>
    </div>

    <script>
      function toggleForm(id) {
        const el = document.getElementById(id);
        if (!el) return;
        el.style.display = el.style.display === 'none' ? 'block' : 'none';
      }
      function cents(v) { return Math.round(parseFloat(v || 0) * 100); }
      function fmt(v) { return (v/100).toFixed(2); }
      function calcEns() {
        var total = 0;
        for (var i=1; i<=6; i++) {
          total += cents(document.getElementById('sobre'+i+'_importe').value);
        }
        document.getElementById('total_ensobrado').value = fmt(total);
      }
      document.querySelectorAll('input[name^="sobre"][name$="_importe"]').forEach(function(el) {
        el.addEventListener('input', calcEns);
      });
      // Total estimado del turno: solo GNC desde lecturas de mangueras.
      // Lubricantes y Varios se suman en el servidor desde las órdenes del turno.
      var formR = document.getElementById('form-rendicion');
      function calcTotal() {
        var gncEst = 0;
        var priceCents = cents(document.getElementById('gnc_price').value);
        for (var i = 0; i < 6; i++) {
          var ap = parseFloat(document.getElementById('r' + i + '_apertura').value || 0);
          var ci = parseFloat(document.getElementById('r' + i + '_cierre').value || 0);
          if (ci > ap) gncEst += Math.round((ci - ap) * priceCents);
        }
        document.getElementById('total_sales').value = fmt(gncEst);
      }
      formR.querySelectorAll('input[id^="r"]').forEach(function(el) {
        if (/_apertura$|_cierre$/.test(el.id)) el.addEventListener('input', calcTotal);
      });
      calcTotal();
    </script>`,
  );
});


// GET /operativa/ordenes - Historial de órdenes del gestor (plan 4/12).
// La vista unificada vive en GET /operativa; acá redirigimos conservando los filtros.
operativaRoutes.get('/operativa/ordenes', async (c) => {
  const params = new URLSearchParams();
  const tienda = str(c.req.query('tienda'));
  const fecha = str(c.req.query('fecha'));
  if (tienda) params.set('tienda', tienda);
  if (fecha) params.set('fecha', fecha);
  const qs = params.toString();
  return c.redirect(qs ? `/operativa?${qs}` : '/operativa');
});

// POST /operativa/ordenes - Crear orden desde gestor
operativaRoutes.post('/operativa/ordenes', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const body = await c.req.parseBody();
  const access = await resolveStore(c, db, body.tienda);
  if ('error' in access) return denied(c, access.error);
  const storeId = access.storeId;

  const userId = Number(str(body.userId));
  const turno = str(body.turno);
  const pago = str(body.pago);
  const notas = str(body.notas);

  if (!Number.isInteger(userId) || userId <= 0) {
    return fail(c, 'Órdenes', 'Elegí un cliente.', '/operativa');
  }
  if (!isShift(turno)) {
    return fail(c, 'Órdenes', 'Elegí un turno válido.', '/operativa');
  }
  if (pago !== 'efectivo' && pago !== 'mercadopago') {
    return fail(c, 'Órdenes', 'Elegí un método de pago válido.', '/operativa');
  }

  // Fecha efectiva de la orden (opcional, para cargar días anteriores).
  const fechaRaw = str(body.fecha);
  const fechaElegida = fechaRaw ? dayStart(fechaRaw) : null;
  if (fechaRaw && !fechaElegida) {
    return fail(c, 'Órdenes', 'Ingresá una fecha válida.', '/operativa');
  }

  const clienteRows = await db
    .select({ id: users.id, active: users.active })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!clienteRows[0] || !clienteRows[0].active) {
    return fail(c, 'Órdenes', 'El cliente elegido no existe o está inactivo.', '/operativa');
  }

  const productoRows = await db
    .select()
    .from(products)
    .where(eq(products.active, true));
  const lines = productoRows
    .map((p) => ({ product: p, qty: Number(str(body[`qty_${p.id}`])) || 0 }))
    .filter((l) => l.qty > 0);
  if (lines.length === 0) {
    return fail(c, 'Órdenes', 'Poné la cantidad de al menos un producto.', '/operativa');
  }
  for (const line of lines) {
    if (!Number.isInteger(line.qty) || line.qty < 0) {
      return fail(c, 'Órdenes', 'Las cantidades tienen que ser números enteros.', '/operativa');
    }
    if (line.product.stock !== null && line.product.stock < line.qty) {
      return fail(c, 'Órdenes', `No hay stock suficiente de "${escapeHtml(line.product.name)}" (disponible: ${line.product.stock}).`, '/operativa');
    }
  }

  const subtotalCents = lines.reduce(
    (acc, l) => acc + l.product.priceCents * l.qty,
    0,
  );

  // Decrementar stock
  const stock = await decrementStockGuard(db, lines);
  if (!stock.ok) {
    return fail(c, 'Órdenes', escapeHtml(stock.error), '/operativa');
  }

  let order;
  try {
    const me = c.get('user')!;
    const gestorId = me.role === 'store_manager' ? me.id : await findAutoGestor(db, storeId);
    order = await insertOrderWithRetry(db, {
      userId,
      storeId,
      gestorId,
      subtotalCents,
      discountCents: 0,
      totalCents: subtotalCents,
      couponId: null,
      paymentMethod: pago,
      notes: notas || null,
      shift: turno,
      ...(fechaElegida ? { createdAt: fechaElegida } : {}),
    });
    await insertOrderItems(db, order.id, lines);
  } catch (err) {
    await restoreStock(db, stock.decremented);
    throw err;
  }

  return c.redirect(
    fechaElegida
      ? `/operativa?aviso=nueva&fecha=${dateInput(fechaElegida)}`
      : '/operativa?aviso=nueva',
  );
});

function ordenFechaFiltro(raw: unknown): string {
  const s = str(raw);
  return s && dayStart(s) ? s : '';
}

function ordenOperativaAviso(c: Context<AppEnv>): string | undefined {
  return str(c.req.query('aviso')) === 'ok' ? 'Cambios guardados.' : undefined;
}

// GET /operativa/ordenes/:id - Detalle de orden para el gestor
operativaRoutes.get('/operativa/ordenes/:id', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const id = idFrom(c.req.param('id'));
  const fechaFiltro = ordenFechaFiltro(c.req.query('fecha'));
  const qsFiltro = fechaFiltro ? `?fecha=${encodeURIComponent(fechaFiltro)}` : '';
  const volverHref = fechaFiltro
    ? `/operativa?fecha=${encodeURIComponent(fechaFiltro)}`
    : '/operativa';
  if (!id) return notFound(c, 'Orden', volverHref);
  const orderRows = await db
    .select()
    .from(orders)
    .where(eq(orders.id, id))
    .limit(1);
  const order = orderRows[0];
  if (!order) return notFound(c, 'Orden', volverHref);
  if (!(await canManageStore(db, user, order.storeId))) {
    return denied(c, 'No tenés permiso sobre la tienda de esta orden.');
  }

  const [clienteRows, gestorRows, storeRows, items, aprobadorRows] =
    await Promise.all([
      db
        .select({ name: users.name, email: users.email })
        .from(users)
        .where(eq(users.id, order.userId))
        .limit(1),
      order.gestorId === null
        ? Promise.resolve([])
        : db
            .select({ name: users.name })
            .from(users)
            .where(eq(users.id, order.gestorId))
            .limit(1),
      db
        .select({ name: stores.name })
        .from(stores)
        .where(eq(stores.id, order.storeId))
        .limit(1),
      db
        .select()
        .from(orderItems)
        .where(eq(orderItems.orderId, order.id))
        .orderBy(asc(orderItems.id)),
      order.approvedBy === null
        ? Promise.resolve([])
        : db
            .select({ name: users.name })
            .from(users)
            .where(eq(users.id, order.approvedBy))
            .limit(1),
    ]);
  const cliente = clienteRows[0];
  const gestor = gestorRows[0];
  const store = storeRows[0];
  const aprobador = aprobadorRows[0];

  const itemsHtml = items
    .map(
      (it) => `<tr>
      <td style="${TD}">${escapeHtml(it.nameSnapshot)}</td>
      <td style="${TD}">${it.qty}</td>
      <td style="${TD_NUM}">${formatArs(it.unitPriceCents)}</td>
      <td style="${TD_NUM}">${formatArs(it.unitPriceCents * it.qty)}</td>
    </tr>`,
    )
    .join('');

  const proofHtml = order.proofKey
    ? `<p><a href="/operativa/ordenes/${order.id}/comprobante">Ver comprobante</a></p>
       <img src="/operativa/ordenes/${order.id}/comprobante" alt="Comprobante" style="max-width:100%;border-radius:0.5rem;border:1px solid #e4e4e7;margin-top:0.5rem">`
    : '<p class="muted">Sin comprobante adjunto.</p>';

  const puedeEditar = order.status === 'paid' || order.status === 'pending';
  const historial = [
    order.paidAt
      ? `<div class="row"><span>Pago registrado</span><span>${fmtMoment(order.paidAt)}</span></div>`
      : '',
    order.approvedAt
      ? `<div class="row"><span>Aprobada</span><span>${fmtMoment(order.approvedAt)}${aprobador ? ` · por ${escapeHtml(aprobador.name)}` : ''}</span></div>`
      : '',
    order.notes
      ? `<div class="row"><span>Notas</span><span>${escapeHtml(order.notes)}</span></div>`
      : '',
  ]
    .filter(Boolean)
    .join('');

  return render(
    c,
    `Orden ${order.number}`,
    `<div class="card">
      <h1>Orden ${escapeHtml(order.number)}</h1>
      <div class="row">
        <span class="pill">${escapeHtml(STATUS_LABELS[order.status] ?? order.status)}</span>
        <span class="muted">Creada: ${fmtMoment(order.createdAt)}</span>
        <span class="muted">Pago: ${escapeHtml(PAYMENT_LABELS[order.paymentMethod] ?? order.paymentMethod)}</span>
        <span class="muted">Turno: ${order.shift ? SHIFT_LABELS[order.shift] : 'Sin turno'}</span>
      </div>
      <p class="muted">Cliente: ${cliente ? `${escapeHtml(cliente.name)} · ${escapeHtml(cliente.email)}` : `#${order.userId}`} · Tienda: ${store ? escapeHtml(store.name) : `#${order.storeId}`}${gestor ? ` · Playero: ${escapeHtml(gestor.name)}` : ''}</p>
      <div class="row" style="margin-top:0.75rem;align-items:center">
        <a class="btn secondary" href="${volverHref}" style="margin-top:0">Volver al listado</a>
        ${puedeEditar ? `<a class="btn" href="/operativa/ordenes/${order.id}/editar${qsFiltro}" style="margin-top:0">Editar</a>` : ''}
        <a class="btn secondary" href="/operativa/ordenes/${order.id}/print" target="_blank" style="margin-top:0">Imprimir</a>
      </div>
      ${!puedeEditar ? '<p class="muted" style="margin-top:0.5rem">Esta orden no se puede editar por su estado.</p>' : ''}
    </div>
    <div class="card">
      <h2>Productos</h2>
      <table class="papel">
        <thead><tr>
          <th style="${TH}">Producto</th>
          <th style="${TH}">Cantidad</th>
          <th style="${TH}">Precio unitario</th>
          <th style="${TH}">Subtotal</th>
        </tr></thead>
        <tbody>${itemsHtml || `<tr><td colspan="4" style="${TD}" class="muted">Sin ítems.</td></tr>`}</tbody>
      </table>
      <div class="row" style="margin-top:0.75rem"><span>Subtotal</span><span>${formatArs(order.subtotalCents)}</span></div>
      <div class="row"><span>Descuento</span><span>-${formatArs(order.discountCents)}</span></div>
      <div class="row"><strong>Total</strong><strong>${formatArs(order.totalCents)}</strong></div>
    </div>
    <div class="card">
      <h2>Comprobante</h2>
      ${proofHtml}
    </div>
    ${
      historial
        ? `<div class="card"><h2>Historial</h2>${historial}</div>`
        : ''
    }`,
    { notice: ordenOperativaAviso(c) },
  );
});

// GET /operativa/ordenes/:id/comprobante - Comprobante R2 para el gestor
operativaRoutes.get('/operativa/ordenes/:id/comprobante', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const id = idFrom(c.req.param('id'));
  if (!id) return c.notFound();
  const rows = await db
    .select({ storeId: orders.storeId, proofKey: orders.proofKey })
    .from(orders)
    .where(eq(orders.id, id))
    .limit(1);
  const row = rows[0];
  if (!row) return c.notFound();
  if (!(await canManageStore(db, user, row.storeId))) {
    return denied(c, 'No tenés permiso sobre la tienda de esta orden.');
  }
  if (!row.proofKey) return c.notFound();
  const obj = await c.env.R2.get(row.proofKey);
  if (!obj) return c.notFound();
  const contentType = obj.httpMetadata?.contentType ?? mimeFromKey(row.proofKey);
  return new Response(obj.body, {
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'private, max-age=300',
    },
  });
});

// GET /operativa/ordenes/:id/editar - Formulario de edición para el gestor
operativaRoutes.get('/operativa/ordenes/:id/editar', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const id = idFrom(c.req.param('id'));
  if (!id) return notFound(c, 'Editar orden', '/operativa');
  const fechaFiltro = ordenFechaFiltro(c.req.query('fecha'));
  const qsFiltro = fechaFiltro ? `?fecha=${encodeURIComponent(fechaFiltro)}` : '';
  const detalleHref = `/operativa/ordenes/${id}${qsFiltro}`;

  const orderRows = await db
    .select()
    .from(orders)
    .where(eq(orders.id, id))
    .limit(1);
  const order = orderRows[0];
  if (!order) return notFound(c, 'Orden', '/operativa');
  if (!(await canManageStore(db, user, order.storeId))) {
    return denied(c, 'No tenés permiso sobre la tienda de esta orden.');
  }
  if (order.status !== 'paid' && order.status !== 'pending') {
    return fail(
      c,
      'Editar orden',
      'Solo se pueden editar órdenes pagadas o pendientes.',
      detalleHref,
    );
  }

  const [clientesActivos, currentClienteRows, existingItems, activeProducts] =
    await Promise.all([
      db
        .select({ id: users.id, name: users.name, email: users.email })
        .from(users)
        .where(and(eq(users.active, true), eq(users.role, 'customer')))
        .orderBy(asc(users.name), asc(users.id)),
      db
        .select({ id: users.id, name: users.name, email: users.email })
        .from(users)
        .where(eq(users.id, order.userId))
        .limit(1),
      db
        .select()
        .from(orderItems)
        .where(eq(orderItems.orderId, order.id))
        .orderBy(asc(orderItems.id)),
      db
        .select()
        .from(products)
        .where(eq(products.active, true))
        .orderBy(asc(products.name), asc(products.id)),
    ]);

  const clientes = [...clientesActivos];
  const currentCliente = currentClienteRows[0];
  if (currentCliente && !clientes.some((u) => u.id === order.userId)) {
    clientes.unshift(currentCliente);
  }
  const opcionesClientes = clientes
    .map(
      (u) =>
        `<option value="${u.id}"${u.id === order.userId ? ' selected' : ''}>${escapeHtml(u.name)} · ${escapeHtml(u.email)}</option>`,
    )
    .join('');

  const oldQtyByProduct = new Map<number, number>();
  for (const it of existingItems) {
    if (it.productId !== null) {
      oldQtyByProduct.set(
        it.productId,
        (oldQtyByProduct.get(it.productId) ?? 0) + it.qty,
      );
    }
  }
  const preservedItems = existingItems.filter((it) => it.productId === null);
  const existingProductIds = Array.from(oldQtyByProduct.keys());
  const extraProducts =
    existingProductIds.length > 0
      ? await db
          .select()
          .from(products)
          .where(inArray(products.id, existingProductIds))
      : [];
  const productMap = new Map<number, typeof products.$inferSelect>();
  for (const p of activeProducts) productMap.set(p.id, p);
  for (const p of extraProducts) productMap.set(p.id, p);
  const candidateProducts = Array.from(productMap.values()).sort(
    (a, b) => a.name.localeCompare(b.name) || a.id - b.id,
  );

  const filasProductos = candidateProducts
    .map((p) => {
      const oldQty = oldQtyByProduct.get(p.id) ?? 0;
      return `<tr>
      <td style="${TD}">${escapeHtml(p.name)}${p.active ? '' : ' <span class="muted">(inactivo)</span>'}</td>
      <td style="${TD_NUM}">${formatArs(p.priceCents)}</td>
      <td style="${TD}">${p.stock === null ? 'Ilimitado' : p.stock}</td>
      <td style="${TD_NUM}">
        <input type="number" name="qty_${p.id}" form="orden-editar-form" value="${oldQty > 0 ? oldQty : ''}" placeholder="0" min="0" step="1" inputmode="numeric" style="max-width:6rem;text-align:right" aria-label="Cantidad de ${escapeHtml(p.name)}">
      </td>
    </tr>`;
    })
    .join('');

  const filasPreservadas = preservedItems
    .map(
      (it) => `<tr>
      <td style="${TD}">${escapeHtml(it.nameSnapshot)} <span class="muted">(sin producto)</span></td>
      <td style="${TD_NUM}">${formatArs(it.unitPriceCents)}</td>
      <td style="${TD}">—</td>
      <td style="${TD_NUM}">${it.qty} <span class="muted">(fijo)</span></td>
    </tr>`,
    )
    .join('');

  const turnoOptions = [
    ...(order.shift === null ? ['<option value="">Sin turno</option>'] : []),
    `<option value="morning"${order.shift === 'morning' ? ' selected' : ''}>Mañana (06:00–14:00)</option>`,
    `<option value="evening"${order.shift === 'evening' ? ' selected' : ''}>Tarde (14:00–22:00)</option>`,
    `<option value="night"${order.shift === 'night' ? ' selected' : ''}>Noche (22:00–06:00)</option>`,
  ].join('');

  return render(
    c,
    `Editar orden ${order.number}`,
    `<div class="card">
      <h1>Editar orden ${escapeHtml(order.number)}</h1>
      <p class="muted">Modificá los datos y las cantidades. Los totales se recalculan al guardar.</p>
      <form id="orden-editar-form" method="post" action="/operativa/ordenes/${order.id}/editar">
        <input type="hidden" name="volverFecha" value="${escapeHtml(fechaFiltro)}">
        <div class="grid" style="gap:0.75rem">
          <div>
            <label for="userId">Cliente (playa)</label>
            <select id="userId" name="userId" required>${opcionesClientes}</select>
          </div>
          <div>
            <label for="pago">Método de pago</label>
            <select id="pago" name="pago" required>
              <option value="efectivo"${order.paymentMethod === 'efectivo' ? ' selected' : ''}>Efectivo</option>
              <option value="mercadopago"${order.paymentMethod === 'mercadopago' ? ' selected' : ''}>Mercado Pago</option>
            </select>
          </div>
          <div>
            <label for="turno">Turno</label>
            <select id="turno" name="turno"${order.shift === null ? '' : ' required'}>${turnoOptions}</select>
          </div>
          <div>
            <label for="fecha-orden">Fecha</label>
            <input id="fecha-orden" name="fecha" type="date" required value="${dateInput(order.createdAt)}">
          </div>
        </div>
        <div style="margin-top:0.5rem">
          <label for="notas">Notas (opcional)</label>
          <textarea id="notas" name="notas" rows="2" maxlength="500">${escapeHtml(order.notes ?? '')}</textarea>
        </div>
        <div class="card" style="margin-top:0.75rem">
          <h4>Productos</h4>
          <p class="muted">Poné la cantidad de cada producto. Los que quedan en 0 se quitan de la orden.</p>
          <table class="papel">
            <thead><tr>
              <th style="${TH}">Producto</th>
              <th style="${TH}">Precio</th>
              <th style="${TH}">Stock</th>
              <th style="${TH}">Cantidad</th>
            </tr></thead>
            <tbody>${(filasProductos || filasPreservadas) ? `${filasProductos}${filasPreservadas}` : `<tr><td colspan="4" style="${TD}" class="muted">No hay productos para editar.</td></tr>`}</tbody>
          </table>
        </div>
        <div style="margin-top:0.75rem">
          <button type="submit" class="btn">Guardá los cambios</button>
          <a class="btn secondary" href="${detalleHref}">Volver al listado</a>
        </div>
      </form>
    </div>`,
  );
});

// POST /operativa/ordenes/:id/editar - Guardar cambios de la orden
operativaRoutes.post('/operativa/ordenes/:id/editar', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const id = idFrom(c.req.param('id'));
  if (!id) return notFound(c, 'Editar orden', '/operativa');
  const body = await c.req.parseBody();
  const fechaFiltro = ordenFechaFiltro(body.volverFecha);
  const qsFiltro = fechaFiltro ? `?fecha=${encodeURIComponent(fechaFiltro)}` : '';
  const detalleHref = `/operativa/ordenes/${id}${qsFiltro}`;
  const editarHref = `/operativa/ordenes/${id}/editar${qsFiltro}`;

  const orderRows = await db
    .select()
    .from(orders)
    .where(eq(orders.id, id))
    .limit(1);
  const order = orderRows[0];
  if (!order) return notFound(c, 'Orden', '/operativa');
  if (!(await canManageStore(db, user, order.storeId))) {
    return denied(c, 'No tenés permiso sobre la tienda de esta orden.');
  }
  if (order.status !== 'paid' && order.status !== 'pending') {
    return fail(
      c,
      'Editar orden',
      'Solo se pueden editar órdenes pagadas o pendientes.',
      detalleHref,
    );
  }

  const userId = Number(str(body.userId));
  const pago = str(body.pago);
  const turnoRaw = str(body.turno);
  const notas = str(body.notas);
  const fechaRaw = str(body.fecha);

  if (!Number.isInteger(userId) || userId <= 0) {
    return fail(c, 'Editar orden', 'Elegí un cliente.', editarHref);
  }
  if (pago !== 'efectivo' && pago !== 'mercadopago') {
    return fail(c, 'Editar orden', 'Elegí un método de pago válido.', editarHref);
  }

  let turnoFinal: Shift | null;
  if (turnoRaw === '') {
    if (order.shift !== null) {
      return fail(c, 'Editar orden', 'Elegí un turno válido.', editarHref);
    }
    turnoFinal = null;
  } else if (isShift(turnoRaw)) {
    turnoFinal = turnoRaw;
  } else {
    return fail(c, 'Editar orden', 'Elegí un turno válido.', editarHref);
  }

  const fechaElegida = fechaRaw ? dayStart(fechaRaw) : null;
  if (fechaRaw && !fechaElegida) {
    return fail(c, 'Editar orden', 'Ingresá una fecha válida.', editarHref);
  }

  const clienteRows = await db
    .select({ id: users.id, active: users.active })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (
    !clienteRows[0] ||
    (!clienteRows[0].active && userId !== order.userId)
  ) {
    return fail(
      c,
      'Editar orden',
      'El cliente elegido no existe o está inactivo.',
      editarHref,
    );
  }

  const existingItems = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, id));
  const oldQtyByProduct = new Map<number, number>();
  for (const it of existingItems) {
    if (it.productId !== null) {
      oldQtyByProduct.set(
        it.productId,
        (oldQtyByProduct.get(it.productId) ?? 0) + it.qty,
      );
    }
  }
  const preservedItems = existingItems.filter((it) => it.productId === null);
  const activeProducts = await db
    .select()
    .from(products)
    .where(eq(products.active, true));
  const existingProductIds = Array.from(oldQtyByProduct.keys());
  const extraProducts =
    existingProductIds.length > 0
      ? await db
          .select()
          .from(products)
          .where(inArray(products.id, existingProductIds))
      : [];
  const productMap = new Map<number, typeof products.$inferSelect>();
  for (const p of activeProducts) productMap.set(p.id, p);
  for (const p of extraProducts) productMap.set(p.id, p);

  const parsedLines: Array<{
    product: typeof products.$inferSelect;
    oldQty: number;
    qty: number;
  }> = [];
  for (const p of productMap.values()) {
    const rawQty = body[`qty_${p.id}`];
    const qty = rawQty === undefined ? 0 : Number(str(rawQty));
    if (!Number.isInteger(qty) || qty < 0) {
      return fail(
        c,
        'Editar orden',
        'Las cantidades tienen que ser números enteros.',
        editarHref,
      );
    }
    const oldQty = oldQtyByProduct.get(p.id) ?? 0;
    if (!p.active && qty > oldQty) {
      return fail(
        c,
        'Editar orden',
        `El producto "${p.name}" ya no está disponible.`,
        editarHref,
      );
    }
    if (qty > oldQty && p.stock !== null && p.stock < qty - oldQty) {
      return fail(
        c,
        'Editar orden',
        `No hay stock suficiente de "${p.name}" (disponible: ${p.stock}).`,
        editarHref,
      );
    }
    parsedLines.push({ product: p, oldQty, qty });
  }

  const newLines = parsedLines
    .filter((l) => l.qty > 0)
    .map((l) => ({ product: l.product, qty: l.qty }));
  if (newLines.length === 0 && preservedItems.length === 0) {
    return fail(
      c,
      'Editar orden',
      'Poné la cantidad de al menos un producto.',
      editarHref,
    );
  }

  const subtotalCents =
    newLines.reduce((acc, l) => acc + l.product.priceCents * l.qty, 0) +
    preservedItems.reduce((acc, it) => acc + it.unitPriceCents * it.qty, 0);
  const discountCents = Math.min(order.discountCents, subtotalCents);
  const totalCents = subtotalCents - discountCents;

  const increases = parsedLines
    .filter((l) => l.qty > l.oldQty)
    .map((l) => ({ product: l.product, qty: l.qty - l.oldQty }));
  const decreases = parsedLines
    .filter((l) => l.qty < l.oldQty)
    .map((l) => ({ product: l.product, qty: l.oldQty - l.qty }));

  const stock = await decrementStockGuard(db, increases);
  if (!stock.ok) {
    return fail(c, 'Editar orden', stock.error, editarHref);
  }
  await restoreStock(db, decreases);

  let createdAt = order.createdAt;
  let paidAt = order.paidAt;
  if (fechaElegida && dateInput(fechaElegida) !== dateInput(order.createdAt)) {
    createdAt = fechaElegida;
    if (order.paidAt !== null) paidAt = fechaElegida;
  }

  try {
    await db
      .delete(orderItems)
      .where(
        and(eq(orderItems.orderId, id), isNotNull(orderItems.productId)),
      );
    if (newLines.length > 0) {
      await insertOrderItems(db, id, newLines);
    }
    await db
      .update(orders)
      .set({
        userId,
        paymentMethod: pago,
        shift: turnoFinal,
        notes: notas || null,
        subtotalCents,
        discountCents,
        totalCents,
        createdAt,
        paidAt,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, id));

    // Ajustar puntos si la orden ya tenía puntos acreditados.
    const logRows = await db
      .select()
      .from(pointLogs)
      .where(
        and(
          eq(pointLogs.reason, 'order'),
          eq(pointLogs.referenceType, 'order'),
          eq(pointLogs.referenceId, id),
        ),
      );
    if (logRows.length > 0) {
      const firstLog = logRows[0]!;
      const oldPoints = logRows.reduce((sum, l) => sum + l.points, 0);
      const newPoints = orderPointsFor(totalCents);
      if (userId !== order.userId && firstLog.userId !== userId) {
        if (oldPoints > 0) {
          await db
            .update(users)
            .set({ points: sql`max(0, ${users.points} - ${oldPoints})` })
            .where(eq(users.id, firstLog.userId));
        }
        if (newPoints > 0) {
          await db
            .update(users)
            .set({ points: sql`${users.points} + ${newPoints}` })
            .where(eq(users.id, userId));
        }
        await db
          .update(pointLogs)
          .set({ userId, points: newPoints })
          .where(eq(pointLogs.id, firstLog.id));
      } else {
        const delta = newPoints - oldPoints;
        if (delta !== 0) {
          await db
            .update(users)
            .set({ points: sql`max(0, ${users.points} + ${delta})` })
            .where(eq(users.id, firstLog.userId));
        }
        await db
          .update(pointLogs)
          .set({ points: newPoints })
          .where(eq(pointLogs.id, firstLog.id));
      }
    }
  } catch (err) {
    // Revertir movimientos de stock si falló la escritura.
    await restoreStock(db, increases);
    for (const d of decreases) {
      await db.run(
        sql`update products set stock = stock - ${d.qty} where id = ${d.product.id} and stock is not null and stock >= ${d.qty}`,
      );
    }
    throw err;
  }

  const params = new URLSearchParams();
  params.set('aviso', 'ok');
  if (fechaFiltro) params.set('fecha', fechaFiltro);
  return c.redirect(`/operativa/ordenes/${id}?${params.toString()}`);
});

// GET /operativa/ordenes/:id/print - PDF de la orden para el gestor
operativaRoutes.get(
  '/operativa/ordenes/:id/print',
  requireRole('admin', 'store_manager'),
  async (c) => {
    const db = dbOf(c);
    const user = c.get('user')!;
    const id = idFrom(c.req.param('id'));
    if (!id) return notFound(c, 'Orden', '/operativa');
    const orderRows = await db
      .select()
      .from(orders)
      .where(eq(orders.id, id))
      .limit(1);
    const order = orderRows[0];
    if (!order) return notFound(c, 'Orden', '/operativa');
    if (!(await canManageStore(db, user, order.storeId))) {
      return denied(c, 'No tenés permiso sobre la tienda de esta orden.');
    }

    const [clienteRows, gestorRows, storeRows, items] = await Promise.all([
      db
        .select({ name: users.name, email: users.email })
        .from(users)
        .where(eq(users.id, order.userId))
        .limit(1),
      order.gestorId === null
        ? Promise.resolve([])
        : db
            .select({ name: users.name })
            .from(users)
            .where(eq(users.id, order.gestorId))
            .limit(1),
      db
        .select({ name: stores.name })
        .from(stores)
        .where(eq(stores.id, order.storeId))
        .limit(1),
      db
        .select()
        .from(orderItems)
        .where(eq(orderItems.orderId, order.id))
        .orderBy(asc(orderItems.id)),
    ]);
    const cliente = clienteRows[0];
    const gestor = gestorRows[0];
    const store = storeRows[0];

    const headerRow = (labels: string[]): any[] =>
      labels.map((l) => ({ text: l, style: 'tableHeader' }));
    const cell = (v: string): any => ({ text: v, style: 'tableCell' });
    const boldCell = (v: string): any => ({ text: v, style: 'tableBold' });

    const itemsRows: any[][] = [
      headerRow(['Producto', 'Cantidad', 'Precio unitario', 'Subtotal']),
      ...items.map((it) => [
        cell(it.nameSnapshot),
        cell(String(it.qty)),
        cell(formatArsPdf(it.unitPriceCents)),
        cell(formatArsPdf(it.unitPriceCents * it.qty)),
      ]),
    ];
    if (items.length === 0) {
      itemsRows.push([
        { text: 'Sin ítems.', colSpan: 4, style: 'tableCell' },
        {},
        {},
        {},
      ]);
    }

    const totalsRows: any[][] = [
      [
        cell('Subtotal'),
        { text: formatArsPdf(order.subtotalCents), style: 'tableCell', alignment: 'right' },
      ],
      [
        cell('Descuento'),
        { text: `-${formatArsPdf(order.discountCents)}`, style: 'tableCell', alignment: 'right' },
      ],
      [
        boldCell('Total'),
        { text: formatArsPdf(order.totalCents), style: 'tableBold', alignment: 'right' },
      ],
    ];

    const docDefinition: any = {
      pageOrientation: 'portrait',
      pageMargins: [20, 20, 20, 20],
      content: [
        {
          text: 'LESCO GNC - Orden',
          style: 'header',
          alignment: 'center',
          margin: [0, 0, 0, 5],
        },
        {
          text: `Orden: ${order.number} | Estado: ${STATUS_LABELS[order.status] ?? order.status} | Pago: ${PAYMENT_LABELS[order.paymentMethod] ?? order.paymentMethod}`,
          style: 'subheader',
          alignment: 'center',
          margin: [0, 0, 0, 3],
        },
        {
          text: `Fecha: ${fmtMoment(order.createdAt)} | Turno: ${order.shift ? SHIFT_LABELS[order.shift] : 'Sin turno'} | Tienda: ${store ? store.name : `#${order.storeId}`}`,
          style: 'subheader',
          alignment: 'center',
          margin: [0, 0, 0, 3],
        },
        {
          text: `Cliente: ${cliente ? `${cliente.name} (${cliente.email})` : `#${order.userId}`}${gestor ? ` | Playero: ${gestor.name}` : ''}`,
          style: 'subheader',
          alignment: 'center',
          margin: [0, 0, 0, 10],
        },
        {
          text: 'Productos',
          style: 'sectionHeader',
          margin: [0, 10, 0, 5],
        },
        {
          table: { widths: ['*', 55, 95, 95], body: itemsRows },
          layout: 'lightHorizontalLines',
        },
        { text: '', margin: [0, 10, 0, 0] },
        {
          columns: [
            { text: '', width: '*' },
            {
              width: 220,
              table: { widths: [100, 120], body: totalsRows },
              layout: 'noBorders',
            },
          ],
        },
        ...(order.notes
          ? [
              { text: '', margin: [0, 10, 0, 0] },
              {
                text: `Notas: ${order.notes}`,
                style: 'observaciones',
                margin: [0, 5, 0, 0],
              },
            ]
          : []),
      ],
      styles: {
        header: { fontSize: 16, bold: true, color: '#111111' },
        subheader: { fontSize: 10, color: '#666666' },
        sectionHeader: { fontSize: 12, bold: true, color: '#333333' },
        tableHeader: { bold: true, fontSize: 8, fillColor: '#f0f0f0', color: '#111111' },
        tableCell: { fontSize: 8, color: '#111111' },
        tableBold: { fontSize: 8, bold: true, color: '#111111' },
        observaciones: { fontSize: 9, italics: true, color: '#444444' },
      },
      defaultStyle: { font: 'Roboto' },
    };

    let pdfBuffer: Uint8Array;
    try {
      const pdfDoc = pdfMake.createPdf(docDefinition);
      pdfBuffer = await pdfDoc.getBuffer().then((buffer: Buffer) => new Uint8Array(buffer));
    } catch (e) {
      console.error('[PDF ERROR]', e);
      return c.json({ error: 'PDF generation failed', detail: String(e) }, 500);
    }

    const safeNumber = order.number.replace(/[^A-Za-z0-9._-]/g, '_');
    return new Response(pdfBuffer as unknown as BodyInit, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="orden-${safeNumber}.pdf"`,
      },
    });
  },
);


const CAJA_MAX_FILAS = 60;

type CajaSide = 'entrada' | 'salida';
type CajaKind = 'movimiento' | 'banco' | 'referencia';
type CashRow = typeof cashDays.$inferSelect;
type LineRow = typeof cashLines.$inferSelect;
type SalesRow = typeof salesSummaries.$inferSelect;

function dateInput(d: Date): string {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function utcToday(): Date {
  const n = new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate()));
}

function asList(v: unknown): string[] {
  if (Array.isArray(v)) {
    return v.filter((x): x is string => typeof x === 'string');
  }
  return typeof v === 'string' ? [v] : [];
}

// Datos y totales de caja compartidos por el resumen HTML, la edición de
// saldos y la impresión. Así las tres vistas usan exactamente las mismas
// fórmulas y no vuelven a quedar columnas de ejemplo en el PDF.
async function cargarDatosCaja(db: Db, storeId: number, selected: Date) {
  const [cashRows, lineRows, turnos] = await Promise.all([
    db
      .select()
      .from(cashDays)
      .where(
        and(
          eq(cashDays.storeId, storeId),
          eq(cashDays.reportDate, selected),
        ),
      )
      .limit(1),
    db
      .select()
      .from(cashLines)
      .where(
        and(
          eq(cashLines.storeId, storeId),
          eq(cashLines.reportDate, selected),
        ),
      )
      .orderBy(asc(cashLines.sort), asc(cashLines.id)),
    db
      .select()
      .from(shiftReports)
      .where(
        and(
          eq(shiftReports.storeId, storeId),
          gte(shiftReports.reportDate, selected),
          lt(shiftReports.reportDate, nextDay(selected)),
        ),
      )
      .orderBy(asc(shiftReports.shift)),
  ]);
  return {
    cash: cashRows[0] as CashRow | undefined,
    lineRows,
    turnos,
  };
}

type DatosCaja = Awaited<ReturnType<typeof cargarDatosCaja>>;

function calcularTotalesCaja(data: DatosCaja, prevOpeningCents: number) {
  const turnoManana = data.turnos.find((t) => t.shift === 'morning');
  const turnoTarde = data.turnos.find((t) => t.shift === 'evening');
  const turnoNoche = data.turnos.find((t) => t.shift === 'night');
  const totalTurnosCents =
    (turnoManana?.totalSalesCents ?? 0) +
    (turnoTarde?.totalSalesCents ?? 0) +
    (turnoNoche?.totalSalesCents ?? 0);

  const salidasBancos = data.lineRows.filter(
    (l) => l.side === 'salida' && l.kind === 'banco',
  );
  const entradasManuales = data.lineRows.filter(
    (l) => l.side === 'entrada' && l.kind === 'movimiento',
  );
  const salidasManuales = data.lineRows.filter(
    (l) => l.side === 'salida' && l.kind === 'movimiento',
  );
  const bancos = data.lineRows.filter(
    (l) => l.side === 'entrada' && l.kind === 'banco',
  );
  const referencias = data.lineRows.filter(
    (l) => l.side === 'salida' && l.kind === 'referencia',
  );

  // Ventas MP que descuentan del efectivo neto: solo salidas tipo banco.
  // Las órdenes MP (online) NO afectan la caja.
  const salidasBancosCents = salidasBancos.reduce(
    (a, l) => a + l.amountCents,
    0,
  );
  const totalEntradasManualesCents = entradasManuales.reduce(
    (a, l) => a + l.amountCents,
    0,
  );
  const totalSalidasCents = salidasManuales.reduce(
    (a, l) => a + l.amountCents,
    0,
  );
  // Los saldos MP son informativos: no suman en Entradas.
  const totalEntradasCents =
    prevOpeningCents + totalTurnosCents + totalEntradasManualesCents;
  const totalDiaCents = totalEntradasCents - totalSalidasCents;

  return {
    turnoManana,
    turnoTarde,
    turnoNoche,
    totalTurnosCents,
    salidasBancos,
    entradasManuales,
    salidasManuales,
    bancos,
    referencias,
    ventasMpDiaCents: salidasBancosCents,
    totalEntradasCents,
    totalSalidasCents,
    totalDiaCents,
  };
}

// Saldo MP automático al comenzar el día (sin corrección manual).
// Arrastra el saldo real día a día: resta salidas tipo banco, suma ajustes.
// Las órdenes MP online NO afectan el saldo.
async function saldoMpAutomatico(
  db: Db,
  storeId: number,
  selected: Date,
): Promise<number> {
  const [cashAnteriores, salidasMp] = await Promise.all([
    db
      .select({
        reportDate: cashDays.reportDate,
        mpOpeningCents: cashDays.mpOpeningCents,
        mpAdjustmentCents: cashDays.mpAdjustmentCents,
      })
      .from(cashDays)
      .where(
        and(
          eq(cashDays.storeId, storeId),
          lt(cashDays.reportDate, selected),
        ),
      )
      .orderBy(asc(cashDays.reportDate)),
    db
      .select({
        dia: sql<string>`date(${cashLines.reportDate} / 1000, 'unixepoch')`,
        total: sql<number>`coalesce(sum(${cashLines.amountCents}), 0)`,
      })
      .from(cashLines)
      .where(
        and(
          eq(cashLines.storeId, storeId),
          eq(cashLines.side, 'salida'),
          eq(cashLines.kind, 'banco'),
          lt(cashLines.reportDate, selected),
        ),
      )
      .groupBy(sql`date(${cashLines.reportDate} / 1000, 'unixepoch')`),
  ]);

  const salidasPorDia = new Map<string, number>();
  for (const row of salidasMp) {
    salidasPorDia.set(row.dia, (salidasPorDia.get(row.dia) ?? 0) + row.total);
  }
  const eventos = new Map(
    cashAnteriores.map((row) => [dateInput(row.reportDate), row] as const),
  );

  let saldo = 0;
  let desde = '';
  for (const row of cashAnteriores) {
    if (row.mpOpeningCents !== null) {
      desde = dateInput(row.reportDate);
      saldo = row.mpOpeningCents;
    }
  }
  const dias = new Set<string>([
    ...salidasPorDia.keys(),
    ...eventos.keys(),
  ]);
  for (const dia of [...dias].sort()) {
    if (desde && dia < desde) continue;
    // Restar salidas tipo banco (pagos hechos con el saldo MP)
    saldo -= salidasPorDia.get(dia) ?? 0;
    // Sumar ajustes manuales
    saldo += eventos.get(dia)?.mpAdjustmentCents ?? 0;
  }
  return saldo;
}

// Total del día de la fecha anterior, calculado con el arrastre completo:
// cada día toma como SALDO DÍA ANTERIOR el Total del día previo, salvo que
// ese día tenga una corrección manual de apertura (opening_manual = 1).
async function totalDiaDiaAnterior(
  db: Db,
  storeId: number,
  selected: Date,
): Promise<number> {
  const anterior = prevDay(selected);
  const [manualRows, minCash, minLine, minShift] = await Promise.all([
    db
      .select({
        reportDate: cashDays.reportDate,
        openingCents: cashDays.openingCents,
      })
      .from(cashDays)
      .where(
        and(
          eq(cashDays.storeId, storeId),
          eq(cashDays.openingManual, true),
          lte(cashDays.reportDate, anterior),
        ),
      )
      .orderBy(desc(cashDays.reportDate))
      .limit(1),
    db
      .select({ min: sql<number | null>`min(${cashDays.reportDate})` })
      .from(cashDays)
      .where(
        and(eq(cashDays.storeId, storeId), lte(cashDays.reportDate, anterior)),
      ),
    db
      .select({ min: sql<number | null>`min(${cashLines.reportDate})` })
      .from(cashLines)
      .where(
        and(eq(cashLines.storeId, storeId), lte(cashLines.reportDate, anterior)),
      ),
    db
      .select({ min: sql<number | null>`min(${shiftReports.reportDate})` })
      .from(shiftReports)
      .where(
        and(
          eq(shiftReports.storeId, storeId),
          lte(shiftReports.reportDate, anterior),
        ),
      ),
  ]);

  const manual = manualRows[0];
  let baseDate: Date;
  let baseOpening: number;
  if (manual) {
    baseDate = dayStart(dateInput(new Date(manual.reportDate)))!;
    baseOpening = manual.openingCents;
  } else {
    const mins = [minCash[0]?.min, minLine[0]?.min, minShift[0]?.min].filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v),
    );
    if (mins.length === 0) return 0;
    baseDate = dayStart(dateInput(new Date(Math.min(...mins))))!;
    baseOpening = 0;
  }

  const [cashRango, linesRango, turnosRango] = await Promise.all([
    db
      .select()
      .from(cashDays)
      .where(
        and(
          eq(cashDays.storeId, storeId),
          gte(cashDays.reportDate, baseDate),
          lt(cashDays.reportDate, selected),
        ),
      ),
    db
      .select()
      .from(cashLines)
      .where(
        and(
          eq(cashLines.storeId, storeId),
          gte(cashLines.reportDate, baseDate),
          lt(cashLines.reportDate, selected),
        ),
      ),
    db
      .select()
      .from(shiftReports)
      .where(
        and(
          eq(shiftReports.storeId, storeId),
          gte(shiftReports.reportDate, baseDate),
          lt(shiftReports.reportDate, selected),
        ),
      ),
  ]);

  const cashPorDia = new Map<string, CashRow>();
  for (const row of cashRango) cashPorDia.set(dateInput(row.reportDate), row);
  const linesPorDia = new Map<string, LineRow[]>();
  for (const row of linesRango) {
    const k = dateInput(row.reportDate);
    const arr = linesPorDia.get(k);
    if (arr) arr.push(row);
    else linesPorDia.set(k, [row]);
  }
  const turnosPorDia = new Map<string, DatosCaja['turnos']>();
  for (const row of turnosRango) {
    const k = dateInput(row.reportDate);
    const arr = turnosPorDia.get(k);
    if (arr) arr.push(row);
    else turnosPorDia.set(k, [row]);
  }

  let totalAnterior = 0;
  for (
    let dia = baseDate;
    dia.getTime() < selected.getTime();
    dia = nextDay(dia)
  ) {
    const k = dateInput(dia);
    const data: DatosCaja = {
      cash: cashPorDia.get(k),
      lineRows: linesPorDia.get(k) ?? [],
      turnos: turnosPorDia.get(k) ?? [],
    };
    const opening =
      dia.getTime() === baseDate.getTime() ? baseOpening : totalAnterior;
    totalAnterior = calcularTotalesCaja(data, opening).totalDiaCents;
  }
  return totalAnterior;
}

async function obtenerCajaResumen(db: Db, storeId: number, selected: Date) {
  const actual = await cargarDatosCaja(db, storeId, selected);
  const [mpAutomaticoCents, previoAutomaticoCents] = await Promise.all([
    saldoMpAutomatico(db, storeId, selected),
    actual.cash?.openingManual
      ? Promise.resolve(0)
      : totalDiaDiaAnterior(db, storeId, selected),
  ]);

  // SALDO DÍA ANTERIOR = Total del día anterior, salvo corrección manual.
  const prevOpeningCents = actual.cash?.openingManual
    ? actual.cash.openingCents
    : previoAutomaticoCents;
  const totales = calcularTotalesCaja(actual, prevOpeningCents);
  const mpOpeningCents = actual.cash?.mpOpeningCents ?? mpAutomaticoCents;
  const mpAdjustmentCents = actual.cash?.mpAdjustmentCents ?? 0;
  // Saldo MP actual = saldo anterior - salidas tipo banco + ajuste manual
  const salidasBancosCents = totales.ventasMpDiaCents; // ya solo incluye salidas banco
  const saldoMpActualCents = mpOpeningCents - salidasBancosCents + mpAdjustmentCents;
  // Total Neto = Total del día - SALDO ANTERIOR BANCO M. PAGO
  const totalNetoCents = totales.totalDiaCents - saldoMpActualCents;

  return {
    ...totales,
    totalNetoCents,
    cash: actual.cash,
    lineRows: actual.lineRows,
    turnos: actual.turnos,
    prevOpeningCents,
    mpOpeningCents,
    mpAdjustmentCents,
    saldoMpActualCents,
    fechaInput: dateInput(selected),
  };
}

type CajaResumen = Awaited<ReturnType<typeof obtenerCajaResumen>>;

function movimientoRow(
  side: CajaSide,
  kind: CajaKind,
  detail: string,
  amount: string,
  sort: number,
): string {
  const kindLabel = kind === 'banco' ? ' (Banco MP)' : kind === 'referencia' ? ' (ref.)' : '';
  const kindHidden = `<input type="hidden" name="${side}_k" value="${kind}">`;
  const sortHidden = `<input type="hidden" name="${side}_s" value="${sort}">`;
  return `<tr>
      <td>${kindHidden}${sortHidden}<input class="campo-subrayado" type="text" name="${side}_d" value="${escapeHtml(detail)}" placeholder="Detalle" maxlength="80" aria-label="Detalle"></td>
      <td class="num" style="white-space:nowrap">
        <select name="${side}_t" class="campo-subrayado" style="width:auto;min-width:8rem;margin-right:0.4rem;font-size:0.8rem">
          <option value="movimiento"${kind === 'movimiento' ? ' selected' : ''}>Movimiento</option>
          <option value="banco"${kind === 'banco' ? ' selected' : ''}>Banco (Mercado Pago)</option>
          <option value="referencia"${kind === 'referencia' ? ' selected' : ''}>Referencia</option>
        </select>
        <input class="campo-subrayado" type="number" name="${side}_i" value="${amount}" min="0" step="0.01" inputmode="decimal" placeholder="0" style="text-align:right;max-width:7.5rem" aria-label="Importe">
        <button type="button" class="quitar" title="Quitar fila" aria-label="Quitar fila" style="margin-top:0;padding:0.05rem 0.5rem;font-size:0.8rem;line-height:1.5;background:transparent;color:#52525b;border:1px solid #d4d4d4;border-radius:999px">×</button>
      </td>
    </tr>`;
}

function movimientoColumn(
  side: CajaSide,
  title: string,
  lines: Array<{ detail: string; amountCents: number; kind: CajaKind }>,
  totalCents: number,
): string {
  const cells = lines.map((l, idx) =>
    movimientoRow(side, l.kind, l.detail, (l.amountCents / 100).toFixed(2), idx),
  );
  // Mínimo 1 fila vacía; el resto se agrega con "+ Agregar fila"
  if (lines.length === 0) {
    cells.push(movimientoRow(side, 'movimiento', '', '', 0));
  }
  return `<section>
      <table class="papel" data-side="${side}">
        <thead>
          <tr><th class="seccion" colspan="2" style="text-align:center">${title}</th></tr>
          <tr><th>Detalle</th><th style="text-align:right">Importe · Tipo</th></tr>
        </thead>
        <tbody>${cells.join('')}</tbody>
        <tfoot><tr>
          <td class="seccion">Total ${title}</td>
          <td class="num"><strong data-total="${side}">${formatArs(totalCents)}</strong></td>
        </tr></tfoot>
      </table>
      <button type="button" class="secondary" data-add="${side}" style="${SMALL_BTN}">+ Agregar fila</button>
    </section>`;
}

function controlCajaHtml(cash: CashRow | undefined, fechaInput: string): string {
  if (!cash) {
    return `<div class="seccion-papel">
      <h2>Control de caja</h2>
      <p class="muted">Todavía no hay caja para este día. Cargá la apertura para abrirla.</p>
      <form method="post" action="/operativa/caja">
        <input type="hidden" name="fecha" value="${fechaInput}">
        <label for="caja-apertura">Efectivo de apertura (pesos)</label>
        <input id="caja-apertura" name="apertura" type="number" step="0.01" min="0" required>
        <label for="caja-notas">Notas (opcional)</label>
        <input id="caja-notas" name="notas" type="text">
        <button type="submit">Abrí la caja</button>
      </form>
    </div>`;
  }
  const resumen = `<p class="muted" style="margin:0 0 0.5rem">Estado: <span class="pill"${cash.status === 'closed' ? ' style="background:#52525b"' : ''}>${cash.status === 'open' ? 'Abierta' : 'Cerrada'}</span>
      · Apertura: <strong>${formatArs(cash.openingCents)}</strong>
      ${cash.closingDeclaredCents !== null ? ` · Declarado: <strong>${formatArs(cash.closingDeclaredCents)}</strong>` : ''}
      ${cash.closingCountedCents !== null ? ` · Contado: <strong>${formatArs(cash.closingCountedCents)}</strong>` : ''}
      ${cash.differenceCents !== null ? ` · Diferencia: <strong>${formatArs(cash.differenceCents)}</strong>` : ''}
    </p>`;
  if (cash.status === 'open') {
    return `<div class="seccion-papel">
      <h2>Control de caja</h2>
      ${resumen}
      <form method="post" action="/operativa/caja/${cash.id}/cerrar">
        <label for="caja-declarado">Efectivo declarado (pesos)</label>
        <input id="caja-declarado" name="declarado" type="number" step="0.01" min="0" required>
        <label for="caja-contado">Efectivo contado (pesos)</label>
        <input id="caja-contado" name="contado" type="number" step="0.01" min="0" required>
        <label for="caja-cnotas">Notas de cierre</label>
        <input id="caja-cnotas" name="notas" type="text">
        <button type="submit">Cerrá la caja</button>
      </form>
    </div>`;
  }
  return `<div class="seccion-papel">
    <h2>Control de caja</h2>
    ${resumen}
  </div>`;
}

function historialHtml(rows: CashRow[]): string {
  if (rows.length === 0) return '';
  const bodyRows = rows
    .map(
      (r) => `<tr>
        <td style="${TD}">${fmtDay(r.reportDate)}</td>
        <td style="${TD}">${r.status === 'open' ? 'Abierta' : 'Cerrada'}</td>
        <td style="${TD_NUM}">${formatArs(r.openingCents)}</td>
        <td style="${TD_NUM}">${r.differenceCents !== null ? formatArs(r.differenceCents) : '—'}</td>
      </tr>`,
    )
    .join('');
  return `<details style="margin-top:1rem">
      <summary style="cursor:pointer;font-weight:600">Histórico de cajas</summary>
      <table class="papel" style="margin-top:0.5rem">
        <thead><tr>
          <th style="${TH}">Fecha</th>
          <th style="${TH}">Estado</th>
          <th style="${TH}">Apertura</th>
          <th style="${TH}">Diferencia</th>
        </tr></thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </details>`;
}

// ---------- RESUMEN DE CAJA (solo lectura) ----------
operativaRoutes.get('/operativa/caja', async (c) => {
  const db = dbOf(c);
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  const storeId = access.storeId;
  const fecha = str(c.req.query('fecha'));
  const day = fecha ? dayStart(fecha) : null;
  if (fecha && !day) {
    return fail(c, 'Caja diaria', 'Ingresá una fecha válida.', '/operativa/caja');
  }
  const selected = day ?? utcToday();
  const [caja, historial] = await Promise.all([
    obtenerCajaResumen(db, access.storeId, selected),
    db
      .select()
      .from(cashDays)
      .where(eq(cashDays.storeId, access.storeId))
      .orderBy(desc(cashDays.reportDate), desc(cashDays.id))
      .limit(20),
  ]);
  const {
    cash,
    turnoManana,
    turnoTarde,
    turnoNoche,
    totalTurnosCents,
    salidasBancos,
    entradasManuales,
    salidasManuales,
    bancos,
    referencias,
    prevOpeningCents,
    mpOpeningCents,
    saldoMpActualCents,
    totalEntradasCents,
    totalSalidasCents,
    totalDiaCents,
    totalNetoCents,
    fechaInput,
  } = caja;

  const cabecera = `<div class="cabecera-papel" style="display:flex;justify-content:space-between;align-items:center;gap:0.75rem;flex-wrap:wrap">
      <h1>Caja</h1>
      <form method="get" action="/operativa/caja" class="row" style="gap:0.5rem;align-items:center">
        <input type="date" name="fecha" value="${fechaInput}" style="width:auto;margin-top:0" aria-label="Fecha">
        <button type="submit" style="${SMALL_BTN}">Mostrá</button>
        <a class="btn secondary" href="/operativa/caja/print?fecha=${fechaInput}" target="_blank" style="${SMALL_BTN}">Imprimir</a>
      </form>
      <p class="sub" style="margin:0">Fecha: <strong>${fmtDay(selected)}</strong>${cash ? ` · <span class="pill"${cash.status === 'closed' ? ' style="background:#52525b"' : ''}>${cash.status === 'open' ? 'Abierta' : 'Cerrada'}</span>` : ''}</p>
    </div>`;

  type CampoSaldo = 'apertura' | 'mp_actual';
  type FilaCaja = {
    label: string;
    amount: number;
    isSubtotal?: boolean;
    bold?: boolean;
    saldo?: CampoSaldo;
  };

  const entradasRows: FilaCaja[] = [
    { label: 'SALDO DÍA ANTERIOR', amount: prevOpeningCents, saldo: 'apertura' },
    { label: 'TURNO MAÑANA', amount: turnoManana?.totalSalesCents ?? 0 },
    { label: 'TURNO TARDE', amount: turnoTarde?.totalSalesCents ?? 0 },
    { label: 'TURNO NOCHE', amount: turnoNoche?.totalSalesCents ?? 0 },
    { label: 'TOTAL TURNOS', amount: totalTurnosCents, isSubtotal: true },
    // Saldo MP actual = saldo anterior - salidas tipo banco + ajuste manual.
    // Se edita con doble clic; las salidas tipo banco restan automáticamente.
    { label: 'SALDO ANTERIOR BANCO M. PAGO', amount: saldoMpActualCents, saldo: 'mp_actual' },
    ...entradasManuales.map((l) => ({ label: l.detail.toUpperCase(), amount: l.amountCents })),
    ...bancos.map((l) => ({ label: l.detail.toUpperCase() + ' (Banco MP)', amount: l.amountCents })),
  ];

  const salidasRows: FilaCaja[] = [
    ...salidasManuales.map((l) => ({ label: l.detail.toUpperCase(), amount: l.amountCents })),
    // La venta MP se ve, pero no suma en Salidas: pasa al disponible MP.
    ...salidasBancos.map((l) => ({ label: l.detail.toUpperCase(), amount: l.amountCents, bold: true })),
    ...referencias.map((l) => ({ label: l.detail.toUpperCase() + ' (ref.)', amount: l.amountCents })),
  ];

  function renderColumn(title: string, rows: FilaCaja[], totalCents: number): string {
    const cells = rows.map((r) => {
      const rowStyle = `${r.isSubtotal ? 'background:var(--paper-head);' : ''}${r.bold ? 'font-weight:700;' : ''}`;
      const labelStyle = r.isSubtotal
        ? 'font-weight:700;text-transform:uppercase;font-size:0.8rem;letter-spacing:0.05em'
        : '';
      const editable = r.saldo
        ? ` data-saldo-row data-campo="${r.saldo}" data-valor="${(r.amount / 100).toFixed(2)}" title="Doble clic para editar"`
        : '';
      const editor = r.saldo
        ? `<button type="button" data-saldo-edit class="secondary" style="margin:0 0 0 0.35rem;padding:0.1rem 0.4rem;line-height:1.2" title="Editar saldo" aria-label="Editar ${escapeHtml(r.label)}">✎</button>
           <form method="post" action="/operativa/caja/saldos" data-saldo-form hidden style="gap:0.3rem;align-items:center;margin:0">
             <input type="hidden" name="fecha" value="${fechaInput}">
             <input type="hidden" name="tienda" value="${storeId}">
             <input type="hidden" name="campo" value="${r.saldo}">
             <input type="number" name="importe" value="${(r.amount / 100).toFixed(2)}" min="0" step="0.01" required inputmode="decimal" aria-label="Nuevo importe de ${escapeHtml(r.label)}" style="width:8rem;max-width:45vw;margin:0;text-align:right;padding:0.25rem">
             <button type="submit" style="${SMALL_BTN};padding:0.2rem 0.45rem" aria-label="Guardar saldo">✓</button>
             <button type="button" data-saldo-cancel class="secondary" style="${SMALL_BTN};padding:0.2rem 0.45rem" aria-label="Cancelar edición">×</button>
           </form>`
        : '';
      return `<tr style="${rowStyle}"${editable}>
        <td style="${labelStyle}">${escapeHtml(r.label)}</td>
        <td class="num"${r.isSubtotal ? ' style="font-weight:700"' : ''}><span data-saldo-texto>${formatArs(r.amount)}</span>${editor}</td>
      </tr>`;
    }).join('');
    return `<section>
      <table class="papel" data-side="${title.toLowerCase()}">
        <thead>
          <tr><th class="seccion" colspan="2" style="text-align:center">${title}</th></tr>
          <tr><th>Detalle</th><th style="text-align:right">Total</th></tr>
        </thead>
        <tbody>${cells}</tbody>
        <tfoot><tr>
          <td class="seccion">Total ${title}</td>
          <td class="num"><strong>${formatArs(totalCents)}</strong></td>
        </tr></tfoot>
      </table>
    </section>`;
  }

  const resumen = `<div class="grid">
      ${renderColumn('Entradas', entradasRows, totalEntradasCents)}
      ${renderColumn('Salidas', salidasRows, totalSalidasCents)}
    </div>
    <div style="display:flex;justify-content:flex-end;gap:1.5rem;flex-wrap:wrap;margin-top:0.85rem;border-top:2px solid var(--paper-border);padding-top:0.75rem;font-size:1.05rem">
      <p style="margin:0">Total del día: <strong>${formatArs(totalDiaCents)}</strong></p>
      <p style="margin:0">Total Neto: <strong>${formatArs(totalNetoCents)}</strong></p>
    </div>
    <p class="muted" style="margin-top:0.5rem;font-size:0.85rem">Doble clic (o ✎) para corregir los saldos. Las demás filas se editan en <a href="/operativa/caja/movimientos?fecha=${fechaInput}">Movimientos de caja</a>.</p>
    <script>
      (function () {
        document.querySelectorAll('[data-saldo-row]').forEach(function (row) {
          var form = row.querySelector('[data-saldo-form]');
          var texto = row.querySelector('[data-saldo-texto]');
          var edit = row.querySelector('[data-saldo-edit]');
          var cancel = row.querySelector('[data-saldo-cancel]');
          var input = form ? form.querySelector('input[name="importe"]') : null;
          if (!form || !texto || !edit || !input) return;
          function abrir() {
            form.hidden = false;
            form.style.display = 'inline-flex';
            texto.hidden = true;
            edit.hidden = true;
            edit.style.display = 'none';
            input.focus();
            input.select();
          }
          function cerrar() {
            input.value = row.getAttribute('data-valor') || '0.00';
            form.hidden = true;
            form.style.display = 'none';
            texto.hidden = false;
            edit.hidden = false;
            edit.style.display = '';
          }
          row.addEventListener('dblclick', function (ev) {
            if (ev.target.closest('input,button,form')) return;
            abrir();
          });
          edit.addEventListener('click', abrir);
          if (cancel) cancel.addEventListener('click', cerrar);
          input.addEventListener('keydown', function (ev) {
            if (ev.key === 'Escape') cerrar();
          });
        });
      })();
    </script>`;

  return render(
    c,
    'Caja diaria',
    `<div class="card">
      ${cabecera}
      ${resumen}
    </div>
    ${historialHtml(historial)}`,
    { notice: aviso(c, 'Resumen de caja guardado.') },
  );
});

// Edición inline del saldo MP actual. Guarda un ajuste para que las
// salidas tipo banco posteriores sigan restando correctamente.
operativaRoutes.post(
  '/operativa/caja/saldos',
  requireRole('admin'),
  async (c) => {
    const db = dbOf(c);
    const user = c.get('user')!;
    const body = await c.req.parseBody();
    const access = await resolveStore(c, db, body.tienda);
    if ('error' in access) return denied(c, access.error);
    const fecha = dayStart(str(body.fecha));
    if (!fecha) {
      return fail(
        c,
        'Caja diaria',
        'Ingresá una fecha válida (AAAA-MM-DD).',
        '/operativa/caja',
      );
    }
    const fechaInput = dateInput(fecha);
    const back = `/operativa/caja?fecha=${fechaInput}`;
    const campo = str(body.campo);
    if (!['apertura', 'mp_actual'].includes(campo)) {
      return fail(c, 'Caja diaria', 'El saldo elegido no es válido.', back);
    }
    // Para mp_actual permitimos negativos (deuda MP). Para apertura solo >= 0.
    const allowNegative = campo === 'mp_actual';
    const importe = centsFrom(body.importe, allowNegative);
    if (importe === null) {
      return fail(
        c,
        'Caja diaria',
        allowNegative
          ? 'Ingresá un importe válido en pesos (puede ser negativo).'
          : 'Ingresá un importe válido en pesos (0 o mayor).',
        back,
      );
    }

    const caja = await obtenerCajaResumen(db, access.storeId, fecha);
    const cambios: {
      openingCents?: number;
      openingManual?: boolean;
      mpOpeningCents?: number;
      mpAdjustmentCents?: number;
    } = {};
    if (campo === 'apertura') {
      cambios.openingCents = importe;
      cambios.openingManual = true;
    } else {
      // saldoMpActual = mpOpeningCents - salidasBancosCents + mpAdjustmentCents
      // => mpAdjustmentCents = nuevoValor - mpOpeningCents + salidasBancosCents
      const salidasBancosCents = caja.ventasMpDiaCents; // ya solo incluye salidas banco
      cambios.mpAdjustmentCents = importe - caja.mpOpeningCents + salidasBancosCents;
    }

    if (caja.cash) {
      await db
        .update(cashDays)
        .set({ ...cambios, updatedAt: new Date() })
        .where(eq(cashDays.id, caja.cash.id));
    } else {
      await db.insert(cashDays).values({
        storeId: access.storeId,
        reportDate: fecha,
        openingCents: cambios.openingCents ?? caja.prevOpeningCents,
        openingManual: cambios.openingManual ?? false,
        mpOpeningCents: cambios.mpOpeningCents ?? null,
        mpAdjustmentCents: cambios.mpAdjustmentCents ?? 0,
        status: 'open',
        openedBy: user.id,
      });
    }
    return c.redirect(`${back}&aviso=1`);
  },
);

// ---------- MOVIMIENTOS DE CAJA (carga/edición) ----------
operativaRoutes.get('/operativa/caja/movimientos', async (c) => {
  const db = dbOf(c);
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  const fecha = str(c.req.query('fecha'));
  const day = fecha ? dayStart(fecha) : null;
  if (fecha && !day) {
    return fail(c, 'Movimientos de caja', 'Ingresá una fecha válida.', '/operativa/caja/movimientos');
  }
  const selected = day ?? utcToday();
  const fechaInput = dateInput(selected);

  const [cashRows, lineRows, mpOrders] = await Promise.all([
    db
      .select()
      .from(cashDays)
      .where(
        and(
          eq(cashDays.storeId, access.storeId),
          gte(cashDays.reportDate, selected),
          lt(cashDays.reportDate, nextDay(selected)),
        ),
      )
      .limit(1),
    db
      .select()
      .from(cashLines)
      .where(
        and(
          eq(cashLines.storeId, access.storeId),
          eq(cashLines.reportDate, selected),
        ),
      )
      .orderBy(asc(cashLines.sort), asc(cashLines.id)),
    db
      .select({ totalCents: sql<number>`coalesce(sum(${orders.totalCents}), 0)` })
      .from(orders)
      .where(
        and(
          eq(orders.storeId, access.storeId),
          eq(orders.paymentMethod, 'mercadopago'),
          eq(orders.status, 'paid'),
          gte(orders.createdAt, selected),
          lt(orders.createdAt, nextDay(selected)),
        ),
      )
      .limit(1),
  ]);

  const cash = cashRows[0];
  const totalBancoMP = mpOrders[0]?.totalCents ?? 0;

  const entradas = lineRows.filter(l => l.side === 'entrada').map(l => ({
    detail: l.detail,
    amountCents: l.amountCents,
    kind: l.kind as CajaKind,
  }));
  // Auto-poblar Banco (Mercado Pago) como primera fila de entradas si hay órdenes MP pagadas
  if (totalBancoMP > 0) {
    entradas.unshift({
      detail: 'Banco (Mercado Pago) - Auto',
      amountCents: totalBancoMP,
      kind: 'banco' as CajaKind,
    });
  }
  const salidas = lineRows.filter(l => l.side === 'salida').map(l => ({
    detail: l.detail,
    amountCents: l.amountCents,
    kind: l.kind as CajaKind,
  }));

  const totalEntradas = entradas.reduce((a, l) => a + l.amountCents, 0);
  const totalSalidas = salidas.reduce((a, l) => a + l.amountCents, 0);

  const cabecera = `<div class="cabecera-papel" style="display:flex;justify-content:space-between;align-items:center;gap:0.75rem;flex-wrap:wrap">
      <h1>Movimientos de caja</h1>
      <form method="get" action="/operativa/caja/movimientos" class="row" style="gap:0.5rem;align-items:center">
        <input type="date" name="fecha" value="${fechaInput}" style="width:auto;margin-top:0" aria-label="Fecha">
        <button type="submit" style="${SMALL_BTN}">Mostrá</button>
      </form>
      <p class="sub" style="margin:0">Fecha: <strong>${fmtDay(selected)}</strong></p>
    </div>`;

  const formHtml = `<form method="post" action="/operativa/caja/movimientos" id="form-movimientos">
      <input type="hidden" name="fecha" value="${fechaInput}">
      <div class="grid">
        ${movimientoColumn('entrada', 'Entradas', entradas, totalEntradas)}
        ${movimientoColumn('salida', 'Salidas', salidas, totalSalidas)}
      </div>
      <p class="muted" style="font-size:0.85rem;margin-top:0.5rem">
        <strong>Movimiento</strong> = suma en su columna |
        <strong>Banco (Mercado Pago)</strong> = no suma en su columna; en Salidas resta del SALDO ANTERIOR BANCO M. PAGO (también se auto-puebla desde órdenes MP) |
        <strong>Referencia</strong> = se muestra pero no suma en Salidas
      </p>
      <button type="submit">Guardá los movimientos</button>
    </form>`;

  const movScript = `<script>
(function () {
  var form = document.getElementById('form-movimientos');
  if (!form) return;
  var fmt = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS' });
  function cents(input) {
    var v = parseFloat(String(input.value).replace(',', '.'));
    return isFinite(v) && v > 0 ? Math.round(v * 100) : 0;
  }
  function recalc() {
    var e = 0, s = 0;
    Array.prototype.forEach.call(form.querySelectorAll('table[data-side]'), function (t) {
      Array.prototype.forEach.call(t.querySelectorAll('tbody tr'), function (tr) {
        var sel = tr.querySelector('select');
        if (sel && sel.value !== 'movimiento') return;
        var input = tr.querySelector('input[type="number"]');
        var c = input ? cents(input) : 0;
        if (t.getAttribute('data-side') === 'entrada') e += c; else s += c;
      });
    });
    form.querySelector('[data-total="entrada"]').textContent = fmt.format(e / 100);
    form.querySelector('[data-total="salida"]').textContent = fmt.format(s / 100);
  }
  function bindRow(tr) {
    tr.addEventListener('input', recalc);
    var btn = tr.querySelector('.quitar');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var tbody = tr.parentNode;
      if (tbody.querySelectorAll('tr').length <= 1) {
        Array.prototype.forEach.call(tr.querySelectorAll('input'), function (i) { i.value = ''; });
        tr.querySelector('select').value = 'movimiento';
      } else {
        tbody.removeChild(tr);
      }
      recalc();
    });
  }
  Array.prototype.forEach.call(form.querySelectorAll('tbody tr'), bindRow);
  Array.prototype.forEach.call(form.querySelectorAll('[data-add]'), function (btn) {
    btn.addEventListener('click', function () {
      var tbody = form.querySelector('table[data-side="' + btn.getAttribute('data-add') + '"] tbody');
      var template = tbody.querySelector('tr').cloneNode(true);
      Array.prototype.forEach.call(template.querySelectorAll('input'), function (i) { i.value = ''; });
      template.querySelector('select').value = 'movimiento';
      tbody.appendChild(template);
      bindRow(template);
      var first = template.querySelector('input[type="text"]');
      if (first) first.focus();
      recalc();
    });
  });
  recalc();
})();
</script>`;

  return render(
    c,
    'Movimientos de caja',
    `<div class="card">
      ${cabecera}
      ${formHtml}
    </div>
    <p class="muted" style="margin-top:1rem"><a href="/operativa/caja?fecha=${fechaInput}">← Volver al resumen</a></p>
    ${movScript}`,
    { notice: aviso(c, 'Movimientos guardados.') },
  );
});

operativaRoutes.post('/operativa/caja/movimientos', async (c) => {
  const db = dbOf(c);
  const body = await c.req.parseBody({ all: true });
  const access = await resolveStore(c, db, body.tienda);
  if ('error' in access) return denied(c, access.error);
  const fecha = dayStart(str(body.fecha));
  if (!fecha) {
    return fail(
      c,
      'Movimientos de caja',
      'Ingresá una fecha válida (AAAA-MM-DD).',
      '/operativa/caja/movimientos',
    );
  }
  const back = `/operativa/caja/movimientos?fecha=${dateInput(fecha)}`;

  const lados: Array<{ side: CajaSide; detalles: string[]; importes: string[]; tipos: string[]; sorts: string[] }> = [
    { side: 'entrada', detalles: asList(body.entrada_d), importes: asList(body.entrada_i), tipos: asList(body.entrada_t), sorts: asList(body.entrada_s) },
    { side: 'salida', detalles: asList(body.salida_d), importes: asList(body.salida_i), tipos: asList(body.salida_t), sorts: asList(body.salida_s) },
  ];

  const filas: Array<{ side: CajaSide; detail: string; amountCents: number; kind: CajaKind; sort: number }> = [];
  for (const lado of lados) {
    const n = Math.max(lado.detalles.length, lado.importes.length, lado.tipos.length, lado.sorts.length);
    if (n > CAJA_MAX_FILAS) {
      return fail(
        c,
        'Movimientos de caja',
        `Cada columna admite hasta ${CAJA_MAX_FILAS} filas.`,
        back,
      );
    }
    for (let i = 0; i < n; i += 1) {
      const detalle = (lado.detalles[i] ?? '').trim();
      const importe = (lado.importes[i] ?? '').trim();
      const tipo = (lado.tipos[i] ?? 'movimiento') as CajaKind;
      // sort: si el hidden viene vacío (fila clonada con "+ Agregar fila"), usamos el índice
      const parsedSort = parseInt(lado.sorts[i] ?? '', 10);
      const sort = Number.isFinite(parsedSort) ? parsedSort : i;
      if (!detalle && !importe) continue;
      if (!detalle) {
        return fail(
          c,
          'Movimientos de caja',
          'Ingresá el detalle de cada fila que tenga importe.',
          back,
        );
      }
      if (detalle.length > 80) {
        return fail(
          c,
          'Movimientos de caja',
          'El detalle de cada fila tiene hasta 80 caracteres.',
          back,
        );
      }
      if (!importe) {
        return fail(
          c,
          'Movimientos de caja',
          `Ingresá el importe de "${detalle}".`,
          back,
        );
      }
      const cents = centsFrom(importe);
      if (cents === null) {
        return fail(
          c,
          'Movimientos de caja',
          `El importe de "${detalle}" no es un monto válido en pesos.`,
          back,
        );
      }
      if (!['movimiento', 'banco', 'referencia'].includes(tipo)) {
        return fail(
          c,
          'Movimientos de caja',
          `Tipo "${tipo}" inválido.`,
          back,
        );
      }
      filas.push({ side: lado.side, detail: detalle, amountCents: cents, kind: tipo, sort });
    }
  }

  await db
    .delete(cashLines)
    .where(
      and(
        eq(cashLines.storeId, access.storeId),
        eq(cashLines.reportDate, fecha),
      ),
    );
  if (filas.length > 0) {
    await db.insert(cashLines).values(
      filas.map(f => ({
        storeId: access.storeId,
        reportDate: fecha,
        side: f.side,
        kind: f.kind,
        sort: f.sort,
        detail: f.detail,
        amountCents: f.amountCents,
      })),
    );
  }
  return c.redirect(`${back}&aviso=1`);
});

operativaRoutes.get('/operativa/sorteo', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  const rows = await db
    .select()
    .from(raffleCoupons)
    .where(eq(raffleCoupons.storeId, access.storeId))
    .orderBy(desc(raffleCoupons.issuedAt), desc(raffleCoupons.id))
    .limit(100);

  const bodyRows = rows
    .map(
      (r) => `<tr>
        <td style="${TD}"><strong>${escapeHtml(r.code)}</strong></td>
        <td style="${TD}">${escapeHtml(r.holderName)}</td>
        <td style="${TD}">${escapeHtml(r.holderDni ?? '—')}</td>
        <td style="${TD}">${escapeHtml(r.holderAddress ?? '—')}</td>
        <td style="${TD}">${escapeHtml(r.holderPhone ?? '—')}</td>
        <td style="${TD}">${fmtMoment(r.issuedAt)}</td>
        <td style="${TD}">${r.winning ? `<span class="pill">Ganador</span>${r.drawnAt ? ` <span class="muted">${fmtMoment(r.drawnAt)}</span>` : ''}` : '<span class="muted">Inscripto</span>'}</td>
        <td style="${TD}">
          <details style="display:inline">
            <summary style="cursor:pointer;font-size:0.85rem">Editá</summary>
            <form method="post" action="/operativa/sorteo/${r.id}/editar" style="min-width:16rem">
              <label for="sn-${r.id}">Nombre del consumidor</label>
              <input id="sn-${r.id}" name="nombre" type="text" required value="${escapeHtml(r.holderName)}">
              <label for="sdi-${r.id}">DNI</label>
              <input id="sdi-${r.id}" name="dni" type="text" value="${escapeHtml(r.holderDni ?? '')}">
              <label for="sdir-${r.id}">Dirección</label>
              <input id="sdir-${r.id}" name="direccion" type="text" value="${escapeHtml(r.holderAddress ?? '')}">
              <label for="sp-${r.id}">Teléfono</label>
              <input id="sp-${r.id}" name="telefono" type="text" value="${escapeHtml(r.holderPhone ?? '')}">
              <label for="se-${r.id}">Email</label>
              <input id="se-${r.id}" name="email" type="text" value="${escapeHtml(r.holderEmail ?? '')}">
              <label for="snotas-${r.id}">Notas</label>
              <input id="snotas-${r.id}" name="notas" type="text" value="${escapeHtml(r.notes ?? '')}">
              <button type="submit" style="${SMALL_BTN}">Guardá</button>
            </form>
          </details>
          ${r.winning ? '' : `<form method="post" action="/operativa/sorteo/${r.id}/ganador" style="display:inline">
            <button type="submit" class="secondary" style="${SMALL_BTN}">Marcar ganador</button>
          </form>`}
        </td>
      </tr>`,
    )
    .join('');

  const storesHtml = await storeOptions(db, access.storeId);
  const ganadores = rows.filter((r) => r.winning).length;

  return render(
    c,
    'Sorteo',
    `<div class="card">
      <h1>Sorteo</h1>
      <p class="muted">Cada persona que se registra en la tienda queda inscripta automáticamente con un código único. Inscriptos: ${rows.length} · Ganadores: ${ganadores}.</p>
      ${filterBar('/operativa/sorteo', '', storesHtml)}
      <table class="papel" style="margin-top:0.75rem">
        <thead><tr>
          <th style="${TH}">Código</th>
          <th style="${TH}">Titular</th>
          <th style="${TH}">DNI</th>
          <th style="${TH}">Dirección</th>
          <th style="${TH}">Teléfono</th>
          <th style="${TH}">Inscripto</th>
          <th style="${TH}">Estado</th>
          <th style="${TH}">Acciones</th>
        </tr></thead>
        <tbody>${bodyRows || `<tr><td colspan="8" style="${TD}" class="muted">${NO_DATA}</td></tr>`}</tbody>
      </table>
    </div>`,
    { notice: aviso(c, 'Sorteo actualizado.') },
  );
});

operativaRoutes.post('/operativa/sorteo/:id/ganador', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const id = idFrom(c.req.param('id'));
  if (!id) return notFound(c, 'Sorteo', '/operativa/sorteo');
  const rows = await db
    .select()
    .from(raffleCoupons)
    .where(eq(raffleCoupons.id, id))
    .limit(1);
  const row = rows[0];
  if (!row) return notFound(c, 'Sorteo', '/operativa/sorteo');
  if (!(await canManageStore(db, user, row.storeId))) {
    return denied(c, 'No tenés permiso sobre la tienda de ese cupón.');
  }
  if (row.winning) {
    return fail(
      c,
      'Sorteo',
      'Este cupón ya estaba marcado como ganador.',
      '/operativa/sorteo',
    );
  }
  await db
    .update(raffleCoupons)
    .set({ winning: true, drawnAt: new Date(), updatedAt: new Date() })
    .where(eq(raffleCoupons.id, id));
  return c.redirect('/operativa/sorteo?aviso=1');
});

operativaRoutes.post('/operativa/sorteo/:id/editar', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const id = idFrom(c.req.param('id'));
  if (!id) return notFound(c, 'Sorteo', '/operativa/sorteo');
  const rows = await db
    .select()
    .from(raffleCoupons)
    .where(eq(raffleCoupons.id, id))
    .limit(1);
  const row = rows[0];
  if (!row) return notFound(c, 'Sorteo', '/operativa/sorteo');
  if (!(await canManageStore(db, user, row.storeId))) {
    return denied(c, 'No tenés permiso sobre la tienda de ese cupón.');
  }
  const body = await c.req.parseBody();
  const nombre = str(body.nombre);
  if (nombre.length < 2) {
    return fail(
      c,
      'Sorteo',
      'Ingresá el nombre de quien recibe el cupón.',
      '/operativa/sorteo',
    );
  }
  const dni = str(body.dni);
  if (dni.length < 7) {
    return fail(
      c,
      'Sorteo',
      'Ingresá un DNI válido (mínimo 7 dígitos).',
      '/operativa/sorteo',
    );
  }
  const direccion = str(body.direccion);
  if (direccion.length < 5) {
    return fail(
      c,
      'Sorteo',
      'Ingresá la dirección del consumidor.',
      '/operativa/sorteo',
    );
  }
  const email = str(body.email);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return fail(
      c,
      'Sorteo',
      'Ingresá un email válido o dejalo vacío.',
      '/operativa/sorteo',
    );
  }
  await db
    .update(raffleCoupons)
    .set({
      holderName: nombre,
      holderDni: dni,
      holderAddress: direccion,
      holderEmail: email || null,
      holderPhone: str(body.telefono) || null,
      notes: str(body.notas) || null,
      updatedAt: new Date(),
    })
    .where(eq(raffleCoupons.id, id));
  return c.redirect('/operativa/sorteo?aviso=1');
});

operativaRoutes.get('/operativa/caja/nuevo', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  const storesHtml = await storeOptions(db, access.storeId);

  // Obtener el cierre contado del día anterior para pre-llenar la apertura
  const today = utcToday();
  const yesterday = prevDay(today);
  const prevCash = await db
    .select({ closingCountedCents: cashDays.closingCountedCents })
    .from(cashDays)
    .where(
      and(
        eq(cashDays.storeId, access.storeId),
        eq(cashDays.reportDate, yesterday),
        eq(cashDays.status, 'closed'),
      ),
    )
    .orderBy(desc(cashDays.reportDate))
    .limit(1);
  const suggestedApertura = prevCash[0]?.closingCountedCents ?? 0;

  return render(
    c,
    'Nueva caja',
    `<div class="card">
      <h1>Apertura de caja</h1>
      <form method="post" action="/operativa/caja">
        <label for="tienda">Tienda</label>
        <select id="tienda" name="tienda">${storesHtml}</select>
        <label for="fecha">Fecha del día</label>
        <input id="fecha" name="fecha" type="date" required value="${todayInput()}">
        <label for="apertura">Efectivo de apertura (pesos)</label>
        <input id="apertura" name="apertura" type="number" step="0.01" min="0" value="${(suggestedApertura / 100).toFixed(2)}" required>
        ${suggestedApertura > 0 ? `<p class="muted" style="font-size:0.85rem;margin-top:0.25rem">Sugerido: ${formatArs(suggestedApertura)} (cierre contado día anterior)</p>` : ''}
        <label for="notas">Notas (opcional)</label>
        <input id="notas" name="notas" type="text">
        <button type="submit">Abrí la caja</button>
      </form>
      <p><a href="/operativa/caja">Volver al listado</a></p>
    </div>`,
  );
});

operativaRoutes.post('/operativa/caja', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const body = await c.req.parseBody();
  const access = await resolveStore(c, db, body.tienda);
  if ('error' in access) return denied(c, access.error);
  const fecha = dayStart(str(body.fecha));
  if (!fecha) {
    return fail(
      c,
      'Caja diaria',
      'Ingresá una fecha válida (AAAA-MM-DD).',
      '/operativa/caja/nuevo',
    );
  }
  const apertura = centsFrom(body.apertura);
  if (apertura === null) {
    return fail(
      c,
      'Caja diaria',
      'Ingresá el efectivo de apertura (monto válido en pesos).',
      '/operativa/caja/nuevo',
    );
  }
  const dup = await db
    .select({ id: cashDays.id })
    .from(cashDays)
    .where(
      and(eq(cashDays.storeId, access.storeId), eq(cashDays.reportDate, fecha)),
    )
    .limit(1);
  if (dup[0]) {
    return fail(
      c,
      'Caja diaria',
      'Ya hay una caja cargada para esa tienda y fecha.',
      '/operativa/caja/nuevo',
    );
  }
  const notas = str(body.notas);
  await db.insert(cashDays).values({
    storeId: access.storeId,
    reportDate: fecha,
    openingCents: apertura,
    openingManual: true,
    status: 'open',
    openedBy: user.id,
    notes: notas || null,
  });
  return c.redirect('/operativa/caja?aviso=1');
});

operativaRoutes.post('/operativa/caja/:id/cerrar', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const id = idFrom(c.req.param('id'));
  if (!id) return notFound(c, 'Caja diaria', '/operativa/caja');
  const rows = await db
    .select()
    .from(cashDays)
    .where(eq(cashDays.id, id))
    .limit(1);
  const row = rows[0];
  if (!row) return notFound(c, 'Caja diaria', '/operativa/caja');
  if (!(await canManageStore(db, user, row.storeId))) {
    return denied(c, 'No tenés permiso sobre la tienda de esa caja.');
  }
  if (row.status === 'closed') {
    return fail(
      c,
      'Caja diaria',
      'Esta caja ya estaba cerrada.',
      '/operativa/caja',
    );
  }
  const body = await c.req.parseBody();
  const declarado = centsFrom(body.declarado);
  if (declarado === null) {
    return fail(
      c,
      'Caja diaria',
      'Ingresá el efectivo declarado (monto válido en pesos).',
      '/operativa/caja',
    );
  }
  const contado = centsFrom(body.contado);
  if (contado === null) {
    return fail(
      c,
      'Caja diaria',
      'Ingresá el efectivo contado (monto válido en pesos).',
      '/operativa/caja',
    );
  }
  const notas = str(body.notas);
  await db
    .update(cashDays)
    .set({
      status: 'closed',
      closingDeclaredCents: declarado,
      closingCountedCents: contado,
      differenceCents: contado - declarado,
      closedBy: user.id,
      closedAt: new Date(),
      ...(notas ? { notes: notas } : {}),
    })
    .where(eq(cashDays.id, id));
  return c.redirect(
    `/operativa/caja?fecha=${dateInput(row.reportDate)}&aviso=1`,
  );
});

operativaRoutes.get('/operativa/ventas', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  const fecha = str(c.req.query('fecha'));
  const day = fecha ? dayStart(fecha) : null;
  if (fecha && !day) {
    return fail(
      c,
      'Resumen de ventas',
      'Ingresá una fecha válida.',
      '/operativa/ventas',
    );
  }
  const rows = await db
    .select()
    .from(salesSummaries)
    .where(
      and(
        eq(salesSummaries.storeId, access.storeId),
        ...(day
          ? [
              gte(salesSummaries.reportDate, day),
              lt(salesSummaries.reportDate, nextDay(day)),
            ]
          : []),
      ),
    )
    .orderBy(desc(salesSummaries.reportDate), desc(salesSummaries.id))
    .limit(50);

  const bodyRows = rows
    .map(
      (r) => `<tr>
        <td style="${TD}">${fmtDay(r.reportDate)}</td>
        <td style="${TD}">${SHIFT_LABELS[r.shift]}</td>
        <td style="${TD}">${formatArs(r.cashCents)}</td>
        <td style="${TD}">${formatArs(r.cardCents)}</td>
        <td style="${TD}">${formatArs(r.transferCents)}</td>
        <td style="${TD}">${formatArs(r.creditCents)}</td>
        <td style="${TD}"><strong>${formatArs(r.totalCents)}</strong></td>
      </tr>`,
    )
    .join('');

  const storesHtml = await storeOptions(db, access.storeId);

  return render(
    c,
    'Resumen de ventas',
    `<div class="card">
      <h1>Resumen de ventas</h1>
      <p class="muted">Un registro por tienda, día y turno. El total se suma en el servidor.</p>
      ${filterBar('/operativa/ventas', fecha, storesHtml)}
      <table class="papel" style="margin-top:0.75rem">
        <thead><tr>
          <th style="${TH}">Fecha</th>
          <th style="${TH}">Turno</th>
          <th style="${TH}">Efectivo</th>
          <th style="${TH}">Tarjeta</th>
          <th style="${TH}">Transferencia</th>
          <th style="${TH}">Fiado</th>
          <th style="${TH}">Total</th>
        </tr></thead>
        <tbody>${bodyRows || `<tr><td colspan="7" style="${TD}" class="muted">${NO_DATA}</td></tr>`}</tbody>
      </table>
    </div>`,
    { notice: aviso(c, 'Resumen guardado.') },
  );
});

operativaRoutes.get('/operativa/ventas/nuevo', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  const storesHtml = await storeOptions(db, access.storeId);
  return render(
    c,
    'Nuevo resumen de ventas',
    `<div class="card">
      <h1>Resumen de ventas</h1>
      <form method="post" action="/operativa/ventas">
        <label for="tienda">Tienda</label>
        <select id="tienda" name="tienda">${storesHtml}</select>
        <label for="fecha">Fecha del día</label>
        <input id="fecha" name="fecha" type="date" required value="${todayInput()}">
        <label for="turno">Turno</label>
        <select id="turno" name="turno">${shiftOptions()}</select>
        <label for="efectivo">Efectivo (pesos)</label>
        <input id="efectivo" name="efectivo" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal" required>
        <label for="tarjeta">Tarjeta (pesos)</label>
        <input id="tarjeta" name="tarjeta" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal" required>
        <label for="fiado">Fiado (pesos)</label>
        <input id="fiado" name="fiado" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal" required>
        <label for="notas">Notas (opcional)</label>
        <input id="notas" name="notas" type="text">
        <button type="submit">Guardá el resumen</button>
      </form>
      <p><a href="/operativa/ventas">Volver al listado</a></p>
    </div>`,
  );
});

operativaRoutes.post('/operativa/ventas', async (c) => {
  const db = dbOf(c);
  const body = await c.req.parseBody();
  const access = await resolveStore(c, db, body.tienda);
  if ('error' in access) return denied(c, access.error);
  const fecha = dayStart(str(body.fecha));
  if (!fecha) {
    return fail(
      c,
      'Resumen de ventas',
      'Ingresá una fecha válida (AAAA-MM-DD).',
      '/operativa/ventas/nuevo',
    );
  }
  const turno = str(body.turno);
  if (!isShift(turno)) {
    return fail(
      c,
      'Resumen de ventas',
      'Elegí un turno válido.',
      '/operativa/ventas/nuevo',
    );
  }
  const efectivo = centsOr0(body.efectivo);
  const tarjeta = centsOr0(body.tarjeta);
  const transferencia = centsOr0(body.transferencia);
  const fiado = centsOr0(body.fiado);
  if (efectivo === null) {
    return fail(
      c,
      'Resumen de ventas',
      'El efectivo no es un monto válido en pesos.',
      '/operativa/ventas/nuevo',
    );
  }
  if (tarjeta === null) {
    return fail(
      c,
      'Resumen de ventas',
      'La tarjeta no es un monto válido en pesos.',
      '/operativa/ventas/nuevo',
    );
  }
  if (transferencia === null) {
    return fail(
      c,
      'Resumen de ventas',
      'La transferencia no es un monto válido en pesos.',
      '/operativa/ventas/nuevo',
    );
  }
  if (fiado === null) {
    return fail(
      c,
      'Resumen de ventas',
      'El fiado no es un monto válido en pesos.',
      '/operativa/ventas/nuevo',
    );
  }
  const dup = await db
    .select({ id: salesSummaries.id })
    .from(salesSummaries)
    .where(
      and(
        eq(salesSummaries.storeId, access.storeId),
        eq(salesSummaries.reportDate, fecha),
        eq(salesSummaries.shift, turno),
      ),
    )
    .limit(1);
  if (dup[0]) {
    return fail(
      c,
      'Resumen de ventas',
      'Ya hay un resumen para esa fecha y turno en esta tienda.',
      '/operativa/ventas/nuevo',
    );
  }
  await db.insert(salesSummaries).values({
    storeId: access.storeId,
    reportDate: fecha,
    shift: turno,
    cashCents: efectivo,
    cardCents: tarjeta,
    transferCents: transferencia,
    creditCents: fiado,
    totalCents: efectivo + tarjeta + transferencia + fiado,
    notes: str(body.notas) || null,
  });
  return c.redirect('/operativa/ventas?aviso=1');
});

operativaRoutes.post('/operativa/ventas/:id/editar', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const id = idFrom(c.req.param('id'));
  if (!id) return notFound(c, 'Resumen de ventas', '/operativa/ventas');
  const rows = await db
    .select()
    .from(salesSummaries)
    .where(eq(salesSummaries.id, id))
    .limit(1);
  const row = rows[0];
  if (!row) return notFound(c, 'Resumen de ventas', '/operativa/ventas');
  if (!(await canManageStore(db, user, row.storeId))) {
    return denied(c, 'No tenés permiso sobre la tienda de ese resumen.');
  }
  const body = await c.req.parseBody();
  const efectivo = centsOr0(body.efectivo);
  const tarjeta = centsOr0(body.tarjeta);
  const transferencia = centsOr0(body.transferencia);
  const fiado = centsOr0(body.fiado);
  if (efectivo === null) {
    return fail(
      c,
      'Resumen de ventas',
      'El efectivo no es un monto válido en pesos.',
      '/operativa/ventas',
    );
  }
  if (tarjeta === null) {
    return fail(
      c,
      'Resumen de ventas',
      'La tarjeta no es un monto válido en pesos.',
      '/operativa/ventas',
    );
  }
  if (transferencia === null) {
    return fail(
      c,
      'Resumen de ventas',
      'La transferencia no es un monto válido en pesos.',
      '/operativa/ventas',
    );
  }
  if (fiado === null) {
    return fail(
      c,
      'Resumen de ventas',
      'El fiado no es un monto válido en pesos.',
      '/operativa/ventas',
    );
  }
  await db
    .update(salesSummaries)
    .set({
      cashCents: efectivo,
      cardCents: tarjeta,
      transferCents: transferencia,
      creditCents: fiado,
      totalCents: efectivo + tarjeta + transferencia + fiado,
      notes: str(body.notas) || null,
      updatedAt: new Date(),
    })
    .where(eq(salesSummaries.id, id));
  return c.redirect('/operativa/ventas?aviso=1');
});

operativaRoutes.get('/operativa/actividades', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  const fecha = str(c.req.query('fecha'));
  const day = fecha ? dayStart(fecha) : null;
  if (fecha && !day) {
    return fail(
      c,
      'Actividades diarias',
      'Ingresá una fecha válida.',
      '/operativa/actividades',
    );
  }
  const rows = await db
    .select()
    .from(dailyActivities)
    .where(
      and(
        eq(dailyActivities.storeId, access.storeId),
        ...(day
          ? [
              gte(dailyActivities.reportDate, day),
              lt(dailyActivities.reportDate, nextDay(day)),
            ]
          : []),
      ),
    )
    .orderBy(desc(dailyActivities.reportDate), desc(dailyActivities.id))
    .limit(50);

  const bodyRows = rows
    .map(
      (r) => `<tr>
        <td style="${TD}">${fmtDay(r.reportDate)}</td>
        <td style="${TD}">${SHIFT_LABELS[r.shift]}</td>
        <td style="${TD}">${r.gncOpening} m³</td>
        <td style="${TD}">${r.gncClosing} m³</td>
        <td style="${TD}"><strong>${r.gncVolume} m³</strong></td>
        <td style="${TD}">${formatArs(r.gncSalesCents)}</td>
        <td style="${TD}">${r.pumpCheck ? 'Revisada' : 'Pendiente'}</td>
        <td style="${TD}">${r.notes ? escapeHtml(r.notes) : '—'}</td>
      </tr>`,
    )
    .join('');

  const storesHtml = await storeOptions(db, access.storeId);
  const fechaInput = dateInput(day ?? utcToday());

  return render(
    c,
    'Actividades diarias',
    `<div class="card">
      <h1>Resumen diario de actividades</h1>
      <p class="muted">Una fila por turno con la matriz de GNC. El volumen se calcula como cierre menos apertura.</p>
      ${filterBar('/operativa/actividades', fecha, storesHtml)}
      <a class="btn secondary" href="/operativa/actividades/print?fecha=${fechaInput}" target="_blank" style="${SMALL_BTN}">Imprimir</a>
      <table class="papel" style="margin-top:0.75rem">
        <thead><tr>
          <th style="${TH}">Fecha</th>
          <th style="${TH}">Turno</th>
          <th style="${TH}">Apertura GNC</th>
          <th style="${TH}">Cierre GNC</th>
          <th style="${TH}">Volumen</th>
          <th style="${TH}">Ventas GNC</th>
          <th style="${TH}">Revisión manguera</th>
          <th style="${TH}">Notas</th>
        </tr></thead>
        <tbody>${bodyRows || `<tr><td colspan="8" style="${TD}" class="muted">${NO_DATA}</td></tr>`}</tbody>
      </table>
    </div>`,
    { notice: aviso(c, 'Actividad guardada.') },
  );
});

operativaRoutes.get('/operativa/actividades/nuevo', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  const storesHtml = await storeOptions(db, access.storeId);
  return render(
    c,
    'Nueva actividad',
    `<div class="card">
      <h1>Resumen diario de actividades</h1>
      <form method="post" action="/operativa/actividades">
        <label for="tienda">Tienda</label>
        <select id="tienda" name="tienda">${storesHtml}</select>
        <label for="fecha">Fecha del día</label>
        <input id="fecha" name="fecha" type="date" required value="${todayInput()}">
        <label for="turno">Turno</label>
        <select id="turno" name="turno">${shiftOptions()}</select>
        <label for="gnc_apertura">GNC apertura (m³)</label>
        <input id="gnc_apertura" name="gnc_apertura" type="number" step="1" min="0" value="" placeholder="0" inputmode="decimal" required>
        <label for="gnc_cierre">GNC cierre (m³)</label>
        <input id="gnc_cierre" name="gnc_cierre" type="number" step="1" min="0" value="" placeholder="0" inputmode="decimal" required>
        <label for="gnc_ventas">Ventas de GNC (pesos)</label>
        <input id="gnc_ventas" name="gnc_ventas" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal" required>
        <label style="display:flex;gap:0.5rem;align-items:center;font-weight:400">
          <input type="checkbox" name="revision" value="on" style="width:auto"> Revisión de mangueras hecha
        </label>
        <label for="notas">Notas (opcional)</label>
        <input id="notas" name="notas" type="text">
        <button type="submit">Guardá la actividad</button>
      </form>
      <p><a href="/operativa/actividades">Volver al listado</a></p>
    </div>`,
  );
});

operativaRoutes.post('/operativa/actividades', async (c) => {
  const db = dbOf(c);
  const body = await c.req.parseBody();
  const access = await resolveStore(c, db, body.tienda);
  if ('error' in access) return denied(c, access.error);
  const fecha = dayStart(str(body.fecha));
  if (!fecha) {
    return fail(
      c,
      'Actividades diarias',
      'Ingresá una fecha válida (AAAA-MM-DD).',
      '/operativa/actividades/nuevo',
    );
  }
  const turno = str(body.turno);
  if (!isShift(turno)) {
    return fail(
      c,
      'Actividades diarias',
      'Elegí un turno válido.',
      '/operativa/actividades/nuevo',
    );
  }
  const apertura = qtyFrom(body.gnc_apertura);
  if (apertura === null) {
    return fail(
      c,
      'Actividades diarias',
      'La apertura de GNC no es un número válido en m³.',
      '/operativa/actividades/nuevo',
    );
  }
  const cierre = qtyFrom(body.gnc_cierre);
  if (cierre === null) {
    return fail(
      c,
      'Actividades diarias',
      'El cierre de GNC no es un número válido en m³.',
      '/operativa/actividades/nuevo',
    );
  }
  if (cierre < apertura) {
    return fail(
      c,
      'Actividades diarias',
      'El cierre de GNC no puede ser menor que la apertura.',
      '/operativa/actividades/nuevo',
    );
  }
  const ventas = centsOr0(body.gnc_ventas);
  if (ventas === null) {
    return fail(
      c,
      'Actividades diarias',
      'Las ventas de GNC no son un monto válido en pesos.',
      '/operativa/actividades/nuevo',
    );
  }
  const dup = await db
    .select({ id: dailyActivities.id })
    .from(dailyActivities)
    .where(
      and(
        eq(dailyActivities.storeId, access.storeId),
        eq(dailyActivities.reportDate, fecha),
        eq(dailyActivities.shift, turno),
      ),
    )
    .limit(1);
  if (dup[0]) {
    return fail(
      c,
      'Actividades diarias',
      'Ya hay una actividad cargada para esa fecha y turno en esta tienda.',
      '/operativa/actividades/nuevo',
    );
  }
  const revision = str(body.revision);
  await db.insert(dailyActivities).values({
    storeId: access.storeId,
    reportDate: fecha,
    shift: turno,
    gncOpening: apertura,
    gncClosing: cierre,
    gncVolume: cierre - apertura,
    gncSalesCents: ventas,
    pumpCheck: revision === 'on' || revision === '1',
    notes: str(body.notas) || null,
  });
  return c.redirect('/operativa/actividades?aviso=1');
});

operativaRoutes.get('/operativa/resumen-diario', requireRole('admin'), async (c) => {
  const db = dbOf(c);
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  const fecha = str(c.req.query('fecha'));
  const day = fecha ? dayStart(fecha) : null;
  if (fecha && !day) {
    return fail(
      c,
      'Resumen diario de actividades',
      'Ingresá una fecha válida.',
      '/operativa/resumen-diario',
    );
  }
  const selected = day ?? utcToday();
  const fechaInput = dateInput(selected);

  // Get all data for the day
  const [activities, shiftReportsData, cash] = await Promise.all([
    db
      .select()
      .from(dailyActivities)
      .where(
        and(
          eq(dailyActivities.storeId, access.storeId),
          gte(dailyActivities.reportDate, selected),
          lt(dailyActivities.reportDate, nextDay(selected)),
        ),
      )
      .orderBy(asc(dailyActivities.shift)),
    db
      .select()
      .from(shiftReports)
      .where(
        and(
          eq(shiftReports.storeId, access.storeId),
          gte(shiftReports.reportDate, selected),
          lt(shiftReports.reportDate, nextDay(selected)),
        ),
      )
      .orderBy(asc(shiftReports.shift)),
    db
      .select()
      .from(cashDays)
      .where(
        and(
          eq(cashDays.storeId, access.storeId),
          gte(cashDays.reportDate, selected),
          lt(cashDays.reportDate, nextDay(selected)),
        ),
      )
      .limit(1),
  ]);

  // Organize by shift
  const shifts = ['morning', 'evening', 'night'] as const;
  const shiftLabels: Record<string, string> = {
    morning: 'Mañana',
    evening: 'Tarde',
    night: 'Noche',
  };

  // Resumen diario guardado: observaciones + facturación manual del admin
  const existingSummary = await db
    .select()
    .from(dailyActivitySummary)
    .where(
      and(
        eq(dailyActivitySummary.storeId, access.storeId),
        eq(dailyActivitySummary.reportDate, selected),
      ),
    )
    .limit(1);
  const summary = existingSummary[0];
  const observaciones = summary?.observaciones ?? '';

  // Build summary rows for each shift
  const summaryRows = shifts.map(shift => {
    const act = activities.find(a => a.shift === shift);
    const sr = shiftReportsData.find(s => s.shift === shift);

    // Ingreso GNC = puente de medición (entrante - saliente) — dato real del medidor
    const gncIngreso = sr ? sr.puenteEntrante - sr.puenteSaliente : 0;
    const gncVentasM3 = act?.gncVolume ?? 0;
    // Mermas/Excedencias = Ingreso - Venta (diferencia entre medidor y mangueras)
    const gncMermasExcedencias = gncIngreso - gncVentasM3;
    const gncPorcentaje = gncIngreso > 0 ? ((gncMermasExcedencias / gncIngreso) * 100) : 0;
    const gncPrecioUnitario = act?.gncSalesCents && gncVentasM3 > 0 
      ? Math.round(act.gncSalesCents / gncVentasM3) 
      : 0;
    const gncImporteTotal = act?.gncSalesCents ?? 0;
    // Planilla: Imp. ventas lubricantes y varios = rubro de la rendición del turno
    const lubricantesVariosImporte =
      (sr?.lubricantesSalesCents ?? 0) + (sr?.variosSalesCents ?? 0);
    // Planilla: Facturado total playeros = GNC + lubricantes y varios
    const facturadoPlayeros = gncImporteTotal + lubricantesVariosImporte;
    // Total recaudación = facturado playeros (sin facturación servicios/mini mercado)
    const totalRecaudacion = facturadoPlayeros;

    return {
      shift,
      label: shiftLabels[shift],
      gncIngreso,
      gncMermasExcedencias,
      gncPorcentaje,
      gncVentasM3,
      gncPrecioUnitario,
      gncImporteTotal,
      lubricantesVariosImporte,
      facturadoPlayeros,
      totalRecaudacion,
    };
  });

  // Columna TOTALES: suma de los turnos del día
  const totals = summaryRows.reduce(
    (acc, r) => ({
      gncIngreso: acc.gncIngreso + r.gncIngreso,
      gncMermasExcedencias: acc.gncMermasExcedencias + r.gncMermasExcedencias,
      gncVentasM3: acc.gncVentasM3 + r.gncVentasM3,
      gncImporteTotal: acc.gncImporteTotal + r.gncImporteTotal,
      lubricantesVariosImporte: acc.lubricantesVariosImporte + r.lubricantesVariosImporte,
      facturadoPlayeros: acc.facturadoPlayeros + r.facturadoPlayeros,
      totalRecaudacion: acc.totalRecaudacion + r.totalRecaudacion,
    }),
    {
      gncIngreso: 0,
      gncMermasExcedencias: 0,
      gncVentasM3: 0,
      gncImporteTotal: 0,
      lubricantesVariosImporte: 0,
      facturadoPlayeros: 0,
      totalRecaudacion: 0,
    },
  );
  // % Total = PROMEDIO PONDERADO por volúmenes (mermas totales / ingreso total × 100)
  const totalsPorcentaje = totals.gncIngreso > 0
    ? (totals.gncMermasExcedencias / totals.gncIngreso) * 100
    : 0;
  const totalsPrecioUnitario =
    totals.gncImporteTotal > 0 && totals.gncVentasM3 > 0
      ? Math.round(totals.gncImporteTotal / totals.gncVentasM3)
      : 0;

  const storesHtml = await storeOptions(db, access.storeId);

  return render(
    c,
    'Resumen diario de actividades',
    `<div class="card">
      <h1>Resumen diario de actividades</h1>
      <form method="get" action="/operativa/resumen-diario" class="row" style="gap:0.5rem;align-items:center">
        <input type="date" name="fecha" value="${fechaInput}" style="width:auto;margin-top:0" aria-label="Fecha">
        <select name="tienda" style="width:auto;margin-top:0" aria-label="Tienda">${storesHtml}</select>
        <button type="submit" style="${SMALL_BTN}">Mostrá</button>
        <a class="btn secondary" href="/operativa/actividades/print?fecha=${fechaInput}" target="_blank" style="${SMALL_BTN}">Imprimir</a>
      </form>
      <p class="muted" style="margin-top:0.5rem">Fecha: <strong>${fmtDay(selected)}</strong></p>
      
      <form method="post" action="/operativa/resumen-diario/facturacion">
        <input type="hidden" name="fecha" value="${fechaInput}">
        <div style="overflow-x:auto">
        <table class="papel" style="margin-top:0.75rem;font-size:0.8rem">
          <thead>
            <tr>
              <th style="${TH}" rowspan="2">Detalle</th>
              ${summaryRows.map(r => `<th style="${TH}" colspan="2">${r.label}</th>`).join('')}
              <th style="${TH}" colspan="2">TOTALES</th>
            </tr>
            <tr>
              ${summaryRows.map(() => `<th style="${TH}">m³</th><th style="${TH}">$</th>`).join('')}
              <th style="${TH}">m³</th><th style="${TH}">$</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td style="${TD}"><strong>Ingreso GNC (m³)</strong></td>
              ${summaryRows.map(r => `<td style="${TD_NUM}">${r.gncIngreso}</td><td></td>`).join('')}
              <td style="${TD_NUM}">${totals.gncIngreso}</td><td></td>
            </tr>
            <tr>
              <td style="${TD}"><strong>Mermas/Excedencias (m³)</strong></td>
              ${summaryRows.map(r => `<td style="${TD_NUM}">${r.gncMermasExcedencias >= 0 ? '+' : ''}${r.gncMermasExcedencias}</td><td></td>`).join('')}
              <td style="${TD_NUM}">${totals.gncMermasExcedencias >= 0 ? '+' : ''}${totals.gncMermasExcedencias}</td><td></td>
            </tr>
            <tr>
              <td style="${TD}"><strong>% Mermas/Excedencias</strong></td>
              ${summaryRows.map(r => `<td style="${TD_NUM}">${r.gncPorcentaje.toFixed(2)}%</td><td></td>`).join('')}
              <td style="${TD_NUM}">${totalsPorcentaje.toFixed(2)}%</td><td></td>
            </tr>
            <tr>
              <td style="${TD}"><strong>Ventas GNC (m³)</strong></td>
              ${summaryRows.map(r => `<td style="${TD_NUM}">${r.gncVentasM3}</td><td></td>`).join('')}
              <td style="${TD_NUM}">${totals.gncVentasM3}</td><td></td>
            </tr>
            <tr>
              <td style="${TD}"><strong>Precio unitario GNC ($/m³)</strong></td>
              ${summaryRows.map(r => `<td></td><td style="${TD_NUM}">${formatArs(r.gncPrecioUnitario)}</td>`).join('')}
              <td></td><td style="${TD_NUM}">${formatArs(totalsPrecioUnitario)}</td>
            </tr>
            <tr>
              <td style="${TD}"><strong>Importe total GNC</strong></td>
              ${summaryRows.map(r => `<td></td><td style="${TD_NUM}"><strong>${formatArs(r.gncImporteTotal)}</strong></td>`).join('')}
              <td></td><td style="${TD_NUM}"><strong>${formatArs(totals.gncImporteTotal)}</strong></td>
            </tr>
            <tr>
              <td style="${TD}"><strong>Importe lubricantes y varios</strong></td>
              ${summaryRows.map(r => `<td></td><td style="${TD_NUM}"><strong>${formatArs(r.lubricantesVariosImporte)}</strong></td>`).join('')}
              <td></td><td style="${TD_NUM}"><strong>${formatArs(totals.lubricantesVariosImporte)}</strong></td>
            </tr>
            <tr>
              <td style="${TD}"><strong>Facturado playeros</strong></td>
              ${summaryRows.map(r => `<td></td><td style="${TD_NUM}">${formatArs(r.facturadoPlayeros)}</td>`).join('')}
              <td></td><td style="${TD_NUM}">${formatArs(totals.facturadoPlayeros)}</td>
            </tr>
            <tr style="background:var(--paper-head)">
              <td style="${TD}"><strong>TOTAL RECAUDACIÓN</strong></td>
              ${summaryRows.map(r => `<td></td><td style="${TD_NUM}"><strong>${formatArs(r.totalRecaudacion)}</strong></td>`).join('')}
              <td></td><td style="${TD_NUM}"><strong>${formatArs(totals.totalRecaudacion)}</strong></td>
            </tr>
          </tbody>
        </table>
        </div>
      
      <div class="seccion-papel" style="margin-top:1rem">
        <h2>Observaciones</h2>
        <form method="post" action="/operativa/resumen-diario/observaciones">
          <input type="hidden" name="fecha" value="${fechaInput}">
          <textarea name="observaciones" rows="4" style="width:100%;font-family:inherit;padding:0.5rem">${escapeHtml(observaciones)}</textarea>
          <button type="submit" style="margin-top:0.5rem">Guardar observaciones</button>
        </form>
      </div>
      
      ${cash[0] ? `
      <div class="seccion-papel" style="margin-top:1rem">
        <h2>Depósito bancario</h2>
        <p class="muted">Importe total depositado: <strong>${formatArs(cash[0].closingCountedCents ?? 0)}</strong></p>
        <p class="muted">Recibo: ${cash[0].notes ?? '—'}</p>
        <p class="muted">Fecha depósito: ${cash[0].closedAt ? fmtDay(new Date(cash[0].closedAt)) : '—'}</p>
        <p class="muted">Responsable: ${cash[0].closedBy ? 'ID: ' + cash[0].closedBy : '—'}</p>
      </div>
      ` : ''}
    </div>`,
    { notice: aviso(c, 'Resumen diario guardado.') },
  );
});

operativaRoutes.post('/operativa/resumen-diario/observaciones', requireRole('admin'), async (c) => {
  const db = dbOf(c);
  const body = await c.req.parseBody();
  const access = await resolveStore(c, db, body.tienda);
  if ('error' in access) return denied(c, access.error);
  const fecha = dayStart(str(body.fecha));
  if (!fecha) {
    return fail(c, 'Resumen diario', 'Fecha inválida', '/operativa/resumen-diario');
  }
  const existing = await db
    .select()
    .from(dailyActivitySummary)
    .where(
      and(
        eq(dailyActivitySummary.storeId, access.storeId),
        eq(dailyActivitySummary.reportDate, fecha),
      ),
    )
    .limit(1);
  const observaciones = str(body.observaciones);
  if (existing[0]) {
    await db
      .update(dailyActivitySummary)
      .set({ observaciones, updatedAt: new Date() })
      .where(eq(dailyActivitySummary.id, existing[0].id));
  } else {
    await db.insert(dailyActivitySummary).values({
      storeId: access.storeId,
      reportDate: fecha,
      observaciones,
    });
  }
  return c.redirect(`/operativa/resumen-diario?fecha=${dateInput(fecha)}&aviso=1`);
});

operativaRoutes.post('/operativa/resumen-diario/facturacion', requireRole('admin'), async (c) => {
  const db = dbOf(c);
  const body = await c.req.parseBody();
  const access = await resolveStore(c, db, body.tienda);
  if ('error' in access) return denied(c, access.error);
  const fecha = dayStart(str(body.fecha));
  if (!fecha) {
    return fail(c, 'Resumen diario', 'Fecha inválida', '/operativa/resumen-diario');
  }
  const campos = [
    'servicios_morning',
    'mini_morning',
    'servicios_evening',
    'mini_evening',
    'servicios_night',
    'mini_night',
  ];
  const importes: Record<string, number> = {};
  for (const campo of campos) {
    const valor = centsOr0(body[campo]);
    if (valor === null) {
      return fail(
        c,
        'Resumen diario',
        'Los importes de facturación deben ser números válidos en pesos.',
        '/operativa/resumen-diario',
      );
    }
    importes[campo] = valor;
  }
  const updates = {
    mananaFacturacionServicios: importes.servicios_morning,
    mananaFacturacionMiniMercado: importes.mini_morning,
    tardeFacturacionServicios: importes.servicios_evening,
    tardeFacturacionMiniMercado: importes.mini_evening,
    nocheFacturacionServicios: importes.servicios_night,
    nocheFacturacionMiniMercado: importes.mini_night,
    updatedAt: new Date(),
  };
  const existing = await db
    .select({ id: dailyActivitySummary.id })
    .from(dailyActivitySummary)
    .where(
      and(
        eq(dailyActivitySummary.storeId, access.storeId),
        eq(dailyActivitySummary.reportDate, fecha),
      ),
    )
    .limit(1);
  if (existing[0]) {
    await db
      .update(dailyActivitySummary)
      .set(updates)
      .where(eq(dailyActivitySummary.id, existing[0].id));
  } else {
    await db.insert(dailyActivitySummary).values({
      storeId: access.storeId,
      reportDate: fecha,
      ...updates,
    });
  }
  return c.redirect(`/operativa/resumen-diario?fecha=${dateInput(fecha)}&aviso=1`);
});

// ==================== PDF PRINT ENDPOINTS ====================

// Helper: format currency
function formatArsPdf(cents: number): string {
  const c = Number.isFinite(cents) ? cents : 0;
  return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS' }).format(c / 100);
}

// Helper: format number with thousands separator
function formatNumPdf(n: number): string {
  const v = Number.isFinite(n) ? n : 0;
  return new Intl.NumberFormat('es-AR').format(v);
}

// ==================== PDF SHARED CONSTANTS ====================

const PDF_SHIFTS = ['morning', 'evening', 'night'] as const;
const PDF_SHIFT_LABELS: Record<string, string> = { morning: 'Mañana', evening: 'Tarde', night: 'Noche' };

// ==================== PDF HELPER FUNCTIONS ====================

// Base table cell style for bold variants
const baseTableCellStyle = { fontSize: 8, color: '#111111' };
const boldTableCellStyle = { ...baseTableCellStyle, bold: true };

function buildActivitiesTable(activities: any[], shiftReportsData: any[], shifts: string[] = [...PDF_SHIFTS], shiftLabels: Record<string, string> = PDF_SHIFT_LABELS): any {
  const rows: any[][] = [
    [
      { text: 'Turno', style: 'tableHeader' },
      { text: 'Apertura GNC (m³)', style: 'tableHeader' },
      { text: 'Cierre GNC (m³)', style: 'tableHeader' },
      { text: 'Volumen (m³)', style: 'tableHeader' },
      { text: 'Ventas GNC ($)', style: 'tableHeader' },
      { text: 'Revisión manguera', style: 'tableHeader' },
      { text: 'Notas', style: 'tableHeader' },
    ],
  ];

  for (const shift of shifts) {
    const act = activities.find((a) => a.shift === shift);
    const sr = shiftReportsData.find((s) => s.shift === shift);
    const revisado = act?.pumpCheck ? 'Sí' : 'No';
    const gncVolumen = act?.gncVolume ?? sr?.gncQty ?? 0;
    const gncVentas = sr?.gncSalesCents ?? 0;
    const notas = act?.notes ?? '';
    rows.push([
      { text: shiftLabels[shift], style: 'tableCell' },
      { text: formatNumPdf(act?.gncOpening ?? 0), style: 'tableCell' },
      { text: formatNumPdf(act?.gncClosing ?? 0), style: 'tableCell' },
      { text: formatNumPdf(gncVolumen), style: 'tableCell' },
      { text: formatArsPdf(gncVentas), style: 'tableCell' },
      { text: revisado, style: 'tableCell' },
      { text: notas, style: 'tableCell' },
    ]);
  }

  // Add totals row
  const totalGncIngreso = activities.reduce((sum, a) => sum + (a.gncOpening ?? 0), 0);
  const totalGncCierre = activities.reduce((sum, a) => sum + (a.gncClosing ?? 0), 0);
  const totalGncVolumen = activities.reduce((sum, a) => sum + (a.gncVolume ?? 0), 0);
  const totalGncVentas = shiftReportsData.reduce((sum, s) => sum + (s.gncSalesCents ?? 0), 0);

  rows.push([
    { text: 'TOTAL', style: boldTableCellStyle },
    { text: formatNumPdf(totalGncIngreso), style: boldTableCellStyle },
    { text: formatNumPdf(totalGncCierre), style: boldTableCellStyle },
    { text: formatNumPdf(totalGncVolumen), style: boldTableCellStyle },
    { text: formatArsPdf(totalGncVentas), style: boldTableCellStyle },
    { text: '', style: baseTableCellStyle },
    { text: '', style: baseTableCellStyle },
  ]);

  return {
    layout: 'lightHorizontalLines',
    table: {
      headerRows: 1,
      widths: ['auto', 'auto', 'auto', 'auto', 'auto', 'auto', '*'],
      body: rows,
    },
  };
}

function buildFacturacionTable(summary: any, shifts: string[] = [...PDF_SHIFTS]): any {
  if (!summary) {
    return { text: 'Sin datos de facturación manual', style: 'tableCell', margin: [0, 5, 0, 0] };
  }

  const rows: any[][] = [
    [
      { text: 'Turno', style: 'tableHeader' },
      { text: 'Servicios ($)', style: 'tableHeader' },
      { text: 'MiniMercado ($)', style: 'tableHeader' },
      { text: 'Total ($)', style: 'tableHeader' },
    ],
  ];

  let totalServicios = 0;
  let totalMini = 0;

  for (const shift of shifts) {
    const p = PDF_SHIFT_LABELS[shift];
    const serv = summary[`${p}FacturacionServicios`] ?? 0;
    const mini = summary[`${p}FacturacionMiniMercado`] ?? 0;
    const total = serv + mini;
    totalServicios += serv;
    totalMini += mini;
    rows.push([
      { text: PDF_SHIFT_LABELS[shift], style: 'tableCell' },
      { text: formatArsPdf(serv), style: 'tableCell' },
      { text: formatArsPdf(mini), style: 'tableCell' },
      { text: formatArsPdf(total), style: 'tableCell' },
    ]);
  }

  rows.push([
    { text: 'TOTAL', style: boldTableCellStyle },
    { text: formatArsPdf(totalServicios), style: boldTableCellStyle },
    { text: formatArsPdf(totalMini), style: boldTableCellStyle },
    { text: formatArsPdf(totalServicios + totalMini), style: boldTableCellStyle },
  ]);

  return {
    layout: 'lightHorizontalLines',
    table: {
      headerRows: 1,
      widths: ['auto', 'auto', 'auto', 'auto'],
      body: rows,
    },
  };
}

function buildCajaTable(cashDay: any, shiftReportsData: any[], shifts: string[] = [...PDF_SHIFTS]): any {
  const prevOpening = cashDay?.openingCents ?? 0;

  const turnoManana = shiftReportsData.find((t) => t.shift === 'morning');
  const turnoTarde = shiftReportsData.find((t) => t.shift === 'evening');
  const turnoNoche = shiftReportsData.find((t) => t.shift === 'night');

  const totalTurnos =
    (turnoManana?.totalSalesCents ?? 0) +
    (turnoTarde?.totalSalesCents ?? 0) +
    (turnoNoche?.totalSalesCents ?? 0);

  const rows: any[][] = [
    [
      { text: 'Concepto', style: 'tableHeader' },
      { text: 'Importe ($)', style: 'tableHeader' },
    ],
  ];

  rows.push([{ text: 'SALDO DÍA ANTERIOR', style: baseTableCellStyle }, { text: formatArsPdf(prevOpening), style: baseTableCellStyle }]);
  rows.push([{ text: 'TURNO MAÑANA', style: baseTableCellStyle }, { text: formatArsPdf(turnoManana?.totalSalesCents ?? 0), style: baseTableCellStyle }]);
  rows.push([{ text: 'TURNO TARDE', style: baseTableCellStyle }, { text: formatArsPdf(turnoTarde?.totalSalesCents ?? 0), style: baseTableCellStyle }]);
  rows.push([{ text: 'TURNO NOCHE', style: baseTableCellStyle }, { text: formatArsPdf(turnoNoche?.totalSalesCents ?? 0), style: baseTableCellStyle }]);
  rows.push([
    { text: 'TOTAL TURNOS', style: boldTableCellStyle },
    { text: formatArsPdf((turnoManana?.totalSalesCents ?? 0) + (turnoTarde?.totalSalesCents ?? 0) + (turnoNoche?.totalSalesCents ?? 0)), style: boldTableCellStyle },
  ]);

  // Add manual entries if any
  // For now, just show the structure

  return {
    layout: 'lightHorizontalLines',
    table: {
      headerRows: 1,
      widths: ['*', 'auto'],
      body: rows,
    },
  };
}

// Generate PDF for Resumen Diario de Actividades
operativaRoutes.get('/operativa/actividades/print', requireRole('admin'), async (c) => {
  const db = dbOf(c);
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  const fecha = str(c.req.query('fecha'));
  const day = fecha ? dayStart(fecha) : null;
  const selected = day ?? utcToday();
  const fechaStr = dateInput(selected);

  // Get all data for the day
  const [activities, shiftReportsData, cash, summary] = await Promise.all([
    db
      .select()
      .from(dailyActivities)
      .where(
        and(
          eq(dailyActivities.storeId, access.storeId),
          gte(dailyActivities.reportDate, selected),
          lt(dailyActivities.reportDate, nextDay(selected)),
        ),
      )
      .orderBy(asc(dailyActivities.shift)),
    db
      .select()
      .from(shiftReports)
      .where(
        and(
          eq(shiftReports.storeId, access.storeId),
          gte(shiftReports.reportDate, selected),
          lt(shiftReports.reportDate, nextDay(selected)),
        ),
      )
      .orderBy(asc(shiftReports.shift)),
    db
      .select()
      .from(cashDays)
      .where(
        and(
          eq(cashDays.storeId, access.storeId),
          gte(cashDays.reportDate, selected),
          lt(cashDays.reportDate, nextDay(selected)),
        ),
      )
      .limit(1),
    db
      .select()
      .from(dailyActivitySummary)
      .where(
        and(
          eq(dailyActivitySummary.storeId, access.storeId),
          eq(dailyActivitySummary.reportDate, selected),
        ),
      )
      .limit(1),
  ]);

  // Use shared constants
  const shifts = [...PDF_SHIFTS];
  const shiftLabels = PDF_SHIFT_LABELS;

  const existingSummary = summary[0];

  // Build PDF document definition
  const docDefinition: any = {
    pageOrientation: 'landscape',
    pageMargins: [20, 20, 20, 20],
    content: [
      {
        text: 'LESCO GNC - Resumen Diario de Actividades',
        style: 'header',
        alignment: 'center',
        margin: [0, 0, 0, 5],
      },
      {
        text: `Fecha: ${fechaStr} | Tienda: ${access.storeId}`,
        style: 'subheader',
        alignment: 'center',
        margin: [0, 0, 0, 10],
      },
      // Table: Actividades por turno
      {
        text: 'Actividades por Turno',
        style: 'sectionHeader',
        margin: [0, 10, 0, 5],
      },
      buildActivitiesTable(activities, shiftReportsData, shifts, shiftLabels),
      { text: '', margin: [0, 10, 0, 0] }, // spacer
      
      // Table: Recaudación / Caja
      {
        text: 'Resumen de Caja',
        style: 'sectionHeader',
        margin: [0, 10, 0, 5],
      },
      buildCajaTable(cash[0], shiftReportsData, shifts),
      { text: '', margin: [0, 10, 0, 0] }, // spacer
      // Observaciones
      ...(existingSummary?.observaciones
        ? [
            { text: '', margin: [0, 10, 0, 0] },
            {
              text: `Observaciones: ${existingSummary.observaciones}`,
              style: 'observaciones',
              margin: [0, 5, 0, 0],
            },
          ]
        : []),
    ],
    styles: {
      header: { fontSize: 16, bold: true, color: '#111111' },
      subheader: { fontSize: 11, color: '#666666' },
      sectionHeader: { fontSize: 12, bold: true, color: '#333333' },
      tableHeader: { bold: true, fontSize: 8, fillColor: '#f0f0f0', color: '#111111' },
      tableCell: { fontSize: 8, color: '#111111' },
      observaciones: { fontSize: 9, italics: true, color: '#444444' },
    },
    defaultStyle: { font: 'Roboto' },
  };

  const pdfDoc = pdfMake.createPdf(docDefinition);
  const pdfBuffer: Uint8Array = await pdfDoc.getBuffer().then((buffer: Buffer) => new Uint8Array(buffer));

  return new Response(pdfBuffer as unknown as BodyInit, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="resumen-diario-${fechaStr}.pdf"`,
    },
  });
});

// Generate PDF for Caja Diaria
operativaRoutes.get('/operativa/caja/print', requireRole('admin'), async (c) => {
  const db = dbOf(c);
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  const fecha = str(c.req.query('fecha'));
  const day = fecha ? dayStart(fecha) : null;
  const selected = day ?? utcToday();
  const fechaStr = dateInput(selected);

  const caja = await obtenerCajaResumen(db, access.storeId, selected);

  // Build document
  const docDefinition: any = {
    pageOrientation: 'portrait',
    pageMargins: [20, 20, 20, 20],
    content: [
      {
        text: 'LESCO GNC - Caja Diaria',
        style: 'header',
        alignment: 'center',
        margin: [0, 0, 0, 5],
      },
      {
        text: `Fecha: ${fechaStr} | Tienda: ${access.storeId}`,
        style: 'subheader',
        alignment: 'center',
        margin: [0, 0, 0, 10],
      },
      // Entradas
      {
        text: 'Entradas',
        style: 'sectionHeader',
        margin: [0, 10, 0, 5],
      },
      buildCajaEntradasTable(caja),
      { text: '', margin: [0, 10, 0, 0] },
      // Salidas
      {
        text: 'Salidas',
        style: 'sectionHeader',
        margin: [0, 10, 0, 5],
      },
      buildCajaSalidasTable(caja),
      { text: '', margin: [0, 10, 0, 0] },
      // Totales
      {
        text: 'Resumen',
        style: 'sectionHeader',
        margin: [0, 10, 0, 5],
      },
      buildCajaTotalesTable(caja),
    ],
    styles: {
      header: { fontSize: 16, bold: true, color: '#111111' },
      subheader: { fontSize: 11, color: '#666666' },
      sectionHeader: { fontSize: 12, bold: true, color: '#333333' },
      tableHeader: { bold: true, fontSize: 9, fillColor: '#f0f0f0', color: '#111111' },
      tableCell: { fontSize: 9, color: '#111111' },
    },
    defaultStyle: { font: 'Roboto' },
  };

  const pdfDoc = pdfMake.createPdf(docDefinition);
  const pdfBuffer: Uint8Array = await pdfDoc.getBuffer().then((buffer: Buffer) => new Uint8Array(buffer));

  return new Response(pdfBuffer as unknown as BodyInit, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="caja-diaria-${fechaStr}.pdf"`,
    },
  });
});

// Impresión de caja: mismo modelo y fórmulas que el resumen HTML.
function buildCajaEntradasTable(caja: CajaResumen): any {
  const rows: any[][] = [
    [
      { text: 'Concepto', style: 'tableHeader' },
      { text: 'Importe ($)', style: 'tableHeader' },
    ],
  ];
  const add = (label: string, amount: number, bold = false) => {
    const style = bold ? boldTableCellStyle : baseTableCellStyle;
    rows.push([
      { text: label, style },
      { text: formatArsPdf(amount), style },
    ]);
  };

  add('SALDO DÍA ANTERIOR', caja.prevOpeningCents);
  add('TURNO MAÑANA', caja.turnoManana?.totalSalesCents ?? 0);
  add('TURNO TARDE', caja.turnoTarde?.totalSalesCents ?? 0);
  add('TURNO NOCHE', caja.turnoNoche?.totalSalesCents ?? 0);
  add('TOTAL TURNOS', caja.totalTurnosCents, true);
  // Saldo MP actual = saldo anterior - salidas tipo banco + ajuste manual
  add('SALDO ANTERIOR BANCO M. PAGO', caja.saldoMpActualCents);
  for (const line of caja.entradasManuales) {
    add(line.detail.toUpperCase(), line.amountCents);
  }
  for (const line of caja.bancos) {
    add(`${line.detail.toUpperCase()} (Banco MP)`, line.amountCents);
  }

  return {
    layout: 'lightHorizontalLines',
    table: { headerRows: 1, widths: ['*', 'auto'], body: rows },
  };
}

function buildCajaSalidasTable(caja: CajaResumen): any {
  const rows: any[][] = [
    [
      { text: 'Concepto', style: 'tableHeader' },
      { text: 'Importe ($)', style: 'tableHeader' },
    ],
  ];
  const add = (label: string, amount: number, bold = false) => {
    const style = bold ? boldTableCellStyle : baseTableCellStyle;
    rows.push([
      { text: label, style },
      { text: formatArsPdf(amount), style },
    ]);
  };
  for (const line of caja.salidasManuales) {
    add(line.detail.toUpperCase(), line.amountCents);
  }
  // Vta. x M. Pago en negrita; no integra Total Salidas.
  for (const line of caja.salidasBancos) {
    add(line.detail.toUpperCase(), line.amountCents, true);
  }
  for (const line of caja.referencias) {
    add(`${line.detail.toUpperCase()} (ref.)`, line.amountCents);
  }
  if (rows.length === 1) {
    rows.push([{ text: 'Sin salidas registradas', style: 'tableCell', colSpan: 2 }, {}]);
  }

  return {
    layout: 'lightHorizontalLines',
    table: { headerRows: 1, widths: ['*', 'auto'], body: rows },
  };
}

function buildCajaTotalesTable(caja: CajaResumen): any {
  const rows: any[][] = [
    [
      { text: 'Concepto', style: 'tableHeader' },
      { text: 'Importe ($)', style: 'tableHeader' },
    ],
  ];
  const add = (label: string, amount: number, bold = true) => {
    const style = bold ? boldTableCellStyle : baseTableCellStyle;
    rows.push([
      { text: label, style },
      { text: formatArsPdf(amount), style },
    ]);
  };

  add('TOTAL ENTRADAS', caja.totalEntradasCents);
  // Saldo MP actual (informativo): saldo anterior - salidas tipo banco + ajuste
  add('SALDO BANCO M. PAGO', caja.saldoMpActualCents);
  add('TOTAL SALIDAS', caja.totalSalidasCents);
  add('TOTAL DEL DÍA', caja.totalDiaCents);
  add('TOTAL NETO (Efectivo)', caja.totalNetoCents);
  add('CIERRE DECLARADO', caja.cash?.closingDeclaredCents ?? 0, false);
  add('CIERRE CONTADO', caja.cash?.closingCountedCents ?? 0, false);
  add('DIFERENCIA', caja.cash?.differenceCents ?? 0);

  return {
    layout: 'lightHorizontalLines',
    table: { headerRows: 1, widths: ['*', 'auto'], body: rows },
  };
}

type ReadingInput = {
  manguera: number;
  product: Fuel;
  opening: number;
  closing: number;
};

const READING_ROWS = 6;

function parseReadings(
  body: Record<string, unknown>,
): ReadingInput[] | string {
  const out: ReadingInput[] = [];
  let any = false;
  // 6 filas fijas: manguera 1..6, todas GNC
  for (let i = 0; i < READING_ROWS; i++) {
    const manguera = i + 1;
    const ini = str(body[`r${i}_apertura`]);
    const fin = str(body[`r${i}_cierre`]);
    // Si ambos vacíos, saltar esta manguera
    if (!ini && !fin) continue;
    any = true;
    const label = `Manguera ${manguera}`;
    const opening = Number(ini);
    if (ini === '' || !Number.isFinite(opening) || opening < 0) {
      return `${label}: la lectura inicial no es válida.`;
    }
    const closing = Number(fin);
    if (fin === '' || !Number.isFinite(closing) || closing < 0) {
      return `${label}: la lectura final no es válida.`;
    }
    if (closing < opening) {
      return `${label}: la lectura final no puede ser menor que la inicial.`;
    }
    out.push({
      manguera,
      product: 'gnc',
      opening,
      closing,
    });
  }
  if (!any) return 'Cargá al menos una lectura de manguera.';
  return out;
}

function readingsFormHtml(): string {
  let out = '';
  for (let i = 0; i < READING_ROWS; i++) {
    const manguera = i + 1;
    out += `<div class="row" style="border-top:1px solid #e4e4e7;padding-top:0.5rem;margin-top:0.5rem">
      <div style="flex:1;min-width:5rem">
        <label for="r${i}_apertura">Manguera ${manguera} - Lectura inicial (m³)</label>
        <input id="r${i}_apertura" name="r${i}_apertura" type="number" step="0.001" min="0">
      </div>
      <div style="flex:1;min-width:5rem">
        <label for="r${i}_cierre">Manguera ${manguera} - Lectura final (m³)</label>
        <input id="r${i}_cierre" name="r${i}_cierre" type="number" step="0.001" min="0">
      </div>
    </div>`;
  }
  return out;
}

operativaRoutes.get('/operativa/rendicion', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  const fecha = str(c.req.query('fecha'));
  const day = fecha ? dayStart(fecha) : null;
  if (fecha && !day) {
    return fail(
      c,
      'Rendición de turno',
      'Ingresá una fecha válida.',
      '/operativa/rendicion',
    );
  }
  const rows = await db
    .select()
    .from(shiftReports)
    .where(
      and(
        eq(shiftReports.storeId, access.storeId),
        ...(day
          ? [
              gte(shiftReports.reportDate, day),
              lt(shiftReports.reportDate, nextDay(day)),
            ]
          : []),
      ),
    )
    .orderBy(desc(shiftReports.reportDate), desc(shiftReports.id))
    .limit(50);

  const bodyRows = rows
    .map(
      (r) => `<tr>
        <td style="${TD}">${fmtDay(r.reportDate)}</td>
        <td style="${TD}">${SHIFT_LABELS[r.shift]}</td>
        <td style="${TD}">${MOMENT_FMT.format(r.shiftStart)}</td>
        <td style="${TD}">${MOMENT_FMT.format(r.shiftEnd)}</td>
        <td style="${TD}">${r.puenteEntrante}</td>
        <td style="${TD}">${r.puenteSaliente}</td>
        <td style="${TD}">${formatArs(r.totalSalesCents)}</td>
        <td style="${TD}">${formatArs(r.totalEnsobradoCents)}</td>
        <td style="${TD}"><a href="/operativa/rendicion/${r.id}">Ver detalle</a></td>
      </tr>`,
    )
    .join('');

  const storesHtml = await storeOptions(db, access.storeId);

  return render(
    c,
    'Rendición de turno',
    `<div class="card">
      <h1>Rendición de turno</h1>
      <p class="muted">Encabezado del turno, puente de medición y lecturas de cada manguera.</p>
      ${filterBar('/operativa/rendicion', fecha, storesHtml)}
      ${user.role !== 'admin' ? `<a class="btn" href="/operativa/rendicion/nuevo">Cargá una rendición</a>` : ''}
      <table class="papel" style="margin-top:0.75rem">
        <thead><tr>
          <th style="${TH}">Fecha</th>
          <th style="${TH}">Turno</th>
          <th style="${TH}">Inicio</th>
          <th style="${TH}">Fin</th>
          <th style="${TH}">Puente entr.</th>
          <th style="${TH}">Puente sal.</th>
          <th style="${TH}">Ventas</th>
          <th style="${TH}">Ensobrado</th>
          <th style="${TH}">Detalle</th>
        </tr></thead>
        <tbody>${bodyRows || `<tr><td colspan="9" style="${TD}" class="muted">${NO_DATA}</td></tr>`}</tbody>
      </table>
    </div>`,
    { notice: aviso(c, 'Rendición guardada.') },
  );
});

operativaRoutes.get('/operativa/rendicion/nuevo', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const access = await resolveStore(c, db, c.req.query('tienda'));
  if ('error' in access) return denied(c, access.error);
  // Precio de GNC único, tomado del producto de la tienda (tabla products).
  const gncProduct = await findGncProduct(db);
  const gncPriceInfo = gncProduct
    ? `<p class="muted" style="margin:0 0 0.35rem">Precio GNC (desde Tienda): <strong>${formatArs(gncProduct.priceCents)}</strong> /m³</p>
            <input id="gnc_price" name="gnc_price" type="hidden" value="${(gncProduct.priceCents / 100).toFixed(2)}">`
    : `<input id="gnc_price" name="gnc_price" type="hidden" value="0">`;
  // Calcular turno actual según hora
  const now = new Date();
  const hour = now.getHours();
  let currentShift: Shift;
  if (hour >= 6 && hour < 14) currentShift = 'morning';
  else if (hour >= 14 && hour < 22) currentShift = 'evening';
  else currentShift = 'night';
  const shiftLabel = SHIFT_LABELS[currentShift];
  // Fecha y hora de inicio/fin según turno (se calculan en servidor)
  const today = todayInput();
  // Ventas de órdenes de este turno: solo lectura, el servidor recalcula
  // al guardar (unificación GNC + órdenes).
  const ordenesPorTurno = await ventasOrdenesPorTurno(db, access.storeId);
  const ventasOrdenes =
    ordenesPorTurno.get(claveTurno(dayStart(today) ?? utcToday(), currentShift)) ?? { lub: 0, var: 0 };
  return render(
    c,
    'Nueva rendición de turno',
    `<div class="card">
      <h1>Rendición de turno</h1>
      <form method="post" action="/operativa/rendicion" id="form-rendicion">
        <input type="hidden" name="fecha" value="${today}">
        <input type="hidden" name="turno" value="${currentShift}">
        <input type="hidden" name="inicio" id="inicio-hidden">
        <input type="hidden" name="fin" id="fin-hidden">
        <h2>Datos del turno</h2>
        <div class="grid">
          <div>
            <label>Fecha</label>
            <input type="text" value="${today}" readonly style="background:#f4f4f5;color:#666">
          </div>
          <div>
            <label>Turno</label>
            <input type="text" value="${shiftLabel}" readonly style="background:#f4f4f5;color:#666">
          </div>
          <div>
            <label for="operador">Operador</label>
            <input id="operador" name="operador" type="text" required value="${escapeHtml(user.name)}" readonly>
          </div>
        </div>
        
        <h2 style="margin-top:1.25rem">Lecturas de mangueras (GNC)</h2>
        <p class="muted">Completá una fila por manguera usada en el turno. La venta de GNC se calcula automáticamente (final - inicial) × precio.</p>
        ${readingsFormHtml()}
        
        ${gncPriceInfo}
        <h2 style="margin-top:1.25rem">Total estimado del turno (GNC)</h2>
        <p class="muted">La venta de GNC se calcula desde las lecturas de mangueras. Lubricantes y Varios se suman automáticamente desde las órdenes del turno al guardar.</p>
        <div style="grid-column:1/-1">
          <label for="total_sales">Total estimado del turno (pesos)</label>
          <input id="total_sales" name="total_sales" type="number" step="0.01" min="0" value="" placeholder="0" readonly style="background:#f4f4f5;font-weight:700;font-size:1.1rem">
        </div>
        
        <h2 style="margin-top:1.25rem">Recaudación ensobrada</h2>
        <p class="muted">Registrá el importe de cada sobre (máx. 6).</p>
        <div class="grid">
          <div>
            <label for="sobre1_importe">Sobre 1 - Importe (pesos)</label>
            <input id="sobre1_importe" name="sobre1_importe" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal">
          </div>
          <div>
            <label for="sobre2_importe">Sobre 2 - Importe (pesos)</label>
            <input id="sobre2_importe" name="sobre2_importe" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal">
          </div>
          <div>
            <label for="sobre3_importe">Sobre 3 - Importe (pesos)</label>
            <input id="sobre3_importe" name="sobre3_importe" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal">
          </div>
          <div>
            <label for="sobre4_importe">Sobre 4 - Importe (pesos)</label>
            <input id="sobre4_importe" name="sobre4_importe" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal">
          </div>
          <div>
            <label for="sobre5_importe">Sobre 5 - Importe (pesos)</label>
            <input id="sobre5_importe" name="sobre5_importe" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal">
          </div>
          <div>
            <label for="sobre6_importe">Sobre 6 - Importe (pesos)</label>
            <input id="sobre6_importe" name="sobre6_importe" type="number" step="0.01" min="0" value="" placeholder="0" inputmode="decimal">
          </div>
          <div style="grid-column:1/-1">
            <label for="total_ensobrado">Total ensobrado (pesos)</label>
            <input id="total_ensobrado" name="total_ensobrado" type="number" step="0.01" min="0" value="" placeholder="0" readonly style="background:#f4f4f5;font-weight:700">
          </div>
        </div>
        
        <h2 style="margin-top:1.25rem">Puente de medición</h2>
        <p class="muted">Ingresá las lecturas del puente al inicio y al fin del turno (m³).</p>
        <div class="grid">
          <div>
            <label for="puente_entrante">Puente entrante (m³)</label>
            <input id="puente_entrante" name="puente_entrante" type="number" step="0.001" min="0" value="" placeholder="0" required inputmode="decimal">
          </div>
          <div>
            <label for="puente_saliente">Puente saliente (m³)</label>
            <input id="puente_saliente" name="puente_saliente" type="number" step="0.001" min="0" value="" placeholder="0" required inputmode="decimal">
          </div>
        </div>
        
        <p class="muted" style="margin-top:0.75rem">Nota: No podrán tener más de $20.000 por billetera en caso de robo. La diferencia mayor será abonada por ustedes.</p>
        
        <label for="notas">Observaciones (opcional)</label>
        <textarea id="notas" name="notas" rows="3" placeholder="Observaciones del turno..."></textarea>
        
        <button type="submit">Guardá la rendición</button>
      </form>
      <p><a href="/operativa/rendicion">Volver al listado</a></p>
    </div>
    <script>
      (function() {
        function cents(v) { return Math.round(parseFloat(v || 0) * 100); }
        function fmt(v) { return (v/100).toFixed(2); }
        function calc() {
          // GNC: se calcula desde las lecturas de mangueras.
          // Lubricantes y Varios se suman en el servidor desde las órdenes del turno.
          var gncEst = 0;
          var priceCents = cents(document.getElementById('gnc_price').value);
          for (var i = 0; i < 6; i++) {
            var o = parseFloat(document.getElementById('r'+i+'_apertura').value || 0);
            var c = parseFloat(document.getElementById('r'+i+'_cierre').value || 0);
            if (c > o) gncEst += Math.round((c - o) * priceCents);
          }
          document.getElementById('total_sales').value = fmt(gncEst);
          // Ensobrado
          var totalEns = 0;
          for (var i=1; i<=6; i++) {
            totalEns += cents(document.getElementById('sobre'+i+'_importe').value);
          }
          document.getElementById('total_ensobrado').value = fmt(totalEns);
        }
        // Listen to hose readings and sobre inputs
        document.querySelectorAll('input[id^="r"]').forEach(function(el) {
          if (/_apertura$|_cierre$/.test(el.id)) el.addEventListener('input', calc);
        });
        document.querySelectorAll('input[name^="sobre"][name$="_importe"]').forEach(function(el) {
          el.addEventListener('input', calc);
        });
        // Initial calc
        calc();
        // Confirmación antes de enviar
        document.getElementById('form-rendicion').addEventListener('submit', function(e) {
          if (!confirm('¿Estás seguro de guardar esta rendición? Verificá las lecturas antes de confirmar.')) {
            e.preventDefault();
          }
        });
        // Set hidden inicio/fin timestamps for server validation (not used for logic anymore)
        var now = new Date();
        var todayStr = now.toISOString().split('T')[0];
        var inicio, fin;
        var hour = now.getHours();
        if (hour >= 6 && hour < 14) { inicio = todayStr + 'T06:00'; fin = todayStr + 'T14:00'; }
        else if (hour >= 14 && hour < 22) { inicio = todayStr + 'T14:00'; fin = todayStr + 'T22:00'; }
        else { inicio = todayStr + 'T22:00'; fin = addDays(todayStr, 1) + 'T06:00'; }
        document.getElementById('inicio-hidden').value = inicio;
        document.getElementById('fin-hidden').value = fin;
        function addDays(dateStr, days) {
          var d = new Date(dateStr + 'T00:00:00');
          d.setDate(d.getDate() + days);
          return d.toISOString().split('T')[0];
        }
      })();
    </script>`,
  );
});

operativaRoutes.post('/operativa/rendicion', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const body = await c.req.parseBody();
  const access = await resolveStore(c, db, body.tienda);
  if ('error' in access) return denied(c, access.error);

  // Fecha: si viene en body (tests), úsala; si no, hoy (producción)
  const fechaBody = str(body.fecha);
  const fecha = fechaBody ? dayStart(fechaBody) : utcToday();
  if (!fecha) {
    return fail(c, 'Rendición de turno', 'Fecha inválida.', '/operativa/rendicion/nuevo');
  }
  // Turno: si viene en body (tests), úsalo; si no, según hora actual (producción)
  const turnoBody = str(body.turno);
  let turno: Shift;
  if (isShift(turnoBody)) {
    turno = turnoBody;
  } else {
    const now = new Date();
    const hour = now.getHours();
    if (hour >= 6 && hour < 14) turno = 'morning';
    else if (hour >= 14 && hour < 22) turno = 'evening';
    else turno = 'night';
  }
  // Inicio/fin según turno (para guardar en shiftReports)
  const todayStr = dateInput(fecha);
  let inicio: Date, fin: Date;
  if (turno === 'morning') {
    inicio = new Date(todayStr + 'T06:00:00');
    fin = new Date(todayStr + 'T14:00:00');
  } else if (turno === 'evening') {
    inicio = new Date(todayStr + 'T14:00:00');
    fin = new Date(todayStr + 'T22:00:00');
  } else {
    inicio = new Date(todayStr + 'T22:00:00');
    const tomorrow = nextDay(fecha);
    fin = new Date(dateInput(tomorrow) + 'T06:00:00'); // día siguiente 06:00
  }

  const puenteEntrante = floatFrom(body.puente_entrante);
  if (puenteEntrante === null) {
    return fail(
      c,
      'Rendición de turno',
      'El puente entrante no es un valor válido.',
      '/operativa/rendicion/nuevo',
    );
  }
  const puenteSaliente = floatFrom(body.puente_saliente);
  if (puenteSaliente === null) {
    return fail(
      c,
      'Rendición de turno',
      'El puente saliente no es un valor válido.',
      '/operativa/rendicion/nuevo',
    );
  }
  const dup = await db
    .select({ id: shiftReports.id })
    .from(shiftReports)
    .where(
      and(
        eq(shiftReports.storeId, access.storeId),
        eq(shiftReports.reportDate, fecha),
        eq(shiftReports.shift, turno),
      ),
    )
    .limit(1);
  if (dup[0]) {
    return fail(
      c,
      'Rendición de turno',
      'Ya hay una rendición para esa fecha y turno en esta tienda.',
      '/operativa/rendicion/nuevo',
    );
  }
  const readings = parseReadings(body);
  if (typeof readings === 'string') {
    return fail(c, 'Rendición de turno', readings, '/operativa/rendicion/nuevo');
  }
  
  // Ventas por rubro: se calculan SIEMPRE en el servidor.
  // GNC: cantidad = suma (cierre - apertura) de las 6 mangueras.
  // Lubricantes/Varios: suma de las órdenes de este tienda+fecha+turno
  // (plan 11/12: unificar GNC + órdenes en el total de ventas del turno).
  const gncProduct = await findGncProduct(db);
  const priceCents = gncProduct ? gncProduct.priceCents : centsOr0(body.gnc_price);
  if (priceCents === null) {
    return fail(
      c,
      'Rendición de turno',
      'El precio de GNC no es válido.',
      '/operativa/rendicion/nuevo',
    );
  }
  // Calcular GNC volume desde lecturas
  const gncQty = readings.reduce((sum, r) => sum + (r.closing - r.opening), 0);
  const gncSalesCents = Math.round(gncQty * priceCents);
  const ordenesTurno =
    (await ventasOrdenesPorTurno(db, access.storeId)).get(claveTurno(fecha, turno)) ??
    { lub: 0, var: 0 };
  const lubricantesSalesCents = ordenesTurno.lub;
  const variosSalesCents = ordenesTurno.var;
  const totalSalesCents = gncSalesCents + lubricantesSalesCents + variosSalesCents;
  
  // Sobres: solo importe (sin hora)
  const sobre1ImporteCents = centsFrom(body.sobre1_importe) ?? 0;
  const sobre2ImporteCents = centsFrom(body.sobre2_importe) ?? 0;
  const sobre3ImporteCents = centsFrom(body.sobre3_importe) ?? 0;
  const sobre4ImporteCents = centsFrom(body.sobre4_importe) ?? 0;
  const sobre5ImporteCents = centsFrom(body.sobre5_importe) ?? 0;
  const sobre6ImporteCents = centsFrom(body.sobre6_importe) ?? 0;
  const totalEnsobradoCents = sobre1ImporteCents + sobre2ImporteCents + sobre3ImporteCents + sobre4ImporteCents + sobre5ImporteCents + sobre6ImporteCents;
  
  const observaciones = str(body.notas) || null;
  
  const inserted = await db
    .insert(shiftReports)
    .values({
      storeId: access.storeId,
      reportDate: fecha,
      shift: turno,
      shiftStart: inicio,
      shiftEnd: fin,
      cashierId: user.id,
      gncQty,
      priceCents,
      gncSalesCents,
      lubricantesSalesCents,
      variosQty: 0,
      variosSalesCents,
      totalSalesCents,
      sobre1ImporteCents,
      sobre2ImporteCents,
      sobre3ImporteCents,
      sobre4ImporteCents,
      sobre5ImporteCents,
      sobre6ImporteCents,
      totalEnsobradoCents,
      puenteEntrante,
      puenteSaliente,
      observaciones,
      notes: null,
    })
    .returning({ id: shiftReports.id });
  const reportId = inserted[0]!.id;
  await db.insert(shiftReportReadings).values(
    readings.map((r) => ({
      reportId,
      manguera: r.manguera,
      product: r.product,
      openingReading: r.opening,
      closingReading: r.closing,
      volume: r.closing - r.opening,
      totalCents: Math.round((r.closing - r.opening) * priceCents),
    })),
  );

  // Automatizar la planilla del resumen diario: en lo que se carga la
  // rendición se actualizan los datos de GNC del turno (sin tocar
  // pumpCheck ni notes, que se cargan a mano).
  const gncOpening = readings.reduce((a, r) => a + r.opening, 0);
  const gncClosing = readings.reduce((a, r) => a + r.closing, 0);
  await db
    .insert(dailyActivities)
    .values({
      storeId: access.storeId,
      reportDate: fecha,
      shift: turno,
      gncOpening,
      gncClosing,
      gncVolume: gncQty,
      gncSalesCents,
    })
    .onConflictDoUpdate({
      target: [
        dailyActivities.storeId,
        dailyActivities.reportDate,
        dailyActivities.shift,
      ],
      set: {
        gncOpening,
        gncClosing,
        gncVolume: gncQty,
        gncSalesCents,
      },
    });

  return c.redirect(`/operativa/rendicion/${reportId}?aviso=1`);
});

operativaRoutes.get('/operativa/rendicion/:id', async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const id = idFrom(c.req.param('id'));
  if (!id) return notFound(c, 'Rendición de turno', '/operativa/rendicion');
  const rows = await db
    .select()
    .from(shiftReports)
    .where(eq(shiftReports.id, id))
    .limit(1);
  const report = rows[0];
  if (!report) {
    return notFound(c, 'Rendición de turno', '/operativa/rendicion');
  }
  if (!(await canManageStore(db, user, report.storeId))) {
    return denied(c, 'No tenés permiso sobre la tienda de esa rendición.');
  }
  const readings = await db
    .select()
    .from(shiftReportReadings)
    .where(eq(shiftReportReadings.reportId, report.id))
    .orderBy(asc(shiftReportReadings.manguera));
  // Total de cada manguera = Volumen (m³) × Precio/m³.
  // Se calcula en el momento para que también funcione con rendiciones
  // viejas que quedaron guardadas con total_cents = 0.
  const readingTotals = readings.map((r) => ({
    ...r,
    rowTotalCents: Math.round(r.volume * report.priceCents),
  }));

  const bodyRows = readingTotals
    .map(
      (r) => `<tr>
        <td style="${TD}">${r.manguera}</td>
        <td style="${TD}">${r.openingReading}</td>
        <td style="${TD}">${r.closingReading}</td>
        <td style="${TD}"><strong>${r.volume}</strong></td>
        <td style="${TD}">${formatArs(report.priceCents)}</td>
        <td style="${TD}">${formatArs(r.rowTotalCents)}</td>
      </tr>`,
    )
    .join('');

  const totalCents = readingTotals.reduce((sum, r) => sum + r.rowTotalCents, 0);
  const totalVolume = readingTotals.reduce((sum, r) => sum + r.volume, 0);

  const sobres = [
    { n: 1, cents: report.sobre1ImporteCents },
    { n: 2, cents: report.sobre2ImporteCents },
    { n: 3, cents: report.sobre3ImporteCents },
    { n: 4, cents: report.sobre4ImporteCents },
    { n: 5, cents: report.sobre5ImporteCents },
    { n: 6, cents: report.sobre6ImporteCents },
  ];
  const sobreRows = sobres
    .map(
      (s) => `<tr>
        <td style="${TD}">Sobre ${s.n}</td>
        <td style="${TD_NUM}">${formatArs(s.cents)}</td>
      </tr>`,
    )
    .join('');

  const rubroRow = (label: string, qty: number, price: number, sales: number, unit: string) =>
    `<tr>
      <td style="${TD}">${label}</td>
      <td style="${TD_NUM}">${qty} ${unit}</td>
      <td style="${TD_NUM}">${formatArs(price)}</td>
      <td style="${TD_NUM}">${formatArs(sales)}</td>
    </tr>`;

  return render(
    c,
    'Detalle de rendición',
    `<div class="card">
      <h1>Rendición · ${fmtDay(report.reportDate)} · ${SHIFT_LABELS[report.shift]}</h1>
      <div class="row">
        <span class="pill">Inicio: ${MOMENT_FMT.format(report.shiftStart)}</span>
        <span class="pill">Fin: ${MOMENT_FMT.format(report.shiftEnd)}</span>
        <a class="btn secondary" href="/operativa/rendicion/${report.id}/print" target="_blank" style="${SMALL_BTN}">Imprimir</a>
      </div>
      <table class="papel" style="margin-top:0.75rem">
        <thead><tr>
          <th style="${TH}">Manguera</th>
          <th style="${TH}">Lect. inicial (m³)</th>
          <th style="${TH}">Lect. final (m³)</th>
          <th style="${TH}">Volumen (m³)</th>
          <th style="${TH}">Precio/m³</th>
          <th style="${TH}">Total</th>
        </tr></thead>
        <tbody>${bodyRows || `<tr><td colspan="6" style="${TD}" class="muted">${NO_DATA}</td></tr>`}</tbody>
        <tfoot><tr>
          <td colspan="3" style="${TD}"><strong>Suma del detalle</strong></td>
          <td style="${TD}"><strong>${totalVolume.toFixed(2)}</strong></td>
          <td style="${TD}"></td>
          <td style="${TD}"><strong>${formatArs(totalCents)}</strong></td>
        </tr></tfoot>
      </table>

      <h2 style="margin-top:1.25rem">Ventas del turno</h2>
      <table class="papel">
        <thead><tr>
          <th style="${TH}">Rubro</th>
          <th style="${TH}">Cantidad</th>
          <th style="${TH}">Precio unitario</th>
          <th style="${TH}">Importe</th>
        </tr></thead>
        <tbody>
          ${rubroRow('GNC', report.gncQty, report.priceCents, report.gncSalesCents, 'm³')}
          <tr>
            <td style="${TD}">Lubricantes</td>
            <td style="${TD_NUM}">—</td>
            <td style="${TD_NUM}">—</td>
            <td style="${TD_NUM}">${formatArs(report.lubricantesSalesCents)}</td>
          </tr>
          <tr>
            <td style="${TD}">Varios</td>
            <td style="${TD_NUM}">—</td>
            <td style="${TD_NUM}">—</td>
            <td style="${TD_NUM}">${formatArs(report.variosSalesCents)}</td>
          </tr>
          <tr>
            <td style="${TD}"><strong>Total ventas</strong></td>
            <td style="${TD}"></td>
            <td style="${TD}"></td>
            <td style="${TD_NUM}"><strong>${formatArs(report.totalSalesCents)}</strong></td>
          </tr>
        </tbody>
      </table>

      <h2 style="margin-top:1.25rem">Recaudación ensobrada</h2>
      <table class="papel">
        <thead><tr>
          <th style="${TH}">Sobre</th>
          <th style="${TH}">Hora</th>
          <th style="${TH}">Importe</th>
        </tr></thead>
        <tbody>
          ${sobreRows}
          <tr>
            <td style="${TD}"><strong>Total ensobrado</strong></td>
            <td style="${TD}"></td>
            <td style="${TD_NUM}"><strong>${formatArs(report.totalEnsobradoCents)}</strong></td>
          </tr>
        </tbody>
      </table>

      <h2 style="margin-top:1.25rem">Puente de medición</h2>
      <div class="row">
        <span>Entrante: <strong>${report.puenteEntrante.toFixed(3)} m³</strong></span>
        <span>Saliente: <strong>${report.puenteSaliente.toFixed(3)} m³</strong></span>
      </div>
      <p class="muted" style="margin-top:0.35rem">No podrán tener más de $20.000 por billetera en caso de robo. La diferencia mayor será abonada por ustedes.</p>

      <h2 style="margin-top:1.25rem">Observaciones</h2>
      <p>${report.observaciones ? escapeHtml(report.observaciones) : report.notes ? escapeHtml(report.notes) : '<span class="muted">Sin observaciones.</span>'}</p>

      <p style="margin-top:1rem">
        <a href="/operativa/rendicion">Volver al listado</a>
        ${(user.role === 'admin' || user.role === 'store_manager' || user.id === report.cashierId)
          ? ` <a class="btn secondary" href="/operativa/rendicion/${report.id}/editar" style="${SMALL_BTN}">Editar</a>`
          : ''}
      </p>
    </div>`,
    { notice: aviso(c, 'Rendición guardada.') },
  );
});

// GET /operativa/rendicion/:id/editar - Formulario de edición
operativaRoutes.get('/operativa/rendicion/:id/editar', requireRole('admin', 'store_manager'), async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const id = idFrom(c.req.param('id'));
  if (!id) return notFound(c, 'Rendición de turno', '/operativa/rendicion');
  const rows = await db
    .select()
    .from(shiftReports)
    .where(eq(shiftReports.id, id))
    .limit(1);
  const report = rows[0];
  if (!report) return notFound(c, 'Rendición de turno', '/operativa/rendicion');
  if (!(await canManageStore(db, user, report.storeId))) {
    return denied(c, 'No tenés permiso sobre la tienda de esa rendición.');
  }
  const readings = await db
    .select()
    .from(shiftReportReadings)
    .where(eq(shiftReportReadings.reportId, report.id))
    .orderBy(asc(shiftReportReadings.manguera));
  const gncProduct = await findGncProduct(db);
  const gncPriceInfo = gncProduct
    ? `<p class="muted" style="margin:0 0 0.35rem">Precio GNC (desde Tienda): <strong>${formatArs(gncProduct.priceCents)}</strong> /m³</p>
            <input id="gnc_price" name="gnc_price" type="hidden" value="${(gncProduct.priceCents / 100).toFixed(2)}">`
    : `<input id="gnc_price" name="gnc_price" type="hidden" value="0">`;

  // Pre-llenar lecturas en array por manguera
  const readingMap = new Map<number, { opening: number; closing: number }>();
  readings.forEach(r => readingMap.set(r.manguera, { opening: r.openingReading, closing: r.closingReading }));

  let readingsHtml = '';
  for (let i = 0; i < 6; i++) {
    const manguera = i + 1;
    const r = readingMap.get(manguera);
    readingsHtml += `<div class="row" style="border-top:1px solid #e4e4e7;padding-top:0.5rem;margin-top:0.5rem">
      <div style="flex:1;min-width:5rem">
        <label for="r${i}_apertura">Manguera ${manguera} - Lectura inicial (m³)</label>
        <input id="r${i}_apertura" name="r${i}_apertura" type="number" step="0.001" min="0" value="${r ? r.opening : ''}" placeholder="0" inputmode="decimal">
      </div>
      <div style="flex:1;min-width:5rem">
        <label for="r${i}_cierre">Manguera ${manguera} - Lectura final (m³)</label>
        <input id="r${i}_cierre" name="r${i}_cierre" type="number" step="0.001" min="0" value="${r ? r.closing : ''}" placeholder="0" inputmode="decimal">
      </div>
      <div style="flex:1;min-width:7rem">
        <label for="r${i}_precio">Manguera ${manguera} - Precio por metro cúbico (pesos)</label>
        <input id="r${i}_precio" name="r${i}_precio" type="number" step="0.01" min="0" value="${(report.priceCents / 100).toFixed(2)}" readonly style="background:#f4f4f5">
      </div>
    </div>`;
  }

  // Ventas de órdenes de este turno: solo lectura, el servidor recalcula
  // al guardar (unificación GNC + órdenes).
  const ordenesPorTurno = await ventasOrdenesPorTurno(db, report.storeId);
  const ventasOrdenes =
    ordenesPorTurno.get(claveTurno(report.reportDate, report.shift)) ?? { lub: 0, var: 0 };

  const turnLabel = SHIFT_LABELS[report.shift];
  const fechaStr = dateInput(report.reportDate);

  return render(
    c,
    'Editar rendición de turno',
    `<div class="card">
      <h1>Editar rendición de turno</h1>
      <form method="post" action="/operativa/rendicion/${report.id}/editar" id="form-rendicion-edit">
        <input type="hidden" name="fecha" value="${fechaStr}">
        <input type="hidden" name="turno" value="${report.shift}">
        <h2>Datos del turno</h2>
        <div class="grid">
          <div>
            <label>Fecha</label>
            <input type="text" value="${fechaStr}" readonly style="background:#f4f4f5;color:#666">
          </div>
          <div>
            <label>Turno</label>
            <input type="text" value="${turnLabel}" readonly style="background:#f4f4f5;color:#666">
          </div>
          <div>
            <label for="operador">Operador</label>
            <input id="operador" name="operador" type="text" required value="${escapeHtml(user.name)}" readonly>
          </div>
        </div>
        
        <h2 style="margin-top:1.25rem">Lecturas de mangueras (GNC)</h2>
        <p class="muted">Modificá las lecturas. La venta de GNC se recalcula automáticamente (final - inicial) × precio.</p>
        ${readingsHtml}
        
        ${gncPriceInfo}
        <h2 style="margin-top:1.25rem">Total estimado del turno (GNC)</h2>
        <p class="muted">La venta de GNC se calcula desde las lecturas de mangueras. Lubricantes y Varios se suman automáticamente desde las órdenes del turno al guardar.</p>
        <div style="grid-column:1/-1">
          <label for="total_sales">Total estimado del turno (pesos)</label>
          <input id="total_sales" name="total_sales" type="number" step="0.01" min="0" value="${(report.totalSalesCents / 100).toFixed(2)}" placeholder="0" readonly style="background:#f4f4f5;font-weight:700;font-size:1.1rem">
        </div>
        
        <h2 style="margin-top:1.25rem">Recaudación ensobrada</h2>
        <p class="muted">Registrá el importe de cada sobre (máx. 6).</p>
        <div class="grid">
          <div>
            <label for="sobre1_importe">Sobre 1 - Importe (pesos)</label>
            <input id="sobre1_importe" name="sobre1_importe" type="number" step="0.01" min="0" value="${(report.sobre1ImporteCents / 100).toFixed(2)}" placeholder="0" inputmode="decimal">
          </div>
          <div>
            <label for="sobre2_importe">Sobre 2 - Importe (pesos)</label>
            <input id="sobre2_importe" name="sobre2_importe" type="number" step="0.01" min="0" value="${(report.sobre2ImporteCents / 100).toFixed(2)}" placeholder="0" inputmode="decimal">
          </div>
          <div>
            <label for="sobre3_importe">Sobre 3 - Importe (pesos)</label>
            <input id="sobre3_importe" name="sobre3_importe" type="number" step="0.01" min="0" value="${(report.sobre3ImporteCents / 100).toFixed(2)}" placeholder="0" inputmode="decimal">
          </div>
          <div>
            <label for="sobre4_importe">Sobre 4 - Importe (pesos)</label>
            <input id="sobre4_importe" name="sobre4_importe" type="number" step="0.01" min="0" value="${(report.sobre4ImporteCents / 100).toFixed(2)}" placeholder="0" inputmode="decimal">
          </div>
          <div>
            <label for="sobre5_importe">Sobre 5 - Importe (pesos)</label>
            <input id="sobre5_importe" name="sobre5_importe" type="number" step="0.01" min="0" value="${(report.sobre5ImporteCents / 100).toFixed(2)}" placeholder="0" inputmode="decimal">
          </div>
          <div>
            <label for="sobre6_importe">Sobre 6 - Importe (pesos)</label>
            <input id="sobre6_importe" name="sobre6_importe" type="number" step="0.01" min="0" value="${(report.sobre6ImporteCents / 100).toFixed(2)}" placeholder="0" inputmode="decimal">
          </div>
          <div style="grid-column:1/-1">
            <label for="total_ensobrado">Total ensobrado (pesos)</label>
            <input id="total_ensobrado" name="total_ensobrado" type="number" step="0.01" min="0" value="${(report.totalEnsobradoCents / 100).toFixed(2)}" placeholder="0" readonly style="background:#f4f4f5;font-weight:700">
          </div>
        </div>
        
        <h2 style="margin-top:1.25rem">Puente de medición</h2>
        <p class="muted">Ingresá las lecturas del puente al inicio y al fin del turno (m³).</p>
        <div class="grid">
          <div>
            <label for="puente_entrante">Puente entrante (m³)</label>
            <input id="puente_entrante" name="puente_entrante" type="number" step="0.001" min="0" value="${report.puenteEntrante.toFixed(3)}" placeholder="0" required inputmode="decimal">
          </div>
          <div>
            <label for="puente_saliente">Puente saliente (m³)</label>
            <input id="puente_saliente" name="puente_saliente" type="number" step="0.001" min="0" value="${report.puenteSaliente.toFixed(3)}" placeholder="0" required inputmode="decimal">
          </div>
        </div>
        
        <p class="muted" style="margin-top:0.75rem">Nota: No podrán tener más de $20.000 por billetera en caso de robo. La diferencia mayor será abonada por ustedes.</p>
        
        <label for="notas">Observaciones (opcional)</label>
        <textarea id="notas" name="notas" rows="3" placeholder="Observaciones del turno...">${report.observaciones ? escapeHtml(report.observaciones) : ''}</textarea>
        
        <button type="submit">Guardá los cambios</button>
      </form>
      <p><a href="/operativa/rendicion/${report.id}">Volver al detalle</a></p>
    </div>
    <script>
      (function() {
        function cents(v) { return Math.round(parseFloat(v || 0) * 100); }
        function fmt(v) { return (v/100).toFixed(2); }
        function calc() {
          // GNC: se calcula desde las lecturas de mangueras.
          // Lubricantes y Varios se suman en el servidor desde las órdenes del turno.
          var gncEst = 0;
          var priceCents = cents(document.getElementById('gnc_price').value);
          for (var i = 0; i < 6; i++) {
            var o = parseFloat(document.getElementById('r'+i+'_apertura').value || 0);
            var c = parseFloat(document.getElementById('r'+i+'_cierre').value || 0);
            if (c > o) gncEst += Math.round((c - o) * priceCents);
          }
          document.getElementById('total_sales').value = fmt(gncEst);
          var totalEns = 0;
          for (var i=1; i<=6; i++) {
            totalEns += cents(document.getElementById('sobre'+i+'_importe').value);
          }
          document.getElementById('total_ensobrado').value = fmt(totalEns);
        }
        document.querySelectorAll('input[id^="r"]').forEach(function(el) {
          if (/_apertura$|_cierre$/.test(el.id)) el.addEventListener('input', calc);
        });
        document.querySelectorAll('input[name^="sobre"][name$="_importe"]').forEach(function(el) {
          el.addEventListener('input', calc);
        });
        calc();
        document.getElementById('form-rendicion-edit').addEventListener('submit', function(e) {
          if (!confirm('¿Estás seguro de guardar los cambios? Se recalcularán los totales y el resumen diario.')) {
            e.preventDefault();
          }
        });
      })();
    </script>`,
  );
});

// POST /operativa/rendicion/:id/editar - Actualizar rendición
operativaRoutes.post('/operativa/rendicion/:id/editar', requireRole('admin', 'store_manager'), async (c) => {
  const db = dbOf(c);
  const user = c.get('user')!;
  const id = idFrom(c.req.param('id'));
  if (!id) return notFound(c, 'Rendición de turno', '/operativa/rendicion');
  const body = await c.req.parseBody();
  
  const rows = await db
    .select()
    .from(shiftReports)
    .where(eq(shiftReports.id, id))
    .limit(1);
  const report = rows[0];
  if (!report) return notFound(c, 'Rendición de turno', '/operativa/rendicion');
  if (!(await canManageStore(db, user, report.storeId))) {
    return denied(c, 'No tenés permiso sobre la tienda de esa rendición.');
  }

  const fecha = report.reportDate;
  const turno = report.shift;
  // Recalcular inicio/fin según turno (igual que en POST nuevo)
  const todayStr = dateInput(fecha);
  let inicio: Date, fin: Date;
  if (turno === 'morning') {
    inicio = new Date(todayStr + 'T06:00:00');
    fin = new Date(todayStr + 'T14:00:00');
  } else if (turno === 'evening') {
    inicio = new Date(todayStr + 'T14:00:00');
    fin = new Date(todayStr + 'T22:00:00');
  } else {
    inicio = new Date(todayStr + 'T22:00:00');
    const tomorrow = nextDay(fecha);
    fin = new Date(dateInput(tomorrow) + 'T06:00:00');
  }

  const puenteEntrante = floatFrom(body.puente_entrante);
  if (puenteEntrante === null) {
    return fail(c, 'Rendición de turno', 'El puente entrante no es un valor válido.', `/operativa/rendicion/${id}/editar`);
  }
  const puenteSaliente = floatFrom(body.puente_saliente);
  if (puenteSaliente === null) {
    return fail(c, 'Rendición de turno', 'El puente saliente no es un valor válido.', `/operativa/rendicion/${id}/editar`);
  }

  const readings = parseReadings(body);
  if (typeof readings === 'string') {
    return fail(c, 'Rendición de turno', readings, `/operativa/rendicion/${id}/editar`);
  }

  const gncProduct = await findGncProduct(db);
  const priceCents = gncProduct ? gncProduct.priceCents : centsOr0(body.gnc_price);
  if (priceCents === null) {
    return fail(c, 'Rendición de turno', 'El precio de GNC no es válido.', `/operativa/rendicion/${id}/editar`);
  }
  const gncQty = readings.reduce((sum, r) => sum + (r.closing - r.opening), 0);
  const gncSalesCents = Math.round(gncQty * priceCents);
  // Lubricantes/Varios: suma de las órdenes de este turno, recalculada
  // en el servidor (plan 11/12: unificación GNC + órdenes).
  const ordenesTurno =
    (await ventasOrdenesPorTurno(db, report.storeId)).get(claveTurno(fecha, turno)) ??
    { lub: 0, var: 0 };
  const lubricantesSalesCents = ordenesTurno.lub;
  const variosSalesCents = ordenesTurno.var;
  const totalSalesCents = gncSalesCents + lubricantesSalesCents + variosSalesCents;

  const sobre1ImporteCents = centsFrom(body.sobre1_importe) ?? 0;
  const sobre2ImporteCents = centsFrom(body.sobre2_importe) ?? 0;
  const sobre3ImporteCents = centsFrom(body.sobre3_importe) ?? 0;
  const sobre4ImporteCents = centsFrom(body.sobre4_importe) ?? 0;
  const sobre5ImporteCents = centsFrom(body.sobre5_importe) ?? 0;
  const sobre6ImporteCents = centsFrom(body.sobre6_importe) ?? 0;
  const totalEnsobradoCents = sobre1ImporteCents + sobre2ImporteCents + sobre3ImporteCents + sobre4ImporteCents + sobre5ImporteCents + sobre6ImporteCents;

  const observaciones = str(body.notas) || null;

  // Actualizar shiftReports
  await db
    .update(shiftReports)
    .set({
      shiftStart: inicio,
      shiftEnd: fin,
      gncQty,
      priceCents,
      gncSalesCents,
      lubricantesSalesCents,
      variosQty: 0,
      variosSalesCents,
      totalSalesCents,
      sobre1ImporteCents,
      sobre2ImporteCents,
      sobre3ImporteCents,
      sobre4ImporteCents,
      sobre5ImporteCents,
      sobre6ImporteCents,
      totalEnsobradoCents,
      puenteEntrante,
      puenteSaliente,
      observaciones,
      updatedAt: new Date(),
    })
    .where(eq(shiftReports.id, id));

  // Actualizar shiftReportReadings (borrar y reinsertar)
  await db.delete(shiftReportReadings).where(eq(shiftReportReadings.reportId, id));
  await db.insert(shiftReportReadings).values(
    readings.map((r) => ({
      reportId: id,
      manguera: r.manguera,
      product: r.product,
      openingReading: r.opening,
      closingReading: r.closing,
      volume: r.closing - r.opening,
      totalCents: Math.round((r.closing - r.opening) * priceCents),
    })),
  );

  // Actualizar dailyActivities (upsert)
  const gncOpening = readings.reduce((a, r) => a + r.opening, 0);
  const gncClosing = readings.reduce((a, r) => a + r.closing, 0);
  await db
    .insert(dailyActivities)
    .values({
      storeId: report.storeId,
      reportDate: fecha,
      shift: turno,
      gncOpening,
      gncClosing,
      gncVolume: gncQty,
      gncSalesCents,
    })
    .onConflictDoUpdate({
      target: [
        dailyActivities.storeId,
        dailyActivities.reportDate,
        dailyActivities.shift,
      ],
      set: {
        gncOpening,
        gncClosing,
        gncVolume: gncQty,
        gncSalesCents,
      },
    });

  // Auditoría: agregar nota de edición
  const editNote = `Editado por ${user.name} (${user.role}) el ${new Date().toLocaleString('es-AR')}: lecturas/puente/ventas actualizados.`;
  const existingNotes = report.notes || '';
  await db
    .update(shiftReports)
    .set({ notes: existingNotes ? existingNotes + ' | ' + editNote : editNote })
    .where(eq(shiftReports.id, id));

  return c.redirect(`/operativa/rendicion/${id}?aviso=1`);
});

// Generate PDF for Rendición de turno
operativaRoutes.get(
  '/operativa/rendicion/:id/print',
  requireRole('admin', 'store_manager'),
  async (c) => {
    const db = dbOf(c);
    const user = c.get('user')!;
    const id = idFrom(c.req.param('id'));
    if (!id) return notFound(c, 'Rendición de turno', '/operativa/rendicion');
    const rows = await db
      .select()
      .from(shiftReports)
      .where(eq(shiftReports.id, id))
      .limit(1);
    const report = rows[0];
    if (!report) {
      return notFound(c, 'Rendición de turno', '/operativa/rendicion');
    }
    // Ensure all numeric fields have safe defaults
    const safe = (v: any) => {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : 0;
  };
    const r = {
      ...report,
      gncQty: safe(report.gncQty),
      priceCents: safe(report.priceCents),
      gncSalesCents: safe(report.gncSalesCents),
      lubricantesSalesCents: safe(report.lubricantesSalesCents),
      variosQty: safe(report.variosQty),
      variosPriceCents: safe(report.variosPriceCents),
      variosSalesCents: safe(report.variosSalesCents),
      totalSalesCents: safe(report.totalSalesCents),
      totalEnsobradoCents: safe(report.totalEnsobradoCents),
      puenteEntrante: safe(report.puenteEntrante),
      puenteSaliente: safe(report.puenteSaliente),
      sobre1ImporteCents: safe(report.sobre1ImporteCents),
      sobre2ImporteCents: safe(report.sobre2ImporteCents),
      sobre3ImporteCents: safe(report.sobre3ImporteCents),
      sobre4ImporteCents: safe(report.sobre4ImporteCents),
      sobre5ImporteCents: safe(report.sobre5ImporteCents),
      sobre6ImporteCents: safe(report.sobre6ImporteCents),
    };
    if (!(await canManageStore(db, user, report.storeId))) {
      return denied(c, 'No tenés permiso sobre la tienda de esa rendición.');
    }
    const readingsRaw = await db
      .select()
      .from(shiftReportReadings)
      .where(eq(shiftReportReadings.reportId, report.id))
      .orderBy(asc(shiftReportReadings.manguera));
    const readings = readingsRaw.map(rd => {
      const volume = safe(rd.volume);
      return {
        ...rd,
        openingReading: safe(rd.openingReading),
        closingReading: safe(rd.closingReading),
        volume,
        // Total = Volumen (m³) × Precio/m³ (también para datos viejos en 0).
        totalCents: Math.round(volume * r.priceCents),
      };
    });
    const cashier = report.cashierId
      ? await db
          .select({ name: users.name })
          .from(users)
          .where(eq(users.id, report.cashierId))
          .limit(1)
      : [];
    const operador = cashier[0]?.name ?? '—';
    const fechaStr = dateInput(report.reportDate);

    const headerRow = (labels: string[]): any[] =>
      labels.map((l) => ({ text: l, style: 'tableHeader' }));
    const cell = (v: string): any => ({ text: v, style: 'tableCell' });
    const boldCell = (v: string): any => ({ text: v, style: 'tableBold' });

    // Lecturas de mangueras
    const lecturasRows: any[][] = [
      headerRow(['Manguera', 'Apertura (m³)', 'Cierre (m³)', 'Volumen (m³)', 'Total']),
      ...readings.map((r) => [
        cell(String(r.manguera)),
        cell(formatNumPdf(r.openingReading)),
        cell(formatNumPdf(r.closingReading)),
        cell(formatNumPdf(r.volume)),
        cell(formatArsPdf(r.totalCents)),
      ]),
    ];
    if (readings.length === 0) {
      lecturasRows.push([
        { text: 'Sin lecturas de mangueras.', colSpan: 5, style: 'tableCell' },
        {},
        {},
        {},
        {},
      ]);
    }

    // Ventas del turno
    const ventasRows: any[][] = [
      headerRow(['Rubro', 'Cantidad', 'Precio unitario', 'Importe']),
      [
        cell('GNC'),
        cell(`${formatNumPdf(r.gncQty)} m³`),
        cell(formatArsPdf(r.priceCents)),
        cell(formatArsPdf(r.gncSalesCents)),
      ],
      [
        cell('Lubricantes'),
        cell('—'),
        cell('—'),
        cell(formatArsPdf(r.lubricantesSalesCents)),
      ],
      [
        cell('Varios'),
        cell('—'),
        cell('—'),
        cell(formatArsPdf(r.variosSalesCents)),
      ],
      [
        boldCell('Total'),
        cell('—'),
        cell('—'),
        boldCell(formatArsPdf(r.totalSalesCents)),
      ],
    ];

    // Recaudación ensobrada
    const sobres = [
      { n: 1, cents: r.sobre1ImporteCents },
      { n: 2, cents: r.sobre2ImporteCents },
      { n: 3, cents: r.sobre3ImporteCents },
      { n: 4, cents: r.sobre4ImporteCents },
      { n: 5, cents: r.sobre5ImporteCents },
      { n: 6, cents: r.sobre6ImporteCents },
    ];
    const ensobradoRows: any[][] = [
      headerRow(['Sobre', 'Importe']),
      ...sobres.map((s) => [
        cell(`Sobre ${s.n}`),
        cell(formatArsPdf(s.cents)),
      ]),
      [
        boldCell('Total ensobrado'),
        boldCell(formatArsPdf(r.totalEnsobradoCents)),
      ],
    ];

    // Puente de medición
    const merma = r.puenteEntrante - r.puenteSaliente;
    
    const puenteRows: any[][] = [
      headerRow(['Concepto', 'm³']),
      [cell('Entrante'), cell(r.puenteEntrante.toFixed(3))],
      [cell('Saliente'), cell(r.puenteSaliente.toFixed(3))],
      [boldCell('Merma'), boldCell(merma.toFixed(3))],
    ];

    const observaciones = r.observaciones ?? r.notes;

    const docDefinition: any = {
      pageOrientation: 'portrait',
      pageMargins: [20, 20, 20, 20],
      content: [
        {
          text: 'LESCO GNC - Rendición de turno',
          style: 'header',
          alignment: 'center',
          margin: [0, 0, 0, 5],
        },
        {
          text: `Fecha: ${fmtDay(r.reportDate)} | Turno: ${SHIFT_LABELS[r.shift]} | Tienda: ${r.storeId}`,
          style: 'subheader',
          alignment: 'center',
          margin: [0, 0, 0, 3],
        },
        {
          text: `Operador: ${operador} | Inicio: ${MOMENT_FMT.format(r.shiftStart)} | Fin: ${MOMENT_FMT.format(r.shiftEnd)}`,
          style: 'subheader',
          alignment: 'center',
          margin: [0, 0, 0, 10],
        },
        {
          text: 'Lecturas de mangueras',
          style: 'sectionHeader',
          margin: [0, 10, 0, 5],
        },
        { table: { widths: [40, 80, 80, 80, 100], body: lecturasRows } },
        { text: '', margin: [0, 10, 0, 0] },
        {
          text: 'Ventas del turno',
          style: 'sectionHeader',
          margin: [0, 10, 0, 5],
        },
        { table: { widths: [120, 'auto', 'auto', 'auto'], body: ventasRows } },
        { text: '', margin: [0, 10, 0, 0] },
        {
          text: 'Recaudación ensobrada',
          style: 'sectionHeader',
          margin: [0, 10, 0, 5],
        },
        { table: { widths: [120, 'auto'], body: ensobradoRows } },
        { text: '', margin: [0, 10, 0, 0] },
        {
          text: 'Puente de medición',
          style: 'sectionHeader',
          margin: [0, 10, 0, 5],
        },
        { table: { widths: [200, 'auto'], body: puenteRows } },
        ...(observaciones
          ? [
              { text: '', margin: [0, 10, 0, 0] },
              {
                text: `Observaciones: ${observaciones}`,
                style: 'observaciones',
                margin: [0, 5, 0, 0],
              },
            ]
          : []),
      ],
      styles: {
        header: { fontSize: 16, bold: true, color: '#111111' },
        subheader: { fontSize: 11, color: '#666666' },
        sectionHeader: { fontSize: 12, bold: true, color: '#333333' },
        tableHeader: { bold: true, fontSize: 8, fillColor: '#f0f0f0', color: '#111111' },
        tableCell: { fontSize: 8, color: '#111111' },
        tableBold: { fontSize: 8, bold: true, color: '#111111' },
        observaciones: { fontSize: 9, italics: true, color: '#444444' },
      },
      defaultStyle: { font: 'Roboto' },
    };

    let pdfBuffer: Uint8Array;
    try {
      
      const pdfDoc = pdfMake.createPdf(docDefinition);
      pdfBuffer = await pdfDoc.getBuffer().then((buffer: Buffer) => new Uint8Array(buffer));
    } catch (e) {
      console.error('[PDF ERROR]', e);
      return c.json({ error: 'PDF generation failed', detail: String(e) }, 500);
    }

    return new Response(pdfBuffer as unknown as BodyInit, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="rendicion-${fechaStr}.pdf"`,
      },
    });
  },
);
