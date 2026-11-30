#define BOOST_TEST_MODULE WindowsTerminal
#include <windows.h>
#include <boost/scope/scope_exit.hpp>
#include <boost/test/unit_test.hpp>
#include "harness.hpp"
#include "process_io/terminal_io.hpp"

using namespace process_io;
namespace {
struct TerminalHost : Harness {
    TerminalHost() { environment = std::make_unique<TerminalIo>(strand); }
    void spawn(std::vector<std::string> arguments, bool invalid_directory = false) {
        process::LaunchSpec spec;
        spec.executable = PROCESS_IO_CHILD;
        spec.arguments = std::move(arguments);
        spec.tty = true;
        if (invalid_directory) spec.working_directory = PROCESS_IO_CHILD; // A file, never a directory.
        auto attachment = environment->prepare_attachment();
        child = std::make_unique<subprocess::Child>(spec, strand, attachment);
    }
};

asio::awaitable<void> marker(Harness& host, std::string_view text) {
    auto deadline = std::chrono::steady_clock::now() + 5s;
    while (host.environment->snapshot().terminal_output->bytes.find(text) == std::string_view::npos) {
        if (std::chrono::steady_clock::now() >= deadline)
            throw std::runtime_error("missing terminal output: " + std::string(text));
        co_await host.pause();
    }
}

DWORD handle_count() {
    DWORD count{};
    BOOST_REQUIRE(GetProcessHandleCount(GetCurrentProcess(), &count));
    return count;
}
}

BOOST_AUTO_TEST_CASE(interactive_console_reports_resize_merged_output_and_input_capabilities) {
    TerminalHost host;
    host.spawn({"interact"});
    host.run([](Harness& h) -> asio::awaitable<void> {
        auto& io = *h.environment;
        auto caps = io.capabilities();
        BOOST_CHECK(caps.topology == OutputTopology::Terminal && caps.is_terminal && caps.can_resize);
        BOOST_CHECK(caps.input_end == InputEndMode::Unsupported);
        co_await io.start();
        co_await marker(h, "ready-80x24");
        BOOST_CHECK((co_await io.request_input_end()) == InputResult::Unsupported);
        BOOST_CHECK(!io.snapshot().input_end_requested && io.snapshot().accepting_input);
        bool rejected = false;
        try { co_await io.resize(32768, 1); } catch (const std::invalid_argument&) { rejected = true; }
        BOOST_CHECK(rejected);
        BOOST_CHECK((co_await io.resize(101, 37)) == ResizeResult::Applied);
        BOOST_CHECK((co_await io.enqueue_input("猫\r")) == InputResult::Accepted);
        BOOST_CHECK_EQUAL(co_await h.wait_exit(), 17);
        BOOST_REQUIRE(co_await io.drain_until(std::chrono::steady_clock::now() + 5s));
        auto result = io.snapshot();
        BOOST_REQUIRE(result.terminal_output);
        BOOST_CHECK(!result.standard_output && !result.standard_error);
        BOOST_CHECK(result.terminal_output->end == StreamEnd::Eof && !result.terminal_output->truncated);
        BOOST_CHECK(result.terminal_output->bytes.find("reply-猫") != std::string_view::npos);
        BOOST_CHECK(result.terminal_output->bytes.find("stderr-101x37") != std::string_view::npos);
    });
}

BOOST_AUTO_TEST_CASE(last_attached_client_can_finish_after_direct_child_and_input_cancel) {
    auto name = "Local\\simplex-conpty-" + std::to_string(GetCurrentProcessId());
    auto release = CreateEventA(nullptr, TRUE, FALSE, name.c_str());
    BOOST_REQUIRE(release);
    boost::scope::scope_exit close([&] { CloseHandle(release); });
    TerminalHost host;
    host.spawn({"descendant", name});
    host.run([&](Harness& h) -> asio::awaitable<void> {
        auto& io = *h.environment;
        co_await io.start();
        BOOST_CHECK_EQUAL(co_await h.wait_exit(), 0);
        co_await marker(h, "descendant-ready");
        co_await io.cancel_input();
        BOOST_CHECK((co_await io.enqueue_input("x")) == InputResult::Closed);
        BOOST_CHECK(!io.snapshot().output_complete);
        BOOST_REQUIRE(SetEvent(release));
        BOOST_REQUIRE(co_await io.drain_until(std::chrono::steady_clock::now() + 5s));
        co_await marker(h, "late-output");
        BOOST_CHECK(io.snapshot().terminal_output->end == StreamEnd::Eof);
    });
}

BOOST_AUTO_TEST_CASE(live_console_shutdown_joins_pumps_under_input_pressure) {
    TerminalHost host;
    host.spawn({"interact"});
    host.run([](Harness& h) -> asio::awaitable<void> {
        auto& io = *h.environment;
        co_await io.start();
        co_await marker(h, "ready-80x24");
        BOOST_CHECK((co_await io.enqueue_input(std::string(1024 * 1024, 'x'))) == InputResult::Accepted);
        co_await h.pause();
        const auto start = std::chrono::steady_clock::now();
        co_await io.cancel_input();
        boost::system::error_code ec;
        h.child->terminate(ec);
        BOOST_CHECK(!ec);
        co_await io.cancel_and_join();
        co_await io.cancel_and_join();
        BOOST_CHECK(io.snapshot().joined && !io.snapshot().failure);
        BOOST_CHECK(std::chrono::steady_clock::now() - start < 5s);
    });
}

BOOST_AUTO_TEST_CASE(normal_exit_and_failed_launch_release_host_handles) {
    auto exercise = [] {
        TerminalHost ok;
        ok.spawn({"probe"});
        ok.run([](Harness& h) -> asio::awaitable<void> {
            co_await h.environment->start();
            BOOST_CHECK_EQUAL(co_await h.wait_exit(), 0);
            BOOST_REQUIRE(co_await h.environment->drain_until(std::chrono::steady_clock::now() + 5s));
        });
        TerminalHost failed;
        BOOST_CHECK_THROW(failed.spawn({"probe"}, true), subprocess::ProcessException);
        failed.run([](Harness& h) -> asio::awaitable<void> {
            co_await h.environment->cancel_and_join();
            BOOST_CHECK(h.environment->snapshot().joined);
        });
    };
    exercise(); // Initialize thread pools and process-wide Asio services first.
    const auto before = handle_count();
    for (int i = 0; i < 6; ++i) exercise();
    BOOST_CHECK_LE(handle_count(), before);
}
