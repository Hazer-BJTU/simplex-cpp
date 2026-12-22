#define BOOST_TEST_MODULE chat_completions_interpreter
#include <boost/test/unit_test.hpp>

#include <nlohmann/json.hpp>

#include <memory>

#include "endpoint/http_request_exception.hpp"
#include "llm/compat/chat_completions/interpreter.hpp"

namespace http = boost::beast::http;
using llm::chat_completions::ChatCompletionsInterpreter;

namespace {

class TestDialect final
    : public llm::chat_completions::ChatCompletionsDialect {
public:
    void transform_request(nlohmann::json& body) const override {
        body["provider_extension"] = "enabled";
    }
};

// The thinking-mode provider stance: assistant reasoning is replayed.
class ReplayingDialect final
    : public llm::chat_completions::ChatCompletionsDialect {
public:
    bool replay_assistant_reasoning() const override { return true; }
};

struct Fixture {
    model_io::ModelEndpoint endpoint;
    nlohmann::json generation{{"model", "chat-test"}};

    Fixture() {
        endpoint.base_url = "https://chat.example.com:8443";
        endpoint.request_path = "/openai/v1/chat/completions";
        endpoint.auth.scheme = model_io::AuthScheme::None;
    }
};

nlohmann::json body_of(
    const endpoint::ModelRequestInterpreter::HttpRequest& request) {
    return nlohmann::json::parse(request.body());
}

model_io::AgentInputState react_state() {
    model_io::AgentInputState state;
    state.system_prompt.add_section("identity", "Identity", "Be concise.");

    model_io::Invocable weather;
    weather.name = "weather";
    weather.description = "Get the weather";
    weather.argument_schema = {
        {"type", "object"},
        {"properties", {{"city", {{"type", "string"}}}}},
    };
    state.tools.push_back(weather);

    model_io::UserLoopStep turn;
    turn.user_input.role = "user";
    turn.user_input.content.push_back(
        {model_io::ContentType::Text, "Weather in Paris?"});

    model_io::AgentLoopStep call_step;
    call_step.model_response.type =
        model_io::MessageItemType::ModelResponse;
    call_step.model_response.role = "assistant";
    model_io::InvokeQuery query;
    query.id = "call_1";
    query.name = "weather";
    query.arguments = {{"city", "Paris"}};
    call_step.model_response.invokes =
        std::vector<model_io::InvokeQuery>{query};

    model_io::MessageItem tool_result;
    tool_result.type = model_io::MessageItemType::InvokeReturn;
    tool_result.role = "tool";
    tool_result.content.push_back(
        {model_io::ContentType::Text, "sunny"});
    model_io::InvokeReturn provenance;
    provenance.query = query;
    provenance.output = {model_io::ContentType::Text, "sunny"};
    tool_result.invoke_return = provenance;
    call_step.invoke_returns =
        std::vector<model_io::MessageItem>{tool_result};
    turn.agent_loop_step.push_back(call_step);

    model_io::AgentLoopStep final_step;
    final_step.model_response.type =
        model_io::MessageItemType::ModelResponse;
    final_step.model_response.role = "assistant";
    final_step.model_response.content.push_back(
        {model_io::ContentType::Text, "It is sunny."});
    turn.agent_loop_step.push_back(final_step);
    state.turns.push_back(turn);
    return state;
}

} // namespace

BOOST_AUTO_TEST_CASE(empty_state_builds_streaming_single_choice_request) {
    Fixture fixture;
    ChatCompletionsInterpreter interpreter;
    const auto request = interpreter.build_request(
        {}, fixture.endpoint, fixture.generation);
    const auto body = body_of(request);

    BOOST_CHECK(request.method() == http::verb::post);
    BOOST_CHECK_EQUAL(request.target(), "/openai/v1/chat/completions");
    BOOST_CHECK_EQUAL(std::string(request.at(http::field::host)),
                      "chat.example.com:8443");
    BOOST_CHECK_EQUAL(std::string(request.at(http::field::accept)),
                      "text/event-stream");
    BOOST_CHECK_EQUAL(body["model"], "chat-test");
    BOOST_CHECK(body["messages"].empty());
    BOOST_CHECK_EQUAL(body["stream"], true);
    BOOST_CHECK_EQUAL(body["n"], 1);
    BOOST_CHECK(!body.contains("tools"));
}

