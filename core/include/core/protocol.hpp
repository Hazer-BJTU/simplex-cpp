#pragma once
#include "core/export.hpp"

/**
 * @file core/protocol.hpp
 * @brief The worker boundary: admission types and the projections they publish.
 *
 * The wire shapes themselves live in `protocol/wire.hpp`; this header owns the
 * application side of the boundary. `parse_input` and `parse_history_request`
 * decode a request through the protocol codec and then apply the policy only the
 * application can decide (admission window, resource limits, option categories).
 * The projection functions keep their display budgets and structural byte
 * accounting here, and build their output from the protocol records so a field
 * can only be added in one place.
 *
 * Resource limits stay with their owner: they describe how much this worker
 * sends, not what a conforming worker must accept.
 */
#include <cstddef>
#include <cstdint>
#include <string>
#include <stdexcept>
#include <nlohmann/json.hpp>
#include "dataclass/model_io.hpp"
#include "protocol/wire.hpp"

namespace core {
/** Reject unsafe session path components before any filesystem access. */
SIMPLEX_CORE_PROTOCOL_API void validate_session_id(const std::string& id);
/** Payload option validation failure, distinguishable from other input errors. */
class SIMPLEX_CORE_PROTOCOL_API InputOptionsError : public std::invalid_argument {
public:
    using std::invalid_argument::invalid_argument;
};

/** Serialized work admitted by the worker payload consumer. */
enum class InputOperation { Message, Continue, Compact };

/** Stable wire spelling for a validated operation. */
SIMPLEX_CORE_PROTOCOL_API const char* operation_name(InputOperation operation);

/** A validated payload; compact's internal user message is supplied by core. */
struct Input {
    std::string request_id;
    InputOperation operation = InputOperation::Message;
    bool has_message = true;
    model_io::MessageItem message;
    /** Validated category objects; applied only when this payload is admitted. */
    nlohmann::json options = nlohmann::json::object();
};
/**
 * Parse a message's ordered content parts into user MessageItem::content.
 * Each part requires type (text/binary/external_ref) as its encoding and
 * modality (text/image/audio/video/document) as its media category, plus
 * nonempty raw. Both labels are explicit and required: the boundary neither
 * infers a category from the encoding nor accepts an unknown one, so an
 * attachment can never arrive as text by omission. Optional object metadata is
 * preserved in Content::extras without injecting category fields.
 * Binary/reference bytes are retained verbatim: this boundary neither decodes
 * nor fetches them. An adapter maps the modalities it supports and rejects the
 * rest; this boundary does not decide what a provider can carry.
 *
 * Optional options must contain category objects. Model and confirmation values
 * are validated by their handlers; tools is a reserved empty object. Unknown
 * categories are rejected. Parsing never applies options or calls a provider.
 *
 * Reject invalid shapes and attempts to supply roles or tool-call metadata.
 * Continue and compact requests must not carry content or legacy text. Parsing never
 * mutates payload.
 */
SIMPLEX_CORE_PROTOCOL_API Input parse_input(const nlohmann::json& payload);
/** Validated, read-only history page request. It never starts an agent run. */
struct HistoryRequest {
    std::string request_id;
    std::size_t start = 0;
    std::size_t step = 0;
    std::size_t limit = 10;
    std::optional<protocol::HistoryInputCursor> user_cursor = std::nullopt;
};
SIMPLEX_CORE_PROTOCOL_API HistoryRequest parse_history_request(const nlohmann::json& payload);
/** The worker message for a query the transport refused before validation. */
struct QueryRejection {
    protocol::EventName event = protocol::EventName::history_error;
    protocol::QueryErrorData data;
};
/**
 * Build the correlated refusal for a rejected query. `operation` selects the
 * event name, and the transport's machine-readable code (`query_queue_full` or
 * `query_too_large`) is preserved so a client can tell a transient queue
 * rejection from an oversized query. Validation failures use QueryErrorData
 * directly and carry no code: they name no transport-level refusal.
 */
SIMPLEX_CORE_PROTOCOL_API QueryRejection query_rejection(const nlohmann::json& request_id,
                               const std::string& operation, const std::string& code);
/** Complete UTF-8 JSON history event budget, excluding WebSocket framing. */
inline constexpr std::size_t history_event_max_bytes = 256 * 1024;
/** Reserved for the worker envelope, including escaped correlation IDs. */
inline constexpr std::size_t history_envelope_max_bytes = 4 * 1024;
inline constexpr std::size_t history_page_max_bytes =
    history_event_max_bytes - history_envelope_max_bytes;
/**
 * Project a display page of at most history_page_max_bytes when dump() is used
 * with its default compact UTF-8 encoding. Count user content, response content,
 * reasoning, JSON escaping, separators and all page metadata, including revision.
 * The remaining envelope allowance keeps worker history events within
 * history_event_max_bytes. Clients can opt into an additional input cursor.
 * Answer previews have a separate encoded aggregate budget and expose a
 * committed source for exact answer_page() reads. Reasoning stays a short
 * explicit preview. Whole turns/steps preserve the existing history cursor.
 * It does not copy the entire AgentInputState or mutate the source state.
 */
SIMPLEX_CORE_PROTOCOL_API nlohmann::json history_page(const model_io::AgentInputState& state,
                            const HistoryRequest& request,
                            std::uint64_t revision = 0,
                            const std::string& worker_id = "");
/** Maximum encoded event size before the transport queue, including its envelope. */
inline constexpr std::size_t display_event_max_bytes = 1024 * 1024;
/** UTF-8 byte limit shared by compact validation and summary delivery. */
inline constexpr std::size_t compact_summary_max_bytes = 32 * 1024;
/**
 * Bounded display copies only. These functions never alter model state, tool
 * execution arguments or provider replay metadata. Answers receive a larger
 * aggregate budget than reasoning; omitted native extras are not forwarded.
 */
SIMPLEX_CORE_PROTOCOL_API nlohmann::json display_value(const nlohmann::json& value);
/**
 * Preserve a compact summary within compact_summary_max_bytes verbatim while
 * bounding its other metadata as diagnostics. An oversized summary becomes an
 * explicit omission object, never an apparently complete string prefix.
 * Taking ownership lets the emitter move the summary without copying it.
 * The complete encoded event still passes through the transport byte budget.
 */
SIMPLEX_CORE_PROTOCOL_API nlohmann::json display_compact(nlohmann::json value);
/**
 * Tool display batches keep correlation/classification outside diagnostic
 * traversal. Each represented entry has independent argument, output and
 * annotation budgets, so an early complex call cannot hide a later call.
 * Batches expose at most 64 entries and explicitly count an omitted suffix.
 * These copies are never used for dispatch or confirmation authorization.
 */
SIMPLEX_CORE_PROTOCOL_API nlohmann::json display_calls(const std::vector<model_io::InvokeQuery>& calls);
SIMPLEX_CORE_PROTOCOL_API nlohmann::json display_results(const std::vector<model_io::MessageItem>& results);
/** Bounded, answer-first JSON; live and history use separate encoded budgets. */
SIMPLEX_CORE_PROTOCOL_API nlohmann::json response_preview(const model_io::MessageItem& response,
    std::size_t step, std::size_t answer_budget);
/** Canonical content fingerprint also invalidates sources after writable-hook edits. */
SIMPLEX_CORE_PROTOCOL_API nlohmann::json answer_source(const model_io::AgentLoopStep& response,
    std::size_t turn, std::size_t step, const std::string& worker_id);
SIMPLEX_CORE_PROTOCOL_API nlohmann::json project_response(const model_io::AgentInputState& state,
    std::size_t turn, std::size_t step, const std::string& worker_id);
/**
 * Read one UTF-8 answer segment from a committed response. The caller supplies
 * worker_id, turn, step, commit_sequence, fingerprint, part and byte offset. A worker change,
 * compaction or invalid cursor fails explicitly. There is no canonical answer
 * size limit; each reply contains at most 32 KiB of original bytes. No reasoning,
 * extras, filesystem path or executable operation is exposed by this query.
 */
SIMPLEX_CORE_PROTOCOL_API nlohmann::json answer_page(const model_io::AgentInputState& state,
    const nlohmann::json& request, const std::string& worker_id);
/** Generate a process-independent correlation identity; never reuse tool IDs. */
SIMPLEX_CORE_PROTOCOL_API std::string new_identity();
} // namespace core
