"""Independent CPU reference. No Component, program or shader is loaded."""

import argparse
from pathlib import Path

WIDTH, HEIGHT = 19, 11
PROVIDERS = ("warm", "cool")
SHADERS = ("normal", "invert")


def expected(provider, shader, exposure):
    if not 0 <= exposure <= 255:
        raise ValueError("exposure must fit in one byte")
    if provider not in PROVIDERS or shader not in SHADERS:
        raise ValueError("unknown filter")
    bias = (exposure, exposure // 2, 0)
    if provider == "cool":
        bias = bias[::-1]

    # Generate each scanline as an arithmetic progression; replicate its ends.
    rows = []
    for y in range(HEIGHT):
        start, step = 23 * y, 11 + 3 * y
        row = [v % 256 for v in range(start, start + WIDTH * step, step)]
        rows.append([row[0], *row, row[-1]])
    rows = [rows[0], *rows, rows[-1]]

    output = bytearray()
    for y in range(1, HEIGHT + 1):
        above, row, below = rows[y - 1 : y + 2]
        for x in range(1, WIDTH + 1):
            neighbors = above[x] + below[x] + row[x - 1] + row[x + 1]
            gray = (row[x] * 4 + neighbors) // 8
            for add in bias:
                value = min(255, gray + add)
                output.append(255 - value if shader == "invert" else value)
            output.append(255)
    return bytes(output)


def compare(actual, reference):
    if len(actual) != len(reference):
        raise ValueError(f"expected {len(reference)} bytes, got {len(actual)}")
    for i, (got, want) in enumerate(zip(actual, reference)):
        if got != want:
            y, x = divmod(i // 4, WIDTH)
            raise ValueError(f"pixel ({x}, {y}) {'RGBA'[i % 4]}: expected {want}, got {got}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("readback", type=Path, help="tightly packed, top-to-bottom RGBA8")
    parser.add_argument("--provider", choices=PROVIDERS, default="warm")
    parser.add_argument("--shader", choices=SHADERS, default="normal")
    parser.add_argument("--exposure", type=int, default=17)
    args = parser.parse_args()
    try:
        reference = expected(args.provider, args.shader, args.exposure)
        compare(args.readback.read_bytes(), reference)
    except ValueError as error:
        parser.error(str(error))
    print(f"Matched all {WIDTH * HEIGHT} pixels")
