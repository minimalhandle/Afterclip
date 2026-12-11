const PLUGIN: &str = "../streamdeck/dist/com.afterclip.clips.streamDeckPlugin";

fn main() {
    println!("cargo:rerun-if-changed={PLUGIN}");
    // Tests and debug builds don't need the packed Stream Deck plugin, which `npm run plugin` makes.
    // Release builds still stop without it, so an installer never ships without the plugin.
    let debug = std::env::var("PROFILE").is_ok_and(|profile| profile == "debug");
    if debug && !std::path::Path::new(PLUGIN).is_file() {
        if std::env::var_os("TAURI_CONFIG").is_some() {
            println!("cargo:warning=The Stream Deck plugin isn't packed. Run npm run plugin first.");
        } else {
            println!("cargo:warning=Building without the Stream Deck plugin, which isn't packed. Run npm run plugin to include it.");
            std::env::set_var("TAURI_CONFIG", format!(r#"{{"bundle":{{"resources":{{"{PLUGIN}":null}}}}}}"#));
        }
    }
    tauri_build::build()
}
