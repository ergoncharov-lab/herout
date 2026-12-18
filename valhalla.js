// ==============================================
// 🗺️ VALHALLA-ИНТЕГРАЦИЯ — дорожные расстояния и треки на карте
// Подключается к сайту планирования HEROUT (index.html -> <script src="valhalla.js">).
// Если Valhalla недоступна — сайт автоматически работает по матрице/прямым.
// ==============================================

const VALHALLA = {
    url: (function () {
        try { return localStorage.getItem('valhallaUrl') || 'http://localhost:8003'; }
        catch (e) { return 'http://localhost:8003'; }
    })(),
    enabled: (function () {
        try { return localStorage.getItem('valhallaMode') !== 'off'; } catch (e) { return true; }
    })(),              // чекбокс в шапке: расчёты через Valhalla (вкл) или по матрице (выкл)
    available: null,          // null — ещё не проверяли
    lastCheck: 0,
    sources: {},              // имя точки -> {lat, lon} (из contacts.js / getPointCoordinates)
    stats: { requests: 0, hits: 0, errors: 0 },
    prefillDone: false,
    truck: { height: 4.0, width: 2.55, length: 13.6, weight: 40, axleLoad: 11.5 }, // 🚚 скотовоз = большегруз (можно поменять)
    trackStats: { valhalla: 0, osrm: 0, straight: 0 }, // счётчики источников треков на карте
    trackSources: {},                                  // пара точек -> 'valhalla' | 'osrm' | 'straight' | 'fallback'
    _shapeDiag: false,        // диагностика формата shape — один раз за сессию
    _decodeDiag: false        // диагностика декодера — один раз за сессию
};

// fetch с таймаутом (AbortController): если Valhalla «висит», сайт не зависает.
async function valhallaFetch(path, options, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 10000);
    try {
        return await fetch(VALHALLA.url + path, Object.assign({ signal: ctrl.signal }, options || {}));
    } finally {
        clearTimeout(timer);
    }
}

// ---------- проверка доступности ----------
// Основной признак — /status. Если nginx отдаёт на него 404 (старый конфиг),
// дополнительно пробуем реальный маршрут: если /route работает — Valhalla доступна.
async function valhallaCheck(force) {
    const now = Date.now();
    if (!force && VALHALLA.available !== null && now - VALHALLA.lastCheck < 60000) return VALHALLA.available;
    VALHALLA.lastCheck = now;
    try {
        const r = await valhallaFetch('/status', { method: 'GET' }, 4000);
        if (r.ok) {
            VALHALLA.available = true;
        } else if (r.status === 404) {
            // /status не проксируется — проверяем /route (Москва -> Тверь, обе в ЦФО)
            const r2 = await valhallaFetch('/route', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ locations: [{ lat: 55.7558, lon: 37.6173 }, { lat: 56.8619, lon: 35.9000 }], costing: 'auto' })
            }, 8000);
            VALHALLA.available = r2.ok;
            if (VALHALLA.available) console.warn('🗺️ Valhalla: /status отдаёт 404 (старый nginx.conf), но /route работает. Обновите nginx.conf и выполните docker compose restart nginx');
        } else {
            VALHALLA.available = false;
        }
    } catch (e) {
        VALHALLA.available = false;
    }
    console.log('%c🗺️ Valhalla: ' + (VALHALLA.available ? 'доступна (' + VALHALLA.url + ')' : 'недоступна — расчёты по матрице/прямым'), 'color:#E5173B');
    return VALHALLA.available;
}

// ---------- разбор trip.shape в координаты для Leaflet [lat, lon] ----------
// Valhalla может вернуть shape как GeoJSON LineString (shape_format=geojson),
// массив пар [lat, lon] или polyline-строку — поддерживаем все три варианта.
function valhallaExtractCoords(shape) {
    if (!shape) return [];
    // GeoJSON: {type:"LineString", coordinates:[[lon,lat],...]}
    if (typeof shape === 'object' && !Array.isArray(shape) && Array.isArray(shape.coordinates)) {
        return valhallaFilterCoords(shape.coordinates.filter(p => Array.isArray(p) && p.length >= 2).map(p => [p[1], p[0]]));
    }
    // Массив пар: порядок определяем по значениям (для России долгота может быть > 90)
    if (Array.isArray(shape) && shape.length && Array.isArray(shape[0])) {
        const f = shape[0];
        if (f[0] > 90 && Math.abs(f[1]) <= 90) return valhallaFilterCoords(shape.filter(p => Array.isArray(p) && p.length >= 2).map(p => [p[1], p[0]])); // [lon, lat]
        return valhallaFilterCoords(shape.filter(p => Array.isArray(p) && p.length >= 2).map(p => [p[0], p[1]])); // [lat, lon] — формат Valhalla
    }
    // Строка — polyline Valhalla (precision 6), декодируем сами
    if (typeof shape === 'string' && shape.length > 1) return valhallaFilterCoords(valhallaDecodePolyline(shape));
    return [];
}

