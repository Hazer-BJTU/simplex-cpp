#include "file.hpp"
#include "path.hpp"

#include <aclapi.h>
#include <bcrypt.h>
#include <sddl.h>
#include <winternl.h>
#include <algorithm>
#include <array>
#include <cstring>
#include <vector>

extern "C" NTSYSAPI NTSTATUS NTAPI NtSetSecurityObject(
    HANDLE, SECURITY_INFORMATION, PSECURITY_DESCRIPTOR);

namespace fileio::win {
namespace fs = std::filesystem;

void fail(const char* operation, DWORD error) {
    throw std::system_error(static_cast<int>(error), std::system_category(), operation);
}

[[noreturn]] static void publication_error(const char* operation, DWORD error) {
    throw AtomicWriteError({static_cast<int>(error), std::system_category()}, operation);
}

fs::path absolute_path(const fs::path& path) {
    if (path.empty() || path.native().find(L'\0') != std::wstring::npos)
        throw std::invalid_argument("expected a nonempty file path without NUL");
    return fs::absolute(path);
}

Handle open_read(const fs::path& path, bool editable) {
    DWORD flags = FILE_FLAG_BACKUP_SEMANTICS;
    if (editable) flags |= FILE_FLAG_OPEN_REPARSE_POINT;
    Handle file(CreateFileW(absolute_path(path).c_str(), GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, flags, nullptr));
    if (!file.valid()) fail("open file for reading");
    return file;
}

template<class Info>
static Info info(HANDLE handle, FILE_INFO_BY_HANDLE_CLASS type) {
    Info result{};
    if (!GetFileInformationByHandleEx(handle, type, &result, sizeof(result))) fail("inspect file");
    return result;
}

FileIdentity identify(HANDLE file, bool editable) {
    if (GetFileType(file) != FILE_TYPE_DISK)
        throw std::system_error(std::make_error_code(std::errc::operation_not_supported), "expected disk file");
    const auto basic = info<FILE_BASIC_INFO>(file, FileBasicInfo);
    const auto standard = info<FILE_STANDARD_INFO>(file, FileStandardInfo);
    if (standard.Directory)
        throw std::system_error(std::make_error_code(std::errc::operation_not_supported), "expected a regular file");
    if (editable && (standard.NumberOfLinks != 1 ||
        (basic.FileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_ENCRYPTED)))) {
        throw std::system_error(std::make_error_code(std::errc::operation_not_supported),
            "editing requires an unencrypted ordinary file with one link and no final reparse point");
    }
    const auto id = info<FILE_ID_INFO>(file, FileIdInfo);
    FileIdentity result;
    result.device = id.VolumeSerialNumber;
    std::memcpy(&result.inode, id.FileId.Identifier, 8);
    std::memcpy(&result.file_id_high, id.FileId.Identifier + 8, 8);
    result.links = standard.NumberOfLinks;
    result.size = standard.EndOfFile.QuadPart;
    result.mode = basic.FileAttributes;
    constexpr auto ticks_per_second = 10000000LL;
    constexpr auto epoch_offset = 11644473600LL;
    result.modified_seconds = basic.LastWriteTime.QuadPart / ticks_per_second - epoch_offset;
    result.modified_nanoseconds = static_cast<long>((basic.LastWriteTime.QuadPart % ticks_per_second) * 100);
    result.changed_seconds = basic.ChangeTime.QuadPart / ticks_per_second - epoch_offset;
    result.changed_nanoseconds = static_cast<long>((basic.ChangeTime.QuadPart % ticks_per_second) * 100);
    return result;
}

std::size_t read(HANDLE file, char* buffer, std::size_t count) {
    DWORD received{};
    if (!ReadFile(file, buffer, static_cast<DWORD>(std::min<std::size_t>(count, MAXDWORD)),
                  &received, nullptr)) fail("read file");
    return received;
}

void write_all(HANDLE file, std::string_view bytes) {
    while (!bytes.empty()) {
        DWORD written{};
        const auto count = static_cast<DWORD>(std::min<std::size_t>(bytes.size(), MAXDWORD));
        if (!WriteFile(file, bytes.data(), count, &written, nullptr)) publication_error("write candidate", GetLastError());
        if (!written) publication_error("write candidate made no progress", ERROR_WRITE_FAULT);
        bytes.remove_prefix(written);
    }
}

