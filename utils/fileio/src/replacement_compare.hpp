#pragma once

#include "fileio/cancellation.hpp"
#include "fileio/staged_replace.hpp"

#ifdef _WIN32
#include "windows/file.hpp"
#else
#include "posix_identity.hpp"
#endif

#include <algorithm>
#include <cstring>

namespace fileio::detail {
#ifdef _WIN32
inline std::size_t read_some(HANDLE file, char* buffer, std::size_t count) {
    std::size_t total = 0;
    while (total < count) {
        const auto n = win::read(file, buffer + total, count - total);
        if (!n) break;
        total += n;
    }
    return total;
}
#endif

// FileWork executes on pthreads, whose default stack may be only 128 KiB
// (musl). Keep these fixed-size IO buffers on the heap: two comparison buffers
// alone would otherwise consume that entire stack before caller/Asio frames.
constexpr std::size_t kCompareChunk = 64 * 1024;

/** Read from both descriptors and require identical bytes. */
template<class File>
void compare_exact(
    File left, File right, std::uintmax_t bytes, std::uintmax_t base,
    SourceObserver* observer, std::stop_token stop)
{
    std::vector<char> first(kCompareChunk);
    std::vector<char> second(kCompareChunk);
    std::uintmax_t compared = 0;
    while (compared < bytes) {
        check_cancelled(stop);
        const auto want = static_cast<std::size_t>(
            std::min<std::uintmax_t>(first.size(), bytes - compared));
        const auto left_count = detail::read_some(left, first.data(), want);
        const auto right_count = detail::read_some(right, second.data(), want);
        if (left_count != right_count || left_count == 0) {
            throw ReplaceConflict("file changed before replacement");
        }
        if (std::memcmp(first.data(), second.data(), left_count) != 0) {
            throw ReplaceConflict("file contents changed before replacement");
        }
        if (observer != nullptr) {
            observer->observe(base + compared, {first.data(), left_count});
        }
        compared += left_count;
    }
}

/** Require `bytes` bytes of `descriptor` to equal `expected`. */
template<class File>
void compare_expected(
    File descriptor, std::uintmax_t bytes, std::string_view expected, std::stop_token stop)
{
    std::vector<char> chunk(kCompareChunk);
    std::uintmax_t consumed = 0;
    while (consumed < bytes) {
        check_cancelled(stop);
        const auto want = static_cast<std::size_t>(
            std::min<std::uintmax_t>(chunk.size(), bytes - consumed));
        const auto count = detail::read_some(descriptor, chunk.data(), want);
        if (count == 0 ||
            std::memcmp(chunk.data(), expected.data() + consumed, count) != 0) {
            throw ReplaceConflict("matched region changed before replacement");
        }
        consumed += count;
    }
}

/** Require both descriptors to end together with identical remaining bytes. */
template<class File>
void compare_to_end(
    File left, File right, std::uintmax_t base, SourceObserver* observer, std::stop_token stop)
{
    std::vector<char> first(kCompareChunk);
    std::vector<char> second(kCompareChunk);
    std::uintmax_t compared = 0;
    for (;;) {
        check_cancelled(stop);
        const auto left_count = detail::read_some(left, first.data(), first.size());
        const auto right_count = detail::read_some(right, second.data(), second.size());
        if (left_count != right_count) {
            throw ReplaceConflict("file length changed before replacement");
        }
        if (left_count == 0) return;
        if (std::memcmp(first.data(), second.data(), left_count) != 0) {
            throw ReplaceConflict("file contents changed before replacement");
        }
        if (observer != nullptr) observer->observe(base + compared, {first.data(), left_count});
        compared += left_count;
    }
}

/** Discard exactly `bytes` bytes from one descriptor. */
template<class File>
void skip_bytes(File descriptor, std::uintmax_t bytes, std::stop_token stop)
{
    std::vector<char> chunk(kCompareChunk);
    std::uintmax_t skipped = 0;
    while (skipped < bytes) {
        check_cancelled(stop);
        const auto want = static_cast<std::size_t>(
            std::min<std::uintmax_t>(chunk.size(), bytes - skipped));
        const auto count = detail::read_some(descriptor, chunk.data(), want);
        if (count == 0) throw ReplaceConflict("replacement region is missing");
        skipped += count;
    }
}

} // namespace fileio::detail
