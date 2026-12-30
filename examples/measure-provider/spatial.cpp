#include "spatial_checks.hpp"
#include <iostream>
#include <optional>
#include <string>
#include <string_view>
#include <vector>
#ifdef _WIN32
#include "silent_device.hpp"
#endif

// One deterministic route. Only the host owns storage, device and clock lifetime.
struct Route {
    std::optional<Mixer> mixer;
    std::vector<float> wind;
    std::vector<Stereo> output;
    unsigned generation;

    explicit Route(unsigned id) : generation(id) {}

    void prepare(unsigned rate) {
        const unsigned length = 3 * rate;
        output.resize(length);
        wind.resize(length);
        unsigned seed = 7;
        float level = 0;
        for (auto &value : wind) {
            seed = seed * 1664525u + 1013904223u;
            level += .05f * (float(seed >> 16) / 32768.f - 1 - level);
            value = level;
        }
        Mixer &m = mixer.emplace(generation);
        m.listener = {1, 0, -1.f / rate, 0};
        const unsigned hit = rate + 1;
        if (!m.schedule(generation, {0, length, true, .5f, {-2, 1, 2.f / rate, 0}}) ||
            !m.schedule(generation, {hit, hit + 1, false, .5f, {1, 0}}) ||
            !m.schedule(generation, {hit, hit + 7, false, -.25f, {-1, 0}}))
            throw std::runtime_error("route admission failed");
    }

    bool refill(unsigned frames, unsigned quantum) noexcept {
        while (frames) {
            const unsigned n = std::min(frames, quantum);
            const auto at = mixer->frame();
            if (at + n > output.size() ||
                !mixer->render(output.data() + at, n, wind.data() + at, n))
                return false;
            frames -= n;
        }
        return true;
    }

    void verify(unsigned rate) {
        mixer->close();
        Route reference{generation};
        reference.prepare(rate);
        if (!reference.refill(3 * rate, 128)) throw std::runtime_error("offline refill failed");
        if (mixer->frame() != output.size() || mixer->starved || output.size() != reference.output.size())
            throw std::runtime_error("incomplete render");
        for (size_t i = 0; i < output.size(); ++i) {
            auto a = output[i], b = reference.output[i];
            if (a.left != b.left || a.right != b.right)
                throw std::runtime_error("sample mismatch at " + std::to_string(i));
        }
        std::cout << "stereo generation " << generation << " rate " << rate
                  << " frames " << output.size() << " max_error 0 starvation 0\n";
    }
};

int main(int argc, char **argv) try {
    check_spatial();
    if (argc == 1) {
        for (unsigned rate : {44100u, 48000u}) {
            Route route{1};
            route.prepare(rate);
            if (!route.refill(3 * rate, 97)) throw std::runtime_error("split refill failed");
            route.verify(rate);
        }
        return 0;
    }
#ifdef _WIN32
    if (argc == 2 && std::string_view(argv[1]) == "--silent-device") {
        for (unsigned id : {1u, 2u}) {
            Route route{id};
            unsigned rate = 0;
            silent_device([&](unsigned hz, unsigned frames, unsigned) {
                if (!frames) {
                    rate = hz;
                    route.prepare(rate);
                    return true;
                }
                return route.refill(frames, 128);
            });
            route.verify(rate);
        }
        return 0;
    }
#else
    (void)argv;
#endif
    throw std::runtime_error("expected no arguments or --silent-device on Windows");
} catch (const std::exception &error) {
    std::cerr << error.what() << '\n';
    return 1;
}
