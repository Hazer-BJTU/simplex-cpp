#include "file.hpp"
#include "fileio/read_prefix.hpp"
#include "fileio/streaming.hpp"
#include <algorithm>
#include <array>

namespace fileio {
namespace fs = std::filesystem;

SequentialFile::SequentialFile(void* handle, FileIdentity identity, std::size_t buffer_bytes)
    : handle_(handle), identity_(identity), buffer_(buffer_bytes) {}

SequentialFile SequentialFile::open(const fs::path& path, std::size_t buffer_bytes) {
    if (buffer_bytes < 4 || buffer_bytes > 1024 * 1024) throw std::invalid_argument("invalid stream buffer size");
    auto file = win::open_read(path, false);
    SequentialFile stream(file.get(), win::identify(file.get(), false), buffer_bytes);
    file.release();
    return stream;
}
SequentialFile::SequentialFile(SequentialFile&& other) noexcept
    : handle_(std::exchange(other.handle_, INVALID_HANDLE_VALUE)), identity_(other.identity_),
      buffer_(std::move(other.buffer_)), observed_bytes_(std::exchange(other.observed_bytes_, 0)) {}
SequentialFile& SequentialFile::operator=(SequentialFile&& other) noexcept {
    if (this != &other) {
        win::Handle old(std::exchange(handle_, std::exchange(other.handle_, INVALID_HANDLE_VALUE)));
        identity_ = other.identity_;
        buffer_ = std::move(other.buffer_);
        observed_bytes_ = std::exchange(other.observed_bytes_, 0);
    }
    return *this;
}
SequentialFile::~SequentialFile() { win::Handle cleanup(handle_); }
std::string_view SequentialFile::next() {
    const auto size = win::read(handle_, buffer_.data(), buffer_.size());
    observed_bytes_ += size;
    return {buffer_.data(), size};
}
const FileIdentity& SequentialFile::identity() const noexcept { return identity_; }
std::uintmax_t SequentialFile::observed_bytes() const noexcept { return observed_bytes_; }

static std::string read_up_to(HANDLE file, std::size_t limit) {
    std::string bytes;
    std::array<char, 8192> buffer;
    while (bytes.size() < limit) {
        const auto count = win::read(file, buffer.data(), std::min(buffer.size(), limit - bytes.size()));
        if (!count) break;
        bytes.append(buffer.data(), count);
    }
    return bytes;
}
std::string read_prefix(const fs::path& path, std::size_t max_bytes) {
    auto file = win::open_read(path, false);
    win::identify(file.get(), false);
    return read_up_to(file.get(), max_bytes);
}
EditableSnapshot read_editable_file(const fs::path& path, std::size_t max_bytes) {
    if (max_bytes == SIZE_MAX) throw std::invalid_argument("editable file limit leaves no lookahead byte");
    auto file = win::open_read(path, true);
    const auto before = win::identify(file.get(), true);
    auto bytes = read_up_to(file.get(), max_bytes + 1);
    if (bytes.size() > max_bytes) throw std::length_error("editable file exceeds the configured byte limit");
    if (bytes.size() != before.size || win::identify(file.get(), true) != before)
        throw ReplaceConflict("file changed during initial read");
    return {std::move(bytes), before};
}
} // namespace fileio
