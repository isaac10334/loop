// The next round depends on the previous result. Both passes contribute
// to the output, with the same total number of rounds per pixel.
fn scramble(input: u32) -> u32 {
    var x = input;
    for (var i = 0u; i < rounds; i++) {
        x = (x ^ (x >> 16u)) * 0x7feb352du;
        x = (x ^ (x >> 15u)) * 0x846ca68bu;
    }
    return x;
}
