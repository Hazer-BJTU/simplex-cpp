#pragma once
#include <filesystem>

namespace persistence::sqlite_files {
bool create_private(const std::filesystem::path& path);
void restrict_access(const std::filesystem::path& path);
void sync_directory(const std::filesystem::path& path);
void discard_file(const std::filesystem::path& path) noexcept;
}