// Декодер polyline Valhalla в массив [lat, lon].
// ВАЖНО: Valhalla кодирует форму маршрута (trip.shape) с precision 6 (1e-6),
// а не 5 как OSRM — при неверном множителе координаты получаются «мусорными»
// (огромные/NaN), и Leaflet падает с «coordinates must be finite numbers».
function valhallaDecodePolyline(str) {
    const factor = 1e-6;
    let lat = 0, lon = 0, i = 0;
    const coords = [];
    function decode() {
        let shift = 0, result = 0, byte;
        do {
            if (i >= str.length) return 0;
            byte = str.charCodeAt(i++) - 63;
            result |= (byte & 0x1f) << shift;
            shift += 5;
        } while (byte >= 0x20);
        return (result & 1) ? ~(result >> 1) : (result >> 1);
    }
    while (i < str.length) {
        lat += decode();
        lon += decode();
        coords.push([lat * factor, lon * factor]);
    }
    return coords;
}

// Оставляем только конечные координаты в разумных пределах — защита карты от мусора.
// Если после фильтрации точек < 2, геометрию считаем неразобранной (фоллбэк OSRM/прямая).
function valhallaFilterCoords(coords) {
    return (coords || []).filter(p =>
        Array.isArray(p) && p.length >= 2 &&
        isFinite(p[0]) && isFinite(p[1]) &&
        Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180);
}

