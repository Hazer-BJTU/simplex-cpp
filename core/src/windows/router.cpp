#include <iostream>
#include <string_view>

int worker_command(int argc, const char* const* argv);
int manager_command(int argc, const char* const* argv);

int dispatch_command(int argc, const char* const* argv) {
    constexpr auto usage = "Usage: simplex <command> [options]\n\n"
        "  run       Start a worker session\n"
        "  manage    Manage worker allocations on this host\n"
        "  protocol  Print the compiled worker protocol (--hash for SHA-256 only)\n\n"
        "Use \"simplex run --help\" for worker options.\n"
        "Use \"simplex --version\" to show the compiled worker version.\n";
    const std::string_view command = argc > 1 ? argv[1] : "";
    if (command.empty() || command == "--help" || command == "-h") {
        return std::cout << usage << std::flush ? 0 : 1;
    }
    if (command == "run") return worker_command(argc - 1, argv + 1);
    if (command == "manage") return manager_command(argc - 1, argv + 1);
    if (command == "--version") return worker_command(argc, argv);
    if (command == "protocol") {
        const std::string_view option = argc > 2 ? argv[2] : "";
        if (argc == 2 || (argc == 3 && option == "--hash")) {
            const char* args[]{argv[0], argc == 2 ? "--protocol" : "--protocol-hash", nullptr};
            return worker_command(2, args);
        }
        constexpr auto protocol_usage = "Usage: simplex protocol [--hash]\n";
        if (argc == 3 && (option == "--help" || option == "-h"))
            return std::cout << protocol_usage << std::flush ? 0 : 1;
        std::cerr << protocol_usage;
    } else {
        std::cerr << "simplex: unknown command: " << command << "\n\n" << usage;
    }
    return 2;
}
