#pragma once

#include <filesystem>
#include <string>

namespace textformat {

inline std::string diagnostic_path(const std::filesystem::path& path) {
#ifdef _WIN32
    const auto utf8 = path.u8string();
    return {utf8.begin(), utf8.end()};
#else
    return path.native();
#endif
}

} // namespace textformat
