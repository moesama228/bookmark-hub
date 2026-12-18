fn main() {
    println!("cargo:rerun-if-changed=src/macos.m");
    println!("cargo:rerun-if-changed=src/menu.m");
    cc::Build::new()
        .file("src/macos.m")
        .file("src/menu.m")
        .flag("-fobjc-arc")
        .flag("-fblocks")
        .flag("-mmacosx-version-min=13.0")
        .compile("bookmark_macos");
    for framework in ["AppKit", "ServiceManagement", "UserNotifications"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
    tauri_build::build()
}
