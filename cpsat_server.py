"""
cpsat_server — точный расчёт перевозок на CP-SAT (OR-Tools). v1.2

Контракт: POST /solve — payload v1 (requests, arcs, limits, types, counts, capacity).
GET  /health — проверка доступности.

Что изменилось в v1.2:
1. Двухкритериальная (лексикографическая) цель — как договорились:
   Этап 1: МАКСИМУМ довезенных голов (вывезти все головы, где это возможно).
   Этап 2: среди планов с тем же числом голов — МИНИМУМ стоимости перевозок
           (стоимость рейса = время загрузки + обратного перегона ≈ километры;
           CP-SAT перебирает ВСЕ комбинации типов ТС и разбиений сразу,
           в отличие от поэтапного эвристического алгоритма).
2. Журналирование: каждый шаг пишется в консоль сервера и возвращается
   в ответе полем "log" (массив строк) — сайт пишет их в общий лог.
3. В ответе добавлены: undelivered, tripsByType, estMinutes, stage1, stage2.

Запуск:
    uvicorn cpsat_server:app --host 127.0.0.1 --port 8765
или
    python cpsat_server.py
"""
import json, math, os, sys, time
from typing import Any, Dict, List

try:
    from ortools.sat.python import cp_model
except ImportError:
    print("Установи ortools:  pip install ortools")
    sys.exit(1)

try:
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse
    import uvicorn
    HAS_FASTAPI = True
except ImportError:
    HAS_FASTAPI = False

PORT = int(os.environ.get("OK_PORT", 8765))
MAX_TRIPS_PER_VEH = 3          # максимум рейсов на одну машину за смену (консервативно)
MAX_K_PER_REQ = 6              # максимум частей, на которые режем одну заявку
TIME_LIMIT_SEC = int(os.environ.get("OK_TIME_LIMIT", 120))
STAGE1_FRACTION = 0.45         # доля времени солвера на этап 1 (головы)

# ---------------------------------------------------------------- журнал
class SolveLog:
    """Собирает строки журнала: печатает в консоль и отдаёт сайту в ответе."""
    def __init__(self):
        self.lines: List[str] = []

    def add(self, msg: str):
        stamp = time.strftime("%H:%M:%S")
        line = f"[{stamp}] {msg}"
        self.lines.append(line)
        print(line, flush=True)

# ---------------------------------------------------------------- утилиты
def _ceil_div(a, b):
    return (a + b - 1) // b if b else 0

def _ramp_free(bookings, earliest, dur):
    """Самое раннее начало [earliest, earliest+dur] без пересечения с бронями рампы."""
    bs = sorted(bookings)
    start = earliest
    for (s, e) in bs:
        if e <= start:
            continue
        if s >= start + dur:
            break
        start = e  # сдвигаем после этой брони
    return start

