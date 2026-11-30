#include "native.hpp"

namespace subprocess::detail {

namespace {
std::string utf8(std::wstring_view text) {
    if (text.empty()) return {};
    const auto length = static_cast<int>(text.size());
    const int size = WideCharToMultiByte(CP_UTF8, 0, text.data(), length, nullptr, 0, nullptr, nullptr);
    std::string bytes(size, '\0');
    if (!size || !WideCharToMultiByte(CP_UTF8, 0, text.data(), length, bytes.data(), size, nullptr, nullptr))
        return {};
    return bytes;
}
}

// An invalid UTF-8 argument can itself cause launch to fail. Keep the
// original bytes in the exception accessors, and make its rendering safe
// to place in a model request. Win32 system messages are already UTF-8.
std::string utf8_process_diagnostic(std::string text) {
    if (text.empty()) return text;
    if (text.size() > INT_MAX) return "Process diagnostic exceeds the Windows string limit";
    const auto length = static_cast<int>(text.size());
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), length, nullptr, 0))
        return text;
    const int size = MultiByteToWideChar(CP_UTF8, 0, text.data(), length, nullptr, 0);
    std::wstring repaired(size, L'\0');
    if (!size || !MultiByteToWideChar(CP_UTF8, 0, text.data(), length, repaired.data(), size))
        return "Invalid process diagnostic";
    return utf8(repaired);
}

std::string windows_error_text(const boost::system::error_code& ec) {
    const auto standard = static_cast<std::error_code>(ec);
    if (ec.category() != boost::system::system_category() && standard.category() != std::system_category()) {
        std::string result = std::string(standard.category().name()) + " error " + std::to_string(ec.value());
        if (ec.category() == boost::system::generic_category() || standard.category() == std::generic_category()) {
            wchar_t message[256]{};
            if (_wcserror_s(message, ec.value()) == 0)
                result += ": " + utf8(message);
        }
        return result;
    }

    std::string result = "Win32 error " + std::to_string(ec.value());
    wchar_t* buffer{};
    const DWORD count = FormatMessageW(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS
        | FORMAT_MESSAGE_ALLOCATE_BUFFER, nullptr, static_cast<DWORD>(ec.value()), 0,
        reinterpret_cast<LPWSTR>(&buffer), 0, nullptr);
    std::unique_ptr<void, decltype(&LocalFree)> owner(buffer, LocalFree);
    if (count) {
        std::wstring_view message(buffer, count);
        const auto last = message.find_last_not_of(L"\r\n ");
        if (last != message.npos) {
            const auto text = utf8(message.substr(0, last + 1));
            if (!text.empty()) result += ": " + text;
        }
    }
    return result;
}

} // namespace subprocess::detail
