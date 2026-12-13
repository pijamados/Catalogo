/**
 * Worker de Pijamados - Catálogo
 * ----------------------------------
 * Este código corre en Cloudflare, NO en el navegador.
 * Es el único lugar donde vive el token de GitHub, así nunca queda
 * expuesto en una página web.
 *
 * Variables/secretos que hay que configurar en Cloudflare (Settings > Variables):
 *   - GITHUB_TOKEN     (secreto) -> Fine-grained PAT con permiso Contents: Read & write
 *   - ADMIN_PASSWORD   (secreto) -> la clave del panel de administración
 *   - GITHUB_REPO      (texto)   -> "usuario/nombre-del-repo"
 *   - GITHUB_BRANCH    (texto)   -> "main"
 *
 * Las categorías (Pijamas, Remeras, Mantas, etc.) viven en categorias.json.
 *
 * Sincronización con Mercado Libre: ver el bloque "SINCRONIZACIÓN CON MERCADO LIBRE" más abajo
 * (usa también ML_CLIENT_ID, ML_CLIENT_SECRET y el almacenamiento ML_KV).
 *
 * Cada producto en products.json tiene esta forma:
 *   {
 *     imagen: "pijama-dino_123.jpg",   // FOTO DE PORTADA, identifica al producto, no cambia salvo que se elija otra portada
 *     galeria: ["pijama-dino_123_1.jpg", "pijama-dino_123_2.jpg"],  // fotos adicionales (opcional)
 *     nombre: "Pijama Dino",
 *     precio: 15000,
 *     descripcion: "Pijama de algodón manga larga",
 *     categoria: "varon" | "mujer",     // género
 *     talles: ["6", "8", "10"]          // talles disponibles en stock
 *   }
 */

// TALLES: única lista a editar si algún día se suma otro talle (ej: "18" o "2"). Va en el orden en que se muestran.
// También hay que sumarlo en admin.html (TALLES_DISPONIBLES); el filtro de index.html se arma solo con los talles que existan.
const TALLES_ORDEN = ["4", "6", "8", "10", "12", "14", "16"];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

