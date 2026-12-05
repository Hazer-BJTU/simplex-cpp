#pragma once

#include "fileio/export.hpp"

#include <filesystem>

namespace fileio {
/**
 * Nonblocking ownership (exclusive by default) of a stable lock file.
 *
 * All writers must cooperate and use the same path on a local filesystem.
 * POSIX uses flock; Windows locks the first byte with LockFileEx.
 * Never unlink or replace the lock file while it may be used.
 * The descriptor is close-on-exec so executed tools cannot retain ownership.
 * Destruction (including exception unwinding) releases ownership; the kernel
 * also releases it when the owning process exits. This is not a distributed lock.
 */
class SIMPLEX_FILEIO_API SessionLock {
public:
    /** Shared leases exclude management mutations while allowing state readers. */
    enum class Mode { Exclusive, Shared };
    explicit SessionLock(const std::filesystem::path& path, Mode mode = Mode::Exclusive);
    ~SessionLock();
    SessionLock(const SessionLock&) = delete;
    SessionLock& operator=(const SessionLock&) = delete;

private:
#ifdef _WIN32
    void* handle_;
#else
    int descriptor_ = -1;
#endif
};
}
