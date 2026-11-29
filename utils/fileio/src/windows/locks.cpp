#include "file.hpp"
#include "path.hpp"
#include "fileio/directory_tree_lock.hpp"
#include "fileio/session_lock.hpp"

#include <pathcch.h>
#include <sddl.h>
#include <format>

namespace fileio {
namespace fs = std::filesystem;
namespace {
[[noreturn]] void busy() {
    throw std::system_error(std::make_error_code(std::errc::resource_unavailable_try_again),
        "fileio lock is held by another operation");
}

// Windows byte-range locks do not apply to directories. Named events and
// mutexes share a kernel namespace: readers can open the same event, while
// a writer must create a new mutex with the same name. The last handle close
// destroys the object, including on process exit. Neither object is waited on.
win::Handle directory_lease(HANDLE directory, bool exclusive, SECURITY_ATTRIBUTES& access) {
    FILE_ID_INFO id{};
    if (!GetFileInformationByHandleEx(directory, FileIdInfo, &id, sizeof(id))) win::fail("identify lock directory");
    auto name = std::format(L"Global\\Simplex.FileIO.Directory.1.{:016x}.", id.VolumeSerialNumber);
    for (auto byte : id.FileId.Identifier) name += std::format(L"{:02x}", byte);
    SetLastError(ERROR_SUCCESS);
    win::Handle lease(exclusive
        ? CreateMutexExW(&access, name.c_str(), 0, SYNCHRONIZE)
        : CreateEventExW(&access, name.c_str(), CREATE_EVENT_MANUAL_RESET, SYNCHRONIZE));
    const DWORD error = GetLastError();
    if ((!lease.valid() && error == ERROR_INVALID_HANDLE) ||
        (exclusive && lease.valid() && error == ERROR_ALREADY_EXISTS)) busy();
    if (!lease.valid()) win::fail("acquire directory lease", error);
    return lease;
}

win::Handle open_directory(const fs::path& path) {
    win::Handle file(CreateFileW(path.c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    if (!file.valid()) {
        const auto error = GetLastError();
        if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) return file;
        if (error == ERROR_SHARING_VIOLATION) busy();
        win::fail("open directory ancestor", error);
    }
    FILE_ATTRIBUTE_TAG_INFO attrs{};
    if (!GetFileInformationByHandleEx(file.get(), FileAttributeTagInfo, &attrs, sizeof(attrs)))
        win::fail("inspect directory ancestor");
    if (!(attrs.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) || (attrs.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT))
        throw std::invalid_argument("directory lock requires ancestors that are ordinary directories");
    return file;
}

void release_chain(std::vector<HANDLE>& handles) noexcept {
    // Drop descendant pins while their ancestors still have shared leases.
    while (!handles.empty()) {
        CloseHandle(handles.back());
        handles.pop_back();
    }
}
}

DirectoryTreeLock::DirectoryTreeLock(const fs::path& directory) {
    if (!directory.is_absolute() || directory != directory.lexically_normal() ||
        directory.native().find(L'\0') != std::wstring::npos)
        throw std::invalid_argument("directory lock requires a normalized absolute path");
    auto path = directory;
    path.make_preferred();
    PCWSTR root_end{};
    if (FAILED(PathCchSkipRoot(path.c_str(), &root_end)))
        throw std::invalid_argument("directory lock requires a complete Windows filesystem root");
    fs::path current(path.c_str(), root_end);
    const fs::path remaining(root_end);

    PSECURITY_DESCRIPTOR sd{};
    // Cooperating accounts may open an existing reader object across logon sessions.
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(L"D:P(A;;0x00100000;;;WD)",
            SDDL_REVISION_1, &sd, nullptr)) win::fail("create directory lease security");
    std::unique_ptr<void, decltype(&LocalFree)> memory(sd, LocalFree);
    SECURITY_ATTRIBUTES access{sizeof(access), sd, FALSE};
    try {
        auto file = open_directory(current);
        if (!file.valid()) win::fail("open directory root", ERROR_PATH_NOT_FOUND);
        auto part = remaining.begin();
        for (;;) {
            const bool last = part == remaining.end() || part->empty();
            auto lease = directory_lease(file.get(), last, access);
            win::Handle child;
            if (!last) {
                win::require_leaf(part->native());
                current /= *part++;
                child = open_directory(current);
                if (!child.valid()) {
                    // Convert this deepest existing ancestor to exclusive. If
                    // another creator filled the gap, let the caller retry.
                    lease = win::Handle{};
                    lease = directory_lease(file.get(), true, access);
                    if (open_directory(current).valid()) busy();
                }
            }
            handles_.insert(handles_.end(), {file.get(), lease.get()});
            file.release();
            lease.release();
            if (!child.valid()) break;
            file = std::move(child);
        }
    } catch (...) {
        release_chain(handles_);
        throw;
    }
}
DirectoryTreeLock::~DirectoryTreeLock() {
    release_chain(handles_);
}

SessionLock::SessionLock(const fs::path& path, Mode mode) {
    const auto file = win::absolute_path(path);
    const bool shared = mode == Mode::Shared;
    constexpr DWORD sharing = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
    const auto open = [&](DWORD access, DWORD disposition) {
        return win::Handle(CreateFileW(file.c_str(), access, sharing, nullptr, disposition,
            FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    };
    win::Handle lock = shared ? open(GENERIC_READ, OPEN_EXISTING) : open(GENERIC_READ | GENERIC_WRITE, OPEN_ALWAYS);
    if (!lock.valid() && shared && GetLastError() == ERROR_FILE_NOT_FOUND)
        lock = open(GENERIC_READ | GENERIC_WRITE, OPEN_ALWAYS);
    if (!lock.valid()) {
        const auto error = GetLastError();
        if (error == ERROR_SHARING_VIOLATION) busy();
        win::fail("open session lock", error);
    }
    win::identify(lock.get(), true);
    OVERLAPPED offset{};
    if (!LockFileEx(lock.get(), LOCKFILE_FAIL_IMMEDIATELY | (shared ? 0 : LOCKFILE_EXCLUSIVE_LOCK),
            0, 1, 0, &offset)) {
        const auto error = GetLastError();
        if (error == ERROR_LOCK_VIOLATION) busy();
        win::fail("acquire session lock", error);
    }
    handle_ = lock.release();
}
SessionLock::~SessionLock() { CloseHandle(handle_); }
} // namespace fileio
