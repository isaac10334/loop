include!("bindings.rs");
struct Guest;
impl exports::sample::measure::scale::Guest for Guest {
    fn double(value: u32) -> Result<u32, u32> {
        value.checked_mul(2).ok_or(value)
    }
}
export!(Guest);
