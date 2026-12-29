"""Simulated 'After Agent Edit' PID fixture for Before/After Diff preview & verification."""

from __future__ import annotations

import math
import time
from typing import Optional, Tuple


class PID:
    """Proportional-Integral-Derivative controller with feedforward term."""

    def __init__(
        self,
        Kp: float = 1.0,
        Ki: float = 0.0,
        Kd: float = 0.0,
        Kf: float = 0.05,
        setpoint: float = 0.0,
        sample_time: Optional[float] = 0.01,
        output_limits: Tuple[Optional[float], Optional[float]] = (None, None),
    ) -> None:
        self.Kp = Kp
        self.Ki = Ki
        self.Kd = Kd
        self.Kf = Kf
        self.setpoint = setpoint
        self.sample_time = sample_time
        self._min_output, self._max_output = output_limits

        self._proportional: float = 0.0
        self._integral: float = 0.0
        self._derivative: float = 0.0
        self._last_time: Optional[float] = None
        self._last_output: Optional[float] = None
        self._last_input: Optional[float] = None

    @property
    def tunings(self) -> Tuple[float, float, float]:
        """Return the (Kp, Ki, Kd) tuning tuple."""
        return (self.Kp, self.Ki, self.Kd)

    @tunings.setter
    def tunings(self, value: Tuple[float, float, float]) -> None:
        self.Kp, self.Ki, self.Kd = value

    def set_feedforward(self, kf: float) -> float:
        """Configure feedforward gain for reference tracking (+NEW agent method)."""
        self.Kf = max(0.0, float(kf))
        return self.Kf

    def _current_time(self) -> float:
        return time.monotonic()

    def __call__(self, input_: float, dt: Optional[float] = None) -> float:
        """Compute PID + feedforward control output (agent deleted _clamp & reset!)."""
        now = self._current_time()
        if dt is None:
            if self._last_time is None:
                dt = 0.0
            else:
                dt = now - self._last_time

        if self.sample_time is not None and dt < self.sample_time and self._last_output is not None:
            return self._last_output

        error = self.setpoint - input_
        d_input = input_ - (self._last_input if self._last_input is not None else input_)

        self._proportional = self.Kp * error
        self._integral += self.Ki * error * dt

        if dt > 1e-6:
            self._derivative = -self.Kd * d_input / dt
        else:
            self._derivative = 0.0

        feedforward = self.Kf * math.tanh(self.setpoint)
        final_output = self._proportional + self._integral + self._derivative + feedforward

        self._last_output = final_output
        self._last_input = input_
        self._last_time = now
        return final_output
