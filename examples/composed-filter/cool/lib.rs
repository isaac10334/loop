include!("../provider.rs");

fn tint(exposure: u8) -> Tint {
    Tint {
        red: 0,
        green: exposure / 2,
        blue: exposure,
    }
}
