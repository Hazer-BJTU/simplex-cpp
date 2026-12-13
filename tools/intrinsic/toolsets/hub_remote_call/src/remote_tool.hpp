#pragma once

#include "tools/intrinsic/hub_remote_call/client.hpp"
#include "tools/intrinsic/tool_base.hpp"

namespace tools::intrinsic::hub_remote_call {

/** One immutable binding. Only the Invocable fields are model-visible.
 * Inherit ToolInterface's SerialWrite + RequireConfirm policy for every
 * configured route, including ones the worker has never seen before. */
class GenericRemoteTool final : public IntrinsicTool {
public:
    GenericRemoteTool(const nlohmann::json& entry, const std::string& source,
        HubRemoteCallClient client, HubRemoteCallIdentityProvider identity);
    void ensure_arguments(model_io::InvokeQuery& query) const override;
    boost::asio::awaitable<model_io::Content> invoke(const model_io::InvokeQuery& query) override;

private:
    const HubRemoteCallClient client_;
    const HubRemoteCallIdentityProvider identity_;
    std::string route_;
    std::function<bool(const nlohmann::json&)> valid_;
};

} // namespace tools::intrinsic::hub_remote_call
