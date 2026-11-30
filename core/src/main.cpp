#include "textformat/path.hpp"
#include "core/application.hpp"
#include "core/protocol.hpp"
#include "logging/console.hpp"
#include "protocol/manifest.hpp"
#include "versioning/version.hpp"

#include <boost/program_options.hpp>
#include <csignal>
#include <iostream>
#include <mutex>
#include <sstream>
#include <thread>
#include <vector>

/** Parse startup options and own all executor threads through worker shutdown. */
#ifdef _WIN32
int worker_command(int argc, const char* const* argv) {
#else
int main(int argc, char** argv) {
#endif
    namespace asio = boost::asio;
    namespace options = boost::program_options;

    try {
        std::string file;
        std::string session;
        int thread_count = 1;
        options::options_description description("Worker options");
        description.add_options()
            ("help,h", "Show this help message")
            ("version", "Show the compiled worker version and exit")
            ("protocol", "Print the compiled protocol manifest and exit")
            ("protocol-hash", "Print the compiled protocol SHA-256 and exit")
            ("config,c", options::value<std::string>(&file)->default_value("config.yaml"),
                "Startup YAML configuration file")
            ("session,s", options::value<std::string>(&session)->required(),
                "Session ID (1-128 ASCII letters, digits, underscores or hyphens)")
            ("threads,t", options::value<int>(&thread_count)->default_value(1),
                "Number of io_context execution threads, including the main thread");

        options::variables_map arguments;
        options::store(options::parse_command_line(argc, argv, description), arguments);
        // Inspection is independent of runtime configuration. Reject mixed modes
        // rather than silently ignoring arguments intended for a running worker.
        if (arguments.count("protocol") || arguments.count("protocol-hash")) {
            bool mixed = arguments.count("protocol") && arguments.count("protocol-hash");
            for (const auto& [name, value] : arguments) {
                if (name != "protocol" && name != "protocol-hash" && !value.defaulted()) {
                    mixed = true;
                }
            }
            if (mixed) {
                throw options::error("protocol inspection accepts no other worker options");
            }
            const auto output = arguments.count("protocol-hash")
                ? protocol::fingerprint() : protocol::manifest().dump(2);
            return logging::write_console(std::cout, output + "\n") ? 0 : 1;
        }
        if (arguments.count("help")) {
            std::ostringstream help;
            help << "Usage: simplex run [options]\n\n" << description << '\n';
            return logging::write_console(std::cout, help.str()) ? 0 : 1;
        }
        // Version queries must not require a session, load configuration, or
        // initialize the runtime. Report the version embedded in this binary.
        if (arguments.count("version")) {
            return logging::write_console(
                std::cout, std::string(simplex::VERSION_STRING) + "\n") ? 0 : 1;
        }
        options::notify(arguments);
        if (thread_count < 1) {
            throw options::error("--threads must be a positive integer");
        }
        core::validate_session_id(session);
        auto config = load::read_configuration(textformat::path_from_utf8(file));

        asio::io_context context;
        core::Application app(context.get_executor(), std::move(config), session);
        // Signal delivery and signal-set cancellation share an executor even
        // when several threads are driving the context.
        auto lifecycle = asio::make_strand(context);
        asio::signal_set signals(lifecycle, SIGINT, SIGTERM);
#ifdef _WIN32
        signals.add(SIGBREAK); // CTRL_BREAK_EVENT can address one Windows console process group.
#endif
        signals.async_wait([&](boost::system::error_code error, int) {
            if (!error) {
                app.stop();
            }
        });

        std::mutex failure_mutex;
        std::exception_ptr failure;
        // Keep the first failure, including thread creation or an unexpected
        // handler exception. Reading it is safe after every runner has joined.
        auto remember_failure = [&](std::exception_ptr error) {
            if (error) {
                std::lock_guard lock(failure_mutex);
                if (!failure) {
                    failure = error;
                }
            }
        };
        asio::co_spawn(lifecycle, app.run(), [&](std::exception_ptr error) {
            remember_failure(error);
            signals.cancel();
        });

        // A throwing handler must not terminate a background thread or abandon
        // Application's lifetime fence. Request shutdown and resume dispatching
        // its cleanup; run() may be re-entered after a handler exception.
        auto run_context = [&] {
            for (;;) {
                try {
                    context.run();
                    return;
                } catch (...) {
                    remember_failure(std::current_exception());
                    app.stop();
                }
            }
        };
        std::vector<std::jthread> runners;
        try {
            runners.reserve(static_cast<std::size_t>(thread_count - 1));
            for (int index = 1; index < thread_count; ++index) {
                runners.emplace_back(run_context);
            }
        } catch (...) {
            // Some runners may already exist. The main thread still drains
            // controlled shutdown before their destructors join them.
            remember_failure(std::current_exception());
            app.stop();
        }
        run_context();
        runners.clear();
        if (failure) {
            std::rethrow_exception(failure);
        }
        return 0;
    } catch (const std::exception& error) {
        logging::write_console(std::cerr, std::string("Worker: ") + error.what() + "\n");
        return 1;
    }
}
