const fs = require('fs'), vm = require('vm');
// Запуск: node exact_planner_tests.js [путь к script.js] [http://127.0.0.1:8765]
//   Часть 0 (офлайн) проверяет сериализацию, пересборку и валидатор плана и идёт без сервиса.
//   Части 1–14 решаются настоящим CP-SAT: нужен запущенный cpsat_server (python server.py).
let src = fs.readFileSync(process.argv[2] || './script.js', 'utf8');
const SERVER = process.argv[3] || 'http://127.0.0.1:8765';
if (src.includes('/* EXACT_CORE_BEGIN */')) src = src.slice(src.indexOf('/* EXACT_CORE_BEGIN */'), src.indexOf('/* EXACT_CORE_END */'));
const ctxVm = vm.createContext({ console, performance, setTimeout, Math, Object, Set, Map, Promise, Infinity, Array, JSON, fetch, localStorage: { getItem: k => (k === 'cpsatServerUrl' ? SERVER : null) } });
vm.runInContext(src + `
this.__api = { exactPlanner, exactPrepare, exactInitialState, exactBuildChild, isStateValid, exactLimitLeft,
  calculatePlanObjective, exactCompareVectors, EXACT_OBJECTIVE_KEYS, exactHeadOptions, exactMaterialize, exactSerializeInput, exactSolverHealth };`, ctxVm);
const A = ctxVm.__api;

const OPS = { LOADING: 40, TURNAROUND: 35, WORK_START: 480, WORK_END: 1020, SPEED_LOADED: 60, SPEED_EMPTY: 80, SHIFT_LIMIT: 720 };
const X = { A: 0, B: 40, C: 90, D: 150, F: 20, BPSJ: 120, 'Фидлот Орел': 100, 'Фидлот Б': 110 };
function mkEnv(over = {}) {
    return Object.assign({
        OPS, typeOrder: ['big', 'small'], capacity: { big: 20000, small: 10000 },
        dist: (a, b) => Math.abs((X[a] ?? 0) - (X[b] ?? 0)),
        maxHeads: (t, w) => Math.floor(({ big: 20000, small: 10000 })[t] / w),
        canCarry: () => true, bioOk: z => !z.bioBad, washInfo: () => null,
        closeTime: n => (n === 'BPSJ' ? 1440 : 1020), unloading: () => 30, shuttleLimit: () => Infinity,
        minLoadOk: () => true, feedlotLimits: {}, sanBrakLimit: null, techBrakLimit: null
    }, over);
}
let nid = 1;
const req = (o) => Object.assign({ id: nid++, from: 'A', to: 'BPSJ', heads: 40, weight: 500, transportType: 'Продажа', fromGroup: 1, toGroup: 1, lying: false }, o);

let fails = 0;
function check(name, cond, extra = '') { console.log((cond ? '  ✅ ' : '  ❌ ') + name + (extra ? '  ' + extra : '')); if (!cond) fails++; }

async function run(requests, vehicleCounts, envOver, opts) {
    return A.exactPlanner({ requests, vehicleCounts, env: mkEnv(envOver), options: Object.assign({ timeLimitMs: 20000 }, opts || {}) });
}

// ---------- брутфорс (без LB, memo, сортировки, симметрии) ----------
function bruteForce(input) {
    const ctx = A.exactPrepare(input);
    let best = null, nodes = 0;
    (function dfs(st) {
        nodes++;
        const vec = A.EXACT_OBJECTIVE_KEYS.map(k => st.m[k]);
        if (!best || A.exactCompareVectors(vec, best) < 0) best = vec;
        for (let r = 0; r < ctx.req.length; r++) {
            if (st.rem[r] <= 0) continue;
            const left = A.exactLimitLeft(st, r, ctx);
            for (let vi = 0; vi < st.veh.length; vi++) {
                const cap = ctx.info[r].cap[st.veh[vi].type];
                if (!cap) continue;
                for (const h of A.exactHeadOptions(st.rem[r], st.veh[vi].type, r, left, ctx)) {
                    const ch = A.exactBuildChild(st, r, vi, h, ctx);
                    if (A.isStateValid(ch, ctx)) dfs(ch);
                }
            }
        }
    })(A.exactInitialState(ctx));
    return { vec: best, nodes };
}

