"""Core token service."""


class TokenService:
    def verify(self, token: str) -> bool:
        return bool(token)

    def revoke(self, token: str) -> None:
        return None