// ---------- маршрут между двумя точками ----------
// Запрашиваем геометрию максимально настойчиво: geojson через query-параметр,
// затем leg.shape, затем повторный запрос со стандартным polyline (декодируем сами).
async function valhallaRoute(lat1, lon1, lat2, lon2) {
    if (!(await valhallaCheck())) return null;
    VALHALLA.stats.requests++;
    // 🚚 Животных возят скотовозы (большегрузы): сначала пробуем costing=truck
    // с габаритами/весом машины; если грузового графа в Valhalla нет — автоматически 'auto'.
    const t = VALHALLA.truck;
    const locations = [{ lat: lat1, lon: lon1 }, { lat: lat2, lon: lon2 }];
    function bodyFor(costing) {
        const b = { locations: locations, costing: costing, directions_options: { units: 'kilometers', locales: ['ru-RU'] } };
        if (costing === 'truck') b.vehicle = { type: 'truck', total_height: t.height, total_width: t.width, total_length: t.length, gross_weight: t.weight, axle_load: t.axleLoad };
        // 🚫 Запретные зоны, нарисованные на карте сайта (script.js) — Valhalla объезжает их
        try {
            if (typeof window.__valhallaExcludePolygons === 'function') {
                const polys = window.__valhallaExcludePolygons();
                if (polys && polys.length) b.exclude_polygons = polys;
            }
        } catch (e) {}
        return b;
    }
    async function post(path, bodyObj) {
        const r = await valhallaFetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bodyObj)
        }, 15000);
        if (!r.ok) return null;
        try { return await r.json(); } catch (e) { return null; }
    }
    try {
        // Попытка 1: truck costing (геометрия geojson) — маршрут для большегруза
        let data = await post('/route?shape_format=geojson', Object.assign(bodyFor('truck'), { shape_format: 'geojson' }));
        let trip = data && data.trip;
        let usedCosting = 'truck';
        // Попытка 2: грузового графа нет — считаем как легковой (расстояния те же, без учёта ограничений)
        if (!trip || !trip.legs) {
            data = await post('/route?shape_format=geojson', Object.assign(bodyFor('auto'), { shape_format: 'geojson' }));
            trip = data && data.trip;
            usedCosting = 'auto';
        }
        if (!VALHALLA._costingDiag) {
            VALHALLA._costingDiag = true;
            console.log(usedCosting === 'truck'
                ? '🚚 Valhalla: маршруты считаются для большегруза (costing=truck: высота ' + t.height + ' м, ширина ' + t.width + ' м, длина ' + t.length + ' м, вес ' + t.weight + ' т)'
                : '⚠️ Valhalla: грузового графа нет — маршруты считаются как для легкового авто (costing=auto). Чтобы учитывались ограничения для большегрузов, нужно пересобрать тайлы с грузовыми слоями');
        }
        if (!trip || !trip.legs) { VALHALLA.stats.errors++; return null; }
        const leg = trip.legs[0];
        if (!leg || !leg.summary) { VALHALLA.stats.errors++; return null; }

        // Диагностика формата shape — один раз за сессию, чтобы видеть, что реально приходит
        if (!VALHALLA._shapeDiag) {
            VALHALLA._shapeDiag = true;
            const sh = trip.shape;
            let desc = 'нет (undefined)';
            if (typeof sh === 'string') desc = 'строка, начало: ' + sh.slice(0, 50);
            else if (Array.isArray(sh)) desc = 'массив, элементов: ' + sh.length;
            else if (sh && typeof sh === 'object') desc = 'объект, ключи: ' + Object.keys(sh).join(',');
            console.log('🗺️ Valhalla: ответ получен. trip.shape: ' + desc + '. Ключи trip: ' + Object.keys(trip).join(', ') + '. Ключи leg: ' + Object.keys(leg).join(', '));
        }

        let coords = valhallaExtractCoords(trip.shape);
        if (!coords.length && leg.shape) coords = valhallaExtractCoords(leg.shape);

        // Попытка 2: стандартный polyline (строка) — декодируем сами
        if (!coords.length) {
            const data2 = await post('/route', bodyFor(usedCosting));
            const trip2 = data2 && data2.trip;
            if (trip2) {
                coords = valhallaExtractCoords(trip2.shape);
                if (!coords.length && trip2.legs && trip2.legs[0] && trip2.legs[0].shape)
                    coords = valhallaExtractCoords(trip2.legs[0].shape);
            }
        }

        // Финальная защита: в координаты не должно попасть ни NaN, ни значений вне пределов
        coords = valhallaFilterCoords(coords);
        if (!VALHALLA._decodeDiag && coords.length) {
            VALHALLA._decodeDiag = true;
            console.log('🗺️ Декодер: первые точки [' + coords[0][0].toFixed(4) + ', ' + coords[0][1].toFixed(4) + '] … [' + coords[coords.length-1][0].toFixed(4) + ', ' + coords[coords.length-1][1].toFixed(4) + '], всего точек: ' + coords.length);
        }
        VALHALLA.stats.hits++;
        return { km: leg.summary.length, min: leg.summary.time / 60, coords };
    } catch (e) {
        VALHALLA.stats.errors++;
        return null;
    }
}

