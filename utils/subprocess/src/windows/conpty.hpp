#pragma once

#include "native.hpp"

namespace subprocess::win {

struct ConPtyApi {
    decltype(&CreatePseudoConsole) create;
    decltype(&ResizePseudoConsole) resize;
    HRESULT (WINAPI* release)(HPCON);
    decltype(&ClosePseudoConsole) close;
};

// Resolve lazily so pipe-only processes can load the same DLL on older hosts.
inline ConPtyApi resolve_conpty(auto lookup) {
    auto require = [&](const char* name) {
        auto address = lookup(name);
        if (!address) {
            throw std::runtime_error(std::string("Windows interactive terminals require ConPTY on "
                "Windows 11 24H2 or Server 2025. Missing API: ") + name);
        }
        return address;
    };
    return {
        reinterpret_cast<decltype(ConPtyApi::create)>(require("CreatePseudoConsole")),
        reinterpret_cast<decltype(ConPtyApi::resize)>(require("ResizePseudoConsole")),
        reinterpret_cast<decltype(ConPtyApi::release)>(require("ReleasePseudoConsole")),
        reinterpret_cast<decltype(ConPtyApi::close)>(require("ClosePseudoConsole"))
    };
}

inline const ConPtyApi& conpty() {
    static const auto api = resolve_conpty([kernel = GetModuleHandleW(L"kernel32.dll")](const char* name) {
        return GetProcAddress(kernel, name);
    });
    return api;
}

inline void check_console(HRESULT hr, const char* operation) {
    if (FAILED(hr))
        fail(operation, HRESULT_FACILITY(hr) == FACILITY_WIN32 ? HRESULT_CODE(hr) : static_cast<DWORD>(hr));
}

} // namespace subprocess::win