// ---- Control de "subrequests" (pedidos a otros servidores por ejecución) ----
// Cloudflare gratis permite 50 por ejecución; el plan pago, 1000. Contamos cada pedido para frenar a tiempo.
// Con el plan pago poné SUBREQUESTS_MAX = 900 en las variables del Worker.
let SUB_USADOS = 0;
function contarFetch(url, opciones) { SUB_USADOS++; return fetch(url, opciones); }
function subLimite(env) { return Number(env.SUBREQUESTS_MAX) > 0 ? Number(env.SUBREQUESTS_MAX) : 45; }
const SUB_RESERVA = 6;   // lo que hay que dejar libre para guardar products.json, KV, reintentos, etc.

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function limpiarTexto(texto) {
  return texto
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function limpiarTalles(talles) {
  if (!Array.isArray(talles)) return [];
  const permitidos = TALLES_ORDEN;
  return talles.map((t) => String(t).trim()).filter((t) => permitidos.includes(t));
}

async function githubRequest(env, path, options = {}) {
  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${path}`;
  const resp = await contarFetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "User-Agent": "pijamados-catalogo-worker",
      Accept: "application/vnd.github+json",
      ...(options.headers || {}),
    },
  });
  return resp;
}

async function getFile(env, path) {
  const resp = await githubRequest(env, path);
  if (resp.status === 404) return { exists: false, content: null, sha: null };
  if (!resp.ok) throw new Error(`No se pudo leer ${path}: ${resp.status} ${await resp.text()}`);
  const data = await resp.json();
  return { exists: true, sha: data.sha, contentBase64: data.content };
}

async function putFile(env, path, contentBase64, message, sha) {
  const body = {
    message,
    content: contentBase64,
    branch: env.GITHUB_BRANCH || "main",
  };
  if (sha) body.sha = sha;
  const resp = await githubRequest(env, path, {
    method: "PUT",
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`No se pudo guardar ${path}: ${resp.status} ${await resp.text()}`);
  return resp.json();
}

async function deleteFile(env, path, sha, message) {
  const resp = await githubRequest(env, path, {
    method: "DELETE",
    body: JSON.stringify({ message, sha, branch: env.GITHUB_BRANCH || "main" }),
  });
  return resp.ok;
}

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  bytes.forEach((b) => (binary += String.fromCharCode(b)));
  return btoa(binary);
}

function fromBase64Utf8(b64) {
  const binary = atob(b64.replace(/\n/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function leerProductos(env) {
  const file = await getFile(env, "products.json");
  if (!file.exists) return { productos: [], sha: null };
  const texto = fromBase64Utf8(file.contentBase64);
  return { productos: JSON.parse(texto), sha: file.sha };
}

async function guardarProductos(env, productos, sha, mensaje) {
  const contenido = toBase64Utf8(JSON.stringify(productos, null, 2));
  return putFile(env, "products.json", contenido, mensaje, sha);
}

function checkPassword(env, password) {
  return password && password === env.ADMIN_PASSWORD;
}

// Sube varias fotos nuevas (archivos siempre nuevos => nunca hay conflicto de sha) y devuelve sus nombres finales
async function subirFotos(env, nombreProducto, fotos) {
  const nombres = [];
  for (let i = 0; i < fotos.length; i++) {
    const f = fotos[i] || {};
    if (!f.base64) continue;
    const ext = (f.ext || "jpg").replace(".", "");
    const nombreArchivo = `${limpiarTexto(nombreProducto)}_${Date.now()}_${i}.${ext}`;
    await putFile(env, `img/${nombreArchivo}`, f.base64, `Sube foto: ${nombreProducto}`, null);
    nombres.push(nombreArchivo);
  }
  return nombres;
}

async function borrarFoto(env, nombreArchivo) {
  if (/^https?:\/\//i.test(nombreArchivo)) return;   // foto enlazada desde Mercado Libre: no hay archivo en GitHub
  const archivo = await getFile(env, `img/${nombreArchivo}`);
  if (archivo.exists) await deleteFile(env, `img/${nombreArchivo}`, archivo.sha, `Elimina foto: ${nombreArchivo}`);
}

const CATEGORIAS_DEFAULT = [
  { id: "pijamas", nombre: "Pijamas", genero: true, talles: true },
  { id: "remeras", nombre: "Remeras", genero: true, talles: true },
  { id: "mantas", nombre: "Mantas", genero: false, talles: false },
];

async function leerCategorias(env) {
  const file = await getFile(env, "categorias.json");
  if (!file.exists) return { categorias: CATEGORIAS_DEFAULT, sha: null };
  return { categorias: JSON.parse(fromBase64Utf8(file.contentBase64)), sha: file.sha };
}

async function guardarCategorias(env, categorias, sha, mensaje) {
  return putFile(env, "categorias.json", toBase64Utf8(JSON.stringify(categorias, null, 2)), mensaje, sha);
}

async function handleCategoriaAgregar(request, env) {
  const { password, nombre, genero, talles } = await request.json();
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  const limpio = String(nombre || "").trim();
  const id = limpiarTexto(limpio);
  if (!id) return jsonResponse({ error: "Escribí un nombre para la categoría" }, 400);

  for (let intento = 0; intento < 2; intento++) {
    const { categorias, sha } = await leerCategorias(env);
    if (categorias.some((c) => c.id === id)) return jsonResponse({ error: "Ya existe una categoría con ese nombre" }, 409);
    const nuevas = [...categorias, { id, nombre: limpio, genero: !!genero, talles: !!talles }];
    try {
      await guardarCategorias(env, nuevas, sha, `Nueva categoría: ${limpio}`);
      return jsonResponse({ ok: true, categorias: nuevas });
    } catch (e) {
      if (intento === 1) return jsonResponse({ error: "No se pudo guardar la categoría: " + e.message }, 500);
    }
  }
}

async function handleCategoriasListar(request, env) {
  const { password } = await request.json();
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  const { categorias } = await leerCategorias(env);
  return jsonResponse({ ok: true, categorias });
}

async function handleCategoriaEliminar(request, env) {
  const { password, id } = await request.json();
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);

  const { productos } = await leerProductos(env);
  if (productos.some((p) => (p.rubro || "pijamas") === id)) {
    return jsonResponse({ error: "La categoría tiene productos. Movelos o eliminalos primero." }, 400);
  }

  for (let intento = 0; intento < 2; intento++) {
    const { categorias, sha } = await leerCategorias(env);
    const nuevas = categorias.filter((c) => c.id !== id);
    if (nuevas.length === categorias.length) return jsonResponse({ error: "No se encontró esa categoría" }, 404);
    try {
      await guardarCategorias(env, nuevas, sha, `Categoría eliminada: ${id}`);
      return jsonResponse({ ok: true, categorias: nuevas });
    } catch (e) {
      if (intento === 1) return jsonResponse({ error: "No se pudo eliminar la categoría: " + e.message }, 500);
    }
  }
}

async function handleAgregar(request, env) {
  const body = await request.json();
  const { password, nombre, precio, descripcion, categoria, rubro, talles, fotos, portada } = body;

  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  if (!nombre || !precio || !Array.isArray(fotos) || fotos.length === 0) {
    return jsonResponse({ error: "Faltan datos (nombre, precio o al menos una foto)" }, 400);
  }

  const rubroId = String(rubro || "pijamas");
  const { categorias } = await leerCategorias(env);
  const rb = categorias.find((c) => c.id === rubroId);
  if (!rb) return jsonResponse({ error: "La categoría no existe" }, 400);

  // 1) Subir todas las fotos (archivos nuevos siempre => nunca hay conflicto)
  const nombresFotos = await subirFotos(env, nombre, fotos);
  if (nombresFotos.length === 0) return jsonResponse({ error: "No se pudo subir ninguna foto" }, 500);

  const idxPortada = Number.isInteger(portada) && portada >= 0 && portada < nombresFotos.length ? portada : 0;
  const imagenPortada = nombresFotos[idxPortada];
  const galeria = nombresFotos.filter((_, i) => i !== idxPortada);

  // 2) Agregar la entrada al products.json (con un reintento si alguien más escribió justo antes)
  for (let intento = 0; intento < 2; intento++) {
    const { productos, sha } = await leerProductos(env);
    productos.push({
      imagen: imagenPortada,
      galeria,
      rubro: rubroId,
      nombre: String(nombre).trim(),
      precio: isNaN(Number(precio)) ? String(precio) : Number(precio),
      descripcion: String(descripcion || "").trim(),
      categoria: rb.genero ? String(categoria || "").trim().toLowerCase() : "",
      talles: rb.talles ? limpiarTalles(talles) : [],
    });
    try {
      await guardarProductos(env, productos, sha, `Agregado producto: ${nombre}`);
      return jsonResponse({ ok: true, imagen: imagenPortada, galeria });
    } catch (e) {
      if (intento === 1) return jsonResponse({ error: "No se pudo guardar el producto: " + e.message }, 500);
      // si falló por sha desactualizado, reintenta leyendo de nuevo
    }
  }
}

async function handleEditar(request, env) {
  const body = await request.json();
  const { password, imagen, nombre, precio, descripcion, categoria, rubro, talles, fotosNuevas, eliminarFotos, portada } = body;

  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  if (!imagen) return jsonResponse({ error: "Falta indicar qué producto editar" }, 400);

  for (let intento = 0; intento < 2; intento++) {
    const { productos, sha } = await leerProductos(env);
    const idx = productos.findIndex((p) => p.imagen === imagen || (p.galeria || []).includes(imagen));
    if (idx === -1) return jsonResponse({ error: "No se encontró ese producto" }, 404);

    const actual = productos[idx];
    let fotosActuales = [actual.imagen, ...(actual.galeria || [])].filter(Boolean);

    // sacar las fotos marcadas para eliminar (y borrar el archivo real de GitHub)
    if (Array.isArray(eliminarFotos) && eliminarFotos.length) {
      for (const f of eliminarFotos) {
        if (fotosActuales.includes(f)) {
          fotosActuales = fotosActuales.filter((x) => x !== f);
          await borrarFoto(env, f);
        }
      }
    }

    // subir las fotos nuevas y sumarlas
    if (Array.isArray(fotosNuevas) && fotosNuevas.length) {
      const nuevos = await subirFotos(env, nombre || actual.nombre, fotosNuevas);
      fotosActuales = [...fotosActuales, ...nuevos];
    }

    if (fotosActuales.length === 0) {
      return jsonResponse({ error: "El producto necesita al menos una foto" }, 400);
    }

    // definir portada: la pedida si sigue existiendo, si no la que ya tenía, si no la primera disponible
    let nuevaPortada = actual.imagen;
    if (portada && fotosActuales.includes(portada)) nuevaPortada = portada;
    if (!fotosActuales.includes(nuevaPortada)) nuevaPortada = fotosActuales[0];

    const nuevaGaleria = fotosActuales.filter((f) => f !== nuevaPortada);

    productos[idx] = {
      ...actual,
      imagen: nuevaPortada,
      galeria: nuevaGaleria,
      fotosManual: (eliminarFotos?.length || fotosNuevas?.length) ? true : actual.fotosManual,
      portadaManual: (portada && portada !== actual.imagen) ? true : actual.portadaManual,
      rubro: rubro !== undefined ? String(rubro) : (actual.rubro || "pijamas"),
      nombre: nombre !== undefined ? String(nombre).trim() : actual.nombre,
      precio: precio !== undefined ? (isNaN(Number(precio)) ? String(precio) : Number(precio)) : actual.precio,
      descripcion: descripcion !== undefined ? String(descripcion).trim() : actual.descripcion,
      descManual: (descripcion !== undefined && String(descripcion).trim() !== String(actual.descripcion || "").trim()) ? true : actual.descManual,
      categoria: categoria !== undefined ? String(categoria).trim().toLowerCase() : actual.categoria,
      talles: talles !== undefined ? limpiarTalles(talles) : (actual.talles || []),
    };

    try {
      await guardarProductos(env, productos, sha, `Editado producto: ${productos[idx].nombre}`);
      return jsonResponse({ ok: true, imagen: nuevaPortada, galeria: nuevaGaleria });
    } catch (e) {
      if (intento === 1) return jsonResponse({ error: "No se pudo guardar los cambios: " + e.message }, 500);
      // si falló por sha desactualizado, reintenta leyendo de nuevo
    }
  }
}

async function handleVerificar(request, env) {
  const body = await request.json();
  const { password } = body;
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  return jsonResponse({ ok: true });
}

async function handleEliminar(request, env) {
  const body = await request.json();
  const { password, imagen } = body;

  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  if (!imagen) return jsonResponse({ error: "Falta indicar qué producto eliminar" }, 400);

  for (let intento = 0; intento < 2; intento++) {
    const { productos, sha } = await leerProductos(env);
    const producto = productos.find((p) => p.imagen === imagen);
    const nuevaLista = productos.filter((p) => p.imagen !== imagen);
    if (!producto) {
      return jsonResponse({ error: "No se encontró ese producto" }, 404);
    }
    try {
      await guardarProductos(env, nuevaLista, sha, `Eliminado producto (${imagen})`);
      try { await ignorarPublicaciones(env, (producto.ml || []).map((m) => m.id)); } catch (e) {}
      // borramos también todas sus fotos (portada + galería) para no acumular archivos sueltos
      const todasLasFotos = [producto.imagen, ...(producto.galeria || [])].filter(Boolean);
      for (const f of todasLasFotos) {
        await borrarFoto(env, f);
      }
      return jsonResponse({ ok: true });
    } catch (e) {
      if (intento === 1) return jsonResponse({ error: "No se pudo eliminar: " + e.message }, 500);
    }
  }
}

// =====================================================================
//  SINCRONIZACIÓN CON MERCADO LIBRE (stock y nombres)
// ---------------------------------------------------------------------
//  Corre solo cada 30 minutos (Cron Trigger) y también a pedido desde el panel.
//  - Lee tus publicaciones de Mercado Libre (activas y pausadas).
//  - Junta las publicaciones de un mismo diseño (una por talle) igual que en la importación.
//  - Actualiza en products.json: los talles con stock, el nombre y si el producto está agotado.
//  - Solo escribe en GitHub si hubo cambios (un único commit), para no saturar GitHub Pages.
//
//  Configuración extra en Cloudflare (ver instrucciones):
//    - ML_CLIENT_ID      (texto)   -> App ID de tu aplicación de Mercado Libre
//    - ML_CLIENT_SECRET  (secreto) -> Client Secret de tu aplicación
//    - ML_KV             (KV)      -> almacenamiento donde se guardan los tokens
//    - SYNC_NOMBRES      (texto, opcional) -> poné "no" para NO tocar los nombres
// =====================================================================

const ML_API = "https://api.mercadolibre.com";

function normalizarNombre(s) {
  return String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

// "Pijama Pikachu 8" -> { base: "Pijama Pikachu", talle: "8" }
function separarTitulo(titulo) {
  const t = String(titulo || "").trim();
  const m = t.match(new RegExp("\\s(" + TALLES_ORDEN.join("|") + ")\\s*$"));
  if (m) return { base: t.slice(0, m.index).trim(), talle: m[1] };
  // talle en el medio del título, después de "Niño/a", "Niña", "Nene", "Talle"... ej: "Buzo Canguro Niño/a 6 Marvel"
  const mid = t.match(/(ni[ñn]o\/a|ni[ñn]a\/o|ni[ñn]os?|ni[ñn]as?|nene|nena|talle)\s+(\d{1,2})(?=\s|$)/i);
  if (mid && TALLES_ORDEN.includes(mid[2])) {
    const base = (t.slice(0, mid.index + mid[1].length) + t.slice(mid.index + mid[0].length)).replace(/\s+/g, " ").trim();
    return { base, talle: mid[2] };
  }
  return { base: t, talle: null };
}

async function mlGuardarTokens(env, data, refreshAnterior) {
  const refresh = data.refresh_token || refreshAnterior;
  if (!refresh) {
    throw new Error("Mercado Libre no entregó el permiso de renovación. En tu aplicación tildá \"Refresh Token\" y volvé a conectar.");
  }
  const tokens = {
    access_token: data.access_token,
    refresh_token: refresh,
    expires_at: Date.now() + (Number(data.expires_in) || 21600) * 1000 - 120000,
    user_id: data.user_id,
  };
  await env.ML_KV.put("ml_tokens", JSON.stringify(tokens));
  return tokens;
}

async function mlPedirToken(env, params) {
  const resp = await contarFetch(`${ML_API}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ client_id: env.ML_CLIENT_ID, client_secret: env.ML_CLIENT_SECRET, ...params }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    throw new Error(`Mercado Libre rechazó la autorización (${data.error || resp.status}${data.message ? ": " + data.message : ""})`);
  }
  return mlGuardarTokens(env, data, params.refresh_token);
}

