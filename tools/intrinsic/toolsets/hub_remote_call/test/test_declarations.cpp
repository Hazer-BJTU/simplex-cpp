#include <boost/test/unit_test.hpp>
#include "tools/intrinsic/hub_remote_call/toolset.hpp"
#include "tools/intrinsic/tool_declaration.hpp"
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

BOOST_AUTO_TEST_CASE(array_limits_apply_to_object_items_and_string_list_defaults_before_approval)
{
    auto entry = sample();
    auto& items = entry["argument_schema"]["properties"]["items"];
    items["maxItems"] = 2;
    auto set = configured(Json::array({entry}));
    model_io::InvokeQuery query;
    query.name = "lookup";
    query.arguments = Json::parse(R"({"key":"x","items":[{},{}]})");
    BOOST_REQUIRE(set.prepare(query));
    query.arguments["items"].push_back(Json::object());
    BOOST_CHECK_THROW((void)set.prepare(query), tools::InvokeException);

    for (const auto& invalid : {Json(-1), Json(1.5), Json(0), Json("2")}) {
        items["maxItems"] = invalid; // minItems is 1 in sample().
        BOOST_CHECK_THROW(configured(Json::array({entry})), std::exception);
    }
    items = Json::parse(R"({"type":"array","description":"Names","items":{"type":"string"},
                            "maxItems":1,"default":["one","two"]})");
    BOOST_CHECK_THROW(configured(Json::array({entry})), std::exception);
    items["default"] = Json::array({"one"});
    BOOST_CHECK_NO_THROW(configured(Json::array({entry})));
    entry["argument_schema"]["properties"]["key"]["maxItems"] = 1;
    BOOST_CHECK_THROW(configured(Json::array({entry})), std::exception);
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

BOOST_AUTO_TEST_CASE(declared_integers_are_lossless_before_approval_including_opaque_values)
{
    auto entry = sample();
    auto& properties = entry["argument_schema"]["properties"];
    properties["count"] = {{"type","integer"}, {"description","Unconstrained count."}};
    properties["choice"] = {{"type","integer"}, {"description","Choice."}, {"enum", {-1, 2}}};
    properties["opaque"] = {{"type","object"}, {"description","Provider options."}};
    auto& nested = properties["items"]["items"]["properties"];
    nested["offset"] = {{"type","integer"}, {"description","Position."}, {"default", -9007199254740991LL}};
    auto set = configured(Json::array({entry}));
    model_io::InvokeQuery query;
    query.name = "lookup";
    query.arguments = Json::parse(R"({"key":"a","count":9007199254740991,"choice":-1,"items":[{}]})");
    BOOST_REQUIRE(set.prepare(query));
    BOOST_TEST(query.arguments.at("count") == 9007199254740991LL);
    BOOST_TEST(query.arguments.at("items").at(0).at("offset") == -9007199254740991LL);
    for (const char* value : {
        R"({"count":9007199254740992})", R"({"count":-9007199254740992})",
        R"({"count":9007199254740993})", R"({"count":18446744073709551615})",
        R"({"choice":18446744073709551615})", R"({"choice":3})",
        R"({"items":[{},{"offset":-9007199254740993}]})",
        R"({"opaque":{"nested":[{"value":9007199254740993}]}})",
        R"({"opaque":{"nested":[18446744073709551616]}})"
    }) {
        BOOST_TEST_CONTEXT(value) {
            query.arguments = Json::parse(value);
            query.arguments["key"] = "a";
            BOOST_CHECK_THROW((void)set.prepare(query), tools::InvokeException);
        }
    }
    properties["count"]["maximum"] = 10;
    auto bounded = configured(Json::array({entry}));
    for (const char* value : {"11", "9223372036854775808", "18446744073709551615"}) {
        query.arguments = {{"key","a"}, {"count", Json::parse(value)}};
        BOOST_CHECK_THROW((void)bounded.prepare(query), tools::InvokeException);
    }
    for (const char* keyword : {"minimum", "maximum", "default", "enum"}) {
        auto invalid = entry;
        auto& offset = invalid["argument_schema"]["properties"]["items"]["items"]["properties"]["offset"];
        offset.erase("default");
        offset[keyword] = Json::parse(std::string_view(keyword) == "enum"
            ? "[9007199254740993]" : "9007199254740993");
        BOOST_CHECK_THROW(configured(Json::array({invalid})), std::exception);
    }
}

BOOST_AUTO_TEST_CASE(inline_patterns_reject_nonportable_syntax_before_registration)
{
    auto entry = sample();
    auto& key = entry["argument_schema"]["properties"]["key"];
    for (const char* invalid : {"(?i)^ok$", "^a(?i)b$", "(?>a)", "(?#comment)a", "a++",
            "a{1,2}+", R"(\Aok\z)", R"(\x{41})", R"(\K)", "[[:digit:]]",
            R"(\1(a))", R"((a)?\1)", R"((?:(a)|b)+\1)"}) {
        BOOST_TEST_CONTEXT(invalid) {
            key["pattern"] = invalid;
            BOOST_CHECK_EXCEPTION(configured(Json::array({entry})), ToolDeclarationError,
                [](const auto& error) {
                    return std::string_view(error.what()).find("/properties/key/pattern") != std::string_view::npos;
                });
        }
    }
    key["pattern"] = "^(?:a|好)(?=b)b$";
    auto set = configured(Json::array({entry}));
    model_io::InvokeQuery query;
    query.name = "lookup";
    query.arguments = {{"key","好b"}};
    BOOST_REQUIRE(set.prepare(query));
    // Punctuation representing a modifier is ordinary data when escaped.
    key["pattern"] = R"(^\(\?i\)$)";
    key["maxLength"] = 4;
    auto literal = configured(Json::array({entry}));
    query.arguments = {{"key","(?i)"}};
    BOOST_REQUIRE(literal.prepare(query));
}

