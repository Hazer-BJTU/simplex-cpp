#pragma once

#include <windows.h>
#include <filesystem>
#include <climits>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <boost/system/system_error.hpp>

namespace subprocess::win {

[[noreturn]] inline void fail(const char* operation, DWORD code = GetLastError()) {
    throw boost::system::system_error(code, boost::system::system_category(), operation);
}

struct Close { void operator()(HANDLE h) const noexcept { CloseHandle(h); } };
using Handle = std::unique_ptr<void, Close>;

inline std::wstring wide(std::string_view value) {
    if (value.empty()) return {};
    if (value.find('\0') != value.npos || value.size() > INT_MAX)
        throw std::invalid_argument("invalid length or embedded NUL in launch string");
    const auto size = static_cast<int>(value.size());
    const int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), size, nullptr, 0);
    if (!n) fail("decode UTF-8 launch string");
    std::wstring result(n, L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), size, result.data(), n))
        fail("decode UTF-8 launch string");
    return result;
}

} // namespace subprocess::win
