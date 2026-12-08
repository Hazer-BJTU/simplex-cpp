#pragma once

#include "native.hpp"
#include <vector>

namespace subprocess::win {

inline constexpr std::size_t command_line_limit = 32767; // UTF-16 code units, including NUL

// Quote literal argv with the Windows CRT rules. Use the same layout for
// PowerShell's size check and the mutable buffer passed to CreateProcessW.
inline std::wstring command_line(const std::filesystem::path& executable,
                                 const std::vector<std::string>& arguments) {
    std::wstring line = L"\"" + executable.native() + L"\"";
    for (const auto& argument : arguments) {
        const auto value = wide(argument);
        line += L' ';
        // wsl.exe reads switches such as -d and --exec from the raw command line.
        if (!value.empty() && value.find_first_of(L" \t\r\n\v\f\"") == value.npos) {
            line += value;
            continue;
        }
        line += L'"';
        std::size_t slashes = 0;
        for (wchar_t c : value) {
            if (c == L'\\') { ++slashes; continue; }
            line.append(c == L'"' ? 2 * slashes + 1 : slashes, L'\\');
            line += c;
            slashes = 0;
        }
        line.append(2 * slashes, L'\\');
        line += L'"';
    }
    return line;
}

} // namespace subprocess::win
