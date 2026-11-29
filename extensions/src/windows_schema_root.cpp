#include "extensions/schema_root.hpp"

#include <windows.h>
#include <string>
#include <string_view>
#include <system_error>

namespace extension {

std::filesystem::path schema_root_override(const char* variable) {
    const std::string_view ascii_name(variable);
    const std::wstring name(ascii_name.begin(), ascii_name.end());
    std::wstring value;
    for (;;) {
        SetLastError(ERROR_SUCCESS);
        const DWORD size = GetEnvironmentVariableW(name.c_str(), value.data(),
                                                   static_cast<DWORD>(value.size()));
        if (size == 0) {
            const auto error = GetLastError();
            if (error == ERROR_ENVVAR_NOT_FOUND || error == ERROR_SUCCESS) return {};
            throw std::system_error(static_cast<int>(error), std::system_category(), variable);
        }
        if (size < value.size()) {
            value.resize(size);
            return value;
        }
        value.resize(size);  // Required size includes the terminator.
    }
}

} // namespace extension
