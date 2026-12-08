// Registro de Service Worker para PWA
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(err => console.log("SW registration failed: ", err));
    });
}

// Usamos la API KEY del archivo config.js (que no se sube a GitHub)
const API_KEY = window.CONFIG.TMDB_API_KEY;

// Inicializar PocketBase
const pb = new PocketBase(window.CONFIG.PB_URL);
pb.autoCancellation(false); // Desactivar auto-cancelado para evitar errores de peticiones simultáneas

let peliculaActual = null; // Estado de la película abierta
let syncQueue = Promise.resolve(); // Cola de promesas secuencial
let pendingRecords = 0; // Contador de peticiones activas
let ratingSeleccionado = 0;
let pestañaActiva = 'pendiente'; // Pestaña activa inicial
let misPeliculas = []; // Última carga de la colección (para las estadísticas)

// Una película vista puede estar a la vez «En casa» y «En el cine» (como en MiDVDPedia):
// 'estado' guarda solo un valor, así que también cuentan los visionados num_casa / num_cine.
function estadoDe(r) {
    return r.estado || 'Pendiente';
}
// Nº de veces vista en cada sitio (si el estado lo dice pero no hay contador, cuenta como 1)
function vecesEnCasa(r) {
    return Math.max(r.num_casa || 0, r.estado === 'En casa' ? 1 : 0);
}
function vecesEnCine(r) {
    return Math.max(r.num_cine || 0, r.estado === 'En el cine' ? 1 : 0);
}
function vistaEnCasa(r) {
    return estadoDe(r) !== 'Pendiente' && vecesEnCasa(r) > 0;
}
function vistaEnCine(r) {
    return estadoDe(r) !== 'Pendiente' && vecesEnCine(r) > 0;
}
// --- PIEZAS DE INTERFAZ ---

// Icono SVG del sprite de index.html (<symbol id="i-nombre">)
function icono(nombre, clase = '') {
    return `<svg class="icon ${clase}" aria-hidden="true"><use href="#i-${nombre}"/></svg>`;
}

function escaparHtml(texto) {
    return String(texto ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Carátula de reserva, sin servicios externos: degradado con la inicial del título
function posterVacio(titulo) {
    const inicial = escaparHtml((String(titulo || '').trim()[0] || '?').toUpperCase());
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 750"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#e0e7ff"/><stop offset="1" stop-color="#f1f5f9"/></linearGradient></defs><rect width="500" height="750" fill="url(#g)"/><text x="250" y="450" text-anchor="middle" font-family="Inter, system-ui, sans-serif" font-size="220" font-weight="800" fill="#a5b4fc">${inicial}</text></svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

// Las carátulas se guardan en w500; en tamaño pequeño basta una versión menor de TMDB
// (con cientos de carátulas, w500 llena la memoria de Safari en el iPhone)
function posterMiniatura(url, tamaño = 'w342') {
    return String(url || '').replace(/(image\.tmdb\.org\/t\/p\/)(w500|w780|original)\//, `$1${tamaño}/`);
}

// Pone la carátula en un <img>; si no hay o no carga, la de reserva
function prepararPoster(img, src, titulo) {
    img.onerror = () => { img.onerror = null; img.src = posterVacio(titulo); };
    img.src = src || posterVacio(titulo);
}

// --- DIRECCIÓN Y REPARTO ---

const MAX_REPARTO = 15;      // actores en la tira de la ficha
const MAX_FILMOGRAFIA = 12;  // películas de cada sección de una persona antes de «Ver las N»

// 'Christopher Nolan' → 'CN'
function iniciales(nombre) {
    const palabras = String(nombre || '').trim().split(/\s+/).filter(Boolean);
    if (palabras.length === 0) return '?';
    const letras = palabras.length > 1 ? palabras[0][0] + palabras[palabras.length - 1][0] : palabras[0][0];
    return letras.toUpperCase();
}

// Foto redonda de una persona de TMDB; debajo van sus iniciales, que se ven si no hay foto
// o si no carga (el <img> se quita)
function avatarPersona(persona, tamaño = 'w185') {
    const foto = persona.profile_path
        ? `<img src="https://image.tmdb.org/t/p/${tamaño}${escaparHtml(persona.profile_path)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">`
        : '';
    return `<span class="avatar" aria-hidden="true">${escaparHtml(iniciales(persona.name))}${foto}</span>`;
}

// Quita repetidos (la misma persona o película puede salir varias veces en los créditos)
function unicosPorId(lista) {
    const vistos = new Set();
    return lista.filter(x => x && !vistos.has(x.id) && vistos.add(x.id));
}

// Créditos de TMDB (cast / crew) → directores y reparto principal, en el orden de los créditos
function directoresDe(creditos) {
    return unicosPorId((creditos?.crew || []).filter(c => c.job === 'Director'));
}
function repartoDe(creditos, max) {
    return unicosPorId((creditos?.cast || []).slice().sort((a, b) => (a.order ?? 999) - (b.order ?? 999)))
        .slice(0, max);
}

// Lo que se guarda en PocketBase (campos JSON 'directores' y 'reparto') para las estadísticas:
// [{ id, nombre, foto }]. Del reparto, los 8 primeros y sin apariciones como sí mismo.
const MAX_REPARTO_GUARDADO = 8;
function creditosParaGuardar(creditos) {
    const persona = p => ({ id: p.id, nombre: p.name || '', foto: p.profile_path || '' });
    const conPapel = { cast: (creditos?.cast || []).filter(c => !COMO_SI_MISMO.test(c.character || '')) };
    return {
        directores: directoresDe(creditos).map(persona),
        reparto: repartoDe(conPapel, MAX_REPARTO_GUARDADO).map(persona)
    };
}

// Tarjeta de película: carátula, título y año, con un chip opcional sobre la carátula
// chip: { clase, icono, texto }
function crearTarjeta({ poster, titulo, año, chip, alPulsar }) {
    const card = crearEl('div', 'card entrando');
    // La animación de entrada solo la primera vez: si la tarjeta se reutiliza al refrescar, no se repite
    card.addEventListener('animationend', () => card.classList.remove('entrando'), { once: true });
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', año ? `${titulo} (${año})` : titulo);
    card.addEventListener('click', alPulsar);
    card.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            alPulsar();
        }
    });

    const marco = crearEl('div', 'card-poster');
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    prepararPoster(img, poster, titulo);
    marco.appendChild(img);
    if (chip) {
        const etiqueta = crearEl('span', `card-chip ${chip.clase}`);
        etiqueta.innerHTML = (chip.icono ? icono(chip.icono) : '') + escaparHtml(chip.texto);
        marco.appendChild(etiqueta);
    }
    card.appendChild(marco);

    const info = crearEl('div', 'card-info');
    info.appendChild(crearEl('div', 'card-title', titulo || ''));
    info.appendChild(crearEl('div', 'card-year', año || ''));
    card.appendChild(info);
    return card;
}

// Tarjetas grises animadas mientras se carga una rejilla
function mostrarEsqueletos(grid, n = 12) {
    grid.innerHTML = Array.from({ length: n }, () =>
        '<div class="card skeleton" aria-hidden="true"><div class="card-poster"></div><div class="skeleton-line"></div><div class="skeleton-line short"></div></div>'
    ).join('');
}

// Pinta una rejilla reutilizando las tarjetas que ya estaban con la misma clave, para que al
// refrescar no parpadee: solo se crean (y se animan) las nuevas o las que han cambiado.
// elementos: [{ clave, crear }]
// Solo se animan las primeras tarjetas nuevas y solo si la rejilla está a la vista. En una
// pestaña oculta la animación no llega a correr y arrancaría a la vez en todas al abrirla:
// con cientos de tarjetas (p. ej. «En casa») eso agota la memoria de Safari en el iPhone.
const MAX_TARJETAS_ANIMADAS = 12;
function pintarRejilla(grid, elementos) {
    const previas = new Map();
    grid.querySelectorAll(':scope > .card[data-clave]').forEach(c => previas.set(c.dataset.clave, c));
    let animables = grid.getClientRects().length > 0 ? MAX_TARJETAS_ANIMADAS : 0;
    const tarjetas = elementos.map(({ clave, crear }) => {
        let card = previas.get(clave);
        if (!card) {
            card = crear();
            card.dataset.clave = clave;
            if (animables > 0) animables--;
            else card.classList.remove('entrando');
        }
        return card;
    });
    grid.replaceChildren(...tarjetas);
}

function mensajeEnRejilla(grid, texto) {
    grid.innerHTML = '';
    grid.appendChild(crearEl('p', 'grid-message', texto));
}

// Aviso breve abajo (sustituye a alert). tipo: 'info' | 'ok' | 'error'
let avisoTimer = null;
function aviso(texto, tipo = 'info') {
    const toast = document.getElementById('toast');
    const iconos = { ok: 'check', error: 'alert', info: 'info' };
    toast.className = `toast toast-${tipo}`;
    toast.innerHTML = icono(iconos[tipo] || 'info');
    toast.appendChild(crearEl('span', '', texto));
    void toast.offsetWidth; // reinicia la transición si ya estaba visible
    toast.classList.add('visible');
    clearTimeout(avisoTimer);
    avisoTimer = setTimeout(() => toast.classList.remove('visible'), tipo === 'error' ? 5000 : 3000);
}

// Confirmación con el estilo de la app (sustituye a confirm). Devuelve una promesa con true/false.
function confirmar(mensaje, { aceptar = 'Aceptar', peligro = false } = {}) {
    return new Promise(resolve => {
        const modal = document.getElementById('confirmModal');
        const ok = document.getElementById('confirmOk');
        const cancelar = document.getElementById('confirmCancel');
        document.getElementById('confirmText').textContent = mensaje;
        ok.textContent = aceptar;
        ok.classList.toggle('btn-peligro', peligro);

        const cerrar = valor => {
            modal.classList.remove('visible');
            ok.onclick = cancelar.onclick = modal.onclick = null;
            document.removeEventListener('keydown', alPulsarTecla);
            resolve(valor);
        };
        const alPulsarTecla = e => { if (e.key === 'Escape') cerrar(false); };
        ok.onclick = () => cerrar(true);
        cancelar.onclick = () => cerrar(false);
        modal.onclick = e => { if (e.target === modal) cerrar(false); };
        document.addEventListener('keydown', alPulsarTecla);

        modal.classList.add('visible');
        ok.focus();
    });
}

// 8.234 → '8.2' (vacío si no hay nota)
function formatoNota(valor) {
    const n = Number(valor);
    return n > 0 ? n.toFixed(1) : '';
}

// 166 → '2 h 46 min'
function formatoDuracion(minutos) {
    const h = Math.floor(minutos / 60), m = minutos % 60;
    return h > 0 ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`;
}

// Día local (AAAA-MM-DD) de una fecha de PocketBase o de un Date
function fechaLocal(valor) {
    const d = valor instanceof Date ? valor : new Date(String(valor || '').replace(' ', 'T'));
    if (isNaN(d.getTime())) return '';
    const dos = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())}`;
}

// Historial de visionados [{fecha: 'AAAA-MM-DD', tipo: 'En casa' | 'En el cine'}].
// Sale del campo JSON 'visionados'; los visionados que cuentan num_casa / num_cine
// pero no están en el historial se ponen en la fecha del último (fecha_vista).
function visionadosDe(r) {
    if (estadoDe(r) === 'Pendiente') return [];
    const lista = (Array.isArray(r.visionados) ? r.visionados : [])
        .filter(v => v && v.fecha && (v.tipo === 'En casa' || v.tipo === 'En el cine'))
        .map(v => ({ fecha: String(v.fecha).slice(0, 10), tipo: v.tipo, ...(v.aprox ? { aprox: true } : {}) }));
    // Los que no tienen fecha propia quedan marcados como aproximados
    const fechaUltimo = fechaLocal(r.fecha_vista || r.updated || r.created);
    [['En casa', vecesEnCasa(r)], ['En el cine', vecesEnCine(r)]].forEach(([tipo, veces]) => {
        const faltan = veces - lista.filter(v => v.tipo === tipo).length;
        for (let i = 0; i < faltan && fechaUltimo; i++) lista.push({ fecha: fechaUltimo, tipo, aprox: true });
    });
    return lista.sort((a, b) => a.fecha.localeCompare(b.fecha));
}

// 'AAAA-MM-DD' → '18 de septiembre de 2021'
function fechaLarga(fecha) {
    const [año, mes, dia] = String(fecha).split('-').map(Number);
    if (!año || !mes || mes > 12 || !dia) return 'Fecha desconocida';
    return `${dia} de ${MESES[mes - 1].toLowerCase()} de ${año}`;
}

function initStars() {
    const stars = document.querySelectorAll('.star');
    stars.forEach(star => {
        star.addEventListener('click', () => {
            ratingSeleccionado = parseInt(star.getAttribute('data-value'));
            stars.forEach(s => {
                s.classList.toggle('active', parseInt(s.getAttribute('data-value')) <= ratingSeleccionado);
            });
        });
    });
}

function updateAuthUI() {
    const isLogged = pb.authStore.isValid && pb.authStore.model;

    // Solo controlamos la pantalla de login
    document.getElementById('loginOverlay').className = isLogged ? 'hidden' : '';

    const tabsNav = document.getElementById('tabsNavContainer');
    const coleccion = document.getElementById('coleccionSecciones');

    if (isLogged) {
        if (tabsNav) tabsNav.classList.remove('hidden');
        if (coleccion) coleccion.classList.remove('hidden');
        cargarMisPeliculas();
    } else {
        if (tabsNav) tabsNav.classList.add('hidden');
        if (coleccion) coleccion.classList.add('hidden');
        const stats = document.getElementById('statsContainer');
        if (stats) stats.classList.add('hidden');
    }
}

async function login() {
    const email = document.getElementById('emailInput').value;
    const pass = document.getElementById('passInput').value;
    const btn = document.getElementById('btnLogin');
    const loading = document.getElementById('loginLoading');

    if (!email || !pass) return;

    // Mostrar estado de carga
    btn.disabled = true;
    btn.innerText = "Iniciando sesión...";
    loading.classList.remove('hidden');

    try {
        await pb.collection('users').authWithPassword(email, pass);
        updateAuthUI();
    } catch (e) {
        aviso("No se pudo iniciar sesión: " + e.message, 'error');
        // Restaurar estado si falla
        btn.disabled = false;
        btn.innerText = "Entrar";
        loading.classList.add('hidden');
    }
}

// --- GESTIÓN DE PANTALLAS DE AUTENTICACIÓN ---
function mostrarPantalla(id) {
    // Ocultar todas las tarjetas
    document.getElementById('cardLogin').classList.add('hidden');
    document.getElementById('cardRegistro').classList.add('hidden');
    document.getElementById('cardReset').classList.add('hidden');
    // Mostrar la seleccionada
    document.getElementById(id).classList.remove('hidden');
}

async function registrarUsuario() {
    const email = document.getElementById('regEmail').value;
    const pass = document.getElementById('regPass').value;
    const confirm = document.getElementById('regPassConfirm').value;
    const btn = document.getElementById('btnRegistro');
    const loading = document.getElementById('regLoading');

    if (!email || !pass || pass !== confirm) {
        aviso("Rellena todos los campos y comprueba que las contraseñas coinciden.", 'error');
        return;
    }

    // Mostrar estado de carga
    btn.disabled = true;
    btn.innerText = "Procesando...";
    loading.classList.remove('hidden');

    try {
        await pb.collection('users').create({
            email,
            password: pass,
            passwordConfirm: confirm,
            emailVisibility: true
        });
        aviso("¡Cuenta creada! Ya puedes iniciar sesión.", 'ok');
        mostrarPantalla('cardLogin');
    } catch (e) {
        aviso("Error al registrar: " + e.message, 'error');
    } finally {
        // Restaurar estado
        btn.disabled = false;
        btn.innerText = "Crear cuenta";
        loading.classList.add('hidden');
    }
}

async function solicitarReseteo() {
    const email = document.getElementById('resetEmail').value;
    if (!email) {
        aviso("Introduce tu email.", 'error');
        return;
    }
    try {
        await pb.collection('users').requestPasswordReset(email);
        aviso("Si el email existe, recibirás un mensaje para recuperar tu acceso.", 'ok');
        mostrarPantalla('cardLogin');
    } catch (e) {
        aviso("Error: " + e.message, 'error');
    }
}

function mostrarAvisoGuardado(texto) {
    aviso(texto || 'Guardado', 'ok');
}

function cambiarPestaña(tabName) {
    pestañaActiva = tabName;

    // Actualizar botones de pestaña
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-tab') === tabName);
    });

    // Actualizar paneles de contenido
    const tabs = ['pendiente', 'casa', 'cine', 'explorar'];
    tabs.forEach(t => {
        const pane = document.getElementById(`tabContent${t.charAt(0).toUpperCase() + t.slice(1)}`);
        if (pane) {
            pane.classList.toggle('hidden', t !== tabName);
        }
    });

    // Si entra en 'explorar', cargar sugerencias populares si no se han cargado aún
    if (tabName === 'explorar') {
        cargarTendenciasTMDB();
    }
}

