"""Stacked/parameterized decorators, @property + @setter, @classmethod, @staticmethod."""

from __future__ import annotations

from functools import wraps


def trace(tag: str = "default"):
    def decorator(fn):
        @wraps(fn)
        def wrapper(*args, **kwargs):
            return fn(*args, **kwargs)
        return wrapper
    return decorator


class Meter:
    def __init__(self, initial: float = 0.0) -> None:
        self._value = initial

    @property
    def value(self) -> float:
        return self._value

    @value.setter
    def value(self, new_val: float) -> None:
        self._value = max(0.0, new_val)

    @classmethod
    def from_percent(cls, pct: float) -> "Meter":
        return cls(pct / 100.0)

    @staticmethod
    @trace("clamp")
    def clamp(val: float, limit: float = 1.0) -> float:
        if val > limit:
            return limit
        return val
