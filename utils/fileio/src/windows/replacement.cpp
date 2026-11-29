#include "file.hpp"
#include "../replacement_compare.hpp"

namespace fileio {
namespace fs = std::filesystem;
ReplaceConflict::ReplaceConflict(const std::string& message) : std::runtime_error(message) {}

struct StagedReplacement::Impl {
    fs::path path;
    win::Handle source;
    FileIdentity original;
    std::vector<char> buffer;
    std::unique_ptr<win::Candidate> candidate;
    std::stop_token stop;
    std::uintmax_t scanned = 0;
    std::uintmax_t written = 0;

    Impl(const fs::path& file, std::size_t size, std::stop_token token)
        : path(win::absolute_path(file)), source(win::open_read(path, true)),
          original(win::identify(source.get(), true)), buffer(size), stop(token) {}

    win::Candidate& output() {
        if (!source.valid()) throw std::logic_error("replacement transaction is closed");
        if (!candidate) candidate = std::make_unique<win::Candidate>(path, L".simplex-edit-");
        return *candidate;
    }
    win::Handle reopen() const {
        auto file = win::open_read(path, true);
        if (win::identify(file.get(), true) != original)
            throw ReplaceConflict("file changed before replacement");
        return file;
    }
};

StagedReplacement::StagedReplacement(const fs::path& path, std::size_t size, std::stop_token stop) {
    check_cancelled(stop);
    if (size < 4 || size > 1024 * 1024) throw std::invalid_argument("invalid stream buffer size");
    impl_ = std::make_unique<Impl>(path, size, stop);
}
StagedReplacement::~StagedReplacement() = default;
StagedReplacement::StagedReplacement(StagedReplacement&&) noexcept = default;
StagedReplacement& StagedReplacement::operator=(StagedReplacement&&) noexcept = default;

std::string_view StagedReplacement::next_source() {
    if (!impl_ || !impl_->source.valid()) return {};
    check_cancelled(impl_->stop);
    const auto n = win::read(impl_->source.get(), impl_->buffer.data(), impl_->buffer.size());
    impl_->scanned += n;
    return {impl_->buffer.data(), n};
}
void StagedReplacement::restart_source() {
    if (!impl_ || !impl_->source.valid()) throw std::logic_error("replacement source is closed");
    check_cancelled(impl_->stop);
    win::rewind(impl_->source.get());
    impl_->scanned = 0;
}
const FileIdentity& StagedReplacement::identity() const noexcept {
    static constexpr FileIdentity empty{};
    return impl_ ? impl_->original : empty;
}
std::uintmax_t StagedReplacement::source_bytes() const noexcept { return impl_ ? impl_->scanned : 0; }
std::uintmax_t StagedReplacement::candidate_bytes() const noexcept { return impl_ ? impl_->written : 0; }

void StagedReplacement::copy_prefix(std::uintmax_t bytes) {
    if (!impl_ || bytes > impl_->scanned || impl_->written)
        throw std::logic_error("invalid replacement prefix");
    if (!bytes) return;
    auto source = impl_->reopen();
    std::vector<char> chunk(detail::kCompareChunk);
    while (bytes) {
        check_cancelled(impl_->stop);
        const auto n = win::read(source.get(), chunk.data(), std::min<std::uintmax_t>(chunk.size(), bytes));
        if (!n) throw ReplaceConflict("source shortened during prefix copy");
        write({chunk.data(), n});
        bytes -= n;
    }
}
void StagedReplacement::write(std::string_view bytes) {
    if (!impl_) throw std::logic_error("replacement transaction is closed");
    auto& candidate = impl_->output();
    while (!bytes.empty()) {
        check_cancelled(impl_->stop);
        const auto part = bytes.substr(0, detail::kCompareChunk);
        win::write_all(candidate.get(), part);
        impl_->written += part.size();
        bytes.remove_prefix(part.size());
    }
}
void StagedReplacement::discard() noexcept {
    if (impl_) {
        impl_->candidate.reset();
        impl_->written = 0;
    }
}
void StagedReplacement::publish(std::uintmax_t offset, std::string_view matched, SourceObserver* observer) {
    if (!impl_ || !impl_->source.valid()) throw std::logic_error("replacement transaction is closed");
    auto& tx = *impl_;
    check_cancelled(tx.stop);
    if (tx.original.size != tx.scanned || offset > tx.scanned || matched.size() > tx.scanned - offset ||
        tx.written < tx.scanned - matched.size()) throw ReplaceConflict("replacement does not match the scanned span");
    auto& candidate = tx.output();
    auto source = candidate.open_destination();
    if (win::identify(source.get(), true) != tx.original)
        throw ReplaceConflict("destination changed before comparison");
    LARGE_INTEGER length{};
    if (!GetFileSizeEx(candidate.get(), &length)) win::fail("inspect replacement candidate");
    if (static_cast<std::uintmax_t>(length.QuadPart) != tx.written)
        throw ReplaceConflict("candidate length differs from the number of bytes written");
    win::rewind(candidate.get());
    detail::compare_exact(source.get(), candidate.get(), offset, 0, observer, tx.stop);
    detail::skip_bytes(candidate.get(), tx.written - (tx.scanned - matched.size()), tx.stop);
    detail::compare_expected(source.get(), matched.size(), matched, tx.stop);
    detail::compare_to_end(source.get(), candidate.get(), offset + matched.size(), observer, tx.stop);
    win::preserve_security(source.get(), candidate.get());
    candidate.flush();
    // Recheck both the requested path and the exact entry the rename will
    // replace. A parent junction could have been retargeted during verification.
    tx.reopen();
    if (win::identify(candidate.open_destination().get(), true) != tx.original)
        throw ReplaceConflict("destination changed before publication");
    check_cancelled(tx.stop);
    source = win::Handle{};
    tx.source = win::Handle{};
    candidate.publish(true);
}

void replace_existing_file(const fs::path& path, const EditableSnapshot& expected, std::string_view bytes) {
    StagedReplacement tx(path);
    if (tx.identity() != expected.identity || tx.identity().size != expected.bytes.size())
        throw ReplaceConflict("file identity changed after initial read");
    std::size_t offset = 0;
    for (auto chunk = tx.next_source(); !chunk.empty(); chunk = tx.next_source()) {
        if (std::string_view(expected.bytes).substr(offset, chunk.size()) != chunk)
            throw ReplaceConflict("file contents changed after initial read");
        offset += chunk.size();
    }
    tx.write(bytes);
    tx.publish(0, expected.bytes);
}
} // namespace fileio
