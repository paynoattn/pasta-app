fn main() {
    // `option_env!` in `startup.rs` reads these at compile time (#47, #58); without
    // rerun directives a cached build can silently omit the updater configuration.
    println!("cargo:rerun-if-env-changed=PASTA_UPDATER_PUBKEY");
    println!("cargo:rerun-if-env-changed=PASTA_UPDATER_ENDPOINT");
    tauri_build::build()
}
