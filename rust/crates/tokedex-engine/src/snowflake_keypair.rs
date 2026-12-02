//! Snowflake key-pair JWT authorization: Rust's port of core's `snowflake-keypair-jwt`.
//!
//! The client signs its own JWT with the user's RSA key: nothing is exchanged.
//! Held to `conformance/vectors/snowflake-keypair-jwt/claims.json` with
//! TypeScript and Python. The request is checked before anything is read, the
//! user before the key, and the key before anything is signed.
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use ring::{
    rand::SystemRandom,
    signature::{KeyPair as _, RSA_PKCS1_SHA256, RsaKeyPair},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::Mutex,
};
use zeroize::Zeroizing;

pub(crate) const KIND: &str = "snowflake-keypair-jwt";
pub(crate) const TOKEN_TYPE_HEADER: &str = "x-snowflake-authorization-token-type";
const TOKEN_TYPE: &str = "KEYPAIR_JWT";
const HOST_SUFFIX: &str = ".snowflakecomputing.com";
const CHAT_PATH: &str = "/api/v2/cortex/v1/chat/completions";
const MAX_KEY_LENGTH: usize = 16 * 1024;
const MAX_CLOCK_MS: u64 = 253_402_300_799_000; // 9999-12-31T23:59:59Z
const LIMIT: usize = 256;
// The v1 key contract, the same in every SDK: what Snowflake's key-pair setup generates.
// The standard RSA sizes, each with two balanced primes as every generator makes them (and ring requires).
const MODULUS_BITS: [usize; 3] = [2048, 3072, 4096];
// AlgorithmIdentifier { rsaEncryption, NULL }
const RSA_ALGORITHM: [u8; 15] = [
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
];
const PUBLIC_EXPONENT: [u8; 3] = [0x01, 0x00, 0x01];

/// One DER element: its tag, its content, and what follows it.
fn element(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = input.split_first()?;
    let (&first, rest) = rest.split_first()?;
    let (length, rest) = if first < 0x80 {
        (usize::from(first), rest)
    } else {
        let octets = usize::from(first & 0x7f);
        if octets == 0 || octets > 4 || rest.len() < octets {
            return None;
        }
        let length = rest[..octets]
            .iter()
            .fold(0usize, |acc, byte| (acc << 8) | usize::from(*byte));
        (length, &rest[octets..])
    };
    (rest.len() >= length).then(|| (tag, &rest[..length], &rest[length..]))
}

/// The modulus length in bits and the public exponent of a PKCS#8 RSA key, read before ring loads it.
fn rsa_shape(der: &[u8]) -> Option<(usize, &[u8])> {
    // PrivateKeyInfo { version, AlgorithmIdentifier, OCTET STRING RSAPrivateKey }
    let (0x30, info, []) = element(der)? else {
        return None;
    };
    let (0x02, _, rest) = element(info)? else {
        return None;
    };
    // Only an rsaEncryption key is classified; anything else is ring's keyFormat.
    let (0x30, algorithm, rest) = element(rest)? else {
        return None;
    };
    if algorithm != &RSA_ALGORITHM[2..] {
        return None;
    }
    let (0x04, private, _) = element(rest)? else {
        return None;
    };
    // RSAPrivateKey { version, modulus, publicExponent, ... }
    let (0x30, key, _) = element(private)? else {
        return None;
    };
    let (0x02, _, rest) = element(key)? else {
        return None;
    };
    let (0x02, modulus, rest) = element(rest)? else {
        return None;
    };
    let (0x02, exponent, _) = element(rest)? else {
        return None;
    };
    let modulus = &modulus[modulus.iter().position(|byte| *byte != 0)?..];
    let bits = modulus.len() * 8 - usize::try_from(modulus[0].leading_zeros()).ok()?;
    let exponent = &exponent[exponent
        .iter()
        .position(|byte| *byte != 0)
        .unwrap_or(exponent.len())..];
    Some((bits, exponent))
}

/// Each refusal's message, the same in every SDK.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    Profile,
    Request,
    KeyUnavailable,
    KeyEncrypted,
    KeyFormat,
    KeySize,
    KeyExponent,
    User,
    Clock,
}

impl Refusal {
    pub(crate) const fn message(self) -> &'static str {
        match self {
            Self::Profile => "Snowflake key-pair profile is invalid",
            Self::Request => {
                "Snowflake key-pair JWT is signed only for a POST to a Snowflake Cortex Chat Completions URL"
            }
            Self::KeyUnavailable => "Snowflake private key is unavailable",
            Self::KeyEncrypted => {
                "Snowflake private key is encrypted: provide an unencrypted PKCS#8 PEM key"
            }
            Self::KeyFormat => "Snowflake private key must be an unencrypted PKCS#8 PEM RSA key",
            Self::KeySize => "Snowflake private key must be a 2048-, 3072- or 4096-bit RSA key",
            Self::KeyExponent => "Snowflake private key must use the RSA public exponent 65537",
            Self::User => "Snowflake user is unavailable or invalid",
            Self::Clock => "Snowflake key-pair signing clock is invalid",
        }
    }
}

