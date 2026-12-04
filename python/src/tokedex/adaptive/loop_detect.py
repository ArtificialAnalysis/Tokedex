"""Detect when an agent is stuck, so the harness can escalate it to a stronger model.

A cheap model looping on the same failing action usually repeats the same
request/result for several turns before any hard error or verifier failure - and
the existing escalation only fires on a failed *command*, so loops that never run a
failing command (re-reading the same file, re-emitting the same answer) slip
through. Catching repetition by fingerprint is far cheaper than a language model judge and
needs no extra model call. This module is pure and stirrup-free so it lives in the
dependency-light core and is unit-tested without the harbor extra.

Two detectors live here:

- ``RepetitionTracker``: the original consecutive-identical-fingerprint streak.
  Wave-1 validation (lunadsflash on Terminal-Bench) showed it misses every loop
  class that is not a verbatim repeat: make-doom-for-mips burned 530 turns whose
  consecutive commands were *never* identical (long heredoc patches re-tried with
  variations), and install-windows wedged its shell so commands were echoed but
  not executed - each echo differs, so the streak reset every turn.
- ``LoopDetector``: the v2 detector built from those captured traces. It layers
  four cheap per-turn signals (see class docstring) and is opt-in via the server
  config; defaults leave the legacy tracker in charge.
"""

from __future__ import annotations

import hashlib
import re
from collections import deque
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from tokedex.adaptive.state import LoopState

_WHITESPACE = re.compile(r"\s+")
_FINGERPRINT_TEXT_CHARS = 500  # enough to tell actions apart; bounds the compared text


def request_fingerprint(tool_name: str | None, text: str | None) -> str:
    """Stable fingerprint of an agent action: the tool it ran plus its (whitespace-
    normalised, truncated) result text. Equal fingerprints across turns mean the
    agent took the same action and got the same result - i.e. made no progress."""
    normalized = _WHITESPACE.sub(" ", text or "").strip()[:_FINGERPRINT_TEXT_CHARS]
    return f"{tool_name or ''}|{normalized}"


@dataclass
class RepetitionTracker:
    """Counts consecutive identical fingerprints and flags escalation past a threshold.

    ``strikes_to_escalate`` is the number of *repeats* (identical fingerprints after
    the first), so the default of 2 fires on the third identical action in a row.
    It stays flagged while the streak continues - a persistent loop keeps the agent
    on the stronger model - and clears the moment a different action breaks it.
    """

    strikes_to_escalate: int = 2
    _last: str | None = field(default=None, repr=False)
    _repeats: int = field(default=0, repr=False)

    def record(self, fingerprint: str) -> bool:
        if fingerprint == self._last:
            self._repeats += 1
        else:
            self._last = fingerprint
            self._repeats = 0
        return self._repeats >= self.strikes_to_escalate

    def export_progress(self) -> tuple[str | None, int]:
        """Return restart-safe tracker progress; policy stays config-owned."""
        return self._last, self._repeats

    def restore_progress(self, last_fingerprint: str | None, repeats: int) -> None:
        """Restore validated persistence values without replaying prior turns."""
        self._last = last_fingerprint
        self._repeats = repeats


# A degenerate response is one where the model is looping on its own text rather
# than acting - a silent failure stirrup does not surface (finish_reason=length is
# already raised as ContextOverflowError upstream; this catches the finish_reason=stop
# case). Thresholds are deliberately strict: better to miss a loop than to escalate a
# long legitimate answer.
_DEGENERATE_MIN_CHARS = 400
_DEGENERATE_MIN_LINES = 12
_DEGENERATE_MAX_DISTINCT_LINE_RATIO = 0.15
_DEGENERATE_TAIL_UNIT_MAX = 80
_DEGENERATE_TAIL_MIN_REPEATS = 6


def _has_repeated_tail(text: str) -> bool:
    """True when the text ends in a short unit repeated back-to-back many times."""
    stripped = text.rstrip()
    for unit_len in range(1, _DEGENERATE_TAIL_UNIT_MAX + 1):
        unit = stripped[-unit_len:]
        if not unit.strip():
            continue
        window = stripped[-unit_len * _DEGENERATE_TAIL_MIN_REPEATS :]
        if (
            len(window) == unit_len * _DEGENERATE_TAIL_MIN_REPEATS
            and window == unit * _DEGENERATE_TAIL_MIN_REPEATS
        ):
            return True
    return False


