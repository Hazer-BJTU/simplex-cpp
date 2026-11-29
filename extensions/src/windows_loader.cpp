#include "extensions/detail/windows_loader.hpp"

#include <windows.h>
#include <system_error>

namespace extension::detail {

std::shared_ptr<boost::dll::shared_library> load_windows_plugin(const std::filesystem::path& path) {
    // A malformed DLL must produce a loader diagnostic even in an unattended
    // worker. Keep the error mode local to this load and to the calling thread.
    const DWORD previous = GetThreadErrorMode();
    if (!SetThreadErrorMode(previous | SEM_FAILCRITICALERRORS, nullptr)) {
        throw std::system_error(static_cast<int>(GetLastError()), std::system_category(),
                                "set thread error mode for DLL load");
    }
    struct RestoreErrorMode {
        DWORD mode;
        ~RestoreErrorMode() { SetThreadErrorMode(mode, nullptr); }
    } restore{previous};

    // Project and vcpkg runtime DLLs are staged beside the executable.
    constexpr auto mode = static_cast<boost::dll::load_mode::type>(
        LOAD_LIBRARY_SEARCH_APPLICATION_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
    return std::make_shared<boost::dll::shared_library>(path, mode);
}

void pin_windows_plugin(const boost::dll::shared_library& library) {
    // The host bus can retain plugin-instantiated channels after disconnect.
    // Pin by address to identify the exact admitted module, even for namesakes.
    HMODULE pinned{};
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
                            reinterpret_cast<LPCWSTR>(library.native()), &pinned)) {
        throw std::system_error(static_cast<int>(GetLastError()), std::system_category(),
                                "pin admitted plugin DLL");
    }
}

} // namespace extension::detail
