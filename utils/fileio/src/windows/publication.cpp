#include "file.hpp"
#include "fileio/new_file.hpp"

#include <ostream>
#include <streambuf>

namespace fileio {
namespace fs = std::filesystem;

AtomicWriteError::AtomicWriteError(std::error_code code, const std::string& message, bool published)
    : std::system_error(code, message), published_(published) {}
AtomicWriteError::~AtomicWriteError() = default;

namespace {
class FileBuffer final : public std::streambuf {
public:
    explicit FileBuffer(HANDLE file) : file_(file) { setp(buffer_, buffer_ + sizeof(buffer_)); }
private:
    int sync() override {
        win::write_all(file_, {pbase(), static_cast<std::size_t>(pptr() - pbase())});
        setp(buffer_, buffer_ + sizeof(buffer_));
        return 0;
    }
    int_type overflow(int_type value) override {
        sync();
        if (!traits_type::eq_int_type(value, traits_type::eof())) {
            *pptr() = traits_type::to_char_type(value);
            pbump(1);
        }
        return traits_type::not_eof(value);
    }
    char buffer_[8192];
    HANDLE file_;
};
}

struct StagedWrite::Impl : win::Candidate {
    explicit Impl(const fs::path& path) : Candidate(path, L".simplex-write-") {}
};

StagedWrite::StagedWrite(const fs::path& file, const std::function<void(std::ostream&)>& write) {
    if (!write) throw std::invalid_argument("atomic_write requires a writer callback");
    const auto path = win::absolute_path(file);
    fs::create_directories(path.parent_path());
    impl_ = std::make_unique<Impl>(path);
    FileBuffer buffer(impl_->get());
    std::ostream output(&buffer);
    output.exceptions(std::ios::badbit | std::ios::failbit);
    write(output);
    output.flush();
    if (!output) throw std::ios_base::failure("cannot write temporary file");
    impl_->flush();
}
StagedWrite::~StagedWrite() = default;
void StagedWrite::publish() { impl_->publish(true); }

void atomic_write(const fs::path& path, const std::function<void(std::ostream&)>& write) {
    StagedWrite staged(path, write);
    staged.publish();
}

struct NewFile::Impl : win::Candidate {
    explicit Impl(const fs::path& path) : Candidate(path, L".simplex-export-") {}
};
NewFile::NewFile(const fs::path& destination) : impl_(std::make_unique<Impl>(destination)) {}
NewFile::~NewFile() = default;
void NewFile::append(std::string_view bytes) {
    if (impl_->published()) throw std::logic_error("export already published");
    win::write_all(impl_->get(), bytes);
}
void NewFile::publish() {
    if (impl_->published()) throw std::logic_error("export already published");
    impl_->flush();
    impl_->publish(false);
}
} // namespace fileio
