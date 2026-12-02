use std::{env, fs, path::PathBuf};

fn main() {
    let manifest = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap());
    // Cargo archives stay self-contained even when vendored into another workspace.
    let source = if manifest.join("Cargo.toml.orig").is_file() {
        manifest.join("packaged")
    } else {
        // Checkout builds must not silently use an earlier package's staged bytes.
        assert!(
            manifest.ends_with("rust/crates/tokedex-catalogue")
                && manifest.join("../../Cargo.toml").is_file(),
            "SDK catalogue requires the repository authority or an extracted Cargo package"
        );
        manifest.join("../../../typescript/catalogue/sdk-runtime")
    };
    println!("cargo:rerun-if-changed={}", source.display());
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    for name in [
        "runtime.v1.json",
        "provider-facts.v1.json",
        "canonical-ir.v1.json",
    ] {
        let asset = source.join(name);
        fs::copy(&asset, output.join(name))
            .unwrap_or_else(|error| panic!("SDK catalogue asset {}: {error}", asset.display()));
    }
    let name = "resolved-routers.v1.json";
    match fs::copy(source.join(name), output.join(name)) {
        Ok(_) => {}
        // Leave an explicit absent marker, never a prior build's sidecar.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::write(output.join(name), []).expect("mark missing SDK router sidecar");
        }
        Err(error) => panic!(
            "SDK catalogue asset {}: {error}",
            source.join(name).display()
        ),
    }
}