void rewind(HANDLE file) {
    if (!SetFilePointerEx(file, {}, nullptr, FILE_BEGIN)) fail("rewind file");
}

using LocalMemory = std::unique_ptr<void, decltype(&LocalFree)>;

static bool same_acl(PACL left, PACL right) {
    if (!left || !right) return left == right;
    if (left->AceCount != right->AceCount) return false;
    for (DWORD i = 0; i < left->AceCount; ++i) {
        void* a{};
        void* b{};
        if (!GetAce(left, i, &a) || !GetAce(right, i, &b)) fail("inspect editable file ACE");
        const auto size = static_cast<ACE_HEADER*>(a)->AceSize;
        if (size != static_cast<ACE_HEADER*>(b)->AceSize || std::memcmp(a, b, size) != 0) return false;
    }
    return true;
}

void preserve_security(HANDLE source, HANDLE candidate) {
    // The candidate contains just the unnamed data stream. Refuse a source
    // with additional streams (for example Zone.Identifier) before replacing it.
    std::vector<unsigned char> streams(4096);
    if (!GetFileInformationByHandleEx(source, FileStreamInfo, streams.data(),
                                      static_cast<DWORD>(streams.size()))) {
        const auto error = GetLastError();
        if (error != ERROR_MORE_DATA && error != ERROR_INSUFFICIENT_BUFFER) fail("inspect file streams", error);
        // One ordinary stream fits in the initial buffer. Enumeration overflow
        // therefore also proves there is data we cannot preserve.
        throw std::system_error(std::make_error_code(std::errc::operation_not_supported),
            "cannot replace a file with additional data streams");
    }
    const auto* stream = reinterpret_cast<const FILE_STREAM_INFO*>(streams.data());
    if (stream->NextEntryOffset != 0 ||
        std::wstring_view(stream->StreamName, stream->StreamNameLength / sizeof(wchar_t)) != L"::$DATA")
        throw std::system_error(std::make_error_code(std::errc::operation_not_supported),
            "cannot replace a file with additional data streams");
    PSID owner{}, group{};
    PACL dacl{};
    PSECURITY_DESCRIPTOR sd{};
    const DWORD fields = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    DWORD error = GetSecurityInfo(source, SE_FILE_OBJECT, fields, &owner, &group, &dacl, nullptr, &sd);
    if (error != ERROR_SUCCESS) fail("read editable file security", error);
    LocalMemory memory(sd, LocalFree);
    SECURITY_DESCRIPTOR_CONTROL control{};
    DWORD revision{};
    if (!GetSecurityDescriptorControl(sd, &control, &revision)) fail("read editable file DACL control");
    // SetSecurityInfo recomputes inheritance from the candidate's parent and
    // can set SE_DACL_AUTO_INHERITED even when the source never had that flag.
    // Assign the source descriptor to the open file and verify before rename.
    // NT persists AUTO_INHERITED on assignment when AUTO_INHERIT_REQ is also
    // set in the input. The request bit is consumed by the assignment.
    if ((control & SE_DACL_AUTO_INHERITED) &&
        !SetSecurityDescriptorControl(sd, SE_DACL_AUTO_INHERIT_REQ, SE_DACL_AUTO_INHERIT_REQ))
        fail("prepare editable file DACL inheritance");
    const auto status = NtSetSecurityObject(candidate, fields, sd);
    if (status < 0) fail("preserve editable file security", RtlNtStatusToDosError(status));
    PSID assigned_owner{}, assigned_group{};
    PACL assigned_acl{};
    PSECURITY_DESCRIPTOR assigned{};
    error = GetSecurityInfo(candidate, SE_FILE_OBJECT, fields, &assigned_owner,
        &assigned_group, &assigned_acl, nullptr, &assigned);
    if (error != ERROR_SUCCESS) fail("verify replacement security", error);
    LocalMemory assigned_memory(assigned, LocalFree);
    SECURITY_DESCRIPTOR_CONTROL assigned_control{};
    if (!GetSecurityDescriptorControl(assigned, &assigned_control, &revision))
        fail("verify replacement DACL control");
    constexpr auto inheritance = SE_DACL_PRESENT | SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED;
    if (((control ^ assigned_control) & inheritance) || !EqualSid(owner, assigned_owner)
            || !EqualSid(group, assigned_group) || !same_acl(dacl, assigned_acl))
        fail("replacement would change file ownership or access", ERROR_ACCESS_DENIED);

    const auto basic = info<FILE_BASIC_INFO>(source, FileBasicInfo);
    if (basic.FileAttributes & FILE_ATTRIBUTE_READONLY) fail("replace read-only file", ERROR_ACCESS_DENIED);
    FILE_BASIC_INFO replacement{};
    replacement.FileAttributes = FILE_ATTRIBUTE_ARCHIVE | (basic.FileAttributes &
        (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED));
    if (!SetFileInformationByHandle(candidate, FileBasicInfo, &replacement, sizeof(replacement)))
        fail("preserve editable file attributes");
}

