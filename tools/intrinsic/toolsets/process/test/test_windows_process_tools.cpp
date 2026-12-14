#define BOOST_TEST_MODULE WindowsProcessTools
#include <boost/test/unit_test.hpp>
#include <boost/asio/co_spawn.hpp>
#include <boost/asio/io_context.hpp>
#include <boost/asio/use_future.hpp>
#include "tools/intrinsic/process/command_policy.hpp"
#include "tools/intrinsic/process/toolset.hpp"
#include "tools/invoke_exception.hpp"
#include "result_text.hpp"
#include <boost/filesystem/operations.hpp>
#include "tools/security_check.hpp"
#include <cstdlib>
#include <utility>

namespace asio = boost::asio;
using namespace tools::intrinsic;

namespace {
struct ToolHost {
    asio::io_context io;
    eventbus::AsyncEventBus bus;
    std::shared_ptr<ProcessSessionStore> store = std::make_shared<ProcessSessionStore>(io.get_executor());
    ProcessToolSet set{store, &bus};
    tools::ConfirmDecision decision = tools::ConfirmDecision::Approved;
    int requests = 0;
    eventbus::AsyncEventBus::ScopedSubscription answer = bus.subscribe<tools::InvokeConfirmEvent>(
        [this](tools::InvokeConfirmEvent event) -> asio::awaitable<tools::InvokeConfirmEvent> {
            ++requests;
            event.decision = decision;
            co_return event;
        });

    auto invoke(std::string name, nlohmann::json arguments) {
        model_io::InvokeQuery query;
        query.name = std::move(name);
        query.id = query.name + "-" + std::to_string(requests);
        query.arguments = std::move(arguments);
        tools::ToolSet::ToolHandle tool;
        try {
            tool = set.prepare(query);
        } catch (const tools::InvokeException& failure) {
            return failure.to_invoke_return(query);
        }
        if (query.name == "run_command" || query.name == "spawn_process") {
            BOOST_CHECK(query.security == model_io::InvokeSecurity::RequireConfirm);
            BOOST_CHECK(query.type == model_io::InvokeType::SerialWrite);
        }
        io.restart();
        auto done = asio::co_spawn(io, set.execute(std::move(tool), query), asio::use_future);
        // A detached command may still own work. Return when the tool returns;
        // the fixture shuts down remaining sessions independently.
        while (done.wait_for(std::chrono::seconds(0)) != std::future_status::ready) io.run_one();
        return done.get();
    }

    auto run_command(std::string command, nlohmann::json options = nlohmann::json::object()) {
        options["command"] = std::move(command);
        options["expected_runtime_milliseconds"] = 10000;
        return invoke("run_command", std::move(options));
    }

    ~ToolHost() {
        io.restart();
        auto done = asio::co_spawn(io, store->shutdown(), asio::use_future);
        io.run();
        done.get();
    }
};
} // namespace

BOOST_FIXTURE_TEST_CASE(terminal_consumes_only_accepted_input_after_rejected_term_and_unsupported_eof, ToolHost) {
    const auto spawn = invoke("spawn_process", {{"executable", WINDOWS_TERMINAL_CHILD}, {"arguments", {"interact"}},
        {"tty", true}, {"expected_runtime_milliseconds", 0}, {"auto_release", false}});
    BOOST_REQUIRE_MESSAGE(!tools::is_error(spawn), spawn.output.raw);
    BOOST_CHECK_EQUAL(requests, 1);
    const process_test::ResultText started(spawn.output.raw);
    BOOST_CHECK_EQUAL(started.field("tty"), "true");
    const auto id = started.field("session_id");
    const auto rejected = invoke("send_process", {{"session_id", id}, {"input", "review\r"}, {"signal", "term"}});
    BOOST_CHECK(tools::error_stage(rejected) == tools::InvokeException::Stage::ArgumentParse);
    const auto end = invoke("send_process", {{"session_id", id}, {"end_input", true}});
    BOOST_REQUIRE_MESSAGE(!tools::is_error(end), end.output.raw);
    BOOST_CHECK_EQUAL(process_test::ResultText(end.output.raw).field("end_input_admission"), "unsupported");
    const auto send = invoke("send_process", {{"session_id", id}, {"input", "hello\r"}});
    BOOST_REQUIRE_MESSAGE(!tools::is_error(send), send.output.raw);
    BOOST_CHECK_EQUAL(process_test::ResultText(send.output.raw).field("input_admission"), "accepted");
    const auto poll = invoke("poll_process", {{"session_ids", {id}}, {"wait_timeout_milliseconds", 5000},
        {"include_output", false}});
    BOOST_REQUIRE_MESSAGE(!tools::is_error(poll), poll.output.raw);
    const process_test::ResultText result(poll.output.raw);
    BOOST_CHECK_EQUAL(result.field("exit_code"), "17");
    BOOST_CHECK_EQUAL(result.field("input_end_requested"), "false");
    BOOST_CHECK_EQUAL(result.field("output_complete"), "true");
    const auto read = invoke("read_process", {{"session_id", id}, {"full", true}, {"release", true}});
    BOOST_REQUIRE_MESSAGE(!tools::is_error(read), read.output.raw);
    const auto text = process_test::ResultText(read.output.raw).block("output");
    BOOST_CHECK_MESSAGE(text.find("reply-review") == std::string::npos, text);
    for (auto marker : {"ready-80x24", "reply-hello", "stderr-80x24"})
        BOOST_CHECK_MESSAGE(text.find(marker) != std::string::npos, text);
}

