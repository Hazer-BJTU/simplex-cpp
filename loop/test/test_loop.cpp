#include "persistence/store.hpp"
#include <filesystem>
#include <boost/uuid/random_generator.hpp>
#include <boost/uuid/uuid_io.hpp>
#define BOOST_TEST_MODULE AgentLoop

#include <boost/test/unit_test.hpp>
#include "loop/loop.hpp"
#include "dataclass/tool_content.hpp"
#include "loop/events.hpp"
#include "llm/compat/responses/interpreter.hpp"
#include "llm/models.hpp"
#include "tools/registry.hpp"
#include "eventbus/event_bus.hpp"
#include <boost/asio/co_spawn.hpp>
#include <boost/asio/io_context.hpp>
#include <boost/asio/post.hpp>
#include <boost/asio/use_future.hpp>
#include <functional>
#include <future>
#include <thread>
#include <boost/asio/steady_timer.hpp>

namespace asio = boost::asio;

namespace {

using State = model_io::AgentInputState;
using Item = model_io::MessageItem;
using Kind = model_io::MessageItemType;
constexpr char trimmed_image[] = "\n[Image removed from tool history by multimodal trimming.]\n";

/** Creates the minimal user input shared by the offline loop tests. */
Item input() {
    Item value;
    value.role = "user";
    return value;
}

/**
 * Scripted provider: requests tools on its first exchange, then returns a final
 * answer. Failure switches exercise model errors and partial draft integration.
 */
struct Model : llm::LLMModel {
    /// Binds the fake provider to the fixture executor; no network is used.
    explicit Model(asio::any_io_executor executor)
        : LLMModel(executor, {}) {
    }

    /// Advertises the conversation interface exercised by the loop.
    llm::LLMModelType model_type() const noexcept override {
        return llm::LLMModelType::Conversation;
    }

    int exchanges = 0;
    std::optional<model_io::TokenCost> cost;
    int call_count = 1;
    bool calls = true;
    int empty_responses = 0;
    bool reasoning_only = false;
    std::string answer = "done";
    model_io::ContentType answer_type = model_io::ContentType::Text;
    bool fail_model = false;
    bool fail_projection = false;
    std::function<void(const State&)> inspect;

    /// Inspects the received state and returns the next scripted response.
    asio::awaitable<Item> converse(State state) override {
        if (inspect) {
            inspect(state);
        }
        if (fail_model) {
            throw std::runtime_error("model failure");
        }

        Item response;
        response.type = Kind::ModelResponse;
        response.role = "assistant";
        response.cost = cost;
        if (exchanges++ == 0 && calls) {
            model_io::InvokeQuery query;
            query.id = "call";
            query.name = "effect";
            response.invokes.emplace();
            for (int i = 0; i < call_count; ++i) {
                query.id = "call" + std::to_string(i);
                response.invokes->push_back(query);
            }
        }
        if (exchanges > empty_responses) {
            model_io::Content content;
            content.raw = answer;
            content.type = answer_type;
            response.content.push_back(std::move(content));
        } else if (reasoning_only) {
            model_io::Content reasoning;
            reasoning.raw = "still thinking";
            response.reasoning = std::move(reasoning);
        }
        co_return response;
    }

    /// Can throw after mutating the candidate to verify atomic projection.
    void integrate(State& state, const Item& item) override {
        LLMModel::integrate(state, item);
        if (fail_projection && item.type == Kind::InvokeReturn) {
            throw std::runtime_error("projection failure after draft mutation");
        }
    }
};

/** Controlled tool with an observable effect and an explicit suspension point. */
struct Tool : tools::ToolInterface {
    model_io::Invocable details;
    int count = 0;
    bool parallel = false;
    std::function<void()> after_effect;
    std::optional<nlohmann::json> output_extras;

    /// Gives the registry a stable tool name for the scripted model calls.
    Tool() {
        details.name = "effect";
    }

    /// Returns immutable registration metadata for this fixture tool.
    const model_io::Invocable& get_details() const noexcept override {
        return details;
    }

    /// Selects serial or parallel dispatch without involving confirmation UI.
    void write_attributes(model_io::InvokeQuery& query) const override {
        query.security = model_io::InvokeSecurity::Trusted;
        query.type = parallel
            ? model_io::InvokeType::ParallWrite
            : model_io::InvokeType::SerialWrite;
    }

    /// Counts the effect before yielding; the callback then stops or fails work.
    asio::awaitable<model_io::Content> invoke(const model_io::InvokeQuery&) override {
        ++count;
        co_await asio::post(asio::use_awaitable);
        if (after_effect) {
            after_effect();
        }

        model_io::Content content;
        content.raw = "effect completed";
        content.extras = output_extras;
        co_return content;
    }
};

/** Registers the controlled tool through the real ToolSet/registry protocol. */
struct Set : tools::ToolSet {
    std::shared_ptr<Tool> tool = std::make_shared<Tool>();

    /// Supplies the fixture's toolset identity.
    std::string_view name() const noexcept override {
        return "test";
    }

    /// Advertises the single tool available to this fixture.
    std::vector<model_io::Invocable> get_tools() const override {
        return {tool->details};
    }

    /// Resolves calls already routed to this set by the registry.
    ToolHandle dispatch(const model_io::InvokeQuery&) const override {
        return tool;
    }
};

/** Owns all borrowed services and state until each test run has fully drained. */
struct Fixture {
    asio::io_context io;
    Model model{io.get_executor()};
    tools::ToolRegistry registry;
    eventbus::EventBus bus;
    State state;
    loop::ExperimentalControl experimental;
    bool empty_advance = true;
    loop::MultimodalTrimming trimming;
    const loop::Steering* steering = nullptr;
    std::shared_ptr<Set> set = std::make_shared<Set>();

    /// Registers the fixture tool before any model exchange is attempted.
    Fixture() {
        registry.add(set);
    }

    /// Runs one coroutine to completion on the fixture's single-thread executor.
    loop::RunResult run(
        bool has_message = true,
        Item message = input(),
        std::size_t budget = 5,
        std::stop_token stop = {},
        std::uint64_t threshold = 0) {
        auto task = loop::run(
            model,
            registry,
            bus,
            io.get_executor(),
            state,
            has_message,
            std::move(message),
            {budget, threshold, {}, experimental, has_message, false, empty_advance, trimming, steering},
            stop);
        auto future = asio::co_spawn(io, std::move(task), asio::use_future);
        io.restart();
        io.run();
        return future.get();
    }
};

} // namespace

BOOST_AUTO_TEST_CASE(normal_cycle_and_event_order) {
    Fixture f;
    std::vector<std::string> events;
    auto a = f.bus.subscribe<loop::RunStarted>([&](const auto&) {
        events.push_back("start");
    });
    auto b = f.bus.subscribe<loop::InputCommitted>([&](const auto&) {
        events.push_back("input");
    });
    auto c = f.bus.subscribe<loop::BeforeModel>([&](const auto&) {
        events.push_back("model");
    });
    auto d = f.bus.subscribe<loop::ModelCommitted>([&](const auto&) {
        events.push_back("response");
    });
    auto e = f.bus.subscribe<loop::BeforeToolBatch>([&](const auto&) {
        events.push_back("tools");
    });
    auto g = f.bus.subscribe<loop::ToolResultsCommitted>([&](const auto&) {
        events.push_back("results");
    });
    auto h = f.bus.subscribe<loop::RunFinished>([&](const auto& event) {
        BOOST_CHECK(event.state.loop->status == model_io::LoopStatus::Completed);
        events.push_back("end");
    });
    auto result = f.run();
    BOOST_CHECK(result.status == loop::RunStatus::Completed);
    BOOST_CHECK_EQUAL(result.completed_exchanges, 2u);
    BOOST_CHECK_EQUAL(f.set->tool->count, 1);
    const std::vector<std::string> expected{
        "start", "input", "model", "response", "tools",
        "results", "model", "response", "end"
    };
    BOOST_CHECK(events == expected);
    BOOST_REQUIRE(f.state.turns[0].agent_loop_step[0].invoke_returns);
    BOOST_CHECK_EQUAL(
        f.state.turns[0].agent_loop_step[0].invoke_returns->at(0).content[0].raw,
        "effect completed");
}

BOOST_AUTO_TEST_CASE(steering_waits_for_the_whole_batch_and_preserves_the_exchange_limit) {
    Fixture f;
    f.model.call_count = 2;
    Item extra = input();
    bool pending = false;
    auto requested = f.bus.subscribe<loop::BeforeToolBatch>([&](const auto&) { pending = true; });
    int inputs = 0;
    auto observed = f.bus.subscribe<loop::InputCommitted>([&](const auto&) { ++inputs; });
    const loop::Steering steering{
        [&]() -> const Item* { return pending ? &extra : nullptr; },
        [&](State& current, State&& draft) {
            BOOST_REQUIRE_EQUAL(current.turns.size(), 1u);
            BOOST_REQUIRE_EQUAL(current.turns.back().agent_loop_step.back().invoke_returns->size(), 2u);
            BOOST_REQUIRE_EQUAL(draft.turns.size(), 2u);
            current = std::move(draft);
            pending = false;
            return true;
        }};
    f.steering = &steering;
    const auto result = f.run(true, input(), 1, {}, 100000);
    BOOST_CHECK(result.status == loop::RunStatus::AutoCompactRequired);
    BOOST_CHECK(pending);
    BOOST_CHECK_EQUAL(inputs, 1);
    BOOST_CHECK(f.run(false).status == loop::RunStatus::Completed);
    BOOST_CHECK_EQUAL(inputs, 2);
    BOOST_CHECK(!pending);
    BOOST_CHECK_EQUAL(f.set->tool->count, 2);
}

