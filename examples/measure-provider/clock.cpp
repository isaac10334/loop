#include "sample_clock.hpp"
#include <array>
#include <chrono>
#include <cmath>
#include <iostream>
#include <thread>

using Clock = std::chrono::steady_clock;
using Seconds = std::chrono::duration<double>;
constexpr int quantum = 128, blocks = 1024;
using Output = std::array<float, quantum * blocks>;

struct Voice {
    SampleClock clock;
    float gain = 1;

    bool render(float *out) {
        return clock.render(out, quantum, [this](std::uint64_t frame, unsigned) {
            if (frame == 256) gain = .5f;
            if (frame == 385) gain = -.25f;
            if (frame == 1000 * quantum) gain = .75f;
            return frame >= 129 && frame < 1023 * quantum + 7 ? gain : 0;
        });
    }
};

int main() {
    static Output offline{}, live{};
    Voice source;
    for (int i = 0; i < blocks; ++i) source.render(offline.data() + i * quantum);
    for (int rate : {44100, 48000}) {
        Voice voice;
        std::array<double, blocks> cost{}, jitter{};
        double period = double(quantum) / rate, drift = 0;
        int misses = 0;
        for (int half = 0; half < 2; ++half) {
            if (half) {
                std::this_thread::sleep_for(std::chrono::milliseconds(80));
                if (voice.clock.frame() != blocks / 2 * quantum) return 1;
            }
            auto start = Clock::now();
            for (int j = 0; j < blocks / 2; ++j) {
                int i = j + half * blocks / 2;
                auto due = start + Seconds(j * period);
                std::this_thread::sleep_until(due);
                auto before = Clock::now();
                if (!voice.render(live.data() + i * quantum)) return 1;
                auto end = Clock::now();
                cost[i] = Seconds(end - before).count();
                jitter[i] = Seconds(before - due).count();
                misses += end > due + Seconds(period);
                if (j == blocks / 2 - 1) drift += jitter[i] - jitter[i-j];
            }
        }
        if (live != offline) return 1;
        voice.clock.close();
        std::array<float, quantum> scratch{};
        scratch.fill(1);
        if (voice.render(scratch.data()) ||
            std::any_of(scratch.begin(), scratch.end(), [](float x) { return x != 0; })) return 1;
        std::sort(cost.begin(), cost.end());
        std::sort(jitter.begin(), jitter.end());
        std::cout << rate << " cost_us(p99.9,max) " << cost[1022]*1e6 << ' '
                  << cost.back()*1e6 << " lateness_us(p99.9,max) "
                  << jitter[1022]*1e6 << ' ' << jitter.back()*1e6 << " drift_us " << drift*1e6 << " misses " << misses << '\n';
    }
    // Export every transition for an independent check against the requested graph.
    for (int i = 0; i < int(offline.size()); ++i)
        if (!i || offline[i] != offline[i-1]) std::cout << i << ' ' << offline[i] << '\n';
}
