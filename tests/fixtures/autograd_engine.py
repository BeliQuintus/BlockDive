"""Offline scalar autograd engine fixture for Code Flow Explorer."""

from __future__ import annotations

import math
from typing import Callable, Iterable, List, Set, Tuple, Union

Numeric = Union["Value", float, int]


class Value:
    """Stores a single scalar value and its reverse-mode gradient."""

    def __init__(
        self,
        data: float,
        _children: Iterable["Value"] = (),
        _op: str = "",
    ) -> None:
        self.data: float = float(data)
        self.grad: float = 0.0
        self._backward: Callable[[], None] = lambda: None
        self._prev: Set["Value"] = set(_children)
        self._op: str = _op

    def __add__(self, other: Numeric) -> "Value":
        other_val = other if isinstance(other, Value) else Value(other)
        out = Value(self.data + other_val.data, (self, other_val), "+")

        def _backward() -> None:
            self.grad += out.grad
            other_val.grad += out.grad

        out._backward = _backward
        return out

    def __radd__(self, other: Numeric) -> "Value":
        return self + other

    def __mul__(self, other: Numeric) -> "Value":
        other_val = other if isinstance(other, Value) else Value(other)
        out = Value(self.data * other_val.data, (self, other_val), "*")

        def _backward() -> None:
            self.grad += other_val.data * out.grad
            other_val.grad += self.data * out.grad

        out._backward = _backward
        return out

    def __rmul__(self, other: Numeric) -> "Value":
        return self * other

    def __neg__(self) -> "Value":
        return self * -1.0

    def __sub__(self, other: Numeric) -> "Value":
        return self + (-other)

    def tanh(self) -> "Value":
        x = self.data
        t = (math.exp(2.0 * x) - 1.0) / (math.exp(2.0 * x) + 1.0)
        out = Value(t, (self,), "tanh")

        def _backward() -> None:
            self.grad += (1.0 - t * t) * out.grad

        out._backward = _backward
        return out

    def relu(self) -> "Value":
        out = Value(0.0 if self.data < 0.0 else self.data, (self,), "ReLU")

        def _backward() -> None:
            self.grad += (1.0 if out.data > 0.0 else 0.0) * out.grad

        out._backward = _backward
        return out

    def backward(self) -> None:
        """Compute reverse-mode gradients over topological order."""
        topo: List[Value] = []
        visited: Set[Value] = set()

        def _build_topo(v: Value) -> None:
            if v not in visited:
                visited.add(v)
                for child in v._prev:
                    _build_topo(child)
                topo.append(v)

        _build_topo(self)
        self.grad = 1.0
        for node in reversed(topo):
            node._backward()

    def __repr__(self) -> str:
        return f"Value(data={self.data}, grad={self.grad})"
