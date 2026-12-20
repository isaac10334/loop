//! Shared JSON codec only. The build supplies the numeric function as a core Wasm
//! module inside the Component, never as a host callback or a runtime import.
wit_bindgen::generate!({
    inline: "package workbench:behavior; world pure { export invoke-v1: func(request: list<u8>) -> list<u8>; }",
    world: "pure",
});

#[link(wasm_import_module = "behavior")]
unsafe extern "C" {
    fn interpret(delta: f64, base: f64) -> f64;
}

#[derive(serde::Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Interpret { delta: f64, base: f64 },
}

struct Codec;
impl Guest for Codec {
    fn invoke_v1(request: Vec<u8>) -> Vec<u8> {
        let Ok(Request::Interpret { delta, base }) = serde_json::from_slice(&request) else {
            return Vec::new();
        };
        // SAFETY: the internal core link type-checks two plain f64s in and one out.
        let value = unsafe { interpret(delta, base) };
        if !value.is_finite() {
            return Vec::new();
        }
        serde_json::to_vec(&serde_json::json!({ "value": value })).unwrap()
    }
}
export!(Codec);
