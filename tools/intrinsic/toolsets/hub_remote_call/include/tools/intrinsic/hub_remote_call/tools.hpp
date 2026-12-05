#pragma once
#include "tools/intrinsic/hub_remote_call/export.hpp"

#include <functional>
#include <chrono>
#include <optional>

#include "tools/intrinsic/tool_base.hpp"
#include "intercom/cancellable_exchange.hpp"

namespace tools::intrinsic {

/** Trusted identity snapshot, copied at invocation time by the application. */
struct HubRemoteCallRunContext {
    std::string worker_id;
    std::string session_id;
    std::string run_id;
    /// Only operator waits opt into cancellation. Other remote tools settle normally.
    std::stop_token stop{};
};
using HubRemoteCallIdentity = HubRemoteCallRunContext;
using HubRemoteCallIdentityProvider = std::function<HubRemoteCallIdentity()>;


/**
 * Abstract base for future YAML-declared hub request tools. It owns an immutable
 * endpoint and deadline; it borrows no Application or AgentInputState. Each call
 * creates its own connection and correlation ID, so requests share no mutable
 * transport state. The owning tool must remain alive until its request completes.
 *
 * Derived tools supply their declaration, argument/security policy and invoke().
 * This base grants no security policy and publishes no generic arbitrary-route
 * tool. Host worker/session/run identifiers must never come from model arguments.
 */
class SIMPLEX_HUB_REMOTE_CALL_TOOLS_API HubRemoteCallToolBase : public DeclaredTool {
public:
    ~HubRemoteCallToolBase() override;

    /// Keep the base abstract: only a future concrete operation may be registered.
    boost::asio::awaitable<model_io::Content> invoke(
        const model_io::InvokeQuery& query) override = 0;

protected:
    /**
     * Copy the resolved base endpoint and positive timeout. The optional event
     * bus has the same borrowed lifetime as DeclaredTool's confirmation bus.
     * Invalid transport settings throw invalid_argument before any network IO.
     */
    HubRemoteCallToolBase(
        const std::filesystem::path& declaration_file,
        endpoint::ResolvedEndpoint endpoint,
        std::chrono::milliseconds timeout,
        eventbus::AsyncEventBus* bus = nullptr);

    /**
     * Send query.arguments to a code-selected route, echo-check all identifiers,
     * and return the validated response data. Parameters are copied into the
     * coroutine frame so the caller cannot change an in-flight envelope.
     *
     * Success carries an object result; rejection carries code/message. The
     * concrete tool interprets the payload and converts rejection into a tool
     * error. Request IDs and all host identity fields must match the request.
     *
     * Transport, malformed replies and correlation errors raise InvokeException
     * at Stage::Invoke, correlated to query. Diagnostics never include the
     * endpoint query (which can contain a session token) or raw response bytes.
     * Incoming assembled messages are bounded to the Hub's 256 KiB reply budget
     * before JSON parsing, including fragmented messages.
     * Only the operator wait passes a run stop token. There are no retries. The bounded exchange joins
     * its transport cleanup before returning; system DNS can delay that cleanup
     * beyond the reply-validity deadline, as documented by cancellable_exchange.
     *
     * `deadline` replaces the set-wide timeout for one exchange. It exists for
     * operations that legitimately wait for an operator, where the base timeout
     * would otherwise abort a valid request. Absent means the set timeout.
     */
    boost::asio::awaitable<nlohmann::json> request(
        model_io::InvokeQuery query,
        std::string route,
        std::string worker_id,
        std::string session_id,
        std::string run_id,
        std::optional<std::chrono::milliseconds> deadline = std::nullopt,
        std::stop_token stop = {}) const;

private:
    const endpoint::ResolvedEndpoint endpoint_;
    const std::chrono::milliseconds timeout_;
};

} // namespace tools::intrinsic

namespace tools::intrinsic {
/** Read or replace the current session's hub-owned Markdown plan. */
class SIMPLEX_HUB_REMOTE_CALL_TOOLS_API PlanTool final : public HubRemoteCallToolBase {
public:
    PlanTool(endpoint::ResolvedEndpoint endpoint, std::chrono::milliseconds timeout,
        HubRemoteCallIdentityProvider identity);
    void ensure_arguments(model_io::InvokeQuery& query) const override;
    void write_attributes(model_io::InvokeQuery& query) const override;
    boost::asio::awaitable<model_io::Content> invoke(const model_io::InvokeQuery& query) override;
private:
    HubRemoteCallIdentityProvider identity_;
};

/** Default operator reply budget for ask_user, matching the hub's own ceiling. */
inline constexpr std::chrono::milliseconds default_question_timeout{300000};

/**
 * Ask the operator one question and wait for the reply inside the running loop.
 * The tool is read-only and trusted: it changes no local state and does not ask
 * for confirmation. Options are advisory; the panel always accepts free text.
 * A timeout or a lost connection is a normal result, not an invocation failure,
 * so an unanswered question never turns into a failed long-running task.
 */
class SIMPLEX_HUB_REMOTE_CALL_TOOLS_API AskUserTool final : public HubRemoteCallToolBase {
public:
    AskUserTool(endpoint::ResolvedEndpoint endpoint, std::chrono::milliseconds timeout,
        std::chrono::milliseconds question_timeout, HubRemoteCallIdentityProvider identity);
    void ensure_arguments(model_io::InvokeQuery& query) const override;
    void write_attributes(model_io::InvokeQuery& query) const override;
    boost::asio::awaitable<model_io::Content> invoke(const model_io::InvokeQuery& query) override;
private:
    HubRemoteCallIdentityProvider identity_;
    const std::chrono::milliseconds question_timeout_;
};
} // namespace tools::intrinsic
