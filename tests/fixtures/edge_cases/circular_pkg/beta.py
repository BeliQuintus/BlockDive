"""Beta module participating in mutual circular imports with alpha."""

from .alpha import step_alpha


def step_beta(n: int) -> int:
    if n <= 0:
        return 1
    return step_alpha(n - 1) * 2
