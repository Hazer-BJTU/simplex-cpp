#pragma once
#include "tools/intrinsic/hub_remote_call/export.hpp"

#include <chrono>

#include "tools/intrinsic/toolset_base.hpp"
#include "tools/intrinsic/hub_remote_call/tools.hpp"

namespace tools::intrinsic {

/**
 * Optional host-injected toolset for session-scoped hub operations. Core creates
 * it only when hub_remote_call is configured. The optional ordered list selects
 * native and inline declarations once, without startup networking. The identity
 * provider returns a fresh trusted snapshot for each invocation.
 */
class SIMPLEX_HUB_REMOTE_CALL_TOOLS_API HubRemoteCallToolSet final : public IntrinsicToolSet {
public:
    /// Reject unusable endpoint/deadline settings without attempting a connection.
    HubRemoteCallToolSet(
        endpoint::ResolvedEndpoint endpoint,
        std::chrono::milliseconds timeout,
        HubRemoteCallIdentityProvider identity,
        std::chrono::milliseconds question_timeout = default_question_timeout,
        const std::optional<nlohmann::json>& tools = std::nullopt);

    std::string_view name() const noexcept override;

    /// Immutable settings owned by this set, valid for its lifetime.
    const endpoint::ResolvedEndpoint& endpoint() const noexcept;
    std::chrono::milliseconds timeout() const noexcept;

private:
    const endpoint::ResolvedEndpoint endpoint_;
    const std::chrono::milliseconds timeout_;
};

} // namespace tools::intrinsic
