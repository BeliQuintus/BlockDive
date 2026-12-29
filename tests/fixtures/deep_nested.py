"""Deeply nested control-flow fixture (depth >= 7) for Code Flow Explorer."""

from __future__ import annotations

from typing import List


class NestedController:
    """Multi-level controller exercising deep arbitrary-depth AST recursion."""

    def __init__(self, limit: int = 10) -> None:
        self.limit: int = limit
        self.accumulator: int = 0
        self.history: List[int] = []

    def evaluate(self, batches: List[List[int]], threshold: int = 5) -> int:
        """Process batches across 7+ nested levels of control flow."""
        total = 0
        try:  # depth 3: try_block
            for batch in batches:  # depth 4: loop
                if not batch:  # depth 5: decision
                    continue
                elif len(batch) > self.limit:  # depth 5: decision
                    batch = batch[: self.limit]
                else:
                    if sum(batch) >= threshold:  # depth 6: nested if
                        idx = 0
                        while idx < len(batch):  # depth 7: nested while
                            item = batch[idx]
                            if item > 0:  # depth 8: inner decision
                                self.accumulator += item
                                total += item
                                self.history.append(self.accumulator)
                            idx += 1
                            if total > self.limit * 10:
                                return self.accumulator
        except ValueError:
            self.accumulator = 0
            return -1

        self.accumulator += total
        return self.accumulator
