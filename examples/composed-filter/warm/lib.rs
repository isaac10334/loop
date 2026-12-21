include!("../provider.rs");

fn tint(exposure: u8) -> Tint {
    Tint {
        red: exposure,
        green: exposure / 2,
        blue: 0,
    }
}
