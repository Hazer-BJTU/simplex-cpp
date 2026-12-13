#pragma once

#include "subprocess/platform.hpp"
#include <array>
#include <format>
#include <optional>
#include <stdexcept>
#include <utility>

namespace subprocess::win {

using PwshVersion = std::array<unsigned, 3>;
using Source = WindowsShell::Source;

struct PwshCandidate {
    std::filesystem::path executable;
    Source source;
};

struct PwshInstallation {
    PwshVersion version;
    bool packaged;
};

// ProductVersion includes the prerelease label even in packages that do
// not set VS_FF_PRERELEASE. Never compare dotted version strings lexically.
inline bool supported_pwsh(PwshVersion version, std::wstring_view product_version) {
    const auto [major, minor, patch] = version;
    return major == 7 && minor >= 3
        && product_version.substr(0, product_version.find(L' ')) == std::format(L"{}.{}.{}", major, minor, patch);
}

// Separate discovery and metadata inspection from the selection policy.
// A tie preserves discovery order (machine installation first).
inline WindowsShell select_shell(WindowsShellMode mode, const std::filesystem::path& explicit_path,
                                 bool in_job, auto discover, auto inspect) {
    auto invocation = platform_shell();
    if (!explicit_path.empty() && mode != WindowsShellMode::Pwsh)
        throw std::invalid_argument("executable requires mode pwsh");
    if (mode != WindowsShellMode::PowerShell) {
        const auto candidates = explicit_path.empty()
            ? discover() : std::vector<PwshCandidate>{{explicit_path, Source::Explicit}};
        const PwshCandidate* best = nullptr;
        PwshVersion highest{};
        for (const auto& candidate : candidates) {
            // Windows can launch a packaged app outside its parent's job.
            // Preserve supervision even when an operator pins the real EXE.
            if (in_job && candidate.source == Source::Package) continue;
            const auto installation = inspect(candidate.executable);
            if (!installation) continue;
            if (in_job && installation->packaged) {
                if (candidate.source == Source::Explicit)
                    throw std::invalid_argument("MSIX PowerShell cannot preserve Windows Job supervision. "
                                                "Use an MSI or ZIP installation of pwsh.");
                continue;
            }
            if (installation->version > highest) {
                highest = installation->version;
                best = &candidate;
            }
        }
        if (best) {
            const auto path = best->executable.u8string();
            invocation.executable.assign(path.begin(), path.end());
            return {std::move(invocation), std::format("{}.{}.{}", highest[0], highest[1], highest[2]), best->source};
        }
        if (mode == WindowsShellMode::Pwsh) {
            if (!explicit_path.empty())
                throw std::invalid_argument("executable must point to a real stable x64 PowerShell 7.x "
                                            "installation (7.3 or newer). App aliases are unsupported.");
            throw std::invalid_argument(in_job
                ? "no supported x64 pwsh found. Windows Jobs require a non-MSIX PowerShell 7.x installation (7.3 or newer)."
                : "no supported stable x64 PowerShell 7.x installation found (7.3 or newer)");
        }
    }
    return {std::move(invocation), "5.1", Source::System};
}

} // namespace subprocess::win
