"""Optional GPU controls for check.py. Only the test profiles are modified."""

from copy import deepcopy
import json
import shutil

from build import package


def replace(source, before, after):
    if source.count(before) != 1:
        raise ValueError(f"review shader diagnostic insertion: {before}")
    return source.replace(before, after)


def instrument(layout):
    # Count valid texel stores, not padded lanes. Each workgroup adds its
    # clipped extent once. Culling adds one per emitted tile. This buffer is
    # cumulative for this instance, never shared with the production profiles.
    shaders = layout["shaders"]
    binding = "@group(0) @binding(4) var<storage,read_write> totals: array<atomic<u32>>;\n"
    shaders[0] = binding + replace(shaders[0], "let size = textureDimensions(field);", """
    let size = textureDimensions(field);
    if all(id % 4u == vec3u(0u)) {
        let span = min(vec3u(4u), job.hi-coord);
        atomicAdd(&totals[select(0u,1u,size.x==128u)], span.x*span.y*span.z);
    }""")
    shaders[1] = binding + replace(shaders[1], "visible[atomicAdd", "atomicAdd(&totals[2],1u); visible[atomicAdd")
    # Encode only three counters into the corner of the color target. No
    # field, geometry or indirect buffer readback, and no extra host grants.
    shaders[4] = "@group(0) @binding(1) var<storage,read> totals: array<u32>;\n" + replace(
        shaders[4], "let rd = ray(pos.xy);", """
    if pos.y < 1. && pos.x < 3. {
        return Pixel(unpack4x8unorm(totals[u32(pos.x)] | 0xff000000u),0.);
    }
    let rd = ray(pos.xy);""")
    slot = len(layout["buffers"])
    layout["buffers"].append({"size": 12, "usage": ["storage"]})
    for i in (0, 1, 2):
        layout["pipelines"][i]["bindings"].append({"binding": 4, "buffer": slot, "type": "storage"})
    layout["pipelines"][5]["bindings"].append({"binding": 1, "buffer": slot, "type": "read-only-storage"})


def profiles(out, dest):
    dest.mkdir()
    guest = dest / "volume_app.wasm"
    shutil.copyfile(out / guest.name, guest)
    base = json.loads((out / "volume.json").read_bytes())
    counted = deepcopy(base)
    instrument(counted)
    package(dest, guest, "counted", counted)
    for label, index, before, after in [
        ("coarse", 3, "return mix(d,f,smoothstep(0.063,0.33,edge))-0.5;", "return d-0.5;"),
        ("swap", 3, "illuminate(p,rd)", "illuminate(p,rd).bgr"),
        ("all-tiles", 1, "return dot(eye,inward) > dot(vec3f(1.125),abs(inward));", "return false;"),
    ]:
        variant = deepcopy(base)
        variant["shaders"][index] = replace(variant["shaders"][index], before, after)
        package(dest, guest, label, variant)
    return base


def verify(out, results, run, reports, require):
    dest = results / "profiles"
    base = profiles(out, dest)
    counts = {}

    def original(name):
        return (results / f"{name}.rgba").read_bytes()

    def diagnostic(label, variant, **kwargs):
        image = run(label, profiles=dest, variant=variant, **kwargs)
        require(reports[label]["componentSha256"] == reports["base"]["componentSha256"], "guest changed")
        return image

    for name, frames, keys in [("partial", 1, []), ("base", 2, []), ("orbit", 3, [(2, "ArrowRight")]),
                               ("single", 3, [(2, "Space")]), ("burst", 3, [(2, "KeyB")])]:
        data = diagnostic("count-" + name, "counted", frames=frames, keys=keys)
        require(data[12:] == original(name)[12:], "instrumentation altered the scene")
        counts[name] = [int.from_bytes(data[i:i+3], "little") for i in (0, 4, 8)]

    def delta(name):
        return [a-b for a, b in zip(counts[name], counts["base"])]

    coarse, fine = 96*64*64, 128*96*96
    require(counts["partial"][:2] == [coarse, fine//2], "coarse coverage or first slab missing")
    require(counts["base"][:2] == [coarse, fine], "coarse rebuilt or incomplete detail")
    require(delta("orbit")[:2] == [0, 0], "camera regenerated texels")
    require(delta("single")[:2] == [25**3, 47*47*43], "single cut lost the clipped halo")
    require(delta("burst")[:2] == [32*29*46, 61*54*85], "burst bounds changed")
    tiles = ((base["width"] + 15)//16)*((base["height"] + 15)//16)
    visible = counts["base"][2] - counts["partial"][2]
    require(0 < visible < tiles, "no tiles culled")
    require(diagnostic("all-base", "all-tiles") == original("base"), "culling lost pixels")

    # Crossing 22 -> 24 degrees moves eye X from 3.996 to 4.339 metres.
    # Compare the incrementally edited view with a fresh, unculled instance.
    keys = [(i, "ArrowRight") for i in range(2, 9)] + [(7, "KeyB")]
    moved = run("rebased", 9, keys)
    require(reports["rebased"]["response"][4:6] == [24, 0], "orbit did not cross the cell boundary")
    require(diagnostic("all-rebased", "all-tiles", restore="rebased") == moved, "rebased replica mismatch")

    low = diagnostic("coarse", "coarse")
    early, full = original("partial"), original("base")
    retained = detailed = 0
    for c, p, f in zip(*(memoryview(image).cast("I") for image in (low, early, full))):
        retained += c == p != f
        detailed += c != p == f
    require(retained > 100 and detailed > 1000, "coarse fallback or first-frame detail absent")

    # A post-lighting color edit has a known per-pixel effect, including the
    # requirement that unshaded background and cursor pixels stay unchanged.
    swapped = diagnostic("swap", "swap")
    changed = 0
    for i in range(0, len(full), 4):
        before, after = full[i:i+4], swapped[i:i+4]
        if before != after:
            require(after == before[2::-1] + before[3:], "wrong channel swap")
            changed += 1
    require(changed > len(full)//40, "no visible shader effect")

    # Equal-size, divergent replies cannot be selected by log length. Restore
    # the older one after writing the newer one, then fail closed on truncation.
    positive = run("positive", 3, [(2, "KeyF")])
    negative = original("single")
    a, b = (bytes(reports[name]["response"]) for name in ("single", "positive"))
    require(a[:-2] == b[:-2] and a[-2:] != b[-2:] and negative != positive, "not divergent replicas")
    require(run("select-old", restore="single") == negative, "wrong equal-length replica selected")
    require(run("select-new", restore="positive") == positive, "wrong fill replica selected")
    (results / "truncated.vxl").write_bytes(b[:-1])
    run("invalid", restore="truncated", reject=True)

    summary = {"cumulativeCoarseFineTiles": counts, "visibleTiles": visible, "totalTiles": tiles,
               "fullStores": coarse + fine, "singleStores": sum(delta("single")[:2]),
               "burstStores": sum(delta("burst")[:2]), "coarseRetainedPixels": retained,
               "earlyDetailPixels": detailed, "channelSwapPixels": changed}
    (results / "diagnostics.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(summary)
