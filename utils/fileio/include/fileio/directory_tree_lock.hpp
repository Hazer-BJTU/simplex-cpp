#pragma once

#include "fileio/export.hpp"

#include <filesystem>
#include <vector>

namespace fileio {

/**
 * Nonblocking coordination for mutations below an absolute directory.
 * Locks existing ancestors shared, top down, and the deepest existing directory
 * exclusive. Retain this guard across validation and creation/removal below the
 * requested directory. Thus a concurrent ancestor/descendant mutation cannot
 * pass validation independently, even when intermediate directories do not yet
 * exist. Unrelated trees can proceed concurrently.
 *
 * Uses inode flock locks on Linux and kernel objects keyed by the directory's
 * volume and file ID on Windows. Requires readable ancestors and creates no
 * lock files in system directories. Cooperating operations must use this same
 * protocol. This does not protect against arbitrary filesystem writers or
 * provide distributed-filesystem locking. Busy acquisition throws system_error;
 * no operation waits while holding a partial lock chain.
 */
class SIMPLEX_FILEIO_API DirectoryTreeLock {
public:
    explicit DirectoryTreeLock(const std::filesystem::path& directory);
    ~DirectoryTreeLock();
    DirectoryTreeLock(const DirectoryTreeLock&) = delete;
    DirectoryTreeLock& operator=(const DirectoryTreeLock&) = delete;

private:
#ifdef _WIN32
    std::vector<void*> handles_;
#else
    std::vector<int> descriptors_;
#endif
};

} // namespace fileio
