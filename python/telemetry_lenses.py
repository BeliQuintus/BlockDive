#!/usr/bin/env python3
"""BlockDive v0.4 — Architectural Guardrails & Telemetry Lenses Engine.

Stdlib-only module (Python >= 3.9) providing:
1. Visual "no-go" architectural rules (`.blockdive.rules.json`) evaluated over
   FlowGraph edges with glob matching (`*`, `**`, `?`).
2. Git churn & ownership heatmaps via `git log --numstat` (graceful no-op if
   no git repository is present).
3. Live runtime execution pulse via `sys.setprofile` Python tracing AND
   Chrome Trace Event / Clang `-ftime-trace` JSON import.
4. PR visual diff snapshots (`git diff` across refs into `FlowGraphDiffer`)
   plus standalone self-contained HTML snapshot export.
"""

from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import html
import io
import json
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tarfile
import tempfile
import time
from typing import Any, Dict, List, Optional, Set, Tuple

_THIS_DIR = Path(__file__).resolve().parent
if str(_THIS_DIR) not in sys.path:
    sys.path.insert(0, str(_THIS_DIR))

RULES_FILENAME = ".blockdive.rules.json"
TRACE_FILENAME = ".blockdive.trace.json"


def _now_utc_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _iter_nodes(nodes: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    stack = list(nodes)
    while stack:
        n = stack.pop(0)
        out.append(n)
        kids = n.get("children") or []
        if kids:
            stack = list(kids) + stack
    return out


def _index_nodes(graph: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    return {n["id"]: n for n in _iter_nodes(graph.get("nodes") or [])}


def _glob_to_regex(pattern: str) -> re.Pattern[str]:
    """Compile a POSIX-style glob (`**`, `*`, `?`) into a case-sensitive regex."""
    pat = (pattern or "").replace("\\", "/").strip()
    i = 0
    n = len(pat)
    parts: List[str] = ["^"]
    while i < n:
        c = pat[i]
        if c == "*":
            if i + 1 < n and pat[i + 1] == "*":
                if i + 2 < n and pat[i + 2] == "/":
                    parts.append("(?:.*/)?")
                    i += 3
                else:
                    parts.append(".*")
                    i += 2
            else:
                parts.append("[^/]*")
                i += 1
        elif c == "?":
            parts.append("[^/]")
            i += 1
        else:
            parts.append(re.escape(c))
            i += 1
    parts.append("$")
    return re.compile("".join(parts))


def _node_match_keys(node: Dict[str, Any], repo_root: Optional[Path] = None) -> List[str]:
    """Return candidate strings for matching a node against a guardrail glob pattern."""
    keys: Set[str] = set()
    kind = str(node.get("kind") or "")
    label = str(node.get("label") or "")
    qname = str(node.get("qualifiedName") or "")
    fpath = str(node.get("file") or "").replace("\\", "/")

    if label:
        keys.add(label)
    if qname:
        keys.add(qname)
        keys.add(qname.replace("::", "/"))
    if kind == "library":
        clean_lbl = label.strip("<>")
        keys.add(f"lib:{label}")
        keys.add(f"lib:{clean_lbl}")
        keys.add(clean_lbl)
        return sorted(keys)
    if kind in ("ext_input", "ext_output"):
        return sorted(keys)
    if fpath:
        keys.add(fpath)
        keys.add(Path(fpath).name)
        if repo_root is not None:
            try:
                rel = Path(fpath).resolve().relative_to(repo_root.resolve()).as_posix()
                keys.add(rel)
            except Exception:
                pass
        # Also include normalized suffix paths (e.g. `src/flight_loop.cpp`)
        parts = [p for p in fpath.split("/") if p]
        for k in range(1, min(len(parts), 5) + 1):
            keys.add("/".join(parts[-k:]))
    if kind == "folder" and qname:
        keys.add(qname.rstrip("/") + "/")
        keys.add(qname.rstrip("/"))
    return sorted(keys)


def _node_matches_pattern(
    node: Dict[str, Any],
    pattern: str,
    compiled: re.Pattern[str],
    repo_root: Optional[Path] = None,
) -> bool:
    pat = (pattern or "").replace("\\", "/").strip()
    if not pat:
        return False
    for key in _node_match_keys(node, repo_root):
        if compiled.match(key):
            return True
        if pat.endswith("/") and key.startswith(pat):
            return True
        if not any(ch in pat for ch in "*?") and key.startswith(pat.rstrip("/") + "/"):
            return True
        if "/" in pat and key.endswith("/" + pat.lstrip("/")):
            return True
    return False


# ---------------------------------------------------------------------------
# Guardrails (`.blockdive.rules.json`)
# ---------------------------------------------------------------------------

def load_rules(project_root: Path, rules_path: Optional[Path] = None) -> Dict[str, Any]:
    path = rules_path or (Path(project_root) / RULES_FILENAME)
    if not path.is_file():
        return {"version": "1.0", "rules": []}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {"version": "1.0", "rules": []}
    if not isinstance(data, dict):
        return {"version": "1.0", "rules": []}
    rules = data.get("rules")
    if not isinstance(rules, list):
        rules = []
    return {"version": str(data.get("version") or "1.0"), "rules": rules}


def save_rules(project_root: Path, rules_config: Dict[str, Any], rules_path: Optional[Path] = None) -> Path:
    path = rules_path or (Path(project_root) / RULES_FILENAME)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": str(rules_config.get("version") or "1.0"),
        "rules": list(rules_config.get("rules") or []),
    }
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return path


def evaluate_guardrails(
    graph: Dict[str, Any],
    rules_config: Dict[str, Any],
    repo_root: Optional[Path] = None,
    rules_file: str = RULES_FILENAME,
) -> Dict[str, Any]:
    """Evaluate architectural no-go rules over `graph` in place and return `graph`."""
    node_by_id = _index_nodes(graph)
    raw_rules = rules_config.get("rules") or []
    active_rules: List[Tuple[Dict[str, Any], re.Pattern[str], re.Pattern[str]]] = []
    for r in raw_rules:
        if not isinstance(r, dict):
            continue
        if r.get("enabled") is False:
            continue
        from_pat = str(r.get("from") or "").strip()
        to_pat = str(r.get("to") or "").strip()
        if not from_pat or not to_pat:
            continue
        active_rules.append((r, _glob_to_regex(from_pat), _glob_to_regex(to_pat)))

    # Clear previous violation annotations & diagnostics (idempotent)
    for e in graph.get("edges") or []:
        e.pop("violation", None)
    diags = [d for d in (graph.get("diagnostics") or []) if d.get("code") != "ARCH_RULE_VIOLATION"]

    # Cache match keys including enclosing module/folder ancestor keys
    def _effective_keys_nodes(nid: str) -> List[Dict[str, Any]]:
        chain: List[Dict[str, Any]] = []
        cur: Optional[str] = nid
        while cur is not None and cur in node_by_id:
            n = node_by_id[cur]
            chain.append(n)
            cur = n.get("parentId")
        return chain

    error_count = 0
    warning_count = 0
    violation_count = 0

    for e in graph.get("edges") or []:
        src_chain = _effective_keys_nodes(str(e.get("source") or ""))
        tgt_chain = _effective_keys_nodes(str(e.get("target") or ""))
        if not src_chain or not tgt_chain:
            continue
        matched_rule: Optional[Dict[str, Any]] = None
        for r, from_rx, to_rx in active_rules:
            from_pat = str(r.get("from") or "")
            to_pat = str(r.get("to") or "")
            src_hit = any(_node_matches_pattern(sn, from_pat, from_rx, repo_root) for sn in src_chain)
            if not src_hit:
                continue
            tgt_hit = any(_node_matches_pattern(tn, to_pat, to_rx, repo_root) for tn in tgt_chain)
            if tgt_hit:
                matched_rule = r
                break
        if matched_rule is not None:
            sev = "warning" if str(matched_rule.get("severity") or "error") == "warning" else "error"
            rid = str(matched_rule.get("id") or f"rule-{violation_count + 1}")
            msg = str(
                matched_rule.get("message")
                or f"Forbidden dependency: {matched_rule.get('from')} -> {matched_rule.get('to')}"
            )
            e["violation"] = {
                "ruleId": rid,
                "severity": sev,
                "message": msg,
                "fromPattern": str(matched_rule.get("from") or ""),
                "toPattern": str(matched_rule.get("to") or ""),
            }
            violation_count += 1
            if sev == "warning":
                warning_count += 1
            else:
                error_count += 1
            src_node = src_chain[0]
            diags.append({
                "severity": sev,
                "code": "ARCH_RULE_VIOLATION",
                "message": f"[{rid}] {msg} ({src_node.get('label', '')} -> {tgt_chain[0].get('label', '')})",
                "file": str(src_node.get("file") or ""),
                "line": int(src_node.get("line") or 1),
                "col": int(src_node.get("col") or 0),
            })

    graph["diagnostics"] = diags
    graph["guardrails"] = {
        "ruleCount": len(active_rules),
        "violationCount": violation_count,
        "errorCount": error_count,
        "warningCount": warning_count,
        "rulesFile": rules_file,
    }
    return graph


# ---------------------------------------------------------------------------
# Git churn & ownership heatmap
# ---------------------------------------------------------------------------

def collect_git_telemetry(
    graph: Dict[str, Any],
    repo_root: Path,
    max_commits: int = 200,
) -> Dict[str, Any]:
    """Enrich `graph` nodes with Git churn & ownership telemetry (graceful no-op without git)."""
    root = Path(repo_root).resolve()
    try:
        proc = subprocess.run(
            [
                "git",
                "-C",
                str(root),
                "log",
                "-n",
                str(max(1, int(max_commits))),
                "--numstat",
                "--format=COMMIT|%H|%an|%aI",
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except Exception:
        return graph

    if proc.returncode != 0 or not proc.stdout.strip():
        return graph

    commits_scanned = 0
    file_commits: Dict[str, int] = defaultdict(int)
    file_added: Dict[str, int] = defaultdict(int)
    file_deleted: Dict[str, int] = defaultdict(int)
    file_authors: Dict[str, Counter[str]] = defaultdict(Counter)
    file_last_mod: Dict[str, str] = {}
    global_authors: Counter[str] = Counter()

    cur_author = ""
    cur_date = ""
    seen_in_commit: Set[str] = set()

    for line in proc.stdout.splitlines():
        if line.startswith("COMMIT|"):
            parts = line.split("|", 3)
            if len(parts) >= 4:
                cur_author = parts[2].strip() or "unknown"
                cur_date = parts[3].strip()
                global_authors[cur_author] += 1
                commits_scanned += 1
                seen_in_commit.clear()
            continue
        if not line.strip() or "\t" not in line:
            continue
        cols = line.split("\t", 2)
        if len(cols) != 3:
            continue
        add_s, del_s, rel_f = cols[0].strip(), cols[1].strip(), cols[2].strip().replace("\\", "/")
        if "=>" in rel_f:
            # Handle rename lines like `a/{old => new}.py`
            rel_f = re.sub(r"\{[^}]*=>\s*([^}]+)\}", r"\1", rel_f)
            if "=>" in rel_f:
                rel_f = rel_f.split("=>")[-1].strip()
        add_n = int(add_s) if add_s.isdigit() else 0
        del_n = int(del_s) if del_s.isdigit() else 0
        file_added[rel_f] += add_n
        file_deleted[rel_f] += del_n
        if rel_f not in seen_in_commit:
            seen_in_commit.add(rel_f)
            file_commits[rel_f] += 1
        if cur_author:
            file_authors[rel_f][cur_author] += 1
        if rel_f not in file_last_mod and cur_date:
            file_last_mod[rel_f] = cur_date

    # Compute normalized churn scores (lines changed + commit weight)
    raw_scores: Dict[str, float] = {}
    for rf in file_commits:
        raw_scores[rf] = file_commits[rf] * 20.0 + file_added[rf] + file_deleted[rf]
    max_score = max(raw_scores.values(), default=1.0) or 1.0

    # Resolve git top-level directory for accurate relative matching
    git_top = root
    try:
        top_proc = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "--show-toplevel"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if top_proc.returncode == 0 and top_proc.stdout.strip():
            git_top = Path(top_proc.stdout.strip()).resolve()
    except Exception:
        pass

    matched_files: Set[str] = set()
    for node in _iter_nodes(graph.get("nodes") or []):
        if node.get("kind") in ("library", "ext_input", "ext_output"):
            continue
        nf = str(node.get("file") or "")
        if not nf:
            continue
        try:
            rel_key = Path(nf).resolve().relative_to(git_top).as_posix()
        except Exception:
            rel_key = nf.replace("\\", "/").lstrip("/")

        if node.get("kind") == "folder":
            prefix = rel_key.rstrip("/") + "/"
            matching = [k for k in file_commits if k.startswith(prefix)]
            if not matching:
                continue
            commits = sum(file_commits[k] for k in matching)
            added = sum(file_added[k] for k in matching)
            deleted = sum(file_deleted[k] for k in matching)
            authors: Counter[str] = Counter()
            last_mod = ""
            for k in matching:
                authors.update(file_authors[k])
                if file_last_mod.get(k, "") > last_mod:
                    last_mod = file_last_mod[k]
            score = min(1.0, (commits * 20.0 + added + deleted) / max(max_score, 1.0))
        else:
            if rel_key not in file_commits:
                # Suffix fallback
                alt = next((k for k in file_commits if rel_key.endswith("/" + k) or k.endswith("/" + rel_key)), None)
                if alt is None:
                    continue
                rel_key = alt
            matched_files.add(rel_key)
            commits = file_commits[rel_key]
            added = file_added[rel_key]
            deleted = file_deleted[rel_key]
            authors = file_authors[rel_key]
            last_mod = file_last_mod.get(rel_key, "")
            score = min(1.0, raw_scores[rel_key] / max_score)

        primary_author = authors.most_common(1)[0][0] if authors else ""
        tel = node.setdefault("telemetry", {})
        tel["git"] = {
            "commits": int(commits),
            "linesAdded": int(added),
            "linesDeleted": int(deleted),
            "churnScore": round(float(score), 3),
            "primaryAuthor": primary_author,
            "lastModified": last_mod,
            "authorCount": len(authors),
        }

    ts = graph.setdefault("telemetrySummary", {})
    ts["git"] = {
        "commitsScanned": commits_scanned,
        "filesWithHistory": len(matched_files),
        "topAuthors": [a for a, _ in global_authors.most_common(5)],
    }
    return graph


# ---------------------------------------------------------------------------
# Runtime Execution Pulse (Python sys.setprofile + Chrome Trace / -ftime-trace)
# ---------------------------------------------------------------------------

def run_python_with_trace(
    script_path: Path,
    script_args: Optional[List[str]] = None,
    out_path: Optional[Path] = None,
    cwd: Optional[Path] = None,
) -> Dict[str, Any]:
    """Execute a Python script under `sys.setprofile` and capture BlockDive runtime trace JSON."""
    script_p = Path(script_path).resolve()
    target_cwd = Path(cwd).resolve() if cwd else script_p.parent

    node_hits: Counter[str] = Counter()
    node_total_ms: Dict[str, float] = defaultdict(float)
    edge_hits: Counter[Tuple[str, str]] = Counter()
    call_stack: List[Tuple[str, float]] = []

    def _key_for_frame(frame: Any) -> Optional[str]:
        co = frame.f_code
        fname = str(co.co_filename or "")
        if not fname or fname.startswith("<"):
            return None
        try:
            fpath = Path(fname).resolve().as_posix()
        except Exception:
            fpath = fname.replace("\\", "/")
        return f"{fpath}:{co.co_name}"

    def _profiler(frame: Any, event: str, _arg: Any) -> None:
        if event == "call":
            key = _key_for_frame(frame)
            if key is None:
                call_stack.append(("", time.perf_counter()))
                return
            if call_stack and call_stack[-1][0]:
                edge_hits[(call_stack[-1][0], key)] += 1
            call_stack.append((key, time.perf_counter()))
            node_hits[key] += 1
        elif event == "return":
            if call_stack:
                key, start_t = call_stack.pop()
                if key:
                    node_total_ms[key] += (time.perf_counter() - start_t) * 1000.0

    old_argv = list(sys.argv)
    old_cwd = Path.cwd()
    old_prof = sys.getprofile()
    sys.argv = [str(script_p), *(script_args or [])]
    try:
        import os

        os.chdir(target_cwd)
        sys.setprofile(_profiler)
        runpy.run_path(str(script_p), run_name="__main__")
    except SystemExit:
        pass
    finally:
        sys.setprofile(old_prof)
        sys.argv = old_argv
        try:
            import os

            os.chdir(old_cwd)
        except Exception:
            pass

    functions_list = [
        {
            "key": k,
            "file": k.rsplit(":", 1)[0],
            "name": k.rsplit(":", 1)[1],
            "hitCount": int(cnt),
            "totalMs": round(float(node_total_ms.get(k, 0.0)), 4),
        }
        for k, cnt in node_hits.most_common()
    ]
    edges_list = [
        {
            "from": f_k,
            "to": t_k,
            "count": int(cnt),
        }
        for (f_k, t_k), cnt in edge_hits.most_common()
    ]
    payload: Dict[str, Any] = {
        "version": "1.0",
        "source": "python_setprofile",
        "script": script_p.as_posix(),
        "capturedAt": _now_utc_iso(),
        "functions": functions_list,
        "edges": edges_list,
    }
    if out_path is not None:
        out_p = Path(out_path)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return payload


def parse_trace_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize native BlockDive trace JSON or Chrome Trace / Clang `-ftime-trace` JSON."""
    if not isinstance(payload, dict):
        return {"source": "unknown", "functions": [], "edges": []}
    if isinstance(payload.get("functions"), list):
        return {
            "source": str(payload.get("source") or "blockdive_trace"),
            "functions": list(payload.get("functions") or []),
            "edges": list(payload.get("edges") or []),
        }
    if isinstance(payload.get("traceEvents"), list):
        hits: Counter[str] = Counter()
        dur_ms: Dict[str, float] = defaultdict(float)
        for ev in payload["traceEvents"]:
            if not isinstance(ev, dict):
                continue
            ph = ev.get("ph")
            name = str(ev.get("name") or "").strip()
            if not name:
                continue
            if ph == "X":
                hits[name] += 1
                raw_dur = ev.get("dur")
                if isinstance(raw_dur, (int, float)) and raw_dur >= 0:
                    dur_ms[name] += float(raw_dur) / 1000.0
            elif ph == "B":
                hits[name] += 1
        funcs = [
            {
                "key": name,
                "file": "",
                "name": name,
                "hitCount": int(cnt),
                "totalMs": round(float(dur_ms.get(name, 0.0)), 4),
            }
            for name, cnt in hits.most_common()
        ]
        return {"source": "chrome_trace", "functions": funcs, "edges": []}
    return {"source": "unknown", "functions": [], "edges": []}


def apply_runtime_trace(graph: Dict[str, Any], trace_data: Dict[str, Any]) -> Dict[str, Any]:
    """Apply runtime trace stats onto `graph` nodes and edges in place."""
    norm = parse_trace_payload(trace_data)
    funcs = norm["functions"]
    edge_recs = norm["edges"]
    if not funcs:
        return graph

    nodes = _iter_nodes(graph.get("nodes") or [])
    by_file_name: Dict[Tuple[str, str], List[Dict[str, Any]]] = defaultdict(list)
    by_name: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for n in nodes:
        if n.get("kind") not in ("function", "method"):
            continue
        nf = str(n.get("file") or "").replace("\\", "/")
        lbl = str(n.get("label") or "")
        qname = str(n.get("qualifiedName") or "")
        by_file_name[(nf, lbl)].append(n)
        by_file_name[(Path(nf).name, lbl)].append(n)
        by_name[lbl].append(n)
        if qname:
            by_name[qname].append(n)

    matched_hits: Dict[str, Tuple[int, float]] = {}
    key_to_node_ids: Dict[str, List[str]] = defaultdict(list)

    for fn_rec in funcs:
        key = str(fn_rec.get("key") or "")
        rf = str(fn_rec.get("file") or "").replace("\\", "/")
        name = str(fn_rec.get("name") or "")
        hits = int(fn_rec.get("hitCount") or 0)
        tot_ms = float(fn_rec.get("totalMs") or 0.0)
        if hits <= 0:
            continue
        candidates: List[Dict[str, Any]] = []
        if rf:
            candidates = by_file_name.get((rf, name)) or by_file_name.get((Path(rf).name, name)) or []
        if not candidates and name:
            candidates = by_name.get(name) or []
        for n in candidates:
            nid = n["id"]
            prev_h, prev_ms = matched_hits.get(nid, (0, 0.0))
            matched_hits[nid] = (prev_h + hits, prev_ms + tot_ms)
            if key:
                key_to_node_ids[key].append(nid)

    max_hits = max((v[0] for v in matched_hits.values()), default=1) or 1
    total_calls = sum(v[0] for v in matched_hits.values())

    node_by_id = {n["id"]: n for n in nodes}
    for nid, (hits, tot_ms) in matched_hits.items():
        n = node_by_id[nid]
        tel = n.setdefault("telemetry", {})
        tel["runtime"] = {
            "hitCount": int(hits),
            "totalMs": round(float(tot_ms), 4),
            "avgMs": round(float(tot_ms / hits) if hits > 0 else 0.0, 4),
            "heatScore": round(min(1.0, hits / max_hits), 3),
        }

    # Map edge hit counts
    pair_counts: Counter[Tuple[str, str]] = Counter()
    for er in edge_recs:
        cnt = int(er.get("count") or 0)
        if cnt <= 0:
            continue
        srcs = key_to_node_ids.get(str(er.get("from") or ""), [])
        tgts = key_to_node_ids.get(str(er.get("to") or ""), [])
        for s_id in srcs:
            for t_id in tgts:
                pair_counts[(s_id, t_id)] += cnt

    for e in graph.get("edges") or []:
        c = pair_counts.get((str(e.get("source") or ""), str(e.get("target") or "")), 0)
        if c > 0:
            e["runtimeCount"] = int(c)

    ts = graph.setdefault("telemetrySummary", {})
    ts["runtime"] = {
        "source": str(norm["source"]),
        "totalCalls": int(total_calls),
        "matchedNodes": len(matched_hits),
        "maxHitCount": int(max_hits),
    }
    return graph


# ---------------------------------------------------------------------------
# PR visual diff snapshots
# ---------------------------------------------------------------------------

def _extract_git_ref_to_dir(repo_root: Path, git_ref: str, dest_dir: Path) -> None:
    proc = subprocess.run(
        ["git", "-C", str(repo_root), "archive", "--format=tar", git_ref],
        capture_output=True,
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"git archive failed for ref '{git_ref}': {proc.stderr.decode('utf-8', errors='replace').strip()}")
    with tarfile.open(fileobj=io.BytesIO(proc.stdout), mode="r:*") as tf:
        tf.extractall(path=dest_dir)


def generate_pr_diff(
    repo_root: Path,
    base_ref: str = "HEAD~1",
    head_ref: str = "HEAD",
    target_rel: str = ".",
    strict_contracts: bool = False,
) -> Dict[str, Any]:
    """Generate a FlowGraph structural diff between two git refs."""
    from graph_diff import FlowGraphDiffer

    root = Path(repo_root).resolve()
    with tempfile.TemporaryDirectory(prefix="blockdive_pr_") as tmp:
        tmp_p = Path(tmp)
        before_dir = tmp_p / "before"
        after_dir = tmp_p / "after"
        before_dir.mkdir()
        after_dir.mkdir()
        _extract_git_ref_to_dir(root, base_ref, before_dir)
        _extract_git_ref_to_dir(root, head_ref, after_dir)

        rel_clean = (target_rel or ".").strip().lstrip("/\\")
        b_target = (before_dir / rel_clean).resolve() if rel_clean != "." else before_dir
        a_target = (after_dir / rel_clean).resolve() if rel_clean != "." else after_dir
        if not b_target.exists():
            b_target = before_dir
        if not a_target.exists():
            a_target = after_dir

        differ = FlowGraphDiffer(
            before_file=b_target,
            after_file=a_target,
            before_root=before_dir,
            after_root=after_dir,
            follow_imports=True,
            diff_mode="git",
            strict_contracts=bool(strict_contracts),
        )
        diff_graph = differ.diff()

    diff_graph["prDiffMeta"] = {
        "baseRef": str(base_ref),
        "headRef": str(head_ref),
        "repoRoot": root.as_posix(),
        "generatedAt": _now_utc_iso(),
    }
    rules_cfg = load_rules(root)
    if rules_cfg.get("rules"):
        evaluate_guardrails(diff_graph, rules_cfg, repo_root=root)
    return diff_graph


def export_pr_snapshot_html(diff_graph: Dict[str, Any], out_path: Path) -> Path:
    """Render a self-contained static HTML PR visual diff report."""
    out_p = Path(out_path)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    meta = diff_graph.get("prDiffMeta") or {}
    ds = diff_graph.get("diffSummary") or {}
    gs = diff_graph.get("guardrails") or {}
    nodes = _iter_nodes(diff_graph.get("nodes") or [])

    changed_rows: List[str] = []
    for n in nodes:
        d = n.get("diff") or {}
        st = d.get("status", "unchanged")
        if st == "unchanged":
            continue
        badge_cls = f"badge-{st}"
        breaking = " <span class=\"badge badge-break\">BREAKING</span>" if d.get("isBreakingContract") else ""
        changed_rows.append(
            f"<tr>"
            f"<td><span class=\"badge {html.escape(badge_cls)}\">{html.escape(st.upper())}</span>{breaking}</td>"
            f"<td><code>{html.escape(str(n.get('kind') or ''))}</code></td>"
            f"<td><strong>{html.escape(str(n.get('qualifiedName') or n.get('label') or ''))}</strong></td>"
            f"<td>{html.escape(', '.join(d.get('changedFields') or []))}</td>"
            f"<td><code>{html.escape(str(n.get('file') or ''))}:{int(n.get('line') or 1)}</code></td>"
            f"</tr>"
        )

    viol_rows: List[str] = []
    for e in diff_graph.get("edges") or []:
        v = e.get("violation")
        if not v:
            continue
        viol_rows.append(
            f"<tr>"
            f"<td><span class=\"badge badge-deleted\">{html.escape(str(v.get('severity', 'error')).upper())}</span></td>"
            f"<td><code>{html.escape(str(v.get('ruleId', '')))}</code></td>"
            f"<td>{html.escape(str(v.get('message', '')))}</td>"
            f"<td><code>{html.escape(str(v.get('fromPattern', '')))} &rarr; {html.escape(str(v.get('toPattern', '')))}</code></td>"
            f"</tr>"
        )

    base_ref = html.escape(str(meta.get("baseRef") or "base"))
    head_ref = html.escape(str(meta.get("headRef") or "head"))
    title = f"BlockDive PR Visual Snapshot: {base_ref} &rarr; {head_ref}"
    doc = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>BlockDive PR Snapshot</title>
<style>
  body {{ font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #0f1419; color: #e6edf3; margin: 0; padding: 28px; }}
  h1 {{ margin: 0 0 6px; font-size: 22px; }}
  .sub {{ color: #8b949e; font-size: 13px; margin-bottom: 20px; }}
  .cards {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin-bottom: 24px; }}
  .card {{ background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 14px; }}
  .card .num {{ font-size: 24px; font-weight: 700; }}
  .card .lbl {{ font-size: 12px; color: #8b949e; text-transform: uppercase; letter-spacing: 0.04em; }}
  table {{ width: 100%; border-collapse: collapse; background: #161b22; border: 1px solid #30363d; border-radius: 8px; overflow: hidden; margin-bottom: 24px; }}
  th, td {{ padding: 9px 12px; border-bottom: 1px solid #21262d; text-align: left; font-size: 13px; }}
  th {{ background: #1c2128; color: #8b949e; font-weight: 600; }}
  code {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #c9d1d9; }}
  .badge {{ display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; }}
  .badge-added {{ background: rgba(46,160,67,0.2); color: #3fb950; }}
  .badge-modified {{ background: rgba(210,153,34,0.2); color: #d29922; }}
  .badge-deleted {{ background: rgba(248,81,73,0.2); color: #f85149; }}
  .badge-break {{ background: rgba(248,81,73,0.35); color: #ff7b72; margin-left: 4px; }}
</style>
</head>
<body>
  <h1>{title}</h1>
  <div class="sub">Generated by BlockDive v0.4 &middot; Language: {html.escape(str(diff_graph.get('language', 'unknown')))} &middot; Files: {int((diff_graph.get('summary') or {}).get('totalFiles', 0))}</div>
  <div class="cards">
    <div class="card"><div class="num" style="color:#3fb950">{int(ds.get('addedNodes', 0))}</div><div class="lbl">Added Nodes</div></div>
    <div class="card"><div class="num" style="color:#d29922">{int(ds.get('modifiedNodes', 0))}</div><div class="lbl">Modified Nodes</div></div>
    <div class="card"><div class="num" style="color:#f85149">{int(ds.get('deletedNodes', 0))}</div><div class="lbl">Deleted Ghosts</div></div>
    <div class="card"><div class="num" style="color:#ff7b72">{int(ds.get('breakingContractCount', 0))}</div><div class="lbl">Breaking Contracts</div></div>
    <div class="card"><div class="num" style="color:#f85149">{int(gs.get('violationCount', 0))}</div><div class="lbl">Rule Violations</div></div>
  </div>
  <h2>Structural Changes ({len(changed_rows)})</h2>
  <table>
    <thead><tr><th>Status</th><th>Kind</th><th>Symbol</th><th>Changed Fields</th><th>Location</th></tr></thead>
    <tbody>{''.join(changed_rows) if changed_rows else '<tr><td colspan="5">No structural changes detected.</td></tr>'}</tbody>
  </table>
  <h2>Guardrail Violations ({len(viol_rows)})</h2>
  <table>
    <thead><tr><th>Severity</th><th>Rule</th><th>Message</th><th>Pattern</th></tr></thead>
    <tbody>{''.join(viol_rows) if viol_rows else '<tr><td colspan="4">No guardrail violations detected.</td></tr>'}</tbody>
  </table>
</body>
</html>
"""
    out_p.write_text(doc, encoding="utf-8")
    return out_p


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="telemetry_lenses.py", description="BlockDive v0.4 guardrails & telemetry CLI.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_enrich = sub.add_parser("enrich", help="Enrich a FlowGraph JSON with guardrails, git churn, and/or runtime trace.")
    p_enrich.add_argument("--graph", required=True, help="Path to FlowGraph JSON file (or '-' for stdin).")
    p_enrich.add_argument("--root", required=True, help="Project / repository root directory.")
    p_enrich.add_argument("--rules", default="", help="Optional path to .blockdive.rules.json.")
    p_enrich.add_argument("--git", action="store_true", default=False, help="Collect git churn & ownership telemetry.")
    p_enrich.add_argument("--trace", default="", help="Optional path to runtime trace JSON.")
    p_enrich.add_argument("--out", default="", help="Optional output file path (defaults to stdout).")

    p_trace = sub.add_parser("trace-python", help="Run a Python script with sys.setprofile and write runtime trace JSON.")
    p_trace.add_argument("--script", required=True, help="Path to Python script.")
    p_trace.add_argument("--out", default=TRACE_FILENAME, help="Output trace JSON path.")
    p_trace.add_argument("script_args", nargs="*", help="Arguments passed to script.")

    p_pr = sub.add_parser("pr-diff", help="Generate a FlowGraph diff between two git refs.")
    p_pr.add_argument("--repo", default=".", help="Git repository root.")
    p_pr.add_argument("--base", default="HEAD~1", help="Base git ref.")
    p_pr.add_argument("--head", default="HEAD", help="Head git ref.")
    p_pr.add_argument("--target", default=".", help="Relative file/directory target inside repo.")
    p_pr.add_argument("--strict-contracts", action="store_true", default=False)
    p_pr.add_argument("--html-out", default="", help="Optional path to write standalone HTML PR snapshot.")
    p_pr.add_argument("--out", default="", help="Optional path to write diff JSON (defaults to stdout).")

    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = _parse_args(argv)
    if args.command == "enrich":
        if args.graph == "-":
            graph = json.loads(sys.stdin.read())
        else:
            graph = json.loads(Path(args.graph).read_text(encoding="utf-8"))
        root = Path(args.root).resolve()
        rules_p = Path(args.rules) if args.rules else (root / RULES_FILENAME)
        if rules_p.is_file():
            evaluate_guardrails(graph, load_rules(root, rules_p), repo_root=root, rules_file=rules_p.name)
        if args.git:
            collect_git_telemetry(graph, root)
        if args.trace:
            tp = Path(args.trace)
            if tp.is_file():
                apply_runtime_trace(graph, json.loads(tp.read_text(encoding="utf-8")))
        else:
            auto_t = root / TRACE_FILENAME
            if auto_t.is_file():
                apply_runtime_trace(graph, json.loads(auto_t.read_text(encoding="utf-8")))
        out_text = json.dumps(graph) + "\n"
        if args.out:
            Path(args.out).write_text(out_text, encoding="utf-8")
        else:
            sys.stdout.write(out_text)
        return 0

    if args.command == "trace-python":
        payload = run_python_with_trace(Path(args.script), script_args=args.script_args, out_path=Path(args.out))
        sys.stdout.write(f"Wrote {len(payload['functions'])} traced functions to {args.out}\n")
        return 0

    if args.command == "pr-diff":
        diff_g = generate_pr_diff(
            repo_root=Path(args.repo),
            base_ref=args.base,
            head_ref=args.head,
            target_rel=args.target,
            strict_contracts=bool(args.strict_contracts),
        )
        if args.html_out:
            export_pr_snapshot_html(diff_g, Path(args.html_out))
        out_text = json.dumps(diff_g) + "\n"
        if args.out:
            Path(args.out).write_text(out_text, encoding="utf-8")
        else:
            sys.stdout.write(out_text)
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