async function mlTokenValido(env) {
  if (!env.ML_KV) throw new Error("Falta conectar el almacenamiento ML_KV al Worker.");
  if (!env.ML_CLIENT_ID || !env.ML_CLIENT_SECRET) throw new Error("Faltan ML_CLIENT_ID / ML_CLIENT_SECRET en el Worker.");
  let t = await env.ML_KV.get("ml_tokens", "json");
  if (!t || !t.refresh_token) throw new Error("Mercado Libre todavía no está conectado.");
  if (t.access_token && t.expires_at && t.expires_at > Date.now()) return t;
  try {
    return await mlPedirToken(env, { grant_type: "refresh_token", refresh_token: t.refresh_token });
  } catch (e) {
    // si otra ejecución ya renovó el token en este momento, usamos el que quedó guardado
    const otro = await env.ML_KV.get("ml_tokens", "json");
    if (otro && otro.access_token && otro.expires_at > Date.now()) return otro;
    throw e;
  }
}

async function mlGet(token, path) {
  const resp = await contarFetch(ML_API + path, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  if (!resp.ok) {
    const detalle = await resp.text().catch(() => "");
    throw new Error(`Mercado Libre ${path.split("?")[0]} -> ${resp.status} ${detalle.slice(0, 250)}`);
  }
  return resp.json();
}

async function mlListarIds(token, userId, estado) {
  const ids = [];
  let scroll = null;
  for (let i = 0; i < 12; i++) {
    const r = await mlGet(token, `/users/${userId}/items/search?status=${estado}&search_type=scan&limit=100${scroll ? `&scroll_id=${scroll}` : ""}`);
    if (!r.results || !r.results.length) break;
    ids.push(...r.results);
    scroll = r.scroll_id;
    if (!scroll) break;
  }
  return ids;
}

// Modo liviano (sincronización): lista solo las activas y consulta además las publicaciones ya vinculadas a un producto
// (así se sabe si siguen activas, pausadas, cerradas o eliminadas). Las pausadas sin producto no hacen falta y ahorran
// muchos pedidos. Modo completo (informe): trae también todas las pausadas.
async function mlTraerPublicaciones(token, userId, idsVinculados, completo) {
  const listas = [await mlListarIds(token, userId, "active"), idsVinculados || []];
  if (completo) listas.push(await mlListarIds(token, userId, "paused"));
  const ids = [...new Set(listas.flat())];
  const items = new Map();
  const campos = ["status_code", "body.id", "body.title", "body.status", "body.available_quantity", "body.price", "body.pictures"].join(",");
  for (let i = 0; i < ids.length; i += 20) {
    const lote = ids.slice(i, i + 20);
    const r = await mlGet(token, `/items/bulk?ids=${lote.join(",")}&attributes=${campos}`);
    if (!Array.isArray(r)) throw new Error("Mercado Libre devolvió un formato inesperado; no se cambió nada.");
    for (const e of r) {
      const estado = e.status_code ?? e.code;
      if (estado !== undefined && estado !== 200) continue;
      if (!e.body || !e.body.id) {
        if (estado === 200) throw new Error("Mercado Libre devolvió publicaciones sin datos; no se cambió nada.");
        continue;
      }
      if (TITULOS_EXCLUIDOS.some((x) => x.test(e.body.title || ""))) continue;
      if (typeof e.body.available_quantity !== "number") throw new Error("Mercado Libre devolvió datos incompletos de stock; no se cambió nada.");
      items.set(e.body.id, { id: e.body.id, title: e.body.title, status: e.body.status, qty: e.body.available_quantity, price: e.body.price, pictures: (e.body.pictures || []).map((x) => ({ id: x.id, url: x.secure_url || x.url })).filter((x) => x.url) });
    }
  }
  return items;
}

// ---------------------------------------------------------------------
//  ACORTAR DESCRIPCIONES (mismas reglas que el script acortar-descripciones.mjs)
//  Solo toca descripciones largas (más de 200 caracteres) o con textos de Mercado Libre.
//  Las descripciones cortas y limpias, incluidas las escritas a mano, no se modifican.
// ---------------------------------------------------------------------
const DESC_LARGO = 200;
const DESC_SEPARADOR = " · ";
const DESC_BASURA = [
  /important/i, /tabla de talles/i, /verificar las medidas/i, /no realizar la compra/i,
  /cualquier duda/i, /consult/i, /retira/i, /caballito/i, /belgrano/i, /coordinaci/i,
  /previa/i, /podes /i, /pod[eé]s /i, /env[ií]o/i, /preguntas/i, /ultima foto|última foto/i,
  /^[\s\-_=]+$/, /mercado ?libre/i, /mercado ?pago/i, /whatsapp/i, /atenci[oó]n/i,
];

// Frases de relleno que se eliminan de TODAS las descripciones (calzas y buzos), incluso las editadas a mano
const DESC_QUITAR = /(de lycra frizada\.?\s*)?s[uú]per suaves? y abrigad[oa]s?\s*!*\s*hermosos dise[ñn]os,?\s*con los personajes que a (?:los|las) peques m[aá]s les gustan\s*!*/gi;
function sinFrasesViejas(texto) {
  return String(texto || "").replace(DESC_QUITAR, " ").replace(/\s{2,}/g, " ").replace(/^[\s·\-–,.]+|[\s·\-–,]+$/g, "").trim();
}
function quitarFrasesViejas(p) {
  const d = p.descripcion || "";
  const n = sinFrasesViejas(d);
  if (n === d) return false;
  p.descripcion = n;
  return true;
}

function limpiarDescripcion(texto, largo) {
  if (!texto) return texto;
  const partes = String(texto)
    .replace(/\r/g, "")
    .split(/\n|\*+|(?<=[.!?])\s+/)
    .map((x) => x.replace(/^[\s\-_=:;,.·•]+|[\s\-_=:;,]+$/g, "").replace(/\s+/g, " ").trim())
    .filter((x) => x.length > 2 && !DESC_BASURA.some((r) => r.test(x)));
  let salida = "";
  for (const p of partes) {
    const frase = /[.!?]$/.test(p) ? p : p + ".";
    if (salida && (salida + " " + frase).length > largo) break;
    if (!salida && frase.length > largo) {
      salida = frase.slice(0, largo).replace(/\s+\S*$/, "").replace(/[.,;:\s]+$/, "") + "…";
      break;
    }
    salida = salida ? salida + " " + frase : frase;
  }
  return salida;
}

// "Brilla en la oscuridad · Manga larga · Algodón peinado premium" o null si el producto no encaja
function tresCaracteristicas(p) {
  if ((p.rubro || "pijamas") !== "pijamas") return null;
  const nombre = String(p.nombre || "").toLowerCase();
  const todo = nombre + " " + String(p.descripcion || "").toLowerCase();
  if (/morley|t[eé]rmic/.test(nombre)) return null;
  const fullPrint = /full ?print/.test(todo);
  const brilla = /brilla/.test(todo);
  const estampa = brilla ? "Brilla en la oscuridad" : fullPrint ? "Full print" : null;
  const larga = /manga larga|pijamas? largos?/.test(nombre) || /manga larga/.test(todo);
  const corta = /manga corta|pijamas? cortos?/.test(nombre) || /manga corta/.test(todo);
  const manga = larga && !corta ? "Manga larga" : corta && !larga ? "Manga corta" : null;
  if (!estampa || !manga) return null;
  const material = fullPrint && !brilla ? "Spum importado de primera calidad" : "Algodón peinado premium";
  return [estampa, manga, material].join(DESC_SEPARADOR);
}

// Devuelve true si cambió la descripción del producto
function acortarDescripcion(p) {
  if (p.descManual) return false;   // la descripción fue editada a mano desde el panel: no se toca
  const d = p.descripcion || "";
  const sucia = DESC_BASURA.some((r) => r.test(d)) || /\*/.test(d);
  if (!(d.length > DESC_LARGO || sucia)) return false;
  const nueva = tresCaracteristicas(p) || limpiarDescripcion(d, DESC_LARGO);
  if (!nueva || nueva === d) return false;
  p.descripcion = nueva;
  return true;
}

// Copia al producto las fotos actuales de sus publicaciones activas. Devuelve true si cambió algo.
// No toca productos cuyas fotos cambiaste desde el panel. También reemplaza las fotos subidas como archivo;
// para conservarlas, poné en Cloudflare la variable FOTOS_ML = "no".
function actualizarFotos(p, publicaciones, reemplazarPropias) {
  if (p.fotosManual) return false;
  const actuales = [p.imagen, ...(p.galeria || [])].filter(Boolean);
  if (!reemplazarPropias && !actuales.every((f) => /^https?:\/\//i.test(f))) return false;
  const vistas = new Set();
  const urls = [];
  const activas = publicaciones.filter((it) => it.status === "active").sort((a, b) => a.id.localeCompare(b.id));
  for (const it of activas) for (const f of it.pictures || []) {
    const clave = f.id || f.url;
    if (!vistas.has(clave)) { vistas.add(clave); urls.push(f.url); }
  }
  if (!urls.length) return false;
  const portada = p.portadaManual && urls.includes(p.imagen) ? p.imagen : urls[0];
  const galeria = urls.filter((u) => u !== portada);
  if (portada === p.imagen && JSON.stringify(galeria) === JSON.stringify(p.galeria || [])) return false;
  p.imagen = portada;
  p.galeria = galeria;
  return true;
}

// Aplica los datos de Mercado Libre sobre la lista de productos. Devuelve el resumen de lo que cambió.
function aplicarSincronizacion(productos, items, sincNombres, ocultarSinML, ocultarTodosSinML, fotosTodas) {
  const cambiosSet = new Set();
  const sinPublicaciones = [];
  const usados = new Set();
  let descripciones = 0;

  // rubros con descripción fija (Buzos, Calzas) y género faltante según el diseño (Marvel, Minecraft, etc.)
  productos.forEach((p) => {
    const def = RUBROS_AUTO.find((x) => x.id === p.rubro);
    if (!def) return;
    if (quitarFrasesViejas(p)) { descripciones++; cambiosSet.add(p.nombre); }
    if (!def.genero && p.categoria) { p.categoria = ""; cambiosSet.add(p.nombre); }   // calzas y mantas no se separan por género
    if (def.descripcion && !p.descManual && p.descripcion !== def.descripcion) { p.descripcion = def.descripcion; cambiosSet.add(p.nombre); }
    if (def.genero && !p.categoria) { const g = generoDeProducto(p.nombre, p.rubro); if (g) { p.categoria = g; cambiosSet.add(p.nombre); } }
  });

  // descripciones: se revisan todos los productos, tengan o no publicación vinculada
  productos.forEach((p) => { if (!RUBROS_AUTO.some((x) => x.id === p.rubro) && quitarFrasesViejas(p)) { descripciones++; cambiosSet.add(p.nombre); } });
  productos.forEach((p) => { if (acortarDescripcion(p)) { descripciones++; cambiosSet.add(p.nombre); } });

  const porBase = new Map();   // nombre normalizado -> publicaciones
  for (const it of items.values()) {
    const k = normalizarNombre(separarTitulo(it.title).base);
    if (!porBase.has(k)) porBase.set(k, []);
    porBase.get(k).push(it);
  }

  // 1) los productos que ya tienen vínculo reclaman primero sus publicaciones
  const reclamadas = new Map();
  productos.forEach((p, i) => {
    const propias = (Array.isArray(p.ml) ? p.ml : []).map((m) => items.get(m.id)).filter(Boolean);
    reclamadas.set(i, propias);
    propias.forEach((it) => usados.add(it.id));
  });

  productos.forEach((p, i) => {
    let mios = reclamadas.get(i);
    // publicaciones nuevas del mismo diseño (por ejemplo, un talle recién publicado)
    const hermanas = (porBase.get(normalizarNombre(p.nombre)) || []).filter((it) => !usados.has(it.id));
    if (hermanas.length) { mios = [...mios, ...hermanas]; hermanas.forEach((it) => usados.add(it.id)); }

    if (!mios.length) {
      // La publicación ya no existe en Mercado Libre (cancelada/eliminada). Si el producto estaba vinculado, se oculta.
      const estabaVinculado = Array.isArray(p.ml) && p.ml.length > 0;
      if (ocultarSinML && (estabaVinculado || ocultarTodosSinML)) {
        if (p.agotado !== true) { p.agotado = true; cambiosSet.add(p.nombre); }
      } else {
        sinPublicaciones.push(p.nombre);
      }
      return;
    }

    const antes = JSON.stringify([p.ml, p.talles, p.agotado === true, p.nombre]);

    p.ml = mios.map((it) => ({ id: it.id, talle: separarTitulo(it.title).talle }));
    const disponibles = mios.filter((it) => it.status === "active" && it.qty > 0);
    const usaTalles = p.ml.some((m) => m.talle);
    if (usaTalles) {
      const conStock = new Set(disponibles.map((it) => separarTitulo(it.title).talle).filter(Boolean));
      p.talles = TALLES_ORDEN.filter((t) => conStock.has(t));
    }
    p.agotado = disponibles.length === 0;
    if (!p.agotado) delete p.agotado;   // solo se guarda cuando es true

    if (sincNombres) {
      const cuenta = new Map();
      mios.forEach((it) => { const b = separarTitulo(it.title).base; if (b) cuenta.set(b, (cuenta.get(b) || 0) + 1); });
      const mejor = [...cuenta.entries()].sort((a, b) => b[1] - a[1])[0];
      if (mejor) p.nombre = mejor[0];
    }

    const despues = JSON.stringify([p.ml, p.talles, p.agotado === true, p.nombre]);
    if (antes !== despues) cambiosSet.add(p.nombre);
    if (actualizarFotos(p, mios, fotosTodas)) cambiosSet.add(p.nombre);
  });

  const sinProducto = [...items.values()].filter((it) => it.status === "active" && !usados.has(it.id));
  return { cambios: [...cambiosSet], descripciones, sinPublicaciones, sinProducto };
}


// ---------------------------------------------------------------------
//  ALTA AUTOMÁTICA de publicaciones nuevas de Mercado Libre
//  Antes la sincronización solo actualizaba productos que ya existían en el catálogo.
//  Ahora, las publicaciones activas con stock que no pertenecen a ningún producto
//  se agregan solas (fotos, precio, descripción y talles).
//    - AUTO_CREAR (texto, opcional): poné "no" para desactivarlo.
//    - Sube TODAS las fotos de la publicación. Como Cloudflare limita los pedidos por ejecución,
//      entran unos pocos productos por corrida y el resto en las siguientes (cada 30 min).
//    - Si borrás un producto desde el panel, sus publicaciones quedan en una lista
//      de ignoradas para que no vuelva a aparecer solo.
// ---------------------------------------------------------------------
const MAX_NUEVOS_POR_CORRIDA = 30;
// Cada foto nueva usa 2 pedidos (bajarla de Mercado Libre y subirla a GitHub) y la descripción 1 más.
// Antes de crear cada producto se verifica que alcancen los pedidos que quedan en esta ejecución;
// si no alcanzan, el producto espera a la próxima corrida (cada 30 min).

function arrayBufferABase64(buf) {
  const bytes = new Uint8Array(buf);
  let binario = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binario += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binario);
}

// RUBROS que se agregan solos al catálogo. Cualquier otra publicación (trajes de baño, shorts, juguetes, etc.) se ignora.
// Si el rubro no existe en categorias.json, se crea solo. Para sumar otro rubro, agregá una línea acá.
//   id: identificador de la categoría | palabra: cómo se reconoce en el título | genero/talles: igual que en el panel
//   Las calzas llevan genero: false (son sin sexo, no se separan en Varón / Mujer). Los buzos sí se separan.
//   descripcion (opcional): texto fijo para todos los productos de ese rubro (si no, se acorta la de Mercado Libre)
const RUBROS_AUTO = [
  { id: "pijamas", nombre: "Pijamas", palabra: /\bpijamas?\b/, genero: true, talles: true },
  { id: "remeras", nombre: "Remeras", palabra: /\bremeras?\b/, genero: true, talles: true },
  { id: "mantas", nombre: "Mantas", palabra: /\b(mantas?|frazadas?)\b/, genero: false, talles: false },
  { id: "buzos", nombre: "Buzos", palabra: /\bbuzos?\b/, genero: true, talles: true, descripcion: "Otoño / Invierno - Micro Polar por fuera y piel / peluche por dentro" },
  { id: "calzas", nombre: "Calzas", palabra: /\bcalzas?\b/, genero: false, talles: true, descripcion: "Otoño / Invierno - Tiro Alto - Lycra frizada" },
];
// Publicaciones que se descartan por completo: no se cuentan ni aparecen en el informe.
const TITULOS_EXCLUIDOS = [/invitaci[oó]n/i];

function detectarRubro(titulo) {
  const t = normalizarNombre(titulo);
  const r = RUBROS_AUTO.find((x) => x.palabra.test(t));
  return r ? r.id : null;
}

// Rubro con el que se puede crear la publicación, o null (no es de los rubros, o es pijama/remera sin talle al final)
function rubroCreable(it) {
  const rubro = detectarRubro(it.title);
  if (!rubro) return null;
  const def = RUBROS_AUTO.find((x) => x.id === rubro);
  if (def.talles && !separarTitulo(it.title).talle) return null;
  return rubro;
}

// Género por personaje/diseño, para los títulos que no dicen niño ni niña. Agregá una línea por cada diseño.
const GENEROS_POR_PALABRA = [
  // VARÓN
  { palabra: /\bcars\b|\bmcqueen\b|\brayo\b/, genero: "varon" },
  { palabra: /\bpaw patrol\b|\bpatrulla canina\b/, genero: "varon" },
  { palabra: /\bminecraft\b|\bmarvel\b|\bavengers\b|\bspider ?man\b|\bhombre arana\b|\bhulk\b|\biron ?man\b|\bcapitan america\b|\bbatman\b|\bsuperman\b/, genero: "varon" },
  { palabra: /\bsonic\b|\bsuper mario\b|\bmario bros\b|\bhot wheels\b|\bdinosaurios?\b|\bfutbol\b/, genero: "varon" },
  // MUJER
  { palabra: /\bsnoopy\b/, genero: "mujer" },
  { palabra: /\bcin+amoro+l+\b|\bhello kitty\b|\bkuromi\b|\bmy melody\b|\bpompompurin\b/, genero: "mujer" },
  { palabra: /\bminnie\b|\bfrozen\b|\belsa\b|\bbarbie\b|\bpeppa\b|\bunicornios?\b|\bprincesas?\b|\bsirenas?\b/, genero: "mujer" },
];

function generoDeProducto(nombre, rubroId) {
  const g = detectarGenero(nombre);
  if (g) return g;
  const def = RUBROS_AUTO.find((x) => x.id === rubroId);
  return def && def.generoDefecto ? def.generoDefecto : "";
}

function detectarGenero(titulo) {
  const t = normalizarNombre(titulo);
  const porPalabra = GENEROS_POR_PALABRA.find((x) => x.palabra.test(t));
  if (porPalabra) return porPalabra.genero;
  if (/nino\/a|nina\/o|ninos y ninas|unisex/.test(t)) return "";
  if (/\b(nina|mujer|dama|femenin)/.test(t)) return "mujer";
  if (/\b(nino|varon|hombre|masculin)/.test(t)) return "varon";
  return "";
}

async function mlDescripcion(env, itemId) {
  try {
    const tokens = await mlTokenValido(env);
    const d = await mlGet(tokens.access_token, `/items/${itemId}/description`);
    return d.plain_text || "";
  } catch (e) { return ""; }
}

async function leerIgnoradas(env) {
  if (!env.ML_KV) return new Set();
  const lista = await env.ML_KV.get("ml_ignoradas", "json");
  return new Set(Array.isArray(lista) ? lista : []);
}

async function ignorarPublicaciones(env, ids) {
  if (!env.ML_KV || !ids || !ids.length) return;
  const actual = await leerIgnoradas(env);
  ids.forEach((i) => actual.add(i));
  await env.ML_KV.put("ml_ignoradas", JSON.stringify([...actual]));
}

// `preparados` guarda lo ya subido a GitHub para que un reintento no vuelva a subir las fotos.
async function crearProductosNuevos(env, sinProducto, productos, categorias, preparados) {
  if (String(env.AUTO_CREAR || "si").toLowerCase() === "no") return [];
  const ignoradas = await leerIgnoradas(env);
  const grupos = new Map();
  for (const it of sinProducto) {
    if (it.status !== "active" || !(it.qty > 0) || ignoradas.has(it.id) || !rubroCreable(it)) continue;
    const base = separarTitulo(it.title).base;
    const k = normalizarNombre(base);
    if (!k) continue;
    if (!grupos.has(k)) grupos.set(k, { base, items: [] });
    grupos.get(k).items.push(it);
  }

  const creados = [];
  for (const [k, g] of [...grupos.entries()].slice(0, MAX_NUEVOS_POR_CORRIDA)) {
    let listo = preparados.get(k);
    if (!listo) {
      // Todas las fotos del diseño (sin repetir las que comparten varias publicaciones/talles).
      // Las fotos NO se descargan ni se suben a GitHub: la página usa directamente los links de Mercado Libre.
      // Así no se gastan pedidos de Cloudflare por foto y entran todas, aunque tengas el plan gratis.
      const vistas = new Set();
      const urls = [];
      for (const it of g.items) for (const f of it.pictures || []) {
        const clave = f.id || f.url;
        if (!vistas.has(clave)) { vistas.add(clave); urls.push(f.url); }
      }
      if (!urls.length) continue;
      // solo se gasta 1 pedido por producto (la descripción); si no queda margen, sigue en la próxima corrida
      if (subLimite(env) - SUB_USADOS - SUB_RESERVA < 1) break;
      listo = { nombresFotos: urls, descripcionML: await mlDescripcion(env, g.items[0].id) };
      preparados.set(k, listo);
    }

    const rubro = detectarRubro(g.base);
    const cat = categorias.find((c) => c.id === rubro) || {};
    const defR = RUBROS_AUTO.find((x) => x.id === rubro) || {};
    const talles = g.items.map((it) => separarTitulo(it.title).talle).filter(Boolean);
    const precios = g.items.map((it) => Number(it.price)).filter((n) => n > 0);

    const nuevo = {
      imagen: listo.nombresFotos[0],
      galeria: listo.nombresFotos.slice(1),
      rubro,
      nombre: g.base,
      precio: precios.length ? Math.min(...precios) : 0,
      descripcion: listo.descripcionML,
      categoria: (cat.genero || defR.genero) ? generoDeProducto(g.base, rubro) : "",
      talles: (cat.talles || defR.talles) ? TALLES_ORDEN.filter((t) => talles.includes(t)) : [],
      ml: g.items.map((it) => ({ id: it.id, talle: separarTitulo(it.title).talle })),
    };
    nuevo.descripcion = sinFrasesViejas(nuevo.descripcion);
    // misma regla de "acortar descripciones" que se usa con el resto del catálogo
    const corta = tresCaracteristicas(nuevo) || limpiarDescripcion(nuevo.descripcion, DESC_LARGO);
    const defRubro = RUBROS_AUTO.find((x) => x.id === rubro) || {};
    nuevo.descripcion = defRubro.descripcion || corta || "";
    productos.push(nuevo);
    creados.push(g.base);
  }
  return creados;
}

async function sincronizarML(env) {
  SUB_USADOS = 0;
  const resumen = { fecha: new Date().toISOString(), ok: false, publicaciones: 0, productos: 0, cambios: 0, descripcionesAcortadas: 0, detalleCambios: [], sinPublicaciones: [], publicacionesNuevas: 0, ejemplosNuevas: [], productosCreados: [], categoriasCreadas: [], fotosLimitadas: [], pedidos: 0, error: null };
  try {
    // Si Mercado Libre falla, no se toca nada de stock ni nombres, pero igual se acortan las descripciones
    let items = new Map();
    let errorML = null;
    const lectura = await leerProductos(env);
    const idsVinculados = lectura.productos.flatMap((p) => (p.ml || []).map((m) => m.id));
    try {
      const tokens = await mlTokenValido(env);
      let userId = tokens.user_id;
      if (!userId) userId = (await mlGet(tokens.access_token, "/users/me")).id;
      items = await mlTraerPublicaciones(tokens.access_token, userId, idsVinculados, false);
      if (items.size === 0) throw new Error("Mercado Libre devolvió 0 publicaciones; no se cambió stock ni nombres.");
    } catch (e) {
      errorML = e.message;
      items = new Map();
    }
    resumen.publicaciones = items.size;

    const sincNombres = String(env.SYNC_NOMBRES || "si").toLowerCase() !== "no";

    const preparados = new Map();
    for (let intento = 0; intento < 2; intento++) {
      const { productos, sha } = intento === 0 ? lectura : await leerProductos(env);
      const r = aplicarSincronizacion(productos, items, sincNombres, !errorML, String(env.OCULTAR_SIN_ML || "no").toLowerCase() === "si", String(env.FOTOS_ML || "").toLowerCase() !== "no");
      let creados = [];
      const candidatas = r.sinProducto.filter((it) => it.status === "active" && it.qty > 0 && rubroCreable(it));
      const hayAuto = productos.some((p) => RUBROS_AUTO.some((x) => x.id === p.rubro));
      if (!errorML && (candidatas.length || hayAuto)) {
        const lec = await leerCategorias(env);
        // si una categoría automática quedó sin género o sin talles (por ejemplo creada a mano), se corrige
        let corregidas = false;
        let categorias = lec.categorias.map((c) => {
          const d = RUBROS_AUTO.find((x) => x.id === c.id);
          if (d && ((!!d.genero !== !!c.genero) || (d.talles && !c.talles))) { corregidas = true; return { ...c, genero: !!d.genero, talles: !!(c.talles || d.talles) }; }
          return c;
        });
        const faltantes = [...new Set(candidatas.map((it) => detectarRubro(it.title)))].filter((id) => !categorias.some((c) => c.id === id));
        if (faltantes.length) {   // categorías nuevas (ej: Buzos, Calzas) se crean solas
          categorias = [...categorias, ...faltantes.map((id) => { const d = RUBROS_AUTO.find((x) => x.id === id); return { id, nombre: d.nombre, genero: d.genero, talles: d.talles }; })];
          resumen.categoriasCreadas = faltantes;
        }
        if (faltantes.length || corregidas) {
          await guardarCategorias(env, categorias, lec.sha, `Categorías automáticas: ${faltantes.length ? "nuevas " + faltantes.join(", ") : "corregidas"}`);
        }
        if (candidatas.length) creados = await crearProductosNuevos(env, r.sinProducto, productos, categorias, preparados);
      }
      resumen.productos = productos.length;
      resumen.cambios = r.cambios.length + creados.length;
      resumen.productosCreados = creados;
      resumen.descripcionesAcortadas = r.descripciones;
      resumen.detalleCambios = r.cambios.slice(0, 30);
      resumen.sinPublicaciones = r.sinPublicaciones.slice(0, 30);
      const pendientes = r.sinProducto.filter((it) => it.status === "active" && it.qty > 0 && rubroCreable(it) && !creados.some((n) => normalizarNombre(n) === normalizarNombre(separarTitulo(it.title).base)));
      resumen.publicacionesNuevas = pendientes.length;
      resumen.ejemplosNuevas = pendientes.slice(0, 10).map((it) => it.title);
      // publicaciones activas que se descartan en silencio y el motivo (para saber por qué no aparece un diseño)
      const ignor = await leerIgnoradas(env);
      const conocida = (t) => GENEROS_POR_PALABRA.some((x) => x.palabra.test(normalizarNombre(t)));
      resumen.noCreadas = r.sinProducto.filter((it) => it.status === "active" && !rubroCreable(it) && (detectarRubro(it.title) || conocida(it.title))).slice(0, 10).map((it) => {
        let motivo;
        if (ignor.has(it.id)) motivo = "está marcada como ignorada";
        else if (!(it.qty > 0)) motivo = "no tiene stock";
        else if (!detectarRubro(it.title)) motivo = "el título no dice pijama, remera, manta, buzo ni calza";
        else motivo = "el título no termina con el talle (ej: ... 6)";
        return `${it.title} (${motivo})`;
      });
      pendientes.forEach((it) => { if (ignor.has(it.id)) (resumen.noCreadas = resumen.noCreadas || []).push(`${it.title} (está marcada como ignorada)`); });
      if (!r.cambios.length && !creados.length) break;   // nada que guardar: no se hace ningún commit
      try {
        await guardarProductos(env, productos, sha, `Sincronización automática (${r.cambios.length} actualizados, ${creados.length} nuevos)`);
        break;
      } catch (e) {
        if (intento === 1) throw e;   // si falló por un cambio simultáneo, reintenta leyendo de nuevo
      }
    }
    resumen.pedidos = SUB_USADOS;
    resumen.ok = !errorML;
    resumen.error = errorML;
  } catch (e) {
    resumen.error = e.message;
  }
  if (env.ML_KV) await env.ML_KV.put("ml_ultimo", JSON.stringify(resumen));
  return resumen;
}

async function handleMLConectar(request, env) {
  const { password, code, redirect_uri } = await request.json();
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  if (!code) return jsonResponse({ error: "Falta el código de Mercado Libre" }, 400);
  if (!env.ML_KV || !env.ML_CLIENT_ID || !env.ML_CLIENT_SECRET) {
    return jsonResponse({ error: "Faltan ML_KV, ML_CLIENT_ID o ML_CLIENT_SECRET en la configuración del Worker" }, 500);
  }
  const limpio = String(code).match(/TG-[A-Za-z0-9\-]+/);
  try {
    await mlPedirToken(env, { grant_type: "authorization_code", code: limpio ? limpio[0] : String(code).trim(), redirect_uri: redirect_uri || "https://www.google.com" });
  } catch (e) {
    return jsonResponse({ error: e.message }, 400);
  }
  return jsonResponse({ ok: true });
}


// ---------- Informe de sincronización (para bajar en Excel desde el panel) ----------
// No modifica nada: simula la sincronización y devuelve el estado de cada publicación y de cada producto.
async function handleMLInforme(request, env) {
  const { password } = await request.json();
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  SUB_USADOS = 0;

  const tokens = await mlTokenValido(env);
  let userId = tokens.user_id;
  if (!userId) userId = (await mlGet(tokens.access_token, "/users/me")).id;
  const { productos } = await leerProductos(env);
  const { categorias } = await leerCategorias(env);
  const items = await mlTraerPublicaciones(tokens.access_token, userId, productos.flatMap((p) => (p.ml || []).map((m) => m.id)), true);
  const ignoradas = await leerIgnoradas(env);

  const antes = JSON.parse(JSON.stringify(productos));
  const sincNombres = String(env.SYNC_NOMBRES || "si").toLowerCase() !== "no";
  const r = aplicarSincronizacion(productos, items, sincNombres, true, String(env.OCULTAR_SIN_ML || "no").toLowerCase() === "si", String(env.FOTOS_ML || "").toLowerCase() !== "no");

  const dueño = new Map();   // id de publicación -> índice de producto
  productos.forEach((p, i) => (p.ml || []).forEach((m) => dueño.set(m.id, i)));

  const publicaciones = [...items.values()].map((it) => {
    const { base, talle } = separarTitulo(it.title);
    const i = dueño.get(it.id);
    const activa = it.status === "active";
    let producto = "", resultado = "", obs = "";
    if (i !== undefined) {
      producto = productos[i].nombre;
      const usaTalles = (productos[i].rubro || "pijamas") !== "mantas";
      if (!activa) resultado = "Vinculada · pausada (no se muestra ese talle)";
      else if (it.qty <= 0) resultado = "Vinculada · sin stock (no se muestra ese talle)";
      else resultado = "Vinculada · activa con stock (se muestra)";
      if (usaTalles && !talle) obs = "No se detectó el talle en el título. El título debe terminar en un talle (" + TALLES_ORDEN.join(", ") + "), ej: \"" + base + " 4\". Si tiene variaciones de talle en una sola publicación, no se puede leer el stock por talle.";
    } else if (ignoradas.has(it.id)) {
      resultado = "Sin vincular · ignorada (borraste su producto del panel)";
    } else if (activa && it.qty > 0) {
      const rubro = detectarRubro(it.title);
      if (!rubro) {
        resultado = "Sin vincular · rubro que no se sube a la página (se ignora a propósito)";
      } else if (!rubroCreable(it)) {
        resultado = "Sin vincular · " + rubro + " sin talle detectable en el título";
        obs = "No se puede crear: el título debe terminar en un talle (" + TALLES_ORDEN.join(", ") + ") o tener \"Niño/a 6\", \"Talle 6\".";
      } else {
        resultado = "Sin vincular · pendiente de crear en el catálogo (diseño nuevo)";
        obs = "Se crea sola en la próxima sincronización, según los pedidos que permita Cloudflare.";
      }
    } else {
      resultado = "Sin vincular · " + (activa ? "sin stock" : "pausada") + " (no se muestra)";
    }
    return { id: it.id, titulo: it.title, estado: it.status, stock: it.qty, nombreBase: base, talleDetectado: talle || "", producto, resultado, observaciones: obs };
  });

  const cambiaron = new Set(r.cambios);
  const filasProductos = productos.map((p, i) => {
    const a = antes[i] || {};
    const pubs = (p.ml || []).map((m) => items.get(m.id)).filter(Boolean);
    const detalle = pubs.map((it) => `${it.id} (talle ${separarTitulo(it.title).talle || "?"}, ${it.status}, stock ${it.qty})`).join(" | ");
    let estado;
    if (!(p.ml && p.ml.length) && !pubs.length) estado = "Sin publicación vinculada (no se actualiza)";
    else if (!pubs.length) estado = "Publicaciones ya no existen en ML → oculto";
    else if (cambiaron.has(a.nombre) || cambiaron.has(p.nombre)) estado = "Se actualizó en esta simulación";
    else estado = "Al día (sin cambios pendientes)";
    return {
      nombre: p.nombre, rubro: p.rubro || "pijamas", genero: p.categoria || "",
      visible: p.agotado ? "No" : "Sí",
      tallesAntes: (a.talles || []).join(", "), tallesAhora: (p.talles || []).join(", "),
      publicacionesVinculadas: pubs.length, detallePublicaciones: detalle, estado,
    };
  });

  return jsonResponse({
    ok: true, fecha: new Date().toISOString(),
    totales: { publicaciones: items.size, productos: productos.length, pedidos: SUB_USADOS },
    publicaciones, productos: filasProductos,
  });
}

async function handleMLEstado(request, env) {
  const { password } = await request.json();
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  if (!env.ML_KV) return jsonResponse({ configurado: false, conectado: false, ultimo: null });
  const tokens = await env.ML_KV.get("ml_tokens", "json");
  const ultimo = await env.ML_KV.get("ml_ultimo", "json");
  return jsonResponse({ configurado: !!(env.ML_CLIENT_ID && env.ML_CLIENT_SECRET), conectado: !!(tokens && tokens.refresh_token), ultimo });
}

async function handleMLSincronizar(request, env) {
  const { password } = await request.json();
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  return jsonResponse(await sincronizarML(env));
}


// ---------- Promo emergente (imagen en img/ + promo.json en el repositorio) ----------
async function handlePromoGuardar(request, env) {
  const { password, activa, imagen, dias } = await request.json();
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  const d = Math.min(Math.max(Math.floor(Number(dias) || 0), 0), 365);
  const actual = await getFile(env, "promo.json");
  const previa = actual.exists ? JSON.parse(fromBase64Utf8(actual.contentBase64)) : {};
  let nombreImagen = previa.imagen || null;
  if (imagen && imagen.base64) {
    const ext = String(imagen.ext || "jpg").replace(".", "").toLowerCase();
    nombreImagen = `promo_${Date.now()}.${ext}`;
    await putFile(env, `img/${nombreImagen}`, imagen.base64, "Sube imagen de la promo", null);
    if (previa.imagen) { try { await borrarFoto(env, previa.imagen); } catch (e) {} }
  }
  if (activa && !nombreImagen) return jsonResponse({ error: "Falta la imagen de la promo" }, 400);
  const promo = {
    activa: !!activa,
    imagen: nombreImagen,
    id: Date.now(),                                   // cambia en cada publicación: vuelve a aparecerle a quien ya la cerró
    hasta: activa && d > 0 ? Date.now() + d * 86400000 : null,
  };
  await putFile(env, "promo.json", toBase64Utf8(JSON.stringify(promo, null, 2)), activa ? "Promo activada" : "Promo desactivada", actual.exists ? actual.sha : null);
  return jsonResponse({ ok: true, promo });
}

// ---------- Catálogo en PDF ----------
// El PDF se convierte a imágenes (una por página) en el navegador del panel; acá solo se guardan.
// Cada página va en un pedido aparte (así no se pasa el límite de pedidos de Cloudflare) y al final
// catalogo.json indica qué páginas forman el catálogo vigente. Las páginas del catálogo anterior se borran.
const RE_PAGINA_CATALOGO = /^catalogo_[A-Za-z0-9_-]+\.jpg$/;

async function handleCatalogoPagina(request, env) {
  const { password, lote, indice, imagen } = await request.json();
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  const loteLimpio = String(lote || "").replace(/[^0-9]/g, "");
  const i = Math.floor(Number(indice));
  if (!loteLimpio || !(i >= 0 && i < 200) || !imagen || !imagen.base64) {
    return jsonResponse({ error: "Faltan datos de la página del catálogo" }, 400);
  }
  const nombre = `catalogo_${loteLimpio}_${String(i + 1).padStart(3, "0")}.jpg`;
  try {
    await putFile(env, `img/${nombre}`, imagen.base64, `Catálogo: página ${i + 1}`, null);
  } catch (e) {
    // si un reintento encuentra la página ya subida, se pisa en vez de fallar
    const ya = await getFile(env, `img/${nombre}`);
    if (!ya.exists) throw e;
    await putFile(env, `img/${nombre}`, imagen.base64, `Catálogo: página ${i + 1}`, ya.sha);
  }
  return jsonResponse({ ok: true, nombre });
}

async function leerCatalogo(env) {
  const f = await getFile(env, "catalogo.json");
  if (!f.exists) return { catalogo: {}, sha: null };
  return { catalogo: JSON.parse(fromBase64Utf8(f.contentBase64)), sha: f.sha };
}

// Publica un catálogo nuevo (con "paginas") o solo lo muestra/oculta (con "activo") y cambia el texto del botón (con "titulo")
async function handleCatalogoPublicar(request, env) {
  const { password, paginas, titulo, activo } = await request.json();
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);

  let lista = null;
  if (Array.isArray(paginas)) {
    lista = paginas.map(String).filter((n) => RE_PAGINA_CATALOGO.test(n));
    if (!lista.length) return jsonResponse({ error: "El catálogo no tiene páginas" }, 400);
  }

  for (let intento = 0; intento < 2; intento++) {
    const { catalogo, sha } = await leerCatalogo(env);
    const nuevo = { ...catalogo };
    if (lista) { nuevo.paginas = lista; nuevo.id = Date.now(); }
    if (titulo !== undefined) nuevo.titulo = String(titulo).trim().slice(0, 40) || "Catálogo por pedido";
    if (!nuevo.titulo) nuevo.titulo = "Catálogo por pedido";
    if (activo !== undefined) nuevo.activo = !!activo;
    if (nuevo.activo && !(nuevo.paginas || []).length) return jsonResponse({ error: "Primero subí un PDF" }, 400);
    try {
      await putFile(env, "catalogo.json", toBase64Utf8(JSON.stringify(nuevo, null, 2)), nuevo.activo ? "Catálogo publicado" : "Catálogo oculto", sha);
      const previas = lista ? (catalogo.paginas || []).filter((n) => !lista.includes(n)) : [];
      return jsonResponse({ ok: true, catalogo: nuevo, previas });
    } catch (e) {
      if (intento === 1) return jsonResponse({ error: "No se pudo guardar el catálogo: " + e.message }, 500);
    }
  }
}

// Borra páginas de catálogos anteriores (de a pocas por pedido). Solo acepta archivos catalogo_*.jpg
async function handleCatalogoBorrar(request, env) {
  const { password, archivos } = await request.json();
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  const lista = (Array.isArray(archivos) ? archivos : []).map(String).filter((n) => RE_PAGINA_CATALOGO.test(n)).slice(0, 15);
  let borrados = 0;
  for (const n of lista) {
    try { await borrarFoto(env, n); borrados++; } catch (e) {}
  }
  return jsonResponse({ ok: true, borrados });
}

// Elimina el catálogo: lo saca de la página y devuelve las páginas para que el panel las borre de a pocas
async function handleCatalogoEliminar(request, env) {
  const { password } = await request.json();
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  for (let intento = 0; intento < 2; intento++) {
    const { catalogo, sha } = await leerCatalogo(env);
    const previas = (catalogo.paginas || []).filter((n) => RE_PAGINA_CATALOGO.test(n));
    const nuevo = { activo: false, titulo: catalogo.titulo || "Catálogo por pedido", paginas: [], id: Date.now() };
    try {
      await putFile(env, "catalogo.json", toBase64Utf8(JSON.stringify(nuevo, null, 2)), "Catálogo eliminado", sha);
      return jsonResponse({ ok: true, previas });
    } catch (e) {
      if (intento === 1) return jsonResponse({ error: "No se pudo eliminar el catálogo: " + e.message }, 500);
    }
  }
}

async function handleCatalogoEstado(request, env) {
  const { password } = await request.json();
  if (!checkPassword(env, password)) return jsonResponse({ error: "Clave incorrecta" }, 401);
  const { catalogo } = await leerCatalogo(env);
  return jsonResponse({ ok: true, catalogo });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    try {
      if (request.method === "POST" && url.pathname === "/verificar") {
        return await handleVerificar(request, env);
      }
      if (request.method === "POST" && url.pathname === "/categorias-listar") {
        return await handleCategoriasListar(request, env);
      }
      if (request.method === "POST" && url.pathname === "/categorias-agregar") {
        return await handleCategoriaAgregar(request, env);
      }
      if (request.method === "POST" && url.pathname === "/categorias-eliminar") {
        return await handleCategoriaEliminar(request, env);
      }
      if (request.method === "POST" && url.pathname === "/agregar") {
        return await handleAgregar(request, env);
      }
      if (request.method === "POST" && url.pathname === "/editar") {
        return await handleEditar(request, env);
      }
      if (request.method === "POST" && url.pathname === "/eliminar") {
        return await handleEliminar(request, env);
      }
      if (request.method === "POST" && url.pathname === "/ml-conectar") {
        return await handleMLConectar(request, env);
      }
      if (request.method === "POST" && url.pathname === "/ml-estado") {
        return await handleMLEstado(request, env);
      }
      if (request.method === "POST" && url.pathname === "/promo-guardar") {
        return await handlePromoGuardar(request, env);
      }
      if (request.method === "POST" && url.pathname === "/ml-informe") {
        return await handleMLInforme(request, env);
      }
      if (request.method === "POST" && url.pathname === "/ml-sincronizar") {
        return await handleMLSincronizar(request, env);
      }
      if (request.method === "POST" && url.pathname === "/catalogo-pagina") {
        return await handleCatalogoPagina(request, env);
      }
      if (request.method === "POST" && url.pathname === "/catalogo-publicar") {
        return await handleCatalogoPublicar(request, env);
      }
      if (request.method === "POST" && url.pathname === "/catalogo-borrar") {
        return await handleCatalogoBorrar(request, env);
      }
      if (request.method === "POST" && url.pathname === "/catalogo-eliminar") {
        return await handleCatalogoEliminar(request, env);
      }
      if (request.method === "POST" && url.pathname === "/catalogo-estado") {
        return await handleCatalogoEstado(request, env);
      }
      return jsonResponse({ error: "Ruta no encontrada" }, 404);
    } catch (e) {
      return jsonResponse({ error: "Error inesperado: " + e.message }, 500);
    }
  },

  // Se ejecuta solo según el Cron Trigger (cada 30 minutos)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sincronizarML(env));
  },
};