BOOST_AUTO_TEST_CASE(react_history_maps_to_chat_messages_and_function_tools) {
    Fixture fixture;
    ChatCompletionsInterpreter interpreter;
    const auto body = body_of(interpreter.build_request(
        react_state(), fixture.endpoint, fixture.generation));

    BOOST_REQUIRE_EQUAL(body["messages"].size(), 5u);
    BOOST_CHECK_EQUAL(body["messages"][0]["role"], "system");
    BOOST_CHECK_NE(body["messages"][0]["content"].get<std::string>().find(
                       "Be concise."),
                   std::string::npos);
    BOOST_CHECK_EQUAL(body["messages"][1]["role"], "user");
    BOOST_CHECK_EQUAL(body["messages"][1]["content"], "Weather in Paris?");

    const auto& assistant = body["messages"][2];
    BOOST_CHECK_EQUAL(assistant["role"], "assistant");
    BOOST_CHECK(assistant["content"].is_null());
    BOOST_CHECK_EQUAL(assistant["tool_calls"][0]["id"], "call_1");
    BOOST_CHECK_EQUAL(assistant["tool_calls"][0]["type"], "function");
    BOOST_CHECK_EQUAL(assistant["tool_calls"][0]["function"]["name"],
                      "weather");
    BOOST_CHECK_EQUAL(assistant["tool_calls"][0]["function"]["arguments"],
                      "{\"city\":\"Paris\"}");

    BOOST_CHECK_EQUAL(body["messages"][3]["role"], "tool");
    BOOST_CHECK_EQUAL(body["messages"][3]["tool_call_id"], "call_1");
    BOOST_CHECK_EQUAL(body["messages"][3]["content"], "sunny");
    BOOST_CHECK_EQUAL(body["messages"][4]["content"], "It is sunny.");

    BOOST_REQUIRE_EQUAL(body["tools"].size(), 1u);
    BOOST_CHECK_EQUAL(body["tools"][0]["type"], "function");
    BOOST_CHECK_EQUAL(body["tools"][0]["function"]["name"], "weather");
    BOOST_CHECK_EQUAL(body["tools"][0]["function"]["description"],
                      "Get the weather");
}

BOOST_AUTO_TEST_CASE(parallel_calls_and_results_keep_wire_order) {
    Fixture fixture;
    ChatCompletionsInterpreter interpreter;
    model_io::AgentInputState state;
    model_io::UserLoopStep turn;
    turn.user_input.content.push_back(
        {model_io::ContentType::Text, "compare"});
    model_io::AgentLoopStep step;
    step.model_response.type = model_io::MessageItemType::ModelResponse;
    model_io::InvokeQuery first;
    first.id = "a";
    first.name = "lookup";
    first.arguments = {{"x", 1}};
    model_io::InvokeQuery second;
    second.id = "b";
    second.name = "lookup";
    second.arguments = {{"x", 2}};
    step.model_response.invokes =
        std::vector<model_io::InvokeQuery>{first, second};

    // No embedded provenance: exact cardinality enables positional fallback.
    step.invoke_returns = std::vector<model_io::MessageItem>(2);
    (*step.invoke_returns)[0].content.push_back(
        {model_io::ContentType::Text, "one"});
    (*step.invoke_returns)[1].content.push_back(
        {model_io::ContentType::Text, "two"});
    turn.agent_loop_step.push_back(step);
    state.turns.push_back(turn);

    const auto messages = body_of(interpreter.build_request(
        state, fixture.endpoint, fixture.generation))["messages"];
    BOOST_REQUIRE_EQUAL(messages[1]["tool_calls"].size(), 2u);
    BOOST_CHECK_EQUAL(messages[2]["tool_call_id"], "a");
    BOOST_CHECK_EQUAL(messages[3]["tool_call_id"], "b");
}

