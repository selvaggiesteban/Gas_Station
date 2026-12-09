const fs = require('fs');

const content = fs.readFileSync('C:\\Users\\Esteban Selvaggi\\Desktop\\AI_Agent\\Gas_Station\\src\\routes\\operativa.ts', 'utf8');

const oldMiddleware = `// El playero solo entra a /operativa y a la rendición del turno.
// Caja, ventas, actividades, sorteo y resumen diario son del admin.
async function playeroSoloRendicion(
  c: Context<AppEnv>,
  next: Next,
): Promise<Response | void> {
  const user = c.get('user');
  if (user?.role === 'store_manager') {
    const path = c.req.path;
    if (path !== '/operativa' && !path.startsWith('/operativa/rendicion')) {
      return render(
        c,
        'Sin permiso',
        \`<div class="card">
          <h1>No tenés permiso para ver esta sección</h1>
          <p class="muted">Tu rol actual: Playero. Esta sección es solo del administrador.</p>
          <a class="btn" href="/app">Volver al inicio</a>
        </div>\`,
        { status: 403 },
      );
    }
  }
  await next();
}`;

const newMiddleware = `// El playero (store_manager) entra a /operativa, /operativa/ordenes y /operativa/rendicion*.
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
        \`<div class="card">
          <h1>No tenés permiso para ver esta sección</h1>
          <p class="muted">Tu rol actual: Playero. Esta sección es solo del administrador.</p>
          <a class="btn" href="/app">Volver al inicio</a>
        </div>\`,
        { status: 403 },
      );
    }
  }
  await next();
}`;

if (content.includes(oldMiddleware)) {
  const newContent = content.replace(oldMiddleware, newMiddleware);
  fs.writeFileSync('C:\\Users\\Esteban Selvaggi\\Desktop\\AI_Agent\\Gas_Station\\src\\routes\\operativa.ts', newContent, 'utf8');
  console.log('Replaced successfully');
} else {
  console.log('Old middleware not found - searching for partial...');
  if (content.includes("path !== '/operativa' && !path.startsWith('/operativa/rendicion')")) {
    console.log('Found the condition line');
  }
}