// ---------- предзаполнение расстояний для всего расчёта ----------
// valhallaPrefillDistances(pointNames) — для каждой пары точек с известными
// координатами получает дорожное расстояние и кладёт в roadDistanceCache.
// Возвращает true, если distances реально получены из Valhalla.
async function valhallaPrefillDistances(pointNames) {
    if (!valhallaModeOn()) { console.log('🗺️ Режим «МАТРИЦА» — Valhalla не опрашивается'); return false; }
    if (!(await valhallaCheck())) return false;
    const pts = [];
    (pointNames || []).forEach(name => {
        if (!name || VALHALLA.sources[name]) return;
        let c = null;
        try { c = (typeof getPointCoordinates === 'function') ? getPointCoordinates(name) : null; } catch (e) {}
        if (c && typeof c.lat === 'number' && typeof c.lon === 'number') VALHALLA.sources[name] = c;
    });
    const names = Object.keys(VALHALLA.sources);
    if (names.length < 2) { console.warn('🗺️ Valhalla: нет координат хотя бы для двух точек'); return false; }
    // Список всех пар точек
    const pairs = [];
    for (let i = 0; i < names.length; i++)
        for (let j = 0; j < names.length; j++)
            if (i !== j) pairs.push([names[i], names[j]]);
    console.log('%c🗺️ Режим расчёта: VALHALLA — расстояния по реальным дорогам. Точек: ' + names.length + ', пар: ' + pairs.length, 'color:#E5173B;font-weight:bold');
    let valhallaCount = 0, failed = 0, done = 0;
    const t0 = Date.now();
    const CONC = 8; // параллельных запросов — чтобы ~700 пар заняли минуты, а не десятки минут
    async function worker(start) {
        for (let i = start; i < pairs.length; i += CONC) {
            const a = pairs[i][0], b = pairs[i][1];
            const key = a + '_' + b;
            done++;
            const prev = (typeof roadDistanceCache !== 'undefined') ? roadDistanceCache[key] : undefined;
            if (prev && prev.fromValhalla) { valhallaCount++; continue; } // уже из Valhalla — не опрашиваем повторно
            const ca = VALHALLA.sources[a], cb = VALHALLA.sources[b];
            const r = await valhallaRoute(ca.lat, ca.lon, cb.lat, cb.lon);
            if (r && r.km > 0) {
                const prevKm = (prev && typeof prev.distance === 'number') ? prev.distance : null;
                roadDistanceCache[key] = { distance: r.km, duration: Math.round(r.min), fromValhalla: true };
                valhallaCount++;
                if (prevKm !== null && Math.abs(prevKm - r.km) > 0.5) {
                    const d = r.km - prevKm;
                    console.log('🗺️ ' + a + ' → ' + b + ': было ' + prevKm.toFixed(1) + ' км → Valhalla ' + r.km.toFixed(1) + ' км (' + (d >= 0 ? '+' : '') + d.toFixed(1) + ' км)');
                }
            } else failed++;
            if (done % 120 === 0 || done === pairs.length) {
                console.log('🗺️ Valhalla: прогресс ' + done + '/' + pairs.length + ' пар, прошло ' + Math.round((Date.now() - t0) / 1000) + ' с');
            }
        }
    }
    await Promise.all(Array.from({ length: CONC }, (_, k) => worker(k)));
    console.log('%c🗺️ Valhalla: готово — ' + valhallaCount + ' пар по реальным дорогам, ' + failed + ' без результата, время ' + Math.round((Date.now() - t0) / 1000) + ' с', 'color:#E5173B;font-weight:bold');
    VALHALLA.prefillDone = valhallaCount > 0;
    return valhallaCount > 0;
}

// ---------- режим расчёта: Valhalla / матрица ----------
function valhallaModeOn() { return !!(VALHALLA && VALHALLA.enabled); }

function valhallaSetMode(on) {
    VALHALLA.enabled = !!on;
    try { localStorage.setItem('valhallaMode', on ? 'on' : 'off'); } catch (e) {}
    console.log('%c🗺️ Режим расчёта: ' + (on ? 'VALHALLA — расстояния и треки по реальным дорогам' : 'МАТРИЦА — Valhalla не опрашивается, расчёт по матрице расстояний'), 'color:#E5173B;font-weight:bold');
    if (on && typeof roadDistanceCache !== 'undefined') {
        // Сбрасываем значения, полученные НЕ из Valhalla, чтобы при следующем расчёте они были перезаписаны дорожными
        let cleared = 0;
        Object.keys(roadDistanceCache).forEach(k => {
            const val = roadDistanceCache[k];
            if (!val || !val.fromValhalla) { delete roadDistanceCache[k]; cleared++; }
        });
        if (cleared) console.log('🗺️ Valhalla: сброшено кэшированных значений не из Valhalla: ' + cleared + ' — при расчёте будут перезаписаны дорожными');
    }
    valhallaStatusBadge();
    valhallaUpdateTrackBadges();
}