BOOST_AUTO_TEST_CASE(multimodal_user_content_uses_chat_content_parts) {
    Fixture fixture;
    model_io::AgentInputState state;
    model_io::UserLoopStep turn;
    turn.user_input.content.push_back(
        {model_io::ContentType::Text, "describe", {},
         model_io::Modality::Text});
    // The category is stated, so the URL becomes an image part because the
    // producer said image — not because the encoding is a reference.
    turn.user_input.content.push_back(
        {model_io::ContentType::ExternalRef,
         "https://example.com/cat.png",
         nlohmann::json{{"detail", "low"}},
         model_io::Modality::Image});
    state.turns.push_back(turn);

    const auto content = body_of(ChatCompletionsInterpreter{}.build_request(
        state, fixture.endpoint, fixture.generation))["messages"][0]["content"];
    BOOST_REQUIRE_EQUAL(content.size(), 2u);
    BOOST_CHECK_EQUAL(content[0]["type"], "text");
    BOOST_CHECK_EQUAL(content[1]["type"], "image_url");
    BOOST_CHECK_EQUAL(content[1]["image_url"]["url"],
                      "https://example.com/cat.png");
    BOOST_CHECK_EQUAL(content[1]["image_url"]["detail"], "low");
}

// The retired inference: an external reference is NOT an image. A reference
// labelled text stays text, and one labelled document is not silently sent as
// a picture either.
BOOST_AUTO_TEST_CASE(external_reference_is_not_inferred_to_be_an_image) {
    Fixture fixture;
    model_io::AgentInputState state;
    model_io::UserLoopStep turn;
    turn.user_input.content.push_back(
        {model_io::ContentType::ExternalRef,
         "https://example.invalid/notes.txt", {},
         model_io::Modality::Text});
    state.turns.push_back(turn);

    const auto content = body_of(ChatCompletionsInterpreter{}.build_request(
        state, fixture.endpoint, fixture.generation))["messages"][0]["content"];
    // A single text part takes the compact string form chat servers accept.
    BOOST_CHECK(content.is_string());
    BOOST_CHECK_EQUAL(content.get<std::string>(),
                      "https://example.invalid/notes.txt");
}

// Hard error #3: this dialect describes text and images only, so a category it
// cannot carry fails construction instead of riding along as text.
BOOST_AUTO_TEST_CASE(unsupported_modality_is_a_create_request_error) {
    Fixture fixture;
    for (const auto modality : {model_io::Modality::Audio,
                                model_io::Modality::Video,
                                model_io::Modality::Document}) {
        model_io::AgentInputState state;
        model_io::UserLoopStep turn;
        turn.user_input.content.push_back(
            {model_io::ContentType::ExternalRef,
             "https://example.invalid/attachment", {}, modality});
        state.turns.push_back(turn);

        BOOST_CHECK_THROW(
            ChatCompletionsInterpreter{}.build_request(
                state, fixture.endpoint, fixture.generation),
            HttpRequestException);
    }

    // An image is still fine, so the check rejects the category rather than
    // refusing attachments wholesale.
    model_io::AgentInputState state;
    model_io::UserLoopStep turn;
    turn.user_input.content.push_back(
        {model_io::ContentType::ExternalRef,
         "https://example.invalid/photo.png", {}, model_io::Modality::Image});
    state.turns.push_back(turn);
    BOOST_CHECK_NO_THROW(
        ChatCompletionsInterpreter{}.build_request(
            state, fixture.endpoint, fixture.generation));
}

// The other half of the matrix: a modality this dialect CAN describe still has
// representations it cannot carry, and those fail construction rather than
// reaching the wire as something else.
BOOST_AUTO_TEST_CASE(unsupported_encoding_for_a_supported_modality_is_rejected) {
    Fixture fixture;
    const auto request = [&](model_io::ContentType type, model_io::Modality modality) {
        model_io::AgentInputState state;
        model_io::UserLoopStep turn;
        turn.user_input.content.push_back({type, "cGF5bG9hZA==", {}, modality});
        state.turns.push_back(turn);
        return ChatCompletionsInterpreter{}.build_request(
            state, fixture.endpoint, fixture.generation);
    };

    // A base64 blob is not an image URL: image_url has no media type to carry.
    BOOST_CHECK_THROW(request(model_io::ContentType::Binary,
                              model_io::Modality::Image), HttpRequestException);
    // And it is not the message either — that would deliver the encoding.
    BOOST_CHECK_THROW(request(model_io::ContentType::Binary,
                              model_io::Modality::Text), HttpRequestException);
    BOOST_CHECK_THROW(request(model_io::ContentType::Text,
                              model_io::Modality::Image), HttpRequestException);
    // The supported representations still build.
    BOOST_CHECK_NO_THROW(request(model_io::ContentType::Text,
                                 model_io::Modality::Text));
    BOOST_CHECK_NO_THROW(request(model_io::ContentType::ExternalRef,
                                 model_io::Modality::Text));
    BOOST_CHECK_NO_THROW(request(model_io::ContentType::ExternalRef,
                                 model_io::Modality::Image));
}

