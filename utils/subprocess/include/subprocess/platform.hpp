#pragma once

#include <filesystem>
#include "subprocess/export.hpp"
#include <string>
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

/// Absolute path of the running executable, not the library containing this
/// helper or the explicitly invoked musl loader. Returns an empty path on
/// lookup failure and supplies the error.
[[nodiscard]] SIMPLEX_SUBPROCESS_API std::filesystem::path executable_location(std::error_code& error);

/// Throwing lookup for callers whose installed assets are mandatory.
[[nodiscard]] SIMPLEX_SUBPROCESS_API std::filesystem::path executable_location();

} // namespace subprocess