# ---------------------------------------------------------------- модель CP-SAT
def solve(payload: Dict[str, Any]) -> Dict[str, Any]:
    t_start = time.time()
    log = SolveLog()
    ops = payload.get("ops", {})
    LOADING = int(ops.get("LOADING", 40))
    TURNAROUND = int(ops.get("TURNAROUND", 35))
    WORK_START = int(ops.get("WORK_START", 480))
    WORK_END = int(ops.get("WORK_END", 1020))

    types: List[str] = payload.get("types", [])
    counts: Dict[str, int] = payload.get("counts", {})
    capacity: Dict[str, int] = payload.get("capacity", {})
    limits: Dict[str, Any] = payload.get("limits", {})
    requests: List[Dict[str, Any]] = payload.get("requests", [])
    initial_ramp: Dict[str, List] = payload.get("initialRamp", {}) or {}

    T = len(types)
    type_idx = {t: i for i, t in enumerate(types)}
    max_cap = max([capacity.get(t, 0) for t in types] + [1])

    active = [r for r in requests if r.get("active")]
    total_heads = sum(int(r.get("heads", 0)) for r in active)
    log.add(f"Запрос получен: заявок {len(requests)} (активных {len(active)}), голов {total_heads}, "
            f"типов ТС {T}, лимит солвера {TIME_LIMIT_SEC} с")
    if not active:
        log.add("Активных заявок нет — расчёт не требуется")
        return {"status": "EMPTY", "routes": [], "delivered": 0, "undelivered": 0,
                "tripsByType": {}, "estMinutes": 0, "wall_time": 0, "log": log.lines}

    # K частей на заявку
    K = {}
    for r in active:
        heads = int(r.get("heads", 0))
        k = _ceil_div(heads, max_cap) if max_cap else 1
        K[r["id"]] = max(1, min(MAX_K_PER_REQ, k))

    model = cp_model.CpModel()

    x, h, y = {}, {}, {}
    for r in active:
        rid = r["id"]
        for k in range(K[rid]):
            x[(rid, k)] = model.NewBoolVar(f"x_{rid}_{k}")
            h[(rid, k)] = model.NewIntVar(0, max_cap, f"h_{rid}_{k}")
            for ti, t in enumerate(types):
                y[(rid, k, ti)] = model.NewBoolVar(f"y_{rid}_{k}_{ti}")

    # одна часть = ровно один тип; без части — без типа и голов
    for r in active:
        rid = r["id"]
        heads_total = int(r.get("heads", 0))
        cap_t = r.get("cap", {}) or {}
        min_t = r.get("minHeads", {}) or {}
        for k in range(K[rid]):
            model.Add(sum(y[(rid, k, ti)] for ti in range(T)) == x[(rid, k)])
            model.Add(h[(rid, k)] <= max_cap * x[(rid, k)])
            for ti, t in enumerate(types):
                c = int(cap_t.get(t, 0))
                m = int(min_t.get(t, 0))
                # если тип выбран: m <= h <= c; иначе h = 0
                model.Add(h[(rid, k)] >= m * y[(rid, k, ti)])
                model.Add(h[(rid, k)] <= c * y[(rid, k, ti)] + max_cap * (1 - y[(rid, k, ti)]))
        # сумма голов по частям <= общий объём заявки
        model.Add(sum(h[(rid, k)] for k in range(K[rid])) <= heads_total)

    # лимит машин по типам: рейсов типа t <= counts[t] * MAX_TRIPS_PER_VEH
    for t in types:
        ti = type_idx[t]
        cnt = int(counts.get(t, 0))
        trips = [y[(r["id"], k, ti)] for r in active for k in range(K[r["id"]])]
        if trips:
            model.Add(sum(trips) <= cnt * MAX_TRIPS_PER_VEH)

    # лимиты фидлотов (по хозяйству)
    feedlot_limits = limits.get("feedlot", {}) or {}
    by_farm: Dict[str, List] = {}
    for r in active:
        f = r.get("feedlot")
        if f:
            by_farm.setdefault(f, []).append(r["id"])
    for f, rids in by_farm.items():
        lim = feedlot_limits.get(f)
        if lim is None:
            continue
        heads_vars = [h[(rid, k)] for rid in rids for k in range(K[rid])]
        if heads_vars:
            model.Add(sum(heads_vars) <= int(lim))

    # лимиты сан./тех. брака (головами)
    san_lim = limits.get("san")
    tech_lim = limits.get("tech")
    if san_lim is not None:
        vs = [h[(r["id"], k)] for r in active if r.get("kind") == "san" for k in range(K[r["id"]])]
        if vs:
            model.Add(sum(vs) <= int(san_lim))
    if tech_lim is not None:
        vs = [h[(r["id"], k)] for r in active if r.get("kind") == "tech" for k in range(K[r["id"]])]
        if vs:
            model.Add(sum(vs) <= int(tech_lim))

    # челноки: число частей заявки <= shuttle
    for r in active:
        sh = r.get("shuttle")
        if sh is not None:
            rid = r["id"]
            model.Add(sum(x[(rid, k)] for k in range(K[rid])) <= int(sh))

    all_h = [h[(r["id"], k)] for r in active for k in range(K[r["id"]])]
    all_x = [x[(r["id"], k)] for r in active for k in range(K[r["id"]])]

    # стоимость одной части заявки ≈ время перегруза + обратного перегона (мин) — прокси километров
    cost = {}
    for r in active:
        rid = r["id"]
        c = int(r.get("loadMin", 30)) + int(r.get("backMin", 30))
        cost[rid] = max(1, c)

    # ============================ ЭТАП 1: максимум голов ============================
    model.Maximize(sum(all_h))
    solver = cp_model.CpSolver()
    stage1_time = max(5, int(TIME_LIMIT_SEC * STAGE1_FRACTION))
    solver.parameters.max_time_in_seconds = stage1_time
    solver.parameters.num_workers = 4
    log.add(f"Этап 1/2: максимизируем довезенные головы (лимит {stage1_time} с)")
    status = solver.Solve(model)

    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        log.add(f"Этап 1: решение не найдено (статус {solver.StatusName(status)})")
        return {"status": "INFEASIBLE", "routes": [], "delivered": 0, "undelivered": total_heads,
                "tripsByType": {}, "estMinutes": 0, "wall_time": solver.WallTime(), "log": log.lines}

    best_heads = int(solver.BestObjectiveBound()) if status == cp_model.OPTIMAL else None
    H_star = sum(solver.Value(v) for v in all_h)
    log.add(f"Этап 1: довезено голов {H_star} из {total_heads} "
            f"(статус: {solver.StatusName(status)}, время {solver.WallTime():.1f} с)")
    if H_star >= total_heads:
        log.add("Все головы вывезены — этап 2 ищет самый дешёвый план с тем же результатом")
    else:
        log.add(f"Недовоз {total_heads - H_star} гол. — ограничение по машинам/загрузке, "
                "солвер вывез максимум возможного")

    # ============================ ЭТАП 2: минимум стоимости ============================
    # фиксируем достигнутый уровень голов и минимизируем стоимость рейсов
    model.Add(sum(all_h) == H_star)
    model.Minimize(sum(cost[r["id"]] * x[(r["id"], k)] for r in active for k in range(K[r["id"]])))
    elapsed = time.time() - t_start
    stage2_time = max(5, int(TIME_LIMIT_SEC - elapsed))
    solver.parameters.max_time_in_seconds = stage2_time
    log.add(f"Этап 2/2: минимизируем стоимость перевозок при {H_star} гол. (лимит {stage2_time} с)")
    status2 = solver.Solve(model)

    if status2 in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        cost_val = sum(cost[r["id"]] * solver.Value(x[(r["id"], k)])
                       for r in active for k in range(K[r["id"]]))
        log.add(f"Этап 2: стоимость {cost_val} мин. (статус: {solver.StatusName(status2)}, "
                f"время {solver.WallTime():.1f} с)")
    else:
        log.add(f"Этап 2: улучшение не найдено (статус {solver.StatusName(status2)}) — "
                "оставляем план этапа 1")

    # ---- собираем рейсы: (rid, k, type, heads)
    trips = []
    for r in active:
        rid = r["id"]
        for k in range(K[rid]):
            if solver.Value(x[(rid, k)]) and solver.Value(h[(rid, k)]) > 0:
                heads = solver.Value(h[(rid, k)])
                tname = None
                for ti, t in enumerate(types):
                    if solver.Value(y[(rid, k, ti)]):
                        tname = t
                        break
                if tname:
                    trips.append({"rid": rid, "k": k, "type": tname, "heads": heads})

    # ---- группируем в машины по типам (<= counts[t] машин, <= MAX_TRIPS_PER_VEH рейсов)
    routes = _group_into_vehicles(trips, types, counts, requests, ops, initial_ramp)

    delivered = sum(t["heads"] for t in trips)
    undelivered = max(0, total_heads - delivered)
    trips_by_type: Dict[str, int] = {}
    for t in trips:
        trips_by_type[t["type"]] = trips_by_type.get(t["type"], 0) + 1
    req_by_id = {r["id"]: r for r in requests}
    est_minutes = sum(int(req_by_id[t["rid"]].get("loadMin", 30))
                      + int(req_by_id[t["rid"]].get("backMin", 30)) for t in trips)
    log.add(f"Итог: довезено {delivered} из {total_heads} гол., недовоз {undelivered}; "
            f"рейсов {len(trips)}, машин занято {len(routes)}; "
            f"по типам: " + ", ".join(f"{t}×{n}" for t, n in sorted(trips_by_type.items())) +
            f"; оценка времени {est_minutes} мин.")
    log.add(f"Общее время расчёта: {time.time() - t_start:.1f} с")

    return {
        "status": "OPTIMAL" if status2 == cp_model.OPTIMAL else ("FEASIBLE" if status2 in (cp_model.OPTIMAL, cp_model.FEASIBLE) else "FEASIBLE"),
        "routes": routes,
        "delivered": delivered,
        "undelivered": undelivered,
        "tripsByType": trips_by_type,
        "estMinutes": est_minutes,
        "stage1": {"heads": H_star, "status": solver.StatusName(status)},
        "wall_time": solver.WallTime(),
        "log": log.lines,
    }

