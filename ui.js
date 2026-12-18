// ==============================================
// 🎛️ UI v2: панель состояния, рабочая дата, меню экспорта, подвкладки дашборда, доступность
// Работает поверх script.js, ничего в нём не заменяет
// ==============================================
(function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    function lsGet(k, d) { try { return localStorage.getItem(k) || d; } catch (e) { return d; } }
    function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
    document.documentElement.dataset.density = lsGet('ui.density', 'comfort');

    function fitNav() {
        var n = document.querySelector('.app-topbar') || document.querySelector('nav.fixed-top');
        if (!n) return;
        var h = n.offsetHeight || 52;
        document.documentElement.style.setProperty('--ui-nav-h', h + 'px');
        document.documentElement.style.setProperty('--crm-topbar-h', h + 'px');
        // CRM-shell: контент не сдвигается padding'ом body
        if (!document.querySelector('.app-shell')) {
            document.body.style.paddingTop = (h + 8) + 'px';
        } else {
            document.body.style.paddingTop = '0';
        }
    }
    function goTo(id) {
        var el = $(id); if (!el) return;
        var pane = el.closest('.tab-pane'), btn = pane && $('tab-' + pane.id);
        var done = function () { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
        if (btn && !btn.classList.contains('active')) { btn.addEventListener('shown.bs.tab', done, { once: true }); bootstrap.Tab.getOrCreateInstance(btn).show(); }
        else done();
    }

    // ---------- 1. Меню «Экспорт» в шапках карточек + красные «Очистить» ----------
    var EXP = /(^|\W)(export\w*|sendPlanToOutlook|rdExportExcel)\(/;
    var LABELS = [[/ToPNG/, 'Картинка (PNG)', 'fa-camera'], [/Outlook/, 'Письмо в Outlook', 'fa-envelope'], [/ToHtml/, 'HTML', 'fa-file-code'], [/Excel/i, 'Excel', 'fa-file-excel']];
    function buildExportMenus() {
        document.querySelectorAll('.card-header').forEach(function (h) {
            if (h.querySelector('.export-menu')) return;
            // В «План перевозок» оставляем три отдельные кнопки-иконки экспорта
            if (h.closest('#cardPlan')) return;
            var btns = [].filter.call(h.querySelectorAll('button[onclick]'), function (b) { return EXP.test(b.getAttribute('onclick')); });
            if (btns.length < 2) return;
            var wrap = document.createElement('div'); wrap.className = 'dropdown export-menu';
            wrap.innerHTML = '<button type="button" class="btn btn-sm btn-light dropdown-toggle" data-bs-toggle="dropdown" aria-expanded="false" aria-label="Экспорт"><i class="fas fa-download me-1"></i>Экспорт</button><ul class="dropdown-menu dropdown-menu-end"></ul>';
            var ul = wrap.querySelector('ul');
            btns[0].parentNode.insertBefore(wrap, btns[0]);
            btns.forEach(function (b) {
                var oc = b.getAttribute('onclick'), lab = 'Экспорт', ic = 'fa-download';
                LABELS.some(function (L) { if (L[0].test(oc)) { lab = L[1]; ic = L[2]; return true; } });
                var li = document.createElement('li');
                b.className = 'dropdown-item'; b.removeAttribute('style'); b.removeAttribute('aria-label');
                b.innerHTML = '<i class="fas ' + ic + '" aria-hidden="true"></i>' + lab;
                li.appendChild(b); ul.appendChild(li);
            });
        });
    }
    var DANGER = /^\s*(clearAllTrips|clearAllZayavki|clearAllData|clearImportedZayavki|resetAll\w*|clearFarms\w*)\(/;
    function markDanger() {
        document.querySelectorAll('button[onclick]').forEach(function (b) {
            var m = DANGER.exec(b.getAttribute('onclick')); if (!m || b.dataset.uiDanger) return;
            b.dataset.uiDanger = '1'; b.classList.add('ui-danger');
            var fn = window[m[1]], src = typeof fn === 'function' ? String(fn) : '';
            if (src && !/confirm|modal/i.test(src)) {   // подтверждение только там, где его нет в самой функции
                b.addEventListener('click', function (e) {
                    if (!confirm('Выполнить «' + (b.title || b.textContent.trim() || 'действие') + '»? Данные будут потеряны.')) { e.stopImmediatePropagation(); e.preventDefault(); }
                }, true);
            }
        });
    }

    // ---------- 2. Доступность ----------
    var ICONS = { 'fa-camera': 'Сохранить как картинку', 'fa-expand': 'На весь экран', 'fa-compress': 'Выйти из полноэкранного режима', 'fa-sync-alt': 'Обновить', 'fa-minus': 'Свернуть блок', 'fa-plus': 'Развернуть блок', 'fa-thumbtack': 'Закрепить блок', 'fa-trash': 'Очистить', 'fa-trash-alt': 'Очистить всё', 'fa-bug': 'Отладка', 'fa-file-code': 'Выгрузить в HTML', 'fa-envelope': 'Письмо в Outlook', 'fa-file-excel': 'Выгрузить в Excel', 'fa-times': 'Закрыть', 'fa-copy': 'Копировать', 'fa-undo': 'Отменить', 'fa-search': 'Поиск' };
    function a11y() {
        document.querySelectorAll('button:not([aria-label]),a.btn:not([aria-label])').forEach(function (b) {
            if (b.textContent.trim().length > 0 && !b.classList.contains('btn-close')) return;
            var lab = b.title;
            if (!lab) { var i = b.querySelector('i[class*="fa-"]'); if (i) [].some.call(i.classList, function (c) { if (ICONS[c]) { lab = ICONS[c]; return true; } }); }
            if (b.classList.contains('btn-close')) lab = lab || 'Закрыть';
            if (lab) { b.setAttribute('aria-label', lab); if (!b.title) b.title = lab; }
        });
        document.querySelectorAll('input:not([type=hidden]):not([aria-label]),select:not([aria-label]),textarea:not([aria-label])').forEach(function (f) {
            if (f.id && document.querySelector('label[for="' + f.id + '"]')) return;
            if (f.closest('label')) return;
            var lab = f.title || f.placeholder;
            if (!lab) { var p = f.closest('[class*="col-"],.col,.mb-1,.mb-2'), l = p && p.querySelector('label'); lab = l && l.textContent.trim(); }
            if (lab) f.setAttribute('aria-label', lab);
        });
        document.querySelectorAll('i.fas:not([aria-hidden]),i.far:not([aria-hidden]),i.fa:not([aria-hidden])').forEach(function (i) { i.setAttribute('aria-hidden', 'true'); });
    }

    // ---------- 3. Узкие экраны: строки плана/заявок карточками ----------
    function mcards() {
        ['resultTable', 'zayavkiTable'].forEach(function (id) {
            var t = $(id); if (!t) return;
            var ths = [].map.call(t.querySelectorAll('thead th'), function (th) { return th.textContent.replace(/[^\wа-яА-ЯёЁ.%\/()\s-]+$/, '').trim(); });
            t.querySelectorAll('tbody > tr').forEach(function (r) {
                if (r.dataset.mc) return; r.dataset.mc = '1';
                var c = r.children;
                if (c.length > 3 && c.length === ths.length) { [].forEach.call(c, function (td, i) { td.setAttribute('data-label', ths[i] || ''); }); r.classList.add('mc'); }
            });
        });
    }

    // ---------- 4. Подвкладки дашборда и KPI ----------
    function dashTabs() {
        var pane = $('dashboard'); if (!pane || pane.dataset.tabbed) return;
        var T = [['cardDashboard', 'Статистика', 'fa-chart-line'], ['cardGantt', 'Диаграмма Ганта', 'fa-chart-gantt'], ['cardObjectLoad', 'Загрузка объектов', 'fa-building']];
        var cards = T.map(function (t) { return $(t[0]); }); if (cards.some(function (c) { return !c; })) return;
        pane.dataset.tabbed = '1'; pane.classList.add('dash-tabbed');
        var navs = [];
        var kpi = document.createElement('div'); kpi.id = 'dashKpi'; kpi.className = 'dash-kpi';
        T.forEach(function (t, i) {
            var card = cards[i], header = card.querySelector('.card-header');
            if (!header) return;
            var nav = document.createElement('div'); nav.className = 'dash-pills'; nav.setAttribute('role', 'tablist');
            nav.setAttribute('aria-label', 'Переключение дашбордов');
            T.forEach(function (item) {
                var b = document.createElement('button'); b.type = 'button'; b.dataset.card = item[0]; b.setAttribute('role', 'tab');
                b.setAttribute('aria-controls', item[0]); b.setAttribute('aria-selected', 'false');
                b.innerHTML = '<i class="fas ' + item[2] + ' me-1" aria-hidden="true"></i>' + item[1]; nav.appendChild(b);
            });
            // Название текущего дашборда дублирует активную кнопку — убираем его.
            var title = header.querySelector('h6');
            if (title) title.remove();
            header.insertBefore(nav, header.firstChild);
            navs.push(nav);
            nav.addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) pick(b.dataset.card, true); });
        });
        pane.insertBefore(kpi, pane.firstChild);
        function pick(id, refresh) {
            navs.forEach(function (nav) {
                [].forEach.call(nav.children, function (b) { var on = b.dataset.card === id; b.classList.toggle('active', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
            });
            cards.forEach(function (c) { c.classList.toggle('dash-off', c.id !== id); });
            kpi.style.display = id === 'cardDashboard' ? '' : 'none'; lsSet('ui.dashTab', id);
            if (!refresh) return;
            if (id === 'cardGantt' && window.refreshGanttChart) window.refreshGanttChart();
            if (id === 'cardObjectLoad' && window.refreshObjectLoadChart) window.refreshObjectLoadChart();
            if (id === 'cardDashboard') window.dispatchEvent(new Event('resize'));
        }
        var saved = lsGet('ui.dashTab', 'cardDashboard'); pick(cards.some(function (c) { return c.id === saved; }) ? saved : 'cardDashboard', false);
        // при выгрузке/снимках временно показываем все блоки
        ['captureCardForMail', 'buildDashHtml', 'exportCardToPNG'].forEach(function (n) {
            var f = window[n]; if (typeof f !== 'function') return;
            window[n] = function () {
                document.body.classList.add('dash-show-all'); var r;
                try { r = f.apply(this, arguments); } catch (e) { document.body.classList.remove('dash-show-all'); throw e; }
                return Promise.resolve(r).finally(function () { document.body.classList.remove('dash-show-all'); });
            };
        });
    }
    var lastKpi = '';
    function kpiTick() {
        var k = $('dashKpi'); if (!k || k.style.display === 'none') return;
        var d = ($('dashDateSelect') || {}).value, tr = (window.currentTrips || []).filter(function (t) { return !d || t.planDate === d; });
        var heads = 0, ton = 0, km = 0, ld = 0, cap = 0;
        tr.forEach(function (t) {
            heads += t.heads || 0; ton += (t.heads || 0) * (t.weight || 0) / 1000; km += (t.distance || 0) + (t.nextDistance || 0); ld += t.tonnage || 0;
            try { cap += getVehicleCapacity(t.vehicleName) || 0; } catch (e) {}
        });
        var un = (typeof unscheduledAnimals !== 'undefined' && unscheduledAnimals) || [], unH = un.reduce(function (s, a) { return s + (+a.remainingHeads || +a.heads || 0); }, 0);
        var items = [['Рейсов', tr.length, ''], ['Голов', heads.toLocaleString('ru-RU'), ''], ['Тонн', Math.round(ton).toLocaleString('ru-RU'), ''], ['Километраж', Math.round(km).toLocaleString('ru-RU') + ' км', ''],
            ['Загрузка ТС', cap ? Math.round(ld / cap * 100) + '%' : '—', cap && ld / cap < 0.6 ? 'bad' : ''], ['Не спланировано', unH ? unH + ' гол.' : 'нет', unH ? 'bad' : 'ok']];
        var html = items.map(function (i) { return '<div class="kpi ' + i[2] + '"><div class="kpi-v">' + i[1] + '</div><div class="kpi-l">' + i[0] + '</div></div>'; }).join('');
        if (html !== lastKpi) { k.innerHTML = html; lastKpi = html; }
    }

    // ---------- 5. Панель состояния: рабочая дата, статус плана, проблемы, плотность ----------
    var SELS = ['planDateSelect', 'zayavkiDateSelect', 'dashDateSelect', 'mapDateSelect', 'ganttDateSelect', 'objDateSelect'];
    function buildBar() {
        return; // информационная панель отключена
        var nav = document.querySelector('.app-topbar') || document.querySelector('nav.fixed-top');
        if (!nav || $('uiBar')) return;
        var bar = document.createElement('div'); bar.id = 'uiBar'; bar.className = 'ui-bar'; bar.setAttribute('role', 'region'); bar.setAttribute('aria-label', 'Состояние плана');
        bar.innerHTML =
            '<label class="ui-field" title="Одна дата для плана, заявок, дашборда, Ганта, объектов и карты. В карточках её можно переопределить">Рабочая дата <select id="uiWorkDate" class="form-select form-select-sm" aria-label="Рабочая дата"></select></label>' +
            '<span id="uiPlanState" class="ui-chip muted"></span>' +
            '<button type="button" id="uiRecalc" class="btn btn-sm btn-warning d-none"><i class="fas fa-calculator me-1" aria-hidden="true"></i>Пересчитать</button>' +
            '<span id="uiCounts" class="ui-chip muted"></span>' +
            '<div class="ui-problems"><button type="button" id="uiProbBtn" class="btn btn-sm btn-outline-secondary" aria-expanded="false"><i class="fas fa-exclamation-triangle me-1" aria-hidden="true"></i>Проблемы <span class="badge bg-secondary" id="uiProbN">0</span></button><div id="uiProbPanel" class="ui-panel d-none" role="dialog" aria-label="Проблемы плана"></div></div>' +
            '<button type="button" id="uiDensity" class="btn btn-sm btn-outline-secondary ms-auto" title="Размер шрифта и плотность таблиц"></button>';
        nav.insertAdjacentElement('afterend', bar);
        $('uiWorkDate').onchange = applyWorkDate;
        $('uiRecalc').onclick = function () { if (typeof runNormalCalculation === 'function') runNormalCalculation(); };
        $('uiProbBtn').onclick = function (e) { e.stopPropagation(); var p = $('uiProbPanel'); p.classList.toggle('d-none'); this.setAttribute('aria-expanded', !p.classList.contains('d-none')); };
        document.addEventListener('click', function (e) { var p = $('uiProbPanel'); if (p && !e.target.closest('.ui-problems')) p.classList.add('d-none'); });
        $('uiDensity').onclick = function () { var d = document.documentElement.dataset.density === 'comfort' ? 'compact' : 'comfort'; document.documentElement.dataset.density = d; lsSet('ui.density', d); densLabel(); };
        densLabel();
    }
    function densLabel() { var b = $('uiDensity'); if (b) b.innerHTML = '<i class="fas fa-text-height me-1" aria-hidden="true"></i>' + (document.documentElement.dataset.density === 'comfort' ? 'Крупно' : 'Компактно'); }
    function fillWork() {
        var src = $('dashDateSelect'), g = $('uiWorkDate'); if (!src || !g) return;
        var opts = [].filter.call(src.options, function (o) { return o.value; }), sig = opts.map(function (o) { return o.value; }).join();
        if (g.dataset.sig === sig) return;
        var prev = g.value, first = !g.dataset.sig;
        g.innerHTML = '<option value="">Все даты</option>' + opts.map(function (o) { return '<option value="' + o.value + '">' + o.text + '</option>'; }).join('');
        g.dataset.sig = sig;
        g.value = (!first && prev && opts.some(function (o) { return o.value === prev; })) ? prev : (src.value || '');
    }
    function applyWorkDate() {
        var v = $('uiWorkDate').value;
        SELS.forEach(function (id) {
            var s = $(id); if (!s || s.value === v) return;
            if (![].some.call(s.options, function (o) { return o.value === v; })) return;
            s.value = v;
            var pane = s.closest('.tab-pane');
            if (pane && pane.classList.contains('active')) s.dispatchEvent(new Event('change', { bubbles: true })); else s.dataset.uiPending = '1';
        });
    }
    document.addEventListener('shown.bs.tab', function (e) {   // отложенное применение даты в неактивных вкладках
        var pane = $((e.target.getAttribute('data-bs-target') || '').slice(1)); if (!pane) return;
        pane.querySelectorAll('select[data-ui-pending]').forEach(function (s) { s.removeAttribute('data-ui-pending'); s.dispatchEvent(new Event('change', { bubbles: true })); });
    });

    var lastTrips = null, lastLen = -1, calcSig = '', lastProb = '';
    function zsig() {
        var z = (typeof currentZayavki !== 'undefined' && currentZayavki) || [], t = '';
        try { t = typeof availableTransport !== 'undefined' ? Object.keys(availableTransport).map(function (k) { return availableTransport[k].count; }).join(',') : ''; } catch (e) {}
        return z.length + ':' + z.reduce(function (s, x) { return s + (+x.heads || 0); }, 0) + '|' + t;
    }
    function stateTick() {
        if (!$('uiBar')) return;
        var trips = window.currentTrips || [], z = (typeof currentZayavki !== 'undefined' && currentZayavki) || [], sig = zsig();
        if (trips !== lastTrips || trips.length !== lastLen) { lastTrips = trips; lastLen = trips.length; calcSig = sig; }
        var stale = trips.length > 0 && sig !== calcSig, txt, cls;
        if (!trips.length) { txt = z.length ? 'План не рассчитан' : 'Нет данных'; cls = z.length ? 'warn' : 'muted'; }
        else if (stale) { txt = 'План устарел — данные изменились'; cls = 'warn'; }
        else { txt = 'План актуален'; cls = 'ok'; }
        var st = $('uiPlanState'); st.className = 'ui-chip ' + cls; st.textContent = txt;
        $('uiRecalc').classList.toggle('d-none', !(stale || (!trips.length && z.length)));
        var un = (typeof unscheduledAnimals !== 'undefined' && unscheduledAnimals) || [], unH = un.reduce(function (s, a) { return s + (+a.remainingHeads || +a.heads || 0); }, 0);
        $('uiCounts').textContent = 'Заявок: ' + z.length + ' · Рейсов: ' + trips.length + (un.length ? ' · Не спланировано: ' + un.length + (unH ? ' (' + unH + ' гол.)' : '') : '');
        // проблемы
        var items = [];
        if (!trips.length && z.length) items.push({ t: 'План не рассчитан — нажмите «Рассчитать»' });
        if (stale) items.push({ t: 'Данные изменились после расчёта — пересчитайте план', act: 'recalc' });
        if (un.length) items.push({ t: 'Не спланировано заявок: ' + un.length + (unH ? ' (' + unH + ' гол.)' : ''), go: 'cardUnscheduled' });
        var over = trips.filter(function (t) { try { var c = getVehicleCapacity(t.vehicleName); return c > 0 && (t.tonnage || 0) > c * 1.001; } catch (e) { return false; } }).length;
        if (over) items.push({ t: 'Перегруз ТС: рейсов ' + over, go: 'cardPlan' });
        var key = JSON.stringify(items);
        if (key !== lastProb) {
            lastProb = key; $('uiProbN').textContent = items.length; $('uiProbN').className = 'badge ' + (items.length ? 'bg-danger' : 'bg-secondary');
            var p = $('uiProbPanel');
            p.innerHTML = items.length ? items.map(function (i, n) { return '<button type="button" class="ui-prob" data-i="' + n + '">' + i.t + '</button>'; }).join('') : '<div class="ui-prob-ok"><i class="fas fa-check-circle text-success me-1" aria-hidden="true"></i>Проблем не обнаружено</div>';
            p.onclick = function (e) {
                var b = e.target.closest('.ui-prob'); if (!b) return; var it = items[+b.dataset.i];
                p.classList.add('d-none');
                if (it.go) goTo(it.go); else if (it.act === 'recalc' && typeof runNormalCalculation === 'function') runNormalCalculation();
            };
        }
        kpiTick();
    }

    // ---------- запуск ----------
    var tm = null;
    function tidy() { buildExportMenus(); markDanger(); a11y(); mcards(); dashTabs(); fillWork(); }
    function init() {
        buildBar(); fitNav(); tidy(); stateTick();
        new MutationObserver(function () { clearTimeout(tm); tm = setTimeout(tidy, 300); }).observe(document.body, { childList: true, subtree: true });
        setInterval(function () { fillWork(); stateTick(); }, 1000);
        window.addEventListener('resize', fitNav);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