BOOST_AUTO_TEST_CASE(cancellation_during_steering_does_not_commit_the_candidate_or_replay_tools) {
    Fixture f;
    Item extra = input();
    bool pending = false;
    auto requested = f.bus.subscribe<loop::BeforeToolBatch>([&](const auto&) { pending = true; });
    const loop::Steering steering{
        [&]() -> const Item* { return pending ? &extra : nullptr; },
        [](State&, State&& candidate) {
            BOOST_CHECK_EQUAL(candidate.turns.size(), 2u);
            return false;
        }};
    f.steering = &steering;
    const auto result = f.run();
    BOOST_CHECK(result.status == loop::RunStatus::Cancelled);
    BOOST_CHECK_EQUAL(f.state.turns.size(), 1u);
    BOOST_CHECK_EQUAL(f.model.exchanges, 1);
    BOOST_CHECK_EQUAL(f.set->tool->count, 1);
}

BOOST_AUTO_TEST_CASE(writable_hooks_are_ordered_and_reach_model) {
    Fixture f;
    f.model.calls = false;
    auto a = f.bus.subscribe<loop::BeforeInput>([](const auto& e) {
        e.input.role = "edited";
    });
    auto b = f.bus.subscribe<loop::BeforeInput>([](const auto& e) {
        BOOST_CHECK_EQUAL(e.input.role, "edited");
    });
    auto c = f.bus.subscribe<loop::BeforeModel>([](const auto& e) {
        e.context.extras = nlohmann::json{{"custom", 42}};
    });
    f.model.inspect = [](const State& state) {
        BOOST_CHECK_EQUAL(state.turns[0].user_input.role, "edited");
        BOOST_CHECK_EQUAL(state.extras->at("custom").get<int>(), 42);
    };
    BOOST_CHECK(f.run().status == loop::RunStatus::Completed);
}

BOOST_AUTO_TEST_CASE(throwing_writable_hook_discards_draft) {
    Fixture f;
    auto sub = f.bus.subscribe<loop::BeforeModel>([](const auto& e) {
        e.context.extras = nlohmann::json{{"uncommitted", true}};
        throw std::runtime_error("hook failed");
    });
    BOOST_CHECK(f.run().status == loop::RunStatus::Failed);
    BOOST_CHECK(!f.state.extras);
    BOOST_CHECK_EQUAL(f.model.exchanges, 0);
    BOOST_CHECK_EQUAL(f.state.turns.size(), 1u);
}

BOOST_AUTO_TEST_CASE(projection_failure_roundtrips_and_recovers_without_reexecution) {
    Fixture f;
    f.model.fail_projection = true;
    BOOST_CHECK(f.run().status == loop::RunStatus::Failed);
    BOOST_CHECK(f.state.loop->phase == model_io::LoopPhase::Projection);
    BOOST_REQUIRE_EQUAL(f.state.loop->pending_results.size(), 1u);
    BOOST_CHECK(!f.state.turns[0].agent_loop_step[0].invoke_returns);
    f.state = nlohmann::json(f.state).get<State>();
    f.model.fail_projection = false;
    BOOST_CHECK(f.run(false).status == loop::RunStatus::Completed);
    BOOST_CHECK_EQUAL(f.set->tool->count, 1);
    BOOST_CHECK(f.state.loop->pending_results.empty());
    BOOST_CHECK_EQUAL(f.state.turns.size(), 1u);
}

BOOST_AUTO_TEST_CASE(attachment_projection_retries_without_losing_extras_or_duplicating_the_image) {
    Fixture f;
    f.model.fail_projection = true;
    BOOST_REQUIRE(f.run().status == loop::RunStatus::Failed);
    auto& pending = f.state.loop->pending_results.front();
    using Json = nlohmann::json;
    pending.query.extras = Json{{"call", 1}};
    pending.extras = Json{{"status", "ok"}};
    pending.output.extras = Json{{"preserved", {{"id", 3}}}};
    const Json original = pending;
    model_io::append_content(pending.output, {model_io::ContentType::ExternalRef,
        "data:image/png;base64,AAAA", Json{{"detail", "low"}}, model_io::Modality::Image});
    const Json saved = f.state;
    f.state = saved.get<State>();
    BOOST_REQUIRE(f.run(false).status == loop::RunStatus::Failed);
    BOOST_CHECK(Json(f.state.loop->pending_results) == saved.at("loop").at("pending_results"));
    f.model.fail_projection = false;
    BOOST_REQUIRE(f.run(false).status == loop::RunStatus::Completed);
    BOOST_TEST(f.set->tool->count == 1);
    const auto& item = f.state.turns.front().agent_loop_step.front().invoke_returns->front();
    BOOST_REQUIRE_EQUAL(item.content.size(), 2u);
    BOOST_CHECK(Json(item.content[0]) == original.at("output"));
    BOOST_CHECK(Json(*item.invoke_return) == original);
    BOOST_TEST(item.content[1].raw == "data:image/png;base64,AAAA");
    BOOST_CHECK(item.content[1].extras->at("detail") == "low");
    BOOST_CHECK(f.state.loop->pending_results.empty());
}

BOOST_AUTO_TEST_CASE(image_trimming_triggers_above_threshold_and_keeps_whole_tool_messages) {
    using namespace model_io;
    using Json = nlohmann::json;
    Fixture f;
    f.trimming = {8, 1};
    f.model.call_count = 2;
    const Content image{ContentType::ExternalRef, "img", Json{{"detail", "low"}}, Modality::Image};
    const Content second{ContentType::Binary, "x", {}, Modality::Image};
    const Content audio{ContentType::ExternalRef, "audio-is-not-counted", {}, Modality::Audio};
    f.set->tool->output_extras = Json{{"keep", 42},
        {additional_content_key, Json::array({image, audio, second})}};
    BOOST_REQUIRE(f.run(true, input(), 1).status == loop::RunStatus::ExchangeLimit);
    const auto& first = *f.state.turns[0].agent_loop_step[0].invoke_returns;
    BOOST_REQUIRE_EQUAL(first.size(), 2u);
    BOOST_REQUIRE_EQUAL(first[0].content.size(), 4u);
    BOOST_TEST(first[0].content[1].raw == "img"); // Equal to the limit across both messages.
    const Json original = first[0];

    // The last exchange has no following model request. Its checkpoint must already be trimmed.
    f.model.exchanges = 0;
    f.model.call_count = 1;
    auto check = f.bus.subscribe<loop::StepFinished>([&](const auto& event) {
        const auto& old = *event.state.turns[0].agent_loop_step[0].invoke_returns;
        BOOST_TEST(old[0].content[1].raw == trimmed_image);
    });
    BOOST_REQUIRE(f.run(true, input(), 1).status == loop::RunStatus::ExchangeLimit);
    for (const auto& item : *f.state.turns[0].agent_loop_step[0].invoke_returns) {
        BOOST_TEST(Json(item.content[0]) == original["content"][0]);
        BOOST_TEST(Json(item.content[2]) == Json(audio));
        BOOST_TEST(Json(item.invoke_return->output) == original["invoke_return"]["output"]);
        for (auto i : {1, 3}) {
            BOOST_CHECK(item.content[i].modality == Modality::Text);
            BOOST_CHECK(item.content[i].type == ContentType::Text);
            BOOST_TEST(item.content[i].raw == trimmed_image);
            BOOST_CHECK(!item.content[i].extras);
        }
    }
    const auto& recent = f.state.turns.back().agent_loop_step[0].invoke_returns->front();
    BOOST_TEST(Json(recent.content) == original["content"]);
}

BOOST_AUTO_TEST_CASE(image_trimming_restores_history_counts_only_image_messages_and_scrubs_primary_outputs) {
    using namespace model_io;
    using Json = nlohmann::json;
    Fixture f;
    f.model.call_count = 5;
    const Content image{ContentType::ExternalRef, "large-image", {}, Modality::Image};
    auto user = input();
    user.content = {image};
    BOOST_REQUIRE(f.run(true, user, 1).status == loop::RunStatus::ExchangeLimit);
    auto& step = f.state.turns[0].agent_loop_step[0];
    step.model_response.content = {image};
    auto& items = *step.invoke_returns;
    items[0].content.clear(); // Legacy result with only an output record.
    items[0].invoke_return->output = image;
    items[1].content = {image};
    items[1].invoke_return->output = image;
    items[1].invoke_return->extras = Json{{"keep", true}};
    items[2].content.push_back(image);
    items[4].content.push_back(image);
    const Json before = items;
    f.state = Json(f.state).get<State>();
    f.trimming = {1, 2}; // The protected messages alone exceed this threshold.
    f.model.inspect = [&](const State& snapshot) {
        const auto& saved = snapshot.turns[0].agent_loop_step[0];
        const auto& results = *saved.invoke_returns;
        for (auto i : {0, 1}) {
            BOOST_TEST(results[i].invoke_return->output.raw == trimmed_image);
            BOOST_TEST(Json(results[i]).dump().find("large-image") == std::string::npos);
        }
        BOOST_TEST(results[1].invoke_return->extras->at("keep") == true);
        for (auto i : {2, 3, 4}) BOOST_TEST(Json(results[i]) == before[i]);
        BOOST_TEST(Json(saved.model_response.content.front()) == Json(image));
        BOOST_TEST(Json(snapshot.turns[0].user_input.content.front()) == Json(image));
    };
    BOOST_REQUIRE(f.run(false).status == loop::RunStatus::Completed);
    const Json trimmed = *f.state.turns[0].agent_loop_step[0].invoke_returns;
    BOOST_TEST(trimmed[1]["content"][0] == trimmed[1]["invoke_return"]["output"]);
    f.state = Json(f.state).get<State>();
    BOOST_REQUIRE(f.run(false).status == loop::RunStatus::Completed);
    BOOST_TEST(Json(*f.state.turns[0].agent_loop_step[0].invoke_returns) == trimmed);
    BOOST_TEST(f.set->tool->count == 5);
}