// ---------- геометрия трека для карты (используется getRouteGeometry сайта) ----------
async function valhallaGetTrack(pointA, pointB) {
    if (!valhallaModeOn()) return null;
    let ca = VALHALLA.sources[pointA], cb = VALHALLA.sources[pointB];
    if (!ca || !cb) {
        try { ca = ca || getPointCoordinates(pointA); cb = cb || getPointCoordinates(pointB); } catch (e) {}
        if (ca && typeof ca.lat === 'number') VALHALLA.sources[pointA] = ca;
        if (cb && typeof cb.lat === 'number') VALHALLA.sources[pointB] = cb;
    }
    if (!ca || !cb || !ca.lat || !cb.lat) return null;
    const r = await valhallaRoute(ca.lat, ca.lon, cb.lat, cb.lon);
    if (r && r.coords && r.coords.length >= 2) {
        console.log('🗺️ Трек ' + pointA + ' → ' + pointB + ': Valhalla, ' + r.km.toFixed(1) + ' км, точек геометрии: ' + r.coords.length);
        VALHALLA.trackSources[pointA + '_' + pointB] = 'valhalla';
        VALHALLA.trackStats.valhalla++;
        valhallaUpdateTrackBadges();
        return r.coords;
    }
    const why = !r ? 'запрос маршрута не удался' : (r.km > 0 ? 'маршрут найден (' + r.km.toFixed(1) + ' км), но shape пуст/не разобран — см. строку диагностики «trip.shape» выше' : 'маршрут не найден');
    console.warn('⚠️ Трек ' + pointA + ' → ' + pointB + ': Valhalla не дала геометрию (' + why + ') — фоллбэк OSRM/прямая');
    VALHALLA.trackSources[pointA + '_' + pointB] = 'fallback';
    return null;
}

// ---------- подпись источника расстояния ----------
function valhallaSourceLabel(pointA, pointB) {
    const key = pointA + '_' + pointB;
    const cached = (typeof roadDistanceCache !== 'undefined') ? roadDistanceCache[key] : null;
    if (cached && cached.fromValhalla) return '🗺️ Valhalla';
    if (cached && typeof cached.distance === 'number') return cached.fallback ? '📏 прямая' : '📐 матрица';
    if (typeof distanceMatrix !== 'undefined' && distanceMatrix[pointA + '|' + pointB] !== undefined) return '📐 матрица';
    return '📏 прямая';
}

// ---------- треки на карте ----------
function valhallaDrawTrack(lat1, lon1, lat2, lon2, color) {
    if (!window.L || !map) return;
    valhallaRoute(lat1, lon1, lat2, lon2).then(r => {
        if (!r || !r.coords || r.coords.length < 2) return;
        L.polyline(r.coords, { color: color || '#E5173B', weight: 4, opacity: 0.85 }).addTo(map);
    });
}

// ---------- индикатор источника треков (Valhalla / OSRM) в шапках карт ----------
function valhallaTrackBadgeInfo() {
    const s = VALHALLA.trackStats;
    const total = s.valhalla + s.osrm + s.straight;
    if (!valhallaModeOn()) {
        if (s.osrm + s.straight > 0) return { text: 'треки: OSRM (Valhalla выкл.)', cls: 'bg-secondary', title: 'Valhalla выключена — треки строятся через OSRM/прямые' };
        return { text: 'треки: не строились', cls: 'bg-secondary', title: 'Valhalla выключена, треки ещё не строились' };
    }
    if (total === 0) return { text: 'треки: ожидание расчёта', cls: 'bg-secondary', title: 'Valhalla включена — треки будут построены по реальным дорогам при расчёте' };
    if (s.osrm === 0 && s.straight === 0) return { text: 'треки: Valhalla ✓ (' + s.valhalla + ')', cls: 'bg-success', title: 'Все треки (' + s.valhalla + ' шт.) построены по реальным дорогам Valhalla' };
    if (s.valhalla > 0) return { text: 'треки: Valhalla ' + s.valhalla + ' + OSRM/прямые ' + (s.osrm + s.straight), cls: 'bg-warning', title: 'Valhalla: ' + s.valhalla + ' треков по дорогам; OSRM: ' + s.osrm + '; прямых линий: ' + s.straight };
    return { text: 'треки: OSRM/прямые (' + (s.osrm + s.straight) + ')', cls: 'bg-warning', title: 'Valhalla не дала геометрию — треки через OSRM/прямую. См. логи в консоли (F12)' };
}

function valhallaUpdateTrackBadges() {
    const info = valhallaTrackBadgeInfo();
    document.querySelectorAll('.valhalla-track-badge').forEach(el => {
        el.textContent = info.text;
        el.className = 'badge valhalla-track-badge ' + info.cls;
        el.title = info.title;
    });
}

