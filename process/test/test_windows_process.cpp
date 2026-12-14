#define BOOST_TEST_MODULE WindowsProcess
#include <boost/test/unit_test.hpp>
#include "scenario.hpp"
#include "subprocess/platform.hpp"
#include <boost/filesystem/operations.hpp>
#include <boost/scope/scope_exit.hpp>
#include <fstream>
#include <windows.h>

namespace fs = std::filesystem;
namespace asio = boost::asio;
using namespace std::chrono_literals;

namespace {
const fs::path fixture_executable(u8"" WINDOWS_PROCESS_CHILD);
std::string utf8(const fs::path& path) {
    const auto s = path.u8string();
    return {s.begin(), s.end()};
}

struct Scratch {
    fs::path root;
    Scratch() {
        do {
            root = fs::temp_directory_path() / fs::path(u8"simplex pipe \U0001f408 ");
            root += boost::filesystem::unique_path("%%%%-%%%%-%%%%").native();
        } while (!fs::create_directory(root));
        fs::copy_file(fixture_executable, root / "probe app.exe");
    }
    ~Scratch() { std::error_code ignored; fs::remove_all(root, ignored); }

    process::LaunchSpec spec(std::string mode) const {
        process::LaunchSpec s;
        s.executable = utf8(root / "probe app.exe");
        s.arguments = {std::move(mode)};
        s.working_directory = utf8(root);
        s.initial_wait_timeout_milliseconds = 5000;
        return s;
    }
};
} // namespace

BOOST_FIXTURE_TEST_CASE(unicode_lookup_literal_argv_cwd_environment_and_exit, Scratch) {
    const auto size = GetEnvironmentVariableW(L"SIMPLEX_PIPE_PARENT", nullptr, 0);
    std::wstring previous(size, L'\0');
    if (size) previous.resize(GetEnvironmentVariableW(L"SIMPLEX_PIPE_PARENT", previous.data(), size));
    BOOST_REQUIRE(SetEnvironmentVariableW(L"SIMPLEX_PIPE_PARENT", L"inherited"));
    boost::scope::scope_exit restore([&] { SetEnvironmentVariableW(L"SIMPLEX_PIPE_PARENT", size ? previous.c_str() : nullptr); });
    auto s = spec("inspect");
    s.executable = "probe app";
    const std::vector<std::string> arguments{"-d", "Ubuntu", "--exec", "/bin/bash", "-c", R"(printf '%s\n' "$item")",
                                              "", "a b", "a\tb", "x\"y", "a \\\\", R"(a\\\"b)", "x\\", "&literal",
                                              utf8(fs::path(u8"\U0001f408"))};
    s.arguments.insert(s.arguments.end(), arguments.begin(), arguments.end());
    const auto search = "\"" + utf8(root) + "\"";
    s.environment = {"Path=" + search, "Simplex_Pipe_Item=old", "SIMPLEX_PIPE_ITEM=" + arguments.back() + "=end"};
    for (bool inherit : {true, false}) {
        s.inherit_environment = inherit;
        const auto scenario = process_test::run_scenario(s);
        BOOST_REQUIRE(scenario.finished_on_time);
        BOOST_CHECK_EQUAL(scenario.handle->status().exit_code.value(), 259);
        BOOST_CHECK_EQUAL(scenario.handle->standard_error(), "diagnostic");
        auto report = nlohmann::json::parse(scenario.handle->standard_output());
        BOOST_CHECK(report.at("arguments") == arguments);
        // wsl.exe interprets its options from the raw command line before the guest sees argv.
        const auto line = report.at("command_line").get<std::string>();
        BOOST_CHECK_MESSAGE(line.find(" -d Ubuntu --exec /bin/bash -c ") != std::string::npos, line);
        BOOST_CHECK(report.at("SIMPLEX_PIPE_PARENT") == (inherit ? nlohmann::json("inherited") : nlohmann::json(nullptr)));
        BOOST_CHECK(report.at("SIMPLEX_PIPE_ITEM") == arguments.back() + "=end");
        BOOST_CHECK(report.at("PATH") == search);
        BOOST_CHECK(report.at("cwd") == utf8(root));
    }
}