BOOST_AUTO_TEST_CASE(image_trimming_updates_captured_responses_outputs_before_save_and_replay) {
    using Json = nlohmann::json;
    Fixture f;
    f.model.call_count = 3;
    BOOST_REQUIRE(f.run(true, input(), 1).status == loop::RunStatus::ExchangeLimit);
    auto& results = *f.state.turns[0].agent_loop_step[0].invoke_returns;
    const std::string old_image = "data:image/png;base64,AAAA";
    const std::string recent_image = "data:image/png;base64,BBBB";
    for (auto& result : results) {
        result.content.push_back({model_io::ContentType::ExternalRef, old_image, {}, model_io::Modality::Image});
    }
    results[2].content.back().raw = recent_image;
    const Json captured = {
        {"type", "function_call_output"}, {"id", "fco_0"}, {"call_id", "call0"}, {"status", "completed"},
        {"output", Json::array({
            {{"type", "input_text"}, {"text", "captured text"}},
            {{"type", "input_image"}, {"image_url", old_image}, {"detail", "low"}},
            {{"type", "input_file"}, {"file_id", "keep-file"}},
        })},
    };
    results[0].invoke_return->extras = captured;
    // The second result uses canonical content. Its unrelated metadata must survive.
    const Json metadata = {{"status", "ok"}, {"output", captured["output"][0]}};
    results[1].invoke_return->extras = metadata;
    f.state = Json(f.state).get<State>();
    f.trimming = {1, 1};
    Json body;
    f.model.inspect = [&](const State& snapshot) {
        model_io::ModelEndpoint endpoint;
        endpoint.base_url = "https://example.invalid";
        endpoint.request_path = "/v1/responses";
        endpoint.auth.scheme = model_io::AuthScheme::None;
        llm::responses::ResponsesInterpreter interpreter;
        body = Json::parse(interpreter.build_request(snapshot, endpoint, {{"model", "test"}}).body());
    };
    BOOST_REQUIRE(f.run(false).status == loop::RunStatus::Completed);
    const Json saved = f.state;
    const auto& records = saved.at("turns")[0].at("agent_loop_step")[0].at("invoke_returns");
    auto expected = captured;
    expected["output"][1] = {{"type", "input_text"}, {"text", trimmed_image}};
    BOOST_CHECK(records[0].at("invoke_return").at("extras") == expected);
    BOOST_CHECK(records[1].at("invoke_return").at("extras") == metadata);
    BOOST_CHECK(saved.dump().find(old_image) == std::string::npos);
    BOOST_CHECK(body.dump().find(old_image) == std::string::npos);
    Json outputs = Json::array();
    for (const auto& entry : body.at("input")) {
        if (entry.at("type") == "function_call_output") outputs.push_back(entry);
    }
    BOOST_REQUIRE_EQUAL(outputs.size(), 3u);
    BOOST_CHECK(outputs[0] == expected);
    BOOST_CHECK(outputs[1].at("output")[1] == expected["output"][1]);
    BOOST_CHECK(outputs[2].at("output")[1].at("image_url") == recent_image);
}

BOOST_AUTO_TEST_CASE(image_trimming_waits_for_successful_projection_and_preserves_pinned_history) {
    Fixture f;
    f.trimming = {1, 1};
    model_io::Content output;
    model_io::append_content(output, {model_io::ContentType::ExternalRef, "large-image", {}, model_io::Modality::Image});
    f.set->tool->output_extras = output.extras;
    BOOST_REQUIRE(f.run(true, input(), 1).status == loop::RunStatus::ExchangeLimit);
    f.state.turns[0].retain_priority = model_io::RetainPriority::Pinned;
    f.model.exchanges = 0;
    f.model.call_count = 2;
    f.model.fail_projection = true;
    BOOST_REQUIRE(f.run().status == loop::RunStatus::Failed);
    BOOST_REQUIRE_EQUAL(f.state.loop->pending_results.size(), 2u);
    for (const auto& pending : f.state.loop->pending_results) {
        BOOST_CHECK(pending.output.extras == output.extras);
    }
    f.model.fail_projection = false;
    BOOST_REQUIRE(f.run(false).status == loop::RunStatus::Completed);
    BOOST_TEST(f.set->tool->count == 3);
    BOOST_TEST(f.state.turns[0].agent_loop_step[0].invoke_returns->front().content[1].raw == "large-image");
    const auto& batch = *f.state.turns[1].agent_loop_step[0].invoke_returns;
    BOOST_TEST(batch[0].content[1].raw == trimmed_image);
    BOOST_TEST(batch[1].content[1].raw == "large-image");
}

BOOST_AUTO_TEST_CASE(stop_during_tool_drains_and_commits) {
    Fixture f;
    std::stop_source source;
    f.set->tool->after_effect = [&] {
        source.request_stop();
    };
    BOOST_CHECK(f.run(true, input(), 5, source.get_token()).status == loop::RunStatus::Cancelled);
    BOOST_CHECK_EQUAL(f.model.exchanges, 1);
    BOOST_CHECK_EQUAL(f.set->tool->count, 1);
    BOOST_CHECK(f.state.loop->phase == model_io::LoopPhase::Ready);
    BOOST_REQUIRE(f.state.turns[0].agent_loop_step[0].invoke_returns);
}

BOOST_AUTO_TEST_CASE(stop_before_batch_closes_calls_without_effects) {
    Fixture f;
    std::stop_source source;
    auto sub = f.bus.subscribe<loop::BeforeToolBatch>([&](const auto&) {
        source.request_stop();
    });
    BOOST_CHECK(f.run(true, input(), 5, source.get_token()).status == loop::RunStatus::Cancelled);
    BOOST_CHECK_EQUAL(f.set->tool->count, 0);
    BOOST_REQUIRE(f.state.turns[0].agent_loop_step[0].invoke_returns);
    BOOST_CHECK(
        f.state.turns[0].agent_loop_step[0].invoke_returns->at(0)
            .invoke_return->extras->at("loop_skipped").get<bool>());
}

BOOST_AUTO_TEST_CASE(hook_failure_after_response_closes_calls) {
    Fixture f;
    auto sub = f.bus.subscribe<loop::ModelCommitted>([](const auto&) {
        throw std::runtime_error("observer failed");
    });
    BOOST_CHECK(f.run().status == loop::RunStatus::Failed);
    BOOST_CHECK_EQUAL(f.set->tool->count, 0);
    BOOST_REQUIRE(f.state.turns[0].agent_loop_step[0].invoke_returns);
}

BOOST_AUTO_TEST_CASE(exchange_limit_settles_last_batch_and_continue_adds_no_input) {
    Fixture f;
    BOOST_CHECK(f.run(true, input(), 1).status == loop::RunStatus::ExchangeLimit);
    BOOST_REQUIRE(f.state.turns[0].agent_loop_step[0].invoke_returns);
    BOOST_CHECK(f.run(false).status == loop::RunStatus::Completed);
    BOOST_CHECK_EQUAL(f.state.turns.size(), 1u);
    BOOST_CHECK_EQUAL(f.set->tool->count, 1);
}

BOOST_AUTO_TEST_CASE(model_failure_remains_final_when_a_finish_observer_throws) {
    Fixture f;
    f.model.fail_model = true;
    auto sub = f.bus.subscribe<loop::RunFinished>([](const auto&) {
        throw std::runtime_error("finish failed");
    });
    const auto result = f.run();
    BOOST_CHECK(result.status == loop::RunStatus::Failed);
    BOOST_CHECK(result.failure_stage == loop::RunFailureStage::ModelRequest);
    BOOST_CHECK(result.error.find("model failure") != std::string::npos);
    BOOST_CHECK(result.error.find("finish failed") == std::string::npos);
    BOOST_CHECK_EQUAL(f.state.loop->error, result.error);
    BOOST_CHECK_EQUAL(f.state.turns.size(), 1u);
}

BOOST_AUTO_TEST_CASE(finish_observers_see_the_same_final_outcome_as_the_caller) {
    Fixture f;
    f.model.calls = false;
    loop::RunStatus observed = loop::RunStatus::Failed;
    int first_calls = 0;
    int last_calls = 0;
    auto first = f.bus.subscribe<loop::RunFinished>([&](const auto& event) {
        ++first_calls;
        observed = event.result.status;
        BOOST_CHECK(event.state.loop->status == model_io::LoopStatus::Completed);
    });
    auto throwing = f.bus.subscribe<loop::RunFinished>([](const auto&) {
        throw std::runtime_error("observer failure after finalization");
    });
    auto last = f.bus.subscribe<loop::RunFinished>([&](const auto&) {
        ++last_calls;
    });

    const auto result = f.run();
    BOOST_CHECK(result.status == loop::RunStatus::Completed);
    BOOST_CHECK(observed == result.status);
    BOOST_CHECK(f.state.loop->status == model_io::LoopStatus::Completed);
    BOOST_CHECK(result.error.empty());
    BOOST_CHECK_EQUAL(first_calls, 1);
    BOOST_CHECK_EQUAL(last_calls, 0);
}

BOOST_AUTO_TEST_CASE(invalid_request_and_precancel_preserve_state) {
    Fixture f;
    const auto original = nlohmann::json(f.state);
    BOOST_CHECK(f.run(false).status == loop::RunStatus::Failed);
    BOOST_CHECK(nlohmann::json(f.state) == original);
    BOOST_CHECK(f.run(true, input(), 0).status == loop::RunStatus::Failed);
    std::stop_source source;
    source.request_stop();
    BOOST_CHECK(f.run(true, input(), 5, source.get_token()).status == loop::RunStatus::Cancelled);
    BOOST_CHECK(nlohmann::json(f.state) == original);
}

