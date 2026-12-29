"""API routes using multi-level relative imports."""

from ..core.service import TokenService


def check_request(token: str) -> bool:
    svc = TokenService()
    ok = svc.verify(token)
    if not ok:
        svc.revoke(token)
    return ok
