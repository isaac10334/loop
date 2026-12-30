#pragma once

#include "spatial.hpp"
#include <initializer_list>
#include <limits>
#include <stdexcept>

inline void check_spatial() {
    auto require = [](bool ok, const char *reason) {
        if (!ok) throw std::runtime_error(reason);
    };
    auto sample = [&](Stereo actual, float left, float right) {
        require(actual.left == left && actual.right == right, "unexpected stereo sample");
    };

    // Relative x traverses -2, -1, 0, 1, 2. At the crossing a second
    // emitter two units ahead adds a one-frame impact to both channels.
    Stereo out[128]{};
    for (unsigned split : {1u, 2u, 3u, 5u}) {
        Mixer mix{1};
        mix.listener = {1, 0, -.5f, 0};
        require(mix.schedule(1, {0, 5, false, 1, {-1, 0, .5f, 0}}), "moving source");
        require(mix.schedule(1, {2, 3, false, 1, {0, 2, 0, 0}}), "scheduled impact");
        require(mix.render(out, split, nullptr, 0) &&
                mix.render(out + split, 6 - split, nullptr, 0), "split render");
        sample(out[0], .5f, 0);
        sample(out[1], 1, 0);
        sample(out[2], .75f, .75f);
        sample(out[3], 0, 1);
        sample(out[4], 0, .5f);
        sample(out[5], 0, 0);
        require(mix.frame() == 6 && mix.starved == 0, "impact clock");
    }

    Mixer stream{2};
    const float pcm[] = {-.5f, 1, .25f};
    require(stream.schedule(2, {1, 8, true, 1, {}}), "stream admission");
    require(stream.render(out, 3, pcm, 2), "short producer block");
    sample(out[0], 0, 0);
    sample(out[1], .5f, .5f);
    sample(out[2], 0, 0);
    require(stream.starved == 1, "short block accounting");
    // A trapped producer publishes no block. Never replay the previous samples.
    require(stream.render(out, 2, nullptr, 0), "missing producer block");
    sample(out[0], 0, 0);
    sample(out[1], 0, 0);
    require(stream.render(out, 3, pcm, 3), "stream recovery");
    sample(out[0], -.25f, -.25f);
    sample(out[1], .5f, .5f);
    sample(out[2], .125f, .125f);
    require(stream.frame() == 8 && stream.starved == 3, "stream clock");

    Mixer denied{0};
    require(!denied.schedule(0, {0, 1, false, 1, {}}) &&
            !denied.render(out, 1, nullptr, 0), "invalid generation");
    sample(out[0], 0, 0);

    Mixer pool{3};
    const float nan = std::numeric_limits<float>::quiet_NaN();
    require(!pool.render(out, 129, nullptr, 0) && pool.frame() == 0, "oversize render");
    require(!pool.schedule(3, {0, 1, false, nan, {}}) &&
            !pool.schedule(3, {0, 1, false, 1, {nan, 0}}), "nonfinite input");
    Voice burst{0, 128, false, 1, {}};
    require(!pool.schedule(3, {1, 1, false, 1, {}}), "empty interval accepted");
    for (int i = 0; i < 8; ++i) require(pool.schedule(3, burst), "early voice refusal");
    require(!pool.schedule(3, burst), "voice overflow");
    require(pool.render(out, 128, nullptr, 0), "full block");
    sample(out[127], 1, 1);
    require(!pool.schedule(3, {127, 129, false, 1, {}}), "late event accepted");
    Voice next{128, 129, false, 1, {}};
    require(pool.schedule(3, next), "expired voice not recycled");
    pool.close();
    require(!pool.schedule(3, next) && !pool.render(out, 1, nullptr, 0) &&
            pool.frame() == 128, "revoked mixer advanced");
    sample(out[0], 0, 0);

    Mixer restarted{4};
    require(!restarted.schedule(3, burst), "stale generation accepted");
    require(restarted.schedule(4, burst) && restarted.render(out, 1, nullptr, 0) &&
            restarted.frame() == 1, "restart failed");
    sample(out[0], .5f, .5f);
}