BOOST_AUTO_TEST_CASE(declared_dot_excludes_only_full_ecmascript_line_terminators)
{
    auto entry = sample();
    auto& key = entry["argument_schema"]["properties"]["key"];
    key["pattern"] = "^.$";
    auto set = configured(Json::array({entry}));
    model_io::InvokeQuery query;
    query.name = "lookup";
    for (const char* symbol : {"\U00020085", "\U00012028", "\U00012029", "\u0085", "\f"}) {
        query.arguments = {{"key", symbol}};
        BOOST_CHECK_NO_THROW((void)set.prepare(query));
    }
    for (const char* line : {"\n", "\r", "\u2028", "\u2029"}) {
        query.arguments = {{"key", line}};
        BOOST_CHECK_THROW((void)set.prepare(query), tools::InvokeException);
        key["default"] = line;
        BOOST_CHECK_THROW(configured(Json::array({entry})), ToolDeclarationError);
    }
    key.erase("default");
    for (const char* literal : {R"(^\.$)", "^[.]$", R"(^\u002e$)"}) {
        key["pattern"] = literal;
        auto dots = configured(Json::array({entry}));
        query.arguments = {{"key","."}};
        BOOST_REQUIRE(dots.prepare(query));
        query.arguments = {{"key","x"}};
        BOOST_CHECK_THROW((void)dots.prepare(query), tools::InvokeException);
    }
    key["pattern"] = R"(^\\.$)";
    auto escaped = configured(Json::array({entry}));
    query.arguments = {{"key","\\\U00020085"}};
    BOOST_REQUIRE(escaped.prepare(query));
}

BOOST_AUTO_TEST_CASE(declared_patterns_use_unicode_scalars_at_startup_and_during_calls)
{
    auto entry = sample();
    auto& schema = entry["argument_schema"];
    schema.erase("required");
    auto& key = schema["properties"]["key"];
    key["maxLength"] = 1;
    key["pattern"] = "^.$";
    model_io::InvokeQuery query;
    query.name = "lookup";
    auto set = configured(Json::array({entry}));
    for (const std::string value : {"a", "好", "🐈", "\U00020085"}) {
        BOOST_TEST_CONTEXT(value) {
            query.arguments = {{"key", value}};
            BOOST_CHECK_NO_THROW((void)set.prepare(query));
            key["enum"] = {value};
            key["default"] = value;
            auto with_default = configured(Json::array({entry}));
            query.arguments = Json::object();
            BOOST_REQUIRE(with_default.prepare(query));
            BOOST_TEST(query.arguments.at("key") == value);
        }
    }
    key.erase("enum");
    key["default"] = "🐈a";
    key.erase("maxLength");
    BOOST_CHECK_THROW(configured(Json::array({entry})), std::exception);
    key.erase("default");
    key["enum"] = {"好","🐈a"};
    BOOST_CHECK_THROW(configured(Json::array({entry})), std::exception);
    key.erase("enum");
    key["pattern"] = "^[好🐈]$";
    key["default"] = "🐈";
    auto literals = configured(Json::array({entry}));
    for (const char* invalid : {"a", "好🐈", "猫", "🐕"}) {
        query.arguments = {{"key",invalid}};
        BOOST_CHECK_THROW((void)literals.prepare(query), tools::InvokeException);
    }
    query.arguments = {{"key","好"}};
    BOOST_REQUIRE(literals.prepare(query));
}

BOOST_AUTO_TEST_CASE(unicode_patterns_keep_branch_scope_and_the_advertised_schema)
{
    auto entry = sample();
    auto& schema = entry["argument_schema"];
    schema.erase("required");
    schema["additionalProperties"] = false;
    schema["anyOf"] = Json::parse(R"([
        {"required":["key"],"properties":{"key":{"pattern":"^[一-龥]$"}}},
        {"required":["key","items"],"properties":{"key":{"pattern":"^\\uD83D\\uDC08$"}}}
    ])");
    schema["properties"]["items"]["items"]["properties"]["pattern"] = {
        {"type","string"}, {"description","Literal symbol and digit."},
        {"pattern",R"(^.\d$)"}, {"default","好5"}
    };
    auto set = configured(Json::array({entry}));
    BOOST_TEST(set.get_tools().at(0).argument_schema == schema);
    model_io::InvokeQuery query;
    query.name = "lookup";
    query.arguments = {{"key","好"}};
    BOOST_REQUIRE(set.prepare(query));
    query.arguments["key"] = "🐈";
    BOOST_CHECK_THROW((void)set.prepare(query), tools::InvokeException);
    query.arguments["items"] = Json::array({Json::object()});
    BOOST_REQUIRE(set.prepare(query));
    BOOST_TEST(query.arguments.at("items").at(0).at("pattern") == "好5");
    query.arguments["items"][0]["pattern"] = "🐈1";
    BOOST_REQUIRE(set.prepare(query));
    query.arguments["items"][0]["pattern"] = "🐈a";
    BOOST_CHECK_THROW((void)set.prepare(query), tools::InvokeException);
    query.arguments["key"] = "好";
    BOOST_CHECK_THROW((void)set.prepare(query), tools::InvokeException);
}
} // namespace