BOOST_FIXTURE_TEST_CASE(explicit_relative_executable_and_limited_handle_inheritance, Scratch) {
    SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
    const auto event = CreateEventW(&attributes, TRUE, FALSE, nullptr);
    BOOST_REQUIRE(event);
    boost::scope::scope_exit close([&] { CloseHandle(event); });
    auto s = spec("check-handle");
    const auto original = fs::current_path();
    fs::current_path(root);
    boost::scope::scope_exit restore([&] { fs::current_path(original); });
    s.executable = ".\\probe app.exe";
    fs::create_directory(root / "child cwd");
    s.working_directory = utf8(root / "child cwd");
    s.arguments.push_back(std::to_string(reinterpret_cast<std::uintptr_t>(event)));
    for (bool tty : {false, true}) {
        s.tty = tty;
        auto result = process_test::run_scenario(s);
        BOOST_REQUIRE_EQUAL(result.handle->status().exit_code.value(), 0);
        BOOST_CHECK_EQUAL(WaitForSingleObject(event, 0), WAIT_TIMEOUT);
    }
}

BOOST_FIXTURE_TEST_CASE(missing_child_path_falls_back_only_for_lookup, Scratch) {
    auto s = spec("inspect");
    s.inherit_environment = false;
    s.executable = utf8(fixture_executable.filename());
    const auto bin = fixture_executable.parent_path().wstring();
    const DWORD size = GetEnvironmentVariableW(L"PATH", nullptr, 0);
    std::wstring old(size, L'\0');
    if (size) old.resize(GetEnvironmentVariableW(L"PATH", old.data(), size));
    BOOST_REQUIRE(SetEnvironmentVariableW(L"PATH", bin.c_str()));
    boost::scope::scope_exit restore([&] { SetEnvironmentVariableW(L"PATH", size ? old.c_str() : nullptr); });
    auto scenario = process_test::run_scenario(s);
    BOOST_CHECK(nlohmann::json::parse(scenario.handle->standard_output()).at("PATH").is_null());
}