function limpiarBusqueda() {
    document.getElementById('searchInput').value = '';
    const searchResultsSection = document.getElementById('searchResultsSection');
    if (searchResultsSection) searchResultsSection.classList.add('hidden');
    const results = document.getElementById('results');
    if (results) results.innerHTML = '';
    const tendenciasSection = document.getElementById('tendenciasSection');
    if (tendenciasSection) tendenciasSection.classList.remove('hidden');
}

let tendenciasCargadas = false;
let populares = null; // resultados de TMDB de las populares de la semana
async function cargarTendenciasTMDB(forzar = false) {
    const gridPopulares = document.getElementById('gridPopulares');
    if (!gridPopulares) return;
    if (tendenciasCargadas && !forzar && gridPopulares.children.length > 0) return;

    try {
        // Las populares se piden una vez; al forzar (tras añadir una) solo se repintan las etiquetas
        if (!populares) {
            if (!tendenciasCargadas) mostrarEsqueletos(gridPopulares, 12);
            const res = await fetch(`https://api.themoviedb.org/3/trending/movie/week?api_key=${API_KEY}&language=es-ES`);
            const data = await res.json();
            if (data.results && data.results.length > 0) populares = data.results;
        }
        const idsEnColeccion = await idsColeccion();

        if (populares) {
            pintarRejilla(gridPopulares, populares.slice(0, 18).map(pelicula => {
                const yaEnLista = idsEnColeccion.has(String(pelicula.id));
                return { clave: `${pelicula.id}:${yaEnLista ? 1 : 0}`, crear: () => crearTarjetaTMDB(pelicula, yaEnLista) };
            }));
            tendenciasCargadas = true;
        } else if (!tendenciasCargadas) {
            mensajeEnRejilla(gridPopulares, 'No se pudieron cargar sugerencias.');
        }
    } catch (e) {
        console.error("Error al cargar tendencias:", e);
        // Si ya había populares en pantalla, se dejan
        if (!tendenciasCargadas) mensajeEnRejilla(gridPopulares, 'No se pudieron cargar las películas populares.');
    }
}

// Tarjeta de un resultado de TMDB (populares o búsqueda)
function crearTarjetaTMDB(pelicula, yaEnLista) {
    return crearTarjeta({
        poster: pelicula.poster_path ? `https://image.tmdb.org/t/p/w342${pelicula.poster_path}` : '',
        titulo: pelicula.title || pelicula.name,
        año: pelicula.release_date ? pelicula.release_date.split('-')[0] : 'Sin fecha',
        chip: yaEnLista ? { clase: 'chip-arriba chip-lista', icono: 'check', texto: 'En tu lista' } : null,
        alPulsar: () => mostrarDetalle(pelicula, yaEnLista)
    });
}

// Campos de la colección que se descargan para las pestañas y la ficha. No van 'directores'
// ni 'reparto': solo hacen falta en Estadísticas y se cargan aparte al abrirlas.
// Si se añade un campo nuevo a la colección de PocketBase y la app lo usa, hay que añadirlo aquí.
const CAMPOS_COLECCION = [
    'id', 'collectionId', 'collectionName', 'created', 'updated', 'user',
    'titulo', 'tmdb_id', 'sinopsis', 'poster_url', 'fecha_estreno', 'release_date', 'puntuacion_tmdb',
    'generos', 'duracion_media', 'estado', 'num_casa', 'num_cine', 'visionados', 'fecha_vista',
    'rated', 'comentarios'
].join(',');

// La colección se descarga entera de PocketBase solo al entrar en la app y al volver a ella
// pasado un rato (por si ha cambiado desde otro dispositivo). Cada cambio que se guarda
// actualiza la copia en memoria (misPeliculas) con lo que devuelve PocketBase, y las
// pestañas se vuelven a pintar sin descargar nada.
let coleccionCargada = false;
let huellaColeccion = null;     // datos de lo último pintado, para no repintar si no cambian
let descargaColeccion = null;   // promesa de la descarga en curso
let ultimaDescarga = 0;
const REDESCARGA_AL_VOLVER = 60 * 1000;

function gridsColeccion() {
    return ['gridPendiente', 'gridCasa', 'gridCine'].map(id => document.getElementById(id)).filter(Boolean);
}

function cargarMisPeliculas() {
    if (!pb.authStore.isValid || !pb.authStore.model) return Promise.resolve();
    if (descargaColeccion) return descargaColeccion;
    // La primera vez, tarjetas de carga; al volver a descargar se deja lo que hay hasta tener los datos
    if (!coleccionCargada) gridsColeccion().forEach(g => mostrarEsqueletos(g, 6));

    descargaColeccion = (async () => {
        try {
            misPeliculas = await pb.collection(window.CONFIG.COLLECTION_NAME).getFullList({
                filter: `user = "${pb.authStore.model.id}"`,
                sort: '-created',
                fields: CAMPOS_COLECCION
            });
            coleccionCargada = true;
            ultimaDescarga = Date.now();
            pintarColeccion();
        } catch (error) {
            console.error('Error al cargar películas:', error);
            if (!coleccionCargada) gridsColeccion().forEach(g => mensajeEnRejilla(g, 'No se pudo cargar tu colección.'));
        } finally {
            descargaColeccion = null;
        }
    })();
    return descargaColeccion;
}

// Tras guardar en PocketBase: el registro que devuelve sustituye al de la copia en memoria
// (o se añade, si es nuevo). Se pide con fields: CAMPOS_COLECCION para que sea igual que los descargados.
function actualizarEnColeccion(record) {
    const i = misPeliculas.findIndex(r => r.id === record.id);
    misPeliculas = i >= 0
        ? [...misPeliculas.slice(0, i), record, ...misPeliculas.slice(i + 1)]
        : [record, ...misPeliculas];
}

function quitarDeColeccion(id) {
    misPeliculas = misPeliculas.filter(r => r.id !== id);
}

// tmdb_id de las películas de tu colección, de la copia en memoria (si aún no ha llegado, se espera)
async function idsColeccion() {
    if (!coleccionCargada) await cargarMisPeliculas();
    return new Set(misPeliculas.map(p => String(p.tmdb_id)));
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && coleccionCargada && Date.now() - ultimaDescarga > REDESCARGA_AL_VOLVER) {
        cargarMisPeliculas();
    }
});

