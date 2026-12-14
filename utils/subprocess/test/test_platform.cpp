#define BOOST_TEST_MODULE subprocess_platform
#include <boost/test/unit_test.hpp>

#include "subprocess/child.hpp"
#include "subprocess/platform.hpp"

#include <boost/asio/io_context.hpp>
#include <boost/asio/co_spawn.hpp>
#include <boost/asio/read.hpp>
#include <boost/asio/redirect_error.hpp>
#include <boost/asio/use_awaitable.hpp>
#include <boost/asio/use_future.hpp>
#include <type_traits>
#ifdef _WIN32
#include "../src/windows/conpty.hpp"
#include "../src/windows/shell.hpp"
#endif

static_assert(std::is_same_v<process::ProcessId, std::uint64_t>);

#ifdef _WIN32
BOOST_AUTO_TEST_CASE(windows_shell_selection_is_stable_and_does_not_search_for_pinned_engines) {
    using namespace subprocess;
    using namespace subprocess::win;
    using Mode = WindowsShellMode;
    BOOST_CHECK(supported_pwsh({7, 3, 0}, L"7.3.0"));
    BOOST_CHECK(supported_pwsh({7, 7, 1}, L"7.7.1 SHA: abc"));
    BOOST_CHECK(!supported_pwsh({7, 2, 0}, L"7.2.0"));
    BOOST_CHECK(!supported_pwsh({8, 0, 0}, L"8.0.0"));
    BOOST_CHECK(!supported_pwsh({7, 7, 0}, L"7.7.0-preview.5 SHA: abc"));

    int searches = 0;
    std::vector<PwshCandidate> candidates;
    auto discover = [&] { ++searches; return candidates; };
    auto inspect = [](const std::filesystem::path& path) -> std::optional<PwshInstallation> {
        if (path == L"broken") return {};
        return PwshInstallation{{7, 6, path == L"newer" ? 11u : 9u}, path == L"package"};
    };
    auto choose = [&](Mode mode, const std::filesystem::path& path, bool in_job = false) {
        return select_shell(mode, path, in_job, discover, inspect);
    };
    BOOST_CHECK(choose(Mode::PowerShell, {}).source == Source::System);
    BOOST_CHECK(choose(Mode::Pwsh, L"pinned").source == Source::Explicit);
    BOOST_CHECK_THROW(choose(Mode::Pwsh, L"broken"), std::invalid_argument);
    BOOST_CHECK_THROW(choose(Mode::Auto, L"pinned"), std::invalid_argument);
    BOOST_TEST(searches == 0);
    BOOST_CHECK(choose(Mode::Auto, {}).source == Source::System);
    BOOST_CHECK_THROW(choose(Mode::Pwsh, {}), std::invalid_argument);
    candidates.push_back({L"machine", Source::ProgramFiles});
    BOOST_CHECK(choose(Mode::Auto, {}).source == Source::ProgramFiles);
    candidates.push_back({L"package", Source::Package});
    BOOST_CHECK(choose(Mode::Auto, {}).source == Source::ProgramFiles);
    candidates.back().executable = L"newer";
    const auto selected = choose(Mode::Auto, {});
    BOOST_CHECK(selected.source == Source::Package);
    BOOST_TEST(selected.version == "7.6.11");
    BOOST_CHECK(choose(Mode::Auto, {}, true).source == Source::ProgramFiles);
    BOOST_CHECK(choose(Mode::Pwsh, L"pinned", true).source == Source::Explicit);
    BOOST_CHECK_THROW(choose(Mode::Pwsh, L"package", true), std::invalid_argument);
    candidates.front().executable = L"package"; // Machine path links to MSIX.
    BOOST_CHECK(choose(Mode::Auto, {}, true).source == Source::System);
    BOOST_CHECK_THROW(choose(Mode::Pwsh, {}, true), std::invalid_argument);
    candidates.front().executable = L"broken";
    BOOST_CHECK(choose(Mode::Pwsh, {}).source == Source::Package);
    candidates.pop_back();
    BOOST_CHECK(choose(Mode::Auto, {}).source == Source::System);
}

BOOST_AUTO_TEST_CASE(windows_shell_uses_real_absolute_executables) {
    using namespace subprocess;
    using Mode = WindowsShellMode;
    const auto system = resolve_windows_shell(Mode::PowerShell);
    BOOST_TEST(system.invocation.executable == platform_shell().executable);
    BOOST_TEST(system.version == "5.1");
    for (const auto& path : {"pwsh.exe", "C:pwsh.exe", "\\pwsh.exe", "C:\\missing\\pwsh.exe"})
        BOOST_CHECK_THROW((void)resolve_windows_shell(Mode::Pwsh, path), std::invalid_argument);
    BOOST_CHECK_THROW((void)resolve_windows_shell(Mode::Pwsh, system.invocation.executable), std::invalid_argument);
    const auto selected = resolve_windows_shell(Mode::Auto);
    BOOST_CHECK(std::filesystem::u8path(selected.invocation.executable).is_absolute());
    BOOST_CHECK(selected.invocation.argument_prefix == system.invocation.argument_prefix);
    if (selected.source != WindowsShell::Source::System) {
        const auto forced = resolve_windows_shell(Mode::Pwsh, selected.invocation.executable);
        BOOST_TEST(forced.version == selected.version);
        BOOST_CHECK(forced.source == WindowsShell::Source::Explicit);
    }
}

