#pragma once
#include "tools/intrinsic/reading/export.hpp"

#include "tools/intrinsic/tool_base.hpp"
#include "tools/intrinsic/file_work.hpp"

namespace tools::intrinsic {

/**
 * Read a regular file as text lines or bytes. Immutable per-instance limits;
 * ReadOnly and Trusted;
 * relative paths use the host working directory, with no workspace sandbox.
 * Blocking scans run on the bounded FileWork executor, not the calling strand.
 * Cooperative cancellation is checked between source chunks; invoke joins
 * its job before returning. No confirmation,
 * file writes or shared cursors are involved. Concurrent invocations are safe
 * but do not promise a snapshot of files modified by other actors.
 */
class SIMPLEX_READING_TOOLS_API ReadTextTool final : public DeclaredTool {
public:
    /// Default host limits. The file ceiling is the largest configurable value:
    /// scanning is bounded memory, so a large file is a latency cost, not a
    /// memory one. The rendered output budget is deliberately much smaller.
    static constexpr std::size_t kMaxFileBytes = 1024 * 1024 * 1024;
    static constexpr std::size_t kMaxOutputBytes = 64 * 1024;
    static constexpr std::size_t kMaxConfiguredFileBytes = 1024 * 1024 * 1024;
    static constexpr std::size_t kMaxConfiguredOutputBytes = 16 * 1024 * 1024;
    static constexpr std::uint64_t kDefaultCount = 200;

    /// Load the runtime YAML declaration; a missing declaration disables routing.
    explicit ReadTextTool(std::shared_ptr<FileWork> work = std::make_shared<FileWork>());

    /// Validate combinations and materialize defaults before registry execution.
    void ensure_arguments(model_io::InvokeQuery& query) const override;
    /// Set fixed read-only/trusted attributes; YAML cannot change this policy.
    void write_attributes(model_io::InvokeQuery& query) const override;
    /// Read, render bounded output and append advisory encoding/truncation hints.
    /// File/range errors become the shared InvokeException failure contract.
    boost::asio::awaitable<model_io::Content> invoke(
        const model_io::InvokeQuery& query) override;

private:
    std::shared_ptr<FileWork> work_;
    std::size_t max_file_bytes_ = kMaxFileBytes;
    std::size_t max_output_bytes_ = kMaxOutputBytes;
};

} // namespace tools::intrinsic