BOOST_AUTO_TEST_CASE(imported_unanswered_calls_are_not_replayed) {
    Fixture f;
    Item response;
    response.type = Kind::ModelResponse;
    model_io::InvokeQuery q;
    q.id = "old";
    q.name = "effect";
    response.invokes = std::vector{q};
    f.model.integrate(f.state, input());
    f.model.integrate(f.state, response);
    BOOST_CHECK(f.run(false).status == loop::RunStatus::Failed);
    BOOST_CHECK_EQUAL(f.set->tool->count, 0);
}

/** Imported history receives the same checks even when no edit hook exists. */
BOOST_AUTO_TEST_CASE(imported_malformed_history_fails_before_admission) {
    for (int fault = 0; fault < 7; ++fault) {
        Fixture f;
        f.model.calls = false;
        f.model.integrate(f.state, input());

        Item response;
        response.type = Kind::ModelResponse;
        model_io::InvokeQuery call;
        call.id = "existing-call";
        call.name = "effect";
        response.invokes = std::vector{call};
        f.model.integrate(f.state, response);

        Item returned;
        returned.type = Kind::InvokeReturn;
        model_io::InvokeReturn record;
        record.query = call;
        returned.invoke_return = record;
        f.model.integrate(f.state, returned);

        auto& turn = f.state.turns.back();
        auto& step = turn.agent_loop_step.back();
        switch (fault) {
            case 0: turn.user_input.type = Kind::ModelResponse; break;
            case 1: step.model_response.type = Kind::UserInput; break;
            case 2: step.invoke_returns->front().type = Kind::UserInput; break;
            case 3:
                step.invoke_returns->front().invoke_return->query.id = "different";
                break;
            case 4: step.invoke_returns.reset(); break;
            case 5: step.model_response.invokes->push_back(call); break;
            case 6: step.model_response.invokes->front().name.clear(); break;
        }
        const auto original = nlohmann::json(f.state);
        const auto result = f.run(false);
        BOOST_CHECK(result.status == loop::RunStatus::Failed);
        BOOST_CHECK(!result.error.empty());
        BOOST_CHECK(nlohmann::json(f.state) == original);
        BOOST_CHECK_EQUAL(f.set->tool->count, 0);
        BOOST_CHECK_EQUAL(f.model.exchanges, 0);
    }
}

/** Projection metadata must correspond to the unanswered final call. */
BOOST_AUTO_TEST_CASE(imported_projection_identity_mismatch_keeps_results) {
    Fixture f;
    f.model.integrate(f.state, input());
    Item response;
    response.type = Kind::ModelResponse;
    model_io::InvokeQuery call;
    call.id = "existing-call";
    call.name = "effect";
    response.invokes = std::vector{call};
    f.model.integrate(f.state, response);
    f.state.loop = model_io::LoopProgress{};
    f.state.loop->phase = model_io::LoopPhase::Projection;
    model_io::InvokeReturn pending;
    pending.query = call;
    pending.query.id = "wrong-call";
    f.state.loop->pending_results.push_back(pending);
    const auto original = nlohmann::json(f.state);

    const auto result = f.run(false);
    BOOST_CHECK(result.status == loop::RunStatus::Failed);
    BOOST_CHECK(result.error.find("identity mismatch") != std::string::npos);
    BOOST_CHECK(nlohmann::json(f.state) == original);
    BOOST_CHECK_EQUAL(f.set->tool->count, 0);
}

BOOST_AUTO_TEST_CASE(parallel_batch_is_joined_on_stop) {
    Fixture f;
    std::stop_source source;
    f.model.call_count = 2;
    f.set->tool->parallel = true;
    f.set->tool->after_effect = [&] {
        source.request_stop();
    };
    BOOST_CHECK(f.run(true, input(), 5, source.get_token()).status == loop::RunStatus::Cancelled);
    BOOST_CHECK_EQUAL(f.set->tool->count, 2);
    BOOST_REQUIRE(f.state.turns[0].agent_loop_step[0].invoke_returns);
    BOOST_CHECK_EQUAL(f.state.turns[0].agent_loop_step[0].invoke_returns->size(), 2u);
}

BOOST_AUTO_TEST_CASE(tool_failure_is_a_record_and_loop_continues) {
    Fixture f;
    f.set->tool->after_effect = [] {
        throw std::runtime_error("failed after effect");
    };
    BOOST_CHECK(f.run().status == loop::RunStatus::Completed);
    BOOST_CHECK_EQUAL(f.set->tool->count, 1);
    const auto& record = f.state.turns[0].agent_loop_step[0].invoke_returns->at(0);
    BOOST_CHECK(tools::is_error(*record.invoke_return));
    BOOST_CHECK(record.content[0].raw.find("failed after effect") != std::string::npos);
}

BOOST_AUTO_TEST_CASE(invalid_input_hook_does_not_append_turn) {
    Fixture f;
    auto sub = f.bus.subscribe<loop::BeforeInput>([](const auto& e) {
        e.input.type = Kind::ModelResponse;
    });
    BOOST_CHECK(f.run().status == loop::RunStatus::Failed);
    BOOST_CHECK(f.state.turns.empty());
}

BOOST_AUTO_TEST_CASE(old_json_and_blocked_recovery) {
    Fixture f;
    auto json = nlohmann::json(f.state);
    BOOST_CHECK(!json.contains("loop"));
    f.state = json.get<State>();
    f.state.loop = model_io::LoopProgress{};
    for (const auto phase : {model_io::LoopPhase::Tools,
                             model_io::LoopPhase::Blocked}) {
        f.state.loop->phase = phase;
        const auto original = nlohmann::json(f.state);
        try {
            (void)f.run();
            BOOST_FAIL("uncertain tool effects must require host intervention");
        } catch (const loop::RecoveryRequired& error) {
            BOOST_CHECK(error.phase() == phase);
            BOOST_CHECK(std::string(error.what()).find("inspection") !=
                        std::string::npos);
        }
        BOOST_CHECK(nlohmann::json(f.state) == original);
        BOOST_CHECK_EQUAL(f.set->tool->count, 0);
    }
}

/**
 * A cancellable provider whose timer represents a stalled network request.
 * The RAII marker proves that run() waits for the model frame to unwind.
 */
struct SuspendedModel : Model {
    asio::steady_timer wait;
    std::promise<void> entered;
    bool unwound = false;
    bool suspend = true;

    explicit SuspendedModel(asio::any_io_executor executor)
        : Model(executor), wait(executor) {
        calls = false;
    }

    asio::awaitable<Item> converse(State state) override {
        if (suspend) {
            struct ExitMarker {
                bool& unwound;
                ~ExitMarker() {
                    unwound = true;
                }
            } marker{unwound};

            wait.expires_at(asio::steady_timer::time_point::max());
            entered.set_value();
            co_await wait.async_wait(asio::use_awaitable);
        }
        co_return co_await Model::converse(std::move(state));
    }
};

BOOST_AUTO_TEST_CASE(stop_interrupts_suspended_model_and_allows_continuation) {
    asio::io_context io;
    SuspendedModel model(io.get_executor());
    tools::ToolRegistry registry;
    eventbus::EventBus bus;
    State state;
    std::stop_source stop;
    auto entered = model.entered.get_future();
    auto result = asio::co_spawn(io, loop::run(
        model, registry, bus, io.get_executor(), state, true, input(), {},
        stop.get_token()), asio::use_future);

    // Two executor workers exercise cross-thread stop delivery. The model's
    // entered signal gives a deterministic point before its indefinite wait.
    std::thread first([&] { io.run(); });
    std::thread second([&] { io.run(); });
    const bool started = entered.wait_for(std::chrono::seconds(2)) == std::future_status::ready;
    stop.request_stop();
    const bool finished = result.wait_for(std::chrono::seconds(2)) == std::future_status::ready;
    if (!finished) {
        io.stop();
    }
    first.join();
    second.join();
    BOOST_REQUIRE(started);
    BOOST_REQUIRE(finished);
    BOOST_CHECK(result.get().status == loop::RunStatus::Cancelled);
    BOOST_CHECK(model.unwound);
    BOOST_CHECK_EQUAL(state.turns.size(), 1u);
    BOOST_CHECK(state.turns[0].agent_loop_step.empty());
    BOOST_CHECK(state.loop->phase == model_io::LoopPhase::Ready);

    model.suspend = false;
    io.restart();
    auto next = asio::co_spawn(io, loop::run(
        model, registry, bus, io.get_executor(), state, false, {}), asio::use_future);
    io.run();
    BOOST_CHECK(next.get().status == loop::RunStatus::Completed);
    BOOST_CHECK_EQUAL(state.turns.size(), 1u);
}

BOOST_AUTO_TEST_CASE(model_error_is_not_hidden_by_a_simultaneous_stop) {
    Fixture f;
    std::stop_source stop;
    f.model.inspect = [&](const State&) {
        stop.request_stop();
        throw std::runtime_error("independent model error");
    };
    const auto result = f.run(true, input(), 5, stop.get_token());
    BOOST_CHECK(result.status == loop::RunStatus::Failed);
    BOOST_CHECK(result.error.find("independent model error") != std::string::npos);
}

