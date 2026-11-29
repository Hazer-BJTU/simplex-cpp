#include "fileio/child_path.hpp"
#include <stdexcept>
#ifdef _WIN32
#include "windows/path.hpp"
#endif

namespace fileio {

std::filesystem::path child_path(
    const std::filesystem::path& root, std::string_view relative) {
#ifdef _WIN32
    const std::filesystem::path child(std::u8string(relative.begin(), relative.end()));
#else
    const std::filesystem::path child(relative);
#endif
    if (relative.empty() || relative.find('\0') != std::string_view::npos
        || child.has_root_directory() || child.has_root_name()) {
        throw std::invalid_argument("persistence child must be a nonempty relative directory");
    }
    for (const auto& component : child) {
#ifdef _WIN32
        const auto& name = component.native();
        if (!name.empty() && name != L".") win::require_leaf(name);
#endif
        if (component == "..") {
            throw std::invalid_argument("persistence child must not contain parent traversal");
        }
    }
    return (root / child).lexically_normal();
}

} // namespace fileio
