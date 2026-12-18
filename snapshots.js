/* Слепки планов перевозок HEROUT */
(function (window, document) {
    'use strict';

    var DB_NAME = 'transportApp';
    var DB_VERSION = 1;
    var STORE = 'snapshots';
    var AUTO_STORE = 'autoSnapshots';
    var FALLBACK_KEY = 'ui.snapshots.fallback';
    var AUTO_FALLBACK_KEY = 'ui.snapshots.auto.fallback';
    var dbPromise = null;
    var fallbackMode = false;
    var activeSnapshot = null;
    var uiReady = false;

    function cloneValue(value) {
        if (value === undefined || value === null) return value;
        if (typeof window.structuredClone === 'function') {
            try { return window.structuredClone(value); } catch (e) { /* используем запасной вариант */ }
        }
        return JSON.parse(JSON.stringify(value));
    }

    function getSnapshotSizeBytes(snapshot) {
        if (snapshot && snapshot.meta && Number(snapshot.meta.sizeBytes) > 0) return Number(snapshot.meta.sizeBytes);
        try {
            var json = JSON.stringify(snapshot || {});
            if (typeof Blob !== 'undefined') return new Blob([json]).size;
            return unescape(encodeURIComponent(json)).length;
        } catch (e) { return 0; }
    }

    function formatSnapshotSize(bytes) {
        bytes = Math.max(0, Number(bytes) || 0);
        if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2).replace('.', ',') + ' МБ';
        if (bytes >= 1024) return (bytes / 1024).toFixed(1).replace('.', ',') + ' КБ';
        return bytes + ' Б';
    }

    function openDB() {
        if (fallbackMode) return Promise.reject(new Error('IndexedDB недоступна'));
        if (dbPromise) return dbPromise;
        dbPromise = new Promise(function (resolve, reject) {
            if (!window.indexedDB) {
                fallbackMode = true;
                reject(new Error('IndexedDB недоступна'));
                return;
            }
            var request;
            try { request = window.indexedDB.open(DB_NAME, DB_VERSION); }
            catch (e) {
                fallbackMode = true;
                reject(e);
                return;
            }
            request.onupgradeneeded = function (event) {
                var db = event.target.result;
                var mainStore;
                var autoStore;
                if (!db.objectStoreNames.contains(STORE)) {
                    mainStore = db.createObjectStore(STORE, { keyPath: 'id' });
                } else {
                    mainStore = event.target.transaction.objectStore(STORE);
                }
                if (!mainStore.indexNames.contains('by_createdAt')) mainStore.createIndex('by_createdAt', 'createdAt', { unique: false });
                if (!mainStore.indexNames.contains('by_planDate')) mainStore.createIndex('by_planDate', 'planDate', { unique: false });

                if (!db.objectStoreNames.contains(AUTO_STORE)) {
                    autoStore = db.createObjectStore(AUTO_STORE, { keyPath: 'id' });
                } else {
                    autoStore = event.target.transaction.objectStore(AUTO_STORE);
                }
                if (!autoStore.indexNames.contains('by_createdAt')) autoStore.createIndex('by_createdAt', 'createdAt', { unique: false });
            };
            request.onsuccess = function () {
                var db = request.result;
                db.onversionchange = function () { db.close(); dbPromise = null; };
                try {
                    if (navigator.storage && typeof navigator.storage.persist === 'function') {
                        navigator.storage.persist().catch(function () {});
                    }
                } catch (e) { /* браузер может запрещать persist */ }
                resolve(db);
            };
            request.onerror = function () {
                fallbackMode = true;
                reject(request.error || new Error('Не удалось открыть IndexedDB'));
            };
            request.onblocked = function () {
                fallbackMode = true;
                reject(new Error('Открытие IndexedDB заблокировано'));
            };
        });
        return dbPromise;
    }

    function transaction(storeName, mode, callback) {
        return openDB().then(function (db) {
            return new Promise(function (resolve, reject) {
                var tx;
                try { tx = db.transaction(storeName, mode); }
                catch (e) { reject(e); return; }
                var store = tx.objectStore(storeName);
                var result;
                try { result = callback(store); }
                catch (e) { reject(e); return; }
                tx.oncomplete = function () { resolve(result && result.result !== undefined ? result.result : result); };
                tx.onerror = function () { reject(tx.error || new Error('Ошибка IndexedDB')); };
                tx.onabort = function () { reject(tx.error || new Error('Транзакция IndexedDB отменена')); };
                if (result && typeof result === 'object' && 'onsuccess' in result) {
                    result.onsuccess = function () { /* результат будет возвращён после завершения транзакции */ };
                }
            });
        });
    }

    function getFallback(key) {
        try {
            var value = localStorage.getItem(key);
            return value ? JSON.parse(value) : [];
        } catch (e) { return []; }
    }

    function setFallback(key, value, limit) {
        var items = (value || []).slice().sort(sortNewest);
        if (limit) items = items.slice(0, limit);
        try { localStorage.setItem(key, JSON.stringify(items)); }
        catch (e) {
            if (typeof window.showAlert === 'function') window.showAlert('Не удалось сохранить слепок: хранилище браузера переполнено', 'warning');
            throw e;
        }
        return items;
    }

    function sortNewest(a, b) {
        return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    }

    function makeId() {
        return 'snap_' + Date.now() + '_' + Math.floor(1000 + Math.random() * 9000);
    }

    function dateLabel(date) {
        var d = date || new Date();
        var day = ('0' + d.getDate()).slice(-2);
        var month = ('0' + (d.getMonth() + 1)).slice(-2);
        var hour = ('0' + d.getHours()).slice(-2);
        var minute = ('0' + d.getMinutes()).slice(-2);
        return day + '.' + month + ' ' + hour + ':' + minute;
    }

    function selectedPlanDate(trips) {
        var select = document.getElementById('planDateSelect');
        var input = document.getElementById('planDate');
        if (select && select.value) return select.value;
        if (input && input.value) return input.value;
        if (trips && trips.length && trips[0].planDate) return trips[0].planDate;
        return new Date().toISOString().slice(0, 10);
    }

    function sumField(trips, field) {
        return (trips || []).reduce(function (sum, trip) { return sum + (Number(trip && trip[field]) || 0); }, 0);
    }

    function captureViewState() {
        var ids = ['planDateSelect', 'ganttDateSelect', 'objDateSelect', 'mapDateSelect'];
        var selects = {};
        ids.forEach(function (id) {
            var el = document.getElementById(id);
            if (el) selects[id] = el.value;
        });
        var charts = {};
        document.querySelectorAll('#cardDashboard canvas[id], #home canvas[id]').forEach(function (canvas) {
            try {
                var chart = window.Chart && typeof window.Chart.getChart === 'function' ? window.Chart.getChart(canvas) : null;
                if (chart && chart.config) charts[canvas.id] = cloneValue({ type: chart.config.type, data: chart.config.data, options: chart.config.options });
            } catch (e) { /* отдельный график может быть недоступен */ }
        });
        var dashboardHtml = {};
        ['ganttContent', 'objectLoadChart', 'mapStatsBody', 'calendarBody', 'vehicleStatsContent'].forEach(function (id) {
            var el = document.getElementById(id);
            if (el) dashboardHtml[id] = el.innerHTML;
        });
        var calendarSelectedDay = null;
        var selectedCalendarCell = document.querySelector('#calendarBody .cal-cell.sel[onclick]');
        if (selectedCalendarCell) {
            var onclickText = selectedCalendarCell.getAttribute('onclick') || '';
            var selectedMatch = onclickText.match(/renderTransportCalendar\('([^']+)'\)/);
            if (selectedMatch) calendarSelectedDay = selectedMatch[1];
        }
        return { selects: selects, charts: charts, dashboardHtml: dashboardHtml, calendarSelectedDay: calendarSelectedDay };
    }

    function applyViewSelects(viewState) {
        if (!viewState || !viewState.selects) return;
        Object.keys(viewState.selects).forEach(function (id) {
            var el = document.getElementById(id), value = viewState.selects[id];
            if (!el || value == null) return;
            if (Array.prototype.some.call(el.options || [], function (o) { return o.value === value; })) el.value = value;
        });
    }

    function addSnapshotBadges(snapshot) {
        ['cardPlan', 'cardSummary', 'cardDashboard', 'cardGantt', 'cardObjectLoad', 'cardMap', 'cardCalendar', 'cardTransport'].forEach(function (id) {
            var card = document.getElementById(id), header = card && card.querySelector('.card-header');
            if (!header) return;
            header.classList.add('snapshot-header-centered');
            // Фиксируем контекст позиционирования непосредственно на шапке,
            // чтобы метка не становилась flex-элементом и не сдвигала кнопки.
            header.style.setProperty('position', 'relative', 'important');
            var old = header.querySelector('.snapshot-view-badge');
            if (old) old.remove();
            var badge = document.createElement('span');
            badge.className = 'snapshot-view-badge';
            badge.textContent = 'Просмотр слепка: ' + (snapshot.label || formatSnapshotDate(snapshot.createdAt));
            // Inline !important защищает центрирование от Bootstrap/flex-правил шапки.
            badge.style.setProperty('position', 'absolute', 'important');
            badge.style.setProperty('left', '50%', 'important');
            badge.style.setProperty('right', 'auto', 'important');
            badge.style.setProperty('top', '50%', 'important');
            badge.style.setProperty('transform', 'translate(-50%, -50%)', 'important');
            badge.style.setProperty('margin', '0', 'important');
            badge.style.setProperty('z-index', '5', 'important');
            badge.style.setProperty('pointer-events', 'none', 'important');
            badge.style.setProperty('font-weight', '700', 'important');
            header.appendChild(badge);
        });
    }

    function refreshSnapshotViews(snapshot) {
        var state = snapshot && snapshot.payload && snapshot.payload.viewState;
        applyViewSelects(state);
        if (typeof window.renderPlan === 'function') window.renderPlan();
        var summaryDate = snapshot.planDate;
        if (state && state.selects && Object.prototype.hasOwnProperty.call(state.selects, 'planDateSelect')) {
            summaryDate = state.selects.planDateSelect;
        } else if (snapshot.meta && snapshot.meta.planDates && snapshot.meta.planDates.length > 1) {
            summaryDate = '';
        }
        if (typeof window.updateSummaryTable === 'function') window.updateSummaryTable(window.currentTrips || [], summaryDate);
        if (typeof window.showUnscheduledDetails === 'function') window.showUnscheduledDetails();
        // Восстанавливаем все графики из данных слепка, а не из текущего состояния приложения.
        try {
            if (typeof window.refreshDashboardWithGantt === 'function') window.refreshDashboardWithGantt();
            else if (typeof window.refreshDashboard === 'function') window.refreshDashboard();
            else if (typeof window.refreshDashboardWithGantt !== 'undefined') window.refreshDashboardWithGantt();
        } catch (e) { console.warn('Не удалось обновить диаграммы слепка:', e); }
        try { if (typeof window.refreshGanttChart === 'function') window.refreshGanttChart(); } catch (e) {}
        try { if (typeof window.refreshObjectLoadChart === 'function') window.refreshObjectLoadChart(); } catch (e) {}
        // Восстанавливаем состав парка и остатки именно на момент создания слепка.
        try {
            var savedTransport = snapshot && snapshot.settings && snapshot.settings.availableTransport;
            if (savedTransport && typeof availableTransport !== 'undefined') {
                availableTransport = cloneValue(savedTransport) || {};
                if (typeof window.fillTransportTable === 'function') window.fillTransportTable();
                if (typeof window.updateTransportTotals === 'function') window.updateTransportTotals();
                if (typeof window.refreshVehicleStats === 'function') window.refreshVehicleStats();
            }
        } catch (e) { console.warn('Не удалось восстановить транспорт слепка:', e); }
        // Календарь строится по полному набору рейсов (в том числе недельному), затем
        // возвращаем сохранённый вид календаря и таблицу использования транспорта.
        try {
            if (typeof window.renderTransportCalendar === 'function') window.renderTransportCalendar(state && state.calendarSelectedDay || undefined);
            if (state && state.dashboardHtml) {
                ['calendarBody', 'vehicleStatsContent'].forEach(function (id) {
                    var target = document.getElementById(id);
                    if (!target || state.dashboardHtml[id] == null) return;
                    var savedHtml = state.dashboardHtml[id];
                    // Если календарь/статистика не были открыты до сохранения, оставляем
                    // свежепостроенное представление вместо сохранённой заглушки.
                    if (id === 'calendarBody' && savedHtml.indexOf('cal-grid') === -1) return;
                    if (id === 'vehicleStatsContent' && savedHtml.indexOf('<table') === -1) return;
                    target.innerHTML = savedHtml;
                });
            }
        } catch (e) { console.warn('Не удалось восстановить календарь/использование транспорта:', e); }
        // Если в слепке сохранены конфигурации Chart.js, применяем именно их после пересоздания графиков.
        try {
            if (state && state.charts && window.Chart && typeof window.Chart.getChart === 'function') {
                Object.keys(state.charts).forEach(function (canvasId) {
                    var canvas = document.getElementById(canvasId), saved = state.charts[canvasId];
                    var chart = canvas && window.Chart.getChart(canvas);
                    if (!chart || !saved) return;
                    chart.data = cloneValue(saved.data) || chart.data;
                    chart.options = cloneValue(saved.options) || chart.options;
                    if (saved.type && chart.config) chart.config.type = saved.type;
                    chart.update('none');
                });
            }
        } catch (e) { console.warn('Не удалось восстановить конфигурации диаграмм:', e); }
        var mapPromise = Promise.resolve();
        try {
            if (typeof window.showRoutesOnMap === 'function') {
                var mapResult = window.showRoutesOnMap();
                if (mapResult && typeof mapResult.then === 'function') mapPromise = mapResult.catch(function (e) { console.warn('Не удалось восстановить карту слепка:', e); });
            }
        } catch (e) { console.warn('Не удалось восстановить карту слепка:', e); }
        addSnapshotBadges(snapshot);
        window.dispatchEvent(new Event('resize'));
        return mapPromise.then(function () { return new Promise(function (resolve) { window.setTimeout(resolve, 350); }); });
    }

    function captureSnapshot(label) {
        var trips = window.currentTrips || [];
        var unscheduled = [];
        try { if (typeof unscheduledAnimals !== 'undefined' && Array.isArray(unscheduledAnimals)) unscheduled = unscheduledAnimals; } catch (e) {}
        var now = new Date();
        var planDate = selectedPlanDate(trips);
        var transport = {};
        var capacities = {};
        try {
            if (typeof availableTransport !== 'undefined' && availableTransport) transport = cloneValue(availableTransport) || {};
        } catch (e) { transport = {}; }
        Object.keys(transport).forEach(function (vehicle) {
            try {
                if (typeof window.getVehicleCapacity === 'function') capacities[vehicle] = window.getVehicleCapacity(vehicle);
            } catch (e) { /* параметры вместимости могут быть не заданы */ }
        });
        var snapshot = {
            id: makeId(),
            label: label || ('Слепок ' + dateLabel(now)),
            createdAt: now.toISOString(),
            planDate: planDate,
            meta: {
                trips: trips.length,
                tonnage: sumField(trips, 'tonnage'),
                km: (trips || []).reduce(function (sum, trip) {
                    return sum + (Number(trip.distance) || 0) + (Number(trip.nextDistance) || Number(trip.returnDistance) || 0);
                }, 0),
                heads: sumField(trips, 'heads'),
                unscheduled: unscheduled.length,
                unscheduledHeads: unscheduled.reduce(function (sum, item) { return sum + (Number(item && (item.remainingHeads != null ? item.remainingHeads : item.heads)) || 0); }, 0),
                planDates: Array.from(new Set((trips || []).map(function (trip) { return trip && trip.planDate; }).filter(Boolean))).sort(),
                planPeriod: (function () {
                    var dates = Array.from(new Set((trips || []).map(function (trip) { return trip && trip.planDate; }).filter(Boolean))).sort();
                    return dates.length > 1 ? { from: dates[0], to: dates[dates.length - 1] } : (dates.length ? { from: dates[0], to: dates[0] } : null);
                })()
            },
            payload: {
                currentTrips: cloneValue(trips) || [],
                unscheduledAnimals: cloneValue(unscheduled) || [],
                currentSummary: Array.isArray(window.currentSummary) ? cloneValue(window.currentSummary) : null,
                viewState: captureViewState(),
                // Статистика панели «Неспланированные» — фиксируем на момент слепка,
                // чтобы при загрузке не пересчитывать из текущего реестра заявок.
                unscheduledStats: (function () {
                    // Всегда живой расчёт по рейсам/остаткам слепка (не из activeSnapshot)
                    var rem = (unscheduled || []).reduce(function (sum, item) {
                        return sum + (Number(item && (item.remainingHeads != null ? item.remainingHeads : item.heads)) || 0);
                    }, 0);
                    var planned = (trips || []).reduce(function (sum, t) { return sum + (Number(t && t.heads) || 0); }, 0);
                    var orig = (unscheduled || []).reduce(function (sum, item) {
                        return sum + (Number(item && (item.originalHeads != null ? item.originalHeads : (item.heads || item.remainingHeads))) || 0);
                    }, 0);
                    var total = planned + rem;
                    return {
                        totalHeadsPlanned: planned,
                        totalHeadsRemaining: rem,
                        totalAllHeads: total,
                        percentComplete: total > 0 ? Math.round((planned / total) * 100) : ((unscheduled || []).length === 0 && (trips || []).length > 0 ? 100 : 0),
                        totalHeadsOriginal: orig
                    };
                })()
            },
            settings: {
                availableTransport: transport,
                vehicleCapacity: capacities
            }
        };
        snapshot.meta.sizeBytes = getSnapshotSizeBytes(snapshot);
        return snapshot;
    }

    function saveSnapshot(snapshot) {
        if (!snapshot || !snapshot.id) return Promise.reject(new Error('Некорректный слепок'));
        if (fallbackMode) {
            var list = getFallback(FALLBACK_KEY).filter(function (item) { return item.id !== snapshot.id; });
            list.unshift(snapshot);
            setFallback(FALLBACK_KEY, list, 5);
            return Promise.resolve(snapshot);
        }
        return transaction(STORE, 'readwrite', function (store) { return store.put(snapshot); }).then(function () {
            return snapshot;
        }).catch(function (error) {
            fallbackMode = true;
            dbPromise = null;
            var list = getFallback(FALLBACK_KEY).filter(function (item) { return item.id !== snapshot.id; });
            list.unshift(snapshot);
            setFallback(FALLBACK_KEY, list, 5);
            return snapshot;
        });
    }

    function listSnapshots() {
        if (fallbackMode) return Promise.resolve(getFallback(FALLBACK_KEY).sort(sortNewest));
        return transaction(STORE, 'readonly', function (store) { return store.getAll(); }).then(function (items) {
            return (items || []).sort(sortNewest);
        }).catch(function () {
            fallbackMode = true;
            dbPromise = null;
            return getFallback(FALLBACK_KEY).sort(sortNewest);
        });
    }

    function deleteSnapshot(id) {
        if (fallbackMode) {
            setFallback(FALLBACK_KEY, getFallback(FALLBACK_KEY).filter(function (item) { return item.id !== id; }), 5);
            return Promise.resolve();
        }
        return transaction(STORE, 'readwrite', function (store) { return store.delete(id); }).catch(function () {
            fallbackMode = true;
            dbPromise = null;
            setFallback(FALLBACK_KEY, getFallback(FALLBACK_KEY).filter(function (item) { return item.id !== id; }), 5);
        });
    }

    function saveAutoSnapshot(snapshot) {
        if (!snapshot || !snapshot.id) return Promise.resolve(null);
        snapshot.id = 'auto_' + snapshot.id;
        snapshot.label = snapshot.label || 'авто: перед пересчётом';
        if (fallbackMode) {
            var list = getFallback(AUTO_FALLBACK_KEY).filter(function (item) { return item.id !== snapshot.id; });
            list.unshift(snapshot);
            setFallback(AUTO_FALLBACK_KEY, list, 10);
            return Promise.resolve(snapshot);
        }
        return transaction(AUTO_STORE, 'readwrite', function (store) { return store.put(snapshot); }).then(function () {
            return pruneAutoSnapshots(10).then(function () { return snapshot; });
        }).catch(function () {
            fallbackMode = true;
            dbPromise = null;
            var list = getFallback(AUTO_FALLBACK_KEY).filter(function (item) { return item.id !== snapshot.id; });
            list.unshift(snapshot);
            setFallback(AUTO_FALLBACK_KEY, list, 10);
            return snapshot;
        });
    }

    function pruneAutoSnapshots(keep) {
        keep = typeof keep === 'number' ? keep : 10;
        if (fallbackMode) {
            setFallback(AUTO_FALLBACK_KEY, getFallback(AUTO_FALLBACK_KEY), keep);
            return Promise.resolve();
        }
        return transaction(AUTO_STORE, 'readonly', function (store) { return store.getAll(); }).then(function (items) {
            items = (items || []).sort(sortNewest);
            if (items.length <= keep) return;
            return transaction(AUTO_STORE, 'readwrite', function (store) {
                items.slice(keep).forEach(function (item) { store.delete(item.id); });
            });
        }).catch(function () {
            fallbackMode = true;
            dbPromise = null;
            setFallback(AUTO_FALLBACK_KEY, getFallback(AUTO_FALLBACK_KEY), keep);
        });
    }

    function showMessage(message, type) {
        if (typeof window.showAlert === 'function') window.showAlert(message, type || 'info');
        else if (window.console && console.log) console.log(message);
    }

    function formatSnapshotDate(value) {
        var d = value ? new Date(value) : new Date();
        return dateLabel(d);
    }

    function renderPlan() {
        var trips = window.currentTrips || [];
        var planDate = selectedPlanDate(trips);
        var day = typeof window.getDayOfWeek === 'function' ? window.getDayOfWeek(planDate) : '';
        var formatted = planDate.split('-').reverse().join('.');
        if (typeof window.displayResult === 'function') window.displayResult(trips, day, formatted);
        if (typeof window.updateSummaryTable === 'function') window.updateSummaryTable(trips, planDate);
    }
    window.renderPlan = window.renderPlan || renderPlan;
    window.refreshSnapshotViews = refreshSnapshotViews;

    function restoreSnapshot(snapshot) {
        if (!snapshot || !snapshot.payload || !Array.isArray(snapshot.payload.currentTrips)) return Promise.reject(new Error('В слепке нет данных плана'));
        var current = window.currentTrips || [];
        var currentUnscheduled = [];
        try { if (typeof unscheduledAnimals !== 'undefined' && Array.isArray(unscheduledAnimals)) currentUnscheduled = unscheduledAnimals; } catch (e) {}
        var same = false;
        try {
            same = JSON.stringify(current) === JSON.stringify(snapshot.payload.currentTrips) &&
                JSON.stringify(currentUnscheduled) === JSON.stringify(snapshot.payload.unscheduledAnimals || []);
        } catch (e) { same = false; }
        // Подтверждение при загрузке слепка не показываем: текущий план можно пересчитать.

        window.currentTrips = cloneValue(snapshot.payload.currentTrips) || [];
        if (typeof window.updateTripsData === 'function') {
            try { window.updateTripsData(window.currentTrips); } catch (e) { /* обновляем глобал напрямую */ }
        }
        if (snapshot.payload.currentSummary) window.currentSummary = cloneValue(snapshot.payload.currentSummary);
        else if ('currentSummary' in window) window.currentSummary = null;
        try {
            if (typeof unscheduledAnimals !== 'undefined') {
                unscheduledAnimals = Array.isArray(snapshot.payload.unscheduledAnimals) ? (cloneValue(snapshot.payload.unscheduledAnimals) || []) : [];
            }
        } catch (e) {}

        var dateSelect = document.getElementById('planDateSelect');
        if (dateSelect && snapshot.planDate) {
            if (Array.prototype.some.call(dateSelect.options, function (option) { return option.value === snapshot.planDate; })) dateSelect.value = snapshot.planDate;
        }
        activeSnapshot = {
            id: snapshot.id,
            label: snapshot.label,
            createdAt: snapshot.createdAt,
            planDate: snapshot.planDate,
            currentTrips: cloneValue(snapshot.payload.currentTrips),
            unscheduledAnimals: cloneValue(snapshot.payload.unscheduledAnimals) || [],
            currentSummary: cloneValue(snapshot.payload.currentSummary),
            viewState: cloneValue(snapshot.payload.viewState) || null,
            settings: cloneValue(snapshot.settings) || {},
            unscheduledStats: snapshot.payload && snapshot.payload.unscheduledStats
                ? cloneValue(snapshot.payload.unscheduledStats)
                : null
        };
        // Панель «Неспланированные» после установки activeSnapshot — чтобы взять сохранённые stats
        if (typeof window.showUnscheduledDetails === 'function') window.showUnscheduledDetails();
        return refreshSnapshotViews(snapshot).then(function () {
        showSnapshotBadge(snapshot);

        var tab = document.getElementById('tab-plan');
        if (tab && window.bootstrap && window.bootstrap.Tab) {
            try { window.bootstrap.Tab.getOrCreateInstance(tab).show(); } catch (e) { /* вкладка может быть не Bootstrap Tab */ }
        }
        window.dispatchEvent(new Event('resize'));
        showMessage('Загружен слепок: ' + snapshot.label, 'success');
        return true;
        });
    }

    function clearSnapshotView() {
        activeSnapshot = null;
        document.querySelectorAll('.snapshot-view-badge').forEach(function (badge) { badge.remove(); });
        document.querySelectorAll('.snapshot-header-centered').forEach(function (header) { header.classList.remove('snapshot-header-centered'); });
    }

    function showSnapshotBadge(snapshot) {
        addSnapshotBadges(snapshot);
    }

    function ensureUI() {
        var card = document.getElementById('cardPlan');
        if (!card) return false;
        var header = card.querySelector('.card-header');
        if (!header) return false;
        var controls = header.querySelector('.d-flex.gap-2');
        if (!controls) return false;
        if (document.getElementById('savePlanSnapshotBtn')) return true;

        var saveButton = document.createElement('button');
        saveButton.type = 'button';
        saveButton.id = 'savePlanSnapshotBtn';
        saveButton.className = 'btn btn-sm btn-outline-primary snapshot-save-btn';
        saveButton.setAttribute('aria-label', 'Сохранить слепок плана');
        saveButton.title = 'Сохранить слепок плана';
        saveButton.innerHTML = '<i class="fas fa-camera me-1"></i><span>Слепок</span>';
        saveButton.addEventListener('click', function () {
            var trips = window.currentTrips || [];
            var unscheduled = [];
            try { if (typeof unscheduledAnimals !== 'undefined' && Array.isArray(unscheduledAnimals)) unscheduled = unscheduledAnimals; } catch (e) {}
            var suggested = 'Слепок ' + dateLabel(new Date());
            var label = window.prompt('Название слепка', suggested);
            if (label === null) return;
            if (!trips.length && !unscheduled.length && !window.confirm('План и неспланированные заявки пусты. Всё равно сохранить?')) return;
            label = String(label).trim() || suggested;
            saveSnapshot(captureSnapshot(label)).then(function () {
                showMessage('Слепок сохранён: ' + label, 'success');
                return renderSnapshotsDropdown();
            }).catch(function (error) {
                showMessage('Ошибка сохранения слепка: ' + error.message, 'danger');
            });
        });

        var dropdown = document.createElement('div');
        dropdown.className = 'dropdown snapshot-dropdown';
        var loadButton = document.createElement('button');
        loadButton.type = 'button';
        loadButton.id = 'loadPlanSnapshotBtn';
        loadButton.className = 'btn btn-sm btn-outline-secondary dropdown-toggle';
        loadButton.setAttribute('data-bs-toggle', 'dropdown');
        loadButton.setAttribute('data-bs-auto-close', 'outside');
        loadButton.setAttribute('aria-expanded', 'false');
        loadButton.innerHTML = '<i class="fas fa-folder-open me-1"></i><span>Загрузить слепок</span>';
        var menu = document.createElement('div');
        menu.className = 'dropdown-menu dropdown-menu-end snapshot-dropdown-menu';
        menu.id = 'planSnapshotsMenu';
        dropdown.appendChild(loadButton);
        dropdown.appendChild(menu);

        controls.appendChild(saveButton);
        controls.appendChild(dropdown);

        loadButton.addEventListener('show.bs.dropdown', function () { renderSnapshotsDropdown(); });
        renderSnapshotsDropdown();
        uiReady = true;
        return true;
    }

    function renderSnapshotsDropdown() {
        var menu = document.getElementById('planSnapshotsMenu');
        if (!menu) return Promise.resolve([]);
        return listSnapshots().then(function (items) {
            menu.innerHTML = '';
            if (fallbackMode) {
                var warning = document.createElement('div');
                warning.className = 'snapshot-storage-warning';
                warning.textContent = 'Хранилище ограничено (localStorage, до 5 слепков)';
                menu.appendChild(warning);
            }
            if (!items.length) {
                var empty = document.createElement('span');
                empty.className = 'dropdown-item-text snapshot-empty';
                empty.textContent = 'Слепков пока нет';
                menu.appendChild(empty);
            }
            items.forEach(function (snapshot) {
                var item = document.createElement('div');
                item.className = 'snapshot-item';
                item.setAttribute('data-id', snapshot.id);
                var main = document.createElement('button');
                main.type = 'button';
                main.className = 'snapshot-main';
                var label = document.createElement('span');
                label.className = 'snapshot-label';
                label.textContent = snapshot.label || 'Без названия';
                var meta = document.createElement('span');
                meta.className = 'snapshot-meta';
                var m = snapshot.meta || {};
                var roundedKm = Math.round(Number(m.km) || 0);
                var snapshotSize = formatSnapshotSize(getSnapshotSizeBytes(snapshot));
                meta.textContent = 'рейсов ' + (m.trips || 0) + ' · ' + (Number(m.tonnage) || 0) + ' т · ' + roundedKm + ' км · ' + snapshotSize;
                main.appendChild(label);
                main.appendChild(meta);
                main.addEventListener('click', function () {
                    restoreSnapshot(snapshot).then(function (restored) {
                        if (restored) {
                            var button = document.getElementById('loadPlanSnapshotBtn');
                            if (button && window.bootstrap && window.bootstrap.Dropdown) {
                                var instance = window.bootstrap.Dropdown.getInstance(button);
                                if (instance) instance.hide();
                            }
                        }
                    }).catch(function (error) { showMessage('Не удалось загрузить слепок: ' + error.message, 'danger'); });
                });
                var del = document.createElement('button');
                del.type = 'button';
                del.className = 'snapshot-del';
                del.title = 'Удалить слепок';
                del.setAttribute('aria-label', 'Удалить слепок');
                del.textContent = '✕';
                del.addEventListener('click', function (event) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!window.confirm('Удалить слепок "' + (snapshot.label || 'Без названия') + '"?')) return;
                    deleteSnapshot(snapshot.id).then(function () { return renderSnapshotsDropdown(); }).catch(function (error) {
                        showMessage('Не удалось удалить слепок: ' + error.message, 'danger');
                    });
                });
                item.appendChild(main);
                item.appendChild(del);
                menu.appendChild(item);
            });
            var divider = document.createElement('div');
            divider.className = 'dropdown-divider';
            menu.appendChild(divider);
            var refresh = document.createElement('button');
            refresh.type = 'button';
            refresh.className = 'dropdown-item snapshot-refresh';
            refresh.textContent = 'Обновить список';
            refresh.addEventListener('click', function (event) {
                event.preventDefault();
                event.stopPropagation();
                renderSnapshotsDropdown();
            });
            menu.appendChild(refresh);
            return items;
        });
    }

    function installCalculationGuard() {
        if (typeof window.runNormalCalculation !== 'function' || window.runNormalCalculation.__snapshotWrapped) return;
        var original = window.runNormalCalculation;
        var wrapped = function () {
            var self = this;
            var args = arguments;
            var hasTrips = (window.currentTrips || []).length > 0;
            var hasUnscheduled = false;
            try { hasUnscheduled = typeof unscheduledAnimals !== 'undefined' && unscheduledAnimals.length > 0; } catch (e) {}
            if (!hasTrips && !hasUnscheduled) {
                return Promise.resolve(original.apply(self, args)).then(function (result) { clearSnapshotView(); return result; });
            }
            var auto = captureSnapshot('авто: перед пересчётом');
            auto.label = 'авто: перед пересчётом';
            return saveAutoSnapshot(auto).catch(function (error) {
                console.warn('Не удалось создать автослепок перед пересчётом:', error);
                return null;
            }).then(function () {
                return Promise.resolve(original.apply(self, args));
            }).then(function (result) {
                clearSnapshotView();
                return result;
            });
        };
        wrapped.__snapshotWrapped = true;
        window.runNormalCalculation = wrapped;
    }

    function activateSnapshotForExport() {
        if (!activeSnapshot) return;
        window.currentTrips = cloneValue(activeSnapshot.currentTrips) || [];
        if (typeof window.updateTripsData === 'function') {
            try { window.updateTripsData(window.currentTrips); } catch (e) {}
        }
        try {
            if (typeof unscheduledAnimals !== 'undefined') unscheduledAnimals = cloneValue(activeSnapshot.unscheduledAnimals) || [];
        } catch (e) {}
        if (activeSnapshot.currentSummary) window.currentSummary = cloneValue(activeSnapshot.currentSummary);
        return refreshSnapshotViews({ planDate: activeSnapshot.planDate, label: activeSnapshot.label, createdAt: activeSnapshot.createdAt, settings: activeSnapshot.settings, payload: { viewState: activeSnapshot.viewState } });
    }

    function protectExports() {
        ['exportToExcel', 'exportPlanToHtml', 'sendPlanToOutlook', 'exportCardToPNG', 'exportDashToHtml', 'exportMapToHtml', 'exportGanttToPNG', 'exportChartToPNG'].forEach(function (name) {
            var original = window[name];
            if (typeof original !== 'function' || original.__snapshotWrapped) return;
            var wrapped = function () {
                var self = this, args = arguments;
                if (activeSnapshot) return Promise.resolve(activateSnapshotForExport()).then(function () { return original.apply(self, args); });
                return original.apply(self, args);
            };
            wrapped.__snapshotWrapped = true;
            window[name] = wrapped;
        });
    }

    function initSnapshotsUI() {
        if (ensureUI()) return;
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', ensureUI);
        } else {
            window.setTimeout(ensureUI, 0);
        }
    }

    window.Snapshots = {
        capture: captureSnapshot,
        save: saveSnapshot,
        list: listSnapshots,
        remove: deleteSnapshot,
        restore: restoreSnapshot,
        saveAuto: saveAutoSnapshot,
        pruneAuto: pruneAutoSnapshots,
        openDB: openDB,
        render: renderSnapshotsDropdown,
        init: initSnapshotsUI,
        isFallback: function () { return fallbackMode; },
        clearView: clearSnapshotView,
        getActive: function () { return activeSnapshot; }
    };
    window.captureSnapshot = captureSnapshot;
    window.saveSnapshot = saveSnapshot;
    window.listSnapshots = listSnapshots;
    window.deleteSnapshot = deleteSnapshot;
    window.restoreSnapshot = restoreSnapshot;
    window.saveAutoSnapshot = saveAutoSnapshot;
    window.pruneAutoSnapshots = pruneAutoSnapshots;
    window.renderSnapshotsDropdown = renderSnapshotsDropdown;
    window.initSnapshotsUI = initSnapshotsUI;

    initSnapshotsUI();
    openDB().then(function () { installCalculationGuard(); }).catch(function () {
        fallbackMode = true;
        installCalculationGuard();
        renderSnapshotsDropdown();
    });
    // UI-надстройка может переопределять экспорт после загрузки своих обработчиков.
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () { installCalculationGuard(); protectExports(); initSnapshotsUI(); });
    } else {
        installCalculationGuard();
        protectExports();
    }
    window.addEventListener('load', function () { installCalculationGuard(); protectExports(); initSnapshotsUI(); });

})(window, document);