// Pinta las pestañas (tarjetas, recuentos y frase de las estadísticas) a partir de misPeliculas
function pintarColeccion() {
    // Si la descarga ha fallado se deja el mensaje de error (no se pinta una colección vacía)
    if (!coleccionCargada) return;
    const gridPendiente = document.getElementById('gridPendiente');
    const gridCasa = document.getElementById('gridCasa');
    const gridCine = document.getElementById('gridCine');
    const grids = gridsColeccion();
    const records = misPeliculas;

    // Orden descendente (más reciente primero):
    // - Pendientes: por fecha de creación
    // - Vistas (Casa / Cine): por fecha en que se marcaron como vistas
    //   (fecha_vista; si no existe, se usa 'updated' como aproximación)
    const fechaOrden = r => {
        const estado = r.estado || 'Pendiente';
        const f = estado === 'Pendiente' ? r.created : (r.fecha_vista || r.updated || r.created);
        return new Date(String(f).replace(' ', 'T')).getTime() || 0;
    };
    records.sort((a, b) => fechaOrden(b) - fechaOrden(a));

    // Si nada ha cambiado desde la última vez (p. ej. al cerrar una ficha sin tocar nada),
    // no se toca la pantalla
    const huella = JSON.stringify(records);
    if (huella === huellaColeccion) return;
    huellaColeccion = huella;

    const countPendiente = records.filter(r => estadoDe(r) === 'Pendiente').length;
    const countCasa = records.filter(vistaEnCasa).length;
    const countCine = records.filter(vistaEnCine).length;

    // Actualizar badges numéricos en las pestañas
    const bPendiente = document.getElementById('badgePendiente');
    const bCasa = document.getElementById('badgeCasa');
    const bCine = document.getElementById('badgeCine');
    if (bPendiente) bPendiente.innerText = countPendiente;
    if (bCasa) bCasa.innerText = countCasa;
    if (bCine) bCine.innerText = countCine;

    // Mostrar / ocultar empty states
    const ePendiente = document.getElementById('emptyPendiente');
    const eCasa = document.getElementById('emptyCasa');
    const eCine = document.getElementById('emptyCine');
    if (ePendiente) ePendiente.classList.toggle('hidden', countPendiente > 0);
    if (eCasa) eCasa.classList.toggle('hidden', countCasa > 0);
    if (eCine) eCine.classList.toggle('hidden', countCine > 0);

    if (records.length === 0) {
        grids.forEach(g => g.replaceChildren());
        document.getElementById('statsContainer').classList.add('hidden');
        cambiarPestaña(pestañaActiva);
        return;
    }

    let totalVistas = 0;
    let totalMinutos = 0;
    const mapaGeneros = {};
    const listas = { pendiente: [], casa: [], cine: [] };

    records.forEach(pelicula => {
        const estado = estadoDe(pelicula);
        const enCasa = vistaEnCasa(pelicula);
        const enCine = vistaEnCine(pelicula);
        if (enCasa || enCine) {
            totalVistas++;
            const duracion = pelicula.duracion_media || 120;
            // Cada visionado suma su duración (una película vista dos veces cuenta doble)
            totalMinutos += duracion * Math.max(1, vecesEnCasa(pelicula) + vecesEnCine(pelicula));
        }

        if (pelicula.generos) {
            pelicula.generos.split(', ').forEach(g => {
                mapaGeneros[g] = (mapaGeneros[g] || 0) + 1;
            });
        }

        const releaseDate = pelicula.fecha_estreno || pelicula.release_date || '';
        const yearForCard = releaseDate ? releaseDate.split('-')[0] : 'Sin fecha';

        // Cada pestaña lleva su propia tarjeta; la etiqueta solo sale si se ha visto más de una vez
        const crearCard = chip => crearTarjeta({
            poster: posterMiniatura(pelicula.poster_url),
            titulo: pelicula.titulo,
            año: yearForCard,
            chip,
            // Siempre la versión más reciente (la tarjeta puede venir de una carga anterior)
            alPulsar: () => mostrarDetalle(misPeliculas.find(p => p.id === pelicula.id) || pelicula, true)
        });
        const chipVeces = (tipo, veces) => veces > 1
            ? { clase: `chip-abajo chip-${tipo}`, icono: tipo, texto: `×${veces}` }
            : null;

        // Misma clave = misma tarjeta (carátula, título, año y nº de visionados):
        // al refrescar se reutiliza la que ya estaba
        const clave = [pelicula.id, pelicula.titulo, pelicula.poster_url, yearForCard,
            vecesEnCasa(pelicula), vecesEnCine(pelicula)].join('|');
        if (estado === 'Pendiente') listas.pendiente.push({ clave, crear: () => crearCard(null) });
        if (enCasa) listas.casa.push({ clave, crear: () => crearCard(chipVeces('casa', vecesEnCasa(pelicula))) });
        if (enCine) listas.cine.push({ clave, crear: () => crearCard(chipVeces('cine', vecesEnCine(pelicula))) });
    });

    pintarRejilla(gridPendiente, listas.pendiente);
    pintarRejilla(gridCasa, listas.casa);
    pintarRejilla(gridCine, listas.cine);

    // Asegurar que la pestaña activa seleccionada se muestre
    cambiarPestaña(pestañaActiva);

    // Los recuentos ya salen en las pestañas; el tiempo total y el género van en Estadísticas
    const horasTotales = Math.floor(totalMinutos / 60);
    const dias = Math.floor(horasTotales / 24);
    const horasRestantes = horasTotales % 24;
    const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;
    const tiempo = dias > 0
        ? `${plural(dias, 'día', 'días')} y ${plural(horasRestantes, 'hora', 'horas')}`
        : plural(horasTotales, 'hora', 'horas');

    // Género Top
    const generosSorted = Object.entries(mapaGeneros).sort((a, b) => b[1] - a[1]);
    const topGenero = generosSorted.length > 0 ? generosSorted[0][0] : '-';

    const frases = [];
    if (totalMinutos > 0) frases.push(`Llevas <strong>${tiempo}</strong> viendo películas.`);
    if (topGenero !== '-') frases.push(`Tu género favorito es <strong>${escaparHtml(topGenero)}</strong>.`);
    document.getElementById('statsMessage').innerHTML = frases.join(' ') || '¡Empieza a añadir películas a tu colección!';
    document.getElementById('statsContainer').classList.remove('hidden');
}

let verificandoNovedades = false;
let updateCheckDone = false;

async function verificarNovedades(peliculas) {
    // Implementar si es necesario
}

async function buscarPeliculas() {
    const query = document.getElementById('searchInput').value;
    const resultsDiv = document.getElementById('results');
    const searchResultsSection = document.getElementById('searchResultsSection');
    const tendenciasSection = document.getElementById('tendenciasSection');

    if (!query) return aviso("Escribe el título de una película.");

    searchResultsSection.classList.remove('hidden');
    if (tendenciasSection) tendenciasSection.classList.add('hidden');
    mostrarEsqueletos(resultsDiv, 6);

    try {
        const idsEnColeccion = await idsColeccion();

        let results = [];

        if (/^\d+$/.test(query.trim())) {
            const idToSearch = query.trim();
            const urlId = `https://api.themoviedb.org/3/movie/${idToSearch}?api_key=${API_KEY}&language=es-ES`;
            const responseId = await fetch(urlId);

            if (responseId.ok) {
                const peliculaPorId = await responseId.json();
                if (peliculaPorId) results = [peliculaPorId];
            }
        }

        if (results.length === 0) {
            const urlSearch = `https://api.themoviedb.org/3/search/movie?api_key=${API_KEY}&query=${encodeURIComponent(query)}&language=es-ES`;
            const responseSearch = await fetch(urlSearch);
            const dataSearch = await responseSearch.json();
            results = dataSearch.results;
        }

        resultsDiv.innerHTML = '';

        if (!results || results.length === 0) {
            mensajeEnRejilla(resultsDiv, 'No se encontraron películas.');
            return;
        }

        results.forEach(pelicula => {
            resultsDiv.appendChild(crearTarjetaTMDB(pelicula, idsEnColeccion.has(String(pelicula.id))));
        });

    } catch (error) {
        console.error('Error:', error);
        mensajeEnRejilla(resultsDiv, 'Hubo un error al buscar. Inténtalo de nuevo.');
    }
}

let detalleActual = 0; // para ignorar respuestas de una ficha que ya se ha cambiado

// Imagen de fondo de TMDB detrás de la ficha (solo se cambia al abrir otra película)
function prepararFondoDetalle(tmdbId) {
    const hero = document.getElementById('detailHero');
    if (hero.dataset.tmdb === String(tmdbId)) return false;
    hero.dataset.tmdb = String(tmdbId);
    hero.style.backgroundImage = '';
    hero.classList.remove('con-imagen');
    return true;
}

function ponerFondoDetalle(tmdbId, backdropPath) {
    const hero = document.getElementById('detailHero');
    if (!backdropPath || hero.classList.contains('con-imagen')) return;
    const url = `https://image.tmdb.org/t/p/w1280${backdropPath}`;
    const img = new Image();
    img.onload = () => {
        if (hero.dataset.tmdb !== String(tmdbId)) return;
        hero.style.backgroundImage = `url("${url}")`;
        hero.classList.add('con-imagen');
    };
    img.src = url;
}