function valhallaInjectTrackBadges() {
    const targets = [];
    // Шапка вкладки «Карта» — вставляем рядом с заголовком
    const cardHeader = document.querySelector('#cardMap .card-header');
    if (cardHeader) targets.push(cardHeader);
    // Шапки всех всплывающих окон, где есть карта (routeMapModal и другие модалки)
    document.querySelectorAll('.modal').forEach(modal => {
        if (modal.querySelector('.leaflet-container, [id*="map" i], canvas')) {
            const header = modal.querySelector('.modal-header');
            if (header) targets.push(header);
        }
    });
    targets.forEach(header => {
        if (header.querySelector('.valhalla-track-badge')) return;
        const badge = document.createElement('span');
        badge.className = 'badge valhalla-track-badge bg-secondary';
        // Ровно по центру шапки (абсолютное позиционирование — независимо от заголовка и кнопок)
        badge.style.cssText = 'font-size:11px;cursor:default;position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);white-space:nowrap';
        header.style.position = 'relative';
        header.appendChild(badge);
    });
    valhallaUpdateTrackBadges();
}

// Обёртка над getRouteGeometry: считаем источник каждого построенного трека
function valhallaWrapGeometry() {
    if (VALHALLA.geometryWrapped || typeof window.getRouteGeometry !== 'function') return;
    const orig = window.getRouteGeometry;
    VALHALLA.geometryWrapped = true;
    window.getRouteGeometry = async function (pointA, pointB) {
        const coords = await orig.call(this, pointA, pointB);
        try {
            const key = pointA + '_' + pointB;
            if (VALHALLA.trackSources[key] !== 'valhalla') {
                if (!coords || coords.length <= 2) { VALHALLA.trackStats.straight++; VALHALLA.trackSources[key] = 'straight'; }
                else { VALHALLA.trackStats.osrm++; VALHALLA.trackSources[key] = 'osrm'; }
                valhallaUpdateTrackBadges();
            }
        } catch (e) {}
        return coords;
    };
}

document.addEventListener('DOMContentLoaded', () => {
    setTimeout(valhallaWrapGeometry, 500);
    setTimeout(valhallaInjectTrackBadges, 1500);
    // Модалка с картой может открыться позже — обновляем индикатор при её показе
    document.addEventListener('shown.bs.modal', () => setTimeout(valhallaInjectTrackBadges, 100));
});

// ---------- чекбокс режима и индикатор в шапке ----------
function valhallaStatusBadge() {
    let wrap = document.getElementById('valhallaModeWrap');
    if (!wrap) {
        wrap = document.createElement('div');
        wrap.id = 'valhallaModeWrap';
        wrap.className = 'd-flex align-items-center me-2';
        wrap.innerHTML =
            '<label class="mb-0 me-2" style="font-size:12px;cursor:pointer;white-space:nowrap" title="Включено — расстояния и треки по реальным дорогам Valhalla. Выключено — расчёт по матрице расстояний.">' +
            '<input class="form-check-input me-1" type="checkbox" id="valhallaModeToggle">🗺️ Valhalla</label>' +
            '<span id="valhallaBadge" class="badge bg-secondary" style="cursor:pointer" title="Valhalla: статус дорожных расстояний (клик — перепроверить)"></span>';
        const btn = document.querySelector('button[onclick="runNormalCalculation()"]');
        if (btn && btn.parentNode) btn.parentNode.insertBefore(wrap, btn);
        else document.body.appendChild(wrap);
        const cb = wrap.querySelector('#valhallaModeToggle');
        cb.checked = VALHALLA.enabled;
        cb.addEventListener('change', () => valhallaSetMode(cb.checked));
    }
    valhallaCheck().then(ok => {
        const el = document.getElementById('valhallaBadge');
        if (!el) return;
        if (!VALHALLA.enabled) { el.textContent = 'режим: матрица'; el.className = 'badge bg-secondary'; }
        else { el.textContent = ok ? 'Valhalla: готова' : 'Valhalla: недоступна'; el.className = 'badge ' + (ok ? 'bg-success' : 'bg-warning'); }
    });
}
document.addEventListener('DOMContentLoaded', () => setTimeout(valhallaStatusBadge, 1500));
