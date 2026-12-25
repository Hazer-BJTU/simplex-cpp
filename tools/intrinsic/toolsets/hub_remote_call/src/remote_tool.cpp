#include "remote_tool.hpp"

#include <boost/asio/this_coro.hpp>
#include <algorithm>
#include <cstdint>
#include <stdexcept>
#include <string_view>

#include "tools/intrinsic/hub_remote_call/result.hpp"
#include "tools/intrinsic/tool_declaration.hpp"

namespace tools::intrinsic::hub_remote_call {
namespace {
using Json = nlohmann::json;

// The validator narrows unsigned integers to int64_t. Both the confirmation
// panel and the Hub decode numbers as JS Number. Check the complete tree,
// including opaque objects and arrays, before either conversion can lose data.
bool safe_numbers(const Json& value)
{
    constexpr std::int64_t limit = 9007199254740991LL;
    if (value.is_number_unsigned()) return value.get<std::uint64_t>() <= std::uint64_t(limit);
    if (value.is_number_integer()) {
        const auto number = value.get<std::int64_t>();
        return number >= -limit && number <= limit;
    }
    if (value.is_number_float()) {
        // An integer literal outside the JSON library's 64-bit range can
        // arrive here as a double, including inside an open object.
        const auto number = value.get<double>();
        return number >= -limit && number <= limit;
    }
    return !value.is_structured() || std::all_of(value.begin(), value.end(), safe_numbers);
}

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

// Only fixed, route-specific guidance is safe to show. Never echo arguments
// or a remote rejection message, which may contain private desktop text.
std::string_view desktop_hint(std::string_view route, const Json& args)
{
    if (route == "declared/computer/observe" || route == direct_observe) {
        if (args.contains("regions")) {
            return "Use the latest frame_id with one to four rectangles in regions. "
                "Omit the single region field. Each rectangle must fit the selected view.";
        }
        return "For a full view omit the frame and region. For a crop use the latest frame_id "
            "and a rectangle within the latest image. A crop replaces the old frame.";
    }
    if (route == "declared/computer/act" || route == direct_act) {
        if (args.contains("action") && args.at("action") == "scroll") {
            return "Scroll at the current pointer with dx or dy (-20..20, at least one nonzero). "
                "Omit x and y. To reposition, move first and use the returned frame_id.";
        }
        return "Use the latest frame_id and only fields for the chosen action. "
            "For normalized coordinates use integers from 0 to 1000 relative to the latest image.";
    }
    return {};
}

std::string rejection(const Json& error, std::string_view route, const Json& args)
{
    const auto& code = error.at("code").get_ref<const std::string&>();
    if (code == "not_implemented") return "Hub does not support this capability (not_implemented)";
    if (code == "delivery_unknown") {
        if (route == "declared/computer/act" || route == direct_act) {
            return "Desktop input may already have occurred (delivery_unknown). "
                "Observe the desktop again before any further action. Do not retry automatically.";
        }
        if (route == "declared/subagent/send") {
            return "Delivery is uncertain (delivery_unknown). Inspect child status before sending again. "
                "Do not retry automatically.";
        }
        return "Delivery is uncertain (delivery_unknown). Check remote state before acting again. "
            "Do not retry automatically.";
    }
    if (const auto hint = desktop_hint(route, args); !hint.empty()) {
        if (code == "stale_frame") {
            return "Desktop frame is missing, replaced or expired (stale_frame). "
                "Observe again and use the new frame_id. A crop also replaces the frame.";
        }
        if (code == "invalid_arguments") return "Desktop request rejected (invalid_arguments). " + std::string(hint);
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
    if (!safe_numbers(entry.at("argument_schema"))) {
        throw std::invalid_argument(source + ".argument_schema integers must be in the JavaScript safe integer range");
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
            if (!settle(settled, _details.argument_schema, remaining))
                bad_argument("arguments do not match the declared types or exceed the request budget");
            if (!safe_numbers(settled))
                bad_argument("integers must be in -9007199254740991..9007199254740991, use strings for larger IDs");
            if (settled.dump().size() <= limit && valid_(settled)) {
                query.arguments = std::move(settled);
                return;
            }
        }
    } catch (const InvokeException&) {
        throw;
    } catch (const std::exception&) {
        // Keep validator and JSON diagnostics, including input values, private.
    }
    if (const auto hint = desktop_hint(route_, query.arguments); !hint.empty()) bad_argument(std::string(hint));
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
    if (response.at("status") == "rejected") invoke_failed(rejection(response.at("error"), route_, query.arguments));
    try {
        co_return decode_result(response.at("result"));
    } catch (const std::exception&) {
        invoke_failed("Invalid remote tool result. The operation may have committed. Check before repeating it.");
    }
}

} // namespace tools::intrinsic::hub_remote_call
