#pragma once

#include <filesystem>
#include "subprocess/export.hpp"
#include <string>
#include <string_view>
#include <system_error>
#include <vector>

namespace subprocess {

/// A shell executable and the arguments preceding a command string. Keeping
/// the prefix as a vector avoids assuming a universal single command flag.
struct ShellInvocation {
    std::string executable;
    std::vector<std::string> argument_prefix;
    [[nodiscard]] SIMPLEX_SUBPROCESS_API std::vector<std::string> arguments_for(const std::string& command) const;
};

/// Linux uses conventional bash locations then /bin/sh. Windows uses the
/// system Windows PowerShell. arguments_for() prepares a script for that shell.
[[nodiscard]] SIMPLEX_SUBPROCESS_API ShellInvocation platform_shell();

#ifdef _WIN32
enum class WindowsShellMode { Auto, PowerShell, Pwsh };

/// Resolved once by the host. The version is safe to include in the tool
/// description, while the executable path stays local to the worker.
struct WindowsShell {
    ShellInvocation invocation;
    std::string version;
    enum class Source { System, ProgramFiles, Package, Explicit } source;
};

/// An explicit executable is only valid with Pwsh. A required engine that
/// cannot be resolved throws before any script can be submitted.
[[nodiscard]] SIMPLEX_SUBPROCESS_API WindowsShell resolve_windows_shell(
    WindowsShellMode mode, std::string_view executable = {});
#endif

/// Absolute path of the running executable, not the library containing this
/// helper or the explicitly invoked musl loader. Returns an empty path on
/// lookup failure and supplies the error.
[[nodiscard]] SIMPLEX_SUBPROCESS_API std::filesystem::path executable_location(std::error_code& error);

/// Throwing lookup for callers whose installed assets are mandatory.
[[nodiscard]] SIMPLEX_SUBPROCESS_API std::filesystem::path executable_location();

} // namespace subprocess
