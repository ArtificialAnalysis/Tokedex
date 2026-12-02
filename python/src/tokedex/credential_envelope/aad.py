"""The binding layer: what every envelope is welded to.

Port of ``typescript/packages/credential-envelope/src/aad.ts``. TS is canon; the
BYTES are canon above even that, and they live in ONE shared file —
``conformance/vectors/credential-envelope/aad-canonicalization.json`` — read by
this port's test suite and by the TS and Rust suites from the same path.

The same five fields do double duty:

* canonicalized to bytes, they are the AES-GCM AAD over the credential
  ciphertext (so a transplanted ciphertext fails to authenticate); and
* flattened to a string map, they are the KMS ENCRYPTION CONTEXT for the DEK
  wrap/unwrap (so a transplanted wrapped DEK fails to unwrap).

Both layers are welded to the same identity.

────────────────────────────────────────────────────────────────────────────
CANONICALIZATION (normative). WHY THIS IS NOT JSON.

Originally both canonicalizations were ``JSON.stringify`` of a sorted map, which
made each runtime's JSON encoder the cryptographic protocol. Measured, one
context::

    JS   JSON.stringify : {"providerSlot":"équipe/api",...}
    PY   json.dumps     : {"providerSlot": "équipe/api", ...}

Two independent causes, and BOTH of them are this language's: :func:`json.dumps`
inserts a space after ``,`` and ``:`` (so Python diverged on EVERY context, not
just exotic ones) and ``ensure_ascii=True`` escapes non-ASCII. ``serde_json``
agreed with neither. Same context, three AADs, and the row does not decrypt on
another runtime. **This module must therefore never reach for a serializer.**

THE ENCODING. Everything is length-prefixed binary. There are no delimiters and
no escaping, so there is nothing to disagree about: no whitespace, no escape
policy, no number formatting, no key-order primitive::

    u64        8 bytes, BIG-ENDIAN, unsigned.
    str(s)     u64(byte length of UTF-8(s)) || UTF-8(s)

    AAD     := AAD_DOMAIN                       (UTF-8, ends in \\n)
               u64(5)                           field count, always 5
               for each field in AAD_FIELDS order:
                 str(field name)
                 u8 type tag                    0x01 string, 0x02 uint
                 str(value)   if string
                 u64(value)   if uint

    CONTEXT := CONTEXT_DOMAIN                   (UTF-8, ends in \\n)
               u64(entry count)
               for each entry, sorted by the UTF-8 BYTES of the key:
                 str(key) str(value)

EVERY QUESTION A PORT COULD ANSWER DIFFERENTLY, PINNED:

Field set / order
    Fixed: exactly the five names in :data:`AAD_FIELDS`, in that order, always
    all five. Not data-dependent, so a port cannot sort them with its own
    primitive. The names are ON THE WIRE even though the order is fixed — it
    costs nothing and turns a field-order mistake into a byte mismatch at a
    nameable offset.
Text
    UTF-8, no BOM. The length prefix counts BYTES, never code units.
Integers
    u64 big-endian, fixed 8 bytes; never decimal text, so ``7``, ``7.0``,
    ``"7"`` and ``007`` cannot collide. Accepted range is ``[0, 2**53 - 1]``
    (JavaScript's ``Number.MAX_SAFE_INTEGER``) so all three languages can
    represent every legal value. Python's ``int`` is unbounded, so THIS PORT IS
    THE ONE THAT MUST ENFORCE THE CEILING — an unchecked ``int`` here mints an
    AAD the canon language could never produce or verify.
Booleans
    Rejected. A Python-specific hazard with no TypeScript counterpart:
    ``bool`` is a subclass of ``int``, so an unguarded ``isinstance(v, int)``
    would accept ``True`` and encode it as ``1``. ``typeof true !== 'number'``
    in TS, so TS rejects it; matching that behaviour here takes an explicit
    check.
Delimiters
    None. Length prefixes ARE the framing, so no tenant id or provider slot can
    smuggle a field boundary.
Empty vs missing
    AAD: all five fields REQUIRED and strings must be non-empty, so neither is
    representable. Context: a present key with an empty value encodes as a real
    entry of length 0 and is therefore distinguishable from an absent key (which
    changes the entry count).
Unicode normalisation
    NONE. Bytes are taken exactly as given. NFC "é" and NFD "e"+U+0301 are
    DIFFERENT AADs and the vector pins both. Stated because "none" is a
    decision: normalising would mean shipping an identical Unicode database in
    three runtimes forever.
Unknown fields
    REJECTED, never dropped. Dropping looks safe — the extra field is not
    encoded, so nothing rides along unauthenticated — but it is the wrong
    failure: a caller who adds ``region`` believing they have bound it gets a
    silent under-binding.
Key ordering
    Context entries sort by the UTF-8 BYTES of the key. Python's ``sorted()``
    on ``str`` happens to agree (UTF-8 preserves codepoint order) where JS's
    ``Array.prototype.sort`` does NOT — it compares UTF-16 code units, so for
    keys U+FFFD and U+10000 it orders them the opposite way. The encoding is
    still specified and implemented in terms of the BYTES rather than left to
    this language's default, because "our default happens to match" is how the
    next port gets written against the wrong rule.
Lone surrogates
    Rejected — see :func:`_utf8`. A DELIBERATE DIVERGENCE from TS, recorded
    there.
Schema version
    TWO INDEPENDENT VERSIONS, deliberately. The DOMAIN LABEL versions this
    ENCODING; the ``schema_version`` FIELD versions the envelope payload and is
    bound into the AAD like any other field. Changing either changes every byte.
────────────────────────────────────────────────────────────────────────────
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, cast

from .errors import EnvelopeSchemaError

__all__ = [
    "AAD_FIELDS",
    "AAD_DOMAIN",
    "CONTEXT_DOMAIN",
    "KEK_ID_CONTEXT_KEY",
    "KEK_VERSION_CONTEXT_KEY",
    "MAX_SAFE_INTEGER",
    "EnvelopeAad",
    "aad_wire_values",
    "assert_aad_equals",
    "canonicalize_aad",
    "canonicalize_encryption_context",
    "encryption_context_from_aad",
    "validate_aad",
    "with_kek_identity",
]


@dataclass(frozen=True)
class EnvelopeAad:
    """The five fields every envelope is welded to.

    Attributes are snake_case (this repo's Python convention); the WIRE names —
    the ones that are length-prefixed into the canonical bytes and stored in an
    envelope's ``aad`` block — are camelCase and are pinned in
    :data:`AAD_FIELDS`. The two are mapped in exactly one place,
    :func:`aad_wire_values`, so a rename cannot silently change the bytes.
    """

    tenant_id: str
    credential_binding_id: str
    provider_slot: str
    credential_version: int
    schema_version: int


#: Wire field names in the ONE canonical order (lexicographic by field name).
#: Changing this tuple changes every AAD byte string, which would make every
#: stored envelope unopenable — it is part of the on-disk format, not a style
#: choice.
AAD_FIELDS: tuple[str, ...] = (
    "credentialBindingId",
    "credentialVersion",
    "providerSlot",
    "schemaVersion",
    "tenantId",
)

# Domain separation. Prefixing the canonical bytes with a label + version means
# these bytes can never be confused with some other canonicalized structure, and
# gives a clean way to introduce a v3 canonicalization later. Both labels end in
# a newline so one can never prefix-collide with a longer one.
#
# v1 was sorted-key JSON. It is GONE, and the label moved with it: a label that
# names a version must never name two different encodings.
AAD_DOMAIN = "tokedex/credential-envelope/aad/v2\n"
CONTEXT_DOMAIN = "tokedex/credential-envelope/encryption-context/v2\n"

#: Reserved encryption-context keys. The KEK identity rides in the context (see
#: :func:`with_kek_identity`), so an AAD field may never collide with these.
KEK_ID_CONTEXT_KEY = "kekId"
KEK_VERSION_CONTEXT_KEY = "kekVersion"

#: JavaScript's ``Number.MAX_SAFE_INTEGER``. The top of the pinned integer range.
MAX_SAFE_INTEGER = 9007199254740991

_TAG_STRING = 0x01
_TAG_UINT = 0x02

# The wire name -> dataclass attribute map. The single place the two spellings
# meet; every other function goes through it.
_WIRE_TO_ATTR: Mapping[str, str] = {
    "credentialBindingId": "credential_binding_id",
    "credentialVersion": "credential_version",
    "providerSlot": "provider_slot",
    "schemaVersion": "schema_version",
    "tenantId": "tenant_id",
}


# ── Encoding primitives ──────────────────────────────────────────────────────


def _u64be(value: int) -> bytes:
    """Unsigned 64-bit big-endian, fixed 8 bytes.

    The range check is not defensive dressing: it is the pinned
    ``[0, 2**53 - 1]`` contract, enforced where the bytes are made. Python's
    ``int`` is unbounded, so without it this port would happily encode a value
    TypeScript cannot represent — and the ceiling exists precisely so all three
    languages describe the same value set.

    The ``bool`` check is NOT redundant with the annotation: ``bool`` IS an
    ``int`` in Python, so a stray ``True`` type-checks here and would encode as 1.
    """
    if isinstance(value, bool) or not 0 <= value <= MAX_SAFE_INTEGER:
        raise EnvelopeSchemaError(f"Cannot encode {value!r} as a canonical unsigned integer.")
    return value.to_bytes(8, "big")


def _utf8(text: str) -> bytes:
    """UTF-8 bytes, or a hard error.

    DELIBERATE DIVERGENCE FROM TS, recorded rather than silently taken. JS's
    ``TextEncoder`` replaces an unpaired surrogate with U+FFFD, so in TypeScript
    two DISTINCT tenant ids (``"\\ud800"`` and ``"\\ud801"`` — both producible
    by ``JSON.parse`` of stored text, and by :func:`json.loads` here) canonicalize
    to the SAME AAD bytes. That is an AAD collision, and reproducing it is not
    something a port should do just because the canon does it: the canon's
    behaviour is an artefact of ``TextEncoder``'s replacement policy, not a rule
    anyone chose for credential material.

    So this port REJECTS. Rejecting can only refuse an input TS would have
    accepted-and-mangled; it can never produce different bytes for an input both
    accept, so it cannot break cross-language decryption of any envelope that
    exists. (Rust cannot represent a lone surrogate in a ``String`` at all, so it
    is structurally on this side of the line already.)
    """
    try:
        return text.encode("utf-8")
    except UnicodeEncodeError as error:
        raise EnvelopeSchemaError(
            "Canonical strings must be encodable as UTF-8; this value contains an unpaired "
            "surrogate. Rejected rather than replaced, because replacement maps distinct "
            "values onto identical AAD bytes."
        ) from error


def _length_prefixed(text: str) -> bytes:
    """``u64(byte length) || UTF-8 bytes``. The length counts BYTES, never code units."""
    encoded = _utf8(text)
    return _u64be(len(encoded)) + encoded


# ── Validation ───────────────────────────────────────────────────────────────


def _assert_non_empty_string(value: object, field: str) -> str:
    if not isinstance(value, str) or value == "":
        raise EnvelopeSchemaError(f'AAD field "{field}" must be a non-empty string.')
    return value


def _assert_safe_integer(value: object, field: str) -> int:
    # `isinstance(True, int)` is True in Python — see the module docstring.
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= MAX_SAFE_INTEGER:
        raise EnvelopeSchemaError(
            f'AAD field "{field}" must be a non-negative integer no greater than '
            f"{MAX_SAFE_INTEGER} (JavaScript's Number.MAX_SAFE_INTEGER)."
        )
    return value


def aad_wire_values(aad: EnvelopeAad) -> dict[str, str | int]:
    """The AAD as its WIRE names, in :data:`AAD_FIELDS` order.

    The only place the snake_case attributes and the camelCase wire names meet.
    """
    return {
        "credentialBindingId": aad.credential_binding_id,
        "credentialVersion": aad.credential_version,
        "providerSlot": aad.provider_slot,
        "schemaVersion": aad.schema_version,
        "tenantId": aad.tenant_id,
    }


def validate_aad(aad: EnvelopeAad | Mapping[str, object]) -> EnvelopeAad:
    """Structural validation. Anything surprising is a hard error, never a coercion.

    Accepts either an :class:`EnvelopeAad` or a WIRE-named mapping (what a stored
    envelope's ``aad`` block deserializes to). The parameter is typed for honest
    callers; the body assumes nothing, because the mapping form arrives from JSON.

    UNKNOWN FIELDS ARE REJECTED. TS used to DROP them, on the reasoning that an
    unencoded field cannot ride along unauthenticated — true, and the wrong
    failure mode. A caller who adds ``region`` to the AAD has stated an intent to
    bind it; dropping honours the letter and inverts the meaning.
    """
    return _validate_aad_untyped(aad)


def _validate_aad_untyped(aad: object) -> EnvelopeAad:
    """:func:`validate_aad`'s body, typed as the validation boundary it is.

    The parameter is ``object`` ON PURPOSE. :func:`validate_aad` carries the
    honest signature for callers; this one carries the honest signature for the
    CHECKS, because the mapping form arrives from ``json.loads`` of a stored
    envelope and the static type there is a promise, not a fact. Typing it as the
    union instead would make every ``isinstance`` below "unnecessary" to the type
    checker, and deleting them to satisfy it would delete the validation.
    """
    if isinstance(aad, EnvelopeAad):
        # `Any` deliberately: `Mapping`'s key parameter is invariant, so the two
        # branches have no common typed supertype, and the whole point of this
        # function is that the keys and values are NOT yet known to be anything.
        values: Mapping[Any, Any] = aad_wire_values(aad)
    elif isinstance(aad, Mapping):
        values = cast("Mapping[Any, Any]", aad)
    else:
        raise EnvelopeSchemaError("AAD must be an object.")

    for key in values:
        if not isinstance(key, str) or key not in _WIRE_TO_ATTR:
            raise EnvelopeSchemaError(
                f"AAD carries unknown field {key!r}; the field set is exactly "
                f"{', '.join(AAD_FIELDS)}."
            )

    def field(name: str) -> object:
        # `.get` would work for a dict, but `Mapping` only promises `__getitem__`
        # to raise KeyError; absence must land on the type check below as None.
        return values[name] if name in values else None

    return EnvelopeAad(
        tenant_id=_assert_non_empty_string(field("tenantId"), "tenantId"),
        credential_binding_id=_assert_non_empty_string(
            field("credentialBindingId"), "credentialBindingId"
        ),
        provider_slot=_assert_non_empty_string(field("providerSlot"), "providerSlot"),
        credential_version=_assert_safe_integer(field("credentialVersion"), "credentialVersion"),
        schema_version=_assert_safe_integer(field("schemaVersion"), "schemaVersion"),
    )


def assert_aad_equals(
    actual: EnvelopeAad,
    expected: EnvelopeAad,
    on_mismatch: Callable[[str, str, str], Exception],
) -> None:
    """Field-by-field comparison; the differing WIRE field name is in the error."""
    actual_values = aad_wire_values(actual)
    expected_values = aad_wire_values(expected)
    for name in AAD_FIELDS:
        if actual_values[name] != expected_values[name]:
            raise on_mismatch(name, repr(expected_values[name]), repr(actual_values[name]))


# ── Canonicalization ─────────────────────────────────────────────────────────


def canonicalize_aad(aad: EnvelopeAad | Mapping[str, object]) -> bytes:
    """Canonical AAD bytes: the domain label, then the length-prefixed frame."""
    validated = validate_aad(aad)
    values = aad_wire_values(validated)
    chunks: list[bytes] = [_utf8(AAD_DOMAIN), _u64be(len(AAD_FIELDS))]
    for name in AAD_FIELDS:
        chunks.append(_length_prefixed(name))
        value = values[name]
        if isinstance(value, str):
            chunks.append(bytes([_TAG_STRING]))
            chunks.append(_length_prefixed(value))
        else:
            chunks.append(bytes([_TAG_UINT]))
            chunks.append(_u64be(value))
    return b"".join(chunks)


def encryption_context_from_aad(aad: EnvelopeAad | Mapping[str, object]) -> dict[str, str]:
    """The AAD as a KMS encryption context.

    AWS KMS contexts are string->string, so the two integers become decimal
    strings; :func:`validate_aad` has already rejected anything that could
    stringify ambiguously (a float, a bool, a value past the safe-integer
    ceiling), so ``str(int)`` here is total and matches TS's ``String(number)``.
    """
    validated = validate_aad(aad)
    return {
        "credentialBindingId": validated.credential_binding_id,
        "credentialVersion": str(validated.credential_version),
        "providerSlot": validated.provider_slot,
        "schemaVersion": str(validated.schema_version),
        "tenantId": validated.tenant_id,
    }


def with_kek_identity(context: Mapping[str, str], kek_id: str, kek_version: int) -> dict[str, str]:
    """Add the wrapping key's identity to an encryption context.

    WHY THE KEK IDENTITY IS IN THE CONTEXT AND NOT IN THE AES-GCM AAD: the
    envelope must survive KEK rotation as a two-field update with the customer
    ciphertext untouched. Binding kekId/kekVersion into the credential ciphertext
    would force a re-encrypt on every rotation. Binding them into the DEK-wrap
    layer instead gets the same guarantee — "an envelope lying about its wrapping
    key" fails to unwrap — while leaving the ciphertext alone.

    CONTRACT FOR KeyWrapper IMPLEMENTORS (both halves are required, or the lie
    check does not hold):

    * ``generate_data_key`` MUST call this with its OWN current kek id/version
      and wrap under the resulting context, then report those same values back.
    * ``unwrap_data_key`` MUST use the context it is handed VERBATIM — the core
      builds it from the identity the envelope CLAIMS, so a forged kek version
      produces a context the wrap was never made under.
    """
    if not isinstance(kek_id, str) or kek_id.strip() == "":  # pyright: ignore[reportUnnecessaryIsInstance]
        # The isinstance is NOT redundant at runtime: `kek_id` comes back from a
        # KeyWrapper implementation, which is a plugin seam — the annotation is a
        # promise made by code this package does not own.
        raise EnvelopeSchemaError("kekId must be a non-empty string.")
    _assert_safe_integer(kek_version, "kekVersion")
    if KEK_ID_CONTEXT_KEY in context or KEK_VERSION_CONTEXT_KEY in context:
        raise EnvelopeSchemaError(
            f'Encryption context already carries a "{KEK_ID_CONTEXT_KEY}"/'
            f'"{KEK_VERSION_CONTEXT_KEY}" entry.'
        )
    return {
        **context,
        KEK_ID_CONTEXT_KEY: kek_id,
        KEK_VERSION_CONTEXT_KEY: str(kek_version),
    }


def canonicalize_encryption_context(
    context: Mapping[str, str] | Sequence[tuple[str, str]],
) -> bytes:
    """Canonical bytes for an encryption context.

    The wrapper-side equivalent of :func:`canonicalize_aad`, public because every
    KeyWrapper implementation needs the SAME bytes for the same map regardless of
    key insertion order (AWS KMS sorts internally; local implementations must
    too).

    A SEQUENCE OF PAIRS IS ACCEPTED AS WELL AS A MAPPING, and that is load-bearing
    rather than convenience. A duplicate key is unrepresentable in a ``dict``, so
    a mapping-only signature would make the duplicate-key rejection unreachable —
    the TS suite has to hand-roll the check in its test file to exercise it. Here
    the pinned negative reaches the real production encoder.
    """
    entries = _context_entries(context)

    keys: list[str] = []
    for key, _ in entries:
        if not isinstance(key, str):
            raise EnvelopeSchemaError(f"Encryption context keys must be strings, got {key!r}.")
        keys.append(key)

    # Sorted by the UTF-8 BYTES of the key — see "Key ordering" in the module
    # docstring for why this is spelled out rather than left to `sorted(str)`.
    pairs = list(zip(keys, (value for _, value in entries), strict=True))
    ordered = sorted(pairs, key=lambda pair: _utf8(pair[0]))

    chunks: list[bytes] = [_utf8(CONTEXT_DOMAIN), _u64be(len(ordered))]
    for index, (key, value) in enumerate(ordered):
        if key == "":
            raise EnvelopeSchemaError("Encryption context keys must be non-empty.")
        # The sort has put duplicates adjacent, so this is the check every port
        # runs at the same point.
        if index > 0 and ordered[index - 1][0] == key:
            raise EnvelopeSchemaError(f'Encryption context has a duplicate key "{key}".')
        if not isinstance(value, str):
            raise EnvelopeSchemaError(f'Encryption context entry "{key}" must be a string.')
        chunks.append(_length_prefixed(key))
        chunks.append(_length_prefixed(value))
    return b"".join(chunks)


def _context_entries(context: object) -> list[tuple[object, object]]:
    """Normalise either accepted shape to a list of pairs.

    ``object``, for the same reason :func:`_validate_aad_untyped` is: a context
    is rebuilt from stored JSON on the unwrap path, so the static type is a
    promise and these checks are the thing that makes it true.
    """
    if isinstance(context, Mapping):
        items = cast("Mapping[object, object]", context).items()
        return [(key, value) for key, value in items]
    if isinstance(context, str | bytes) or not isinstance(context, Sequence):
        raise EnvelopeSchemaError("Encryption context must be a mapping or a sequence of pairs.")
    entries: list[tuple[object, object]] = []
    for entry in cast("Sequence[object]", context):
        if isinstance(entry, str | bytes) or not isinstance(entry, Sequence):
            raise EnvelopeSchemaError("Encryption context entries must be (key, value) pairs.")
        pair = cast("Sequence[object]", entry)
        if len(pair) != 2:
            raise EnvelopeSchemaError("Encryption context entries must be (key, value) pairs.")
        entries.append((pair[0], pair[1]))
    return entries
