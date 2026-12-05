#include "sqlite_files.hpp"
#include "sqlite_schema.hpp"
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <memory>
#include <system_error>

namespace persistence {
namespace {
[[noreturn]] void fail(const char* action, DWORD error = GetLastError()) {
    throw std::system_error(static_cast<int>(error), std::system_category(), action);
}

struct Close { void operator()(HANDLE file) const noexcept { CloseHandle(file); } };
using File = std::unique_ptr<void, Close>;

File open_existing(const std::filesystem::path& path, DWORD access, DWORD flags) {
    HANDLE file = CreateFileW(path.c_str(), access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, flags, nullptr);
    if (file == INVALID_HANDLE_VALUE) fail("open SQLite store path");
    return File(file);
}

void require_regular(HANDLE file) {
    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(file, &info)) fail("inspect SQLite store path");
    if (GetFileType(file) != FILE_TYPE_DISK || (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)))
        throw std::runtime_error("SQLite store path must be a regular file without a reparse point");
}

auto owner_only_descriptor() {
    PSECURITY_DESCRIPTOR descriptor{};
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
            L"D:P(A;;FA;;;OW)", SDDL_REVISION_1, &descriptor, nullptr))
        fail("prepare private SQLite file permissions");
    return std::unique_ptr<void, decltype(&LocalFree)>(descriptor, LocalFree);
}
}

void sqlite_schema::require_regular_store_file(const std::filesystem::path& path) {
    auto file = open_existing(path, FILE_READ_ATTRIBUTES, FILE_FLAG_OPEN_REPARSE_POINT);
    require_regular(file.get());
}

bool sqlite_files::create_private(const std::filesystem::path& path) {
    auto descriptor = owner_only_descriptor();
    SECURITY_ATTRIBUTES security{sizeof(security), descriptor.get(), FALSE};
    HANDLE file = CreateFileW(path.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
        &security, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) {
        const auto error = GetLastError();
        if (error == ERROR_FILE_EXISTS || error == ERROR_ALREADY_EXISTS) return false;
        fail("create private SQLite store", error);
    }
    CloseHandle(file);
    return true;
}

void sqlite_files::restrict_access(const std::filesystem::path& path) {
    auto file = open_existing(path, FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC, FILE_FLAG_OPEN_REPARSE_POINT);
    require_regular(file.get());
    DWORD flags{};
    if (!GetVolumeInformationByHandleW(file.get(), nullptr, 0, nullptr, nullptr, &flags, nullptr, 0))
        fail("inspect SQLite store filesystem");
    if (!(flags & FILE_PERSISTENT_ACLS))
        throw std::runtime_error("SQLite storage requires a filesystem with persistent ACLs");
    auto descriptor = owner_only_descriptor();
    BOOL present{}, defaulted{};
    PACL acl{};
    if (!GetSecurityDescriptorDacl(descriptor.get(), &present, &acl, &defaulted))
        fail("read private SQLite permissions");
    const auto error = SetSecurityInfo(file.get(), SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, nullptr, nullptr, acl, nullptr);
    if (error != ERROR_SUCCESS) fail("restrict SQLite store permissions", error);
}

void sqlite_files::sync_directory(const std::filesystem::path& path) {
    auto directory = open_existing(path, GENERIC_READ | GENERIC_WRITE, FILE_FLAG_BACKUP_SEMANTICS);
    if (!FlushFileBuffers(directory.get())) fail("sync SQLite directory");
}

void sqlite_files::discard_file(const std::filesystem::path& path) noexcept {
    DeleteFileW(path.c_str());
}
} // namespace persistence
