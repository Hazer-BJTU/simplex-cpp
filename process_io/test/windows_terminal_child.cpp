#include <windows.h>
#include <string>
#include <string_view>

namespace {
bool print(HANDLE stream, std::wstring_view value) {
    DWORD written{};
    return WriteConsoleW(stream, value.data(), static_cast<DWORD>(value.size()), &written, nullptr)
        && written == value.size();
}

std::wstring size_of(HANDLE output) {
    CONSOLE_SCREEN_BUFFER_INFO info{};
    if (!GetConsoleScreenBufferInfo(output, &info)) return L"unknown";
    const auto& window = info.srWindow;
    return std::to_wstring(window.Right - window.Left + 1) + L"x"
         + std::to_wstring(window.Bottom - window.Top + 1);
}
}

int wmain(int argc, wchar_t** argv) {
    auto input = GetStdHandle(STD_INPUT_HANDLE);
    auto output = GetStdHandle(STD_OUTPUT_HANDLE);
    auto error = GetStdHandle(STD_ERROR_HANDLE);
    DWORD input_mode{}, mode{};
    if (!GetConsoleMode(input, &input_mode) || !GetConsoleMode(output, &mode) || !GetConsoleMode(error, &mode))
        return 2;
    if (argc < 2) return 3;
    const std::wstring_view action(argv[1]);
    if (action == L"probe") return print(output, L"console-ok\r\n") ? 0 : 4;
    if (action == L"descendant" && argc == 3) {
        STARTUPINFOW startup{sizeof(startup)};
        PROCESS_INFORMATION child{};
        std::wstring command = L"\"" + std::wstring(argv[0]) + L"\" wait " + argv[2];
        if (!CreateProcessW(argv[0], command.data(), nullptr, nullptr, FALSE, 0, nullptr, nullptr, &startup, &child))
            return 5;
        CloseHandle(child.hThread);
        CloseHandle(child.hProcess);
        return 0;
    }
    if (action == L"wait" && argc == 3) {
        auto event = OpenEventW(SYNCHRONIZE, FALSE, argv[2]);
        if (!event) return 6;
        print(output, L"descendant-ready\r\n");
        const auto wait = WaitForSingleObject(event, 10000);
        CloseHandle(event);
        return wait == WAIT_OBJECT_0 && print(error, L"late-output\r\n") ? 0 : 7;
    }
    if (action != L"interact") return 8;
    if (!SetConsoleMode(input, (input_mode | ENABLE_LINE_INPUT) & ~ENABLE_ECHO_INPUT)) return 9;
    if (!print(output, L"ready-" + size_of(output) + L"\r\n")) return 10;
    wchar_t buffer[128];
    DWORD count{};
    if (!ReadConsoleW(input, buffer, 128, &count, nullptr)) return 11;
    std::wstring line(buffer, count);
    line.erase(line.find_last_not_of(L"\r\n") + 1);
    if (!print(output, L"reply-" + line + L"\r\n")) return 12;
    return print(error, L"stderr-" + size_of(output) + L"\r\n") ? 17 : 13;
}
