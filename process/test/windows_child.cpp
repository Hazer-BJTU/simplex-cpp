#include <windows.h>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <thread>
#include <nlohmann/json.hpp>

namespace fs = std::filesystem;
using namespace std::chrono_literals;

std::string utf8(const fs::path& value) {
    const auto bytes = value.u8string();
    return {bytes.begin(), bytes.end()};
}

int wmain(int argc, wchar_t** argv) {
    if (argc < 2) return 2;
    const std::wstring_view mode(argv[1]);
    if (mode == L"check-handle" && argc == 3) {
        SetEvent(reinterpret_cast<HANDLE>(std::stoull(argv[2])));
        return 0;
    }
    if (mode == L"inspect") {
        auto args = nlohmann::json::array();
        for (int i = 2; i < argc; ++i) args.push_back(utf8(argv[i]));
        nlohmann::json result{{"arguments", args}, {"cwd", utf8(fs::current_path())},
                              {"command_line", utf8(GetCommandLineW())}};
        for (auto key : {L"PATH", L"SIMPLEX_PIPE_PARENT", L"SIMPLEX_PIPE_ITEM"}) {
            const auto* value = _wgetenv(key);
            result[utf8(key)] = value ? nlohmann::json(utf8(value)) : nlohmann::json(nullptr);
        }
        std::cout << result.dump();
        std::cerr << "diagnostic";
        return 259; // STILL_ACTIVE is also a legal exit status once the handle is signalled.
    }
    if (mode == L"sleep") { std::this_thread::sleep_for(15s); return 0; }
    if (mode == L"hold") {
        const auto limit = std::chrono::steady_clock::now() + 15s;
        while (!fs::exists(L"release") && std::chrono::steady_clock::now() < limit)
            std::this_thread::sleep_for(10ms);
        return 0;
    }
    if (mode == L"descendant") {
        STARTUPINFOW si{};
        si.cb = sizeof(si);
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        PROCESS_INFORMATION pi{};
        std::wstring command = L"\"" + std::wstring(argv[0]) + L"\" hold";
        if (!CreateProcessW(argv[0], command.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW,
                            nullptr, nullptr, &si, &pi)) return 3;
        std::cout << pi.dwProcessId << std::flush;
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return 12;
    }
    return 4;
}
