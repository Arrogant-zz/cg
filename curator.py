#!/usr/bin/env python3
"""skill-curator: детерминированная механика прохода. Суждения (группировка, evidence, решения,
тексты правок) остаются модели; всё, что проверяется без понимания смысла, делает этот скрипт.

  python3 workspace/skills/skill-curator/scripts/curator.py <cmd> ...

  prepare                              приёмка очереди, пачка с текстами кейсов, агрегаты маршрутизации, каталог
                                       skills с полными description, карантин, конфликты, восстановление
                                       (JSON-заголовок, за ним тексты кейсов). Кейсы без знания в пачку не
                                       попадают: apply переносит их в processed без решения модели. Перед каждой
                                       поправкой в тексте кейса — её идентификатор <case_id>#c<N>
  show [--cases ID,...]                тексты архивных и невыданных кейсов (не JSON), с учётом лимитов
  search --terms a,b [--skill S] [--topic T]   исторические подтверждения в processed/conflicts
  routing-stats [--cases ID,...] [--skill S]   агрегаты Skill usage для диагностики маршрутизации
  stage --skill NAME | --new NAME [--general]   staging-копия skill для точечных правок (edit), её текст — в
                                       ответе; --general — новый общий skill (действует во всех обращениях)
  commit-skill --skill NAME --mode update|routing|create --evidence ID,... [--provenance-topic T]
               [--allow-removal "<причина>"]
                                       evidence policy, ПДн, защита от переписывания, lock по sha256, backup,
                                       атомарная запись. В --evidence — кейс (cc-…) или его пункт: поправка
                                       cc-…#c1, кандидат cc-…#k2 — тогда считается только этот пункт
  apply [--decisions PATH]             решения → переносы, реестр уроков, отчёт, проверка, итоговая строка
                                       (PATH — только внутри /workspace/learning/.staging/curator/<run_id>/). У каждой
                                       поправки кейса, уходящего из очереди, должна быть судьба (corrections[])
  status                               состояние прогона
  schema                               схема decisions.json

Все команды, кроме prepare/schema, принимают --run RUN_ID (выдаёт prepare).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
from collections import defaultdict
from datetime import date, datetime
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True  # без кэша байткода рядом со скриптами (см. learnlib/common.py)


def _bootstrap() -> None:
    here = Path(os.path.abspath(__file__)).parent
    cands = [Path(p) for p in [os.environ.get("LEARNLIB_PATH")] if p]
    cands += [here, here.parent.parent / "_learning-lib"]
    for c in cands:
        if (c / "learnlib" / "common.py").is_file():
            sys.path.insert(0, str(c))
            sys.path.insert(1, str(here))
            return
    sys.stdout.write(
        json.dumps(
            {"ok": False, "status": "learnlib_missing", "message": f"learnlib не найден: {[str(c) for c in cands]}"},
            ensure_ascii=False,
        )
        + "\n"
    )
    raise SystemExit(1)


_bootstrap()

import curator_report  # noqa: E402
from learnlib import cases, pii  # noqa: E402
from learnlib import frontmatter as fmlib  # noqa: E402
from learnlib import lessons as registry  # noqa: E402
from learnlib import skills as skl  # noqa: E402
from learnlib.common import (  # noqa: E402
    VERSION,
    EXIT_BLOCKED,
    EXIT_ERROR,
    EXIT_INVALID,
    EXIT_USAGE,
    RUN_ID_RE,
    Fail,
    Parser,
    Paths,
    date_str,
    emit,
    file_stamp,
    journal,
    list_md,
    new_run_id,
    now,
    resolve_workspace,
    run_cli,
    sha256_bytes,
    sha256_file,
    stamp_from_name,
    walk_md,
)
from learnlib.fsops import MoveError, atomic_replace, move_verified, read_text, write_exclusive, write_new_unique  # noqa: E402

MAX_CASES = int(os.environ.get("LEARN_CURATOR_MAX_CASES", "10"))
CASE_BUDGET = int(os.environ.get("LEARN_CURATOR_CASE_BUDGET", "30000"))
SHOW_MAX_BYTES = int(os.environ.get("LEARN_CURATOR_SHOW_BYTES", "45000"))  # тексты кейсов в одном выводе prepare/show
MAX_HISTORY = int(os.environ.get("LEARN_CURATOR_MAX_HISTORY", "10"))
# update: доля строк тела базы, которые могут исчезнуть без --allow-removal (ориентир; подобрать на стенде)
MAX_REMOVED_PCT = int(os.environ.get("LEARN_CURATOR_MAX_REMOVED_PCT", "30"))
LIBRARY_LIMIT = 30
STALE_DAYS, OLD_DAYS = 14, 30
# Кейсы без знания (нет поправок и кандидатов, сигнал none, skills помогли) apply переносит в processed без
# решения модели. 0 — как раньше: такие кейсы идут в пачку.
AUTO_ROUTINE = os.environ.get("LEARN_CURATOR_AUTO_ROUTINE", "1") != "0"
HELD_SHOWN = 10  # удержанных уроков в выводе prepare
ROUTINE_REASON = "routine: нет знания — без решения модели"

DECISIONS = {"NO_CHANGE", "UPDATE_ROUTING", "UPDATE_EXISTING", "CREATE_NEW", "CONFLICT", "REVIEW_REQUIRED", "DEFER"}
MODE_FOR = {"UPDATE_EXISTING": "update", "UPDATE_ROUTING": "routing", "CREATE_NEW": "create"}
CLEANUP_ACTIONS = {"MERGE", "DELETE", "RENAME", "DEPRECATE"}
MOVE_DIRS = ("processed", "conflicts", "quarantine")


# ================================================================ state

def _paths(args) -> Paths:
    return Paths(resolve_workspace(getattr(args, "workspace", None), __file__))


def _state_file(paths: Paths, run_id: str) -> Path:
    return paths.runs / run_id / "state.json"


def load_state(paths: Paths, run_id: str) -> dict[str, Any]:
    if not RUN_ID_RE.match(run_id or ""):
        raise Fail("bad_run_id", f"некорректный run_id '{run_id}'", EXIT_USAGE)
    f = _state_file(paths, run_id)
    if not f.is_file():
        raise Fail("unknown_run", f"прогон {run_id} не найден — начни с prepare", EXIT_BLOCKED)
    return json.loads(f.read_text(encoding="utf-8"))


def save_state(paths: Paths, st: dict[str, Any]) -> None:
    f = _state_file(paths, st["run_id"])
    f.parent.mkdir(parents=True, exist_ok=True)
    atomic_replace(f, json.dumps(st, ensure_ascii=False, indent=1, default=str).encode("utf-8"))


def _require_open(st: dict[str, Any]) -> None:
    if st.get("status") != "prepared":
        raise Fail("run_closed", f"прогон {st['run_id']} в статусе {st.get('status')} — нужен новый prepare", EXIT_BLOCKED)


def _run_staging(paths: Paths, run_id: str) -> Path:
    return paths.curator_staging / run_id


def _cleanup_run_staging(paths: Paths, run_id: str) -> None:
    d = _run_staging(paths, run_id)
    if d.is_dir() and paths.inside(d, paths.curator_staging):
        shutil.rmtree(d, ignore_errors=True)


def _split_ids(raw: str | None) -> list[str]:
    return [x.strip() for x in (raw or "").replace(";", ",").split(",") if x.strip()]


# ================================================================ общие вычисления

def _count_pending(paths: Paths) -> int:
    try:
        return len(list_md(paths.pending))
    except OSError:
        return -1


def _library_size(paths: Paths) -> int:
    try:
        return len(skl.iter_learned(paths)) if paths.learned.is_dir() else 0
    except OSError:
        return -1


def _reports_text(paths: Paths) -> list[tuple[Path, str]]:
    out = []
    if paths.reports.is_dir():
        for p in sorted(paths.reports.glob("*.md")):
            try:
                out.append((p, p.read_text(encoding="utf-8", errors="replace")))
            except OSError:
                pass
    return out


def _last_report(paths: Paths) -> dict[str, Any] | None:
    reps = _reports_text(paths)
    for p, text in reversed(reps):
        m = re.search(r"(?m)^Left in queue:[ \t]*\n?[ \t]*(\d+)", text)
        if m:
            return {"path": paths.rel(p), "left_in_queue": int(m.group(1))}
    return None


def _stale_conflicts(paths: Paths, today: date, reports: list[tuple[Path, str]]) -> dict[str, Any]:
    items = []
    for p in walk_md(paths.conflicts):
        m = re.search(r"(\d{4}-\d{2}-\d{2})", p.parent.name)
        try:
            d = date.fromisoformat(m.group(1)) if m else datetime.fromtimestamp(p.stat().st_mtime).date()
        except (ValueError, OSError):
            continue
        age = (today - d).days
        if age > STALE_DAYS:
            meta = cases.read_meta(p) or {}
            cid = meta.get("case_id")
            rep = next((paths.rel(rp) for rp, t in reports if cid and cid in t), None)
            items.append({"path": paths.rel(p), "age_days": age, "topic": meta.get("topic"), "case_id": cid, "report": rep})
    items.sort(key=lambda i: (-i["age_days"], i["path"]))
    over30 = sum(1 for i in items if i["age_days"] > OLD_DAYS)
    return {"older_than_14": len(items), "older_than_30": over30, "put_first": over30 >= 5, "oldest": items[:5]}


def _archive_index(paths: Paths) -> dict[str, list[cases.ArchiveEntry]]:
    idx: dict[str, list[cases.ArchiveEntry]] = defaultdict(list)
    for e in cases.archive_entries(paths, ("processed", "conflicts")):
        if e.case_id:
            idx[e.case_id].append(e)
    return idx


def _case_path(paths: Paths, st: dict[str, Any], cid: str, archive: dict | None = None) -> tuple[Path, str] | None:
    for b in st.get("batch", []):
        if b["case_id"] == cid:
            return paths.ws / b["path"], "batch"
    archive = archive if archive is not None else _archive_index(paths)
    entries = archive.get(cid) or []
    if entries:
        e = sorted(entries, key=lambda e: (e.kind != "processed", e.path))[0]
        return e.path, e.kind
    return None


def _routing_observed(info: cases.CaseInfo, skill: str) -> bool:
    """Промах автоматического подбора: агент получил каталог, skill в нём был, но не активирован. Ручной вызов
    (Activation: requested) делает skill активным и промахом не считается.
    catalog_listed: false — агент не запрашивал каталог: description тут ни при чём, текст это не перекрывает.
    Если в кейсе записан skills_available (след каталога), решает только этот механический критерий: фраза
    «skill X к запросу не относился» в Routing evidence тоже содержит имя skill. Текстовый запасной вариант
    (имя skill в Routing evidence) — только для старых кейсов без skills_available."""
    if info.meta.get("catalog_listed") is False:
        return False
    avail = info.meta.get("skills_available")
    if isinstance(avail, list):
        return skill in avail and skill not in set(info.meta.get("skills_active") or [])
    ev = (info.routing_evidence or "").strip().lower().rstrip(".")
    return bool(ev) and ev not in ("unknown", "none") and skill.lower() in ev


def _named_skills(infos: list[tuple[str, cases.CaseInfo]], names: list[str]) -> set[str]:
    """Skills каталога, которые кейсы называют сами: Possible target кандидатов и Routing evidence."""
    out = set()
    for _cid, info in infos:
        text = " ".join([info.routing_evidence or ""] + [c.get("possible_target") or "" for c in info.candidates])
        out |= {n for n in names if re.search(rf"(?<![\w-]){re.escape(n)}(?![\w-])", text, re.I)}
    return out


def compute_routing_stats(infos: list[tuple[str, cases.CaseInfo]], only: str | None = None,
                          also: set[str] | frozenset[str] = frozenset()) -> dict[str, dict]:
    """Агрегаты по Skill usage. available_not_active считается для skills, активных хотя бы в одном из кейсов
    набора, для also (skills, которые кейсы называют сами) и для --skill: иначе каждый кейс «пропускает» все
    30 skills каталога."""
    active_anywhere = {e["skill"] for _, i in infos for e in i.usage}
    tracked = active_anywhere | set(also) | ({only} if only else set())
    stats: dict[str, dict] = {
        name: {"skill": name, "relevant_cases": 0, "active_auto": 0, "active_requested": 0, "active_unknown": 0,
               "helpful": 0, "insufficient": 0, "unused": 0, "status_unknown": 0, "read_by_command": 0,
               "available_not_active": [], "catalog_not_listed": [], "routing_observable_cases": 0}
        for name in sorted(tracked)
    }
    relevant: dict[str, set] = {name: set() for name in tracked}
    for cid, info in infos:
        active = {e["skill"] for e in info.usage}
        for e in info.usage:
            x = stats[e["skill"]]
            relevant[e["skill"]].add(cid)
            x[{"auto": "active_auto", "requested": "active_requested"}.get(e.get("activation"), "active_unknown")] += 1
            x[{"helpful": "helpful", "insufficient": "insufficient", "unused": "unused"}.get(e.get("status"), "status_unknown")] += 1
        avail = info.meta.get("skills_available")
        read = info.meta.get("skills_read") if isinstance(info.meta.get("skills_read"), list) else []
        for name in tracked:
            if name in read:
                stats[name]["read_by_command"] += 1
            if info.meta.get("catalog_listed") is False:
                if name not in active and (not isinstance(avail, list) or name in avail):
                    stats[name]["catalog_not_listed"].append(cid)
                    relevant[name].add(cid)
            elif isinstance(avail, list) and name in avail and name not in active:
                stats[name]["available_not_active"].append(cid)
                relevant[name].add(cid)
            if info.meta.get("catalog_listed") is not False and (isinstance(avail, list) or _routing_observed(info, name)):
                stats[name]["routing_observable_cases"] += 1
    for name, x in stats.items():
        x["relevant_cases"] = len(relevant[name])
    return {only: stats[only]} if only else stats


def _compact_stats(stats: dict[str, dict]) -> dict[str, dict]:
    """Агрегаты для вывода prepare: по имени skill, без нулевых счётчиков и пустых списков."""
    out = {}
    for name, x in stats.items():
        y = {k: v for k, v in x.items() if k != "skill" and v}
        if name and y:
            out[name] = y
    return out


def _is_routine(info: cases.CaseInfo, skill_names: list[str]) -> bool:
    """Кейс без знания: решать по нему нечего. Условия только механические: секции поправок и кандидатов пусты
    (None. либо кандидаты Type: none), сигнал none (его ставит commit), нет skill со статусом insufficient или
    unused и нет строки Missing skill for topic, каждый прочитанный skill описан в Skill usage, а Routing evidence
    не называет skill каталога, который в обращении не участвовал: возможный промах подбора решает модель."""
    m = info.meta
    corr, cand = info.sections.get("Operator corrections"), info.sections.get("Reusable knowledge candidates")
    if corr is None or cand is None or not cases.is_none(corr) or info.corrections:
        return False
    if any(c.get("type") != cases.CAND_SCOPE_FREE_TYPE for c in info.candidates) or (
            not info.candidates and not cases.is_none(cand)):
        return False
    if m.get("knowledge_signal") != "none" or m.get("skill_missing") is True:
        return False
    if info.missing_topic and not cases.is_none(info.missing_topic):
        return False
    if any(e.get("status") in ("insufficient", "unused") for e in info.usage):
        return False
    active = {e["skill"] for e in info.usage}
    read = m.get("skills_read") if isinstance(m.get("skills_read"), list) else []
    if any(name not in active for name in read):
        return False
    ev = info.routing_evidence or ""
    return not any(re.search(rf"(?<![\w-]){re.escape(n)}(?![\w-])", ev, re.I) for n in skill_names if n not in active)


def _case_view(text: str, case_id: str | None) -> str:
    """Текст кейса для вывода curator: без служебных полей и секций None., с идентификатором перед каждой поправкой."""
    view = cases.curator_view(text)
    return cases.mark_corrections(view, case_id) if case_id else view


# ================================================================ восстановление

def _execute_moves(paths: Paths, st: dict[str, Any]) -> None:
    roots = {"processed": paths.processed, "conflicts": paths.conflicts, "quarantine": paths.quarantine}
    day = st.get("apply_date") or date_str(now())
    for item in st.get("plan", []):
        if item.get("dest") not in MOVE_DIRS or item.get("status") != "planned":
            continue
        src = paths.ws / item["path"]
        dest_dir = roots[item["dest"]] / day
        if not src.exists():
            cand = dest_dir / src.name
            if cand.is_file() and sha256_file(cand) == item.get("sha256"):
                item.update(status="moved", final_path=paths.rel(cand))
            else:
                item.update(status="failed", error="исходник отсутствует, проверенной копии в каталоге назначения нет")
            save_state(paths, st)
            continue
        try:
            status, dest = move_verified(src, dest_dir, expected_sha=item.get("sha256"))
            item.update(status=status, final_path=paths.rel(dest))
            journal(paths, "curator.moved", run_id=st["run_id"], case_id=item.get("case_id"), to=paths.rel(dest))
        except MoveError as e:
            item.update(status="failed", error=e.message)
            journal(paths, "curator.move_failed", run_id=st["run_id"], case_id=item.get("case_id"), error=e.message)
        save_state(paths, st)


def _verify_and_count(paths: Paths, st: dict[str, Any], decisions: dict | None) -> tuple[dict[str, Any], list[str]]:
    errors: list[str] = list(st.get("errors", []))
    for item in st.get("plan", []):
        if item.get("status") in ("moved", "completed_previous"):
            dest = paths.ws / item["final_path"]
            src = paths.ws / item["path"]
            ok = dest.is_file() and sha256_file(dest) == item.get("sha256") and not src.exists()
            if not ok:
                item.update(status="failed", error="проверка после переноса не прошла")
        if item.get("status") == "failed":
            errors.append(f"{item.get('case_id') or item['path']}: перенос не выполнен — {item.get('error')}")
    for c in st.get("commits", []):
        try:
            c["verified"] = sha256_file(paths.ws / c["path"]) == c["new_sha"]
        except OSError:
            c["verified"] = False
        if not c["verified"]:
            errors.append(f"{c['skill']}: содержимое на диске не совпадает с записанным в этом прогоне")
    groups = (decisions or {}).get("groups", []) or []
    done = [i for i in st.get("plan", []) if i.get("status") in ("moved", "completed_previous")]
    counts = {
        "pending_found": st.get("pending_found", 0),
        "processed": sum(1 for i in done if i["dest"] in ("processed", "conflicts")),
        "conflicts": sum(1 for i in done if i["dest"] == "conflicts"),
        "quarantined": sum(1 for i in done if i["dest"] == "quarantine"),
        "blocked": len(st.get("blocked", [])),
        "left": _count_pending(paths),  # все файлы очереди, включая blocked: проблема не прячется из счётчика
        "no_change": sum(1 for g in groups if g.get("decision") == "NO_CHANGE"),
        "review_required": sum(1 for g in groups if g.get("decision") == "REVIEW_REQUIRED"),
        # по коду: решения прогона прежней версии могли сохраниться с русской фразой
        "execution_problems": sum(1 for g in groups if cases.diagnosis_code(g.get("diagnosis")) == "execution_problem"),
        "routing_updates": sum(1 for c in st.get("commits", []) if c["mode"] == "routing" and c.get("verified")),
        "skills_updated": sum(1 for c in st.get("commits", []) if c["mode"] == "update" and c.get("verified")),
        "skills_created": sum(1 for c in st.get("commits", []) if c["mode"] == "create" and c.get("verified")),
        "skipped_modified": len(st.get("refusals", [])),
        "library_size": _library_size(paths),
        # кейсы без знания, перенесённые без решения модели; уроки, оставшиеся в выдаче после прохода
        "routine": sum(1 for i in done if i.get("auto") == "routine"),
        "lessons_probation": (st.get("lessons") or {}).get("probation", 0),
        "lessons_held": (st.get("lessons") or {}).get("held", 0),
        "lessons_closed": (st.get("lessons") or {}).get("closed", 0),
    }
    # коллизии и oversize apply переносит в quarantine; не в плане — прогон закрыт до apply или подготовлен
    # прежней версией (без sha): файл остался в pending
    planned = {i.get("path") for i in st.get("plan", [])}
    for e in st.get("collisions", []):
        if e["path"] not in planned:
            errors.append(f"{e.get('case_id')}: {e['reason']} — оставлен в pending ({e['path']})")
    for e in st.get("oversize", []):
        if e["path"] not in planned:
            errors.append(f"{e.get('case_id')}: {e['size_chars']} символов — не помещается даже в отдельный проход "
                          f"({e['path']}), оставлен в pending")
    return counts, errors


def _write_report(paths: Paths, st: dict[str, Any], decisions: dict | None, stage: str,
                  counts: dict | None = None, errors: list[str] | None = None) -> str:
    if counts is None or errors is None:
        counts, errors = _verify_and_count(paths, st, decisions)
    allow = pii.load_allowlist(paths.pii_allowlist)
    text = curator_report.render(st, decisions, counts, errors, stage)
    text, n = pii.redact_all(text, allow)
    if n:
        text = curator_report.render(
            st, decisions, counts, errors + [f"в текстах решений найдено и замаскировано признаков ПДн: {n}"], stage
        )
        text, _ = pii.redact_all(text, allow)
    data = text.encode("utf-8")
    if st.get("report_path"):
        atomic_replace(paths.ws / st["report_path"], data)
        target = paths.ws / st["report_path"]
    else:
        created = datetime.fromisoformat(st["created_at"])
        target = write_new_unique(paths.reports / f"{file_stamp(created)}.md", data)
        st["report_path"] = paths.rel(target)
    back = target.read_text(encoding="utf-8")
    if f"curator-run: {st['run_id']}" not in back:
        raise Fail("report_verify_failed", "отчёт записан, но не читается корректно", EXIT_ERROR)
    return st["report_path"]


def _load_saved_decisions(paths: Paths, st: dict[str, Any]) -> dict | None:
    f = paths.runs / st["run_id"] / "decisions.json"
    if f.is_file():
        try:
            return json.loads(f.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            return None
    return None


def recover_unfinished(paths: Paths) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not paths.runs.is_dir():
        return out
    for d in sorted(paths.runs.iterdir()):
        sf = d / "state.json"
        if not sf.is_file():
            continue
        try:
            st = json.loads(sf.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as e:
            out.append({"run_id": d.name, "status": "unreadable_state", "error": str(e)})
            continue
        if st.get("status") not in ("prepared", "applying"):
            continue
        try:
            if st["status"] == "applying":
                _execute_moves(paths, st)
                if st.get("lesson_updates") and not st.get("lessons_applied"):
                    _register_lessons(paths, st)  # состояние без отметки о записи реестра: довести один раз
                dec = _load_saved_decisions(paths, st)
                counts, errors = _verify_and_count(paths, st, dec)
                errors.append("прогон был прерван во время apply; переносы завершены при восстановлении")
                _write_report(paths, st, dec, "final", counts, errors)
                st["status"] = "recovered"
            else:
                if st.get("commits"):
                    counts, errors = _verify_and_count(paths, st, None)
                    errors.append("прогон прерван до apply: решения не зафиксированы, кейсы остались в pending")
                    for b in st.get("batch", []):
                        st.setdefault("plan", []).append(
                            {"case_id": b["case_id"], "path": b["path"], "sha256": b["sha256"], "dest": "pending",
                             "status": "kept", "reason": "прогон прерван до apply"}
                        )
                    _write_report(paths, st, None, "aborted", counts, errors)
                st["status"] = "aborted"
            save_state(paths, st)
            _cleanup_run_staging(paths, st["run_id"])
            journal(paths, "curator.recovered", run_id=st["run_id"], status=st["status"])
            out.append({"run_id": st["run_id"], "status": st["status"], "report": st.get("report_path"),
                        "commits": len(st.get("commits", []))})
        except Exception as e:  # noqa: BLE001 — восстановление не должно ронять новый прогон
            out.append({"run_id": st.get("run_id", d.name), "status": "recovery_failed", "error": f"{type(e).__name__}: {e}"})
    return out


# ================================================================ prepare

def _case_block(cid: str, where: str, view: str) -> str:
    return f"===== CASE {cid} | {where} | {len(view)} chars =====\n{view}\n===== END {cid} ====="


def cmd_prepare(args) -> None:
    paths = _paths(args)
    rel_pending = paths.rel(paths.pending)
    if not paths.pending.is_dir():
        raise Fail("queue_unavailable", f"каталог очереди {rel_pending} не найден — это не пустая очередь", EXIT_BLOCKED,
                   result_line=f"Curator failed: pending directory not found at {rel_pending}")
    recovered = recover_unfinished(paths)
    try:
        files = list_md(paths.pending)
    except OSError as e:
        raise Fail("queue_unavailable", f"не удалось прочитать {rel_pending}: {e}", EXIT_ERROR,
                   result_line=f"Curator failed: cannot read {rel_pending}: {e}")
    if not files:
        journal(paths, "curator.empty", result_line="No pending cases.")
        emit({"status": "empty", "recovered_runs": recovered, "result_line": "No pending cases."})

    dt = now()
    run_id = new_run_id(dt)
    max_cases = args.max_cases or MAX_CASES
    budget = args.case_budget or CASE_BUDGET
    allow = pii.load_allowlist(paths.pii_allowlist)
    archive = _archive_index(paths)
    reports = _reports_text(paths)
    prior_runs_text = []
    if paths.runs.is_dir():
        for sf in paths.runs.glob("*/state.json"):
            try:
                prior_runs_text.append(sf.read_text(encoding="utf-8"))
            except OSError:
                pass

    def mentioned(cid: str) -> bool:
        return any(cid in t for _, t in reports) or any(cid in t for t in prior_runs_text)

    files.sort(key=lambda p: (stamp_from_name(p.name) or datetime.max.replace(tzinfo=dt.tzinfo), p.name))
    # invalid, collisions, oversize — apply переносит в quarantine с причиной; blocked (ошибка доступа) остаётся
    # в pending и учитывается в left, отчёте и выводе: застрявший файл не исчезает из счётчиков
    invalid, collisions, oversize, blocked, completed_prev, queue = [], [], [], [], [], []
    for f in files:
        rel = paths.rel(f)
        try:
            data = f.read_bytes()
        except OSError as e:
            blocked.append({"path": rel, "reason": f"не читается: {e}"})
            continue
        sha = sha256_bytes(data)
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as e:
            invalid.append({"path": rel, "case_id": None, "sha256": sha, "kind": "encoding", "reasons": [f"не UTF-8: {e}"]})
            continue
        info = cases.analyze(text, strict=False)
        if info.fatal:
            invalid.append({"path": rel, "case_id": info.case_id, "sha256": sha, "kind": "format", "reasons": info.fatal})
            continue
        blocking = [x for x in cases.pii_scan_case(text, allow, info) if x.severity == "block"]
        if blocking:
            invalid.append({"path": rel, "case_id": info.case_id, "sha256": sha, "kind": "pii",
                            "reasons": [f"{x.rule}, строка {x.line}" for x in blocking[:10]]})
            continue
        cid = info.case_id
        if cid in archive:
            same = [e for e in archive[cid] if sha256_file(e.path) == sha]
            if same and mentioned(cid):
                try:
                    os.unlink(f)
                    completed_prev.append({"case_id": cid, "path": rel, "archive_path": paths.rel(same[0].path)})
                    journal(paths, "curator.completed_previous_move", case_id=cid, path=rel)
                except OSError as e:
                    blocked.append({"path": rel, "case_id": cid,
                                    "reason": f"копия уже в архиве ({paths.rel(same[0].path)}), удалить не удалось: {e}"})
                continue
            reason = ("в архиве идентичная копия, но нет записи о прошлой обработке" if same
                      else "в архиве кейс с тем же case_id и другим содержимым")
            collisions.append({"path": rel, "case_id": cid, "sha256": sha, "reason": reason,
                               "archive": [paths.rel(e.path) for e in archive[cid]]})
            continue
        queue.append((rel, sha, info, text))

    cat = skl.catalog(paths)
    routine: list[dict[str, Any]] = []
    if AUTO_ROUTINE:
        names = [s["name"] for s in cat["skills"]]
        rest = []
        for rel, sha, info, text in queue:
            if _is_routine(info, names):
                routine.append({"path": rel, "case_id": info.case_id, "sha256": sha, "topic": info.meta.get("topic")})
            else:
                rest.append((rel, sha, info, text))
        queue = rest

    batch, texts, used, full = [], [], 0, False
    for rel, sha, info, text in queue:
        if info.size_chars > budget:
            oversize.append({"path": rel, "case_id": info.case_id, "sha256": sha, "size_chars": info.size_chars})
            continue
        if full or len(batch) >= max_cases or used + info.size_chars > budget:
            full = True
            continue
        used += info.size_chars
        m = info.meta
        batch.append({
            "case_id": info.case_id, "path": rel, "sha256": sha, "size_chars": info.size_chars,
            "topic": m.get("topic"), "outcome": m.get("outcome"), "knowledge_signal": m.get("knowledge_signal"),
            "skills_active": m.get("skills_active") or [], "request_ref": m.get("request_ref"),
            "category": m.get("category"), "catalog_listed": m.get("catalog_listed"),
            "skills_read": m.get("skills_read") or [], "lessons_shown": m.get("lessons_shown") or [],
            "strength": info.strength(), "warnings": len(info.warnings),
            # поправки кейса: у каждой при apply должна быть судьба (decisions.json, corrections[])
            "corrections": [{"id": lid, "scope": c.get("scope") or "topic", "condition_by": c.get("condition_by")}
                            for lid, c in zip(info.correction_ids(), info.corrections)],
        })
        texts.append((info, text))

    stale = _stale_conflicts(paths, dt.date(), reports)
    last = _last_report(paths)
    remaining_after = (len(files) - len(batch) - len(completed_prev) - len(invalid) - len(collisions) - len(oversize)
                       - len(routine))
    held_all, held_status = registry.load(paths)
    # первыми — уроки, которые curator ещё не видел или видел давнее всего (offered — прогон последнего показа)
    held = sorted(((lid, e) for lid, e in held_all.items() if e.get("state") == "held"),
                  key=lambda x: (str(x[1].get("offered") or ""), str(x[1].get("since") or ""), x[0]))
    st = {
        "run_id": run_id, "version": VERSION, "created_at": dt.isoformat(), "status": "prepared",
        "limits": {"max_cases": max_cases, "case_budget_chars": budget, "max_history": MAX_HISTORY,
                   "library_limit": LIBRARY_LIMIT},
        "pending_found": len(files) - len(completed_prev),
        "batch": batch, "batch_chars": used, "invalid": invalid, "collisions": collisions, "oversize": oversize,
        "routine": routine,
        "blocked": blocked, "completed_previous": completed_prev, "remaining_after_batch": remaining_after,
        "last_report": last, "catalog_status": cat["status"],
        "catalog": {s["name"]: {"path": s["path"], "sha256": s["sha256"], "size_chars": s["size_chars"],
                                "description": s["description"], "scope": s["scope"]} for s in cat["skills"]},
        "library_size": len(cat["skills"]), "stale": stale, "history_shown": [],
        "staged": {}, "commits": [], "refusals": [], "plan": [], "errors": [], "report_path": None, "result_line": None,
        "lesson_updates": [],
    }
    save_state(paths, st)
    journal(paths, "curator.prepared", run_id=run_id, batch=len(batch), invalid=len(invalid), routine=len(routine))
    try:  # decisions.json модель пишет сюда одной записью; сам файл решений prepare не создаёт
        _run_staging(paths, run_id).mkdir(parents=True, exist_ok=True)
    except OSError:
        pass

    # Тексты кейсов пачки — сразу в ответе (без отдельного show): в пределах бюджета вывода, без секций None.
    # и служебных полей frontmatter. Не поместившиеся — в not_shown, их читает show.
    max_bytes = args.max_bytes or SHOW_MAX_BYTES
    blocks, not_shown, out_used = [], [], 0
    for b, (info, text) in zip(batch, texts):
        view = _case_view(text, b["case_id"])
        size = len(view.encode("utf-8"))
        if out_used + size > max_bytes and blocks:
            not_shown.append(b["case_id"])
            continue
        out_used += size
        blocks.append(_case_block(b["case_id"], "batch", view))
    infos = [(b["case_id"], info) for b, (info, _t) in zip(batch, texts)]
    routing = compute_routing_stats(infos, also=_named_skills(infos, list(st["catalog"])))

    ds = paths.agent_path(_run_staging(paths, run_id) / "decisions.json")
    out: dict[str, Any] = {
        "status": "prepared",
        "run_id": run_id,
        "batch": [{**{k: b[k] for k in ("case_id", "topic", "strength", "size_chars")},
                   **({"corrections": [c["id"] for c in b["corrections"]]} if b["corrections"] else {})}
                  for b in batch],
    }
    if not_shown:
        out["not_shown"] = not_shown
    if routine:  # решений по ним не нужно: apply перенесёт их в processed
        out["routine_to_processed"] = [r["case_id"] for r in routine]
    if held:  # уроки, которым прошлые проходы не нашли места в skill: им можно дать новую судьбу
        out["held_lessons"] = [{"id": lid, "fate": e.get("fate"), "category": e.get("category"),
                                "since": str(e.get("since") or "")[:10], "correction": e.get("correction")}
                               for lid, e in held[:HELD_SHOWN]]
        if len(held) > HELD_SHOWN:
            out["held_lessons_more"] = len(held) - HELD_SHOWN  # остальные придут в следующих проходах
        try:
            registry.mark_offered(paths, [lid for lid, _e in held[:HELD_SHOWN]], run_id)
        except OSError:
            pass  # очередь показа не сдвинулась: в следующем проходе придут те же уроки
    if held_status == "error":
        out["lessons_registry"] = ("реестр уроков не читается: apply отложит повреждённый файл и начнёт реестр "
                                   "заново, уроки из него не показываются")
    if batch:
        out["texts"] = "тексты кейсов пачки — ниже, после JSON; секции None. и поля skills_available, skills_read_sha опущены"
        out["routing"] = _compact_stats(routing)
    out["skills"] = [{"name": s["name"], "scope": s["scope"], "description": s["description"]} for s in cat["skills"]]
    out["library"] = {"size": len(cat["skills"]), "limit": LIBRARY_LIMIT,
                      "general": sum(1 for s in cat["skills"] if s["scope"] == "general"),
                      "general_limit": skl.GENERAL_LIMIT}
    if cat["status"] != "ok":
        out["catalog_status"] = cat["status"]
    if cat["errors"]:
        out["catalog_errors"] = cat["errors"]
    quarantine = ([{"case_id": i.get("case_id"), "path": i["path"], "kind": i["kind"], "reason": "; ".join(i["reasons"])[:200]}
                   for i in invalid]
                  + [{"case_id": i["case_id"], "path": i["path"], "kind": "collision", "reason": i["reason"]}
                     for i in collisions]
                  + [{"case_id": i["case_id"], "path": i["path"], "kind": "oversize",
                      "reason": f"{i['size_chars']} символов > бюджета пачки {budget}"} for i in oversize])
    if quarantine:
        out["invalid_to_quarantine"] = quarantine
    if blocked:
        out["blocked_in_pending"] = blocked
    if completed_prev:
        out["completed_previous_moves"] = completed_prev
    if recovered:
        out["recovered_runs"] = recovered
    if stale["older_than_14"]:
        out["stale_conflicts"] = stale
    out["decisions_path"] = ds
    if batch:
        out["next"] = (f"решения и судьба каждой поправки (corrections[]) → {ds}; правка skill: stage → edit → "
                       f"commit-skill; затем apply --run {run_id}"
                       + (f"; невыданные кейсы — show --run {run_id} --cases <ID>" if not_shown else ""))
    else:
        out["next"] = (f"в пачке нет кейсов: сразу python3 workspace/skills/skill-curator/scripts/curator.py apply --run {run_id} "
                       f"(decisions.json не нужен"
                       + ("; он нужен, только если даёшь новую судьбу уроку из held_lessons)" if held else ")"))
    emit(out, tail="\n\n".join(blocks) + "\n" if blocks else None)


# ================================================================ show / search / routing-stats

def cmd_show(args) -> None:
    paths = _paths(args)
    st = load_state(paths, args.run)
    ids = _split_ids(args.cases) or [b["case_id"] for b in st["batch"]]
    if not ids:  # пустая пачка — штатный маршрут, а не ошибка входа: код 2 значил бы «исправь и повтори»
        sys.stdout.write("===== BATCH EMPTY =====\nВ пачке нет кейсов: файлы очереди уходят в карантин или остаются в "
                         "pending (см. prepare). Решения не нужны — сразу "
                         f"python3 workspace/skills/skill-curator/scripts/curator.py apply --run {st['run_id']}\n")
        raise SystemExit(0)
    batch_ids = {b["case_id"] for b in st["batch"]}
    archive = _archive_index(paths) if any(i not in batch_ids for i in ids) else {}
    shown_hist = list(st.get("history_shown", []))
    budget = args.max_bytes or SHOW_MAX_BYTES
    used = 0
    blocks, not_shown = [], []
    for cid in ids:
        found = _case_path(paths, st, cid, archive)
        if not found:
            not_shown.append(f"{cid} (не найден в пачке и архиве)")
            continue
        p, where = found
        if where != "batch" and cid not in shown_hist and len(shown_hist) >= st["limits"]["max_history"]:
            not_shown.append(f"{cid} (лимит исторических кейсов {st['limits']['max_history']} за прогон)")
            continue
        try:
            view = _case_view(read_text(p), cid)
        except (OSError, UnicodeDecodeError) as e:
            not_shown.append(f"{cid} (ошибка чтения: {e})")
            continue
        size = len(view.encode("utf-8"))
        if used + size > budget and blocks:
            not_shown.append(f"{cid} (не поместился в вывод — запроси отдельно)")
            continue
        used += size
        if where != "batch" and cid not in shown_hist:
            shown_hist.append(cid)
        blocks.append(_case_block(cid, where, view))
    st["history_shown"] = shown_hist
    save_state(paths, st)
    sys.stdout.write("\n\n".join(blocks) + "\n")
    if not_shown:
        sys.stdout.write("\n===== NOT SHOWN =====\n" + "\n".join(f"- {x}" for x in not_shown) + "\n")
    sys.stdout.write(f"\n===== history used: {len(shown_hist)}/{st['limits']['max_history']} =====\n")
    raise SystemExit(0 if blocks else EXIT_INVALID)


def cmd_search(args) -> None:
    paths = _paths(args)
    st = load_state(paths, args.run)
    norm = lambda s: (s or "").lower().replace("ё", "е")  # noqa: E731
    terms = [norm(t) for t in _split_ids(args.terms)]
    topic, skill = norm(args.topic), (args.skill or "").strip()
    if not (terms or topic or skill):
        raise Fail("usage_error", "нужен хотя бы один из --terms, --topic, --skill", EXIT_USAGE)
    batch_ids = {b["case_id"] for b in st["batch"]}
    batch_refs = {b["request_ref"] for b in st["batch"] if b.get("request_ref")}
    results = []
    for e in cases.archive_entries(paths, ("processed", "conflicts")):
        if e.case_id in batch_ids:
            continue
        try:
            text = read_text(e.path)
        except (OSError, UnicodeDecodeError):
            continue
        low = norm(text)
        meta = cases.read_meta(e.path) or {}
        score, matched = 0, []
        if skill:
            lists = [meta.get(k) or [] for k in ("skills_active", "skills_helpful", "skills_insufficient")]
            if any(skill in lst for lst in lists if isinstance(lst, list)) or f"possible target: {skill.lower()}" in low:
                score += 3
                matched.append(f"skill:{skill}")
        if topic and topic in norm(e.topic):
            score += 2
            matched.append("topic")
        for t in terms:
            if t in low:
                score += 1
                matched.append(t)
        if not score:
            continue
        first = next((t for t in terms if t in low), None)
        snippet = ""
        if first:
            i = low.find(first)
            snippet = " ".join(text[max(0, i - 70): i + len(first) + 70].split())
            snippet, _ = pii.redact_all(snippet)
        results.append({
            "case_id": e.case_id, "path": paths.rel(e.path), "dir": e.kind, "date": e.date, "topic": e.topic,
            "request_ref": e.request_ref, "score": score, "matched": matched, "snippet": snippet,
            "size_chars": len(text), "same_request_as_batch": bool(e.request_ref and e.request_ref in batch_refs),
        })
    by_ref: dict[str, dict] = {}
    deduped = []
    for r in sorted(results, key=lambda r: r["date"], reverse=True):
        if r["request_ref"]:
            if r["request_ref"] in by_ref:
                by_ref[r["request_ref"]].setdefault("same_request_cases", []).append(r["case_id"])
                continue
            by_ref[r["request_ref"]] = r
        deduped.append(r)
    deduped.sort(key=lambda r: r["path"])
    deduped.sort(key=lambda r: r["date"] or "", reverse=True)  # свежие подтверждения выше
    deduped.sort(key=lambda r: (r["dir"] != "conflicts", -r["score"]))  # связанные конфликты — первыми
    limit = max(1, min(args.limit or 5, 20))
    emit({
        "status": "ok", "total_matches": len(deduped), "returned": min(limit, len(deduped)),
        "history_used": f"{len(st.get('history_shown', []))}/{st['limits']['max_history']}",
        "results": deduped[:limit],
        "note": "same_request_as_batch=true — то же обращение, что кейс пачки: не независимое подтверждение",
    })


def cmd_routing_stats(args) -> None:
    paths = _paths(args)
    st = load_state(paths, args.run)
    ids = _split_ids(args.cases) or [b["case_id"] for b in st["batch"]]
    batch_ids = {b["case_id"] for b in st["batch"]}
    archive = _archive_index(paths) if any(i not in batch_ids for i in ids) else {}
    infos, missing = [], []
    for cid in ids:
        found = _case_path(paths, st, cid, archive)
        if not found:
            missing.append(cid)
            continue
        try:
            infos.append((cid, cases.analyze(read_text(found[0]), strict=False)))
        except (OSError, UnicodeDecodeError):
            missing.append(cid)
    stats = compute_routing_stats(infos, args.skill)
    per_case = [{"case_id": cid, "skills_active": i.meta.get("skills_active") or [],
                 "skills_available_recorded": isinstance(i.meta.get("skills_available"), list),
                 "catalog_listed": i.meta.get("catalog_listed"), "skills_read": i.meta.get("skills_read") or [],
                 "lessons_shown": i.meta.get("lessons_shown") or [],
                 "routing_evidence": (i.routing_evidence or "")[:200], "missing_skill_for": i.missing_topic}
                for cid, i in infos]
    emit({"status": "ok", "skills": list(stats.values()), "cases": per_case, "not_found": missing,
          "note": "Диагноз ставит модель: available_not_active — кандидаты на промах подбора, если тема совпадает; "
                  "catalog_not_listed — агент не запрашивал каталог (не повод менять description); "
                  "skill прочитан (skills_read) и содержит правило, но оператор поправил то же — execution_problem"})


# ================================================================ stage / commit-skill

def cmd_stage(args) -> None:
    paths = _paths(args)
    st = load_state(paths, args.run)
    _require_open(st)
    if bool(args.skill) == bool(args.new):
        raise Fail("usage_error", "укажи ровно одно: --skill NAME (правка) или --new NAME (создание)", EXIT_USAGE)
    name = (args.skill or args.new).strip()
    mode = "update" if args.skill else "create"
    if args.general and mode != "create":
        raise Fail("usage_error", "--general — только с --new; scope существующего skill не меняется", EXIT_USAGE)
    # имя проверяется до построения пути staging и при правке: у импортированного skill в name может быть «../»
    if not skl.NAME_RE.match(name) or len(name) > skl.NAME_MAX:
        if mode == "update" and skl.find_skill(paths, name):
            raise Fail("bad_skill_name", "у существующего skill недопустимое имя: правка через curator невозможна — "
                       "решение REVIEW_REQUIRED (review_reason=other) с описанием", EXIT_BLOCKED)
        raise Fail("bad_name", f"имя '{name}': a-z, 0-9, одиночные дефисы, до {skl.NAME_MAX} символов", EXIT_INVALID)
    sdir = _run_staging(paths, st["run_id"]) / "skills" / name
    prev = st["staged"].get(name)
    if prev and not args.restage:
        try:
            current = (paths.ws / prev["staging"]).read_bytes().decode("utf-8", errors="replace")
        except OSError:
            current = None
        staging_agent = paths.agent_path(paths.ws / prev["staging"])
        emit({"status": "already_staged", "skill": name, "mode": prev["mode"], "staging": staging_agent,
              "message": "staging-копия уже есть и может содержать твои правки (текущий текст — ниже); "
                         "--restage перезапишет её с диска"},
             tail=_staging_block(name, staging_agent, current) if current is not None else None)
    warnings = []
    if mode == "update":
        src = skl.find_skill(paths, name)
        if not src:
            raise Fail("skill_not_found", f"learned skill '{name}' не найден", EXIT_BLOCKED)
        data = src.read_bytes()
        sdir.mkdir(parents=True, exist_ok=True)
        atomic_replace(sdir / "SKILL.md", data)
        atomic_replace(sdir / ".base.SKILL.md", data)
        base_sha = sha256_bytes(data)
        cat_sha = (st["catalog"].get(name) or {}).get("sha256")
        if cat_sha and cat_sha != base_sha:
            warnings.append("skill изменился после prepare: анализируй эту staging-копию, а не данные prepare")
        for sh in skl.shadowed_skills(paths):
            if sh["name"] == name or sh["learned"] == paths.rel(src):
                warnings.append(f"плоская копия {sh['external']} перекрывает {sh['learned']} в OpenClaw — её нужно удалить")
        st["staged"][name] = {"mode": "update", "source": paths.rel(src), "staging": paths.rel(sdir / "SKILL.md"),
                              "base": paths.rel(sdir / ".base.SKILL.md"), "base_sha": base_sha, "staged_at": now().isoformat()}
        staged_text = data.decode("utf-8", errors="replace")
        # уроки, которые агент ещё видит с пометкой «уже в skill <name>»: если правка меняет или отменяет их
        # правило, урок нужно снять (судьба superseded), иначе агент получит старое правило рядом с новым
        on_probation = [{"id": lid, "correction": e.get("correction")}
                        for lid, e in sorted(registry.load(paths)[0].items())
                        if e.get("state") == "probation" and e.get("skill") == name]
    else:
        if name in st["catalog"] or skl.find_skill(paths, name) or (paths.learned / name).exists():
            raise Fail("skill_exists", f"skill '{name}' уже существует — используй --skill для правки", EXIT_BLOCKED)
        ext = next((x for x in skl.external_skills(paths) if name in (x["name"], x["dir"])), None)
        if ext:
            raise Fail("skill_exists", f"skill '{name}' уже есть вне skills/learned ({ext['path']}) — одноимённый "
                       "learned skill будет перекрыт в OpenClaw", EXIT_BLOCKED)
        # уже записанные в этом прогоне новые skills лежат на диске и входят в _library_size
        pending_new = sum(1 for n, s in st["staged"].items() if s["mode"] == "create" and not s.get("committed") and n != name)
        if _library_size(paths) + pending_new >= LIBRARY_LIMIT:
            raise Fail("library_full", f"достигнут лимит библиотеки {LIBRARY_LIMIT}: CREATE_NEW запрещён — "
                       "решение REVIEW_REQUIRED (review_reason=library_full) с описанием, куда можно вписать процедуру",
                       EXIT_BLOCKED)
        if args.general:
            on_disk = sum(1 for s in skl.catalog(paths)["skills"] if s["scope"] == "general")
            staged_general = sum(1 for n, s in st["staged"].items()
                                 if s.get("general") and not s.get("committed") and n != name)
            if on_disk + staged_general >= skl.GENERAL_LIMIT:
                raise Fail("general_limit", f"общих skills уже {on_disk} из {skl.GENERAL_LIMIT}: они выдаются в каждом "
                           "обращении — добавь правило в подходящий существующий общий skill (stage --skill)",
                           EXIT_BLOCKED)
        sdir.mkdir(parents=True, exist_ok=True)
        skeleton = skl.new_skill_skeleton(name, general=args.general)
        atomic_replace(sdir / "SKILL.md", skeleton.encode("utf-8"))
        st["staged"][name] = {"mode": "create", "staging": paths.rel(sdir / "SKILL.md"), "base": None, "base_sha": None,
                              "general": bool(args.general), "staged_at": now().isoformat()}
        staged_text = skeleton
    save_state(paths, st)
    staging_agent = paths.agent_path(paths.ws / st["staged"][name]["staging"])
    # текст staging-копии — в ответе: отдельное чтение файла перед правкой не нужно
    emit({"status": "staged", "skill": name, "mode": mode, "staging": staging_agent, "size_chars": len(staged_text),
          "warnings": warnings,
          **({"probation_lessons": on_probation} if mode == "update" and on_probation else {}),
          "next": "правь staging-копию точечно (edit) по тексту ниже; все правки skill — в одной копии; затем commit-skill"},
         tail=_staging_block(name, staging_agent, staged_text))


def _staging_block(name: str, rel: str, text: str) -> str:
    """Текст staging-копии как есть, между строками-маркерами (не внутри JSON: правка по нему без экранирования)."""
    end = "" if text.endswith("\n") else "\n"
    return f"===== STAGING {name} | {rel} =====\n{text}{end}===== END {name} =====\n"


def evaluate_evidence(paths: Paths, st: dict[str, Any], ids: list[str], skill: str,
                      scope: str = "topic") -> dict[str, Any]:
    """Порог evidence для правки skill. Ссылка — кейс целиком (cc-…) или его пункт (cc-…#c1 — поправка,
    cc-…#k2 — кандидат): по пункту считается только он, а не самый сильный пункт кейса. Для общего skill (scope
    general) считаются только пункты со Scope: general: сильная тематическая поправка из того же кейса общий
    skill не подтверждает. Независимость слабого evidence — только по разным непустым request_ref: кейс без ref
    независимого подтверждения не добавляет (общая группа «без ref» дала бы известному ref и такой группе два
    ключа для одного обращения)."""
    archive = _archive_index(paths)
    wanted: dict[str, list[tuple[str, int]] | None] = {}  # None — кейс целиком
    for raw in ids:
        cid, kind, n = cases.split_ref(raw)
        if kind is None or n is None:
            wanted[cid] = None
        elif wanted.get(cid, []) is not None:
            wanted.setdefault(cid, []).append((kind, n))  # type: ignore[union-attr]
    per, unknown, notes = [], [], []
    for cid, items in wanted.items():
        found = _case_path(paths, st, cid, archive)
        if not found:
            unknown.append(cid)
            continue
        info = cases.analyze(read_text(found[0]), strict=False)
        if items is None:
            pairs = info.evidence_items()
            weak = info.unconfirmed_corrections()
        else:
            pairs, weak = [], []
            for kind, n in items:
                pair = info.item_evidence(kind, n)
                if pair is None:
                    unknown.append(cases.item_ref(cid, kind, n))
                    continue
                pairs.append(pair)
                if kind == "c" and n in info.unconfirmed_corrections():
                    weak.append(n)
        ref = info.meta.get("request_ref")
        shown = skill in (set(info.meta.get("skills_read") or []) | set(info.meta.get("skills_provided") or []))
        entry = {"case_id": cid, "where": found[1], "strength": cases.strength_of(pairs),
                 "general_strength": cases.strength_of(pairs, "general"), "sources": sorted({s for s, _sc in pairs}),
                 "request_ref": ref if isinstance(ref, str) and ref.strip() else None,
                 "category": info.meta.get("category"), "general_scoped": any(sc == "general" for _s, sc in pairs),
                 "routing_observed": _routing_observed(info, skill)}
        if items is not None:
            entry["items"] = [cases.item_ref(cid, kind, n) for kind, n in items]
        if weak:
            entry["condition_by_agent"] = [cases.item_ref(cid, "c", n) for n in weak]
        if shown:
            entry["skill_was_shown"] = True
        per.append(entry)
    key = "general_strength" if scope == "general" else "strength"
    strong = [p for p in per if p[key] == "strong"]
    counted = [p for p in per if p[key] in ("strong", "observed")]
    with_ref = [p for p in counted if p["request_ref"]]
    refs = {p["request_ref"] for p in with_ref}
    if len(refs) < len(with_ref):
        notes.append("часть evidence относится к одному обращению (одинаковый request_ref) и считается один раз")
    if not strong and len(with_ref) < len(counted):
        notes.append("кейс без request_ref независимого подтверждения не добавляет: независимость не проверить")
    if any(p.get("condition_by_agent") for p in per):
        notes.append("поправка с условием агента (Condition by: agent) считается как observed: действие поручил "
                     "оператор, но когда оно нужно, он не говорил — для правки нужно второе обращение")
    if not strong and any(p.get("skill_was_shown") and p[key] == "observed" for p in per):
        notes.append(f"часть наблюдений сделана, когда skill {skill} уже был у агента: если наблюдение повторяет "
                     "правило из skill, это исполнение правила, а не его новое подтверждение")
    return {"cases": per, "unknown": unknown, "scope": scope, "policy_ok": bool(strong) or len(refs) >= 2,
            "independent_count": len(refs), "strong_count": len(strong),
            "routing_observed": any(p["routing_observed"] for p in per),
            "general_scoped": any(p["general_scoped"] for p in per),
            "categories": sorted({p["category"] for p in per if p["category"]}), "notes": notes}


def cmd_commit_skill(args) -> None:
    paths = _paths(args)
    st = load_state(paths, args.run)
    _require_open(st)
    name, mode = args.skill.strip(), args.mode
    staged = st["staged"].get(name)
    if not staged:
        raise Fail("not_staged", f"skill '{name}' не подготовлен: сначала stage", EXIT_BLOCKED)
    if any(c["skill"] == name for c in st["commits"]):
        raise Fail("already_committed", "одна правка skill за прогон: все изменения объединяются в staging-копии до commit",
                   EXIT_BLOCKED)
    if (mode == "create") != (staged["mode"] == "create"):
        raise Fail("mode_mismatch", f"staging создан в режиме {staged['mode']}, а commit в режиме {mode}", EXIT_USAGE)
    evidence = _split_ids(args.evidence)
    if not evidence:
        raise Fail("usage_error", "--evidence обязателен: ID кейсов, подтверждающих изменение", EXIT_USAGE)
    evidence_cases = list(dict.fromkeys(cases.split_ref(e)[0] for e in evidence))  # кейсы без номеров пунктов
    group_cases = _split_ids(args.cases) or [e for e in evidence_cases if any(b["case_id"] == e for b in st["batch"])]

    staging = paths.ws / staged["staging"]
    text = read_text(staging)
    if mode == "create":
        # тип нового skill задаёт stage (--general): лимит общих skills проверялся там же, а правка metadata
        # в staging-копии обходила бы его
        scope = skl.scope_of(fmlib.split(text).data)
        intent = "general" if staged.get("general") else "topic"
        if scope != intent:
            raise Fail("scope_mismatch",
                       f"stage создал {'общий' if intent == 'general' else 'тематический'} skill, а в staging-копии "
                       f"scope: {scope}. Тип задаёт stage: общий — stage --new NAME --general, тематический — без "
                       'metadata {"aef":{"scope":"general"}}; верни metadata каркаса или сделай stage заново',
                       EXIT_INVALID)
    else:
        scope = (st["catalog"].get(name) or {}).get("scope") or skl.scope_of(
            fmlib.split((paths.ws / staged["base"]).read_text(encoding="utf-8")).data)
    if scope == "general" and mode == "routing":
        raise Fail("routing_not_applicable", "общий skill выдаётся агенту в каждом обращении: description на подбор "
                   "не влияет, routing-правка не нужна", EXIT_INVALID)
    removal_reason = None
    if args.allow_removal is not None:
        removal_reason = " ".join(args.allow_removal.split())
        if not removal_reason:
            raise Fail("usage_error", "--allow-removal: укажи причину удаления строк", EXIT_USAGE)

    ev = evaluate_evidence(paths, st, evidence, name, scope)
    if ev["unknown"]:
        raise Fail("unknown_evidence", "кейсы не найдены ни в пачке, ни в архиве либо в кейсе нет такого пункта "
                   f"evidence: {ev['unknown']}", EXIT_INVALID, evidence=ev)
    if not ev["policy_ok"]:
        msg = ("для общего skill считаются только пункты со Scope: general: нужен такой пункт с operator_explicit/"
               "validated_result или два observed из разных обращений (разные request_ref). Частное правило — "
               "в тематический skill" if scope == "general" else
               "нужен кейс с operator_explicit/validated_result или два observed из разных обращений (разные "
               "request_ref); inferred не считается. Вероятное решение: NO_CHANGE + needs_more_evidence")
        raise Fail("evidence_policy_not_met", msg, EXIT_INVALID, evidence=ev)
    if mode == "routing" and not ev["routing_observed"]:
        raise Fail("routing_not_observable",
                   "ни один кейс evidence не показывает промах подбора этого skill: skill был в каталоге обращения "
                   "(skills_available), но не активирован; ручной вызов и catalog_listed: false не в счёт — "
                   "description по догадке не меняют", EXIT_INVALID, evidence=ev)
    scope_notes = []
    if scope == "general" and len(ev["categories"]) < 2:
        scope_notes.append("общность подтверждена одной тематикой: допустимо, если оператор сформулировал правило как "
                           "общее; иначе проверь, не частное ли это правило")
    if scope == "topic" and ev["general_scoped"] and not any(
            p["strength"] != "none" and not p["general_scoped"] for p in ev["cases"]):
        scope_notes.append("evidence помечено как общее (Scope: general): возможно, правилу место в общем skill")
    base_text, base_bytes = None, None
    if mode != "create":
        base_bytes = (paths.ws / staged["base"]).read_bytes()
        if sha256_bytes(base_bytes) != staged["base_sha"]:
            raise Fail("base_tampered", "эталонная копия .base.SKILL.md изменена — сделай stage --restage", EXIT_BLOCKED)
        base_text = base_bytes.decode("utf-8")
    allow = pii.load_allowlist(paths.pii_allowlist)
    if removal_reason and any(f.severity == "block" for f in pii.scan(removal_reason, warn=False, allowlist=allow)):
        raise Fail("pii_in_allow_removal", "в --allow-removal найдены признаки ПДн — сформулируй причину без них",
                   EXIT_INVALID)
    if mode in ("update", "create"):
        if not (args.provenance_topic or "").strip():
            raise Fail("usage_error", "--provenance-topic обязателен для update/create (коротко, без ПДн)", EXIT_USAGE)
        if any(f.severity == "block" for f in pii.scan(args.provenance_topic, warn=False, allowlist=allow)):
            raise Fail("pii_in_provenance_topic", "в --provenance-topic найдены признаки ПДн — сформулируй тему без них",
                       EXIT_INVALID)
        text = skl.update_provenance(text, args.provenance_topic, evidence_cases[:3], date_str(now()))

    # Автозамены нет: плейсхолдер вместо «значения» может исказить правило («Пароль: никогда…»), а skill сразу
    # публикуется. Блокирующая находка — код 2 с маской; staging не меняется, формулировку исправляет модель.
    errors, warnings, info = skl.validate(text, mode=mode, name=name, base_text=base_text, allowlist=allow)
    findings = info.get("pii", [])
    blocking = [f for f in findings if f.severity == "block"]
    # Переписывание skill проверяется до записи: второй commit того же skill в прогоне запрещён, поэтому
    # предупреждение после записи ничего бы не дало. Исчезнувшие строки базы попадают в отчёт всегда: доля —
    # только сигнал риска, а одно удалённое «не» почти не меняет размер.
    removed, base_lines = skl.removed_lines(base_text, text) if mode == "update" and base_text is not None else ([], 0)
    over = bool(base_lines) and len(removed) * 100 > MAX_REMOVED_PCT * base_lines and removal_reason is None
    if over:
        errors = errors + [f"из тела skill исчезло {len(removed)} из {base_lines} строк базы — больше {MAX_REMOVED_PCT} % "
                           "(removed_lines): верни строки, которые evidence не опровергает; удаление, подтверждённое "
                           "evidence, повтори с --allow-removal \"<причина>\""]
    if errors or blocking:
        emit({"status": "removal_requires_reason" if over and len(errors) == 1 and not blocking else "invalid",
              "message": "staging-копия не прошла проверку: исправь и повтори commit-skill",
              "staging": paths.agent_path(staging), "errors": errors,
              "pii_blocking": pii.describe(blocking, text, mask_with=findings), "warnings": warnings,
              **({"removed_lines": removed} if over else {})}, EXIT_INVALID)

    # Проставляем флаги скрытия от нативного <available_skills> после проверки строк staging (чтобы номера строк в
    # ошибках выше совпадали со staging один в один).
    text = skl.ensure_openclaw_hidden(text)
    new_bytes = text.encode("utf-8")
    new_sha = sha256_bytes(new_bytes)
    dt = now()
    backup_rel = None
    if mode == "create":
        target = paths.learned / name / "SKILL.md"
        if target.exists():
            raise Fail("skill_exists", f"{paths.rel(target)} уже существует", EXIT_BLOCKED)
        if _library_size(paths) >= LIBRARY_LIMIT:  # созданные в этом прогоне уже на диске
            raise Fail("library_full", f"достигнут лимит библиотеки {LIBRARY_LIMIT}", EXIT_BLOCKED)
        general_now = sum(1 for s in skl.catalog(paths)["skills"] if s["scope"] == "general")
        if scope == "general" and general_now >= skl.GENERAL_LIMIT:  # лимит — по диску непосредственно перед созданием
            raise Fail("general_limit", f"общих skills уже {general_now} из {skl.GENERAL_LIMIT}: они выдаются в каждом "
                       "обращении — добавь правило в подходящий существующий общий skill (stage --skill)", EXIT_BLOCKED)
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            write_exclusive(target, new_bytes)
        except OSError as e:
            raise Fail("write_failed", f"не удалось создать skill: {e}", EXIT_ERROR)
    else:
        target = paths.ws / staged["source"]

        def refuse() -> None:
            st["refusals"].append({"skill": name, "reason": "modified_during_run", "cases": group_cases, "ts": dt.isoformat()})
            save_state(paths, st)
            journal(paths, "curator.refused_modified", run_id=st["run_id"], skill=name)
            emit({"status": "modified_during_run", "skill": name,
                  "message": "файл изменился после stage: правка не записана. Решение группы: REVIEW_REQUIRED "
                             "с incomplete_reason=modified_during_run (кейсы останутся в pending)"}, EXIT_BLOCKED)

        try:
            if sha256_file(target) != staged["base_sha"]:
                refuse()
        except OSError as e:
            raise Fail("read_failed", f"не удалось прочитать {paths.rel(target)}: {e}", EXIT_ERROR)
        try:
            bpath = write_new_unique(paths.backups / date_str(dt) / name / f"{dt:%H-%M-%S}_SKILL.md", base_bytes or b"")
            if sha256_file(bpath) != staged["base_sha"]:
                raise OSError("backup не совпал с исходником")
        except OSError as e:
            st["errors"].append(f"{name}: backup не создан ({e}) — skill не изменён")
            save_state(paths, st)
            raise Fail("backup_failed", f"backup не создан, skill не изменён: {e}", EXIT_ERROR)
        backup_rel = paths.rel(bpath)
        if sha256_file(target) != staged["base_sha"]:  # повторная сверка непосредственно перед записью
            refuse()
        try:
            atomic_replace(target, new_bytes)
        except OSError as e:
            raise Fail("write_failed", f"не удалось записать skill: {e}", EXIT_ERROR, backup=backup_rel)

    try:
        back = target.read_bytes()
    except OSError as e:
        raise Fail("verify_failed", f"skill записан, но не читается: {e}", EXIT_ERROR, backup=backup_rel)
    if sha256_bytes(back) != new_sha:
        st["errors"].append(f"{name}: после записи файл не совпал с подготовленным (изменён извне?); backup {backup_rel}")
        save_state(paths, st)
        raise Fail("verify_failed", "после записи содержимое не совпало с подготовленным; восстановление не выполнялось, "
                   "т.к. файл изменён извне", EXIT_ERROR, backup=backup_rel)

    commit = {"skill": name, "mode": mode, "path": paths.rel(target), "backup": backup_rel,
              "base_sha": staged.get("base_sha"), "new_sha": new_sha, "evidence": evidence,
              "evidence_cases": evidence_cases, "cases": group_cases,
              "provenance_topic": args.provenance_topic, "old_description": info.get("old_description"),
              "new_description": info.get("description"), "description_changed": info.get("description_changed", mode != "update"),
              "removed_lines": removed, "base_lines": base_lines, "removal_reason": removal_reason,
              "ts": dt.isoformat()}
    st["commits"].append(commit)
    staged["committed"] = True
    save_state(paths, st)
    journal(paths, "curator.committed", run_id=st["run_id"], skill=name, mode=mode, backup=backup_rel)
    emit({"status": "committed", "skill": name, "mode": mode, "path": commit["path"], "backup": backup_rel,
          "description_changed": commit["description_changed"],
          "scope": scope, "warnings": warnings, "evidence_notes": ev["notes"] + scope_notes,
          # исчезнувшие строки базы видны и ниже порога: отчёт перечислит их
          **({"removed_lines": removed} if removed else {})})


# ================================================================ apply

def validate_decisions(dec: Any, st: dict[str, Any], paths: Paths) -> tuple[list[dict], list[str], list[str]]:
    errs: list[str] = []
    notes: list[str] = []
    if not isinstance(dec, dict) or not isinstance(dec.get("groups"), list):
        return [], ["decisions.json: нужен объект с массивом groups"], notes
    batch_ids = {b["case_id"] for b in st["batch"]}
    excluded = {i.get("case_id") for i in st.get("invalid", []) + st.get("collisions", []) + st.get("oversize", [])
                + st.get("blocked", []) + st.get("routine", [])} - {None}
    commits = {c["skill"]: c for c in st.get("commits", [])}
    refused = {r["skill"] for r in st.get("refusals", [])}
    archive = None
    covered: set[str] = set()
    groups = []
    for n, g in enumerate(dec["groups"]):
        w = f"groups[{n}]"
        if not isinstance(g, dict):
            errs.append(f"{w}: не объект")
            continue
        d = g.get("decision")
        if d not in DECISIONS:
            errs.append(f"{w}: decision '{d}' не из {sorted(DECISIONS)}")
        if not str(g.get("topic", "")).strip():
            errs.append(f"{w}: пустой topic")
        if not str(g.get("reason", "")).strip():
            errs.append(f"{w}: пустой reason")
        cs = g.get("cases")
        ev_raw = g.get("evidence")
        archive_only = cs == [] and isinstance(ev_raw, list) and bool(ev_raw)
        if not isinstance(cs, list) or not all(isinstance(c, str) for c in cs) or (not cs and not archive_only):
            errs.append(f"{w}: cases — непустой массив ID кейсов пачки (пустой — только у группы с evidence из "
                        "архива: правка по удержанному уроку)")
            cs = []
        for c in cs:
            if c in excluded:
                errs.append(f"{w}: кейс {c} исключён из пачки при приёмке — решения по нему не принимаются")
            elif c not in batch_ids:
                errs.append(f"{w}: кейс {c} не из пачки (архивные ID — только в evidence)")
        covered |= set(cs)
        ev = g.get("evidence", [])
        if not isinstance(ev, list) or not all(isinstance(e, str) for e in ev):
            errs.append(f"{w}: evidence — массив ID")
            ev = []
        for e in ev:
            ecid = cases.split_ref(e)[0]  # evidence может называть пункт кейса: cc-…#c1
            if ecid not in batch_ids:
                archive = archive if archive is not None else _archive_index(paths)
                if ecid not in archive:
                    errs.append(f"{w}: evidence {e} не найден ни в пачке, ни в архиве")
        gg = dict(g)
        gg["cases"] = cs  # проверенный список: дальше группы читаются без повторной проверки типов
        if g.get("diagnosis") is not None:
            code = cases.diagnosis_code(g.get("diagnosis"))
            if code is None:
                errs.append(f"{w}: diagnosis '{g.get('diagnosis')}' не из {list(cases.DIAGNOSES)}")
            else:
                gg["diagnosis"] = code  # прежняя русская фраза → код: в runs/ и счётчиках только коды
        if d in MODE_FOR and not str(g.get("skill", "")).strip():
            errs.append(f"{w}: для {d} нужен skill")
        if d == "CONFLICT":
            cf = g.get("conflict")
            keys = ("existing_rule", "new_evidence", "why_unresolved", "expert_question")
            if not isinstance(cf, dict) or not all(str(cf.get(k, "")).strip() for k in keys):
                errs.append(f"{w}: для CONFLICT нужен объект conflict с полями {list(keys)}")
        if d == "REVIEW_REQUIRED" and not str(g.get("review_reason", "")).strip():
            errs.append(f"{w}: для REVIEW_REQUIRED нужен review_reason")
        if d == "DEFER" and not str(g.get("incomplete_reason", "")).strip():
            errs.append(f"{w}: для DEFER нужен incomplete_reason")
        nme = g.get("needs_more_evidence")
        if nme is not None and not (isinstance(nme, dict) and all(
                str(nme.get(k, "")).strip() for k in ("potential_rule", "current_evidence", "what_would_confirm"))):
            errs.append(f"{w}: needs_more_evidence — объект с potential_rule, current_evidence, what_would_confirm")
        if d in MODE_FOR and g.get("skill"):
            c = commits.get(g["skill"])
            if not c or c["mode"] != MODE_FOR[d]:
                if g["skill"] in refused or g.get("incomplete_reason"):
                    gg["incomplete_reason"] = g.get("incomplete_reason") or "modified_during_run"
                    notes.append(f"{w}: правка {g['skill']} не записана — кейсы группы остаются в pending")
                else:
                    have = f" (есть commit в режиме {c['mode']})" if c else ""
                    errs.append(f"{w}: {d} для '{g['skill']}', но commit-skill в режиме {MODE_FOR[d]} не выполнен{have}")
        groups.append(gg)
    missing = sorted(batch_ids - covered)
    if missing:
        errs.append(f"нет решения для кейсов пачки: {missing} (для отложенных — decision DEFER с incomplete_reason)")
    for c in st.get("commits", []):
        if not any(g.get("skill") == c["skill"] and MODE_FOR.get(g.get("decision")) == c["mode"] for g in groups):
            errs.append(f"commit {c['skill']} ({c['mode']}) не отражён ни в одной группе decisions.json")
    for i, c in enumerate(dec.get("cleanup") or []):
        if not isinstance(c, dict) or c.get("action") not in CLEANUP_ACTIONS or not c.get("targets"):
            errs.append(f"cleanup[{i}]: action из {sorted(CLEANUP_ACTIONS)} и непустые targets")
    if dec.get("errors") is not None and not isinstance(dec.get("errors"), list):
        errs.append("errors — массив строк")
    return groups, errs, notes


def validate_fates(dec: Any, st: dict[str, Any], groups: list[dict], paths: Paths
                   ) -> tuple[list[dict[str, Any]], list[str], list[str]]:
    """Судьба каждой поправки оператора (decisions.json, corrections[]): (судьбы, ошибки, примечания).
    Кейс уходит из очереди — и его поправки перестают показываться как свежие уроки, поэтому у каждой должна
    быть судьба: carried — внесена в skill этим прогоном (commit-skill update/create с этим кейсом в evidence);
    covered — правило уже есть в skill; one_off — разовое поручение, не правило; superseded — правило заменено
    более поздней поправкой; needs_evidence — подтверждений мало; no_room — разместить не удалось (лимит
    библиотеки, защищённое знание); conflict — кейс в группе CONFLICT.
    Судьбу можно дать и уроку из реестра: удержанному (held_lessons в ответе prepare) — любую, кроме conflict;
    уроку на испытательном сроке (probation_lessons в ответе stage) — только снять его: superseded или one_off."""
    errs: list[str] = []
    notes: list[str] = []
    raw = dec.get("corrections") if isinstance(dec, dict) else None
    if raw is None:
        raw = []
    if not isinstance(raw, list):
        return [], ["corrections — массив объектов {id, fate, skill, reason}"], notes

    def ids(g: dict) -> list[str]:
        cs = g.get("cases")
        return [c for c in cs if isinstance(c, str)] if isinstance(cs, list) else []

    staying = {c for g in groups if g.get("incomplete_reason") or g.get("decision") == "DEFER" for c in ids(g)}
    in_conflict = {c for g in groups if g.get("decision") == "CONFLICT" for c in ids(g)}
    batch_corr = {c["id"]: (b["case_id"], n, c) for b in st.get("batch", [])
                  for n, c in enumerate(b.get("corrections") or [], 1)}
    kept, _status = registry.load(paths)
    commits = {c["skill"]: c for c in st.get("commits", [])}
    seen: dict[str, dict[str, Any]] = {}
    named: set[str] = set()  # поправки, которые модель назвала: ошибка в записи — не «нет судьбы»
    for n, f in enumerate(raw):
        w = f"corrections[{n}]"
        if not isinstance(f, dict):
            errs.append(f"{w}: не объект")
            continue
        lid, fate = f.get("id"), f.get("fate")
        if not isinstance(lid, str) or (lid not in batch_corr and lid not in kept):
            errs.append(f"{w}: id '{lid}' — не поправка кейса пачки (batch[].corrections) и не урок из реестра "
                        "(held_lessons в ответе prepare, probation_lessons в ответе stage)")
            continue
        if lid in named:
            errs.append(f"{w}: поправка {lid} указана дважды")
            continue
        named.add(lid)
        if fate not in registry.FATES:
            errs.append(f"{w}: fate '{fate}' не из {list(registry.FATES)}")
            continue
        in_batch = lid in batch_corr
        case_id, num, corr = batch_corr[lid] if in_batch else (kept[lid]["case_id"], None, kept[lid])
        skill, reason = str(f.get("skill") or "").strip(), " ".join(str(f.get("reason") or "").split())
        ok = True
        if not in_batch and kept[lid]["state"] == "probation" and fate not in registry.CLOSING_FATES:
            errs.append(f"{w}: урок {lid} уже на испытательном сроке (правило в skill '{kept[lid].get('skill')}'): ему "
                        f"можно только снять показ — {' | '.join(registry.CLOSING_FATES)} с reason")
            ok = False
        elif fate in registry.SKILL_FATES:
            c = commits.get(skill)
            if not skill:
                errs.append(f"{w}: для {fate} нужен skill — где теперь лежит правило")
                ok = False
            elif fate == "carried":
                if not c or c.get("mode") not in ("update", "create"):
                    errs.append(f"{w}: carried — правило внесено в skill этим прогоном, а commit-skill '{skill}' в "
                                "режиме update или create не выполнен; правило уже было в skill — covered")
                    ok = False
                elif case_id not in {cases.split_ref(e)[0] for e in c.get("evidence", [])}:
                    errs.append(f"{w}: carried в '{skill}', но кейс {case_id} не входит в evidence этого commit-skill: "
                                "правка его не учитывала; правило уже есть в skill — covered")
                    ok = False
                elif corr.get("condition_by") == "agent" and len({cases.split_ref(e)[0] for e in c.get("evidence", [])}) < 2:
                    notes.append(f"{lid}: поправка с условием агента (Condition by: agent) внесена в '{skill}' по "
                                 "одному кейсу — условие оператор не подтверждал")
            elif not c and not skl.find_skill(paths, skill):
                errs.append(f"{w}: skill '{skill}' не найден")
                ok = False
        elif fate in registry.REASON_FATES and not reason:
            errs.append(f"{w}: для {fate} нужен reason")
            ok = False
        elif fate == "conflict":
            if not in_batch:
                errs.append(f"{w}: conflict для урока из реестра не применяется, кейс уже в архиве — carried, covered, "
                            "one_off или superseded")
                ok = False
            elif case_id not in in_conflict:
                errs.append(f"{w}: conflict — только для поправки кейса из группы с решением CONFLICT")
                ok = False
        if ok:
            seen[lid] = {"id": lid, "fate": fate, **({"skill": skill} if fate in registry.SKILL_FATES else {}),
                         **({"reason": reason} if reason else {}), "case_id": case_id,
                         **({"n": num} if num else {})}
    missing = [lid for lid, (cid, _n, _c) in batch_corr.items() if cid not in staying and lid not in named]
    if missing:
        errs.append(f"нет судьбы для поправок: {missing} — добавь в corrections[] для каждой {{id, fate}}: carried | "
                    "covered (со skill), one_off | superseded | no_room (с reason), needs_evidence, conflict. Без "
                    "судьбы урок исчез бы из выдачи молча")
    for lid in [x for x in seen if x in batch_corr and batch_corr[x][0] in staying]:
        notes.append(f"corrections: {lid} — кейс остаётся в pending, судьба не применяется")
        del seen[lid]
    return list(seen.values()), errs, notes


def _lesson_updates(fates: list[dict[str, Any]], infos: dict[str, cases.CaseInfo], paths: Paths) -> list[dict[str, Any]]:
    """Судьбы поправок с текстом урока: текст снимается с кейса сейчас, до переноса (для урока из реестра —
    из реестра), чтобы запись не зависела от того, где кейс окажется в архиве."""
    kept, _status = registry.load(paths)
    out = []
    for f in fates:
        cid, n = f["case_id"], f.get("n")
        info = infos.get(cid) if n else None
        if info is not None and n <= len(info.corrections):
            c = info.corrections[n - 1]
            snap = {"category": info.meta.get("category"), "topic": info.meta.get("topic"),
                    "scope": c.get("scope") or "topic", "correction": " ".join((c.get("correction") or "").split()),
                    "was_wrong": " ".join((c.get("was_wrong") or "").split()), "condition_by": c.get("condition_by")}
        elif f["id"] in kept:
            snap = {k: kept[f["id"]].get(k) for k in registry.TEXT_KEYS}
        else:
            continue
        out.append({**f, **snap})
    return out


def _register_lessons(paths: Paths, st: dict[str, Any]) -> None:
    """Судьбы поправок → реестр уроков, до переноса кейсов: урок ни в какой момент не остаётся ни в очереди, ни
    в реестре. Пока кейс лежит в pending, запись реестра не показывается (trace.fresh_lessons), поэтому сбой
    переноса не даёт ни потери, ни повтора. Бросает OSError, если реестр записать нельзя."""
    updates = st.get("lesson_updates") or []
    if not updates:  # судеб нет — реестр не трогаем: проход без поправок не должен зависеть от его состояния
        st["lessons"], st["lessons_applied"] = {"probation": 0, "held": 0, "closed": 0}, True
        return
    note = registry.preflight(paths)
    if note and note not in st.setdefault("errors", []):
        st["errors"].append(note)
    st["lessons"] = registry.apply_updates(paths, updates, st["run_id"], now().isoformat())
    st["lessons_applied"] = True
    journal(paths, "curator.lessons", run_id=st["run_id"], **st["lessons"])


def _decisions_pii(dec: Any, allow: list[str]) -> list[dict]:
    """Блокирующие находки ПДн во всех строках решений (значения и ключи, включая поля вне схемы), с маской."""
    out: list[dict] = []

    def walk(v: Any, where: str) -> None:
        if isinstance(v, str):
            found = pii.scan(v, warn=False, allowlist=allow)
            out.extend({"field": where or "<root>", **d} for d in pii.describe(found, v))
        elif isinstance(v, dict):
            for k, x in v.items():
                walk(str(k), f"{where}.<key>" if where else "<key>")
                walk(x, f"{where}.{k}" if where else str(k))
        elif isinstance(v, list):
            for i, x in enumerate(v):
                walk(x, f"{where}[{i}]")

    walk(dec, "")
    return out


def cmd_apply(args) -> None:
    paths = _paths(args)
    st = load_state(paths, args.run)
    if st.get("status") in ("finalized", "recovered"):
        emit({"status": "already_finalized", "report": st.get("report_path"), "result_line": st.get("result_line")})
    if st.get("status") == "aborted":
        raise Fail("run_closed", "прогон был прерван и закрыт при восстановлении — нужен новый prepare", EXIT_BLOCKED)

    if st["status"] == "prepared":
        staging_dir = _run_staging(paths, st["run_id"])
        dpath = staging_dir / "decisions.json"
        if args.decisions:  # только из staging этого прогона: решения не читаются из произвольного файла
            dpath = paths.resolve_user_path(args.decisions)
            real_dir = os.path.realpath(staging_dir)
            if not (paths.inside(dpath, staging_dir)
                    and os.path.commonpath([real_dir, os.path.realpath(dpath)]) == real_dir):
                raise Fail("bad_decisions_path", f"--decisions: только файл в {paths.agent_path(staging_dir)}/", EXIT_INVALID)
        if dpath.is_file():
            try:
                dec = json.loads(dpath.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError, json.JSONDecodeError) as e:
                raise Fail("decisions_invalid", f"decisions.json не читается как JSON: {e}", EXIT_INVALID)
        elif not st["batch"]:
            dec = {"groups": []}
        else:
            raise Fail("decisions_missing", f"нет файла решений {paths.agent_path(dpath)} "
                       "(схема: python3 workspace/skills/skill-curator/scripts/curator.py schema)", EXIT_BLOCKED)
        groups, errs, notes = validate_decisions(dec, st, paths)
        fates, fate_errs, fate_notes = validate_fates(dec, st, groups, paths)  # вместе с группами: один повтор apply
        errs, notes = errs + fate_errs, notes + fate_notes
        # decisions.json сохраняется в learning/runs/ как есть: ПДн проверяются до сохранения, как в отчёте
        leaks = _decisions_pii(dec, pii.load_allowlist(paths.pii_allowlist))
        if errs or leaks:
            emit({"status": "invalid", "message": "decisions.json не прошёл проверку: исправь и повтори apply",
                  "errors": errs + ([f"признаки ПДн в {len(leaks)} местах — см. pii_blocking, замени ролью или убери"]
                                    if leaks else []),
                  "pii_blocking": leaks}, EXIT_INVALID)
        dec = {**dec, "groups": groups, "corrections": fates}

        infos = {}
        for b in st["batch"]:
            try:
                infos[b["case_id"]] = cases.analyze(read_text(paths.ws / b["path"]), strict=False)
            except (OSError, UnicodeDecodeError):
                pass
        for g in groups:
            if g.get("diagnosis"):
                sk = g.get("skill")
                sel = [(c, infos[c]) for c in g["cases"] if c in infos]
                g["_stats"] = compute_routing_stats(sel, sk).get(sk, {}) if sk else {}

        plan = []
        by_case: dict[str, list[dict]] = defaultdict(list)
        for g in groups:
            for c in g["cases"]:
                by_case[c].append(g)
        for b in st["batch"]:
            gs = by_case[b["case_id"]]
            incomplete = [g for g in gs if g.get("incomplete_reason") or g.get("decision") == "DEFER"]
            if incomplete:
                dest, reason = "pending", "; ".join(str(g.get("incomplete_reason")) for g in incomplete)
            elif any(g.get("decision") == "CONFLICT" for g in gs):
                dest, reason = "conflicts", None
            else:
                dest, reason = "processed", None
            plan.append({"case_id": b["case_id"], "path": b["path"], "sha256": b["sha256"], "dest": dest,
                         "status": "kept" if dest == "pending" else "planned", "reason": reason})
        for i in st.get("routine", []):  # кейсы без знания: в processed без решения модели
            plan.append({"case_id": i.get("case_id"), "path": i["path"], "sha256": i["sha256"], "dest": "processed",
                         "status": "planned", "reason": ROUTINE_REASON, "auto": "routine"})
        for i in st.get("invalid", []):
            if i.get("sha256"):
                plan.append({"case_id": i.get("case_id"), "path": i["path"], "sha256": i["sha256"], "dest": "quarantine",
                             "status": "planned", "reason": f"{i['kind']}: {'; '.join(i['reasons'])[:200]}"})
            else:
                st["errors"].append(f"{i['path']}: не читается ({'; '.join(i['reasons'])}) — оставлен в pending")
        # коллизии и oversize в pending застряли бы навсегда: каждый следующий проход видел бы left > 0 без
        # прогресса. Файл уходит в quarantine целиком, причина — в отчёте. Без sha (prepare прежней версии) —
        # остаётся в pending, как раньше.
        budget = st.get("limits", {}).get("case_budget_chars")
        for kind, items in (("collision", st.get("collisions", [])), ("oversize", st.get("oversize", []))):
            for i in items:
                if not i.get("sha256"):
                    continue
                reason = (f"collision: {i['reason']}; в архиве: {', '.join(i.get('archive', [])[:2])}"
                          if kind == "collision" else f"oversize: {i['size_chars']} символов > бюджета пачки {budget}")
                plan.append({"case_id": i.get("case_id"), "path": i["path"], "sha256": i["sha256"], "dest": "quarantine",
                             "status": "planned", "reason": reason[:300]})
        st["errors"] += [str(e) for e in (dec.get("errors") or [])] + notes
        st["lesson_updates"] = _lesson_updates(fates, infos, paths)
        st["plan"] = plan
        st["apply_date"] = date_str(now())
        rundir = paths.runs / st["run_id"]
        atomic_replace(rundir / "decisions.json", json.dumps(dec, ensure_ascii=False, indent=1, default=str).encode("utf-8"))
        try:
            _register_lessons(paths, st)
        except OSError as e:
            # кейсы ещё в очереди, их уроки показываются как свежие: уносить кейсы, не сохранив уроки, нельзя
            st["plan"], st["lesson_updates"] = [], []
            save_state(paths, st)
            raise Fail("lessons_registry_failed", f"реестр уроков не записан ({e}): кейсы не переносились и остались "
                       "в очереди", EXIT_ERROR, result_line=f"Curator failed: lesson registry is not writable ({e})")
        try:
            _write_report(paths, st, dec, "pending_moves")
        except (OSError, Fail) as e:
            msg = getattr(e, "message", str(e))
            st["plan"] = []
            save_state(paths, st)
            raise Fail("report_failed", f"отчёт не записан: {msg}; кейсы не переносились", EXIT_ERROR,
                       result_line=f"Curator failed: report could not be written ({msg})")
        st["status"] = "applying"
        save_state(paths, st)
    else:
        dec = _load_saved_decisions(paths, st) or {"groups": []}

    _execute_moves(paths, st)
    counts, errors = _verify_and_count(paths, st, dec)
    report_rel = _write_report(paths, st, dec, "final", counts, errors)
    left = counts["left"] if counts["left"] >= 0 else "?"
    result = (f"Curator complete: {counts['processed']} processed, {left} left, {counts['skills_updated']} updated, "
              f"{counts['routing_updates']} routing fixes, {counts['skills_created']} created, "
              f"{counts['conflicts']} conflicts. Report: {report_rel}")
    st.update(status="finalized", result_line=result, finalized_at=now().isoformat(), counts=counts)
    save_state(paths, st)
    _cleanup_run_staging(paths, st["run_id"])
    journal(paths, "curator.finalized", run_id=st["run_id"], counts=counts, result_line=result)
    emit({"status": "finalized", "report": report_rel, "counts": counts, "errors": errors,
          **({"blocked": st["blocked"]} if st.get("blocked") else {}), "result_line": result})


# ================================================================ status / schema

def cmd_status(args) -> None:
    paths = _paths(args)
    st = load_state(paths, args.run)
    emit({"status": st.get("status"), "run_id": st["run_id"], "batch": [b["case_id"] for b in st["batch"]],
          "staged": {k: {"mode": v["mode"], "committed": bool(v.get("committed"))} for k, v in st["staged"].items()},
          "commits": [{k: c[k] for k in ("skill", "mode", "path", "backup")} for c in st["commits"]],
          "refusals": st["refusals"], "plan": st.get("plan"), "report": st.get("report_path"),
          "result_line": st.get("result_line")})


# Пример решений — тот же, что в skill-curator/SKILL.md (тест сверяет копию с этим объектом и проверяет его
# validate_decisions): модель пишет decisions.json по примеру, schema нужна только для сверки после кода 2.
SCHEMA = {
    "file": "/workspace/learning/.staging/curator/<run_id>/decisions.json (--decisions PATH — только в этом же каталоге)",
    "groups[]": {
        "topic": "строка, тема группы",
        "decision": sorted(DECISIONS),
        "cases": "ID кейсов ИЗ ПАЧКИ этой группы (каждый кейс пачки — минимум в одной группе)",
        "reason": "обоснование решения",
        "skill": "обязателен для UPDATE_EXISTING / UPDATE_ROUTING / CREATE_NEW (commit-skill уже выполнен)",
        "evidence": "ID подтверждающих кейсов (пачка + архив), необязательно",
        "change": "UPDATE_EXISTING: что изменено",
        "purpose": "CREATE_NEW: назначение нового skill",
        "diagnosis": list(cases.DIAGNOSES),
        "conflict": "CONFLICT: {existing_rule, new_evidence, why_unresolved, expert_question}",
        "needs_more_evidence": "{potential_rule, current_evidence, what_would_confirm} — кейсы уйдут в processed",
        "review_reason": "REVIEW_REQUIRED: library_full | protected_knowledge | modified_during_run | cleanup | other",
        "incomplete_reason": "если задан (или decision=DEFER) — кейсы группы остаются в pending: "
                             "modified_during_run | budget | read_error | backup_error | unclear_previous_move",
    },
    "corrections[]": {
        "id": "идентификатор поправки: batch[].corrections в ответе prepare, строка «[поправка …]» в тексте кейса; "
              "либо id урока из реестра: held_lessons в ответе prepare (любая судьба, кроме conflict), "
              "probation_lessons в ответе stage (только one_off или superseded)",
        "fate": {
            "carried": "внесена в skill этим прогоном: нужен skill; его commit-skill (update | create) называет кейс "
                       "в --evidence. Урок показывается ещё несколько обращений тематики",
            "covered": "правило уже есть в skill: нужен skill. Урок показывается ещё несколько обращений тематики",
            "one_off": "разовое поручение или частный случай клиента, не правило: нужен reason. Урок снимается",
            "superseded": "правило заменено более поздней поправкой оператора или правкой skill: нужен reason. Урок "
                          "снимается",
            "needs_evidence": "подтверждений мало (например, Condition by: agent без второго обращения). Урок остаётся",
            "no_room": "разместить не удалось — лимит библиотеки, защищённое знание: нужен reason. Урок остаётся",
            "conflict": "кейс в группе CONFLICT. Урок снимается: спорное правило агенту не показывают",
        },
        "required": "судьба — для каждой поправки каждого кейса пачки, который уходит из очереди (не DEFER)",
    },
    "cleanup[]": "{action: MERGE|DELETE|RENAME|DEPRECATE, targets: [...], reason, evidence: [...]}",
    "errors[]": "строки ошибок для отчёта",
    "routing": "pending если есть incomplete/DEFER; иначе conflicts если есть CONFLICT; иначе processed",
    "example": {
        "groups": [
            {"topic": "срок перевыпуска карты", "decision": "UPDATE_EXISTING", "skill": "card-reissue",
             "cases": ["cc-20261017-101500-a1b2"], "evidence": ["cc-20261017-101500-a1b2"],
             "reason": "оператор явно поправил срок: skill называл 10 дней", "change": "срок — 5 рабочих дней",
             "diagnosis": "content_problem"},
            {"topic": "недоставка SMS", "decision": "NO_CHANGE", "skill": "sms-delivery",
             "cases": ["cc-20261017-103000-c3d4"], "reason": "одно наблюдение, правило не подтверждено",
             "needs_more_evidence": {"potential_rule": "проверять уведомления до перевыпуска",
                                     "current_evidence": "1 observed", "what_would_confirm": "ещё одно такое обращение"}},
        ],
        "corrections": [
            {"id": "cc-20261017-101500-a1b2#c1", "fate": "carried", "skill": "card-reissue"},
        ],
        "cleanup": [],
        "errors": [],
    },
}


def cmd_schema(args) -> None:
    emit({"status": "ok", "schema": SCHEMA})


# ================================================================ main

def main(argv=None) -> None:
    ap = Parser(prog="curator.py", description="skill-curator: механика прохода")
    ap.add_argument("--workspace", help="корень workspace (по умолчанию — над каталогом skills/)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("prepare")
    p.add_argument("--max-cases", type=int)
    p.add_argument("--case-budget", type=int, help="символов на кейсы пачки")
    p.add_argument("--max-bytes", type=int, help="байт текстов кейсов в выводе (по умолчанию LEARN_CURATOR_SHOW_BYTES)")
    p.set_defaults(fn=cmd_prepare)

    p = sub.add_parser("show")
    p.add_argument("--run", required=True)
    p.add_argument("--cases", help="ID через запятую (по умолчанию — вся пачка)")
    p.add_argument("--max-bytes", type=int)
    p.set_defaults(fn=cmd_show)

    p = sub.add_parser("search")
    p.add_argument("--run", required=True)
    p.add_argument("--terms")
    p.add_argument("--topic")
    p.add_argument("--skill")
    p.add_argument("--limit", type=int, default=5)
    p.set_defaults(fn=cmd_search)

    p = sub.add_parser("routing-stats")
    p.add_argument("--run", required=True)
    p.add_argument("--cases")
    p.add_argument("--skill")
    p.set_defaults(fn=cmd_routing_stats)

    p = sub.add_parser("stage")
    p.add_argument("--run", required=True)
    p.add_argument("--skill")
    p.add_argument("--new")
    p.add_argument("--general", action="store_true", help="с --new: общий skill (metadata.aef.scope: general)")
    p.add_argument("--restage", action="store_true")
    p.set_defaults(fn=cmd_stage)

    p = sub.add_parser("commit-skill")
    p.add_argument("--run", required=True)
    p.add_argument("--skill", required=True)
    p.add_argument("--mode", required=True, choices=["update", "routing", "create"])
    p.add_argument("--evidence", required=True)
    p.add_argument("--cases", help="ID кейсов пачки этой группы (по умолчанию — evidence из пачки)")
    p.add_argument("--provenance-topic")
    p.add_argument("--allow-removal", metavar="REASON",
                   help="update: строки базы исчезли сверх LEARN_CURATOR_MAX_REMOVED_PCT — причина, подтверждённая evidence")
    # прежний флаг: автозамены в commit-skill больше нет, флаг принимается для совместимости и ничего не меняет
    p.add_argument("--no-fix-pii", action="store_true", help=argparse.SUPPRESS)
    p.set_defaults(fn=cmd_commit_skill)

    p = sub.add_parser("apply")
    p.add_argument("--run", required=True)
    p.add_argument("--decisions")
    p.set_defaults(fn=cmd_apply)

    p = sub.add_parser("status")
    p.add_argument("--run", required=True)
    p.set_defaults(fn=cmd_status)

    p = sub.add_parser("schema")
    p.set_defaults(fn=cmd_schema)

    args = ap.parse_args(argv)
    args.fn(args)


if __name__ == "__main__":
    run_cli(main)
