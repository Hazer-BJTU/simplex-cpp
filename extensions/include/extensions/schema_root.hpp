#pragma once

#include <cstdlib>
#include <filesystem>

namespace extension {

// An empty or unset override selects the executable-relative schema directory.
#ifdef _WIN32
std::filesystem::path schema_root_override(const char* variable);
#else
inline std::filesystem::path schema_root_override(const char* variable) {
    const char* value = std::getenv(variable);
    return value ? value : "";
}
#endif

} // namespace extension