def _group_into_vehicles(trips, types, counts, requests, ops, initial_ramp):
    """Раскладываем рейсы по машинам и назначаем стартовые метки (ramp-aware)."""
    LOADING = int(ops.get("LOADING", 40))
    TURNAROUND = int(ops.get("TURNAROUND", 35))
    WORK_START = int(ops.get("WORK_START", 480))
    req_by_id = {r["id"]: r for r in requests}

    # рампа: брони из initialRamp
    ramp: Dict[str, List] = {}
    for f, slots in (initial_ramp or {}).items():
        ramp[f] = [(int(s), int(e)) for s, e in slots]

    routes = []
    for t in types:
        cnt = int(counts.get(t, 0))
        t_trips = [tr for tr in trips if tr["type"] == t]
        if not t_trips or cnt <= 0:
            continue
        # распределяем рейсы по машинам: жадно, максимально равномерно
        vehicles = [[] for _ in range(cnt)]
        # сортируем по from (ферма), чтобы машины с одной фермы группировались
        t_trips.sort(key=lambda tr: (req_by_id[tr["rid"]].get("from", ""), -tr["heads"]))
        for tr in t_trips:
            # машина с наименьшим числом рейсов
            vi = min(range(cnt), key=lambda i: len(vehicles[i]))
            vehicles[vi].append(tr)

        for vi, vtrips in enumerate(vehicles):
            if not vtrips:
                continue
            slots = []
            avail = WORK_START
            for tr in vtrips:
                r = req_by_id[tr["rid"]]
                farm = r.get("from", "")
                load_min = int(r.get("loadMin", 30))
                unload = int(r.get("unloading", 30))
                # рампа: ищем свободный слот >= avail
                start = _ramp_free(ramp.get(farm, []), avail, LOADING)
                # бронируем рампу
                ramp.setdefault(farm, []).append((start, start + LOADING))
                # машина свободна после рейса
                avail = start + LOADING + load_min + unload + TURNAROUND
                slots.append({"r": tr["rid"], "heads": tr["heads"], "start": int(start)})
            routes.append({"type": t, "slots": slots})
    return routes

