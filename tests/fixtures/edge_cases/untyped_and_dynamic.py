"""Untyped functions, typed/inferred instance method resolution, factories, and unresolved dynamic calls."""

from __future__ import annotations

from typing import Optional


class BaseService:
    def audit(self, msg: str) -> str:
        return f"audit:{msg}"


class TokenService(BaseService):
    def issue(self, user: str) -> str:
        return f"tok:{user}"

    def __call__(self, user: str) -> str:
        return self.issue(user)


def make_service() -> TokenService:
    return TokenService()


class Controller:
    def __init__(self, svc: Optional[TokenService] = None) -> None:
        self.svc: TokenService = svc if svc is not None else TokenService()

    def handle(self, user: str, plugin) -> str:
        # Resolved via self.attr annotation + inheritance
        self.svc.audit(user)
        # Resolved via direct constructor
        local_svc = TokenService()
        t1 = local_svc.issue(user)
        # Resolved via 1-hop typed factory return
        factory_svc = make_service()
        t2 = factory_svc.issue(user)
        # Unresolved dynamic call on untyped plugin
        plugin.execute(t1, t2)
        return t2


def untyped_helper(a, b=10):
    return a + b


def run_typed_param(svc: TokenService | None, user: str) -> str:
    if svc is not None:
        return svc(user)
    return untyped_helper(1, 2)
