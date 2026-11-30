#include "sqlite_files.hpp"
#include "sqlite_schema.hpp"
#include <fcntl.h>
#include <unistd.h>
#include <sys/stat.h>
#include <system_error>

namespace persistence::sqlite_schema {
void require_regular_store_file(const std::filesystem::path& path) {
    struct stat link {};
    if (::lstat(path.c_str(), &link) != 0) {
        throw std::system_error(errno, std::generic_category(), "inspect SQLite store path");
    }
    if (S_ISLNK(link.st_mode)) {
        throw std::runtime_error("SQLite store path must not be a symlink");
    }
    if (!S_ISREG(link.st_mode)) {
        throw std::runtime_error("SQLite store path must be a regular file");
    }
}

} // namespace persistence::sqlite_schema

namespace persistence::sqlite_files {
namespace {
/** Small descriptor guard for private creation and directory durability. */
class Descriptor {
public:
    explicit Descriptor(int value) : value_(value) {
        if (value < 0) throw std::system_error(errno, std::generic_category(), "SQLite file operation");
    }
    ~Descriptor() { ::close(value_); }
    Descriptor(const Descriptor&) = delete;
    Descriptor& operator=(const Descriptor&) = delete;
    int get() const { return value_; }
private:
    int value_;
};
}

/** Refuse a widely readable store file and narrow it through the opened
 * descriptor; creation already uses 0600, but a copied directory may be wider.
 * The path check repeats the caller's test so the O_NOFOLLOW open below is the
 * last word on a link that appeared in between. */
void restrict_access(const std::filesystem::path& path) {
    sqlite_schema::require_regular_store_file(path);
    Descriptor file(::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW));
    struct stat info {};
    if (::fstat(file.get(), &info) != 0) {
        throw std::system_error(errno, std::generic_category(), "inspect SQLite store permissions");
    }
    if ((info.st_mode & 077) == 0) return;
    if (::fchmod(file.get(), 0600) != 0) {
        throw std::system_error(errno, std::generic_category(), "restrict SQLite store permissions");
    }
}

bool create_private(const std::filesystem::path& path) {
    const int fd = ::open(path.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd >= 0) {
        Descriptor file(fd);
        return true;
    }
    if (errno == EEXIST) return false;
    throw std::system_error(errno, std::generic_category(), "create SQLite store");
}

void sync_directory(const std::filesystem::path& path) {
    Descriptor directory(::open(path.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC));
    if (::fsync(directory.get()) != 0)
        throw std::system_error(errno, std::generic_category(), "sync SQLite directory");
}

void discard_file(const std::filesystem::path& path) noexcept {
    ::unlink(path.c_str());
}
} // namespace persistence::sqlite_files