// extras is caller-supplied data. It may fill in an image's auxiliary fields,
// but it is never an instruction about what the part IS: a payload that says
// "input_file" in extras is still the text its modality declares.
BOOST_AUTO_TEST_CASE(extras_type_cannot_relabel_a_part) {
    Fixture fixture;
    model_io::AgentInputState state;
    model_io::UserLoopStep turn;
    turn.user_input.content.push_back(
        {model_io::ContentType::Text, "describe this", {},
         model_io::Modality::Text});
    turn.user_input.content.push_back(
        {model_io::ContentType::ExternalRef, "https://example.com/cat.png",
         nlohmann::json{{"type", "input_file"}, {"file_data", "smuggled"}},
         model_io::Modality::Image});
    state.turns.push_back(turn);

    const auto content = body_of(ChatCompletionsInterpreter{}.build_request(
        state, fixture.endpoint, fixture.generation))["messages"][0]["content"];
    BOOST_REQUIRE_EQUAL(content.size(), 2u);
    BOOST_CHECK_EQUAL(content[0]["type"], "text");
    BOOST_CHECK_EQUAL(content[0]["text"], "describe this");
    BOOST_CHECK_EQUAL(content[1]["type"], "image_url");
    BOOST_CHECK_EQUAL(content[1]["image_url"]["url"],
                      "https://example.com/cat.png");
    // The smuggled provider field did not ride along beside the URL.
    BOOST_CHECK(!content[1].contains("file_data"));
}

// The matrix belongs to the POSITION, not to the Content: the same image part is
// legal in a user message and impossible in an assistant message, which this
// dialect replays as one string. Passing the input check and then concatenating
// `raw` would deliver the URL as if the model had written it.
BOOST_AUTO_TEST_CASE(assistant_content_is_validated_as_a_text_position) {
    Fixture fixture;
    const auto with_assistant_part = [](model_io::Content part) {
        model_io::AgentInputState state;
        model_io::UserLoopStep turn;
        turn.user_input.content.push_back(
            {model_io::ContentType::Text, "describe this"});
        model_io::AgentLoopStep step;
        step.model_response.type = model_io::MessageItemType::ModelResponse;
        step.model_response.content.push_back(std::move(part));
        turn.agent_loop_step.push_back(std::move(step));
        state.turns.push_back(std::move(turn));
        return state;
    };
    const auto request = [&](model_io::Content part) {
        return ChatCompletionsInterpreter{}.build_request(
            with_assistant_part(std::move(part)), fixture.endpoint,
            fixture.generation);
    };

    // The pair the input matrix accepts, refused where it cannot survive.
    BOOST_CHECK_THROW(request({model_io::ContentType::ExternalRef,
                               "https://example.invalid/answer.png", {},
                               model_io::Modality::Image}),
                      HttpRequestException);
    BOOST_CHECK_THROW(request({model_io::ContentType::ExternalRef,
                               "https://example.invalid/answer.pdf", {},
                               model_io::Modality::Document}),
                      HttpRequestException);
    // Text still replays — including text carried by a reference, which this
    // adapter sends as the string it is.
    BOOST_CHECK_NO_THROW(request({model_io::ContentType::Text, "the answer"}));
    BOOST_CHECK_NO_THROW(request({model_io::ContentType::ExternalRef,
                                  "https://example.invalid/notes.txt", {},
                                  model_io::Modality::Text}));
}

// Tool output defaults to a string unless this endpoint explicitly accepts images.
BOOST_AUTO_TEST_CASE(tool_result_content_is_validated_as_a_text_position) {
    Fixture fixture;
    auto state = react_state();
    state.turns[0].agent_loop_step[0].invoke_returns->front().content =
        {{model_io::ContentType::ExternalRef, "https://example.invalid/pic.png",
          {}, model_io::Modality::Image}};
    BOOST_CHECK_THROW(ChatCompletionsInterpreter{}.build_request(
        state, fixture.endpoint, fixture.generation), HttpRequestException);
}

