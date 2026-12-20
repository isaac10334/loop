const GAIN: f64 = 1.0;

#[unsafe(no_mangle)]
pub extern "C" fn interpret(delta: f64, base: f64) -> f64 {
    base + delta * GAIN
}
