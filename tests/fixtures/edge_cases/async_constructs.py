"""Async/await, async for, async with, and async generator constructs."""

from __future__ import annotations


class AsyncChannel:
    async def __aenter__(self) -> "AsyncChannel":
        return self

    async def __aexit__(self, exc_type, exc, tb) -> None:
        return None

    async def read_chunk(self, idx: int) -> str:
        return f"chunk-{idx}"


async def stream_items(count: int):
    for i in range(count):
        yield i


async def consume_stream(count: int) -> list[str]:
    results: list[str] = []
    async with AsyncChannel() as ch:
        async for idx in stream_items(count):
            chunk = await ch.read_chunk(idx)
            results.append(chunk)
    return results