async function mostrarDetalle(pelicula, esDeColeccion) {
    const detailView = document.getElementById('detailView');
    const detailBody = document.getElementById('detailBody');
    const turno = ++detalleActual;

    // Una película de TMDB (Explorar, filmografías): si está en tu colección se enseña su
    // registro, buscándolo en la copia en memoria (o en PocketBase si aún no ha llegado)
    if (!pelicula.collectionId) {
        const tmdbId = String(pelicula.id || pelicula.tmdb_id);
        if (coleccionCargada) {
            const registro = misPeliculas.find(r => String(r.tmdb_id) === tmdbId);
            if (registro) {
                pelicula = registro;
                esDeColeccion = true;
            }
        } else {
            try {
                const existe = await pb.collection(window.CONFIG.COLLECTION_NAME).getList(1, 1, {
                    filter: `user = "${pb.authStore.model.id}" && tmdb_id = "${tmdbId}"`,
                    fields: CAMPOS_COLECCION
                });
                if (existe.totalItems > 0) {
                    pelicula = existe.items[0];
                    esDeColeccion = true;
                }
            } catch (e) {
                console.error("Error al verificar pertenencia a la colección:", e);
            }
            if (turno !== detalleActual) return;
        }
    }

    peliculaActual = JSON.parse(JSON.stringify(pelicula));

    const titulo = peliculaActual.titulo || peliculaActual.title || peliculaActual.name || '';
    const poster = peliculaActual.poster_url || (peliculaActual.poster_path ? `https://image.tmdb.org/t/p/w500${peliculaActual.poster_path}` : '');
    const fecha = peliculaActual.fecha_estreno || peliculaActual.release_date;
    const year = fecha ? fecha.split('-')[0] : 'Sin fecha';
    const sinopsis = peliculaActual.sinopsis || peliculaActual.overview || 'Sin descripción disponible.';
    const nota = formatoNota(peliculaActual.puntuacion_tmdb || peliculaActual.vote_average);
    const tmdbId = peliculaActual.tmdb_id || peliculaActual.id;
    const generosGuardados = peliculaActual.generos ? peliculaActual.generos.split(', ').filter(Boolean) : [];

    // Título, datos, dirección y sinopsis (igual antes y después de llegar los datos de TMDB)
    const cabecera = (año, duracion, generos, directores = []) => `
        <h2 class="detail-title">${escaparHtml(titulo)}</h2>
        <div class="detail-meta">
            <span>${icono('calendar')} ${escaparHtml(año)}</span>
            ${nota ? `<span class="rating-badge">${icono('star', 'icon-fill')} ${nota}</span>` : ''}
            ${duracion > 0 ? `<span>${icono('clock')} ${formatoDuracion(duracion)}</span>` : ''}
        </div>
        ${generos.length ? `<div class="detail-genres">${generos.map(g => `<span class="genre-chip">${escaparHtml(g)}</span>`).join('')}</div>` : ''}
        ${directores.length ? `
        <div class="detail-directores">
            <span class="credits-label">Dirección</span>
            ${directores.map(d => `<button class="persona-chip" onclick="abrirPersona(${Number(d.id)}, 'direccion')">${avatarPersona(d)}<span>${escaparHtml(d.name)}</span></button>`).join('')}
        </div>` : ''}
        <p class="detail-synopsis">${escaparHtml(sinopsis)}</p>`;

    const otraPelicula = prepararFondoDetalle(tmdbId);
    const estabaCerrada = detailView.style.display !== 'block';

    detailBody.innerHTML = `
        <img class="detail-poster" alt="">
        <div class="detail-info">
            ${cabecera(year, esDeColeccion ? (peliculaActual.duracion_media || 0) : 0, generosGuardados)}
            <div class="detail-loading">Cargando detalles...</div>
        </div>
    `;
    prepararPoster(detailBody.querySelector('.detail-poster'), poster, titulo);

    detailView.style.display = 'block';
    document.body.style.overflow = 'hidden';
    // Al abrir (u otra película) empieza arriba; al refrescar la misma se queda donde estaba
    if (otraPelicula || estabaCerrada) detailView.scrollTop = 0;

    try {
        // Con los créditos en la misma petición (dirección y reparto)
        const url = `https://api.themoviedb.org/3/movie/${tmdbId}?api_key=${API_KEY}&language=es-ES&append_to_response=credits`;
        const response = await fetch(url);
        const fullData = await response.json();
        if (turno !== detalleActual) return;

        ponerFondoDetalle(tmdbId, fullData.backdrop_path);

        // Extraer duración, fecha real y géneros
        const duracion = fullData.runtime || peliculaActual.duracion_media || 0;
        const fechaReal = fullData.release_date || peliculaActual.fecha_estreno || peliculaActual.release_date;
        const yearReal = fechaReal ? fechaReal.split('-')[0] : 'Sin fecha';
        const generos = Array.isArray(fullData.genres) ? fullData.genres.map(g => g.name) : generosGuardados;

        const directores = directoresDe(fullData.credits);
        const reparto = repartoDe(fullData.credits, MAX_REPARTO);
        // Para enseñar el nombre y la foto al instante al abrir a una de estas personas
        [...directores, ...reparto].forEach(p => personasConocidas.set(p.id, { name: p.name, profile_path: p.profile_path }));

        const bloqueReparto = reparto.length ? `
            <section class="detail-reparto">
                <div class="credits-titulo">Reparto</div>
                <ul class="reparto-lista">
                    ${reparto.map(a => `<li>
                        <button class="reparto-item" onclick="abrirPersona(${Number(a.id)}, 'reparto')">
                            ${avatarPersona(a)}
                            <span class="reparto-nombre">${escaparHtml(a.name)}</span>
                            ${a.character ? `<span class="reparto-personaje">${escaparHtml(a.character)}</span>` : ''}
                        </button>
                    </li>`).join('')}
                </ul>
            </section>
        ` : '';

        let actionButtons = '';
        if (!esDeColeccion) {
            actionButtons = `<button class="btn-entrar btn-inline" id="btnAnadirLista">${icono('plus')} Añadir a mi lista</button>`;
        } else {
            const estadoActual = peliculaActual.estado || 'Pendiente';
            const statusClass = 'status-' + estadoActual.toLowerCase().replace(/ /g, '').replace('í', 'i');

            if (estadoActual === 'Pendiente') {
                actionButtons = `
                    <div class="movie-controls">
                        <span class="status-badge ${statusClass}">${icono('pendiente')} Pendiente</span>
                        <div class="rewatch-label">¿Ya la has visto?</div>
                        <div class="detail-actions">
                            <button class="btn-casa" onclick="cambiarEstado('En casa')">${icono('casa')} En casa</button>
                            <button class="btn-cine" onclick="cambiarEstado('En el cine')">${icono('cine')} En el cine</button>
                        </div>
                    </div>
                `;
            } else {
                // Historial de visionados, el más reciente primero (cada uno con su posición
                // en visionadosDe para poder editarlo)
                const visionados = visionadosDe(peliculaActual).map((v, i) => ({ ...v, indice: i })).reverse();
                // Sin historial que mostrar, al menos se ve el estado
                const listaVisionados = visionados.length === 0 ? `<span class="status-badge ${statusClass}">${escaparHtml(estadoActual)}</span>` : `
                    <div class="visionados-box">
                        <div class="visionados-titulo">Tus visionados · ${visionados.length}</div>
                        <ul class="visionados-lista">
                            ${visionados.map(v => {
                                const enCasa = v.tipo === 'En casa';
                                return `<li>
                                    <span class="status-badge ${enCasa ? 'status-encasa' : 'status-enelcine'}">${enCasa ? 'Casa' : 'Cine'}</span>
                                    <span class="visionado-texto">
                                        <span class="visionado-fecha">${fechaLarga(v.fecha)}</span>
                                        ${v.aprox ? '<span class="visionado-aprox">fecha aproximada</span>' : ''}
                                    </span>
                                    <button class="btn-editar-fecha" onclick="editarVisionado(${v.indice})"
                                        title="Editar visionado" aria-label="Editar el visionado del ${fechaLarga(v.fecha)}">${icono('edit')}</button>
                                </li>`;
                            }).join('')}
                        </ul>
                    </div>`;

                actionButtons = `
                    <div class="movie-controls">
                        ${listaVisionados}
                        <div class="rewatch-label">¿La has vuelto a ver?</div>
                        <div class="detail-actions">
                            <button class="btn-casa" onclick="cambiarEstado('En casa')">${icono('casa')} En casa</button>
                            <button class="btn-cine" onclick="cambiarEstado('En el cine')">${icono('cine')} En el cine</button>
                        </div>
                    </div>
                `;
            }
        }

        const estrellas = Math.max(0, Math.min(5, Number(peliculaActual.rated) || 0));
        const reseña = esDeColeccion && estrellas ? `
            <div class="review-box">
                <div class="review-title">Tu valoración</div>
                <div class="review-stars" role="img" aria-label="${estrellas} de 5 estrellas">${'★'.repeat(estrellas)}<span class="off">${'★'.repeat(5 - estrellas)}</span></div>
                ${peliculaActual.comentarios ? `<div class="review-comment">“${escaparHtml(peliculaActual.comentarios)}”</div>` : ''}
                <button class="btn-ghost" onclick="mostrarFinishModal()">${icono('edit')} Editar reseña</button>
            </div>
        ` : '';

        const pie = esDeColeccion ? `
            <div class="detail-footer">
                <button class="btn-link-danger" id="btnEliminarPelicula">${icono('trash')} Eliminar de mi lista</button>
            </div>
        ` : '';

        detailBody.innerHTML = `
            <img class="detail-poster" alt="">
            <div class="detail-info">
                ${cabecera(yearReal, duracion, generos, directores)}
                ${actionButtons}
                ${reseña}
                ${bloqueReparto}
                ${pie}
            </div>
        `;
        prepararPoster(detailBody.querySelector('.detail-poster'), poster, titulo);

        const peliculaMostrada = peliculaActual;
        detailBody.querySelector('#btnAnadirLista')?.addEventListener('click', e => {
            e.stopPropagation();
            seleccionarPelicula(peliculaMostrada);
        });
        detailBody.querySelector('#btnEliminarPelicula')?.addEventListener('click', () => {
            borrarPelicula(peliculaMostrada.id, titulo);
        });

    } catch (error) {
        console.error('Error al cargar detalles:', error);
        const cargando = detailBody.querySelector('.detail-loading');
        if (cargando && turno === detalleActual) cargando.textContent = 'No se pudieron cargar los detalles.';
    }
}

let guardandoVisionado = false;

// Registra un visionado ('En casa' o 'En el cine'): la primera vez desde Pendientes
// o, si ya estaba vista, otra vez más (en el mismo sitio o en el otro).
async function cambiarEstado(tipo) {
    if (!peliculaActual || !peliculaActual.id || guardandoVisionado) return;
    if (tipo !== 'En casa' && tipo !== 'En el cine') return;

    const yaVista = estadoDe(peliculaActual) !== 'Pendiente';
    if (yaVista) {
        const titulo = peliculaActual.titulo || peliculaActual.title || '';
        const donde = tipo === 'En casa' ? 'en casa' : 'en el cine';
        const seguro = await confirmar(`¿Has vuelto a ver «${titulo}» ${donde}? Se añadirá un visionado más.`, { aceptar: 'Añadir visionado' });
        if (!seguro) return;
    }

    guardandoVisionado = true;
    try {
        const numCasa = (yaVista ? vecesEnCasa(peliculaActual) : (peliculaActual.num_casa || 0)) + (tipo === 'En casa' ? 1 : 0);
        const numCine = (yaVista ? vecesEnCine(peliculaActual) : (peliculaActual.num_cine || 0)) + (tipo === 'En el cine' ? 1 : 0);

        const data = {
            // Igual que MiDVDPedia: si se ha visto alguna vez en casa queda «En casa»
            // y las veces en el cine se llevan en num_cine (sale en las dos pestañas)
            estado: numCasa > 0 ? 'En casa' : 'En el cine',
            num_casa: numCasa,
            num_cine: numCine,
            // Momento del último visionado (para ordenar las listas)
            fecha_vista: new Date().toISOString().replace('T', ' '),
            // Historial para las estadísticas por mes y año
            visionados: [...visionadosDe(peliculaActual), { fecha: fechaLocal(new Date()), tipo }]
        };

        const guardada = await pb.collection(window.CONFIG.COLLECTION_NAME).update(peliculaActual.id, data, { fields: CAMPOS_COLECCION });

        // Actualizar estado local
        actualizarEnColeccion(guardada);
        peliculaActual = { ...peliculaActual, ...guardada };
        mostrarAvisoGuardado(yaVista ? '+1 visionado' : 'Marcada como vista');

        setTimeout(mostrarFinishModal, 500);

        mostrarDetalle(peliculaActual, true);
    } catch (error) {
        console.error("Error al cambiar estado:", error);
        aviso("No se pudo guardar el visionado: " + error.message, 'error');
    } finally {
        guardandoVisionado = false;
    }
}

// Ventana para editar un visionado: fecha, en casa o en el cine, o eliminarlo.
// Devuelve una promesa con { accion: 'guardar', fecha: 'AAAA-MM-DD', tipo },
// { accion: 'eliminar' } o null si se cancela.
function pedirCambiosVisionado(visionado, titulo) {
    return new Promise(resolve => {
        const modal = document.getElementById('visionadoModal');
        const input = document.getElementById('visionadoFecha');
        const ok = document.getElementById('visionadoOk');
        const cancelar = document.getElementById('visionadoCancel');
        const eliminar = document.getElementById('visionadoEliminar');
        const botonesTipo = [...modal.querySelectorAll('[data-tipo]')];
        document.getElementById('visionadoModalTexto').textContent = `«${titulo}».`
            + (visionado.aprox ? ' La fecha que tenía guardada es aproximada.' : '');
        const hoy = fechaLocal(new Date());
        input.max = hoy;
        input.value = visionado.fecha <= hoy ? visionado.fecha : hoy;

        let tipo = visionado.tipo;
        const marcarTipo = () => botonesTipo.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tipo === tipo)));
        botonesTipo.forEach(b => { b.onclick = () => { tipo = b.dataset.tipo; marcarTipo(); }; });
        marcarTipo();

        const cerrar = valor => {
            modal.classList.remove('visible');
            ok.onclick = cancelar.onclick = eliminar.onclick = modal.onclick = input.onkeydown = null;
            botonesTipo.forEach(b => { b.onclick = null; });
            document.removeEventListener('keydown', alPulsarTecla);
            resolve(valor);
        };
        const aceptar = () => {
            const fecha = input.value;
            if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return aviso('Elige una fecha.', 'error');
            if (fecha > hoy) return aviso('La fecha no puede ser posterior a hoy.', 'error');
            cerrar({ accion: 'guardar', fecha, tipo });
        };
        const alPulsarTecla = e => { if (e.key === 'Escape') cerrar(null); };
        ok.onclick = aceptar;
        cancelar.onclick = () => cerrar(null);
        eliminar.onclick = () => cerrar({ accion: 'eliminar' });
        modal.onclick = e => { if (e.target === modal) cerrar(null); };
        input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); aceptar(); } };
        document.addEventListener('keydown', alPulsarTecla);

        modal.classList.add('visible');
        input.focus();
    });
}

// Lo que se guarda al cambiar el historial de visionados, para que todo cuadre con él:
// las veces en casa y en el cine, el estado (sin visionados vuelve a Pendiente) y
// fecha_vista, que sigue al visionado más reciente (sirve para ordenar las listas).
// lista: el historial completo, del más antiguo al más reciente.
function datosVisionados(pelicula, lista) {
    const numCasa = lista.filter(v => v.tipo === 'En casa').length;
    const numCine = lista.length - numCasa;
    if (lista.length === 0) {
        return { visionados: [], num_casa: 0, num_cine: 0, estado: 'Pendiente', fecha_vista: '' };
    }
    const data = {
        visionados: lista,
        num_casa: numCasa,
        num_cine: numCine,
        // Igual que al marcarla como vista: si se ha visto alguna vez en casa queda «En casa»
        estado: numCasa > 0 ? 'En casa' : 'En el cine'
    };
    const ultima = lista[lista.length - 1].fecha;
    const actual = pelicula.fecha_vista || pelicula.updated || pelicula.created;
    if (fechaLocal(actual) !== ultima) {
        const [año, mes, dia] = ultima.split('-').map(Number);
        const momento = ultima === fechaLocal(new Date()) ? new Date() : new Date(año, mes - 1, dia, 12);
        data.fecha_vista = momento.toISOString().replace('T', ' ');
    } else if (!pelicula.fecha_vista) {
        // Mismo día pero sin fecha_vista: se fija, porque al guardar cambia 'updated'
        data.fecha_vista = actual;
    }
    return data;
}

