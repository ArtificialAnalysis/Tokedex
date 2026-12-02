//! RFC 3492 punycode decoding for one DNS label, shared by the tenant slot grammar.
//!
//! A structural A-label check, not an IDNA profile: it refuses labels no
//! profile accepts, and leaves content rules to the parser that builds the
//! final request URL. TypeScript and Python carry the same code, held to the
//! same shared vectors (`conformance/vectors/tenant-slots/grammar.json`).

const BASE: u32 = 36;
const TMIN: u32 = 1;
const TMAX: u32 = 26;
const SKEW: u32 = 38;
const DAMP: u32 = 700;
const INITIAL_BIAS: u32 = 72;
const INITIAL_N: u32 = 128;
const MAX: u32 = 0x7fff_ffff;

fn adapt(delta: u32, points: u32, first: bool) -> u32 {
    let mut d = if first { delta / DAMP } else { delta / 2 };
    d += d / points;
    let mut k = 0;
    while d > ((BASE - TMIN) * TMAX) >> 1 {
        d /= BASE - TMIN;
        k += BASE;
    }
    k + ((BASE - TMIN + 1) * d) / (d + SKEW)
}

fn digit_value(code: u8) -> Option<u32> {
    match code {
        b'0'..=b'9' => Some(u32::from(code - b'0') + 26),
        b'a'..=b'z' => Some(u32::from(code - b'a')),
        _ => None,
    }
}

fn threshold(k: u32, bias: u32) -> u32 {
    if k <= bias {
        TMIN
    } else if k >= bias + TMAX {
        TMAX
    } else {
        k - bias
    }
}

/// Decode a lowercase punycode body to code points, or None when malformed.
pub(crate) fn decode(body: &str) -> Option<Vec<u32>> {
    let bytes = body.as_bytes();
    if !body.is_ascii() {
        return None;
    }
    let delimiter = body.rfind('-');
    let mut output: Vec<u32> = delimiter
        .map(|at| bytes[..at].iter().map(|b| u32::from(*b)).collect())
        .unwrap_or_default();
    let (mut n, mut i, mut bias) = (INITIAL_N, 0u32, INITIAL_BIAS);
    let mut at = delimiter.map_or(0, |at| at + 1);
    while at < bytes.len() {
        let old = i;
        let mut w = 1u32;
        let mut k = BASE;
        loop {
            let digit = digit_value(*bytes.get(at)?)?;
            at += 1;
            if digit > (MAX - i) / w {
                return None;
            }
            i += digit * w;
            let t = threshold(k, bias);
            if digit < t {
                break;
            }
            if w > MAX / (BASE - t) {
                return None;
            }
            w *= BASE - t;
            k += BASE;
        }
        let points = u32::try_from(output.len() + 1).ok()?;
        bias = adapt(i - old, points, old == 0);
        if i / points > MAX - n {
            return None;
        }
        n += i / points;
        i %= points;
        if n > 0x10_ffff || (0xd800..=0xdfff).contains(&n) {
            return None;
        }
        output.insert(i as usize, n);
        i += 1;
    }
    Some(output)
}

/// An `xn--` label whose punycode decodes to non-ASCII text with no control
/// characters and no ASCII uppercase. Decoding only moves forward, so a body
/// that decodes is canonical but for an empty basic part (`xn---4ca`), which
/// WHATWG keeps as written; so no round trip is required.
pub(crate) fn structural_a_label(label: &str) -> bool {
    let Some(body) = label.strip_prefix("xn--") else {
        return false;
    };
    let Some(decoded) = decode(body) else {
        return false;
    };
    decoded.iter().any(|code| *code > 0x7f)
        && !decoded
            .iter()
            .any(|code| *code < 0x20 || (0x7f..0xa0).contains(code) || (0x41..=0x5a).contains(code))
}
