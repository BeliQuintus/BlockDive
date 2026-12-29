"""Offline PID feedback-control fixture for Code Flow Explorer."""

from __future__ import annotations

import time
from typing import Optional, Tuple


class PID:
    """Proportional-Integral-Derivative controller with clamping and state memory."""

    def __init__(
        self,
        Kp: float = 1.0,
        Ki: float = 0.0,
        Kd: float = 0.0,
        setpoint: float = 0.0,
        sample_time: Optional[float] = 0.01,
        output_limits: Tuple[Optional[float], Optional[float]] = (None, None),
    ) -> None:
        self.Kp = Kp
        self.Ki = Ki
        self.Kd = Kd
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

    def _clamp(self, value: Optional[float]) -> Optional[float]:
        if value is None:
            return None
        if self._max_output is not None and value > self._max_output:
            return self._max_output
        if self._min_output is not None and value < self._min_output:
            return self._min_output
        return value

    def _current_time(self) -> float:
        return time.monotonic()

    def reset(self) -> None:
        """Reset internal integrator and state history."""
        self._proportional = 0.0
        self._integral = 0.0
        self._derivative = 0.0
        self._last_time = self._current_time()
        self._last_output = None
        self._last_input = None

    def __call__(self, input_: float, dt: Optional[float] = None) -> float:
        """Compute PID control output for input_ and optional dt."""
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
        clamped_integral = self._clamp(self._integral)
        if clamped_integral is not None:
            self._integral = clamped_integral

        if dt > 0.0:
            self._derivative = -self.Kd * d_input / dt
        else:
            self._derivative = 0.0

        raw_output = self._proportional + self._integral + self._derivative
        output = self._clamp(raw_output)
        final_output = output if output is not None else raw_output

        self._last_output = final_output
        self._last_input = input_
        self._last_time = now
        return final_output
