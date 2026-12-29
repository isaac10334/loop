///|
pub fn run() -> UInt {
  let swatch = @colors.open(42U)
  let result = @colors.value(swatch) + @colors.value(swatch)
  swatch.drop()
  result
}