(async () => {
    console.log('0. офлайн: сериализация, пересборка, валидатор (без сервиса)');
    {
        const input = { requests: [req({ from: 'A', to: 'D', heads: 40 }), req({ from: 'A', to: 'B', heads: 40 })], vehicleCounts: { big: 1 }, env: mkEnv(), options: {} };
        const P = A.exactSerializeInput(input);
        check('payload: 2 заявки, матрица переходов 2×2, типы ТС', P.requests.length === 2 && P.arcs.length === 2 && P.arcs[0][1] && P.types[0] === 'big' && P.requests[0].cap.big === 40);
        const ok = A.exactMaterialize(input, [{ type: 'big', slots: [{ r: 0, heads: 40, start: 480 }, { r: 1, heads: 40, start: 848 }] }]);
        check('корректные маршруты проходят проверку', ok.errors.length === 0 && ok.trips.length === 2, ok.errors.join('; '));
        const early = A.exactMaterialize(input, [{ type: 'big', slots: [{ r: 0, heads: 40, start: 480 }, { r: 1, heads: 40, start: 481 }] }]);
        check('слишком ранний второй рейс сдвигается → ошибка «старт сдвинут»', early.errors.some(e => e.includes('сдвинут')));
        const over = A.exactMaterialize(input, [{ type: 'big', slots: [{ r: 0, heads: 41, start: 480 }] }]);
        check('вместимость превышена → ошибка жёсткого правила', over.errors.some(e => e.includes('нарушает')));
        const late = A.exactMaterialize(input, [{ type: 'big', slots: [{ r: 0, heads: 40, start: 1000 }] }]);
        check('загрузка после закрытия фермы → ошибка', late.errors.some(e => e.includes('нарушает')));
        const two = { requests: [req({ from: 'A', to: 'D', heads: 20 }), req({ from: 'A', to: 'B', heads: 20 })], vehicleCounts: { big: 2 }, env: mkEnv(), options: {} };
        const ramp = A.exactMaterialize(two, [{ type: 'big', slots: [{ r: 0, heads: 20, start: 480 }] }, { type: 'big', slots: [{ r: 1, heads: 20, start: 500 }] }]);
        check('две погрузки на одной рампе одновременно → ошибка рампы', ramp.errors.some(e => e.includes('рампа')));
        const noveh = A.exactMaterialize(input, [{ type: 'big', slots: [{ r: 0, heads: 20, start: 480 }] }, { type: 'big', slots: [{ r: 1, heads: 20, start: 600 }] }]);
        check('машин больше, чем в парке → ошибка', noveh.errors.some(e => e.includes('нет свободной машины')));
    }
    let serverOk = false;
    try { const h = await A.exactSolverHealth(); serverOk = !!h.ok; console.log('   сервис CP-SAT: ortools ' + h.ortools + ', потоков ' + h.workers); } catch (e) { /* нет связи */ }
    if (!serverOk) {
        console.log('\n⚠️  CP-SAT сервис недоступен (' + SERVER + ') — части 1–14 пропущены. Запустите: cd cpsat_server && python server.py');
        console.log(fails === 0 ? 'ОФЛАЙН-ТЕСТЫ ПРОЙДЕНЫ (решатель не проверялся)' : `ПРОВАЛЕНО: ${fails}`);
        process.exit(fails ? 1 : 3);
    }
    console.log('1. пустые заявки');
    let r = await run([], { big: 1 });
    check('status=optimal, 0 рейсов', r.status === 'optimal' && r.trips.length === 0 && r.statistics.optimalityProven);

    console.log('2. одна заявка / одна машина');
    r = await run([req({ heads: 30 })], { big: 1 });
    check('1 рейс, всё вывезено', r.trips.length === 1 && r.unscheduledAnimals.length === 0 && r.status === 'optimal', JSON.stringify(r.objective.vector));

    console.log('3. недостаточная вместимость');
    r = await run([req({ heads: 100, weight: 500 })], { small: 1 }, { canCarry: () => true });
    check('одна машина делает несколько рейсов, остаток по времени/смене учтён', r.trips.length >= 1 && r.trips.every(t => t.heads <= 20));
    r = await run([req({ heads: 10, weight: 30000 })], { big: 1 });
    check('животное тяжелее вместимости → infeasible', r.status === 'infeasible' && r.unscheduledAnimals[0].remainingHeads === 10);

    console.log('4. недостаток транспорта');
    r = await run([req({ from: 'A', to: 'D', heads: 40 }), req({ from: 'A', to: 'D', heads: 40 }), req({ from: 'A', to: 'D', heads: 40 })], { big: 1 });
    const undel = r.unscheduledAnimals.reduce((s, u) => s + u.remainingHeads, 0);
    check('1 машина не успевает всё: есть недоставленные, оптимальность доказана', undel > 0 && r.status === 'optimal', `undelivered=${undel} trips=${r.trips.length}`);

    console.log('5. невозможный deadline');
    r = await run([req({ from: 'A', to: 'D', heads: 20, deadline: 500 })], { big: 2 });
    check('deadline невыполним → infeasible', r.status === 'infeasible');
    r = await run([req({ from: 'A', to: 'D', heads: 20, deadline: 900 })], { big: 1 });
    check('достижимый deadline → доставлено', r.status === 'optimal' && r.trips.length === 1);

    console.log('6. biosecurity');
    r = await run([req({ bioBad: true, heads: 20 }), req({ heads: 20 })], { big: 2 });
    check('запрещённая заявка не планируется (hard), остальная — планируется', r.unscheduledAnimals.length === 1 && r.unscheduledAnimals[0].id === 1 || r.trips.length === 1);
    check('ни одного рейса по запрещённой заявке', r.trips.every(t => t.r !== 0));

    console.log('7. несколько рейсов одной машины');
    r = await run([req({ from: 'A', to: 'B', heads: 120, weight: 500 })], { big: 1 });
    const byVeh = {}; r.trips.forEach(t => byVeh[t.vKey] = (byVeh[t.vKey] || 0) + 1);
    check('одна машина, ≥3 рейса, всё вывезено', Object.keys(byVeh).length === 1 && r.trips.length >= 3 && r.unscheduledAnimals.length === 0, JSON.stringify(byVeh));
    check('рейсы не пересекаются по времени', r.trips.every((t, i) => i === 0 || t.start >= r.trips[i - 1].avail));

    console.log('8. лимит фидлота / минимальная загрузка / челнок');
    r = await run([req({ to: 'Фидлот Орел', heads: 60 })], { big: 1 }, { feedlotLimits: { 'Фидлот Орел': 40 } });
    check('лимит фидлота 40: вывезено ровно 40', r.trips.reduce((s, t) => s + t.heads, 0) === 40, `heads=${r.trips.reduce((s, t) => s + t.heads, 0)}`);
    r = await run([req({ heads: 5 })], { big: 1 }, { minLoadOk: (t, z, h) => h * z.weight >= 0.4 * 20000 });
    check('мин. загрузка: рейс 2.5т на 20т запрещён', r.status === 'infeasible');
    r = await run([req({ heads: 80 })], { big: 1 }, { shuttleLimit: () => 1 });
    check('челноки запрещены: машина делает один рейс', r.trips.length === 1);

    console.log('9. остановка пользователем');
    let calls = 0;
    const many = []; for (let i = 0; i < 6; i++) many.push(req({ from: ['A', 'B', 'C'][i % 3], to: 'D', heads: 60 + i * 5 }));
    r = await run(many, { big: 3, small: 3 }, {}, { shouldStop: () => ++calls > 1 });
    check('остановка: либо stopped без доказательства, либо решатель успел доказать оптимум; план показывается', ((r.status === 'stopped' && r.statistics.optimalityProven === false) || (r.status === 'optimal' && r.statistics.optimalityProven)) && r.trips.length > 0, r.status + ' nodes=' + r.statistics.nodesVisited);

    console.log('10. CP-SAT vs перебор на случайных малых наборах (перебор берёт ограниченный набор размеров рейса, CP-SAT — любые)');
    let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const names = ['A', 'B', 'C', 'D', 'F'];
    let same = 0, better = 0, total = 0, bbNodes = 0, bfNodes = 0, prunedTotal = 0;
    for (let k = 0; k < 40; k++) {
        const nr = 2 + Math.floor(rnd() * 2);
        const rs = [];
        for (let i = 0; i < nr; i++) {
            const from = names[Math.floor(rnd() * 5)]; let to = names[Math.floor(rnd() * 5)]; if (to === from) to = 'BPSJ';
            rs.push(req({ from, to, heads: 20 + Math.floor(rnd() * 50), weight: 500, deadline: rnd() < 0.3 ? 700 + Math.floor(rnd() * 300) : undefined, toGroup: 1 }));
        }
        const vc = { big: 1 + Math.floor(rnd() * 2), small: Math.floor(rnd() * 2) };
        const envO = rnd() < 0.3 ? { minLoadOk: (t, z, h) => t === 'small' || h * z.weight >= 8000 } : {};
        const input = { requests: rs, vehicleCounts: vc, env: mkEnv(envO), options: { timeLimitMs: 60000 } };
        const bb = await A.exactPlanner(input);
        const bf = bruteForce(input);
        const recomputed = A.calculatePlanObjective({ trips: bb.trips }, input).vector;
        total++;
        const cmp = A.exactCompareVectors(bb.objective.vector, bf.vec);
        const ok = cmp <= 0 && A.exactCompareVectors(recomputed, bb.objective.vector) === 0 && bb.statistics.optimalityProven;
        if (ok) { same++; if (cmp < 0) better++; } else console.log('   ❌ seed#' + k, 'cpsat', bb.objective.vector.join(','), 'bf', bf.vec.join(','));
        bbNodes += bb.statistics.nodesVisited; bfNodes += bf.nodes; prunedTotal += bb.statistics.nodesPruned;
    }
    check(`CP-SAT не хуже перебора: ${same}/${total} (строго лучше: ${better})`, same === total, `ветвлений CP-SAT=${bbNodes}, узлов перебора=${bfNodes}`);

    console.log('11. рампа: погрузки одной фермы не перекрываются');
    let ovl = 0, s2 = 7; const rnd2 = () => (s2 = (s2 * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let k = 0; k < 40; k++) {
        const rs = []; for (let i = 0; i < 3; i++) rs.push(req({ from: 'A', to: ['B', 'C', 'D', 'F'][Math.floor(rnd2() * 4)], heads: 40 + Math.floor(rnd2() * 80) }));
        const rr = await run(rs, { big: 3 });
        const ts = rr.trips.filter(t => t.from === 'A').sort((a, b) => a.start - b.start);
        for (let i = 1; i < ts.length; i++) if (ts[i].start < ts[i - 1].start + OPS.LOADING) { ovl++; break; }
    }
    check('перекрытий погрузки нет', ovl === 0, 'планов с перекрытием: ' + ovl);

    console.log('12. мин. загрузка: остаток делится на два допустимых рейса');
    r = await run([req({ heads: 50 })], { big: 1 }, { minLoadOk: (t, z, h) => h * z.weight >= 0.4 * 20000 });
    check('50 голов (вместимость 40, минимум 16) вывезены полностью', r.unscheduledAnimals.length === 0 && r.trips.length === 2, r.trips.map(t => t.heads).join('+'));

    console.log('13. челноки: лимит считается по ферме погрузки');
    r = await run([req({ from: 'B', to: 'D', heads: 40, deadline: 650 }), req({ from: 'A', to: 'D', heads: 40 })], { big: 1 }, { shuttleLimit: f => f === 'A' ? 1 : Infinity });
    check('первый рейс с фермы A после рейса с B разрешён', r.unscheduledAnimals.length === 0 && r.trips.length === 2, r.trips.map(t => t.from).join(','));

    console.log('14. Сан. брак + лимиты фидлотов: CP-SAT не хуже перебора');
    const rs4 = [req({ transportType: 'Сан. брак', to: 'Фидлот Орел', heads: 40 }), req({ transportType: 'Сан. брак', to: 'Фидлот Б', heads: 40 }), req({ transportType: 'Сан. брак', to: 'Фидлот Б', heads: 40, from: 'B' })];
    const in4 = { requests: rs4, vehicleCounts: { big: 3 }, env: mkEnv({ sanBrakLimit: 1000, feedlotLimits: { 'Фидлот Орел': 10, 'Фидлот Б': 1000 } }), options: { timeLimitMs: 60000 } };
    const b4 = await A.exactPlanner(in4), f4 = bruteForce(in4);
    check('вектор не хуже перебора', A.exactCompareVectors(b4.objective.vector, f4.vec) <= 0, b4.objective.vector.join(',') + ' vs ' + f4.vec.join(','));

    console.log(fails === 0 ? '\nВСЕ ТЕСТЫ ПРОЙДЕНЫ' : `\nПРОВАЛЕНО: ${fails}`);
    process.exit(fails ? 1 : 0);
})();
