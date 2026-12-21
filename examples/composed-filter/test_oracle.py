import unittest

from oracle import compare, expected


class FilterOracle(unittest.TestCase):
    def test_border_and_saturation(self):
        # Top-left replicates zero twice; the right and lower samples are 11 and 23.
        self.assertEqual(expected("warm", "normal", 17)[:4], bytes([21, 12, 4, 255]))
        self.assertEqual(expected("cool", "normal", 255)[:4], bytes([4, 131, 255, 255]))
        with self.assertRaisesRegex(ValueError, "one byte"):
            expected("warm", "normal", 256)

    def test_provider_and_shader_swaps_are_observable(self):
        warm = expected("warm", "normal", 17)
        cool = expected("cool", "normal", 17)
        inverted = expected("warm", "invert", 17)
        self.assertEqual(len(warm), 836)
        self.assertEqual(warm[0::4], cool[2::4])
        self.assertEqual(warm[2::4], cool[0::4])
        self.assertEqual(inverted[3::4], bytes([255]) * 209)
        for color in range(3):
            self.assertEqual(inverted[color::4], bytes(255 - v for v in warm[color::4]))
        for wrong in (cool, inverted, warm[:-4], warm + bytes(4)):
            with self.assertRaises(ValueError):
                compare(wrong, warm)

    def test_last_pixel_mismatch_is_reported(self):
        pixels = expected("cool", "invert", 17)
        compare(pixels, pixels)
        with self.assertRaisesRegex(ValueError, r"\(18, 10\) A: expected 255, got 0"):
            compare(pixels[:-1] + bytes([0]), pixels)
