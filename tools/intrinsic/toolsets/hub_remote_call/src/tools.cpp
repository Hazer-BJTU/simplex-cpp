#include "tools/intrinsic/hub_remote_call/toolset.hpp"
#include "tools/intrinsic/hub_remote_call/schemas.hpp"
#include "tools/intrinsic/hub_remote_call/subagents.hpp"

#include <stdexcept>

namespace tools::intrinsic {

HubRemoteCallToolSet::HubRemoteCallToolSet(
    endpoint::ResolvedEndpoint endpoint,
    std::chrono::milliseconds timeout,
    HubRemoteCallIdentityProvider identity,
    std::chrono::milliseconds question_timeout)
    : endpoint_(std::move(endpoint)), timeout_(timeout)
{
    HubRemoteCallClient::validate_connection(endpoint_, timeout_);
    const auto question_ms = question_timeout.count();
    if (question_ms < 60000 || question_ms > 1800000) {
        throw std::invalid_argument(
            "hub_remote_call question timeout must be between 60000 and 1800000 ms");
    }
    register_tools({
        std::make_shared<PlanTool>(endpoint_, timeout_, identity),
        std::make_shared<AskUserTool>(endpoint_, timeout_, question_timeout, identity),
        std::make_shared<SubagentForkTool>(endpoint_, timeout_, identity),
        std::make_shared<SubagentSendTool>(endpoint_, timeout_, identity),
        std::make_shared<SubagentReceiveTool>(endpoint_, timeout_, identity)
    });
    declare_capability_group("plan", {"plan"});
    declare_capability_group("subagents", {
        "subagent_fork", "subagent_send", "subagent_receive"
    });
    declare_capability_group("questions", {"ask_user"});
    load_skill(hub_remote_call::schema_directory() / "skill.yaml");
}

std::string_view HubRemoteCallToolSet::name() const noexcept
{
    return "hub_remote_call";
}

const endpoint::ResolvedEndpoint& HubRemoteCallToolSet::endpoint() const noexcept
{
    return endpoint_;
}

std::chrono::milliseconds HubRemoteCallToolSet::timeout() const noexcept
{
    return timeout_;
}

HubRemoteCallToolBase::HubRemoteCallToolBase(
    const std::filesystem::path& declaration_file,
    endpoint::ResolvedEndpoint endpoint,
    std::chrono::milliseconds timeout,
    eventbus::AsyncEventBus* bus)
    : DeclaredTool(declaration_file, bus),
      client_(std::move(endpoint), timeout)
{}

HubRemoteCallToolBase::~HubRemoteCallToolBase() = default;

boost::asio::awaitable<nlohmann::json> HubRemoteCallToolBase::request(
    model_io::InvokeQuery query,
    std::string route,
    std::string worker_id,
    std::string session_id,
    std::string run_id,
    std::optional<std::chrono::milliseconds> deadline,
    std::stop_token stop) const
{
    return client_.request(std::move(query), std::move(route),
        {std::move(worker_id), std::move(session_id), std::move(run_id)}, deadline, stop);
}

} // namespace tools::intrinsic
