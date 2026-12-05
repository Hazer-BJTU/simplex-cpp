#include "file.hpp"
#include <winternl.h>
#include <cstring>
#include <vector>

namespace fileio::win {
// The user-mode SDK declares NtCreateFile but omits this sibling NT API.
// Both operations resolve a single leaf relative to an open directory.
extern "C" NTSYSAPI NTSTATUS NTAPI NtSetInformationFile(
    HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, FILE_INFORMATION_CLASS);
constexpr auto rename_information = static_cast<FILE_INFORMATION_CLASS>(10); // FileRenameInformation

void rename_and_flush(Handle& file, HANDLE directory, const std::wstring& leaf, bool replace) {
    const auto bytes = leaf.size() * sizeof(wchar_t);
    std::vector<unsigned char> storage(sizeof(FILE_RENAME_INFO) + bytes);
    auto* rename = reinterpret_cast<FILE_RENAME_INFO*>(storage.data());
    rename->ReplaceIfExists = replace;
    rename->RootDirectory = directory;
    rename->FileNameLength = static_cast<DWORD>(bytes);
    std::memcpy(rename->FileName, leaf.data(), bytes);
    IO_STATUS_BLOCK io{};
    const auto status = NtSetInformationFile(file.get(), &io, rename,
        static_cast<ULONG>(storage.size()), rename_information);
    if (status < 0) throw AtomicWriteError({static_cast<int>(RtlNtStatusToDosError(status)),
        std::system_category()}, "rename candidate");
    // Disarm candidate cleanup before any fallible post-publication step.
    file = Handle{};
    if (!FlushFileBuffers(directory)) {
        const std::error_code error(static_cast<int>(GetLastError()), std::system_category());
        throw AtomicWriteError(error, "file published, but directory flush failed", true);
    }
}

} // namespace fileio::win
