#include <boost/test/unit_test.hpp>
#include "tools/intrinsic/hub_remote_call/result.hpp"
#include "tools/intrinsic/tool_result.hpp"

namespace {
using Json = nlohmann::json;
using tools::intrinsic::hub_remote_call::decode_result;

BOOST_AUTO_TEST_CASE(remote_records_use_intrinsic_order_separators_and_byte_counts)
{
    const auto result = decode_result(Json::parse(R"({
        "records": [
            {"blocks":[{"name":"user reply","text":"好","truncated":true}],
             "fields":[{"name":"z","value":false},{"name":"a","value":0}]},
            {"fields":[{"name":"note","value":"two\nlines"}],
             "blocks":[{"name":"response","text":""}]}
        ]})"));
    tools::intrinsic::ToolResult expected;
    expected.field("z", false).field("a", 0).block("user reply", "好", true)
        .separate().field("note", "two\nlines").block("response", "");
    BOOST_TEST(Json(result) == Json(expected.render()));
}

BOOST_AUTO_TEST_CASE(remote_content_keeps_native_encoding_modality_and_metadata)
{
    for (const Json part : {
        Json{{"type","text"},{"modality","text"},{"raw","plain"}},
        Json{{"type","binary"},{"modality","image"},{"raw","iVBORw=="},{"extras",{{"mime_type","image/png"}}}},
        Json{{"type","external_ref"},{"modality","document"},{"raw","https://example.test/doc.pdf"}}
    }) {
        const auto content = decode_result({{"content", part}});
        BOOST_TEST(Json(content) == part);
    }
}

BOOST_AUTO_TEST_CASE(invalid_remote_results_fail_without_revealing_payloads)
{
    for (const char* value : {
        R"({})",
        R"({"actions":[{"name":"write_file","path":"secret"}]})",
        R"({"content":{"type":"text","raw":"secret"}})",
        R"({"content":{"type":"other","modality":"text","raw":"secret"}})",
        R"({"content":{"type":"binary","modality":"image","raw":"bad base64"}})",
        R"({"content":{"type":"text","modality":"other","raw":"secret"}})",
        R"({"content":{"type":"text","modality":"text","raw":"secret","extras":[]}})",
        R"({"content":{"type":"text","modality":"text","raw":"secret"},"records":[]})",
        R"({"records":[]})",
        R"({"records":[{}]})",
        R"({"records":[{"fields":[{"name":"bad\nname","value":"secret"}]}]})",
        R"({"records":[{"blocks":[{"name":"data","text":"secret","truncated":1}]}]})",
        R"({"records":[{"fields":[{"name":"secret","value":{}}]}]})"
    }) {
        BOOST_CHECK_EXCEPTION((void)decode_result(Json::parse(value)), std::invalid_argument,
            [](const auto& error) { return std::string(error.what()) == "invalid remote tool result"; });
    }
    auto records = Json::parse(R"([{"fields":[{"name":"count","value":1}]}])");
    records[0]["fields"].get_ref<Json::array_t&>().resize(65, records[0]["fields"][0]);
    BOOST_CHECK_THROW((void)decode_result({{"records", records}}), std::invalid_argument);
}

BOOST_AUTO_TEST_CASE(declared_tool_attachments_are_validated_before_projection)
{
    auto result = Json::parse(R"({"content":{"type":"text","modality":"text","raw":"frame","extras":{
        "other":{"keep":true},"simplex.additional_content":[
            {"type":"external_ref","modality":"image","raw":"data:image/png;base64,AA==","extras":{"detail":"low"}}
        ]}}})");
    BOOST_CHECK(Json(decode_result(result)) == result.at("content"));
    auto& parts = result["content"]["extras"]["simplex.additional_content"];
    parts[0]["type"] = "binary";
    BOOST_CHECK_THROW((void)decode_result(result), std::invalid_argument);
    parts[0]["raw"] = "AQ==";
    BOOST_CHECK(Json(decode_result(result)) == result.at("content"));
    parts[0]["extras"]["simplex.additional_content"] = Json::array();
    BOOST_CHECK_THROW((void)decode_result(result), std::invalid_argument);
    parts = Json::object();
    BOOST_CHECK_THROW((void)decode_result(result), std::invalid_argument);
}
} // namespace