BOOST_FIXTURE_TEST_CASE(rejected_term_does_not_close_pipe_input, ToolHost) {
    const auto spawn = invoke("run_command", {{"command", "$input | ForEach-Object { Write-Output $_ }"},
        {"expected_runtime_milliseconds", 0}});
    BOOST_REQUIRE_MESSAGE(!tools::is_error(spawn), spawn.output.raw);
    const auto id = process_test::ResultText(spawn.output.raw).field("session_id");
    const auto rejected = invoke("send_process", {{"session_id", id}, {"end_input", true}, {"signal", "term"}});
    BOOST_CHECK(tools::error_stage(rejected) == tools::InvokeException::Stage::ArgumentParse);
    const auto send = invoke("send_process", {{"session_id", id}, {"input", "still open\r\n"}, {"end_input", true}});
    BOOST_REQUIRE_MESSAGE(!tools::is_error(send), send.output.raw);
    const process_test::ResultText admissions(send.output.raw);
    BOOST_CHECK_EQUAL(admissions.field("input_admission"), "accepted");
    BOOST_CHECK_EQUAL(admissions.field("end_input_admission"), "accepted");
    const auto poll = invoke("poll_process", {{"session_ids", {id}}, {"wait_timeout_milliseconds", 10000}});
    BOOST_REQUIRE_MESSAGE(!tools::is_error(poll), poll.output.raw);
    BOOST_CHECK_EQUAL(process_test::ResultText(poll.output.raw).block("output"), "still open\r\n");
}

BOOST_FIXTURE_TEST_CASE(selected_powershell_runs_only_after_confirmation, ToolHost) {
    CommandPolicy permissive({{"mode", "permissive"}, {"readonly_rules", {"pwd"}}, {"trusted_rules", {"echo ok"}}});
    BOOST_CHECK(permissive.classify("pwd") == CommandPolicy::Decision::Confirm);
    BOOST_CHECK(permissive.classify("echo ok") == CommandPolicy::Decision::Confirm);
    const auto catalogue = set.get_tools();
    BOOST_REQUIRE_EQUAL(catalogue.size(), 5u);
    BOOST_REQUIRE_EQUAL(catalogue[1].name, "run_command");
    const auto& description = catalogue[1].description;
    const bool legacy = description.find("Windows PowerShell 5.1") != std::string::npos;
    for (const char* key : {"shell", "executable", "windows_shell"}) {
        BOOST_CHECK(!catalogue[1].argument_schema.at("properties").contains(key));
        const auto result = run_command("Write-Output ok", {{key, "pwsh"}});
        BOOST_CHECK(tools::error_stage(result) == tools::InvokeException::Stage::ArgumentParse);
    }
    BOOST_CHECK_EQUAL(requests, 0);
    decision = tools::ConfirmDecision::Denied;
    BOOST_CHECK(tools::is_error(run_command("Write-Output ok")));
    BOOST_CHECK_EQUAL(requests, 1);
    decision = tools::ConfirmDecision::Approved;
    const auto result = run_command("using namespace System.Text\nparam($v = 42)\n"
        "[Console]::Write(\"$($PSVersionTable.PSEdition):${v}:猫:$($PSVersionTable.PSVersion)\")");
    BOOST_REQUIRE_MESSAGE(!tools::is_error(result), result.output.raw);
    BOOST_CHECK_EQUAL(requests, 2);
    const auto output = process_test::ResultText(result.output.raw).block("output");
    BOOST_REQUIRE_MESSAGE(output.starts_with(legacy ? "Desktop:42:猫:5.1." : "Core:42:猫:7."), output);
    const auto version = legacy ? "5.1" : output.substr(output.rfind(':') + 1);
    BOOST_CHECK_MESSAGE(description.find("PowerShell " + version) != std::string::npos, description);
    if (const auto expected = std::getenv("SIMPLEX_TEST_POWERSHELL_VERSION")) {
        BOOST_CHECK_EQUAL(version, expected);
    }
    if (!legacy) {
        const auto chain = run_command("Write-Output left && Write-Output right || Write-Output failed");
        BOOST_CHECK_EQUAL(process_test::ResultText(chain.output.raw).block("output"), "left\r\nright\r\n");
    }
}

