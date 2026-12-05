#pragma once
#include <filesystem>

namespace manager {
bool is_metadata_name(const std::filesystem::path& component);
// Create with a protected inheritable DACL, or validate the existing directory.
// Validation accepts a missing path when create is false (prepare/recovery).
void private_managed_directory(const std::filesystem::path& path, bool create);
}
