#pragma once
#include "fileio/path_links.hpp"
#include "textformat/path.hpp"
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <algorithm>
#include <climits>
#include <unordered_set>
#include <vector>

namespace core {
// Match only spellings of the configured root in prose. Never resolve arbitrary
// absolute paths found in model or tool text.
class WindowsArchiveReferenceText {
    using Path = std::filesystem::path;
    struct Names { std::wstring name, short_name; };
    Path root_;
    std::vector<std::wstring> volumes_;
    std::vector<Names> components_;

    static Names entry_names(const Path& path) {
        WIN32_FIND_DATAW entry{};
        const auto handle = FindFirstFileW(path.c_str(), &entry);
        if (handle != INVALID_HANDLE_VALUE) {
            FindClose(handle);
            return {entry.cFileName, entry.cAlternateFileName};
        }
        const auto error = GetLastError();
        if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND)
            return {path.filename().native(), {}};
        throw std::system_error(static_cast<int>(error), std::system_category(), "inspect archive path");
    }

    static bool matches(std::wstring_view text, std::wstring_view name) {
        return !name.empty() && text.size() == name.size()
            && CompareStringOrdinal(text.data(), static_cast<int>(text.size()),
                                    name.data(), static_cast<int>(name.size()), TRUE) == CSTR_EQUAL;
    }

    void collect_at(const std::wstring& text, std::size_t start, std::size_t offset,
                    std::unordered_set<std::string>& found) const {
        const std::wstring_view view(text);
        for (const auto& names : components_) {
            const auto end = text.find(L'\\', offset);
            if (end == text.npos) return;
            const auto component = view.substr(offset, end - offset);
            if (!matches(component, names.name) && !matches(component, names.short_name)) return;
            offset = end + 1;
        }
        auto end = offset;
        while (end < text.size()) {
            const auto c = text[end];
            if (!((c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'z')
                || (c >= L'A' && c <= L'Z') || c == L'-' || c == L'~')) break;
            ++end;
        }
        if (end == offset || end - offset > 255) return;
        // Ordinal matching finds candidates. Check the actual directory for
        // alternate spellings, including on case-sensitive NTFS directories.
        Path prefix(view.substr(start, offset - start));
        if (!components_.empty()) prefix = prefix.parent_path();
        if (prefix != root_ && !(std::filesystem::exists(prefix) && std::filesystem::equivalent(prefix, root_)))
            return;
        const auto names = entry_names(root_ / view.substr(offset, end - offset));
        found.insert(textformat::diagnostic_path(names.name));
    }

public:
    explicit WindowsArchiveReferenceText(Path root) : root_(std::move(root)) {
        root_.make_preferred();
        auto current = fileio::volume_root(root_);
        auto volume = current.native();
        if (volume.back() != L'\\') volume += L'\\';
        volumes_.push_back(volume);
        if (volume.starts_with(LR"(\\?\UNC\)")) volumes_.push_back(LR"(\\)" + volume.substr(8));
        else if (volume.starts_with(LR"(\\)") && !volume.starts_with(LR"(\\?\)"))
            volumes_.push_back(LR"(\\?\UNC\)" + volume.substr(2));
        else if (volume.starts_with(LR"(\\?\)") && volume.size() == 7 && volume[5] == L':')
            volumes_.push_back(volume.substr(4));
        const Path rest(root_.native().substr(current.native().size()));
        for (const auto& part : rest.relative_path()) {
            if (part.empty()) continue;
            current /= part;
            components_.push_back(entry_names(current));
        }
    }

    void operator()(const std::string& utf8, std::unordered_set<std::string>& found) const {
        if (utf8.find_first_of("/\\") == utf8.npos) return;
        if (utf8.size() > INT_MAX) throw std::length_error("archive reference text exceeds Win32 length limit");
        // Decode the entire value, allowing prose outside a valid path to contain
        // malformed UTF-8. Keep embedded NULs as delimiters.
        std::wstring text(utf8.size(), L'\0');
        const auto size = MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()),
                                              text.data(), static_cast<int>(text.size()));
        if (!size) throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), "decode archive text");
        text.resize(size);
        std::replace(text.begin(), text.end(), L'/', L'\\');
        for (const auto& volume : volumes_) {
            std::size_t from = 0;
            while (from < text.size()) {
                const int index = FindStringOrdinal(FIND_FROMSTART, text.data() + from,
                    static_cast<int>(text.size() - from), volume.data(), static_cast<int>(volume.size()), TRUE);
                if (index < 0) {
                    const auto error = GetLastError();
                    if (error != ERROR_SUCCESS)
                        throw std::system_error(static_cast<int>(error), std::system_category(), "locate archive root");
                    break;
                }
                const auto start = from + index;
                from = start + volume.size();
                collect_at(text, start, from, found);
            }
        }
    }
};
}
