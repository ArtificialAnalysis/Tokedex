# Access keys and the access-token format

The gateway in store mode, where [user management](./README.md)
always runs, issues **API keys** (`tokedex_ik_…`) and **management keys** in a prefixed,
checksummed format. This page is the reference for that format, for secret
scanners, and for reporting a leaked key.

None of it applies to a gateway started with `--config`, which uses
[declarative API keys](../virtual-keys.md) (`tokedex_vk_…`).

## 1. Format

```
tokedex_<type>_<keyId>_<secret><checksum>          exactly 87 ASCII characters
```

| Part | Length | Characters | Meaning |
| --- | --- | --- | --- |
| `tokedex_<type>_` | 11 | see below | What the token is for. |
| `keyId` | 26 | Crockford base32, uppercase (`0-9`, `A-Z` without `I L O U`) | A ULID. **Public**: the key's handle in the dashboard, the API, audit events and spans. |
| `_` | 1 | | Separator. |
| `secret` | 43 | base62 (`0-9A-Za-z`) | About 256 random bits. Shown once, never stored. |
| `checksum` | 6 | base62 | CRC-32 of everything before it (§1.1). |

| Type | Prefix | What it is | Where it is accepted |
| --- | --- | --- | --- |
| `ik` | `tokedex_ik_` | API key | `/v1/*`, as `Authorization: Bearer`, `x-api-key` or `x-goog-api-key` |
| `mk` | `tokedex_mk_` | Management key | `/control`, `/control/v1`, `/observability` as a bearer; exchanged for a session at `POST /auth/v1/session` |
| `ss` | `tokedex_ss_` | Session secret | The session cookie only |
| `iv` | `tokedex_iv_` | Invite secret | An invite link's `#invite=` fragment only |
| `rs` | `tokedex_rs_` | Password-reset secret | A reset link's `#reset=` fragment only |

Session, invite and reset secrets share the format so that scanners catch them
too, but they are never accepted as a bearer: each parser accepts only the types
its caller names. An API key is refused on the control plane and a
management key on `/v1`.

The whole token is drawn from `[0-9A-Za-z_]`: it double-click selects as one
word, and it fits every credential carrier the gateway reads.

An example, taken from the conformance vectors (a test token; see §2.1):

```
tokedex_ik_0000000000A1B2C3D4E5F6G7H1_0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg39yyyh
```

### 1.1 Checksum

