#include "remote_tool.hpp"

#include <boost/asio/this_coro.hpp>
#include <stdexcept>

#include "tools/intrinsic/hub_remote_call/result.hpp"
#include "tools/intrinsic/tool_declaration.hpp"

namespace tools::intrinsic::hub_remote_call {
namespace {
using Json = nlohmann::json;

// Settle once before approval. Never replace an explicit null or create an
// optional parent object. Bound expansion of defaults in arrays of objects.
bool settle(Json& value, const Json& schema, std::size_t& remaining)
{
    if (schema.at("type") == "integer" && !value.is_number_integer()) return false;
    if (value.is_array() && schema.contains("items")) {
        for (auto& item : value) {
            if (!settle(item, schema.at("items"), remaining)) return false;
        }
    }
    if (value.is_object() && schema.contains("properties")) {
        for (const auto& [key, property] : schema.at("properties").items()) {
            if (auto item = value.find(key); item != value.end()) {
                if (!settle(*item, property, remaining)) return false;
            } else if (property.contains("default")) {
                const auto& fallback = property.at("default");
                const auto bytes = key.size() + fallback.dump().size() + 3;
                if (bytes > remaining) return false;
                remaining -= bytes;
                value[key] = fallback;
            }
        }
    }
    return true;
}

std::string rejection(const Json& error)
{
    const auto& code = error.at("code").get_ref<const std::string&>();
    if (code == "not_implemented") return "Hub does not support this capability (not_implemented)";
    if (code == "delivery_unknown") {
        return "Delivery is uncertain (delivery_unknown). Inspect child status before sending again. "
            "Do not retry automatically.";
    }
    // Never copy arbitrary rejection messages or invalid labels into the conversation.
    if (code.size() > 80 || code.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789_-")
            != std::string::npos) return "Hub rejected the remote tool request";
    return "Hub rejected the remote tool request (" + code + ")";
}
} // namespace

GenericRemoteTool::GenericRemoteTool(const Json& entry, const std::string& source,
    HubRemoteCallClient client, HubRemoteCallIdentityProvider identity)
    : client_(std::move(client)), identity_(std::move(identity))
{
    if (!entry.is_object() || entry.size() != 4 || !entry.contains("name")
        || !entry.contains("description") || !entry.contains("argument_schema")
        || !entry.contains("route") || !entry.at("route").is_string()) {
        throw std::invalid_argument(source + " requires exactly name, description, argument_schema and route");
    }
    auto declaration = parse_tool_declaration(entry, source);
    const auto& name = declaration.name;
    if (name != entry.at("name").get_ref<const std::string&>() || name.size() > 64
        || name.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
            != std::string::npos) {
        throw std::invalid_argument(source + ".name must match [A-Za-z0-9_-]{1,64}");
    }
    const auto& route = entry.at("route").get_ref<const std::string&>();
    if (route.size() > 256 || !HubRemoteCallClient::valid_route(route)) {
        throw std::invalid_argument(source + ".route must be a literal Hub route of at most 256 bytes");
    }
    // Isolate the generic contract from native routes with other argument,
    // side-effect and response conventions, even on an older Hub.
    route_ = "declared/" + route;
    auto& schema = declaration.argument_schema;
    if (!schema.contains("additionalProperties")) schema["additionalProperties"] = false;
    valid_ = compile_argument_validator(declaration);
    _details.name = std::move(declaration.name);
    _details.description = std::move(declaration.description);
    _details.argument_schema = std::move(schema);
}

void GenericRemoteTool::ensure_arguments(model_io::InvokeQuery& query) const
{
    constexpr std::size_t limit = 1024 * 1024;
    try {
        auto settled = query.arguments;
        const auto bytes = settled.dump().size();
        if (bytes <= limit) {
            auto remaining = limit - bytes;
            if (settle(settled, _details.argument_schema, remaining)
                && settled.dump().size() <= limit && valid_(settled)) {
                query.arguments = std::move(settled);
                return;
            }
        }
    } catch (const std::exception&) {
        // Keep validator and JSON diagnostics, including input values, private.
    }
    bad_argument("arguments must match the declared schema and fit the 1 MiB request budget");
}

boost::asio::awaitable<model_io::Content> GenericRemoteTool::invoke(
    const model_io::InvokeQuery& query)
{
    co_await boost::asio::this_coro::reset_cancellation_state(boost::asio::disable_cancellation());
    Json response;
    try {
        response = co_await client_.request(query, route_, identity_());
    } catch (const std::exception&) {
        invoke_failed("Hub exchange failed. The operation may have committed. Check before repeating it.");
    }
    if (response.at("status") == "rejected") invoke_failed(rejection(response.at("error")));
    try {
        co_return decode_result(response.at("result"));
    } catch (const std::exception&) {
        invoke_failed("Invalid remote tool result. The operation may have committed. Check before repeating it.");
    }
}

} // namespace tools::intrinsic::hub_remote_call