/** An aborted operation is a failure unless the host actually requested stop. */
BOOST_AUTO_TEST_CASE(operation_aborted_without_stop_is_failed_and_can_continue) {
    Fixture f;
    f.model.inspect = [](const State&) {
        throw boost::system::system_error(asio::error::operation_aborted);
    };
    int finished = 0;
    auto subscription = f.bus.subscribe<loop::RunFinished>([&](const auto& event) {
        ++finished;
        BOOST_CHECK(event.result.status == loop::RunStatus::Failed);
        BOOST_CHECK(event.state.loop->status == model_io::LoopStatus::Failed);
        BOOST_CHECK(event.state.loop->phase == model_io::LoopPhase::Ready);
        BOOST_CHECK_EQUAL(event.state.loop->error, event.result.error);
    });

    const auto result = f.run();
    BOOST_CHECK(result.status == loop::RunStatus::Failed);
    BOOST_CHECK(!result.error.empty());
    BOOST_CHECK_EQUAL(finished, 1);
    BOOST_REQUIRE_EQUAL(f.state.turns.size(), 1u);
    BOOST_CHECK(f.state.turns.front().agent_loop_step.empty());
    BOOST_CHECK_EQUAL(f.set->tool->count, 0);

    // Scope of the failure observer ends before the successful continuation.
    subscription.disconnect();
    f.model.inspect = {};
    f.model.calls = false;
    BOOST_CHECK(f.run(false).status == loop::RunStatus::Completed);
    BOOST_CHECK_EQUAL(f.state.turns.size(), 1u);
    BOOST_CHECK_EQUAL(f.state.turns.front().agent_loop_step.size(), 1u);
}

/** Non-standard exceptions still produce a diagnostic and one finish event. */
BOOST_AUTO_TEST_CASE(nonstandard_model_exception_is_recorded) {
    Fixture f;
    f.model.inspect = [](const State&) {
        throw 42;
    };
    int finished = 0;
    auto subscription = f.bus.subscribe<loop::RunFinished>([&](const auto&) {
        ++finished;
    });

    const auto result = f.run();
    BOOST_CHECK(result.status == loop::RunStatus::Failed);
    BOOST_CHECK_EQUAL(result.error, "unknown exception");
    BOOST_REQUIRE(f.state.loop);
    BOOST_CHECK_EQUAL(f.state.loop->error, result.error);
    BOOST_CHECK(f.state.loop->phase == model_io::LoopPhase::Ready);
    BOOST_CHECK_EQUAL(finished, 1);
    BOOST_CHECK_EQUAL(f.set->tool->count, 0);
}

/** A failed recovery must retain every returned effect and admit no new run. */
BOOST_AUTO_TEST_CASE(repeated_projection_failure_preserves_results_and_history) {
    Fixture f;
    f.model.fail_projection = true;
    BOOST_REQUIRE(f.run().status == loop::RunStatus::Failed);
    const auto saved = nlohmann::json(f.state);
    int started = 0;
    int finished = 0;
    auto start = f.bus.subscribe<loop::RunStarted>([&](const auto&) {
        ++started;
    });
    auto finish = f.bus.subscribe<loop::RunFinished>([&](const auto&) {
        ++finished;
    });

    const auto result = f.run();
    BOOST_CHECK(result.status == loop::RunStatus::Failed);
    BOOST_CHECK(result.error.find("projection failure") != std::string::npos);
    BOOST_CHECK(nlohmann::json(f.state) == saved);
    BOOST_CHECK_EQUAL(started, 0);
    BOOST_CHECK_EQUAL(finished, 0);
    BOOST_CHECK_EQUAL(f.set->tool->count, 1);
    BOOST_CHECK_EQUAL(f.model.exchanges, 1);

    f.model.fail_projection = false;
    BOOST_CHECK(f.run(false).status == loop::RunStatus::Completed);
    BOOST_CHECK_EQUAL(started, 1);
    BOOST_CHECK_EQUAL(finished, 1);
    BOOST_CHECK_EQUAL(f.set->tool->count, 1);
    BOOST_CHECK(f.state.loop->pending_results.empty());
}

/** Pruning edits the live object once per batch and is visible to the next model. */
BOOST_AUTO_TEST_CASE(state_hooks_prune_in_place_and_preserve_event_order) {
    Fixture f;
    std::vector<std::string> order;
    auto observed = f.bus.subscribe<loop::ToolResultsCommitted>([&](const auto& event) {
        BOOST_REQUIRE(event.state.turns.back().agent_loop_step.back().invoke_returns);
        order.push_back("results");
    });
    auto prune = f.bus.subscribe<loop::EditOnStepFinished>([&](const auto& event) {
        BOOST_CHECK(&event.state == &f.state);
        event.state.turns.back().agent_loop_step.clear();
        order.push_back("prune");
    });
    auto later = f.bus.subscribe<loop::EditOnStepFinished>([&](const auto& event) {
        BOOST_CHECK(event.state.turns.back().agent_loop_step.empty());
        order.push_back("edited");
    });
    f.model.inspect = [&](const State& state) {
        if (f.model.exchanges == 1) {
            BOOST_CHECK(state.turns.back().agent_loop_step.empty());
        }
    };
    auto finish_edit = f.bus.subscribe<loop::EditOnRunFinished>([&](const auto& event) {
        BOOST_CHECK(&event.state == &f.state);
        BOOST_CHECK(event.result.status == loop::RunStatus::Completed);
        event.state.extras = nlohmann::json{{"summary", "compacted"}};
        order.push_back("finish_edit");
    });
    auto finished = f.bus.subscribe<loop::RunFinished>([&](const auto& event) {
        BOOST_CHECK_EQUAL(event.state.extras->at("summary"), "compacted");
        order.push_back("finished");
    });

    const auto result = f.run();
    BOOST_CHECK(result.status == loop::RunStatus::Completed);
    BOOST_CHECK_EQUAL(result.completed_exchanges, 2u);
    BOOST_CHECK_EQUAL(f.state.loop->completed_exchanges, 2u);
    BOOST_CHECK_EQUAL(f.set->tool->count, 1);
    const std::vector<std::string> expected{
        "results", "prune", "edited", "finish_edit", "finished"};
    BOOST_CHECK(order == expected);
    BOOST_REQUIRE_EQUAL(f.state.turns.back().agent_loop_step.size(), 1u);
    // Persisted edited history can continue without replaying the pruned tool.
    f.state = nlohmann::json(f.state).get<State>();
    BOOST_CHECK(f.run(false).status == loop::RunStatus::Completed);
    BOOST_CHECK_EQUAL(f.set->tool->count, 1);
}

/** Invalid edits and exceptions restore all subscribers' edits as one unit. */
BOOST_AUTO_TEST_CASE(state_edit_rejection_preserves_committed_tool_results) {
    for (int failure = 0; failure < 8; ++failure) {
        Fixture f;
        nlohmann::json committed;
        auto observer = f.bus.subscribe<loop::ToolResultsCommitted>([&](const auto& event) {
            committed = event.state;
        });
        auto first = f.bus.subscribe<loop::EditOnStepFinished>([](const auto& event) {
            event.state.extras = nlohmann::json{{"must_rollback", true}};
        });
        auto second = f.bus.subscribe<loop::EditOnStepFinished>([&](const auto& event) {
            switch (failure) {
                case 0:
                    throw std::runtime_error("edit failed");
                case 1:
                    event.state.turns.back().agent_loop_step.back().invoke_returns.reset();
                    break;
                case 2:
                    event.state.loop.reset();
                    break;
                case 3:
                    event.state.turns.clear();
                    break;
                case 4:
                    event.state.turns.back().user_input.type = Kind::ModelResponse;
                    break;
                case 5:
                    event.state.loop->completed_exchanges = 0;
                    break;
                case 6:
                    event.state.turns.back().agent_loop_step.back()
                        .invoke_returns->front().invoke_return->query.id = "wrong-id";
                    break;
                case 7:
                    event.state.loop->phase = model_io::LoopPhase::Blocked;
                    break;
            }
        });
        const auto result = f.run();
        BOOST_CHECK(result.status == loop::RunStatus::Failed);
        BOOST_REQUIRE(f.state.loop);
        BOOST_CHECK(f.state.loop->phase == model_io::LoopPhase::Ready);
        BOOST_CHECK_EQUAL(f.set->tool->count, 1);
        committed["loop"]["status"] = "failed";
        committed["loop"]["error"] = result.error;
        BOOST_CHECK(nlohmann::json(f.state) == committed);
        first.disconnect();
        second.disconnect();
        BOOST_CHECK(f.run(false).status == loop::RunStatus::Completed);
        BOOST_CHECK_EQUAL(f.set->tool->count, 1);
    }
}

/** Stop and budget exhaustion still allow settled results to be compacted. */
BOOST_AUTO_TEST_CASE(state_hooks_run_at_stop_and_exchange_limit_boundaries) {
    for (bool cancel : {false, true}) {
        Fixture f;
        std::stop_source source;
        int edits = 0;
        auto prune = f.bus.subscribe<loop::EditOnStepFinished>([&](const auto& event) {
            ++edits;
            event.state.turns.back().agent_loop_step.clear();
            if (cancel) {
                source.request_stop();
            }
        });
        int finishes = 0;
        const auto expected = cancel ? loop::RunStatus::Cancelled : loop::RunStatus::ExchangeLimit;
        auto finish = f.bus.subscribe<loop::EditOnRunFinished>([&](const auto& event) {
            ++finishes;
            BOOST_CHECK(event.result.status == expected);
            BOOST_CHECK(event.state.turns.back().agent_loop_step.empty());
        });
        BOOST_CHECK(f.run(true, input(), 1, source.get_token()).status == expected);
        BOOST_CHECK_EQUAL(edits, 1);
        BOOST_CHECK_EQUAL(finishes, 1);
        BOOST_CHECK_EQUAL(f.set->tool->count, 1);
    }
}

