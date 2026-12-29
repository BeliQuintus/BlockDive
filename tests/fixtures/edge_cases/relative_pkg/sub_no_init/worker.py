"""Plain directory (no __init__.py) worker module."""


def run_background_job(job_id: str) -> str:
    return f"done:{job_id}"
