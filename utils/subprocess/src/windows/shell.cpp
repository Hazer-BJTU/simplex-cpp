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

using PackageDirectories = std::vector<fs::path>;

// Store execution aliases are reparse points. Resolve the stable Microsoft
// package registered for this worker's user to its real versioned directory.
std::optional<PackageDirectories> registered_packages() {
    constexpr auto family = L"Microsoft.PowerShell_8wekyb3d8bbwe";
    UINT32 count = 0, length = 0;
    const auto status = GetPackagesByPackageFamily(family, &count, nullptr, &length, nullptr);
    if (status == ERROR_SUCCESS && count == 0) return PackageDirectories{};
    if (status != ERROR_INSUFFICIENT_BUFFER) return std::nullopt;
    std::vector<PWSTR> names(count);
    std::vector<wchar_t> buffer(length);
    if (GetPackagesByPackageFamily(family, &count, names.data(), &length, buffer.data()) != ERROR_SUCCESS)
        return std::nullopt;
    PackageDirectories result;
    for (UINT32 index = 0; index < count; ++index) {
        UINT32 size = 0;
        if (GetPackagePathByFullName(names[index], &size, nullptr) != ERROR_INSUFFICIENT_BUFFER)
            return std::nullopt;
        std::vector<wchar_t> directory(size);
        if (GetPackagePathByFullName(names[index], &size, directory.data()) != ERROR_SUCCESS)
            return std::nullopt;
        result.emplace_back(directory.data());
    }
    return result;
}

std::vector<PwshCandidate> discover(const PackageDirectories& packages) {
    std::vector<PwshCandidate> candidates;
    PWSTR directory = nullptr;
    const auto status = SHGetKnownFolderPath(FOLDERID_ProgramFiles, KF_FLAG_DONT_VERIFY, nullptr, &directory);
    const std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> storage(directory, CoTaskMemFree);
    if (SUCCEEDED(status))
        candidates.push_back({fs::path(directory) / L"PowerShell/7/pwsh.exe", Source::ProgramFiles});
    for (const auto& root : packages)
        candidates.push_back({root / L"pwsh.exe", Source::Package});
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

std::optional<PwshInstallation> inspect(const fs::path& path, const PackageDirectories& packages) {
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
    // Official 7.3 ZIPs also contain AppxManifest.xml. Only the Windows
    // registration identifies an MSIX install. Resolve links to the EXE
    // before comparing directory identities, including for explicit paths.
    if (!packages.empty()) {
        const auto physical = fs::canonical(path, ec);
        if (ec) return {};
        for (const auto& root : packages) {
            if (fs::equivalent(physical.parent_path(), root, ec)) return PwshInstallation{version, true};
            if (ec) return {};
        }
    }
    return PwshInstallation{version, false};
}

} // namespace

WindowsShell resolve_windows_shell(WindowsShellMode mode, std::string_view executable) {
    BOOL member = FALSE;
    const bool in_job = !IsProcessInJob(GetCurrentProcess(), nullptr, &member) || member;
    // Share the same registrations between discovery and the Job check.
    // A failed lookup is different from a successful, empty result.
    PackageDirectories packages;
    if (mode != WindowsShellMode::PowerShell && (in_job || executable.empty())) {
        if (auto registered = registered_packages()) {
            packages = std::move(*registered);
        } else if (in_job) {
            if (mode == WindowsShellMode::Pwsh)
                throw std::invalid_argument("cannot verify PowerShell package registration for Windows Job supervision");
            mode = WindowsShellMode::PowerShell;
        }
    }
    const PackageDirectories none;
    auto selected = win::select_shell(mode, fs::path(win::wide(executable)), in_job,
        [&] { return discover(packages); },
        [&](const fs::path& path) { return inspect(path, in_job ? packages : none); });
    std::error_code ec;
    if (selected.source == WindowsShell::Source::System
        && !fs::is_regular_file(fs::path(win::wide(selected.invocation.executable)), ec))
        throw std::invalid_argument("system Windows PowerShell 5.1 is unavailable");
    return selected;
}

} // namespace subprocess