/** Finish editing failures retain recovery evidence and still notify observers. */
BOOST_AUTO_TEST_CASE(finish_edit_cannot_discard_pending_recovery) {
    for (bool change_history : {false, true}) {
        Fixture f;
        f.model.fail_projection = true;
        int edits = 0;
        auto edit = f.bus.subscribe<loop::EditOnRunFinished>([&](const auto& event) {
            ++edits;
            BOOST_CHECK(event.state.loop->phase == model_io::LoopPhase::Projection);
            event.state.extras = nlohmann::json{{"must_rollback", true}};
            if (change_history) {
                event.state.turns.clear();
            } else {
                event.state.loop->pending_results.front().output.raw = "forged result";
            }
        });
        int finishes = 0;
        auto finish = f.bus.subscribe<loop::RunFinished>([&](const auto& event) {
            ++finishes;
            BOOST_CHECK(event.result.status == loop::RunStatus::Failed);
            BOOST_CHECK(event.result.error.find("EditOnRunFinished:") != std::string::npos);
        });
        const auto result = f.run();
        BOOST_CHECK(result.status == loop::RunStatus::Failed);
        BOOST_CHECK(result.error.find("projection failure") != std::string::npos);
        BOOST_CHECK_EQUAL(edits, 1);
        BOOST_CHECK_EQUAL(finishes, 1);
        BOOST_CHECK(!f.state.extras);
        BOOST_REQUIRE_EQUAL(f.state.loop->pending_results.size(), 1u);
        BOOST_CHECK_EQUAL(f.state.loop->pending_results.front().output.raw, "effect completed");
        edit.disconnect();
        finish.disconnect();
        f.model.fail_projection = false;
        BOOST_CHECK(f.run(false).status == loop::RunStatus::Completed);
        BOOST_CHECK_EQUAL(f.set->tool->count, 1);
    }
}

/** A finishing editor can annotate a failed run without interfering with recovery. */
BOOST_AUTO_TEST_CASE(finish_edit_can_annotate_failure_but_is_skipped_before_admission) {
    Fixture f;
    int edits = 0;
    auto edit = f.bus.subscribe<loop::EditOnRunFinished>([&](const auto& event) {
        ++edits;
        event.state.meta.session_id = "host-session";
    });
    BOOST_CHECK(f.run(false).status == loop::RunStatus::Failed);
    BOOST_CHECK_EQUAL(edits, 0);
    f.model.fail_projection = true;
    BOOST_CHECK(f.run().status == loop::RunStatus::Failed);
    BOOST_CHECK_EQUAL(edits, 1);
    BOOST_CHECK_EQUAL(f.state.meta.session_id, "host-session");
    BOOST_CHECK(f.state.loop->phase == model_io::LoopPhase::Projection);
}

/** A finish editor throw rolls back edits without losing the completed answer. */
BOOST_AUTO_TEST_CASE(throwing_finish_editor_rolls_back_and_notifies_once) {
    Fixture f;
    f.model.calls = false;
    nlohmann::json before;
    int edits = 0;
    auto edit = f.bus.subscribe<loop::EditOnRunFinished>([&](const auto& event) {
        ++edits;
        BOOST_CHECK(event.result.status == loop::RunStatus::Completed);
        before = event.state;
        event.state.turns.clear();
        event.state.loop.reset();
        throw std::runtime_error("final compaction failed");
    });
    int finishes = 0;
    auto observer = f.bus.subscribe<loop::RunFinished>([&](const auto& event) {
        ++finishes;
        BOOST_CHECK(event.result.status == loop::RunStatus::Failed);
        BOOST_REQUIRE_EQUAL(event.state.turns.back().agent_loop_step.size(), 1u);
    });
    const auto result = f.run();
    BOOST_CHECK(result.status == loop::RunStatus::Failed);
    BOOST_CHECK(result.error.find("EditOnRunFinished: final compaction failed") != std::string::npos);
    before["loop"]["status"] = "failed";
    before["loop"]["error"] = result.error;
    BOOST_CHECK(nlohmann::json(f.state) == before);
    BOOST_CHECK_EQUAL(edits, 1);
    BOOST_CHECK_EQUAL(finishes, 1);
}

/** Editing a skipped batch never makes its calls executable on continuation. */
BOOST_AUTO_TEST_CASE(skipped_batch_is_editable_and_readonly_observer_failure_skips_edit) {
    for (bool fail_observer : {false, true}) {
        Fixture f;
        std::stop_source stop;
        auto before = f.bus.subscribe<loop::BeforeToolBatch>([&](const auto&) {
            stop.request_stop();
        });
        auto observed = f.bus.subscribe<loop::ToolResultsCommitted>([&](const auto&) {
            if (fail_observer) {
                throw std::runtime_error("result observer failed");
            }
        });
        int edits = 0;
        auto edit = f.bus.subscribe<loop::EditOnStepFinished>([&](const auto& event) {
            ++edits;
            const auto& returned = event.state.turns.back().agent_loop_step.back()
                .invoke_returns->front().invoke_return;
            BOOST_CHECK(returned->extras->at("loop_skipped").template get<bool>());
            event.state.turns.back().agent_loop_step.clear();
        });
        const auto result = f.run(true, input(), 5, stop.get_token());
        BOOST_CHECK(result.status == (fail_observer ? loop::RunStatus::Failed : loop::RunStatus::Cancelled));
        BOOST_CHECK_EQUAL(edits, fail_observer ? 0 : 1);
        BOOST_CHECK_EQUAL(f.set->tool->count, 0);
        BOOST_CHECK(f.state.loop->phase == model_io::LoopPhase::Ready);
        BOOST_CHECK(f.run(false).status == loop::RunStatus::Completed);
        BOOST_CHECK_EQUAL(f.set->tool->count, 0);
    }
}

BOOST_AUTO_TEST_CASE(checkpoint_failure_prevents_tool_dispatch) {
    Fixture f;
    auto checkpoint = f.bus.subscribe<loop::ToolDispatchCheckpoint>([&](const auto& event) {
        BOOST_CHECK(event.state.loop->phase == model_io::LoopPhase::Tools);
        BOOST_TEST(f.set->tool->count == 0);
        throw std::runtime_error("disk unavailable");
    });
    const auto result = f.run();
    BOOST_CHECK(result.status == loop::RunStatus::Failed);
    BOOST_CHECK(f.state.loop->phase == model_io::LoopPhase::Blocked);
    BOOST_TEST(f.set->tool->count == 0);
    BOOST_CHECK_THROW(f.run(false), loop::RecoveryRequired);
}

BOOST_AUTO_TEST_CASE(results_checkpoint_preserves_recoverable_buffer_without_replay) {
    Fixture f;
    auto checkpoint = f.bus.subscribe<loop::ToolResultsCheckpoint>([&](const auto& event) {
        BOOST_CHECK(event.state.loop->phase == model_io::LoopPhase::Projection);
        BOOST_TEST(event.state.loop->pending_results.size() == 1u);
        throw std::runtime_error("disk full");
    });
    BOOST_CHECK(f.run().status == loop::RunStatus::Failed);
    BOOST_CHECK(f.state.loop->phase == model_io::LoopPhase::Projection);
    BOOST_TEST(f.set->tool->count == 1);
    checkpoint.disconnect();
    BOOST_CHECK(f.run(false).status == loop::RunStatus::Completed);
    BOOST_TEST(f.set->tool->count == 1);
}

BOOST_AUTO_TEST_CASE(step_checkpoint_sees_only_validated_edits) {
    Fixture f;
    bool saved = false;
    auto edit = f.bus.subscribe<loop::EditOnStepFinished>([](const auto& event) {
        event.state.meta.session_id = "edited";
    });
    auto checkpoint = f.bus.subscribe<loop::StepFinished>([&](const auto& event) {
        saved = true;
        BOOST_TEST(event.state.meta.session_id == "edited");
    });
    BOOST_CHECK(f.run().status == loop::RunStatus::Completed);
    BOOST_TEST(saved);
    saved = false;
    f.model.exchanges = 0;
    auto invalid = f.bus.subscribe<loop::EditOnStepFinished>([](const auto& event) {
        event.state.loop.reset();
    });
    BOOST_CHECK(f.run().status == loop::RunStatus::Failed);
    BOOST_TEST(!saved);
}

BOOST_AUTO_TEST_CASE(auto_compaction_checks_settled_latest_usage_and_final_answer_precedence) {
    for (const auto threshold : {119u, 120u, 121u}) {
        Fixture f;
        f.model.cost = model_io::TokenCost{100, 20, 80};
        const auto result = f.run(true, input(), 5, {}, threshold);
        BOOST_CHECK(result.status == (threshold < 120
            ? loop::RunStatus::AutoCompactRequired : loop::RunStatus::Completed));
        BOOST_TEST(f.set->tool->count == 1);
        BOOST_CHECK(f.state.loop->phase == model_io::LoopPhase::Ready);
        BOOST_TEST(f.state.loop->pending_results.empty());
        BOOST_CHECK(result.last_exchange_tokens == 120);
        if (threshold < 120) {
            BOOST_CHECK(result.auto_compact_reason == loop::AutoCompactReason::TokenThreshold);
            BOOST_CHECK(f.state.loop->status == model_io::LoopStatus::AutoCompactRequired);
            BOOST_TEST(nlohmann::json(f.state.loop->status) == "auto_compact_required");
            BOOST_CHECK(nlohmann::json("auto_compact_required").get<model_io::LoopStatus>()
                == model_io::LoopStatus::AutoCompactRequired);
        }
    }
    Fixture final;
    final.model.calls = false;
    final.model.cost = model_io::TokenCost{100, 20, 80};
    BOOST_CHECK(final.run(true, input(), 1, {}, 1).status == loop::RunStatus::Completed);
}

BOOST_AUTO_TEST_CASE(auto_compaction_exchange_fallback_and_cancellation_precedence) {
    Fixture absent;
    const auto result = absent.run(true, input(), 1, {}, 100);
    BOOST_CHECK(result.status == loop::RunStatus::AutoCompactRequired);
    BOOST_CHECK(result.auto_compact_reason == loop::AutoCompactReason::ExchangeLimit);
    BOOST_CHECK(!result.last_exchange_tokens);
    Fixture disabled;
    BOOST_CHECK(disabled.run(true, input(), 1).status == loop::RunStatus::ExchangeLimit);
    Fixture cancelled;
    std::stop_source stop;
    cancelled.set->tool->after_effect = [&] { stop.request_stop(); };
    BOOST_CHECK(cancelled.run(true, input(), 1, stop.get_token(), 1).status
        == loop::RunStatus::Cancelled);
    BOOST_TEST(cancelled.set->tool->count == 1);
    BOOST_TEST(cancelled.state.loop->pending_results.empty());
}