def is_degenerate_output(text: str) -> bool:
    """True when a response looks like a repetition loop: substantial text dominated
    by a handful of repeated lines, or a short unit repeated at the tail."""
    if len(text) < _DEGENERATE_MIN_CHARS:
        return False
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if (
        len(lines) >= _DEGENERATE_MIN_LINES
        and len(set(lines)) / len(lines) <= _DEGENERATE_MAX_DISTINCT_LINE_RATIO
    ):
        return True
    return _has_repeated_tail(text)


# ---------------------------------------------------------------------------
# v2 detector
# ---------------------------------------------------------------------------

# Numbers and hex constants vary between otherwise-identical retries (incrementing
# addresses/offsets/attempt counters), so the repeat/cycle fingerprints strip them.
# The windowed-recurrence fingerprint deliberately KEEPS them: in a legitimate
# parameter sweep the number IS the progress (feal-linear-cryptanalysis re-runs one
# command dozens of times with a different key each time - and passes).
_NUMBER = re.compile(r"0[xX][0-9a-fA-F]+|\d+")
# Shell/tmux prompt at the end of a terminal screen: the last command completed and
# the shell is accepting input. A wedged screen (command echoed but not executed,
# unterminated heredoc, busy foreground job) does not end with one.
_PROMPT_END = re.compile(r"[$#]\s?$")
_SHINGLE_LEN = 8
_SHINGLE_TEXT_CAP = 20_000  # bounds per-turn shingling cost on huge outputs


def normalized_fingerprint(tool_name: str | None, text: str | None) -> str:
    """`request_fingerprint` with numbers/hex collapsed, so retries that differ only
    in addresses, offsets or counters map to the same action."""
    return request_fingerprint(tool_name, _NUMBER.sub("#", text or ""))


def _shingles(text: str) -> set[str]:
    """Stable BLAKE2 character 8-grams of whitespace-stripped text.

    The pinned source used Python ``hash()``, whose randomized seed made persisted
    loop state change across Worker isolates.  Fixed-size hexadecimal digests retain
    the source set-overlap semantics while remaining stable across runtimes.
    """
    stripped = _WHITESPACE.sub("", text)[:_SHINGLE_TEXT_CAP]
    return {
        hashlib.blake2b(
            stripped[i : i + _SHINGLE_LEN].encode(),
            digest_size=8,
            person=b"aa-adaptive-loop",
        ).hexdigest()
        for i in range(max(1, len(stripped) - _SHINGLE_LEN + 1))
    }