// Edita un visionado: fecha, en casa o en el cine, o eliminarlo. indice: su posición en
// visionadosDe (del más antiguo al más reciente). Un visionado con fecha aproximada que se
// guarda pasa a tener fecha propia.
async function editarVisionado(indice) {
    if (!peliculaActual || !peliculaActual.id || guardandoVisionado) return;
    const pelicula = peliculaActual;
    const lista = visionadosDe(pelicula);
    const visionado = lista[indice];
    if (!visionado) return;
    const titulo = pelicula.titulo || pelicula.title || '';

    const cambio = await pedirCambiosVisionado(visionado, titulo);
    // Mientras estaba abierta la ventana se ha cerrado la ficha o se ha abierto otra
    if (!cambio || peliculaActual !== pelicula) return;

    let nuevaLista;
    if (cambio.accion === 'eliminar') {
        const donde = visionado.tipo === 'En casa' ? 'en casa' : 'en el cine';
        const unico = lista.length === 1;
        const seguro = await confirmar(`¿Eliminar el visionado del ${fechaLarga(visionado.fecha)} ${donde}?`
            + (unico ? ` Es el único: «${titulo}» volverá a Pendientes.` : ''), { aceptar: 'Eliminar', peligro: true });
        if (!seguro || peliculaActual !== pelicula) return;
        nuevaLista = lista.filter((_, i) => i !== indice);
    } else {
        if (cambio.fecha === visionado.fecha && cambio.tipo === visionado.tipo && !visionado.aprox) return;
        nuevaLista = lista
            .map((v, i) => i === indice ? { fecha: cambio.fecha, tipo: cambio.tipo } : v)
            .sort((a, b) => a.fecha.localeCompare(b.fecha));
    }

    guardandoVisionado = true;
    try {
        const data = datosVisionados(pelicula, nuevaLista);
        const guardada = await pb.collection(window.CONFIG.COLLECTION_NAME).update(pelicula.id, data, { fields: CAMPOS_COLECCION });

        actualizarEnColeccion(guardada);
        peliculaActual = { ...pelicula, ...guardada };
        if (cambio.accion === 'eliminar') {
            aviso(nuevaLista.length > 0 ? 'Visionado eliminado' : 'Visionado eliminado: vuelve a Pendientes', 'ok');
        } else {
            aviso('Visionado guardado', 'ok');
        }
        mostrarDetalle(peliculaActual, true);
    } catch (error) {
        console.error('Error al guardar el visionado:', error);
        aviso('No se pudo guardar el visionado: ' + error.message, 'error');
    } finally {
        guardandoVisionado = false;
    }
}

async function seleccionarPelicula(pelicula) {
    if (!pb.authStore.isValid || !pb.authStore.model) {
        aviso("Inicia sesión para añadir películas.", 'error');
        return;
    }

    const userModel = pb.authStore.model;
    const titulo = pelicula.title || pelicula.name || pelicula.titulo;

    try {
        const tmdbId = pelicula.id || pelicula.tmdb_id;
        const existe = await pb.collection(window.CONFIG.COLLECTION_NAME).getList(1, 1, {
            filter: `user = "${userModel.id}" && tmdb_id = "${tmdbId}"`
        });

        if (existe.totalItems > 0) {
            aviso(`«${titulo}» ya está en tu lista.`);
            return;
        }

        // Con los créditos, que se guardan para las estadísticas de dirección y reparto
        const tmdbRes = await fetch(`https://api.themoviedb.org/3/movie/${tmdbId}?api_key=${API_KEY}&language=es-ES&append_to_response=credits`);
        const fullData = await tmdbRes.json();

        const generos = fullData.genres ? fullData.genres.map(g => g.name).join(', ') : '';
        const duracion = fullData.runtime || 120;

        const datosParaPB = {
            titulo: titulo,
            tmdb_id: tmdbId,
            sinopsis: fullData.overview || pelicula.overview || pelicula.sinopsis,
            poster_url: fullData.poster_path ? `https://image.tmdb.org/t/p/w500${fullData.poster_path}` : (pelicula.poster_url || ''),
            fecha_estreno: fullData.release_date || pelicula.release_date || pelicula.fecha_estreno || '',
            puntuacion_tmdb: fullData.vote_average || pelicula.puntuacion_tmdb,
            estado: 'Pendiente',
            generos: generos,
            duracion_media: duracion,
            num_casa: 0,
            num_cine: 0,
            user: userModel.id,
            // Si TMDB no trae los créditos se dejan sin rellenar (el botón de Estadísticas los completa)
            ...(fullData.credits ? creditosParaGuardar(fullData.credits) : {})
        };

        const creada = await pb.collection(window.CONFIG.COLLECTION_NAME).create(datosParaPB);
        // A la copia en memoria, solo con los campos de la colección que se descargan
        const campos = CAMPOS_COLECCION.split(',');
        actualizarEnColeccion(Object.fromEntries(campos.filter(c => c in creada).map(c => [c, creada[c]])));
        // Si las estadísticas ya tienen los créditos cargados, que no la cuenten como incompleta
        if (creditosColeccion && Array.isArray(creada.directores) && Array.isArray(creada.reparto)) {
            creditosColeccion.set(creada.id, { directores: creada.directores, reparto: creada.reparto });
        }
        aviso(`«${titulo}» añadida a Pendientes`, 'ok');
        await salirDeFicha();
        cargarTendenciasTMDB(true);
    } catch (error) {
        console.error('Error al guardar:', error);
        aviso('No se pudo añadir la película: ' + error.message, 'error');
    }
}

// Cierra la ficha y todo lo que se haya abierto desde ella (personas y otras películas)
async function cerrarDetalle() {
    detalleActual++; // una ficha que aún se estaba cargando ya no se abre
    historialFicha = [];
    cerrarVistaPersona();
    actualizarBotonVolver();
    document.getElementById('detailView').style.display = 'none';
    document.body.style.overflow = estadisticasAbiertas ? 'hidden' : 'auto';
    peliculaActual = null;
    // Las pestañas, con los cambios ya guardados en la copia en memoria (sin descargar nada)
    pintarColeccion();
    // Si se abrió desde las estadísticas, refrescarlas (puede haber un visionado nuevo)
    if (estadisticasAbiertas) {
        const vista = document.getElementById('statsView');
        const scroll = vista.scrollTop;
        renderEstadisticas();
        vista.scrollTop = scroll;
    }
}

// --- PERSONAS (DIRECCIÓN Y REPARTO) Y NAVEGACIÓN ENTRE FICHAS ---
//
// Desde la ficha se abre una persona (encima) y desde su filmografía otra película (la
// ficha cambia de película), y así sucesivamente. historialFicha guarda las pantallas que
// han quedado debajo para volver atrás; se alternan: película, persona, película...
// Si la última es una película, la persona está encima; si no, la ficha.
let historialFicha = [];
let personaMostrada = null;          // { id, rol, expandidas: Set } de la vista de persona
let turnoPersona = 0;                // para ignorar respuestas de una persona que ya se ha cambiado
const cachePersonas = new Map();     // id → datos de TMDB (con su filmografía)
const personasConocidas = new Map(); // id → { name, profile_path } de los créditos ya vistos

const OFICIOS = {
    Acting: 'Interpretación', Directing: 'Dirección', Writing: 'Guion', Production: 'Producción',
    Camera: 'Fotografía', Editing: 'Montaje', Sound: 'Sonido', Art: 'Dirección artística',
    'Costume & Make-Up': 'Vestuario y maquillaje', 'Visual Effects': 'Efectos visuales',
    Lighting: 'Iluminación', Crew: 'Equipo técnico'
};

// Apariciones como sí mismo (documentales, making of...): no cuentan como interpretación
const COMO_SI_MISMO = /^\s*(self|himself|herself|themselves|él mismo|ella misma|s[ií] mism[oa]|ell[oa]s mism[oa]s)\b/i;

// Referencia mínima a la película de la ficha para volver a ella: al reabrirla,
// mostrarDetalle la busca en la colección y así se ve tal como esté entonces
function refPelicula(p) {
    return {
        id: Number(p.collectionId ? p.tmdb_id : (p.id || p.tmdb_id)),
        title: p.titulo || p.title || p.name || '',
        poster_url: p.poster_url || '',
        poster_path: p.poster_path || null,
        release_date: p.fecha_estreno || p.release_date || '',
        overview: p.sinopsis || p.overview || '',
        vote_average: p.puntuacion_tmdb || p.vote_average || 0
    };
}

function actualizarBotonVolver() {
    document.getElementById('detailBack').classList.toggle('hidden', historialFicha.length === 0);
}

// Prepara la ficha para otra película: sin la anterior asomando mientras llegan los datos
function vaciarFicha(tmdbId) {
    if (prepararFondoDetalle(tmdbId)) document.getElementById('detailBody').innerHTML = '';
    document.getElementById('detailView').scrollTop = 0;
}

// Desde la ficha (botón de dirección o del reparto) o desde las estadísticas, donde no hay
// ficha debajo: al volver atrás desde la persona se cierra y se ven las estadísticas.
// filtro (desde «más vistos»): { peliculas, año } = solo esas películas vistas, no toda su filmografía
function abrirPersona(id, rol, filtro = null) {
    if (peliculaActual) {
        historialFicha.push({
            tipo: 'pelicula',
            pelicula: refPelicula(peliculaActual),
            scroll: document.getElementById('detailView').scrollTop
        });
    }
    actualizarBotonVolver();
    mostrarPersona(Number(id), rol, { filtro });
}

// Desde la filmografía de una persona
function abrirPeliculaDesdePersona(pelicula) {
    if (!personaMostrada) return;
    historialFicha.push({
        tipo: 'persona',
        id: personaMostrada.id,
        rol: personaMostrada.rol,
        filtro: personaMostrada.filtro,
        expandidas: [...personaMostrada.expandidas],
        scroll: document.getElementById('personView').scrollTop
    });
    actualizarBotonVolver();
    vaciarFicha(pelicula.id);
    cerrarVistaPersona();
    mostrarDetalle(pelicula, false);
}

async function volverAtras() {
    const anterior = historialFicha.pop();
    actualizarBotonVolver();
    if (!anterior) return cerrarDetalle();

    if (anterior.tipo === 'persona') {
        return mostrarPersona(anterior.id, anterior.rol, anterior);
    }

    // Debajo de la persona sigue la ficha; solo hay que volver a pintarla si es de otra película
    const otra = prepararFondoDetalle(anterior.pelicula.id);
    if (otra) document.getElementById('detailBody').innerHTML = '';
    cerrarVistaPersona();
    if (otra) {
        await mostrarDetalle(anterior.pelicula, false);
        document.getElementById('detailView').scrollTop = anterior.scroll;
    }
}

// Tras añadir o eliminar una película: si se llegó a ella desde una persona, se vuelve a
// la persona (con la etiqueta ya al día); si no, se cierra la ficha
function salirDeFicha() {
    return historialFicha.length > 0 ? volverAtras() : cerrarDetalle();
}

function cerrarVistaPersona() {
    turnoPersona++;
    personaMostrada = null;
    document.getElementById('personView').style.display = 'none';
}

async function datosPersona(id) {
    if (cachePersonas.has(id)) return cachePersonas.get(id);
    const res = await fetch(`https://api.themoviedb.org/3/person/${id}?api_key=${API_KEY}&language=es-ES&append_to_response=movie_credits`);
    if (!res.ok) throw new Error(`TMDB ${res.status}`);
    const datos = await res.json();
    cachePersonas.set(id, datos);
    return datos;
}

// tmdb_id → 'vista' | 'pendiente' de toda la colección (de la copia en memoria, que está
// al día con cada cambio que se guarda)
function estadosColeccion() {
    const estados = new Map();
    misPeliculas.forEach(r => estados.set(String(r.tmdb_id), estadoDe(r) === 'Pendiente' ? 'pendiente' : 'vista'));
    return estados;
}

// Más recientes primero; las que aún no tienen fecha, al final
function ordenarFilmografia(lista) {
    return lista.slice().sort((a, b) => {
        const fa = a.release_date || '', fb = b.release_date || '';
        if (!fa !== !fb) return fa ? -1 : 1;
        return fb.localeCompare(fa) || (b.popularity || 0) - (a.popularity || 0);
    });
}