BOOST_AUTO_TEST_CASE(multimodal_tools_require_endpoint_opt_in_and_preserve_parts_and_call_id) {
    Fixture fixture;
    auto state = react_state();
    state.turns.front().agent_loop_step.pop_back();
    auto& result = state.turns[0].agent_loop_step[0].invoke_returns->front();
    const model_io::Content image{model_io::ContentType::ExternalRef, "data:image/png;base64,AAAA",
        nlohmann::json{{"detail", "low"}, {"private", "ignored"}}, model_io::Modality::Image};
    result.content.push_back(image);
    result.content.push_back({model_io::ContentType::Text, "after"});
    auto render = [&] { return body_of(ChatCompletionsInterpreter{}.build_request(
        state, fixture.endpoint, fixture.generation)); };
    for (const auto& disabled : nlohmann::json::parse(R"([false,"true",1])")) {
        fixture.endpoint.extras = nlohmann::json{{"multimodal_tool_results", disabled}};
        BOOST_CHECK_THROW(render(), HttpRequestException);
    }
    fixture.endpoint.extras = nlohmann::json{{"multimodal_tool_results", true}};
    state.extras = nlohmann::json{{"simplex.tool_result_notice", {{"call_id", "call_1"}, {"text", "budget"}}}};
    const auto body = render();
    BOOST_CHECK(!body.contains("multimodal_tool_results"));
    const auto& message = body.at("messages").back();
    BOOST_TEST(message.at("role") == "tool");
    BOOST_TEST(message.at("tool_call_id") == "call_1");
    BOOST_CHECK(message.at("content") == nlohmann::json::parse(R"([
        {"type":"text","text":"sunny"},
        {"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA","detail":"low"}},
        {"type":"text","text":"after"},{"type":"text","text":"budget"}
    ])"));
    state.extras.reset();
    result.content.erase(result.content.begin() + 1);
    BOOST_CHECK(render().at("messages").back().at("content") == "sunnyafter");
    result.content.clear();
    result.invoke_return->output = image;
    BOOST_CHECK(render().at("messages").back().at("content").at(0).at("type") == "image_url");
    result.invoke_return->output.modality = model_io::Modality::Video;
    BOOST_CHECK_THROW(render(), HttpRequestException);
    result.invoke_return->output = image;
    fixture.endpoint.extras.reset();
    BOOST_CHECK_THROW(render(), HttpRequestException);
}

// A field this dialect never emits is not subject to the provider's
// capabilities: rejecting a conversation because of an action_status modality
// no provider call would ever see reports a problem that does not exist.
BOOST_AUTO_TEST_CASE(unmapped_action_status_is_not_validated) {
    Fixture fixture;
    auto state = react_state();
    model_io::Content status;
    status.type = model_io::ContentType::ExternalRef;
    status.raw = "https://example.invalid/clip.mp4";
    status.modality = model_io::Modality::Video;
    state.turns[0].agent_loop_step[1].model_response.action_status =
        std::move(status);
    BOOST_CHECK_NO_THROW(ChatCompletionsInterpreter{}.build_request(
        state, fixture.endpoint, fixture.generation));
}


BOOST_AUTO_TEST_CASE(generation_passthrough_but_builder_owned_keys_win) {
    Fixture fixture;
    fixture.generation = {
        {"model", "chat-test"},
        {"temperature", 0.25},
        {"stream", false},
        {"n", 9},
        {"messages", nlohmann::json::array({{{"role", "user"}}})},
        {"tools", nlohmann::json::array({{{"type", "stale"}}})},
    };
    const auto body = body_of(ChatCompletionsInterpreter{}.build_request(
        {}, fixture.endpoint, fixture.generation));
    BOOST_CHECK_EQUAL(body["temperature"], 0.25);
    BOOST_CHECK_EQUAL(body["stream"], true);
    BOOST_CHECK_EQUAL(body["n"], 1);
    BOOST_CHECK(body["messages"].empty());
    BOOST_CHECK(!body.contains("tools"));
}

