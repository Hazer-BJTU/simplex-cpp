#pragma once
#include <boost/test/unit_test.hpp>
#include <cstdlib>
#include <filesystem>
#include <random>

namespace fileio_test {
struct ScratchDir {
    std::filesystem::path root;
    ScratchDir() {
#ifdef _WIN32
        std::random_device random;
        do {
            root = std::filesystem::temp_directory_path() / ("simplex-fileio-" + std::to_string(random()));
        } while (!std::filesystem::create_directory(root));
#else
        auto name = (std::filesystem::temp_directory_path() / "simplex-fileio-XXXXXX").string();
        if (!::mkdtemp(name.data())) throw std::runtime_error("mkdtemp failed");
        root = name;
#endif
    }
    ~ScratchDir() {
        std::error_code ignored;
        std::filesystem::remove_all(root, ignored);
    }
};

inline bool make_symlink(const std::filesystem::path& target, const std::filesystem::path& link,
                         bool directory = false) {
    std::error_code error;
    if (directory) std::filesystem::create_directory_symlink(target, link, error);
    else std::filesystem::create_symlink(target, link, error);
#ifdef _WIN32
    if (error.value() == 1314) {  // ERROR_PRIVILEGE_NOT_HELD outside Developer Mode
        BOOST_TEST_MESSAGE("Windows symbolic link creation is unavailable to this test account");
        return false;
    }
#endif
    if (error) throw std::system_error(error, "create test symlink");
    return true;
}
}
