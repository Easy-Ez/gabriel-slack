"""A monotonic clock that keeps running while the computer sleeps."""

from __future__ import annotations

import sys
import time


def awake_and_asleep_clock() -> float:
    """Monotonic seconds including system sleep.

    ``time.monotonic()`` stands still during sleep on macOS and Linux, so after a wake-up a dead
    connection would look alive and an expired fast-reconnect ticket valid.
    """
    if sys.platform == "darwin":
        return time.clock_gettime(time.CLOCK_MONOTONIC)
    if sys.platform == "linux":
        return time.clock_gettime(time.CLOCK_BOOTTIME)
    return time.monotonic()