BOOST_FIXTURE_TEST_CASE(failures_identify_launch_stage_and_release_handles, Scratch) {
    asio::io_context io;
    auto s = spec("inspect");
    auto check = [&](subprocess::ProcessException::Stage stage) {
        BOOST_CHECK_EXCEPTION(process::ProcessHandle(s, io.get_executor()), subprocess::ProcessException,
            [&](const auto& e) { return e.stage() == stage && e.executable() == s.executable; });
        // Failed construction dispatches transport teardown on its owning strand.
        io.restart();
        io.run();
    };
    s.environment = {"=bad"};
    check(subprocess::ProcessException::Stage::Environment);
    s.environment.reset();
    s.working_directory = utf8(root / "missing-dir");
    check(subprocess::ProcessException::Stage::Spawn);
    s.working_directory.reset();
    s.executable = utf8(root / "missing.exe");
    check(subprocess::ProcessException::Stage::ResolveExecutable);
    // Deny image access to a valid executable. This exercises CreateProcessW
    // rollback after pipe creation without invoking Windows' legacy-image UI.
    const auto executable = root / "probe app.exe";
    s.executable = utf8(executable);
    const auto lock = CreateFileW(executable.c_str(), GENERIC_READ, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    BOOST_REQUIRE(lock != INVALID_HANDLE_VALUE);
    boost::scope::scope_exit unlock([&] { CloseHandle(lock); });
    for (bool tty : {false, true}) {
        s.tty = tty;
        check(subprocess::ProcessException::Stage::Spawn);
        DWORD before{}, after{};
        BOOST_REQUIRE(GetProcessHandleCount(GetCurrentProcess(), &before));
        for (int i = 0; i < 12; ++i) check(subprocess::ProcessException::Stage::Spawn);
        BOOST_REQUIRE(GetProcessHandleCount(GetCurrentProcess(), &after));
        BOOST_CHECK_EQUAL(after, before);
    }
}

BOOST_AUTO_TEST_CASE(manager_delivers_binary_input_before_eof_and_drains_separate_streams) {
    process::LaunchSpec s;
    s.executable = PROCESS_IO_CHILD;
    s.arguments = {"echo"};
    s.max_output_bytes = 0;
    s.initial_wait_timeout_milliseconds = 5000;
    std::string first(128 * 1024, 'A');
    first.replace(1, 5, "\0\r\n\x1a\xff", 5);
    const std::string second(64 * 1024, 'B');
    auto scenario = process_test::run_scenario(s, {}, [&](process::ProcessHandle& child) -> asio::awaitable<void> {
        const auto a = co_await child.write_input(first);
        const auto b = co_await child.write_input(second);
        const auto end = co_await child.close_input();
        BOOST_CHECK(a == process_io::InputResult::Accepted);
        BOOST_CHECK(b == process_io::InputResult::Accepted);
        BOOST_CHECK(end == process_io::InputResult::Accepted);
    });
    BOOST_REQUIRE(scenario.finished_on_time);
    BOOST_CHECK_EQUAL(scenario.handle->status().exit_code.value(), 0);
    BOOST_CHECK(scenario.handle->standard_output() == first + second);
    BOOST_CHECK_EQUAL(scenario.handle->standard_error(), "done");
}

namespace {
subprocess::ShellInvocation test_shell() {
    const auto* pinned = _wgetenv(L"SIMPLEX_TEST_PWSH_EXECUTABLE");
    return pinned ? subprocess::resolve_windows_shell(subprocess::WindowsShellMode::Pwsh, utf8(pinned)).invocation
                  : subprocess::platform_shell();
}

void check_powershell_input(std::string script, std::string input, std::string expected_output,
                            bool close_input = true) {
    const auto shell = test_shell();
    process::LaunchSpec s;
    s.executable = shell.executable;
    s.arguments = shell.arguments_for(script);
    s.initial_wait_timeout_milliseconds = 10000;
    s.detach_on_timeout = false;
    auto scenario = process_test::run_scenario(s, {}, [&](process::ProcessHandle& child) -> asio::awaitable<void> {
        co_await child.write_input(input);
        if (close_input) co_await child.close_input();
    });
    BOOST_REQUIRE(scenario.finished_on_time);
    BOOST_CHECK_EQUAL(scenario.handle->status().exit_code.value(), 0);
    BOOST_CHECK_EQUAL(scenario.handle->standard_output(), expected_output);
    BOOST_CHECK_EQUAL(scenario.handle->standard_error(), "");
}
}

BOOST_AUTO_TEST_CASE(powershell_pipeline_can_consume_redirected_stdin) {
    check_powershell_input("$input | ForEach-Object { Write-Output ('read: ' + $_) }",
                           "猫\r\n\r\nsecond", "read: 猫\r\nread: \r\nread: second\r\n");
}

BOOST_AUTO_TEST_CASE(scoped_input_can_consume_redirected_stdin) {
    check_powershell_input("$local:input | ForEach-Object { [Console]::Write($_) }", "hello\r\n", "hello");
}

BOOST_AUTO_TEST_CASE(pipeline_finishes_after_one_record_while_stdin_stays_open) {
    check_powershell_input("(Get-Variable ('in'+'put') -ValueOnly) | Select-Object -First 1",
                           "猫\r\n", "猫\r\n", false);
}

BOOST_AUTO_TEST_CASE(direct_console_read_keeps_prequeued_utf8_input) {
    check_powershell_input("Start-Sleep -Milliseconds 80; [Console]::Write([Console]::ReadLine())",
                           "猫\r\n", "猫", false);
}

BOOST_AUTO_TEST_CASE(native_command_in_powershell_keeps_its_stdin) {
    check_powershell_input("Start-Sleep -Milliseconds 80; & $env:ComSpec /d /q /v:on /c 'set /p line=&echo(!line!'",
                           "native-child\r\n", "native-child\r\n", false);
}

BOOST_FIXTURE_TEST_CASE(pwsh_preserves_native_quotes_and_empty_arguments, Scratch) {
    if (!_wgetenv(L"SIMPLEX_TEST_PWSH_EXECUTABLE")) return;
    const auto shell = test_shell();
    auto s = spec("inspect");
    s.executable = shell.executable;
    // Allow the same cold-start window as the other PowerShell tests.
    s.initial_wait_timeout_milliseconds = 10000;
    s.arguments = shell.arguments_for(R"(& '.\probe app.exe' inspect 'a"b' '' 'two words' 2>$null
exit $LASTEXITCODE)");
    const auto result = process_test::run_scenario(s);
    BOOST_REQUIRE(result.finished_on_time);
    BOOST_CHECK_EQUAL(result.handle->status().exit_code.value(), 259);
    const auto report = nlohmann::json::parse(result.handle->standard_output());
    BOOST_CHECK(report.at("arguments") == nlohmann::json::array({"a\"b", "", "two words"}));
    // pwsh can expand an 8.3 temp path or restore the directory's original casing.
    const auto cwd = report.at("cwd").get<std::string>();
    const auto actual = fs::u8path(cwd);
    BOOST_CHECK_MESSAGE(actual.is_absolute() && fs::equivalent(actual, root),
                        "Expected working directory " << utf8(root) << ", got " << cwd);
}

BOOST_FIXTURE_TEST_CASE(timeout_with_pending_write_and_repeated_shutdown, Scratch) {
    auto s = spec("sleep");
    s.initial_wait_timeout_milliseconds = 20;
    s.detach_on_timeout = false;
    auto scenario = process_test::run_scenario(s, {}, [](process::ProcessHandle& child) -> asio::awaitable<void> {
        const auto pending = co_await child.write_input(std::string(1024 * 1024, 'x'));
        BOOST_CHECK(pending == process_io::InputResult::Accepted);
    });
    BOOST_CHECK(!scenario.finished_on_time);
    BOOST_REQUIRE(scenario.handle->exited());
    BOOST_CHECK_EQUAL(scenario.handle->status().exit_code.value(), 1);
    for (int i = 0; i < 2; ++i) {
        scenario.io->restart();
        auto done = asio::co_spawn(*scenario.io, scenario.handle->shutdown(), asio::use_future);
        scenario.io->run();
        done.get();
    }
}

BOOST_FIXTURE_TEST_CASE(descendant_keeps_output_open_until_bounded_direct_child_shutdown, Scratch) {
    asio::io_context io;
    auto strand = asio::make_strand(io);
    auto child = std::make_shared<process::ProcessHandle>(spec("descendant"), strand);
    auto done = asio::co_spawn(strand, [&]() -> asio::awaitable<void> {
        co_await child->start_background_io_tasks();
        BOOST_REQUIRE(co_await child->await_initial_execution());
        BOOST_CHECK_EQUAL(child->status().exit_code.value(), 12);
        BOOST_CHECK(!child->output_drained());
        const auto start = std::chrono::steady_clock::now();
        co_await child->shutdown();
        BOOST_CHECK(std::chrono::steady_clock::now() - start < 4s);
        BOOST_CHECK(child->stdout_truncated());
    }, asio::use_future);
    io.run();
    done.get();
    const auto pid = std::stoul(child->standard_output());
    const auto descendant = OpenProcess(SYNCHRONIZE, FALSE, static_cast<DWORD>(pid));
    BOOST_REQUIRE(descendant);
    boost::scope::scope_exit close([&] { CloseHandle(descendant); });
    BOOST_CHECK_EQUAL(WaitForSingleObject(descendant, 0), WAIT_TIMEOUT);
    std::ofstream(root / "release") << "done";
    BOOST_CHECK_EQUAL(WaitForSingleObject(descendant, 3000), WAIT_OBJECT_0);
}

BOOST_FIXTURE_TEST_CASE(terminal_shutdown_reaps_child_with_open_input, Scratch) {
    auto s = spec("sleep");
    s.tty = true;
    auto scenario = process_test::run_scenario(s, {}, [](process::ProcessHandle& child) -> asio::awaitable<void> {
        bool unsupported = false;
        try {
            co_await child.request_exit();
        } catch (const subprocess::ProcessException& e) {
            unsupported = e.error_code() == boost::system::errc::operation_not_supported;
        }
        BOOST_CHECK(unsupported && !child.exited());
        const auto start = std::chrono::steady_clock::now();
        co_await child.shutdown();
        co_await child.shutdown();
        BOOST_CHECK(std::chrono::steady_clock::now() - start < 5s);
        BOOST_CHECK(child.exited() && child.io_snapshot().joined);
    });
    BOOST_CHECK_EQUAL(scenario.handle->status().exit_code.value(), 1);
}
