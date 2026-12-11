//! `cargo run -p xtask -- bindgen <input.wasm> <out-dir>`: wasm-bindgen's glue for the engine's
//! module (target `web`: an ES module the app's Worker and Bun/Node both load, given the bytes).

use std::path::PathBuf;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [cmd, input, out] if cmd == "bindgen" => {
            let mut b = wasm_bindgen_cli_support::Bindgen::new();
            b.input_path(PathBuf::from(input))
                .web(true)
                .expect("web target")
                .typescript(true)
                .out_name("allo_engine");
            b.generate(PathBuf::from(out)).unwrap_or_else(|e| {
                eprintln!("wasm-bindgen failed: {e:?}");
                std::process::exit(1)
            });
        }
        _ => {
            eprintln!("usage: xtask bindgen <input.wasm> <out-dir>");
            std::process::exit(2);
        }
    }
}
