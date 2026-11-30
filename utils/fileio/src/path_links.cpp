#include "fileio/path_links.hpp"
#ifdef _WIN32
#include "windows/file.hpp"
#include "windows/path.hpp"
#include <pathcch.h>

namespace fileio::win {
const wchar_t* skip_root(const std::filesystem::path& preferred) {
    PCWSTR end{};
    if (FAILED(PathCchSkipRoot(preferred.c_str(), &end)))
        throw std::invalid_argument("expected a complete Windows filesystem root");
    return end;
}

DWORD attributes(HANDLE file) {
    FILE_ATTRIBUTE_TAG_INFO info{};
    if (!GetFileInformationByHandleEx(file, FileAttributeTagInfo, &info, sizeof(info)))
        fail("inspect path attributes");
    return info.FileAttributes;
}
}
#endif

namespace fileio {
std::filesystem::path volume_root(const std::filesystem::path& path) {
#ifdef _WIN32
    auto preferred = path;
    preferred.make_preferred();
    return std::filesystem::path(preferred.c_str(), win::skip_root(preferred));
#else
    return path.root_path();
#endif
}

bool has_link_component(const std::filesystem::path& path) {
#ifdef _WIN32
    auto preferred = path;
    preferred.make_preferred();
    const auto* end = win::skip_root(preferred);
    std::filesystem::path current(preferred.c_str(), end);
    const std::filesystem::path remaining(end);
    for (const auto& part : remaining) {
        if (!part.empty()) win::require_leaf(part.native());
    }
    auto part = remaining.begin();
    for (;;) {
        win::Handle file(CreateFileW(current.c_str(), FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
        if (!file.valid()) {
            const auto error = GetLastError();
            if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) return false;
            win::fail("inspect managed path", error);
        }
        if (win::attributes(file.get()) & FILE_ATTRIBUTE_REPARSE_POINT) return true;
        if (part == remaining.end() || part->empty()) return false;
        current /= *part++;
    }
#else
    std::filesystem::path current;
    for (const auto& component : path) {
        current /= component;
        std::error_code error;
        const auto status = std::filesystem::symlink_status(current, error);
        if (error == std::errc::no_such_file_or_directory) return false;
        if (error) throw std::system_error(error);
        if (std::filesystem::is_symlink(status)) return true;
    }
    return false;
#endif
}
}
