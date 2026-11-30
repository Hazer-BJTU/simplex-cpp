#include "subprocess/platform.hpp"

#include "executable/location.hpp"
#ifdef _WIN32
#include "windows/native.hpp"
#include <wincrypt.h>
#endif

namespace subprocess {

ShellInvocation platform_shell()
{
#ifdef _WIN32
    std::wstring system(MAX_PATH, L'\0');
    auto length = GetSystemDirectoryW(system.data(), static_cast<UINT>(system.size()));
    if (length >= system.size()) {
        system.resize(length);
        length = GetSystemDirectoryW(system.data(), static_cast<UINT>(system.size()));
    }
    if (!length || length >= system.size()) win::fail("locate system Windows PowerShell");
    system.resize(length);
    const auto path = (std::filesystem::path(system) / L"WindowsPowerShell/v1.0/powershell.exe").u8string();
    return {std::string(path.begin(), path.end()), {"-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"}};
#else
    for (const auto* candidate : {"/bin/bash", "/usr/bin/bash"}) {
        std::error_code ignored;
        if (std::filesystem::is_regular_file(candidate, ignored)) {
            return {candidate, {"-c"}};
        }
    }
    return {"/bin/sh", {"-c"}};
#endif
}

std::vector<std::string> ShellInvocation::arguments_for(const std::string& command) const {
    auto args = argument_prefix;
#ifdef _WIN32
    // PowerShell's -EncodedCommand accepts the exact UTF-16LE script, even
    // when it contains nested quotes, newlines or non-ASCII characters.
    const auto script = win::wide(command);
    if (script.size() > 32767) throw std::length_error("PowerShell command exceeds Windows command-line limit");
    const auto bytes = reinterpret_cast<const BYTE*>(script.data());
    const DWORD size = static_cast<DWORD>(script.size() * sizeof(wchar_t));
    constexpr DWORD flags = CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF;
    DWORD count{};
    if (!CryptBinaryToStringA(bytes, size, flags, nullptr, &count)) win::fail("size PowerShell argument");
    std::string encoded(count, '\0');
    if (!CryptBinaryToStringA(bytes, size, flags, encoded.data(), &count)) win::fail("encode PowerShell argument");
    encoded.resize(count);
    args.push_back(std::move(encoded));
#else
    args.push_back(command);
#endif
    return args;
}

std::filesystem::path executable_location(std::error_code& error)
{
    return executable::location(error);
}

std::filesystem::path executable_location()
{
    std::error_code error;
    auto result = executable_location(error);
    if (error) {
        throw std::filesystem::filesystem_error("locating running executable", error);
    }
    return result;
}

} // namespace subprocess
