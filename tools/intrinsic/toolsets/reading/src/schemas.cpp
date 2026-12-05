#include "tools/intrinsic/reading/schemas.hpp"
#include "subprocess/platform.hpp"

#include "extensions/schema_root.hpp"
#include <system_error>

#ifndef SIMPLEX_READING_SCHEMA_DIR
#error "tools_intrinsic_reading requires SIMPLEX_READING_SCHEMA_DIR"
#endif

namespace tools::intrinsic::reading {

std::filesystem::path schema_directory()
{
    if (const auto directory = extension::schema_root_override("SIMPLEX_READING_SCHEMA_DIR"); !directory.empty()) {
        return directory;
    }
    std::error_code error;
    // Locate the host executable, not the tool library. If lookup or the
    // installed directory fails, keep the build-time schema path as fallback.
    const auto executable = subprocess::executable_location(error);
    if (!error && !executable.empty()) {
        const auto installed = executable.parent_path() / "schemas" / "reading";
        if (std::filesystem::is_directory(installed, error)) {
            return installed;
        }
    }
    return std::filesystem::path(u8"" SIMPLEX_READING_SCHEMA_DIR);
}

} // namespace tools::intrinsic::reading
