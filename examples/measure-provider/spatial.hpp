#pragma once
#include "sample_clock.hpp"
#include <array>
#include <cmath>

struct Motion {
    float x = 0, z = 0, dx = 0, dz = 0;

    bool valid() const noexcept {
        return std::isfinite(x) && std::isfinite(z) && std::isfinite(dx) && std::isfinite(dz);
    }
};

struct Voice {
    std::uint64_t start, end;
    bool streaming;
    float gain;
    Motion source;
};

struct Stereo {
    float left, right;
};

// The host serializes schedule, motion changes, render and close on one owner.
// One borrowed mono bus per block. Voices can also gate a constant pulse.
class Mixer {
    const unsigned generation;
    SampleClock clock;
    std::array<Voice, 8> voices{};

public:
    explicit Mixer(unsigned id) : generation(id) {}
    Mixer(const Mixer &) = delete;
    Motion listener{};
    std::uint64_t starved = 0;

    auto frame() const noexcept { return clock.frame(); }
    void close() noexcept { clock.close(); }

    bool schedule(unsigned id, Voice voice) noexcept {
        if (!id || generation != id || !clock.active() || voice.start < frame() ||
            voice.end <= voice.start || !voice.source.valid() ||
            !std::isfinite(voice.gain) || std::abs(voice.gain) > 1)
            return false;
        for (auto &slot : voices) {
            if (slot.end <= frame()) {
                slot = voice;
                return true;
            }
        }
        return false;
    }

    // A rejected oversized block stays with the caller. Never scan unbounded output.
    bool render(Stereo *out, unsigned count, const float *stream, unsigned available) noexcept {
        if (!out || count > 128) return false;
        if (!generation || !listener.valid()) {
            std::fill_n(out, count, Stereo{});
            return false;
        }
        return clock.render(out, count, [&](std::uint64_t t, unsigned i) {
            Stereo sum{};
            bool missing = false;
            for (const auto &v : voices) {
                if (t < v.start || t >= v.end) continue;
                float input = 1;
                if (v.streaming) {
                    if (!stream || i >= available || !std::isfinite(stream[i])) {
                        missing = true;
                        continue;
                    }
                    input = std::clamp(stream[i], -1.f, 1.f);
                }
                const auto &s = v.source;
                const double x = double(s.x) - listener.x + (double(s.dx) - listener.dx) * t;
                const double z = double(s.z) - listener.z + (double(s.dz) - listener.dz) * t;
                const double distance = std::max(1., std::sqrt(x*x + z*z));
                const double pan = std::clamp(x / distance, -1., 1.);
                const double level = input * v.gain * .5 / distance;
                sum.left += float(level * (1 - pan));
                sum.right += float(level * (1 + pan));
            }
            starved += missing;
            return Stereo{std::clamp(sum.left, -1.f, 1.f), std::clamp(sum.right, -1.f, 1.f)};
        });
    }
};
