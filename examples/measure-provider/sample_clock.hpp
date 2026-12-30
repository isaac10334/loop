#pragma once
#include <algorithm>
#include <cstdint>

// Single render owner. Stop dispatch before destroying the generation.
class SampleClock {
    std::uint64_t next = 0;
    bool closed = false;

public:
    std::uint64_t frame() const noexcept { return next; }
    bool active() const noexcept { return !closed; }
    void close() noexcept { closed = true; }

    template<class Sample, class Render>
    bool render(Sample *out, unsigned count, Render sample) noexcept {
        if (closed) {
            std::fill_n(out, count, Sample{});
            return false;
        }
        for (unsigned i = 0; i < count; ++i, ++next)
            out[i] = sample(next, i);
        return true;
    }
};
