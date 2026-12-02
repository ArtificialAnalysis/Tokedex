"""RFC 3492 punycode decoding for one DNS label, shared by the tenant slot grammar.

This is a structural A-label check, not an IDNA profile. It refuses labels no
profile accepts, and leaves content rules to the parser that builds the final
request URL. TypeScript and Rust carry the same code, held to the same shared
vectors (``conformance/vectors/tenant-slots/grammar.json``).
"""

from __future__ import annotations

_BASE, _TMIN, _TMAX, _SKEW, _DAMP = 36, 1, 26, 38, 700
_INITIAL_BIAS, _INITIAL_N, _MAX = 72, 128, 0x7FFFFFFF


def _adapt(delta: int, points: int, first: bool) -> int:
    d = delta // _DAMP if first else delta // 2
    d += d // points
    k = 0
    while d > ((_BASE - _TMIN) * _TMAX) >> 1:
        d //= _BASE - _TMIN
        k += _BASE
    return k + ((_BASE - _TMIN + 1) * d) // (d + _SKEW)


def _digit_value(code: int) -> int | None:
    if 0x30 <= code <= 0x39:
        return code - 0x30 + 26
    if 0x61 <= code <= 0x7A:
        return code - 0x61
    return None


def _threshold(k: int, bias: int) -> int:
    return _TMIN if k <= bias else _TMAX if k >= bias + _TMAX else k - bias


def decode_punycode(body: str) -> list[int] | None:
    """Decode a lowercase punycode body to code points, or None when malformed."""
    delimiter = body.rfind("-")
    output = [] if delimiter < 0 else [ord(char) for char in body[:delimiter]]
    if any(code >= 0x80 for code in output):
        return None
    n, i, bias = _INITIAL_N, 0, _INITIAL_BIAS
    at = 0 if delimiter < 0 else delimiter + 1
    while at < len(body):
        old, w, k = i, 1, _BASE
        while True:
            if at >= len(body):
                return None
            digit = _digit_value(ord(body[at]))
            at += 1
            if digit is None or digit > (_MAX - i) // w:
                return None
            i += digit * w
            t = _threshold(k, bias)
            if digit < t:
                break
            if w > _MAX // (_BASE - t):
                return None
            w *= _BASE - t
            k += _BASE
        bias = _adapt(i - old, len(output) + 1, old == 0)
        if i // (len(output) + 1) > _MAX - n:
            return None
        n += i // (len(output) + 1)
        i %= len(output) + 1
        if n > 0x10FFFF or 0xD800 <= n <= 0xDFFF:
            return None
        output.insert(i, n)
        i += 1
    return output


def structural_a_label(label: str) -> bool:
    """An xn-- label whose punycode decodes to non-ASCII text with no control
    characters and no ASCII uppercase. Decoding only moves forward, so a body
    that decodes is canonical but for an empty basic part (``xn---4ca``), which
    WHATWG keeps as written; so no round trip is required."""
    if not label.startswith("xn--"):
        return False
    decoded = decode_punycode(label[4:])
    if decoded is None:
        return False
    return any(code > 0x7F for code in decoded) and not any(
        code < 0x20 or 0x7F <= code < 0xA0 or 0x41 <= code <= 0x5A for code in decoded
    )