BOOST_AUTO_TEST_CASE(auto_compaction_captures_usage_before_pruning_and_finish_failure_wins) {
    Fixture pruned;
    pruned.model.cost = model_io::TokenCost{100, 20, 0};
    auto edit = pruned.bus.subscribe<loop::EditOnStepFinished>([](const auto& event) {
        event.state.turns.back().agent_loop_step.clear();
    });
    BOOST_CHECK(pruned.run(true, input(), 5, {}, 100).status == loop::RunStatus::AutoCompactRequired);
    Fixture failed;
    auto finish = failed.bus.subscribe<loop::EditOnRunFinished>([](const auto&) {
        throw std::runtime_error("finish failed");
    });
    BOOST_CHECK(failed.run(true, input(), 1, {}, 100).status == loop::RunStatus::Failed);
}

BOOST_AUTO_TEST_CASE(uncapped_invocation_and_overflow_usage) {
    Fixture f;
    auto future = asio::co_spawn(f.io, loop::run(f.model, f.registry, f.bus,
        f.io.get_executor(), f.state, true, input(), {std::nullopt, 0}), asio::use_future);
    f.io.run();
    BOOST_CHECK(future.get().status == loop::RunStatus::Completed);
    Fixture overflow;
    overflow.model.cost = model_io::TokenCost{UINT64_MAX, 1, 0};
    const auto result = overflow.run(true, input(), 1, {}, 100);
    BOOST_CHECK(!result.last_exchange_tokens);
    BOOST_CHECK(result.auto_compact_reason == loop::AutoCompactReason::ExchangeLimit);
}

BOOST_AUTO_TEST_CASE(awaited_checkpoint_keeps_io_live_and_never_dispatches_before_durability) {
    Fixture f;
    std::stop_source stop;
    bool control_ran = false;
    loop::Options options;
    options.checkpoint = [&](loop::Checkpoint boundary) -> asio::awaitable<void> {
        if (boundary != loop::Checkpoint::BeforeTools) co_return;
        BOOST_TEST(f.set->tool->count == 0);
        asio::post(f.io, [&] { control_ran = true; stop.request_stop(); });
        asio::steady_timer wait(f.io, std::chrono::milliseconds(10));
        co_await wait.async_wait(asio::use_awaitable);
        BOOST_TEST(control_ran);
        BOOST_TEST(f.set->tool->count == 0);
    };
    auto future = asio::co_spawn(f.io, loop::run(f.model, f.registry, f.bus,
        f.io.get_executor(), f.state, true, input(), options, stop.get_token()), asio::use_future);
    f.io.run();
    BOOST_CHECK(future.get().status == loop::RunStatus::Cancelled);
    BOOST_TEST(f.set->tool->count == 0);
}

BOOST_AUTO_TEST_CASE(awaited_results_failure_keeps_projection_without_replaying_tools) {
    Fixture f;
    loop::Options options;
    options.checkpoint = [&](loop::Checkpoint boundary) -> asio::awaitable<void> {
        if (boundary == loop::Checkpoint::ResultsReady) {
            asio::steady_timer wait(f.io, std::chrono::milliseconds(1));
            co_await wait.async_wait(asio::use_awaitable);
            throw std::runtime_error("database full");
        }
    };
    auto future = asio::co_spawn(f.io, loop::run(f.model, f.registry, f.bus,
        f.io.get_executor(), f.state, true, input(), options), asio::use_future);
    f.io.run();
    BOOST_CHECK(future.get().status == loop::RunStatus::Failed);
    BOOST_CHECK(f.state.loop->phase == model_io::LoopPhase::Projection);
    BOOST_TEST(f.set->tool->count == 1);
    BOOST_CHECK(f.run(false).status == loop::RunStatus::Completed);
    BOOST_TEST(f.set->tool->count == 1);
}

BOOST_AUTO_TEST_CASE(sqlite_recovery_projects_saved_results_without_reexecuting_tools) {
    const auto root = std::filesystem::temp_directory_path()
        / ("simplex_loop_sqlite_" + boost::uuids::to_string(boost::uuids::random_generator()()));
    struct Cleanup {
        std::filesystem::path path;
        ~Cleanup() { std::filesystem::remove_all(path); }
    } cleanup{root};
    std::filesystem::remove_all(root);
    Fixture first;
    first.state.meta.session_id = "recovery";
    first.model.fail_projection = true;
    const nlohmann::json metadata = {{"trace", "kept"}, {"nested", {{"simplex.additional_content", 7}}}};
    model_io::Content output;
    output.extras = metadata;
    model_io::append_content(output, {model_io::ContentType::ExternalRef,
        "data:image/png;base64,AAAA", {}, model_io::Modality::Image});
    first.set->tool->output_extras = output.extras;
    auto store = persistence::make_sqlite_store("recovery", root);
    auto checkpoint = first.bus.subscribe<loop::ToolResultsCheckpoint>([&](const auto&) {
        store->checkpoint(first.state, persistence::Boundary::ResultsReady);
    });
    BOOST_CHECK(first.run().status == loop::RunStatus::Failed);
    BOOST_TEST(first.set->tool->count == 1);
    store.reset();
    Fixture restored;
    restored.model.calls = false;
    store = persistence::make_sqlite_store("recovery", root);
    restored.state = std::move(store->load_current()->state);
    BOOST_CHECK(restored.state.loop->phase == model_io::LoopPhase::Projection);
    BOOST_REQUIRE_EQUAL(restored.state.loop->pending_results.size(), 1u);
    BOOST_CHECK(restored.state.loop->pending_results.front().output.extras == output.extras);
    BOOST_CHECK(restored.run(false).status == loop::RunStatus::Completed);
    BOOST_TEST(restored.set->tool->count == 0);
    const auto& item = restored.state.turns.front().agent_loop_step.front().invoke_returns->front();
    BOOST_REQUIRE_EQUAL(item.content.size(), 2u);
    BOOST_CHECK(*item.content[0].extras == metadata);
    BOOST_CHECK(*item.invoke_return->output.extras == metadata);
    BOOST_TEST(item.content[1].raw == "data:image/png;base64,AAAA");
    for (auto phase : {model_io::LoopPhase::Tools, model_io::LoopPhase::Blocked}) {
        restored.state.loop->phase = phase;
        store->checkpoint(restored.state, persistence::Boundary::BeforeTools);
        Fixture blocked;
        blocked.state = std::move(store->load_current()->state);
        BOOST_CHECK_THROW(blocked.run(false), loop::RecoveryRequired);
        BOOST_TEST(blocked.set->tool->count == 0);
    }
}

BOOST_AUTO_TEST_CASE(research_budget_counts_across_continue_and_resets_on_new_input) {
    Fixture f;
    f.experimental.steps = 1;
    f.model.cost = model_io::TokenCost{10, 2, 0};
    auto first = f.run(true, input(), 1);
    BOOST_CHECK(first.status == loop::RunStatus::ExchangeLimit);
    BOOST_TEST(f.set->tool->count == 1);
    auto second = f.run(false);
    BOOST_CHECK(second.status == loop::RunStatus::ExperimentalLimit);
    BOOST_TEST(loop::experimental_report(f.state)->at("steps") == 2);
    const auto count = f.model.exchanges;
    BOOST_CHECK(f.run(false).status == loop::RunStatus::ExperimentalLimit);
    BOOST_TEST(f.model.exchanges == count);
    BOOST_CHECK(f.run().status == loop::RunStatus::Completed);
    BOOST_TEST(loop::experimental_report(f.state)->at("steps") == 1);
}

BOOST_AUTO_TEST_CASE(research_token_limit_settles_tools_before_stopping_and_preempts_compact) {
    Fixture f;
    f.experimental.tokens = 11;
    f.model.cost = model_io::TokenCost{10, 2, 10};
    auto result = f.run(true, input(), 5, {}, 1);
    BOOST_CHECK(result.status == loop::RunStatus::ExperimentalLimit);
    BOOST_TEST(f.set->tool->count == 1);
    BOOST_TEST(f.state.loop->pending_results.empty());
    BOOST_TEST(loop::experimental_report(f.state)->at("tokens") == 12);
    BOOST_TEST(f.model.exchanges == 1);
}

BOOST_AUTO_TEST_CASE(research_missing_usage_fails_only_after_tool_settlement) {
    Fixture f;
    f.experimental.tokens = 100;
    auto result = f.run();
    BOOST_CHECK(result.status == loop::RunStatus::Failed);
    BOOST_TEST(result.error.find("usage unavailable") != std::string::npos);
    BOOST_TEST(f.set->tool->count == 1);
    BOOST_TEST(f.state.loop->pending_results.empty());
    const auto count = f.model.exchanges;
    BOOST_CHECK(f.run(false).status == loop::RunStatus::Failed);
    BOOST_TEST(f.model.exchanges == count);
}

