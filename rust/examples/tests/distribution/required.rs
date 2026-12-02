#[path = "../distribution.rs"]
mod suite;

#[test]
#[ignore = "needs `cargo package` output; see the module documentation"]
fn packaged_crate_family_builds_an_isolated_consumer() {
    suite::check_packaged_crate_family(false);
}