@dataclass
class LoopDetector:
    """Multi-signal loop detector distilled from the wave-1 Terminal-Bench traces.

    Signals, each cheap (per-turn work is linear in the turn's text):

    - repeat: ``repeat_strikes`` consecutive identical number-normalised
      fingerprints (the legacy rule, made robust to incrementing addresses).
    - cycle: the fingerprint sequence settles into an A-B-A-B(-C) cycle of period
      <= ``cycle_max_period`` for ``cycle_strikes`` consecutive turns.
    - recur: the same number-normalised fingerprint occurs ``recur_hits`` times
      within the last ``recur_window`` turns - non-consecutive re-tries of one
      action.
    - prefix: the same number-normalised command *head* (first ``prefix_len``
      chars) occurs ``prefix_hits`` times within the window, with at least two
      distinct tails among the matches. Catches make-doom's thrash: the same
      diagnostics preamble re-run for 100+ turns with a varying tail patch after
      it. Identical whole commands do not count as thrash - they belong to
      repeat/recur, whose novelty gate can tell a search sweep from a loop.
    - stall: the terminal stopped executing. The streak grows on echo-stalls (a
      command was sent but the screen shows only its echo - no new output, no
      prompt: the shell is wedged, an unterminated heredoc or a foreground job
      swallowed the keystrokes), on narration turns (the reply broke the command
      protocol), and on wait polls whose screen shows nothing new; any healthy
      turn resets it. Firing needs ``stall_strikes`` stalled turns of which at
      least ``stall_min_sends`` were echo-stalls/narration: an agent politely
      wait-polling a quiet build types nothing, so it never fires, while one that
      keeps typing into a dead shell does.

    repeat/recur additionally require the turn's result to be mostly already-seen
    text (novelty <= ``action_novelty_max``): an agent re-running one command
    through a parameter sweep sees new output every time and is making progress,
    while a loop sees the same screen again. prefix is deliberately ungated - the
    re-run preamble carries a varied tail whose output differs every time, which
    is exactly what makes the thrash invisible to the whole-command fingerprints.

    ``observe`` returns True when any signal fires; ``reason`` names the signal.
    State is per-conversation; construct one detector per conversation.
    """

    repeat_strikes: int = 2  # repeats after the first, like RepetitionTracker
    cycle_max_period: int = 3
    cycle_strikes: int = 4  # consecutive period-matches, i.e. 2 extra A-B rounds
    recur_window: int = 20
    recur_hits: int = 4  # occurrences within the window (0 disables)
    prefix_len: int = 100
    prefix_hits: int = 4  # occurrences within the window (0 disables)
    stall_strikes: int = 4  # consecutive stalled turns (0 disables)
    stall_min_sends: int = 3  # echo-stalls/narrations required within the streak
    novelty_threshold: float = 0.10  # result shingles unseen vs recent turns
    echo_threshold: float = 0.30  # command shingles present in its result
    action_novelty_max: float = 0.35  # repeat/recur need a mostly-seen result
    novelty_base_turns: int = 4  # recent turns whose text seeds the novelty base

    reason: str | None = field(default=None, init=False)
    _last_norm: str | None = field(default=None, repr=False, init=False)
    _repeats: int = field(default=0, repr=False, init=False)
    _norm_history: deque[str] = field(default_factory=deque[str], repr=False, init=False)
    _recur_history: deque[str] = field(default_factory=deque[str], repr=False, init=False)
    _prefix_history: deque[tuple[str, str]] = field(
        default_factory=deque[tuple[str, str]], repr=False, init=False
    )
    _cycle_period: int = field(default=0, repr=False, init=False)
    _cycle_run: int = field(default=0, repr=False, init=False)
    _stall_streak: int = field(default=0, repr=False, init=False)
    _stall_sends: int = field(default=0, repr=False, init=False)
    _base: deque[set[str]] = field(default_factory=deque[set[str]], repr=False, init=False)

    def observe(
        self,
        tool_name: str | None,
        command: str | None,
        result_text: str | None,
        *,
        wait_signal: bool = False,
        narration: bool = False,
    ) -> bool:
        """Record one turn; True = the conversation looks stuck this turn.

        ``command`` is the previous reply's command (None when it emitted none),
        ``result_text`` the terminal output / tool result the agent now sees.
        ``wait_signal`` marks a wait poll (no command, or unchanged output);
        ``narration`` marks a previous reply that broke the command protocol
        (e.g. prose instead of terminus JSON) - its fallback ``command`` text was
        never executed, so it is excluded from the action fingerprints.
        """
        self.reason = None
        acted = command is not None and not narration
        fp_text = (command if acted else None) or result_text
        norm_fp = normalized_fingerprint(tool_name, fp_text)

        result_sh = _shingles(result_text or "")
        command_sh: set[str] = _shingles(command or "") if acted else set()
        base = set(command_sh)
        for prior in self._base:
            base |= prior
        novelty = len(result_sh - base) / len(result_sh) if result_sh else 0.0
        no_progress = novelty <= self.action_novelty_max

        if norm_fp == self._last_norm:
            self._repeats += 1
        else:
            self._last_norm = norm_fp
            self._repeats = 0
        if self._repeats >= self.repeat_strikes and no_progress:
            self.reason = "repeat"

        if self.reason is None and self._cycle(norm_fp):
            self.reason = "cycle"
        if self.reason is None and acted:
            if (
                no_progress
                and self.recur_hits
                and sum(1 for fp in self._recur_history if fp == norm_fp) >= self.recur_hits - 1
            ):
                self.reason = "recur"
            elif self.prefix_hits:
                prefix = norm_fp[: self.prefix_len]
                matches = [fp for p, fp in self._prefix_history if p == prefix]
                if len(matches) >= self.prefix_hits - 1 and any(fp != norm_fp for fp in matches):
                    self.reason = "prefix"
        if self._stall(command_sh, result_sh, novelty, result_text or "", wait_signal, narration):
            self.reason = self.reason or "stall"

        self._norm_history.append(norm_fp)
        if acted:
            self._recur_history.append(norm_fp)
            self._prefix_history.append((norm_fp[: self.prefix_len], norm_fp))
        self._base.append(command_sh | result_sh)
        window = max(self.recur_window, self.cycle_max_period + 1)
        while len(self._norm_history) > window:
            self._norm_history.popleft()
        while len(self._recur_history) > self.recur_window:
            self._recur_history.popleft()
        while len(self._prefix_history) > self.recur_window:
            self._prefix_history.popleft()
        while len(self._base) > self.novelty_base_turns:
            self._base.popleft()
        return self.reason is not None

    def export_progress(self) -> dict[str, object]:
        """Return stable value state; all shingle entries are deterministic digests."""
        return {
            "reason": self.reason,
            "last_normalized_fingerprint": self._last_norm,
            "repeats": self._repeats,
            "normalized_history": list(self._norm_history),
            "recurrence_history": list(self._recur_history),
            "prefix_history": [
                {"prefix": prefix, "fingerprint": fingerprint}
                for prefix, fingerprint in self._prefix_history
            ],
            "cycle_period": self._cycle_period,
            "cycle_run": self._cycle_run,
            "stall_streak": self._stall_streak,
            "stall_sends": self._stall_sends,
            "novelty_base_shingle_digests": [sorted(values) for values in self._base],
        }

    def restore_progress(self, progress: LoopState) -> None:
        """Restore progress previously returned by :meth:`export_progress`."""
        self.reason = progress.reason
        self._last_norm = progress.last_normalized_fingerprint
        self._repeats = progress.repeats
        self._norm_history = deque(progress.normalized_history)
        self._recur_history = deque(progress.recurrence_history)
        self._prefix_history = deque(
            (value.prefix, value.fingerprint) for value in progress.prefix_history
        )
        self._cycle_period = progress.cycle_period
        self._cycle_run = progress.cycle_run
        self._stall_streak = progress.stall_streak
        self._stall_sends = progress.stall_sends
        self._base = deque(set(values) for values in progress.novelty_base_shingle_digests)

    def _cycle(self, norm_fp: str) -> bool:
        """A-B-A-B detection: consecutive turns whose fingerprint equals the one
        ``period`` turns back (period > 1; plain repeats are the repeat signal)."""
        h = self._norm_history
        matched = 0
        for period in range(2, self.cycle_max_period + 1):
            if len(h) >= period and h[-period] == norm_fp and h[-1] != norm_fp:
                matched = period
                break
        if matched and matched == self._cycle_period:
            self._cycle_run += 1
        else:
            self._cycle_period = matched
            self._cycle_run = 1 if matched else 0
        return self._cycle_run >= self.cycle_strikes

    def _stall(
        self,
        command_sh: set[str],
        result_sh: set[str],
        novelty: float,
        result_text: str,
        wait_signal: bool,
        narration: bool,
    ) -> bool:
        echoed = len(command_sh & result_sh) / len(command_sh) if command_sh else 0.0
        prompt = bool(_PROMPT_END.search(result_text.rstrip()[-4:]))
        echo_stall = (
            bool(command_sh)
            and novelty < self.novelty_threshold
            and echoed >= self.echo_threshold
            and not prompt
        )
        dead_wait = wait_signal and novelty < self.novelty_threshold
        if echo_stall or narration:
            self._stall_streak += 1
            self._stall_sends += 1
        elif dead_wait:
            self._stall_streak += 1
        elif not wait_signal:  # a lively wait poll holds the streak; a healthy turn resets it
            self._stall_streak = 0
            self._stall_sends = 0
        return (
            bool(self.stall_strikes)
            and self._stall_streak >= self.stall_strikes
            and self._stall_sends >= self.stall_min_sends
        )