The checksum is CRC-32/ISO-HDLC (the function behind zlib's `crc32`, Python's
`binascii.crc32` and Rust's `crc32fast`) over the ASCII bytes of
`tokedex_<type>_<keyId>_<secret>`. The unsigned value is written in base62, most
significant digit first, over the alphabet
`0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz`, left-padded
with `0` to six digits. For the check input `123456789` the CRC is `0xCBF43926`
and the checksum `3jZRME`.

The checksum is public and proves nothing about possession. It lets a scanner,
a paste field or a client reject a typo or a random look-alike without asking
the gateway: every single-character substitution and every swap of two adjacent
characters fails it. A complete offline check:

```python
import re
import zlib

ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
TOKEN = re.compile(r"tokedex_(ik|mk|ss|iv|rs)_([0-9A-HJKMNP-TV-Z]{26})_([0-9A-Za-z]{43})([0-9A-Za-z]{6})")


def checksum(body: str) -> str:
    value, digits = zlib.crc32(body.encode("ascii")), ""
    for _ in range(6):
        value, digit = divmod(value, 62)
        digits = ALPHABET[digit] + digits
    return digits


def is_well_formed(token: str) -> bool:
    match = TOKEN.fullmatch(token)
    return match is not None and checksum(token[:-6]) == match.group(4)
```

The TypeScript implementation is
[`access-token-grammar.ts`](../../typescript/packages/gateway-dashboard/src/access-token-grammar.ts),
shared by the gateway and the dashboard. Its cases are pinned in
[`conformance/vectors/access-token/token-v2.json`](../../conformance/vectors/access-token/token-v2.json).

### 1.2 Showing and storing a key

- A key's secret is shown once, in the response that mints or rotates it, with
  `Cache-Control: no-store`. Nothing can show it again.
- The gateway stores only `hmac1:v1:<hex>`: HMAC-SHA-256 under the install's
  verifier root over the **whole** token, so the type, keyId and checksum are
  bound into the digest. A stolen store yields no token that can be replayed.
- Everywhere after that, a key is shown as `tokedex_ik_<keyId>_…`: the keyId
  identifies it exactly, and no character of the secret appears.
- Rotating a key keeps its keyId, so its usage, budgets and conversation state
  carry over; the old secret keeps working until its grace period ends,
  though an admin key's old secret reveals no new secret
  ([user management §10.1](./README.md#101-admin-keys)).

### 1.3 The master key

Bearers are routed by prefix before any secret is checked, so a store-mode
gateway refuses at boot a `TOKEDEX_MASTER_KEY` that starts with `tokedex_ik_`,
`tokedex_mk_`, `tokedex_ss_`, `tokedex_iv_`, `tokedex_rs_` or `tokedex_vk_`: such a key would be sent to
key verification and never compared as the master key. Generated
master keys are UUIDs and never start with a prefix. The refusal names the
prefixes and never echoes the key.

## 2. Secret scanning

The rule every scanner below uses:

```
(?:^|[^0-9A-Za-z])(tokedex_(?:ik|mk|ss|iv|rs)_[0-9A-HJKMNP-TV-Z]{26}_[0-9A-Za-z]{49})
```

- **The token is capture group 1.** The leading group only anchors it.
- **The leading boundary is a character class, not `\b`.** `\b` never fires
  between `_` and `a`, so it would miss a token glued to an identifier such as
  `AA_KEY_tokedex_ik_…`. The class still refuses a token preceded by a letter or
  digit.
- **There is no trailing boundary.** RE2, which gitleaks and TruffleHog use, has
  no lookahead, and a trailing class would consume the newline or comma that
  the next token's leading boundary needs: a list of keys would report every
  other one. The cost is that a run longer than a token still matches, which is
  a false positive on a string no key produces.
- **Checksums are not verified by the regex.** A scanner that can run code can
  confirm a match offline with §1.1 before alerting.

### 2.1 Test tokens

Test fixtures mint tokens at time 0, so their keyId starts with ten zeros. A
real key's keyId starts with its mint time and never does. Every rule below
allowlists exactly that form, which keeps the rule active in test code:

```
^tokedex_(?:ik|mk|ss|iv|rs)_0000000000
```

### 2.2 gitleaks

This repository's [`.gitleaks.toml`](../../.gitleaks.toml) carries this rule; add
it to your own configuration to scan code that uses the gateway:

```toml
[[rules]]
id = "tokedex-access-token"
description = "Tokedex access token (tokedex_ik_, tokedex_mk_, tokedex_ss_, tokedex_iv_, tokedex_rs_), checksummed v2 format"
regex = '''(?:^|[^0-9A-Za-z])(tokedex_(?:ik|mk|ss|iv|rs)_[0-9A-HJKMNP-TV-Z]{26}_[0-9A-Za-z]{49})'''
secretGroup = 1
keywords = ["tokedex_ik_", "tokedex_mk_", "tokedex_ss_", "tokedex_iv_", "tokedex_rs_"]

  [rules.allowlist]
  description = "Test tokens are minted at time 0, so their keyId starts with ten zeros; real keys never do."
  regexes = ['''^tokedex_(?:ik|mk|ss|iv|rs)_0000000000''']
```

### 2.3 TruffleHog

A custom regex detector. There is deliberately no verification endpoint to
point it at (§3). Time-0 test tokens match too; exclude them through your
TruffleHog configuration or paths if your code contains any.

```yaml
detectors:
  - name: tokedex-access-token
    keywords:
      - tokedex_ik_
      - tokedex_mk_
      - tokedex_ss_
      - tokedex_iv_
      - tokedex_rs_
    regex:
      token: '(?:^|[^0-9A-Za-z])(tokedex_(?:ik|mk|ss|iv|rs)_[0-9A-HJKMNP-TV-Z]{26}_[0-9A-Za-z]{49})'
```

### 2.4 GitHub secret scanning

A custom pattern, with the boundaries in GitHub's separate fields (which are not
part of the reported secret):

| Field | Value |
| --- | --- |
| Secret format | `tokedex_(?:ik\|mk\|ss\|iv\|rs)_[0-9A-HJKMNP-TV-Z]{26}_[0-9A-Za-z]{49}` |
| Before secret | `\A\|[^0-9A-Za-z]` |
| After secret | `\z\|[^0-9A-Za-z]` |
| Additional match requirement: must not match | `^tokedex_(?:ik\|mk\|ss\|iv\|rs)_0000000000` |

## 3. Reporting a leaked key

There is no endpoint that says whether a token is valid: that would be an oracle
for anyone holding a guess or a stale copy. Instead, possession of a key is
enough to **kill** it: a scanner, a colleague or the key holder can report a
leak without an account, and whoever could have misused the key can only
destroy it.

```
POST /v1/keys/report-compromised
Content-Type: application/json

{"token": "tokedex_ik_…"}
```

The contract:

- **Authority is the token itself.** The request needs no `Authorization`
  header, and one that is sent is not read.
- **One answer.** Every request whose body is a JSON object (at most 4 KiB)
  with a string `token` gets `202 Accepted`, `Cache-Control: no-store` and
  `{"object": "compromise_report", "status": "received"}`, whether it revoked a
  key, matched nothing, named a key already revoked, or failed the checksum.
  The reply is sent before the token is looked at, and the check and any
  revocation follow it, so neither the answer nor the time it takes says
  whether the token was live or its key exists.
- **Errors.** `400 invalid_request` for any other body. `429 rate_limited`, with
  `Retry-After`, past 10 reports a minute from one client address (an IPv6
  address counts by its /64), counted in memory on each replica and apart from
  the sign-in limit. As for sign-in, the limit is off for a request from a
  private or loopback address unless `TOKEDEX_TRUSTED_PROXIES` names the proxy
  in front of the gateway: behind an unnamed proxy every client would share one
  window. Both use the `/v1` error envelope.
- **Effect.** A token that parses as `ik` or `mk` and matches one of the key's
  live secrets revokes the key: terminal, every generation,
  `revokedReason: "compromised"`. A superseded secret still inside its rotation
  grace counts, and so does a disabled or expired key's; a secret whose grace
  has ended no longer authenticates and proves nothing. Every replica stops
  accepting the key with its next snapshot, and its requests then fail with the
  uniform `/v1` 401; a management key's sessions end with it.
- **Audit.** The revocation is journaled as the key's own revoke event
  (`inference_key.revoke` or `management_key.revoke`) by the `system` actor,
  with `reasonCode: "leak_reported"` on its completed event, and the operator
  log names the key by its keyId. Neither ever contains the token.
- **When the journal is down.** A revocation is a control-plane change like
  any other, so it follows the audit mode: under the default `local-required`
  a journal that cannot append refuses it, exactly as it refuses an
  administrator's revoke (`503 AuditUnavailable`), and the key keeps working.
  The report is kept: the matched key id (never the token) is stored in the
  access store and retried, with a delay that grows to a minute, until the key
  is revoked, the key is gone, or a week has passed, by the replica that took
  the report and by any replica when it starts. Each refusal is logged with
  the key id, that the key is still live, and what would let it through:
  restore the journal, or restart with
  `TOKEDEX_CONTROL_JOURNAL_MODE=local-best-effort` to revoke unaudited. A
  report still refused after its week is given up with one more line saying
  the key is still live: revoke it on the control plane.
- **When the access store is down too.** The outage that refuses the
  revocation can refuse to store the report as well. The replica that took it
  then holds it in memory, retries it the same way, and stores it once the
  access store answers, logging once that the key is still live and the
  report is held there. Until it is stored, only that replica has it: if the
  replica restarts first, the report is lost and the key stays live, so revoke
  the key on the control plane.
- **Out of scope.** Session, invite and reset secrets get the same `202` and
  are not revoked here.
- **Cost.** The checksum rejects noise before any HMAC, so a flood of junk costs
  no verifier work; a well-formed token costs one HMAC.
- **Replicas.** A replica judges a report against its own snapshot, which is at
  most one poll behind the access store: a key minted on another replica a
  moment ago may need the report sent again.
- **Declarative mode.** A gateway started with `--config` has no user
  management, and the route does not exist.

To find a key from a token you hold, paste the token into the dashboard's key
search: the dashboard checks the checksum in the browser, looks the key up by its
keyId, and discards the secret, which never leaves the page.