BOOST_AUTO_TEST_CASE(research_accounting_serialization_compaction_and_token_types) {
    using Type = loop::ExperimentalControl::TokenType;
    for (const auto [type, expected] : std::vector<std::pair<Type, std::uint64_t>>{
            {Type::Prompt, 10}, {Type::Generated, 2}, {Type::Total, 12}, {Type::CacheHit, 7}}) {
        State state;
        loop::ExperimentalControl control{0, expected, type};
        loop::reset_experimental(state, control);
        Item response;
        response.cost = model_io::TokenCost{10, 2, 7};
        response.extras = nlohmann::json::parse(R"({"simplex.cache_hit_measured":true,"usage":{"cached":7}})");
        loop::account_experimental(state, control, response);
        BOOST_TEST(loop::experimental_boundary(state, control).empty());
        auto draft = nlohmann::json(state).get<State>();
        loop::account_experimental(draft, control, response);
        loop::retain_experimental(state, draft);
        state.turns.clear();
        BOOST_TEST(loop::experimental_report(state)->at("tokens") == expected * 2);
        BOOST_TEST(loop::experimental_boundary(state, control) == "cumulative_token_control");
    }
}

BOOST_AUTO_TEST_CASE(research_overflow_and_unreported_cache_are_errors) {
    State state;
    loop::ExperimentalControl control{0, 100};
    loop::reset_experimental(state, control);
    Item response;
    response.cost = model_io::TokenCost{std::numeric_limits<std::uint64_t>::max(), 1, 0};
    loop::account_experimental(state, control, response);
    BOOST_CHECK_THROW(loop::experimental_boundary(state, control), std::runtime_error);
    control.token_type = loop::ExperimentalControl::TokenType::CacheHit;
    loop::reset_experimental(state, control);
    response.cost = model_io::TokenCost{1, 1, 0};
    // Raw diagnostic fields can coincide with a defaulted cache count.
    response.extras = nlohmann::json::parse(R"({"usage":{"prompt_cache_hit_tokens":0}})");
    loop::account_experimental(state, control, response);
    BOOST_CHECK_THROW(loop::experimental_boundary(state, control), std::runtime_error);
}

BOOST_AUTO_TEST_CASE(research_projection_recovery_does_not_count_old_response_twice) {
    Fixture f;
    f.experimental.steps = 1;
    f.model.fail_projection = true;
    BOOST_CHECK(f.run().status == loop::RunStatus::Failed);
    BOOST_TEST(loop::experimental_report(f.state)->at("steps") == 1);
    f.state = nlohmann::json(f.state).get<State>();
    f.model.fail_projection = false;
    BOOST_CHECK(f.run(false).status == loop::RunStatus::ExperimentalLimit);
    BOOST_TEST(loop::experimental_report(f.state)->at("steps") == 2);
    BOOST_TEST(f.set->tool->count == 1);
}

BOOST_AUTO_TEST_CASE(research_cancel_preserves_accounting_for_continue) {
    Fixture f;
    f.experimental.steps = 1;
    std::stop_source stop;
    f.set->tool->after_effect = [&] { stop.request_stop(); };
    BOOST_CHECK(f.run(true, input(), 5, stop.get_token()).status == loop::RunStatus::Cancelled);
    BOOST_TEST(loop::experimental_report(f.state)->at("steps") == 1);
    BOOST_CHECK(f.run(false).status == loop::RunStatus::ExperimentalLimit);
    BOOST_TEST(loop::experimental_report(f.state)->at("steps") == 2);
}

BOOST_AUTO_TEST_CASE(research_accounting_is_not_mutable_hook_context) {
    Fixture f;
    f.experimental.steps = 1;
    auto context = f.bus.subscribe<loop::BeforeModel>([](const auto& event) {
        event.context.extras = nlohmann::json::object();
    });
    auto edit = f.bus.subscribe<loop::EditOnStepFinished>([](const auto& event) {
        event.state.extras->erase("simplex.experimental");
    });
    BOOST_CHECK(f.run().status == loop::RunStatus::Failed);
    BOOST_TEST(loop::experimental_report(f.state)->at("steps") == 1);
    BOOST_TEST(f.set->tool->count == 1);
}

BOOST_AUTO_TEST_CASE(research_rejected_input_and_changed_policy_cannot_reset_counters) {
    Fixture f;
    f.experimental.steps = 1;
    BOOST_CHECK(f.run().status == loop::RunStatus::ExperimentalLimit);
    {
        auto reject = f.bus.subscribe<loop::BeforeInput>([](const auto&) {
            throw std::runtime_error("input rejected by hook");
        });
        BOOST_CHECK(f.run().status == loop::RunStatus::Failed);
        BOOST_TEST(loop::experimental_report(f.state)->at("steps") == 2);
        reject.disconnect();
    }
    f.experimental.steps = 5;
    const auto count = f.model.exchanges;
    BOOST_CHECK(f.run(false).status == loop::RunStatus::Failed);
    BOOST_TEST(f.model.exchanges == count);
    BOOST_CHECK(f.run().status == loop::RunStatus::Completed);
    BOOST_TEST(loop::experimental_report(f.state)->at("steps") == 1);
}

BOOST_AUTO_TEST_CASE(empty_response_advances_without_synthetic_input_or_tool_events) {
    for (bool reasoning : {false, true}) {
        Fixture f;
        f.model.calls = false;
        f.model.empty_responses = 1;
        f.model.reasoning_only = reasoning;
        int committed = 0;
        int finished = 0;
        auto a = f.bus.subscribe<loop::ModelCommitted>([&](const auto&) { ++committed; });
        auto b = f.bus.subscribe<loop::RunFinished>([&](const auto&) { ++finished; });
        auto c = f.bus.subscribe<loop::BeforeToolBatch>([](const auto&) { BOOST_FAIL("unexpected tool batch"); });
        f.model.inspect = [&](const State& state) {
            if (f.model.exchanges == 1) {
                BOOST_REQUIRE_EQUAL(state.turns.size(), 1u);
                const auto& steps = state.turns.back().agent_loop_step;
                BOOST_REQUIRE_EQUAL(steps.size(), 1u);
                BOOST_CHECK(steps.back().model_response.content.empty());
                BOOST_CHECK_EQUAL(steps.back().model_response.reasoning.has_value(), reasoning);
            }
        };
        const auto result = f.run();
        BOOST_CHECK(result.status == loop::RunStatus::Completed);
        BOOST_CHECK_EQUAL(result.completed_exchanges, 2u);
        BOOST_CHECK_EQUAL(committed, 2);
        BOOST_CHECK_EQUAL(finished, 1);
        BOOST_CHECK_EQUAL(f.set->tool->count, 0);
    }
}

BOOST_AUTO_TEST_CASE(empty_response_opt_out_and_raw_content_semantics) {
    Fixture disabled;
    disabled.empty_advance = false;
    disabled.model.calls = false;
    disabled.model.empty_responses = 10;
    BOOST_CHECK(disabled.run().status == loop::RunStatus::Completed);
    BOOST_CHECK_EQUAL(disabled.model.exchanges, 1);
    for (const auto& raw : {std::string(""), std::string(" \n")}) {
        Fixture f;
        f.model.calls = false;
        f.model.answer = raw;
        auto result = f.run(true, input(), 2);
        BOOST_CHECK(result.status == (raw.empty()
            ? loop::RunStatus::ExchangeLimit : loop::RunStatus::Completed));
        BOOST_CHECK_EQUAL(result.completed_exchanges, raw.empty() ? 2u : 1u);
    }
}

BOOST_AUTO_TEST_CASE(empty_response_obeys_stop_compact_and_experimental_boundaries) {
    Fixture cancelled;
    cancelled.model.calls = false;
    cancelled.model.empty_responses = 10;
    std::stop_source stop;
    auto subscription = cancelled.bus.subscribe<loop::ModelCommitted>(
        [&](const auto&) { stop.request_stop(); });
    BOOST_CHECK(cancelled.run(true, input(), 5, stop.get_token()).status == loop::RunStatus::Cancelled);
    BOOST_CHECK_EQUAL(cancelled.model.exchanges, 1);

    Fixture cap;
    cap.model.calls = false;
    cap.model.empty_responses = 10;
    auto limit = cap.run(true, input(), 2, {}, 100);
    BOOST_CHECK(limit.status == loop::RunStatus::AutoCompactRequired);
    BOOST_CHECK_EQUAL(limit.completed_exchanges, 2u);

    Fixture tokens;
    tokens.model.calls = false;
    tokens.model.empty_responses = 10;
    tokens.model.cost = model_io::TokenCost{};
    tokens.model.cost->prompt = 101;
    BOOST_CHECK(tokens.run(true, input(), 5, {}, 100).status == loop::RunStatus::AutoCompactRequired);
    BOOST_CHECK_EQUAL(tokens.model.exchanges, 1);

    Fixture experiment;
    experiment.model.calls = false;
    experiment.model.empty_responses = 10;
    experiment.experimental.steps = 1;
    BOOST_CHECK(experiment.run().status == loop::RunStatus::ExperimentalLimit);
    BOOST_CHECK_EQUAL(experiment.model.exchanges, 2);
}

BOOST_AUTO_TEST_CASE(nontext_answer_completes_and_empty_tool_response_still_dispatches) {
    Fixture nontext;
    nontext.model.calls = false;
    nontext.model.answer_type = model_io::ContentType::ExternalRef;
    nontext.model.answer = "https://example.invalid/image.png";
    BOOST_CHECK(nontext.run().status == loop::RunStatus::Completed);
    BOOST_CHECK_EQUAL(nontext.model.exchanges, 1);

    Fixture tool;
    tool.model.empty_responses = 1;
    auto result = tool.run();
    BOOST_CHECK(result.status == loop::RunStatus::Completed);
    BOOST_CHECK_EQUAL(result.completed_exchanges, 2u);
    BOOST_CHECK_EQUAL(tool.set->tool->count, 1);

    Fixture budget;
    budget.model.calls = false;
    budget.model.empty_responses = 10;
    budget.model.cost = model_io::TokenCost{10, 2, 0};
    budget.experimental.tokens = 15;
    BOOST_CHECK(budget.run().status == loop::RunStatus::ExperimentalLimit);
    BOOST_CHECK_EQUAL(budget.model.exchanges, 2);
}
