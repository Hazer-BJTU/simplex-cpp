#include "tools/intrinsic/hub_remote_call/result.hpp"

#include <algorithm>
#include <stdexcept>
#include <string_view>

#include "fileio/base64.hpp"
#include "dataclass/tool_content.hpp"
#include "protocol/wire.hpp"
#include "tools/intrinsic/tool_result.hpp"

namespace tools::intrinsic::hub_remote_call {
namespace {
using Json = nlohmann::json;

void require(bool condition)
{
    if (!condition) throw std::invalid_argument("invalid remote tool result");
}

void check_keys(const Json& object, std::initializer_list<std::string_view> allowed)
{
    require(object.is_object());
    for (const auto& [name, value] : object.items()) {
        require(std::find(allowed.begin(), allowed.end(), name) != allowed.end());
    }
}

const std::string& label(const Json& item)
{
    const auto& name = item.at("name").get_ref<const std::string&>();
    require(!name.empty() && name.size() <= 64 && name.front() != ' ' && name.back() != ' '
        && name.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_- ")
            == std::string::npos);
    return name;
}

model_io::Content render_records(const Json& records)
{
    require(records.is_array() && !records.empty() && records.size() <= 128);
    ToolResult output;
    for (const auto& record : records) {
        check_keys(record, {"fields", "blocks"});
        output.separate();
        bool has_items = false;
        if (const auto fields = record.find("fields"); fields != record.end()) {
            require(fields->is_array() && fields->size() <= 64);
            for (const auto& item : *fields) {
                check_keys(item, {"name", "value"});
                const auto& value = item.at("value");
                require(value.is_primitive());
                output.field(label(item), value);
                has_items = true;
            }
        }
        if (const auto blocks = record.find("blocks"); blocks != record.end()) {
            require(blocks->is_array() && blocks->size() <= 64);
            for (const auto& item : *blocks) {
                check_keys(item, {"name", "text", "truncated"});
                output.block(label(item), item.at("text").get<std::string>(),
                    item.value("truncated", false));
                has_items = true;
            }
        }
        require(has_items);
    }
    require(!output.empty() && output.text().size() <= 256 * 1024);
    return output.render();
}
} // namespace

model_io::Content decode_result(const Json& result)
{
    try {
        require(result.is_object() && result.size() == 1);
        if (result.contains("records")) return render_records(result.at("records"));

        const auto& part = result.at("content");
        check_keys(part, {"type", "modality", "raw", "extras"});
        // The durable Content decoder accepts legacy missing labels. Check the
        // explicit wire vocabulary first, including the encoding and extras.
        const auto wire = protocol::from_json<protocol::RequestContent>(part);
        if (wire.type == protocol::ContentType::binary) (void)fileio::base64_decode(wire.raw);
        auto content = part.get<model_io::Content>();
        // Reject malformed RPCs as tool errors before they enter the loop's
        // durable projection buffer. Keep unrelated metadata unchanged.
        if (model_io::has_additional_content(content)) {
            const auto& parts = content.extras->at(model_io::additional_content_key);
            require(parts.is_array());
            for (const auto& extra : parts) {
                model_io::validate_additional_part(extra);
                if (extra.at("type") == "binary") {
                    (void)fileio::base64_decode(extra.at("raw").get_ref<const std::string&>());
                }
            }
        }
        return content;
    } catch (const std::exception&) {
        // JSON diagnostics can contain arbitrary bytes from the peer.
        throw std::invalid_argument("invalid remote tool result");
    }
}

} // namespace tools::intrinsic::hub_remote_call
