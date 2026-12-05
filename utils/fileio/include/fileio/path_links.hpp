#pragma once
#include "fileio/export.hpp"
#include <filesystem>

namespace fileio {
/** Return the complete root, including the share or extended-length volume on Windows. */
SIMPLEX_FILEIO_API std::filesystem::path volume_root(const std::filesystem::path& path);
/** Inspect existing components of an absolute path without following a link.
 * On Windows every reparse tag counts as a link. Missing suffixes are allowed.
 * Callers serialize subsequent operations on the managed namespace.
 */
SIMPLEX_FILEIO_API bool has_link_component(const std::filesystem::path& path);
}
