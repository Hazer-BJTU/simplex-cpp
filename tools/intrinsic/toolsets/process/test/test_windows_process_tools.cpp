#define BOOST_TEST_MODULE WindowsProcessTools
#include <boost/test/unit_test.hpp>
#include <boost/asio/co_spawn.hpp>
#include <boost/asio/io_context.hpp>
#include <boost/asio/use_future.hpp>
#include "tools/intrinsic/process/command_policy.hpp"
#include "tools/intrinsic/process/toolset.hpp"
#include "tools/invoke_exception.hpp"
#include "tools/security_check.hpp"

namespace asio = boost::asio;
using namespace tools::intrinsic;

BOOST_AUTO_TEST_CASE(system_powershell_runs_only_after_confirmation) {
    CommandPolicy permissive({{"mode", "permissive"}, {"readonly_rules", {"pwd"}}, {"trusted_rules", {"echo ok"}}});
    BOOST_CHECK(permissive.classify("pwd") == CommandPolicy::Decision::Confirm);
    BOOST_CHECK(permissive.classify("echo ok") == CommandPolicy::Decision::Confirm);
    asio::io_context io;
    eventbus::AsyncEventBus bus;
    auto store = std::make_shared<ProcessSessionStore>(io.get_executor());
    ProcessToolSet set(store, &bus);
    int requests = 0;
    auto answer = bus.subscribe<tools::InvokeConfirmEvent>(
        [&](tools::InvokeConfirmEvent event) -> asio::awaitable<tools::InvokeConfirmEvent> {
            event.decision = ++requests == 1 ? tools::ConfirmDecision::Denied : tools::ConfirmDecision::Approved;
            co_return event;
        });
    auto done = asio::co_spawn(io, [&]() -> asio::awaitable<void> {
        std::exception_ptr failure;
        try {
            for (int attempt = 1; attempt <= 2; ++attempt) {
                model_io::InvokeQuery query;
                query.name = "run_command";
                query.id = "shell-" + std::to_string(attempt);
                query.arguments = {{"command", "$v = 6 * 7\n[Console]::Write(\"$($PSVersionTable.PSEdition):${v}:$([int][char]'猫')\")"},
                                   {"expected_runtime_milliseconds", 10000}};
                auto tool = set.prepare(query);
                BOOST_CHECK(query.security == model_io::InvokeSecurity::RequireConfirm);
                BOOST_CHECK(query.type == model_io::InvokeType::SerialWrite);
                const auto result = co_await set.execute(std::move(tool), query);
                BOOST_CHECK_EQUAL(requests, attempt);
                if (attempt == 1) BOOST_CHECK(tools::is_error(result));
                else {
                    BOOST_CHECK_MESSAGE(!tools::is_error(result), result.output.raw);
                    BOOST_CHECK_MESSAGE(result.output.raw.find("Desktop:42:29483") != std::string::npos, result.output.raw);
                }
            }
        } catch (...) { failure = std::current_exception(); }
        co_await store->shutdown();
        if (failure) std::rethrow_exception(failure);
    }, asio::use_future);
    io.run();
    done.get();
}