BOOST_AUTO_TEST_CASE(missing_model_and_host_are_create_request_errors) {
    Fixture fixture;
    ChatCompletionsInterpreter interpreter;
    BOOST_CHECK_THROW(
        interpreter.build_request({}, fixture.endpoint, nlohmann::json::object()),
        HttpRequestException);
    fixture.endpoint.base_url.clear();
    BOOST_CHECK_THROW(
        interpreter.build_request({}, fixture.endpoint, fixture.generation),
        HttpRequestException);
}

BOOST_AUTO_TEST_CASE(dialect_can_rewrite_the_finished_request) {
    Fixture fixture;
    ChatCompletionsInterpreter interpreter(std::make_shared<TestDialect>());
    const auto body = body_of(interpreter.build_request(
        {}, fixture.endpoint, fixture.generation));
    BOOST_CHECK_EQUAL(body["provider_extension"], "enabled");
}

BOOST_AUTO_TEST_CASE(assistant_refusal_is_replayed_as_refusal_not_text) {
    Fixture fixture;
    model_io::AgentInputState state;
    model_io::UserLoopStep turn;
    turn.user_input.content.push_back(
        {model_io::ContentType::Text, "unsafe request"});

    model_io::AgentLoopStep refusal_step;
    refusal_step.model_response.type =
        model_io::MessageItemType::ModelResponse;
    refusal_step.model_response.role = "assistant";
    refusal_step.model_response.content.push_back({
        model_io::ContentType::Text,
        "cannot comply",
        nlohmann::json{{"refusal", "cannot comply"}},
    });
    turn.agent_loop_step.push_back(std::move(refusal_step));
    state.turns.push_back(std::move(turn));

    const auto messages = body_of(ChatCompletionsInterpreter{}.build_request(
        state, fixture.endpoint, fixture.generation))["messages"];
    BOOST_REQUIRE_EQUAL(messages.size(), 2u);
    BOOST_CHECK(messages[1]["content"].is_null());
    BOOST_CHECK_EQUAL(messages[1]["refusal"], "cannot comply");
}

// --- the shared envelope, the usage trailer, and reasoning replay --------------

model_io::AgentInputState reasoning_state() {
    model_io::AgentInputState state;
    model_io::UserLoopStep turn;
    turn.user_input.content.push_back(
        {model_io::ContentType::Text, "think hard"});

    model_io::AgentLoopStep step;
    step.model_response.type =
        model_io::MessageItemType::ModelResponse;
    step.model_response.role = "assistant";
    step.model_response.content.push_back(
        {model_io::ContentType::Text, "the answer"});
    model_io::Content reasoning;
    reasoning.type = model_io::ContentType::Text;
    reasoning.raw = "chain of thought";
    step.model_response.reasoning = std::move(reasoning);
    turn.agent_loop_step.push_back(std::move(step));
    state.turns.push_back(std::move(turn));
    return state;
}

BOOST_AUTO_TEST_CASE(stream_options_include_usage_is_builder_owned) {
    Fixture fixture;
    fixture.generation = {
        {"model", "chat-test"},
        {"stream_options",
         {{"include_usage", false}, {"continuous_usage_stats", true}}},
    };
    const auto body = body_of(ChatCompletionsInterpreter{}.build_request(
        {}, fixture.endpoint, fixture.generation));
    // The reader's cost accounting lives on the usage trailer, so a stale
    // false cannot turn it off — but key-level setting keeps siblings.
    BOOST_CHECK_EQUAL(body["stream_options"]["include_usage"], true);
    BOOST_CHECK_EQUAL(body["stream_options"]["continuous_usage_stats"], true);

    const auto plain = body_of(ChatCompletionsInterpreter{}.build_request(
        {}, fixture.endpoint, Fixture{}.generation));
    BOOST_CHECK_EQUAL(plain["stream_options"]["include_usage"], true);
}

BOOST_AUTO_TEST_CASE(reasoning_effort_translates_from_the_shared_config_envelope) {
    Fixture fixture;
    fixture.generation = {
        {"model", "chat-test"},
        {"reasoning", {{"effort", "medium"}}},
    };
    const auto body = body_of(ChatCompletionsInterpreter{}.build_request(
        {}, fixture.endpoint, fixture.generation));
    BOOST_CHECK_EQUAL(body["reasoning_effort"], "medium");
    // The envelope object has no chat-completions wire form; consumed.
    BOOST_CHECK(!body.contains("reasoning"));
}

