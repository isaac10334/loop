#pragma once

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <audioclient.h>
#include <mmdeviceapi.h>
#include <wrl/client.h>

#include <algorithm>
#include <chrono>
#include <cstring>
#include <cmath>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

struct unsupported_device : std::runtime_error {
    using std::runtime_error::runtime_error;
};

// Explicit host probe. The mixer never receives an endpoint pointer, even on failure.
template<class Render>
void silent_device(Render render) {
    using Microsoft::WRL::ComPtr;
    using Timer = std::chrono::steady_clock;
    using Micros = std::chrono::duration<double, std::micro>;
    auto check = [](HRESULT hr) {
        if (FAILED(hr)) throw std::runtime_error("WASAPI HRESULT " + std::to_string(hr));
    };
    check(CoInitializeEx(nullptr, COINIT_MULTITHREADED));
    struct Apartment { ~Apartment() { CoUninitialize(); } } apartment;
    std::unique_ptr<void, decltype(&CloseHandle)> event(CreateEventW(nullptr, FALSE, FALSE, nullptr),
                                                       CloseHandle);
    if (!event) throw std::runtime_error("Cannot create audio event");
    ComPtr<IMMDeviceEnumerator> devices;
    ComPtr<IMMDevice> endpoint;
    ComPtr<IAudioClient> client;
    check(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_INPROC_SERVER,
                           IID_PPV_ARGS(devices.GetAddressOf())));
    check(devices->GetDefaultAudioEndpoint(eRender, eConsole, endpoint.GetAddressOf()));
    check(endpoint->Activate(__uuidof(IAudioClient), CLSCTX_INPROC_SERVER, nullptr,
                             reinterpret_cast<void **>(client.GetAddressOf())));
    WAVEFORMATEX *fmt = nullptr;
    check(client->GetMixFormat(&fmt));
    std::unique_ptr<WAVEFORMATEX, decltype(&CoTaskMemFree)> format(fmt, CoTaskMemFree);
    const unsigned rate = fmt->nSamplesPerSec;
    if (!rate || rate > 384000)
        throw unsupported_device("Expected a device rate up to 384 kHz");
    // Request a stereo stream even on a surround or integer endpoint. Leave
    // channel mapping and format conversion to the shared Windows engine.
    WAVEFORMATEX stereo{WAVE_FORMAT_IEEE_FLOAT, 2, rate, rate * 8, 8, 32, 0};
    const DWORD flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM;
    REFERENCE_TIME period;
    check(client->GetDevicePeriod(&period, nullptr));
    const auto init = client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 3 * period, 0, &stereo, nullptr);
    if (init == AUDCLNT_E_UNSUPPORTED_FORMAT) throw unsupported_device("Stereo unavailable");
    check(init);
    check(client->SetEventHandle(event.get()));
    UINT32 capacity;
    check(client->GetBufferSize(&capacity));
    ComPtr<IAudioRenderClient> sink;
    ComPtr<IAudioClock> clock;
    check(client->GetService(IID_PPV_ARGS(sink.GetAddressOf())));
    check(client->GetService(IID_PPV_ARGS(clock.GetAddressOf())));
    UINT64 frequency;
    check(clock->GetFrequency(&frequency));
    if (!frequency || !capacity) throw unsupported_device("Invalid audio clock or buffer");
    auto silence = [&](UINT32 count) {
        BYTE *data;
        check(sink->GetBuffer(count, &data));
        std::memset(data, 0, size_t(count) * stereo.nBlockAlign);
        check(sink->ReleaseBuffer(count, AUDCLNT_BUFFERFLAGS_SILENT));
    };

    struct Refill {
        UINT64 position, timestamp;
        UINT32 padding, count;
        double wake_us, mix_us, service_us;
        HRESULT accuracy;
    };
    std::vector<Refill> trace(8192);
    size_t used = 0;
    unsigned frames = 0;
    if (!render(rate, 0, capacity)) throw std::runtime_error("Invalid setup");
    silence(capacity);
    auto start = Timer::now();
    check(client->Start());
    struct Running {
        IAudioClient *stream;
        ~Running() { if (stream) stream->Stop(); }
    } running{client.Get()};
    while (frames < 3 * rate) {
        if (WaitForSingleObject(event.get(), 2000) != WAIT_OBJECT_0 ||
            Timer::now() - start > std::chrono::seconds(6))
            throw std::runtime_error("Audio device stalled");
        auto wake = Timer::now();
        UINT32 padding;
        check(client->GetCurrentPadding(&padding));
        if (padding == capacity) continue;
        if (padding > capacity || used == trace.size())
            throw unsupported_device("Invalid padding or exhausted timing trace");
        auto &row = trace[used++];
        row.wake_us = Micros(wake - start).count();
        row.padding = padding;
        row.count = std::min(capacity - padding, 3 * rate - frames);
        row.accuracy = clock->GetPosition(&row.position, &row.timestamp);
        check(row.accuracy);
        auto before = Timer::now();
        if (!render(rate, row.count, capacity)) throw std::runtime_error("Invalid refill");
        row.mix_us = Micros(Timer::now() - before).count();
        silence(row.count);
        row.service_us = Micros(Timer::now() - wake).count();
        frames += row.count;
    }
    check(client->Stop());
    running.stream = nullptr;

    unsigned empty = 0, gaps = 0, misses = 0;
    std::vector<double> costs;
    std::cout << "wake_us,position,qpc_100ns,padding,frames,mix_us,service_us,clock_status\n";
    for (size_t i = 0; i < used; ++i) {
        auto &r = trace[i];
        if (i && r.position < trace[i-1].position) throw std::runtime_error("Clock regressed");
        empty += !r.padding;
        gaps += i && r.wake_us - trace[i-1].wake_us > 1.5 * period / 10;
        misses += r.service_us >= 1e6 * r.padding / rate;
        costs.push_back(r.mix_us);
        std::cout << r.wake_us << ',' << r.position << ',' << r.timestamp << ',' << r.padding
                  << ',' << r.count << ',' << r.mix_us << ',' << r.service_us << ','
                  << r.accuracy << '\n';
    }
    const auto &last = trace[used-1];
    if (last.position == trace.front().position) throw std::runtime_error("Clock stalled");
    const auto consumed = frames - last.count + capacity - last.padding;
    const double device_frames = double(last.position) * rate / frequency;
    const double skew = consumed - device_frames;
    std::sort(costs.begin(), costs.end());
    std::cout << "WASAPI silent rate " << rate << " period_100ns " << period
              << " endpoint_channels " << fmt->nChannels << " capacity " << capacity << " frequency " << frequency
              << " rendered " << frames << " consumed " << consumed
              << " device_frames " << device_frames << " skew_frames " << skew
              << " empty " << empty << " gaps " << gaps << " misses " << misses
              << " mix_us(p99.9,max) " << costs[used - 1 - used/1000] << ' ' << costs.back() << '\n';
    // Allow one queued buffer and one engine period for startup and sampling phase.
    if (std::abs(skew) > capacity + period * 1e-7 * rate)
        throw std::runtime_error("Device and refill clocks disagree");
}
