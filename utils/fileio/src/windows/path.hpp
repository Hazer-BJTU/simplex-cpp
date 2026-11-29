#pragma once
#include <algorithm>
#include <stdexcept>
#include <string>
#include <string_view>

namespace fileio::win {
// Win32 trims final dots/spaces, interprets a colon as a stream selector and
// recognizes DOS device names even with an extension. Require an ordinary
// directory entry when resolving children below a configured root.
inline void require_leaf(std::wstring_view name) {
    if (name.empty() || name.back() == L'.' || name.back() == L' ' ||
        name.find_first_of(L"<>:\"/\\|?*") != name.npos ||
        std::ranges::any_of(name, [](wchar_t c) { return c < L' '; }))
        throw std::invalid_argument("invalid Windows file name");
    std::wstring stem(name.substr(0, name.find(L'.')));
    while (!stem.empty() && stem.back() == L' ') stem.pop_back();
    for (auto& c : stem) if (c >= L'a' && c <= L'z') c -= L'a' - L'A';
    if (stem == L"CON" || stem == L"PRN" || stem == L"AUX" || stem == L"NUL" ||
        stem == L"CONIN$" || stem == L"CONOUT$" ||
        (stem.size() == 4 && (stem.starts_with(L"COM") || stem.starts_with(L"LPT")) &&
         std::wstring_view(L"0123456789\u00b9\u00b2\u00b3").find(stem.back()) != name.npos))
        throw std::invalid_argument("reserved Windows device name");
}
} // namespace fileio::win