// 'AAAA-MM-DD' de nacimiento → años cumplidos hasta hoy o hasta 'hasta'
function edad(nacimiento, hasta) {
    const [a1, m1, d1] = String(nacimiento).split('-').map(Number);
    const fin = hasta ? String(hasta).split('-').map(Number) : fechaLocal(new Date()).split('-').map(Number);
    if (!a1 || !fin[0]) return null;
    return fin[0] - a1 - ((fin[1] < m1 || (fin[1] === m1 && fin[2] < d1)) ? 1 : 0);
}

// opciones: { scroll, expandidas, filtro } para volver a una persona tal como se dejó
// (filtro: ver abrirPersona)
async function mostrarPersona(id, rol, { scroll = 0, expandidas = [], filtro = null } = {}) {
    const vista = document.getElementById('personView');
    const cuerpo = document.getElementById('personBody');
    const turno = ++turnoPersona;
    personaMostrada = { id, rol, filtro, expandidas: new Set(expandidas) };

    const conocida = cachePersonas.get(id) || personasConocidas.get(id);
    document.getElementById('personViewTitle').textContent = conocida?.name || '';
    // Al volver a la persona que ya estaba pintada se enseña tal cual; si no, tarjetas de carga
    const yaPintada = cuerpo.dataset.persona === String(id);
    if (!yaPintada) {
        cuerpo.dataset.persona = String(id);
        cuerpo.dataset.firma = '';
        cuerpo.innerHTML = '';
        const grid = crearEl('div', 'results-grid person-cargando');
        cuerpo.appendChild(grid);
        mostrarEsqueletos(grid, 6);
    }
    vista.style.display = 'block';
    vista.scrollTop = yaPintada ? scroll : 0;

    try {
        const [persona, estados] = await Promise.all([datosPersona(id), estadosColeccion()]);
        if (turno !== turnoPersona) return;
        // Solo se repinta si ha cambiado algo de su filmografía en tu colección (p. ej. al
        // añadir una de sus películas), para que las carátulas no parpadeen
        const firma = firmaPersona(persona, estados, filtro);
        if (!yaPintada || cuerpo.dataset.firma !== firma) {
            pintarPersona(persona, estados);
            cuerpo.dataset.firma = firma;
        }
        vista.scrollTop = scroll;
    } catch (error) {
        console.error('Error al cargar la persona:', error);
        if (turno !== turnoPersona) return;
        cuerpo.dataset.persona = '';
        cuerpo.innerHTML = '';
        cuerpo.appendChild(crearEl('p', 'grid-message', 'No se pudieron cargar sus datos.'));
    }
}

// Lo que se enseña (todo o solo las vistas) y lo que hay de su filmografía en tu colección,
// para saber si hay que repintar
function firmaPersona(persona, estados, filtro) {
    const creditos = persona.movie_credits || {};
    const peliculas = [...(creditos.cast || []), ...(creditos.crew || []), ...(filtro?.peliculas || [])];
    const modo = filtro ? `vistas:${filtro.año || ''}:${filtro.peliculas.map(m => m.id).join('.')}` : 'todas';
    return modo + '|' + [...new Set(peliculas
        .map(m => estados.has(String(m.id)) ? `${m.id}:${estados.get(String(m.id))}` : '')
        .filter(Boolean))].sort().join(',');
}

function pintarPersona(persona, estados) {
    const cuerpo = document.getElementById('personBody');
    cuerpo.innerHTML = '';
    document.getElementById('personViewTitle').textContent = persona.name || '';

    // Perfil: foto, oficio, nacimiento y biografía
    const perfil = crearEl('div', 'person-perfil');
    perfil.insertAdjacentHTML('beforeend', avatarPersona(persona, 'h632'));
    const datos = crearEl('div', 'person-datos');
    if (OFICIOS[persona.known_for_department]) {
        datos.appendChild(crearEl('span', 'genre-chip person-oficio', OFICIOS[persona.known_for_department]));
    }
    const dato = (nombreIcono, texto) => {
        const el = crearEl('span', 'person-dato');
        el.innerHTML = icono(nombreIcono);
        el.appendChild(document.createTextNode(texto));
        datos.appendChild(el);
    };
    if (persona.birthday) {
        const años = persona.deathday ? null : edad(persona.birthday);
        dato('calendar', `Nació el ${fechaLarga(persona.birthday)}` + (años !== null ? ` · ${años} años` : ''));
    }
    if (persona.place_of_birth) dato('pin', persona.place_of_birth);
    if (persona.deathday) {
        const años = persona.birthday ? edad(persona.birthday, persona.deathday) : null;
        dato('calendar', `Murió el ${fechaLarga(persona.deathday)}` + (años !== null ? ` · a los ${años} años` : ''));
    }
    perfil.appendChild(datos);
    cuerpo.appendChild(perfil);

    if (persona.biography) {
        const bio = crearEl('p', 'person-bio', persona.biography);
        cuerpo.appendChild(bio);
        // «Leer más» solo si el texto no cabe en las líneas que se enseñan
        if (bio.scrollHeight > bio.clientHeight + 2) {
            const mas = crearEl('button', 'btn-leer-mas', 'Leer más');
            mas.type = 'button';
            mas.addEventListener('click', () => {
                const abierta = bio.classList.toggle('abierta');
                mas.textContent = abierta ? 'Leer menos' : 'Leer más';
            });
            cuerpo.appendChild(mas);
        }
    }

    const filtro = personaMostrada?.filtro;
    let secciones;
    if (filtro) {
        // Desde «más vistos» de las estadísticas: solo las películas que cuentan en el ranking
        // (si alguna ya no está vista, p. ej. porque se ha eliminado, deja de salir)
        const lista = ordenarFilmografia(filtro.peliculas.filter(m => estados.get(String(m.id)) === 'vista'));
        const n = lista.length;
        secciones = [{
            clave: 'vistas',
            titulo: personaMostrada.rol === 'direccion' ? 'Dirección' : 'Interpretación',
            lista,
            cuenta: `${n} ${n === 1 ? 'película vista' : 'películas vistas'}` + (filtro.año ? ` en ${filtro.año}` : ''),
            sinEtiquetas: true // todas son vistas: la etiqueta no dice nada
        }].filter(s => s.lista.length > 0);
    } else {
        // Filmografía: primero la sección del papel por el que se ha abierto
        const creditos = persona.movie_credits || {};
        secciones = [
            { clave: 'direccion', titulo: 'Dirección', lista: (creditos.crew || []).filter(c => c.job === 'Director') },
            { clave: 'reparto', titulo: 'Interpretación', lista: (creditos.cast || []).filter(c => !COMO_SI_MISMO.test(c.character || '')) }
        ]
            .map(s => {
                const lista = ordenarFilmografia(unicosPorId(s.lista.filter(m => !m.adult)));
                const vistas = lista.filter(m => estados.get(String(m.id)) === 'vista').length;
                const n = lista.length;
                return { ...s, lista, cuenta: `${n} ${n === 1 ? 'película' : 'películas'}` + (vistas ? ` · has visto ${vistas}` : '') };
            })
            .filter(s => s.lista.length > 0);
        const primera = personaMostrada?.rol || (persona.known_for_department === 'Directing' ? 'direccion' : 'reparto');
        secciones.sort((a, b) => (b.clave === primera) - (a.clave === primera));
    }

    if (secciones.length === 0) {
        cuerpo.appendChild(crearEl('p', 'grid-message', filtro ? 'Ya no hay películas vistas suyas.' : 'No hay películas suyas en TMDB.'));
    }

    secciones.forEach(s => {
        const seccion = crearEl('section', 'person-seccion');
        const cabecera = crearEl('h3', 'mes-titulo', s.titulo);
        const n = s.lista.length;
        cabecera.appendChild(crearEl('span', 'mes-cuenta', s.cuenta));
        const grid = crearEl('div', 'results-grid');
        const verTodas = crearEl('button', 'btn-ghost btn-ver-todas', `Ver las ${n} películas`);
        verTodas.type = 'button';
        seccion.append(cabecera, grid, verTodas);
        cuerpo.appendChild(seccion);

        const pintar = () => {
            const todas = !!personaMostrada?.expandidas.has(s.clave);
            const visibles = todas ? s.lista : s.lista.slice(0, MAX_FILMOGRAFIA);
            pintarRejilla(grid, visibles.map(m => ({
                clave: String(m.id),
                crear: () => tarjetaFilmografia(m, s.sinEtiquetas ? null : estados.get(String(m.id)))
            })));
            verTodas.classList.toggle('hidden', todas || n <= MAX_FILMOGRAFIA);
        };
        verTodas.addEventListener('click', () => {
            personaMostrada?.expandidas.add(s.clave);
            pintar();
        });
        pintar();
    });

    // Con solo las vistas, se puede pasar a toda su filmografía
    if (filtro) {
        const todo = crearEl('button', 'btn-ghost btn-ver-todas', 'Ver toda su filmografía');
        todo.type = 'button';
        todo.addEventListener('click', () => {
            if (!personaMostrada) return;
            personaMostrada.filtro = null;
            personaMostrada.expandidas.clear();
            pintarPersona(persona, estados);
            cuerpo.dataset.firma = firmaPersona(persona, estados, null);
            cuerpo.querySelector('.person-seccion')?.scrollIntoView({ block: 'start' });
        });
        cuerpo.appendChild(todo);
    }
}

// Tarjeta de la filmografía, con lo que es en tu colección. Vale para películas de TMDB
// (poster_path) y para las de tu colección (poster_url)
function tarjetaFilmografia(pelicula, estado) {
    const chips = {
        vista: { clase: 'chip-arriba chip-vista', icono: 'check', texto: 'Vista' },
        pendiente: { clase: 'chip-arriba chip-pendiente', icono: 'pendiente', texto: 'Pendiente' }
    };
    return crearTarjeta({
        poster: pelicula.poster_path ? `https://image.tmdb.org/t/p/w342${pelicula.poster_path}` : posterMiniatura(pelicula.poster_url),
        titulo: pelicula.title || pelicula.name,
        año: pelicula.release_date ? pelicula.release_date.split('-')[0] : 'Sin fecha',
        chip: chips[estado] || null,
        alPulsar: () => abrirPeliculaDesdePersona(pelicula)
    });
}

// --- ESTADÍSTICAS POR MES Y AÑO ---
const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const MESES_CORTOS = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
let estadisticasAbiertas = false;
let añoEstadisticas = null;

// Todos los visionados con fecha de la colección, cada uno con su película
function todosLosVisionados() {
    const lista = [];
    misPeliculas.forEach(pelicula => {
        visionadosDe(pelicula).forEach(v => {
            const [año, mes, dia] = v.fecha.split('-').map(Number);
            if (año && mes) lista.push({ ...v, año, mes, dia: dia || 1, pelicula });
        });
    });
    return lista;
}

function contarTipos(lista) {
    const casa = lista.filter(v => v.tipo === 'En casa').length;
    return { total: lista.length, casa, cine: lista.length - casa };
}

function textoVisionados(n) {
    return `${n} ${n === 1 ? 'visionado' : 'visionados'}`;
}

function abrirEstadisticas() {
    estadisticasAbiertas = true;
    const vista = document.getElementById('statsView');
    vista.style.display = 'block';
    vista.scrollTop = 0;
    document.body.style.overflow = 'hidden';
    renderEstadisticas();
    cargarCreditosColeccion();
}

// --- ESTADÍSTICAS DE DIRECCIÓN Y REPARTO ---
//
// Los créditos de cada película se guardan en PocketBase (campos JSON 'directores' y
// 'reparto', ver creditosParaGuardar) y solo se descargan al abrir las estadísticas.
let creditosColeccion = null;   // id del registro → { directores, reparto } (solo las que los tienen)
let estadoCreditos = 'cargando'; // 'cargando' | 'ok' | 'sin-campos' | 'error'
let progresoCreditos = null;    // { hechas, total, fallos } mientras se completan las que faltan
let alcanceCreditos = 'siempre'; // 'siempre' | 'año' (el año seleccionado arriba)
let turnoCreditos = 0;
const MAX_RANKING = 10;