fn reference(value: &Value) -> bool {
    value.as_str().is_some_and(|name| {
        let bytes = name.as_bytes();
        (3..=128).contains(&bytes.len())
            && bytes[0].is_ascii_uppercase()
            && bytes
                .iter()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || *byte == b'_')
            && !name.starts_with("AA_ROUTER_")
            && !name.starts_with("TOKEDEX_")
    })
}

/// The reviewed profile, exactly, before any credential is consulted.
pub(crate) fn valid_profile(profile: &Value) -> bool {
    let lifetime = profile["tokenLifetimeSeconds"].as_u64();
    let skew = profile["refreshSkewSeconds"].as_u64();
    profile.as_object().is_some_and(|object| object.len() == 6)
        && profile["type"] == KIND
        && profile["header"] == "authorization"
        && profile["credentialFormat"] == "pkcs8-pem.v1"
        && reference(&profile["userReference"])
        && lifetime.is_some_and(|lifetime| (60..=3600).contains(&lifetime))
        && skew.is_some_and(|skew| lifetime.is_some_and(|lifetime| skew < lifetime))
}

/// The user is a required companion of the key.
pub(crate) fn companion_references(profile: &Value) -> Vec<String> {
    if profile["type"] != KIND {
        return Vec::new();
    }
    profile["userReference"]
        .as_str()
        .map(str::to_owned)
        .into_iter()
        .collect()
}

fn account_label(label: &str) -> bool {
    // Org-account identifiers only: `<org>-<account>`; a legacy locator's region labels are refused.
    let bytes = label.as_bytes();
    let Some(dash) = label.find('-') else {
        return false;
    };
    let org = &bytes[..dash];
    let rest = &bytes[dash + 1..];
    bytes.len() <= 63
        && org.first().is_some_and(u8::is_ascii_lowercase)
        && org
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && rest
            .first()
            .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && rest
            .last()
            .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && rest
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

/// The uppercased account of the one URL this kind signs for; anything else is refused unread.
pub(crate) fn chat_account(method: &str, url: &str) -> Result<String, Refusal> {
    let account = url
        .strip_prefix("https://")
        .and_then(|rest| rest.strip_suffix(CHAT_PATH))
        .and_then(|host| host.strip_suffix(HOST_SUFFIX))
        .filter(|label| account_label(label));
    match account {
        Some(account) if method == "POST" => Ok(account.to_ascii_uppercase()),
        _ => Err(Refusal::Request),
    }
}

pub(crate) fn checked_user(value: Option<&str>) -> Result<String, Refusal> {
    value
        .filter(|user| {
            (1..=255).contains(&user.len())
                && user.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'@' | b'-')
                })
        })
        .map(str::to_ascii_uppercase)
        .ok_or(Refusal::User)
}

fn der_length(length: usize, out: &mut Vec<u8>) {
    if length < 0x80 {
        out.push(u8::try_from(length).unwrap_or(0));
        return;
    }
    let bytes: Vec<u8> = length
        .to_be_bytes()
        .into_iter()
        .skip_while(|byte| *byte == 0)
        .collect();
    out.push(0x80 | u8::try_from(bytes.len()).unwrap_or(0));
    out.extend(bytes);
}

fn der(tag: u8, content: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    der_length(content.len(), &mut out);
    out.extend_from_slice(content);
    out
}

/// The DER SubjectPublicKeyInfo of an RSA public key, from its PKCS#1 encoding.
fn rsa_spki(pkcs1: &[u8]) -> Vec<u8> {
    let mut bits = vec![0];
    bits.extend_from_slice(pkcs1);
    let mut content = RSA_ALGORITHM.to_vec();
    content.extend(der(0x03, &bits));
    der(0x30, &content)
}

struct Identity {
    key: RsaKeyPair,
    fingerprint: String,
}

fn identity(material: &str) -> Result<Identity, Refusal> {
    let dashes = "-".repeat(5);
    let begin = format!("{dashes}BEGIN PRIVATE KEY{dashes}");
    let end = format!("{dashes}END PRIVATE KEY{dashes}");
    let encrypted = format!("{dashes}BEGIN ENCRYPTED PRIVATE KEY{dashes}");
    let armored = material.trim();
    if armored.starts_with(&encrypted) {
        return Err(Refusal::KeyEncrypted);
    }
    let body = armored
        .strip_prefix(&begin)
        .and_then(|rest| rest.strip_suffix(&end))
        .ok_or(Refusal::KeyFormat)?;
    let encoded: Zeroizing<String> =
        Zeroizing::new(body.chars().filter(|c| !c.is_whitespace()).collect());
    let der = Zeroizing::new(
        STANDARD
            .decode(encoded.as_bytes())
            .map_err(|_| Refusal::KeyFormat)?,
    );
    // The key contract is checked from the key's own structure, so each limit has its own message.
    let (bits, exponent) = rsa_shape(&der).ok_or(Refusal::KeyFormat)?;
    if !MODULUS_BITS.contains(&bits) {
        return Err(Refusal::KeySize);
    }
    if exponent != PUBLIC_EXPONENT {
        return Err(Refusal::KeyExponent);
    }
    // ring parses only PKCS#8 and reads the whole buffer, so trailing DER bytes are refused as in every SDK.
    let key = RsaKeyPair::from_pkcs8(&der).map_err(|_| Refusal::KeyFormat)?;
    let spki = rsa_spki(key.public_key().as_ref());
    let fingerprint = format!("SHA256:{}", STANDARD.encode(Sha256::digest(&spki)));
    Ok(Identity { key, fingerprint })
}

