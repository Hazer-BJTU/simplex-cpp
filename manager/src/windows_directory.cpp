#include "windows_directory.hpp"
#include "manager/service.hpp"
#include "textformat/path.hpp"
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <memory>
#include <vector>

namespace manager {
namespace {
struct Close { void operator()(HANDLE value) const noexcept { CloseHandle(value); } };
using Handle = std::unique_ptr<void, Close>;
using Local = std::unique_ptr<void, decltype(&LocalFree)>;

[[noreturn]] void fail(const char* operation, DWORD error = GetLastError()) {
    throw std::system_error(static_cast<int>(error), std::system_category(), operation);
}

std::vector<BYTE> token_user() {
    HANDLE raw{};
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw)) fail("open manager token");
    Handle token(raw);
    DWORD size{};
    GetTokenInformation(token.get(), TokenUser, nullptr, 0, &size);
    if (!size) fail("size manager identity");
    std::vector<BYTE> result(size);
    if (!GetTokenInformation(token.get(), TokenUser, result.data(), size, &size)) fail("read manager identity");
    return result;
}

void create_private(const std::filesystem::path& path, PSID user) {
    LPWSTR text{};
    if (!ConvertSidToStringSidW(user, &text)) fail("format manager identity");
    Local sid(text, LocalFree);
    const std::wstring sddl = std::wstring(L"O:") + text + L"D:P(A;OICI;FA;;;" + text + L")";
    PSECURITY_DESCRIPTOR raw{};
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &raw, nullptr))
        fail("prepare managed directory security");
    Local descriptor(raw, LocalFree);
    SECURITY_ATTRIBUTES security{sizeof(security), raw, FALSE};
    if (!CreateDirectoryW(path.c_str(), &security)) {
        const auto error = GetLastError();
        if (error != ERROR_ALREADY_EXISTS) fail("create private managed directory", error);
    }
}
}

bool is_metadata_name(const std::filesystem::path& component) {
    return CompareStringOrdinal(component.c_str(), -1, L".simplex-manager", -1, TRUE) == CSTR_EQUAL;
}

void private_managed_directory(const std::filesystem::path& path, bool create) {
    auto identity = token_user();
    const auto user = reinterpret_cast<TOKEN_USER*>(identity.data())->User.Sid;
    if (create) create_private(path, user);
    auto raw = CreateFileW(path.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    const auto unsafe = [&] {
        return Error("unsafe_permissions", "verify and explicitly repair the owner-only inheritable ACL on "
            + textformat::diagnostic_path(path));
    };
    if (raw == INVALID_HANDLE_VALUE) {
        const auto error = GetLastError();
        if (!create && (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND)) return;
        if (error == ERROR_ACCESS_DENIED) throw unsafe();
        fail("open managed directory", error);
    }
    Handle directory(raw);
    FILE_ATTRIBUTE_TAG_INFO attributes{};
    if (!GetFileInformationByHandleEx(raw, FileAttributeTagInfo, &attributes, sizeof(attributes)))
        fail("inspect managed directory");
    if (!(attributes.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) || (attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT))
        throw Error("unsafe_path", "expected an ordinary directory at " + textformat::diagnostic_path(path));
    DWORD flags{};
    if (!GetVolumeInformationByHandleW(raw, nullptr, 0, nullptr, nullptr, &flags, nullptr, 0) ||
        !(flags & FILE_PERSISTENT_ACLS))
        throw unsafe();
    PSECURITY_DESCRIPTOR sd{};
    PSID owner{};
    PACL acl{};
    DWORD status = GetSecurityInfo(raw, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        &owner, nullptr, &acl, nullptr, &sd);
    if (status != ERROR_SUCCESS) throw unsafe();
    Local security(sd, LocalFree);
    SECURITY_DESCRIPTOR_CONTROL control{};
    DWORD revision{};
    void* entry{};
    if (!GetSecurityDescriptorControl(sd, &control, &revision) || !(control & SE_DACL_PROTECTED)
        || !owner || !EqualSid(owner, user) || !acl || acl->AceCount != 1 || !GetAce(acl, 0, &entry))
        throw unsafe();
    auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(entry);
    if (ace->Header.AceType != ACCESS_ALLOWED_ACE_TYPE ||
        ace->Header.AceFlags != (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) ||
        ace->Mask != FILE_ALL_ACCESS || !EqualSid(&ace->SidStart, user))
        throw unsafe();
}
} // namespace manager