async function cargarCreditosColeccion() {
    if (!pb.authStore.isValid || !pb.authStore.model) return;
    const turno = ++turnoCreditos;
    // Mientras se completan, el mapa ya está y se va llenando: no se vuelve a pedir
    if (progresoCreditos) return pintarCreditosEstadisticas();
    if (!creditosColeccion) {
        estadoCreditos = 'cargando';
        pintarCreditosEstadisticas();
    }
    try {
        const records = await pb.collection(window.CONFIG.COLLECTION_NAME).getFullList({
            filter: `user = "${pb.authStore.model.id}"`,
            fields: 'id,directores,reparto'
        });
        if (turno !== turnoCreditos) return;
        const mapa = new Map();
        // Si los campos no existen en la colección, PocketBase no los devuelve (ni siquiera vacíos)
        const hayCampos = records.length === 0 || records.some(r => 'directores' in r);
        records.forEach(r => {
            if (Array.isArray(r.directores) && Array.isArray(r.reparto)) {
                mapa.set(r.id, { directores: r.directores, reparto: r.reparto });
            }
        });
        creditosColeccion = mapa;
        estadoCreditos = hayCampos ? 'ok' : 'sin-campos';
    } catch (error) {
        console.error('Error al cargar la dirección y el reparto:', error);
        if (turno !== turnoCreditos) return;
        if (!creditosColeccion) estadoCreditos = 'error';
    }
    pintarCreditosEstadisticas();
}

// Personas más repetidas en las películas vistas (siempre o en el año seleccionado), por nº
// de películas y, a igualdad, por nº de visionados. Solo las que salen en más de una.
function rankingCreditos(clave) {
    const cuenta = new Map();
    misPeliculas.forEach(pelicula => {
        const creditos = creditosColeccion?.get(pelicula.id);
        if (!creditos) return;
        const visionados = visionadosDe(pelicula).filter(v => alcanceCreditos === 'siempre' || v.fecha.startsWith(`${añoEstadisticas}-`));
        if (visionados.length === 0) return;
        unicosPorId(creditos[clave] || []).forEach(p => {
            const e = cuenta.get(p.id) || { persona: p, peliculas: 0, visionados: 0, vistas: [] };
            e.peliculas++;
            e.visionados += visionados.length;
            e.vistas.push(pelicula);
            cuenta.set(p.id, e);
        });
    });
    return [...cuenta.values()]
        .filter(e => e.peliculas > 1)
        .sort((a, b) => b.peliculas - a.peliculas || b.visionados - a.visionados
            || String(a.persona.nombre).localeCompare(String(b.persona.nombre), 'es'))
        .slice(0, MAX_RANKING);
}

function crearRanking(titulo, clave, rol) {
    const tarjeta = crearTarjetaGrafico(titulo, alcanceCreditos === 'siempre'
        ? 'Por número de películas vistas'
        : `Por número de películas vistas en ${añoEstadisticas}`);
    const filas = rankingCreditos(clave);
    if (filas.length === 0) {
        tarjeta.appendChild(crearEl('p', 'ranking-vacio', 'Todavía no hay nadie con más de una película vista.'));
        return tarjeta;
    }
    const max = filas[0].peliculas;
    const lista = crearEl('ol', 'ranking');
    filas.forEach((e, i) => {
        const p = e.persona;
        personasConocidas.set(p.id, { name: p.nombre, profile_path: p.foto || null });
        const item = crearEl('li');
        const boton = crearEl('button', 'ranking-item');
        boton.type = 'button';
        boton.setAttribute('aria-label', `${p.nombre}: ${e.peliculas} películas`);
        boton.appendChild(crearEl('span', 'ranking-pos', String(i + 1)));
        boton.insertAdjacentHTML('beforeend', avatarPersona({ name: p.nombre, profile_path: p.foto || null }));
        const info = crearEl('span', 'ranking-info');
        info.appendChild(crearEl('span', 'ranking-nombre', p.nombre));
        const barra = crearEl('span', 'ranking-barra');
        const relleno = crearEl('span');
        relleno.style.width = `${Math.round(e.peliculas / max * 100)}%`;
        barra.appendChild(relleno);
        info.appendChild(barra);
        boton.appendChild(info);
        const numero = crearEl('span', 'ranking-cuenta', String(e.peliculas));
        numero.appendChild(crearEl('small', '', ' películas'));
        boton.appendChild(numero);
        // Su pantalla, solo con las películas que cuentan aquí
        boton.addEventListener('click', () => abrirPersona(p.id, rol, {
            peliculas: e.vistas.map(refPelicula),
            año: alcanceCreditos === 'año' ? añoEstadisticas : null
        }));
        item.appendChild(boton);
        lista.appendChild(item);
    });
    tarjeta.appendChild(lista);
    return tarjeta;
}

// Pinta (o repinta) la sección de dirección y reparto de las estadísticas, si está a la vista
function pintarCreditosEstadisticas() {
    const seccion = document.getElementById('statsCreditos');
    if (!seccion) return;
    seccion.replaceChildren();

    const cabecera = crearEl('div', 'creditos-cabecera');
    cabecera.appendChild(crearEl('h3', 'creditos-titulo', 'Dirección y reparto'));
    const selector = crearEl('div', 'segmentado');
    selector.setAttribute('role', 'group');
    selector.setAttribute('aria-label', 'Periodo');
    [['siempre', 'Siempre'], ['año', `En ${añoEstadisticas}`]].forEach(([valor, texto]) => {
        const b = crearEl('button', '', texto);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(alcanceCreditos === valor));
        b.addEventListener('click', () => {
            alcanceCreditos = valor;
            pintarCreditosEstadisticas();
        });
        selector.appendChild(b);
    });
    cabecera.appendChild(selector);
    seccion.appendChild(cabecera);

    if (estadoCreditos === 'sin-campos') {
        const aviso = crearEl('div', 'creditos-aviso');
        aviso.appendChild(crearEl('p', '', 'Para ver estas estadísticas hay que crear dos campos de tipo JSON en la colección de PocketBase: «directores» y «reparto».'));
        seccion.appendChild(aviso);
        return;
    }
    if (!creditosColeccion) {
        seccion.appendChild(crearEl('p', 'ranking-vacio', estadoCreditos === 'error'
            ? 'No se pudieron cargar la dirección y el reparto.'
            : 'Cargando dirección y reparto…'));
        return;
    }

    // Películas de la colección sin los créditos guardados (las añadidas antes de esto)
    const faltan = misPeliculas.filter(r => !creditosColeccion.has(r.id)).length;
    if (progresoCreditos) {
        const { hechas, total } = progresoCreditos;
        const aviso = crearEl('div', 'creditos-aviso');
        aviso.appendChild(crearEl('p', '', `Completando la dirección y el reparto… ${hechas} de ${total}`));
        const barra = crearEl('div', 'progreso');
        barra.setAttribute('role', 'progressbar');
        barra.setAttribute('aria-valuemin', '0');
        barra.setAttribute('aria-valuemax', String(total));
        barra.setAttribute('aria-valuenow', String(hechas));
        const relleno = crearEl('span');
        relleno.style.width = `${Math.round(hechas / Math.max(1, total) * 100)}%`;
        barra.appendChild(relleno);
        aviso.appendChild(barra);
        seccion.appendChild(aviso);
    } else if (faltan > 0) {
        const aviso = crearEl('div', 'creditos-aviso');
        aviso.appendChild(crearEl('p', '', faltan === 1
            ? 'Falta la dirección y el reparto de 1 película de tu colección.'
            : `Faltan la dirección y el reparto de ${faltan} películas de tu colección.`));
        const boton = crearEl('button', 'btn-ghost', 'Completar ahora');
        boton.type = 'button';
        boton.addEventListener('click', completarCreditos);
        aviso.appendChild(boton);
        seccion.appendChild(aviso);
    }

    const rejilla = crearEl('div', 'ranking-grid');
    rejilla.appendChild(crearRanking('Directores más vistos', 'directores', 'direccion'));
    rejilla.appendChild(crearRanking('Intérpretes más vistos', 'reparto', 'reparto'));
    seccion.appendChild(rejilla);
}

// Créditos de una película para guardar; las que ya no están en TMDB quedan vacías
async function creditosTMDB(tmdbId) {
    for (let intento = 0; intento < 3; intento++) {
        const res = await fetch(`https://api.themoviedb.org/3/movie/${tmdbId}/credits?api_key=${API_KEY}`);
        if (res.status === 429) { // demasiadas peticiones seguidas: esperar y reintentar
            await new Promise(r => setTimeout(r, 2000));
            continue;
        }
        if (res.status === 404) return { directores: [], reparto: [] };
        if (!res.ok) throw new Error(`TMDB ${res.status}`);
        return creditosParaGuardar(await res.json());
    }
    throw new Error('TMDB 429');
}

// Rellena la dirección y el reparto de las películas que no los tienen (una vez; las nuevas
// ya se guardan con ellos). Sigue aunque se cierren las estadísticas.
const HILOS_COMPLETAR = 4;
async function completarCreditos() {
    if (progresoCreditos || !creditosColeccion) return;
    const cola = misPeliculas.filter(r => !creditosColeccion.has(r.id));
    if (cola.length === 0) return;

    progresoCreditos = { hechas: 0, total: cola.length, fallos: 0 };
    pintarCreditosEstadisticas();
    let sinCampos = false;
    // Repintar el progreso como mucho cada 400 ms (las películas terminan casi a la vez)
    let repintado = null;
    const repintar = () => {
        repintado ??= setTimeout(() => {
            repintado = null;
            if (progresoCreditos) pintarCreditosEstadisticas();
        }, 400);
    };

    const trabajar = async () => {
        while (cola.length > 0 && !sinCampos) {
            const pelicula = cola.shift();
            try {
                const datos = await creditosTMDB(pelicula.tmdb_id);
                // Cualquier cambio actualiza 'updated', que es la fecha de visionado de las películas
                // vistas antes de existir fecha_vista: se fija en fecha_vista para que no se muevan
                if (estadoDe(pelicula) !== 'Pendiente' && !pelicula.fecha_vista && pelicula.updated) {
                    datos.fecha_vista = pelicula.updated;
                }
                const guardado = await pb.collection(window.CONFIG.COLLECTION_NAME).update(pelicula.id, datos, { fields: 'id,directores,reparto' });
                if (!('directores' in guardado)) { // la colección no tiene los campos
                    sinCampos = true;
                    break;
                }
                if (datos.fecha_vista) pelicula.fecha_vista = datos.fecha_vista;
                creditosColeccion.set(pelicula.id, { directores: datos.directores, reparto: datos.reparto });
            } catch (error) {
                console.error(`Error al completar «${pelicula.titulo}»:`, error);
                progresoCreditos.fallos++;
            }
            progresoCreditos.hechas++;
            repintar();
        }
    };
    await Promise.all(Array.from({ length: HILOS_COMPLETAR }, trabajar));

    const { total, fallos } = progresoCreditos;
    progresoCreditos = null;
    if (sinCampos) {
        estadoCreditos = 'sin-campos';
        aviso('Faltan los campos «directores» y «reparto» en la colección de PocketBase.', 'error');
    } else if (fallos > 0) {
        aviso(`No se pudieron completar ${fallos} de ${total} películas. Puedes volver a intentarlo.`, 'error');
    } else {
        aviso('Dirección y reparto completados', 'ok');
    }
    pintarCreditosEstadisticas();
}

function cerrarEstadisticas() {
    estadisticasAbiertas = false;
    document.getElementById('statsView').style.display = 'none';
    ocultarTooltipGrafico();
    document.body.style.overflow = 'auto';
}

function crearEl(tag, clase, texto) {
    const el = document.createElement(tag);
    if (clase) el.className = clase;
    if (texto !== undefined) el.textContent = texto;
    return el;
}

function crearLeyenda() {
    const leyenda = crearEl('div', 'chart-legend');
    [['casa-fill', 'En casa'], ['cine-fill', 'En el cine']].forEach(([clase, texto]) => {
        const item = crearEl('span', 'legend-item');
        item.appendChild(crearEl('span', `legend-swatch ${clase}`));
        item.appendChild(document.createTextNode(texto));
        leyenda.appendChild(item);
    });
    return leyenda;
}

