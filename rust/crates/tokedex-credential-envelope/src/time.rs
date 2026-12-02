//! ISO-8601 UTC timestamps, in the exact shape JS `new Date().toISOString()`
//! produces (`YYYY-MM-DDTHH:MM:SS.mmmZ`), because `createdAt`/`rewrappedAt` are
//! stored fields a TypeScript gateway also reads and writes.
//!
//! Hand-rolled (Howard Hinnant's `civil_from_days`) so this crate keeps the
//! "no dependencies beyond crypto" shape its TypeScript counterpart has.

use std::time::{SystemTime, UNIX_EPOCH};

/// Current wall-clock time as `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub(crate) fn now_iso8601() -> String {
    let (secs, millis) = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or((0, 0), |d| (d.as_secs(), d.subsec_millis()));
    iso8601_from_unix_millis(secs, millis)
}

fn iso8601_from_unix_millis(secs: u64, millis: u32) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (hh, mm, ss) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let z = days + 719_468;
    let era = (if z >= 0 { z } else { z - 146_096 }) / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}.{millis:03}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_known_epochs_like_to_iso_string() {
        assert_eq!(iso8601_from_unix_millis(0, 0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            iso8601_from_unix_millis(1_700_000_000, 789),
            "2023-11-14T22:13:20.789Z"
        );
    }

    #[test]
    fn now_has_the_to_iso_string_shape() {
        let now = now_iso8601();
        assert_eq!(now.len(), 24, "{now}");
        assert!(now.ends_with('Z'), "{now}");
    }
}