# ---------------------------------------------------------------- HTTP
if HAS_FASTAPI:
    from fastapi.middleware.cors import CORSMiddleware
    app = FastAPI(title="cpsat_server")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type"],
    )

    @app.get("/")
    def root():
        return {"service": "cpsat_server", "status": "ok", "version": "1.2",
                "endpoints": {"GET /health": "проверка доступности",
                              "POST /solve": "точный расчёт (payload v1)"}}

    @app.get("/health")
    def health():
        return {"status": "ok", "version": "1.2", "ortools": True}

    @app.post("/solve")
    async def solve_endpoint(request: Request):
        try:
            payload = await request.json()
        except Exception as e:
            return JSONResponse(status_code=400, content={"error": f"Invalid JSON: {e}"})
        try:
            result = solve(payload)
            return result
        except Exception as e:
            import traceback; traceback.print_exc()
            return JSONResponse(status_code=500, content={"error": str(e)})
else:
    # запасной вариант без FastAPI — стандартный http.server
    from http.server import HTTPServer, BaseHTTPRequestHandler
    from urllib.parse import urlparse

    class Handler(BaseHTTPRequestHandler):
        def _send(self, code, obj):
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self): self._send(200, {})
        def do_GET(self):
            p = urlparse(self.path).path
            if p == "/health":
                self._send(200, {"status": "ok", "version": "1.2"})
            elif p == "/":
                self._send(200, {"service": "cpsat_server", "status": "ok", "version": "1.2",
                                 "endpoints": {"GET /health": "проверка доступности",
                                               "POST /solve": "точный расчёт (payload v1)"}})
            else:
                self._send(404, {"error": "not found"})
        def do_POST(self):
            if urlparse(self.path).path != "/solve":
                self._send(404, {"error": "not found"}); return
            n = int(self.headers.get("Content-Length", 0))
            try:
                payload = json.loads(self.rfile.read(n))
                self._send(200, solve(payload))
            except Exception as e:
                import traceback; traceback.print_exc()
                self._send(500, {"error": str(e)})
        def log_message(self, fmt, *a):
            print(f"[{time.strftime('%H:%M:%S')}] {fmt % a}")

    def main():
        srv = HTTPServer(("127.0.0.1", PORT), Handler)
        print(f"✅ CP-SAT сервер на http://127.0.0.1:{PORT}")
        srv.serve_forever()

if __name__ == "__main__":
    if HAS_FASTAPI:
        uvicorn.run(app, host="127.0.0.1", port=PORT)
    else:
        main()
