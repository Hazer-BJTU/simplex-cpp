#pragma once

#include "fileio/atomic_write.hpp"
#include "fileio/replace_existing.hpp"

#include <windows.h>
#include <utility>

namespace fileio::win {

class Handle {
public:
    explicit Handle(HANDLE handle = INVALID_HANDLE_VALUE) : value_(handle) {}
    ~Handle() { if (valid()) CloseHandle(value_); }
    Handle(Handle&& other) noexcept : value_(other.release()) {}
    Handle& operator=(Handle&& other) noexcept {
        Handle previous(std::exchange(value_, other.release()));
        return *this;
    }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    HANDLE get() const { return value_; }
    HANDLE release() { return std::exchange(value_, INVALID_HANDLE_VALUE); }
    bool valid() const { return value_ && value_ != INVALID_HANDLE_VALUE; }
private:
    HANDLE value_;
};

[[noreturn]] void fail(const char* operation, DWORD error = GetLastError());
std::filesystem::path absolute_path(const std::filesystem::path& path);
const wchar_t* skip_root(const std::filesystem::path& preferred);
DWORD attributes(HANDLE file);
Handle open_read(const std::filesystem::path& path, bool editable);
FileIdentity identify(HANDLE file, bool editable);
std::size_t read(HANDLE file, char* buffer, std::size_t count);
void write_all(HANDLE file, std::string_view bytes);
void rewind(HANDLE file);
void preserve_security(HANDLE source, HANDLE candidate);
void rename_and_flush(Handle& file, HANDLE directory, const std::wstring& leaf, bool replace);

// Pin the destination directory and rename the candidate by handle. Cleanup
// also uses the open handle, so a stale pathname cannot delete a different file.
class Candidate {
public:
    Candidate(const std::filesystem::path& destination, const wchar_t* prefix, bool create_parents = false);
    ~Candidate();
    Candidate(const Candidate&) = delete;
    Candidate& operator=(const Candidate&) = delete;
    HANDLE get() const { return file_.get(); }
    Handle open_destination() const;
    bool published() const { return !file_.valid(); }
    void flush();
    void publish(bool replace);
private:
    std::wstring leaf_;
    Handle directory_;
    Handle file_;
};

} // namespace fileio::win