BOOST_AUTO_TEST_CASE(explicit_reasoning_effort_wins_and_the_envelope_is_erased) {
    Fixture fixture;
    fixture.generation = {
        {"model", "chat-test"},
        {"reasoning", {{"effort", "low"}}},
        {"reasoning_effort", "high"},
    };
    const auto body = body_of(ChatCompletionsInterpreter{}.build_request(
        {}, fixture.endpoint, fixture.generation));
    BOOST_CHECK_EQUAL(body["reasoning_effort"], "high");
    BOOST_CHECK(!body.contains("reasoning"));
}

BOOST_AUTO_TEST_CASE(reasoning_envelope_without_effort_is_erased) {
    Fixture fixture;
    fixture.generation = {
        {"model", "chat-test"},
        {"reasoning", {{"summary", "auto"}}},
    };
    const auto body = body_of(ChatCompletionsInterpreter{}.build_request(
        {}, fixture.endpoint, fixture.generation));
    BOOST_CHECK(!body.contains("reasoning"));
    BOOST_CHECK(!body.contains("reasoning_effort"));
}

BOOST_AUTO_TEST_CASE(assistant_reasoning_replays_only_when_the_dialect_opts_in) {
    Fixture fixture;
    const auto state = reasoning_state();

    const auto neutral = body_of(ChatCompletionsInterpreter{}.build_request(
        state, fixture.endpoint, fixture.generation))["messages"];
    // Strict servers reject the unknown field: the default stays off.
    BOOST_CHECK(!neutral[1].contains("reasoning_content"));

    const auto replaying =
        body_of(ChatCompletionsInterpreter(std::make_shared<ReplayingDialect>())
                    .build_request(state, fixture.endpoint,
                                   fixture.generation))["messages"];
    BOOST_CHECK_EQUAL(replaying[1]["reasoning_content"], "chain of thought");
}

// Reasoning is replayed only when the dialect asks for it, and a part that is
// not replayed cannot be unsupported by the provider.
BOOST_AUTO_TEST_CASE(reasoning_is_validated_only_when_it_is_replayed) {
    Fixture fixture;
    auto state = reasoning_state();
    state.turns[0].agent_loop_step[0].model_response.reasoning->type =
        model_io::ContentType::ExternalRef;
    state.turns[0].agent_loop_step[0].model_response.reasoning->raw =
        "https://example.invalid/thought.png";
    state.turns[0].agent_loop_step[0].model_response.reasoning->modality =
        model_io::Modality::Image;

    // Default dialect: reasoning stays out of the request, so it builds.
    BOOST_CHECK_NO_THROW(ChatCompletionsInterpreter{}.build_request(
        state, fixture.endpoint, fixture.generation));
    // Thinking-mode dialect: the same reasoning would be sent as text.
    BOOST_CHECK_THROW(
        ChatCompletionsInterpreter(std::make_shared<ReplayingDialect>())
            .build_request(state, fixture.endpoint, fixture.generation),
        HttpRequestException);
}

BOOST_AUTO_TEST_CASE(tool_budget_notice_follows_the_final_dialect_transformation) {
    class PreviewDialect final : public llm::chat_completions::ChatCompletionsDialect {
        void transform_request(nlohmann::json& body) const override {
            body.at("messages").back().at("content") = "preview";
        }
    };
    Fixture fixture;
    auto state = react_state();
    state.turns.back().agent_loop_step.pop_back();
    state.extras = nlohmann::json{{"simplex.tool_result_notice", {{"call_id", "call_1"}, {"text", "finish soon"}}}};
    ChatCompletionsInterpreter interpreter(std::make_shared<PreviewDialect>());
    auto render = [&] { return body_of(interpreter.build_request(state, fixture.endpoint, fixture.generation)); };
    auto message = render().at("messages").back();
    BOOST_TEST(message.at("tool_call_id") == "call_1");
    BOOST_TEST(message.at("content") == "preview\n\nfinish soon");
    (*state.extras)["simplex.tool_result_notice"]["call_id"] = "other-call";
    BOOST_TEST(render().at("messages").back().at("content") == "preview");
}
