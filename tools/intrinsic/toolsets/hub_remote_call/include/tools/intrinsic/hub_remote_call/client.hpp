#pragma once
#include "tools/intrinsic/hub_remote_call/export.hpp"

#include <functional>
#include <chrono>
#include <optional>
#include <string_view>

#include "dataclass/model_io.hpp"
#include "intercom/cancellable_exchange.hpp"

namespace tools::intrinsic {

namespace hub_remote_call {
inline constexpr std::string_view direct_observe = "declared/computer/observe-direct";
inline constexpr std::string_view direct_act = "declared/computer/act-direct";

inline constexpr bool direct_desktop(std::string_view route) noexcept {
    return route == direct_observe || route == direct_act;
}
} // namespace hub_remote_call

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

/** Stateless, one-shot exchanges shared by native and configured tools.
 * An operator wait must opt in explicitly to interrupting a pending call. */
class SIMPLEX_HUB_REMOTE_CALL_TOOLS_API HubRemoteCallClient {
public:
    HubRemoteCallClient(endpoint::ResolvedEndpoint endpoint, std::chrono::milliseconds timeout);
    static void validate_connection(const endpoint::ResolvedEndpoint& endpoint,
        std::chrono::milliseconds timeout);
    static bool valid_route(std::string_view route) noexcept;

    boost::asio::awaitable<nlohmann::json> request(
        model_io::InvokeQuery query,
        std::string route,
        HubRemoteCallIdentity identity,
        std::optional<std::chrono::milliseconds> deadline = std::nullopt,
        std::stop_token stop = {}) const;

private:
    const endpoint::ResolvedEndpoint endpoint_;
    const std::chrono::milliseconds timeout_;
};

} // namespace tools::intrinsic