struct Jwt {
    value: String,
    usable_until_ms: u64,
}

/// A bounded cache of signed JWTs; it keeps neither the PEM nor the parsed key.
#[derive(Default)]
pub(crate) struct Jwts {
    entries: Mutex<(BTreeMap<String, Jwt>, VecDeque<String>)>,
}

/// One request's key-pair signature, applied once its URL is final.
pub(crate) struct PendingJwt {
    pub(crate) profile: Value,
    pub(crate) scope: [String; 4],
    pub(crate) user: String,
    pub(crate) material: Zeroizing<String>,
}

impl Jwts {
    /// Signs for the final request: it is checked against the one Chat URL first.
    pub(crate) fn sign(
        &self,
        pending: &PendingJwt,
        method: &str,
        url: &str,
        headers: &mut BTreeMap<String, String>,
        now_ms: u64,
    ) -> Result<String, Refusal> {
        let account = chat_account(method, url)?;
        let token = self.jwt(
            &pending.profile,
            &pending.scope,
            &account,
            &pending.user,
            &pending.material,
            now_ms,
        )?;
        headers.retain(|name, _| {
            !name.eq_ignore_ascii_case("authorization")
                && !name.eq_ignore_ascii_case(TOKEN_TYPE_HEADER)
        });
        headers.insert("authorization".into(), format!("Bearer {token}"));
        headers.insert(TOKEN_TYPE_HEADER.into(), TOKEN_TYPE.into());
        Ok(token)
    }

    pub(crate) fn jwt(
        &self,
        profile: &Value,
        scope: &[String; 4],
        account: &str,
        user: &str,
        material: &str,
        now_ms: u64,
    ) -> Result<String, Refusal> {
        if !valid_profile(profile) {
            return Err(Refusal::Profile);
        }
        if material.trim().is_empty() {
            return Err(Refusal::KeyUnavailable);
        }
        // Bounded before it is hashed or parsed, and ASCII as PEM is.
        if material.len() > MAX_KEY_LENGTH || !material.is_ascii() {
            return Err(Refusal::KeyFormat);
        }
        // Every read of the clock is checked, on a cache hit as well as before signing.
        if now_ms > MAX_CLOCK_MS {
            return Err(Refusal::Clock);
        }
        let digest = STANDARD.encode(Sha256::digest(material.as_bytes()));
        let key = json!([scope, profile, account, user, digest]).to_string();
        {
            let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(cached) = entries.0.get(&key)
                && now_ms < cached.usable_until_ms
            {
                return Ok(cached.value.clone());
            }
        }
        let identity = identity(material)?;
        let lifetime = profile["tokenLifetimeSeconds"].as_u64().unwrap_or(0);
        let skew = profile["refreshSkewSeconds"].as_u64().unwrap_or(0);
        let issued = now_ms / 1000;
        let principal = format!("{account}.{user}");
        let header = URL_SAFE_NO_PAD.encode(json!({"alg": "RS256", "typ": "JWT"}).to_string());
        let claims = URL_SAFE_NO_PAD.encode(
            json!({
                "iss": format!("{principal}.{}", identity.fingerprint),
                "sub": principal,
                "iat": issued,
                "exp": issued + lifetime,
            })
            .to_string(),
        );
        let signed = format!("{header}.{claims}");
        let mut signature = vec![0; identity.key.public().modulus_len()];
        identity
            .key
            .sign(
                &RSA_PKCS1_SHA256,
                &SystemRandom::new(),
                signed.as_bytes(),
                &mut signature,
            )
            .map_err(|_| Refusal::KeyFormat)?;
        let value = format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature));
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let (map, order) = &mut *entries;
        if map.remove(&key).is_some() {
            order.retain(|existing| existing != &key);
        }
        while map.len() >= LIMIT {
            let Some(oldest) = order.pop_front() else {
                break;
            };
            map.remove(&oldest);
        }
        map.insert(
            key.clone(),
            Jwt {
                value: value.clone(),
                usable_until_ms: (issued + lifetime - skew) * 1000,
            },
        );
        order.push_back(key);
        Ok(value)
    }
}

#[cfg(test)]
#[path = "snowflake_keypair_tests.rs"]
mod tests;
