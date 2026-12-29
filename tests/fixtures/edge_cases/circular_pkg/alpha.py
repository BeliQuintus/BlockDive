"""Alpha module participating in mutual circular imports with beta."""

from .beta import step_beta


def step_alpha(n: int) -> int:
    if n <= 0:
        return 0
    return step_beta(n - 1) + 1
