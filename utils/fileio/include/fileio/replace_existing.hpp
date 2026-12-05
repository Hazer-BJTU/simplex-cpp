#pragma once

#include "fileio/export.hpp"

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <stdexcept>
#include <string>
#include <string_view>

namespace fileio {

/** The target changed during snapshot acquisition or before publication. */
class SIMPLEX_FILEIO_API ReplaceConflict : public std::runtime_error {
public:
    explicit ReplaceConflict(const std::string& reason);
};

/** Identity and mutation metadata from the opened file. On Windows, device
 * and inode/file_id_high identify the volume and file, mode holds Win32
 * attributes, and the security descriptor is preserved directly by handle. */
struct FileIdentity {
    std::uintmax_t device = 0;
    std::uintmax_t inode = 0;
    std::uintmax_t size = 0;
    std::uintmax_t mode = 0;
    std::uintmax_t owner = 0;
    std::uintmax_t group = 0;
    std::uintmax_t links = 0;
    std::intmax_t modified_seconds = 0;
    std::intmax_t changed_seconds = 0;
    long modified_nanoseconds = 0;
    long changed_nanoseconds = 0;

#ifdef _WIN32
    std::uint64_t file_id_high = 0; // upper half of the Windows 128-bit file ID
#endif

    bool operator==(const FileIdentity&) const = default;
};

/** Bytes and identity from one validated open, kept together through editing. */
struct EditableSnapshot {
    std::string bytes;
    FileIdentity identity;
};

/**
 * Read bytes and identity from one open of an existing single-link regular
 * file, without following its final symlink. Rejects an in-place change
 * observed during the read. Throws std::length_error when larger than
 * max_bytes. The parent path may still contain symlinks. This synchronous
 * read is not an atomic filesystem snapshot.
 */
[[nodiscard]] SIMPLEX_FILEIO_API EditableSnapshot read_editable_file(
    const std::filesystem::path& path, std::size_t max_bytes);

/**
 * Atomically publish replacement bytes for an existing single-link regular file.
 *
 * Checks opened-file content and metadata against the initial snapshot, then
 * checks identity and metadata again immediately before rename. Rejects final
 * symlinks, files with multiple hard links, special mode bits, missing files
 * and conflicts.
 * On POSIX, preserves owner, group and mode bits. Windows preserves the owner,
 * group and DACL and refuses encrypted files and named streams. Other metadata
 * is filesystem-specific. An independent writer that
 * ignores this protocol may race after the final check; this is best-effort
 * conflict detection, not an atomic compare-and-swap transaction.
 *
 * The temporary file is created in the same directory and removed on any
 * failure before rename. An AtomicWriteError with published()==true means the
 * new contents are visible but directory synchronization failed. Other errors
 * occur before publication. No parent directories are created.
 */
SIMPLEX_FILEIO_API void replace_existing_file(
    const std::filesystem::path& path,
    const EditableSnapshot& expected,
    std::string_view replacement);

} // namespace fileio
