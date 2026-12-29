"""Offline CSV/JSON/LOG -> SQLite ETL pipeline fixture."""

from __future__ import annotations

import argparse
import csv
import json
import logging
import sqlite3
from pathlib import Path
from typing import Any, Dict, List


LOGGER = logging.getLogger("etl_pipeline")


def parse_args(argv: List[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run offline ETL pipeline.")
    parser.add_argument("--csv", type=Path, required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--events-log", type=Path, required=True)
    parser.add_argument("--db", type=Path, required=True)
    parser.add_argument("--summary", type=Path, required=True)
    return parser.parse_args(argv)


def load_sources(
    csv_path: Path, config_path: Path, log_path: Path
) -> tuple[List[Dict[str, str]], Dict[str, Any], List[str]]:
    with open(csv_path, "r", encoding="utf-8", newline="") as csv_fh:
        rows = list(csv.DictReader(csv_fh))

    with open(config_path, "r", encoding="utf-8") as cfg_fh:
        config = json.load(cfg_fh)

    with open(log_path, "r", encoding="utf-8") as log_fh:
        log_lines = [line.strip() for line in log_fh if line.strip()]

    return rows, config, log_lines


def transform_records(
    rows: List[Dict[str, str]],
    config: Dict[str, Any],
    log_lines: List[str],
) -> List[Dict[str, Any]]:
    scale = float(config.get("scale", 1.0))
    transformed: List[Dict[str, Any]] = []
    for idx, row in enumerate(rows):
        try:
            raw_value = float(row.get("amount", "0"))
            category = row.get("category", "unknown").strip().lower()
            transformed.append(
                {
                    "record_id": row.get("id", str(idx)),
                    "category": category,
                    "scaled_amount": raw_value * scale,
                    "log_context": log_lines[idx] if idx < len(log_lines) else "none",
                }
            )
        except (TypeError, ValueError) as exc:
            LOGGER.warning("Skipping malformed row %s: %s", idx, exc)
    return transformed


def write_outputs(
    db_path: Path, summary_path: Path, records: List[Dict[str, Any]]
) -> Dict[str, Any]:
    conn = sqlite3.connect(str(db_path))
    try:
        cursor = conn.cursor()
        cursor.execute(
            "CREATE TABLE IF NOT EXISTS etl_records "
            "(record_id TEXT, category TEXT, scaled_amount REAL)"
        )
        for rec in records:
            cursor.execute(
                "INSERT INTO etl_records (record_id, category, scaled_amount) "
                "VALUES (?, ?, ?)",
                (rec["record_id"], rec["category"], rec["scaled_amount"]),
            )
        conn.commit()
    finally:
        conn.close()

    summary = {
        "record_count": len(records),
        "total_scaled_amount": sum(r["scaled_amount"] for r in records),
    }
    with open(summary_path, "w", encoding="utf-8") as out_fh:
        json.dump(summary, out_fh, indent=2)

    LOGGER.info("Persisted %d records to %s", len(records), db_path)
    print(f"ETL completed: {len(records)} records")
    return summary


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    cli_args = parse_args()
    try:
        raw_rows, cfg_data, raw_logs = load_sources(
            cli_args.csv, cli_args.config, cli_args.events_log
        )
        clean_records = transform_records(raw_rows, cfg_data, raw_logs)
        write_outputs(cli_args.db, cli_args.summary, clean_records)
    except OSError as err:
        LOGGER.error("ETL execution failed: %s", err)
        raise