BOOST_FIXTURE_TEST_CASE(selected_shell_supports_terminal_capture, ToolHost) {
    const auto result = run_command("[Console]::WriteLine('terminal-ok'); exit 23", {{"tty", true}});
    BOOST_REQUIRE_MESSAGE(!tools::is_error(result), result.output.raw);
    const process_test::ResultText report(result.output.raw);
    BOOST_CHECK_EQUAL(report.field("tty"), "true");
    BOOST_CHECK_EQUAL(report.field("exit_code"), "23");
    BOOST_CHECK_MESSAGE(report.block("output").find("terminal-ok") != std::string::npos, result.output.raw);
}

BOOST_FIXTURE_TEST_CASE(success_and_error_records_are_text_on_their_own_streams, ToolHost) {
    const auto ok = run_command("Write-Progress -Activity sample -Status running\nWrite-Output ok");
    BOOST_REQUIRE_MESSAGE(!tools::is_error(ok), ok.output.raw);
    BOOST_CHECK_EQUAL(process_test::ResultText(ok.output.raw).block("output"), "ok\r\n");

    const auto error = run_command("Write-Error ('sample diagnostic ' + [char]0x732B)");
    const process_test::ResultText report(error.output.raw);
    BOOST_CHECK_EQUAL(report.field("exit_code"), "1");
    const auto output = report.block("output");
    BOOST_CHECK(output.starts_with("[stderr]\n"));
    BOOST_CHECK(output.find("sample diagnostic 猫") != std::string::npos);
    BOOST_CHECK(output.find("CLIXML") == std::string::npos);
    BOOST_CHECK(output.find("<Objs") == std::string::npos);
}

BOOST_FIXTURE_TEST_CASE(unused_function_input_does_not_hold_run_command_open, ToolHost) {
    const auto result = run_command("function Use-Lines { $input }; Write-Output done");
    BOOST_REQUIRE_MESSAGE(!tools::is_error(result), result.output.raw);
    const process_test::ResultText report(result.output.raw);
    BOOST_REQUIRE_EQUAL(report.field("finished"), "true");
    BOOST_CHECK_EQUAL(report.field("exit_code"), "0");
    BOOST_CHECK_EQUAL(report.block("output"), "done\r\n");
}

BOOST_FIXTURE_TEST_CASE(launch_errors_keep_only_caller_supplied_paths_in_model_text, ToolHost) {
    auto missing = std::filesystem::temp_directory_path() /
        boost::filesystem::unique_path("simplex-%%%%-%%%%-%%%%").native() / u8"不存在";
    const auto path = missing.u8string();
    const auto result = run_command("Write-Output ok",
        {{"working_directory", std::string(path.begin(), path.end())}});
    BOOST_REQUIRE(tools::is_error(result));
    const auto& raw = result.output.raw;
    BOOST_CHECK_EQUAL(nlohmann::json::parse(nlohmann::json(raw).dump()).get<std::string>(), raw);
    BOOST_CHECK(raw.find("while spawning the process") != std::string::npos);
    BOOST_CHECK(raw.find("invalid working directory") != std::string::npos);
    BOOST_CHECK(raw.find(std::string(path.begin(), path.end())) != std::string::npos);
    BOOST_CHECK(raw.find("Win32 error 267") != std::string::npos);
    BOOST_CHECK(raw.find("executable ") == std::string::npos);
    BOOST_CHECK(raw.find("pwsh.exe") == std::string::npos);
    BOOST_CHECK(raw.find("powershell.exe") == std::string::npos);

    const auto spawn = invoke("spawn_process", {{"executable", WINDOWS_TERMINAL_CHILD},
        {"working_directory", std::string(path.begin(), path.end())}});
    BOOST_REQUIRE(tools::is_error(spawn));
    BOOST_CHECK(spawn.output.raw.find(WINDOWS_TERMINAL_CHILD) != std::string::npos);
    BOOST_CHECK(spawn.output.raw.find("Win32 error 267") != std::string::npos);
}

