#pragma once

#include <filesystem>
#include <string>
#include <string_view>

namespace textformat {

inline std::filesystem::path path_from_utf8(std::string_view text) {
#ifdef _WIN32
    return std::filesystem::path(std::u8string(text.begin(), text.end()));
#else
    return std::filesystem::path(text);
#endif
}

inline std::string diagnostic_path(const std::filesystem::path& path) {
#ifdef _WIN32
    const auto utf8 = path.u8string();
    return {utf8.begin(), utf8.end()};
#else
    return path.native();
#endif
}

} // namespace textformat
