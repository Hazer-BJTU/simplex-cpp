#pragma once

#include "dataclass/model_io.hpp"
#include "loop/experimental.hpp"

#include <boost/asio/any_io_executor.hpp>
#include <boost/asio/awaitable.hpp>
#include <functional>

#include <cstddef>
#include <cstdint>
#include <optional>
#include <stdexcept>
#include <string>

namespace llm {
class LLMModel;
}

namespace tools {
class ToolRegistry;
}

namespace eventbus {
class EventBus;
}

namespace loop {

/** Describes why one invocation ended, independently of the session lifetime. */
enum class RunStatus {
    Completed, // A final model response was committed without tool calls.
    Cancelled, // A stop request was observed and required results were committed.
    ExchangeLimit, // More work remained at the cap; any last tool batch is settled.
    Failed,    // Inspect error and state.loop before deciding how to continue.
    AutoCompactRequired, // Settled boundary; the host may compact before continuing.
    ExperimentalLimit // Research budget ended at a settled boundary.
};

/** Where a failed invocation originated; not a claim that retry will succeed. */
enum class RunFailureStage {
    Other,
    ModelRequest
};

/**
 * Admission is refused because earlier tool effects cannot be replayed safely.
 *
 * The caller receives the original Tools or Blocked phase and decides how to
 * inspect or repair the persistent state. run() does not change that state or
 * convert this condition into an ordinary Failed result.
 */
class RecoveryRequired : public std::runtime_error {
public:
    RecoveryRequired(model_io::LoopPhase phase, std::string message);
    ~RecoveryRequired() override;

    [[nodiscard]] model_io::LoopPhase phase() const noexcept { return phase_; }

private:
    model_io::LoopPhase phase_;
};

/** Typed boundary reason; never inferred from a diagnostic string. */
enum class AutoCompactReason { None, TokenThreshold, ExchangeLimit };

/**
 * Summary returned to the caller after a run, including edit-hook failures.
 *
 * This is not a second persistence object. Accepted runs write their status and
 * error into AgentInputState::loop before returning. Failures before admission
 * do not create a new progress record; their diagnostic is available only here
 * and in logging. RecoveryRequired is a distinct exception, not a RunResult.
 * Recovery may already have committed previously buffered results.
 */
struct RunResult {
    RunStatus status = RunStatus::Failed;

    /// Number of model responses committed by this invocation, not the session.
    std::size_t completed_exchanges = 0;

    /// Diagnostic text on failure; tool-level failures remain in tool results.
    std::string error;

    /// Latest committed exchange usage, absent when unavailable or overflowing.
    std::optional<std::uint64_t> last_exchange_tokens;
    AutoCompactReason auto_compact_reason = AutoCompactReason::None;

    /// ModelRequest only when converse() raised before committing its response.
    RunFailureStage failure_stage = RunFailureStage::Other;
    std::string experimental_reason;
};

/** Awaited durability boundaries; these do not replace synchronous events. */
enum class Checkpoint { BeforeTools, ResultsReady, StepFinished, RunFinished };

/** A byte threshold for tool images and a retention floor in complete image-bearing messages. */
struct MultimodalTrimming {
    std::size_t max_bytes = 0; // Disabled by default.
    std::size_t min_keep_messages = 1;
};

/** Optional, invocation-scoped input at settled exchange boundaries. Both
 * callbacks run synchronously on the loop executor. The host can decline
 * the final state swap if cancellation wins during integration. */
struct Steering {
    std::function<const model_io::MessageItem*()> pending;
    std::function<bool(model_io::AgentInputState&, model_io::AgentInputState&&)> commit;
};

/** Limits one invocation; it does not change model generation configuration. */
struct Options {
    /// A present cap must be positive; nullopt is reserved for uncapped hosts.
    /// The last exchange's tool batch always settles before a boundary return.
    std::optional<std::size_t> max_exchanges = 32;
    /// Zero disables automatic compaction, including exchange-cap conversion.
    /// Positive values compare strictly against the latest prompt + generated.
    std::uint64_t auto_compact_threshold = 0;
    /** Optional host durability barrier, awaited after the corresponding event.
     * The host may read frozen state but must not mutate it. No tool dispatch,
     * result projection or subsequent model request crosses an unfinished
     * barrier. Explicit stop requests do not cancel an outstanding checkpoint.
     * Failure follows the same recovery path as a checkpoint observer failure.
     */
    std::function<boost::asio::awaitable<void>(Checkpoint)> checkpoint;

    ExperimentalControl experimental;
    /// Only the first externally supplied message, never a compact instruction.
    bool reset_experimental = false;
    /// Compact finishes its replacement before the host applies the budget.
    bool defer_experimental_boundary = false;
    /// Continue tool-free responses whose content has no nonempty raw value.
    /// Reasoning is not an answer; each empty response still consumes budgets.
    /// Single-request operations such as compact must explicitly disable this.
    bool empty_advance = true;
    MultimodalTrimming multimodal_trimming{};
    const Steering* steering = nullptr;
};

} // namespace loop
