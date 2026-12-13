#include "tools/intrinsic/hub_remote_call/toolset.hpp"
#include "tools/intrinsic/hub_remote_call/schemas.hpp"
#include "tools/intrinsic/hub_remote_call/subagents.hpp"
#include "remote_tool.hpp"

#include <array>
#include <set>
#include <stdexcept>

namespace tools::intrinsic {

HubRemoteCallToolSet::HubRemoteCallToolSet(
    endpoint::ResolvedEndpoint endpoint,
    std::chrono::milliseconds timeout,
    HubRemoteCallIdentityProvider identity,
    std::chrono::milliseconds question_timeout,
    const std::optional<nlohmann::json>& tools)
    : endpoint_(std::move(endpoint)), timeout_(timeout)
{
    HubRemoteCallClient::validate_connection(endpoint_, timeout_);
    const auto question_ms = question_timeout.count();
    if (question_ms < 60000 || question_ms > 1800000) {
        throw std::invalid_argument(
            "hub_remote_call question timeout must be between 60000 and 1800000 ms");
    }
    if (!identity) throw std::invalid_argument("hub_remote_call requires a host identity provider");
    const auto builtin = [&](std::string_view name) -> ToolHandle {
        if (name == "plan") return std::make_shared<PlanTool>(endpoint_, timeout_, identity);
        if (name == "ask_user")
            return std::make_shared<AskUserTool>(endpoint_, timeout_, question_timeout, identity);
        if (name == "subagent_fork") return std::make_shared<SubagentForkTool>(endpoint_, timeout_, identity);
        if (name == "subagent_send") return std::make_shared<SubagentSendTool>(endpoint_, timeout_, identity);
        if (name == "subagent_receive") return std::make_shared<SubagentReceiveTool>(endpoint_, timeout_, identity);
        return {};
    };
    constexpr std::array<std::string_view, 5> bundled{
        "plan", "ask_user", "subagent_fork", "subagent_send", "subagent_receive"
    };
    std::vector<ToolHandle> selected;
    std::set<std::string, std::less<>> native;
    if (!tools) {
        // Keep the historical partial-registration diagnostics for missing installed schemas.
        for (auto name : bundled) {
            native.emplace(name);
            selected.push_back(builtin(name));
        }
    } else {
        if (!tools->is_array()) throw std::invalid_argument("hub_remote_call.tools must be an array");
        std::set<std::string> names;
        for (const auto& entry : *tools) {
            const auto source = "hub_remote_call.tools[" + std::to_string(selected.size()) + "]";
            ToolHandle tool;
            if (entry.contains("builtin")) {
                if (entry.size() != 1 || !entry.at("builtin").is_string())
                    throw std::invalid_argument(source + " requires a single builtin name");
                const auto& name = entry.at("builtin").get_ref<const std::string&>();
                tool = builtin(name);
                if (!tool || tool->get_details().name != name)
                    throw std::invalid_argument(source + " names an unknown or unavailable builtin");
                native.insert(name);
            } else {
                tool = std::make_shared<hub_remote_call::GenericRemoteTool>(entry, source,
                    HubRemoteCallClient(endpoint_, timeout_), identity);
            }
            if (!names.insert(tool->get_details().name).second)
                throw std::invalid_argument(source + " duplicates a tool name");
            selected.push_back(std::move(tool));
        }
    }
    register_tools(std::move(selected));
    if (tools && tool_count() != tools->size())
        throw std::invalid_argument("hub_remote_call.tools could not register all selected tools");

    if (native.contains("plan")) declare_capability_group("plan", {"plan"});
    std::vector<std::string_view> subagents;
    for (auto name : bundled) {
        if (name.starts_with("subagent_") && native.contains(name)) subagents.push_back(name);
    }
    if (!subagents.empty()) declare_capability_group("subagents", std::move(subagents));
    if (native.contains("ask_user")) declare_capability_group("questions", {"ask_user"});
    // The packaged skill describes all five tools together.
    if (native.size() == bundled.size()) load_skill(hub_remote_call::schema_directory() / "skill.yaml");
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
