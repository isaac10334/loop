# Sparse window

Excavate a cell, change the size of the surrounding world and return to the same edit. Use a CLI supporting `spatial-game`. Follow the [Orbit Yard setup](../orbit-yard/README.md) using this directory instead of `orbit-yard`.

| Input | Effect |
| --- | --- |
| E | Toggle the center site's 6.25 cm square. The site stays put when you travel. |
| Space | Cycle the world width: 8, 32 and 128 one-metre chunks. |
| R | Switch between two independent sites anchored at zero and 2³⁸ metres. |
| A / D | Turn the camera. |
| W / S | Travel along X. Travel or shrinking past a boundary is refused. |

This is one analytic horizontal slice, not a volume renderer. The signed, half-open cubes contain 512, 32,768 or 2,097,152 chunks (1×, 64×, 4096×). A chunk has 16³ addressable cells. All other Y layers are empty. Outside the cube, sampling returns missing, not empty. Only one authored site per anchor is editable.

The visible window is always 8×8 chunks. Its 16,384 quads use 65,536 vertices, 98,304 indices and one placement. Empty and missing cells occupy degenerate slots. A visible edit updates four vertices. At the center, changing world size reuses the mesh. Switching sites compares the two local edit flags. It sends four vertices only if the visible square differs, otherwise none. Traveling to another chunk or changing the scale away from the center can replace the window. The guest never allocates the surrounding volume.

Compare the same [input](input.json) with and without `LOOP_RESIDENT_FULL=1`. At the center the complete geometry should be identical across all three sizes. The forced run must actually regenerate the window. Compare pixel outputs and upload counters separately from tick counts. Checkpoints store the scalar view, scale, site, two edit flags and revision, not the mesh.
