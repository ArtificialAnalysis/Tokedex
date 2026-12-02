//! The packaged default transport sends a real loopback request before timing out.

#[path = "../distribution.rs"]
mod suite;

#[test]
#[ignore = "manual timing test; prepare the archives as for the distribution suite"]
fn packaged_default_http_transport_classifies_a_dispatched_timeout() {
    suite::check_packaged_crate_family(true);
}
