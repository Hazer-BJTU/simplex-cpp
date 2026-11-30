#pragma once
#include "tools/intrinsic/editing/export.hpp"

#include <filesystem>

namespace tools::intrinsic::editing {

/** Environment override, installed executable-relative directory, source path. */
[[nodiscard]] SIMPLEX_EDITING_TOOLS_API std::filesystem::path schema_directory();

} // namespace tools::intrinsic::editing