static NTSTATUS open_relative(HANDLE directory, const std::wstring& leaf, HANDLE& result,
        DWORD access, DWORD sharing, ULONG disposition, PSECURITY_DESCRIPTOR security = nullptr) {
    UNICODE_STRING relative{};
    RtlInitUnicodeString(&relative, leaf.c_str());
    OBJECT_ATTRIBUTES attributes{};
    InitializeObjectAttributes(&attributes, &relative, OBJ_CASE_INSENSITIVE, directory, security);
    IO_STATUS_BLOCK io{};
    return NtCreateFile(&result, access, &attributes, &io, nullptr, FILE_ATTRIBUTE_NORMAL,
        sharing, disposition, FILE_SYNCHRONOUS_IO_NONALERT | FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT,
        nullptr, 0);
}

Handle Candidate::open_destination() const {
    HANDLE opened{};
    const auto status = open_relative(directory_.get(), leaf_, opened, FILE_GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_OPEN);
    if (status < 0) {
        const auto error = RtlNtStatusToDosError(status);
        if (error == ERROR_FILE_NOT_FOUND) throw ReplaceConflict("editable file disappeared before publication");
        fail("reopen editable file in pinned directory", error);
    }
    return Handle(opened);
}

Candidate::Candidate(const fs::path& destination, const wchar_t* prefix, bool create_parents) {
    const auto path = absolute_path(destination);
    leaf_ = path.filename().native();
    require_leaf(leaf_);
    if (create_parents) fs::create_directories(path.parent_path());
    directory_ = Handle(CreateFileW(path.parent_path().c_str(), GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS, nullptr));
    if (!directory_.valid()) publication_error("open publication directory", GetLastError());

    // The candidate starts with a protected, owner-only DACL, including in
    // directories which grant other users access to newly created files.
    PSECURITY_DESCRIPTOR sd{};
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(L"D:P(A;;FA;;;OW)",
            SDDL_REVISION_1, &sd, nullptr)) fail("create private candidate security descriptor");
    LocalMemory memory(sd, LocalFree);
    for (;;) {
        std::array<UCHAR, 16> random{};
        if (BCryptGenRandom(nullptr, random.data(), static_cast<ULONG>(random.size()),
                BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) throw std::runtime_error("cannot generate candidate name");
        std::wstring name(prefix);
        for (auto byte : random) {
            constexpr wchar_t hex[] = L"0123456789abcdef";
            name += hex[byte >> 4];
            name += hex[byte & 15];
        }
        HANDLE opened{};
        const auto status = open_relative(directory_.get(), name, opened,
            FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE | WRITE_DAC | WRITE_OWNER, 0, FILE_CREATE, sd);
        if (status >= 0) {
            file_ = Handle(opened);
            return;
        }
        const auto error = RtlNtStatusToDosError(status);
        if (error != ERROR_FILE_EXISTS && error != ERROR_ALREADY_EXISTS)
            publication_error("create private candidate", error);
    }
}

Candidate::~Candidate() {
    if (file_.valid()) {
        FILE_DISPOSITION_INFO disposition{TRUE};
        SetFileInformationByHandle(file_.get(), FileDispositionInfo, &disposition, sizeof(disposition));
    }
}

void Candidate::flush() {
    if (!FlushFileBuffers(file_.get())) publication_error("flush candidate file", GetLastError());
}

void Candidate::publish(bool replace) {
    if (published()) throw std::logic_error("candidate already published");
    rename_and_flush(file_, directory_.get(), leaf_, replace);
}
} // namespace fileio::win