// Gráfico de columnas apiladas (casa abajo, cine arriba) con el total en cada columna.
// columnas: [{ etiqueta, titulo, casa, cine, total }]
function crearGraficoColumnas(columnas, { seleccionada = -1, alPulsar } = {}) {
    const ALTO = 150;
    const max = Math.max(1, ...columnas.map(c => c.total));
    const grafico = crearEl('div', 'bar-chart');

    columnas.forEach((c, i) => {
        const col = crearEl('button', 'bar-col' + (i === seleccionada ? ' selected' : ''));
        col.type = 'button';
        col.disabled = c.total === 0 && !c.siempreActiva;
        col.setAttribute('aria-label', `${c.titulo}: ${textoVisionados(c.total)}, ${c.casa} en casa y ${c.cine} en el cine`);
        if (i === seleccionada) col.setAttribute('aria-pressed', 'true');

        const plot = crearEl('div', 'bar-plot');
        plot.style.height = `${ALTO + 20}px`;
        if (c.total > 0) {
            plot.appendChild(crearEl('span', 'bar-value', String(c.total)));
            const pila = crearEl('div', 'bar-stack');
            const segmentos = [['casa-fill', c.casa], ['cine-fill', c.cine]].filter(([, n]) => n > 0);
            segmentos.forEach(([clase, n], j) => {
                const seg = crearEl('div', `bar-seg ${clase}` + (j === segmentos.length - 1 ? ' top' : ''));
                seg.style.height = `${Math.max(2, Math.round(n / max * ALTO))}px`;
                pila.appendChild(seg);
            });
            plot.appendChild(pila);
        }
        col.appendChild(plot);
        col.appendChild(crearEl('span', 'bar-label', c.etiqueta));

        col.addEventListener('pointerenter', e => { if (e.pointerType === 'mouse') mostrarTooltipGrafico(c, col); });
        col.addEventListener('pointerleave', ocultarTooltipGrafico);
        // Con teclado (focus-visible) también; al pulsar con ratón/dedo no, para que no se quede flotando
        col.addEventListener('focus', () => { if (col.matches(':focus-visible')) mostrarTooltipGrafico(c, col); });
        col.addEventListener('blur', ocultarTooltipGrafico);
        if (alPulsar) col.addEventListener('click', () => { ocultarTooltipGrafico(); alPulsar(i); });
        grafico.appendChild(col);
    });
    return grafico;
}

function mostrarTooltipGrafico(c, el) {
    const tip = document.getElementById('chartTooltip');
    tip.innerHTML = '';
    tip.appendChild(crearEl('div', 'tt-title', c.titulo));
    tip.appendChild(crearEl('div', 'tt-total', textoVisionados(c.total)));
    [['casa-fill', c.casa, 'en casa'], ['cine-fill', c.cine, 'en el cine']].forEach(([clase, n, texto]) => {
        const fila = crearEl('div', 'tt-row');
        fila.appendChild(crearEl('span', `tt-key ${clase}`));
        fila.appendChild(crearEl('strong', '', String(n)));
        fila.appendChild(document.createTextNode(texto));
        tip.appendChild(fila);
    });
    tip.hidden = false;
    const r = el.getBoundingClientRect();
    const ancho = tip.offsetWidth;
    const izq = Math.min(Math.max(8, r.left + r.width / 2 - ancho / 2), window.innerWidth - ancho - 8);
    tip.style.left = `${izq}px`;
    tip.style.top = `${Math.max(8, r.top - tip.offsetHeight - 8)}px`;
}

function ocultarTooltipGrafico() {
    const tip = document.getElementById('chartTooltip');
    if (tip) tip.hidden = true;
}

function crearTarjetaGrafico(titulo, subtitulo) {
    const tarjeta = crearEl('section', 'chart-card');
    tarjeta.appendChild(crearEl('h3', 'chart-title', titulo));
    if (subtitulo) tarjeta.appendChild(crearEl('p', 'chart-subtitle', subtitulo));
    return tarjeta;
}

function renderEstadisticas() {
    const cuerpo = document.getElementById('statsViewBody');
    cuerpo.innerHTML = '';
    ocultarTooltipGrafico();

    const visionados = todosLosVisionados();
    if (visionados.length === 0) {
        const vacio = crearEl('div', 'empty-state');
        const iconoVacio = crearEl('span', 'empty-icon');
        iconoVacio.innerHTML = icono('chart');
        vacio.appendChild(iconoVacio);
        vacio.appendChild(crearEl('h3', '', 'Aún no hay visionados'));
        vacio.appendChild(crearEl('p', '', 'Cuando marques películas como vistas aparecerán aquí por mes y año.'));
        cuerpo.appendChild(vacio);
        return;
    }

    // Años desde el primero con visionados hasta el último, sin huecos
    const conAño = visionados.map(v => v.año);
    const primero = Math.min(...conAño), ultimo = Math.max(...conAño);
    const años = [];
    for (let a = primero; a <= ultimo; a++) años.push(a);
    if (!años.includes(añoEstadisticas)) añoEstadisticas = ultimo;

    // 1. Por año (pulsar un año lo selecciona)
    const tarjetaAños = crearTarjetaGrafico('Visionados por año', 'Toca un año para ver sus meses');
    tarjetaAños.appendChild(crearLeyenda());
    tarjetaAños.appendChild(crearGraficoColumnas(
        años.map(a => ({ etiqueta: String(a), titulo: String(a), siempreActiva: true, ...contarTipos(visionados.filter(v => v.año === a)) })),
        { seleccionada: años.indexOf(añoEstadisticas), alPulsar: i => { añoEstadisticas = años[i]; renderEstadisticas(); } }
    ));
    cuerpo.appendChild(tarjetaAños);

    // 2. Resumen del año seleccionado
    const delAño = visionados.filter(v => v.año === añoEstadisticas);
    const resumen = contarTipos(delAño);
    const peliculasDistintas = new Set(delAño.map(v => v.pelicula.id)).size;
    const tarjetaResumen = crearEl('section', 'chart-card');
    tarjetaResumen.appendChild(crearEl('h3', 'chart-title', `Resumen de ${añoEstadisticas}`));
    const rejilla = crearEl('div', 'stats-grid stats-grid-year');
    [[resumen.total, 'Visionados'], [peliculasDistintas, 'Películas'], [resumen.casa, 'En casa'], [resumen.cine, 'En el cine']].forEach(([valor, etiqueta]) => {
        const item = crearEl('div', 'stat-item');
        item.appendChild(crearEl('span', 'stat-value', String(valor)));
        item.appendChild(crearEl('span', 'stat-label', etiqueta));
        rejilla.appendChild(item);
    });
    tarjetaResumen.appendChild(rejilla);
    cuerpo.appendChild(tarjetaResumen);

    // 3. Por mes del año seleccionado (pulsar un mes baja a su lista)
    const tarjetaMeses = crearTarjetaGrafico(`Visionados por mes en ${añoEstadisticas}`, 'Toca un mes para ver sus películas');
    tarjetaMeses.appendChild(crearLeyenda());
    tarjetaMeses.appendChild(crearGraficoColumnas(
        MESES_CORTOS.map((corto, i) => ({ etiqueta: corto, titulo: `${MESES[i]} ${añoEstadisticas}`, ...contarTipos(delAño.filter(v => v.mes === i + 1)) })),
        { alPulsar: i => document.getElementById(`stats-mes-${i + 1}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }) }
    ));
    cuerpo.appendChild(tarjetaMeses);

    // 4. Directores e intérpretes más vistos (se pinta aparte: sus datos llegan después)
    const creditos = crearEl('section', 'creditos-stats');
    creditos.id = 'statsCreditos';
    cuerpo.appendChild(creditos);
    pintarCreditosEstadisticas();

    // 5. Películas de cada mes (más reciente primero)
    for (let mes = 12; mes >= 1; mes--) {
        const delMes = delAño.filter(v => v.mes === mes)
            .sort((a, b) => b.dia - a.dia || a.pelicula.titulo.localeCompare(b.pelicula.titulo));
        if (delMes.length === 0) continue;

        const bloque = crearEl('section', 'mes-bloque');
        bloque.id = `stats-mes-${mes}`;
        const cabecera = crearEl('h3', 'mes-titulo', `${MESES[mes - 1]} ${añoEstadisticas}`);
        const c = contarTipos(delMes);
        cabecera.appendChild(crearEl('span', 'mes-cuenta', `${textoVisionados(c.total)} · ${c.casa} en casa · ${c.cine} en el cine`));
        bloque.appendChild(cabecera);

        const lista = crearEl('div', 'mes-lista');
        delMes.forEach(v => {
            const item = crearEl('button', 'mes-item');
            item.type = 'button';
            const img = document.createElement('img');
            prepararPoster(img, posterMiniatura(v.pelicula.poster_url, 'w185'), v.pelicula.titulo);
            img.alt = '';
            img.loading = 'lazy';
            item.appendChild(img);
            const info = crearEl('div', 'mes-item-info');
            info.appendChild(crearEl('div', 'mes-item-titulo', v.pelicula.titulo || ''));
            info.appendChild(crearEl('div', 'mes-item-fecha', `${v.dia} de ${MESES[mes - 1].toLowerCase()}` + (v.aprox ? ' · fecha aproximada' : '')));
            item.appendChild(info);
            const enCasa = v.tipo === 'En casa';
            item.appendChild(crearEl('span', `status-badge ${enCasa ? 'status-encasa' : 'status-enelcine'}`, enCasa ? 'CASA' : 'CINE'));
            item.addEventListener('click', () => mostrarDetalle(v.pelicula, true));
            lista.appendChild(item);
        });
        bloque.appendChild(lista);
        cuerpo.appendChild(bloque);
    }
}

document.getElementById('statsView').addEventListener('scroll', ocultarTooltipGrafico, { passive: true });

document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (document.getElementById('personView').style.display === 'block') {
        volverAtras();
    } else if (estadisticasAbiertas && document.getElementById('detailView').style.display !== 'block') {
        cerrarEstadisticas();
    }
});

async function borrarPelicula(id, titulo) {
    const seguro = await confirmar(`¿Eliminar «${titulo}» de tu lista? No se puede deshacer.`, { aceptar: 'Eliminar', peligro: true });
    if (!seguro) return;
    try {
        await pb.collection(window.CONFIG.COLLECTION_NAME).delete(id);
        quitarDeColeccion(id);
        aviso(`«${titulo}» eliminada`, 'ok');
        salirDeFicha();
    } catch (error) {
        console.error('Error al eliminar:', error);
        aviso('No se pudo eliminar: ' + error.message, 'error');
    }
}

function mostrarFinishModal() {
    ratingSeleccionado = 0;
    document.querySelectorAll('.star').forEach(s => s.classList.remove('active'));
    document.getElementById('finishNotes').value = peliculaActual.comentarios || '';
    if (peliculaActual.rated) {
        ratingSeleccionado = peliculaActual.rated;
        document.querySelectorAll('.star').forEach(s => {
            if (parseInt(s.getAttribute('data-value')) <= ratingSeleccionado) s.classList.add('active');
        });
    }
    document.getElementById('finishModal').style.display = 'flex';
}

function cerrarFinishModal() {
    document.getElementById('finishModal').style.display = 'none';
}

async function guardarFinalizacion() {
    if (!peliculaActual || !peliculaActual.id) return;
    const notas = document.getElementById('finishNotes').value;
    try {
        const guardada = await pb.collection(window.CONFIG.COLLECTION_NAME).update(peliculaActual.id, {
            rated: ratingSeleccionado,
            comentarios: notas
        }, { fields: CAMPOS_COLECCION });
        actualizarEnColeccion(guardada);
        peliculaActual = { ...peliculaActual, ...guardada };
        cerrarFinishModal();
        aviso('Valoración guardada', 'ok');
        mostrarDetalle(peliculaActual, true);
    } catch (e) {
        aviso("Error al guardar: " + e.message, 'error');
    }
}

async function restaurarSesion() {
    const tokenGuardado = pb.authStore.token;
    const usuarioGuardado = pb.authStore.model;

    if (tokenGuardado && usuarioGuardado) {
        try {
            // Renovar el token persistido al volver a abrir la app.
            await pb.collection('users').authRefresh();
        } catch (error) {
            // Si falla por red/servidor, conservar la sesión local aún vigente.
            if ((!error.status || error.status >= 500) && pb.authStore.token !== tokenGuardado) {
                pb.authStore.save(tokenGuardado, usuarioGuardado);
            }
            console.warn('No se pudo renovar la sesión guardada:', error);
        }
    }

    updateAuthUI();
}

restaurarSesion();
initStars();
document.getElementById('searchInput').addEventListener('keypress', (e) => {
    if (e.key === 'Enter') buscarPeliculas();
});