BOOST_AUTO_TEST_CASE(missing_conpty_capability_names_the_required_api) {
    // Resolution never calls the returned functions. Supply an existing export
    // for the others so each partial API table is testable on any Windows host.
    const auto present = GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "GetCurrentProcessId");
    BOOST_REQUIRE(present);
    for (std::string_view absent : {"CreatePseudoConsole", "ResizePseudoConsole", "ReleasePseudoConsole", "ClosePseudoConsole"}) {
        auto lookup = [&](const char* name) { return name == absent ? nullptr : present; };
        BOOST_CHECK_EXCEPTION(subprocess::win::resolve_conpty(lookup), std::runtime_error,
            [&](const auto& e) {
                std::string_view message(e.what());
                return message.find("24H2") != message.npos && message.find(absent) != message.npos;
            });
    }
}
#endif

BOOST_AUTO_TEST_CASE(executable_location_identifies_host_not_shared_library)
{
    std::error_code error = std::make_error_code(std::errc::io_error);
    const auto executable = subprocess::executable_location(error);
    BOOST_REQUIRE(!error);
    BOOST_TEST(executable.is_absolute());
    BOOST_TEST(executable.stem().string() == "test_subprocess_platform");
    BOOST_TEST(subprocess::executable_location() == executable);
#if defined(__linux__)
    BOOST_TEST(
        std::filesystem::equivalent(executable, std::filesystem::read_symlink("/proc/self/exe")));
#endif
}

BOOST_AUTO_TEST_CASE(shell_uses_conventional_absolute_path_and_argument_prefix)
{
    const auto shell = subprocess::platform_shell();
#ifdef _WIN32
    BOOST_CHECK(std::filesystem::path(shell.executable).is_absolute());
    BOOST_CHECK(std::filesystem::path(shell.executable).filename() == L"powershell.exe");
    BOOST_CHECK_EQUAL(shell.argument_prefix.back(), "-Command");
#else
    std::string expected = "/bin/sh";
    for (const auto* candidate : {"/bin/bash", "/usr/bin/bash"}) {
        std::error_code ignored;
        if (std::filesystem::is_regular_file(candidate, ignored)) {
            expected = candidate;
            break;
        }
    }
    BOOST_TEST(shell.executable == expected);
    BOOST_REQUIRE_EQUAL(shell.argument_prefix.size(), 1U);
    BOOST_TEST(shell.argument_prefix.front() == "-c");
#endif
}

BOOST_AUTO_TEST_CASE(owned_child_emergency_cleanup_reaps_and_is_repeatable)
{
    boost::asio::io_context context;
    boost::asio::writable_pipe input(context);
    boost::asio::readable_pipe output(context), error(context);
    const auto attachment = subprocess::IoAttachment::pipes(input, output, error);
    process::LaunchSpec spec;
    spec.executable = PROCESS_IO_CHILD;
    spec.arguments = {"no-read"};
    subprocess::Child child(spec, context.get_executor(), attachment);
    BOOST_TEST(child.id() > 0U);
    boost::system::error_code failure;
    BOOST_REQUIRE(child.running(failure));
    BOOST_REQUIRE(!failure);
#ifdef _WIN32
    child.request_exit(failure);
    BOOST_CHECK(failure == boost::system::errc::operation_not_supported);
    BOOST_REQUIRE(child.running(failure));
#endif
    BOOST_TEST(!child.emergency_cleanup());
    BOOST_TEST(!child.running(failure));
    BOOST_REQUIRE(!failure);
#ifdef _WIN32
    BOOST_TEST(child.exit_code() == 1);
#else
    BOOST_TEST(child.exit_code() == 9);
#endif
    BOOST_TEST(!child.emergency_cleanup());
}

BOOST_AUTO_TEST_CASE(moved_attachment_is_rejected_before_launch)
{
    boost::asio::io_context context;
    boost::asio::writable_pipe input(context);
    boost::asio::readable_pipe output(context), error(context);
    auto attachment = subprocess::IoAttachment::pipes(input, output, error);
    auto owner = std::move(attachment);
    process::LaunchSpec spec;
    spec.executable = "sleep";
    spec.arguments = {"60"};
    BOOST_CHECK_EXCEPTION(
        subprocess::Child(spec, context.get_executor(), attachment),
        subprocess::ProcessException,
        [](const auto& failure) {
            return failure.stage() == subprocess::ProcessException::Stage::Spawn;
        });
}

BOOST_AUTO_TEST_CASE(retaining_attachment_does_not_hold_child_pipe_ends_open)
{
    boost::asio::io_context context;
    boost::asio::writable_pipe input(context);
    boost::asio::readable_pipe output(context), error(context);
    // Keep the attachment alive through EOF. The native child-side bindings
    // must have been released at the end of construction, not at this scope's end.
    const auto attachment = subprocess::IoAttachment::pipes(input, output, error);
    process::LaunchSpec spec;
    spec.executable = PROCESS_IO_CHILD;
    spec.arguments = {"exit"};
    subprocess::Child child(spec, context.get_executor(), attachment);
    std::string captured;
    boost::system::error_code read_error;
    auto read = boost::asio::co_spawn(
        context,
        [&]() -> boost::asio::awaitable<void> {
            co_await boost::asio::async_read(
                output,
                boost::asio::dynamic_buffer(captured),
                boost::asio::redirect_error(boost::asio::use_awaitable, read_error));
        },
        boost::asio::use_future);
    context.run();
    read.get();
#ifdef _WIN32
    BOOST_CHECK(read_error == boost::asio::error::broken_pipe || read_error == boost::asio::error::eof);
#else
    BOOST_TEST(read_error == boost::asio::error::eof);
#endif
    BOOST_TEST(captured == "tail\n");
    const auto cleanup = child.emergency_cleanup();
    BOOST_CHECK_MESSAGE(!cleanup, cleanup.message());
}
