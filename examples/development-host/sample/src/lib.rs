pub fn seconds(minutes: u32) -> Option<u32> {
    minutes.checked_mul(60)
}

#[cfg(test)]
#[test]
fn boundary() {
    assert_eq!(seconds(2), Some(120));
    assert_eq!(seconds(u32::MAX), None);
}