BOOST_FIXTURE_TEST_CASE(top_level_script_preserves_control_flow_and_exit_status, ToolHost) {
    auto result = run_command("begin {Write-Output 'begin'} end {Write-Output 'end'; exit 17}");
    const process_test::ResultText blocks(result.output.raw);
    BOOST_CHECK_EQUAL(blocks.block("output"), "begin\r\nend\r\n");
    BOOST_CHECK_EQUAL(blocks.field("exit_code"), "17");
    result = run_command("Write-Error 'previous error'; Write-Output ok");
    BOOST_CHECK_EQUAL(process_test::ResultText(result.output.raw).field("exit_code"), "0");
    result = run_command("Write-Error 'last error'; return");
    BOOST_CHECK_EQUAL(process_test::ResultText(result.output.raw).field("exit_code"), "1");
}

BOOST_FIXTURE_TEST_CASE(explicit_exit_takes_precedence_after_native_failure, ToolHost) {
    const std::string failure = R"(& "$env:SystemRoot\System32\cmd.exe" /d /c exit 2)";
    const std::pair<const char*, const char*> cases[] = {
        {"", "1"}, {"\nexit $LASTEXITCODE", "2"}, {"\nexit 0", "0"}, {"\nexit 37", "37"},
    };
    for (const auto& [suffix, expected] : cases) {
        BOOST_TEST_CONTEXT(failure + suffix) {
            const auto result = run_command(failure + suffix);
            BOOST_REQUIRE_MESSAGE(!tools::is_error(result), result.output.raw);
            const process_test::ResultText report(result.output.raw);
            BOOST_CHECK_EQUAL(report.field("exit_code"), expected);
            BOOST_CHECK(report.block("output").empty());
        }
    }
}

BOOST_FIXTURE_TEST_CASE(terminating_errors_report_the_diagnostic_and_respect_host_exit, ToolHost) {
    const std::pair<const char*, const char*> cases[] = {{"", "1"}, {"$Host.SetShouldExit(29); ", "29"}};
    for (const auto& [prefix, expected] : cases) {
        const auto result = run_command(std::string(prefix) + "throw 'terminating diagnostic'");
        BOOST_REQUIRE_MESSAGE(!tools::is_error(result), result.output.raw);
        const process_test::ResultText report(result.output.raw);
        BOOST_CHECK_EQUAL(report.field("exit_code"), expected);
        BOOST_CHECK_EQUAL(report.block("output"), "[stderr]\nterminating diagnostic\r\n");
    }
}

BOOST_FIXTURE_TEST_CASE(encoded_script_limit_uses_the_quoted_command_line, ToolHost) {
    // Measure the actual command line inside the child, independently of the
    // launcher's quoting code. Replace the probe's Base64 payload and keep NUL.
    const std::string probe = "[Console]::Write([Environment]::CommandLine.Length)";
    auto result = run_command(probe);
    BOOST_REQUIRE_MESSAGE(!tools::is_error(result), result.output.raw);
    const auto measured = std::stoul(process_test::ResultText(result.output.raw).block("output"));
    const auto fixed = measured + 1 - ((probe.size() * sizeof(wchar_t) + 2) / 3) * 4;
    BOOST_REQUIRE(fixed < 32767);
    const auto max_units = ((32767 - fixed) / 4) * 3 / sizeof(wchar_t);
    std::string script = "exit 23 #";
    script.resize(max_units, 'x');
    result = run_command(script);
    BOOST_REQUIRE_MESSAGE(!tools::is_error(result), result.output.raw.substr(0, 300));
    BOOST_CHECK_EQUAL(process_test::ResultText(result.output.raw).field("exit_code"), "23");
    result = run_command(script + "x");
    BOOST_REQUIRE(tools::is_error(result));
    BOOST_CHECK(result.output.raw.find("PowerShell script too long") != std::string::npos);
    result = run_command("#" + std::string(13000, 'x'));
    BOOST_REQUIRE(tools::is_error(result));
    BOOST_CHECK_MESSAGE(result.output.raw.find("PowerShell script too long") != std::string::npos, result.output.raw.substr(0, 300));
    BOOST_CHECK_NO_THROW((void)nlohmann::json(result.output.raw).dump());
}
