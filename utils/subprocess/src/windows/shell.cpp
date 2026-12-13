#include "shell.hpp"
#include "native.hpp"

#include <appmodel.h>
#include <shlobj.h>
#include <winver.h>
#include <fstream>

namespace subprocess {
namespace {

using namespace win;
namespace fs = std::filesystem;

// Store execution aliases are reparse points. Resolve the stable Microsoft
// package registered for this worker's user to its real versioned directory.
void add_packages(std::vector<PwshCandidate>& candidates) {
    constexpr auto family = L"Microsoft.PowerShell_8wekyb3d8bbwe";
    UINT32 count = 0, length = 0;
    if (GetPackagesByPackageFamily(family, &count, nullptr, &length, nullptr) != ERROR_INSUFFICIENT_BUFFER)
        return;
    std::vector<PWSTR> names(count);
    std::vector<wchar_t> buffer(length);
    if (GetPackagesByPackageFamily(family, &count, names.data(), &length, buffer.data()) != ERROR_SUCCESS)
        return;
    for (UINT32 index = 0; index < count; ++index) {
        UINT32 size = 0;
        if (GetPackagePathByFullName(names[index], &size, nullptr) != ERROR_INSUFFICIENT_BUFFER) continue;
        std::vector<wchar_t> directory(size);
        if (GetPackagePathByFullName(names[index], &size, directory.data()) == ERROR_SUCCESS)
            candidates.push_back({fs::path(directory.data()) / L"pwsh.exe", Source::Package});
    }
}

std::vector<PwshCandidate> discover() {
    std::vector<PwshCandidate> candidates;
    PWSTR directory = nullptr;
    const auto status = SHGetKnownFolderPath(FOLDERID_ProgramFiles, KF_FLAG_DONT_VERIFY, nullptr, &directory);
    const std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> storage(directory, CoTaskMemFree);
    if (SUCCEEDED(status))
        candidates.push_back({fs::path(directory) / L"PowerShell/7/pwsh.exe", Source::ProgramFiles});
    add_packages(candidates);
    return candidates;
}

// Inspect the executable as data. Startup must never launch a candidate to
// detect its version or use a working directory or PATH supplied by a script.
bool amd64_executable(const fs::path& path) {
    std::ifstream stream(path, std::ios::binary);
    IMAGE_DOS_HEADER dos{};
    if (!stream.read(reinterpret_cast<char*>(&dos), sizeof(dos))
        || dos.e_magic != IMAGE_DOS_SIGNATURE || dos.e_lfanew < 0) return false;
    DWORD signature{};
    IMAGE_FILE_HEADER file{};
    stream.seekg(dos.e_lfanew);
    return stream.read(reinterpret_cast<char*>(&signature), sizeof(signature))
        && signature == IMAGE_NT_SIGNATURE
        && stream.read(reinterpret_cast<char*>(&file), sizeof(file))
        && file.Machine == IMAGE_FILE_MACHINE_AMD64
        && (file.Characteristics & IMAGE_FILE_EXECUTABLE_IMAGE) && !(file.Characteristics & IMAGE_FILE_DLL);
}

std::optional<PwshInstallation> inspect(const fs::path& path) {
    std::error_code ec;
    if (!path.is_absolute() || _wcsicmp(path.filename().c_str(), L"pwsh.exe") != 0
        || !fs::is_regular_file(path, ec) || !amd64_executable(path)) return {};
    for (const auto name : {L"pwsh.dll", L"pwsh.runtimeconfig.json", L"System.Management.Automation.dll"}) {
        if (!fs::is_regular_file(path.parent_path() / name, ec)) return {};
    }

    DWORD ignored = 0;
    const auto size = GetFileVersionInfoSizeW(path.c_str(), &ignored);
    if (!size) return {};
    std::vector<BYTE> data(size);
    if (!GetFileVersionInfoW(path.c_str(), 0, size, data.data())) return {};
    void* value = nullptr;
    UINT length = 0;
    if (!VerQueryValueW(data.data(), L"\\", &value, &length) || length < sizeof(VS_FIXEDFILEINFO)) return {};
    const auto& info = *static_cast<VS_FIXEDFILEINFO*>(value);
    if (info.dwSignature != VS_FFI_SIGNATURE || (info.dwFileFlags & VS_FF_PRERELEASE)) return {};
    const PwshVersion version{HIWORD(info.dwFileVersionMS), LOWORD(info.dwFileVersionMS),
                              HIWORD(info.dwFileVersionLS)};
    if (!VerQueryValueW(data.data(), L"\\VarFileInfo\\Translation", &value, &length)
        || length < 2 * sizeof(WORD)) return {};
    const auto translation = static_cast<const WORD*>(value);
    const auto field = [&](std::wstring_view name) -> std::wstring_view {
        const auto key = std::format(L"\\StringFileInfo\\{:04x}{:04x}\\{}",
                                     translation[0], translation[1], name);
        if (!VerQueryValueW(data.data(), key.c_str(), &value, &length) || !length) return {};
        return {static_cast<const wchar_t*>(value), length - 1};
    };
    if (field(L"ProductName") != L"PowerShell" || !supported_pwsh(version, field(L"ProductVersion"))) return {};
    // An explicit path or the Program Files directory may link to the
    // package. Inspect the physical executable's directory in both cases.
    const auto physical = fs::canonical(path, ec);
    if (ec) return {};
    const bool packaged = fs::exists(physical.parent_path() / L"AppxManifest.xml", ec);
    if (ec) return {};
    return PwshInstallation{version, packaged};
}

} // namespace

WindowsShell resolve_windows_shell(WindowsShellMode mode, std::string_view executable) {
    BOOL member = FALSE;
    const bool in_job = !IsProcessInJob(GetCurrentProcess(), nullptr, &member) || member;
    auto selected = win::select_shell(mode, fs::path(win::wide(executable)), in_job, discover, inspect);
    std::error_code ec;
    if (selected.source == WindowsShell::Source::System
        && !fs::is_regular_file(fs::path(win::wide(selected.invocation.executable)), ec))
        throw std::invalid_argument("system Windows PowerShell 5.1 is unavailable");
    return selected;
}

} // namespace subprocess
