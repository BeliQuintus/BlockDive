"""Offline neural network module fixture importing autograd_engine."""

from __future__ import annotations

import random
from typing import List, Sequence, Union

from autograd_engine import Value


class Module:
    """Base neural network module supporting zero_grad and parameter collection."""

    def zero_grad(self) -> None:
        for param in self.parameters():
            param.grad = 0.0

    def parameters(self) -> List[Value]:
        return []


class Neuron(Module):
    """Single artificial neuron with optional non-linearity."""

    def __init__(self, nin: int, nonlin: bool = True) -> None:
        self.w: List[Value] = [Value(random.uniform(-1.0, 1.0)) for _ in range(nin)]
        self.b: Value = Value(0.0)
        self.nonlin: bool = nonlin

    def __call__(self, x: Sequence[Union[Value, float]]) -> Value:
        act = self.b
        for wi, xi in zip(self.w, x):
            act = act + wi * xi
        if self.nonlin:
            return act.tanh()
        return act

    def parameters(self) -> List[Value]:
        return self.w + [self.b]


class Layer(Module):
    """Dense layer composed of Neuron instances."""

    def __init__(self, nin: int, nout: int, nonlin: bool = True) -> None:
        self.neurons: List[Neuron] = [Neuron(nin, nonlin=nonlin) for _ in range(nout)]

    def __call__(
        self, x: Sequence[Union[Value, float]]
    ) -> Union[Value, List[Value]]:
        outs = [neuron(x) for neuron in self.neurons]
        return outs[0] if len(outs) == 1 else outs

    def parameters(self) -> List[Value]:
        params: List[Value] = []
        for neuron in self.neurons:
            params.extend(neuron.parameters())
        return params


class MLP(Module):
    """Multi-layer perceptron stacked from dense Layers."""

    def __init__(self, nin: int, nouts: Sequence[int]) -> None:
        dims = [nin] + list(nouts)
        self.layers: List[Layer] = [
            Layer(dims[i], dims[i + 1], nonlin=(i != len(nouts) - 1))
            for i in range(len(nouts))
        ]

    def __call__(
        self, x: Sequence[Union[Value, float]]
    ) -> Union[Value, List[Value]]:
        current: Union[Sequence[Union[Value, float]], Value] = x
        for layer in self.layers:
            current = layer(current)  # type: ignore[arg-type]
        return current  # type: ignore[return-value]

    def parameters(self) -> List[Value]:
        params: List[Value] = []
        for layer in self.layers:
            params.extend(layer.parameters())
        return params
