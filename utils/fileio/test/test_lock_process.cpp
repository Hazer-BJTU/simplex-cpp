#include "fileio/directory_tree_lock.hpp"
#include "fileio/session_lock.hpp"

#include <boost/asio/io_context.hpp>
#include <boost/dll/runtime_symbol_info.hpp>
#include <boost/process/process.hpp>
#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <random>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
namespace bp = boost::process;
constexpr int busy = 23;

static int probe(std::string_view mode, const fs::path& path) {
    try {
        if (mode == "tree") {
            fileio::DirectoryTreeLock lock(fs::absolute(path));
#ifdef _WIN32
        } else if (mode == "extended-tree") {
            fileio::DirectoryTreeLock lock(LR"(\\?\)" + fs::absolute(path).native());
#endif
        } else {
            fileio::SessionLock lock(path, mode == "shared" ? fileio::SessionLock::Mode::Shared
                                                           : fileio::SessionLock::Mode::Exclusive);
            if (mode == "exit") std::_Exit(0); // Kernel cleanup, bypassing the destructor.
        }
        return 0;
    } catch (const std::system_error& error) {
        if (error.code() == std::errc::resource_unavailable_try_again) return busy;
        throw;
    }
}

int main(int argc, char** argv) try {
    if (argc == 3 && std::string_view(argv[1]) == "contend") {
        if (probe("tree", argv[2]) != busy) return 1;
        fs::create_directory("contender-ready");
        do {
            if (probe("tree", argv[2]) != busy) return 1;
        } while (!fs::exists("deletion-done"));
        return 0;
    }
    if (argc == 3) return probe(argv[1], argv[2]);
    const auto executable = boost::dll::program_location();
    const auto previous = fs::current_path();
    const auto root = fs::temp_directory_path() / ("simplex-lock-" + std::to_string(std::random_device{}()));
    if (!fs::create_directory(root)) throw std::runtime_error("test directory already exists");
    struct Cleanup {
        fs::path previous, root;
        ~Cleanup() {
            std::error_code ignored;
            fs::current_path(previous, ignored);
            fs::remove_all(root, ignored);
        }
    } cleanup{previous, root};
    fs::current_path(root);
    boost::asio::io_context io;
    auto check = [&](std::string mode, std::string path, int expected) {
        bp::process child(io, bp::v2::filesystem::path(executable.native()), std::vector<std::string>{mode, path});
        const int result = child.wait();
        if (result != expected) throw std::runtime_error(mode + " " + path + " returned " + std::to_string(result));
    };
    {
        fileio::SessionLock owner("session.lock", fileio::SessionLock::Mode::Shared);
        check("shared", "session.lock", 0);
        check("exclusive", "session.lock", busy);
    }
    {
        fileio::SessionLock owner("session.lock");
        check("shared", "session.lock", busy);
        check("exclusive", "session.lock", busy);
    }
    check("exit", "session.lock", 0);
    check("exclusive", "session.lock", 0);
    fs::create_directories("a/leaf");
    fs::create_directory("b");
    {
        fileio::DirectoryTreeLock lock(fs::absolute("a/leaf/missing/child"));
        check("tree", "a", busy);
        check("tree", "a/leaf", busy);
        check("tree", "a/leaf/other", busy);
        check("tree", "b", 0);
    }
    check("tree", "a", 0);
    {
        fileio::DirectoryTreeLock owner(fs::absolute("a"));
        const std::string target = "a/victim/child/grandchild";
        fs::create_directories(target);
        bp::process contender(io, bp::v2::filesystem::path(executable.native()),
            std::vector<std::string>{"contend", target});
        while (!fs::exists("contender-ready")) {
            if (!contender.running()) throw std::runtime_error("contender exited before its first busy result");
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }
        for (int i = 0; i < 64; ++i) {
            if (fs::remove_all("a/victim") != 3) throw std::runtime_error("incomplete removal by lock owner");
            fs::create_directories(target);
        }
        fs::create_directory("deletion-done");
        if (contender.wait() != 0) throw std::runtime_error("contender did not consistently report busy");

        // Detect descent even when the scheduler never overlaps two opens:
        // the ancestor lease must win before inspecting the non-directory.
        std::ofstream("a/plain-file") << "data";
        check("tree", "a/plain-file", busy);
    }
#ifdef _WIN32
    check("extended-tree", "a", 0);
    {
        fileio::DirectoryTreeLock ordinary(fs::absolute("a"));
        check("extended-tree", "a", busy);
    }
    {
        fileio::DirectoryTreeLock extended(LR"(\\?\)" + fs::absolute("a").native());
        check("tree", "a", busy);
        check("tree", "b", 0);
    }
#endif
    return 0;
} catch (const std::exception& error) {
    std::cerr << error.what() << '\n';
    return 1;
}
