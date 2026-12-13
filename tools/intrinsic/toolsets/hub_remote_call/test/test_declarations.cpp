#include <boost/test/unit_test.hpp>
#include "tools/intrinsic/hub_remote_call/toolset.hpp"
#include "tools/invoke_exception.hpp"

namespace {
using namespace tools::intrinsic;
using Json = nlohmann::json;

Json sample()
{
    return Json::parse(R"({
        "name":"lookup", "route":"test/lookup", "description":"Look up a record.",
        "argument_schema":{
            "type":"object",
            "required":["key"],
            "properties":{
                "key":{"type":"string","description":"Lookup key.", "minLength":1,"maxLength":2},
                "limit":{"type":"integer","description":"Count.", "minimum":1,"maximum":5,"default":3},
                "items":{"type":"array","description":"Filters.","minItems":1,
                    "items":{"type":"object","additionalProperties":false,"properties":{
                        "enabled":{"type":"boolean","description":"Keep filter.","default":false}
                    }}}
            }
        }
    })");
}

HubRemoteCallToolSet configured(const Json& entries)
{
    return HubRemoteCallToolSet(endpoint::ResolvedEndpoint{"127.0.0.1", "1", "/tools?token=secret", false},
        std::chrono::milliseconds(100), []() -> HubRemoteCallIdentity {
            throw std::logic_error("identity must not be needed before invoke");
        }, default_question_timeout, std::optional<Json>{std::in_place, entries});
}

BOOST_AUTO_TEST_CASE(ordered_startup_selection_is_owned_and_does_not_open_a_socket)
{
    auto entries = Json::array({{{"builtin", "subagent_receive"}}, sample(), {{"builtin", "plan"}}});
    auto set = configured(entries);
    entries.clear();
    const auto tools = set.get_tools();
    BOOST_REQUIRE_EQUAL(tools.size(), 3u);
    BOOST_TEST(tools[0].name == "subagent_receive");
    BOOST_TEST(tools[1].name == "lookup");
    BOOST_TEST(tools[2].name == "plan");
    BOOST_TEST(tools[1].argument_schema.at("additionalProperties") == false);
    BOOST_CHECK(!Json(tools[1]).contains("route"));
    BOOST_CHECK(!set.skill());
    BOOST_TEST(set.capability_groups().size() == 2u);
    BOOST_CHECK(set.capability_groups().at(1).missing.empty());
    auto empty = configured(Json::array());
    BOOST_TEST(empty.tool_count() == 0u);
    BOOST_CHECK(!empty.skill());

    model_io::InvokeQuery query;
    query.name = "subagent_receive";
    query.arguments = {{"subagent_id","child"},{"output_path","new.md"}};
    BOOST_REQUIRE(set.prepare(query));
    BOOST_CHECK(query.security == model_io::InvokeSecurity::RequireConfirm);
    BOOST_CHECK(query.type == model_io::InvokeType::SerialWrite);
}

BOOST_AUTO_TEST_CASE(invalid_explicit_selections_never_fall_back_or_grant_trust)
{
    for (const Json& entries : {
        Json(nullptr), Json::object(), Json::array({"plan"}), Json::array({sample(), sample()}),
        Json::array({{{"builtin","plan"}}, {{"builtin","plan"}}}),
        Json::array({{{"builtin","unknown"}}}), Json::array({{{"builtin","plan"},{"route","other"}}})
    }) {
        BOOST_CHECK_THROW(configured(entries), std::exception);
    }
    for (const Json& change : {
        Json{{"route","../read"}}, Json{{"route","files//read"}}, Json{{"route","read?token=secret"}},
        Json{{"route",nullptr}}, Json{{"name","bad name"}}, Json{{"name",std::string(65, 'x')}},
        Json{{"description"," "}}, Json{{"security","trusted"}}, Json{{"type","read_only"}},
        Json{{"argument_schema",{{"type","object"},{"$ref","https://example.test"}}}}
    }) {
        auto entry = sample();
        entry.update(change);
        BOOST_CHECK_THROW(configured(Json::array({entry})), std::exception);
    }
}

BOOST_AUTO_TEST_CASE(declared_calls_settle_defaults_and_validate_before_approval)
{
    auto set = configured(Json::array({sample()}));
    model_io::InvokeQuery query;
    query.name = "lookup";
    query.security = model_io::InvokeSecurity::Trusted;
    query.arguments = Json::parse(R"({"key":"好🌻","items":[{},{"enabled":true}]})");
    BOOST_REQUIRE(set.prepare(query));
    BOOST_TEST(query.arguments.at("limit") == 3);
    BOOST_TEST(query.arguments.at("items").at(0).at("enabled") == false);
    BOOST_TEST(query.arguments.at("items").at(1).at("enabled") == true);
    BOOST_CHECK(query.security == model_io::InvokeSecurity::RequireConfirm);
    BOOST_CHECK(query.type == model_io::InvokeType::SerialWrite);

    for (const char* invalid : {
        "[]", "{}", R"({"key":""})", R"({"key":"abc"})", R"({"key":null})",
        R"({"key":"x","limit":6})", R"({"key":"x","limit":2.0})", R"({"key":"x","limit":"3"})",
        R"({"key":"x","limit":null})", R"({"key":"x","items":[]})",
        R"({"key":"x","items":[{"enabled":0}]})", R"({"key":"x","route":"plan/read"})",
        R"({"key":"x","session_id":"other"})"
    }) {
        BOOST_TEST_CONTEXT(invalid) {
            query.arguments = Json::parse(invalid);
            BOOST_CHECK_EXCEPTION((void)set.prepare(query), tools::InvokeException,
                [](const auto& error) { return error.stage() == tools::InvokeException::Stage::ArgumentParse; });
            BOOST_TEST(query.arguments == Json::parse(invalid));
        }
    }
}

BOOST_AUTO_TEST_CASE(declared_anyof_checks_the_final_argument_object)
{
    auto entry = sample();
    entry["argument_schema"]["anyOf"] = Json::parse(R"([
        {"required":["key"],"properties":{"key":{"enum":["x"]}},"not":{"required":["items"]}},
        {"required":["key","items"],"properties":{"key":{"enum":["y"]}}}
    ])");
    auto set = configured(Json::array({entry}));
    model_io::InvokeQuery query;
    query.name = "lookup";
    query.arguments = {{"key","x"}};
    BOOST_REQUIRE(set.prepare(query));
    query.arguments["items"] = Json::array({Json::object()});
    BOOST_CHECK_THROW((void)set.prepare(query), tools::InvokeException);
    query.arguments["key"] = "y";
    BOOST_REQUIRE(set.prepare(query));
    query.arguments.erase("items");
    BOOST_CHECK_THROW((void)set.prepare(query), tools::InvokeException);
}
} // namespace
