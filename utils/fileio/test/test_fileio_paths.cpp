#define BOOST_TEST_MODULE FileioPaths
#include <boost/test/unit_test.hpp>
#include "scratch.hpp"

#include "fileio/child_path.hpp"
#include "fileio/directory_tree_lock.hpp"
#include "fileio/session_lock.hpp"

#include <filesystem>
#include <fstream>
#include <stdexcept>
#include <string>

namespace fs = std::filesystem;

namespace {

using Scratch = fileio_test::ScratchDir;

}

BOOST_FIXTURE_TEST_CASE(child_path_stays_below_its_root, Scratch) {
    BOOST_TEST(fileio::child_path(root, "state") == root / "state");
    BOOST_TEST(fileio::child_path(root, "nested/state") == root / "nested" / "state");
    BOOST_CHECK_THROW(fileio::child_path(root, ""), std::invalid_argument);
    BOOST_CHECK_THROW(fileio::child_path(root, "../escape"), std::invalid_argument);
    BOOST_CHECK_THROW(fileio::child_path(root, "/absolute"), std::invalid_argument);
    const std::string embedded_nul("a\0b", 3);
    BOOST_CHECK_THROW(fileio::child_path(root, embedded_nul), std::invalid_argument);
}

BOOST_FIXTURE_TEST_CASE(directory_tree_lock_accepts_a_normal_tree, Scratch) {
    const auto directory = root / "a" / "b";
    fs::create_directories(directory);
    BOOST_CHECK_NO_THROW(fileio::DirectoryTreeLock lock(directory));
}

BOOST_FIXTURE_TEST_CASE(directory_tree_lock_names_a_symlinked_ancestor, Scratch) {
    const auto real = root / "real";
    fs::create_directories(real / "child");
    const auto link = root / "link";
    if (!fileio_test::make_symlink(real, link, true)) return;
    const auto target = link / "child";
    BOOST_CHECK_EXCEPTION(fileio::DirectoryTreeLock lock(target), std::invalid_argument,
        [](const auto& error) {
            return std::string(error.what()).find("ordinary directories") != std::string::npos;
        });
}

BOOST_FIXTURE_TEST_CASE(shared_session_lock_opens_a_read_only_file, Scratch) {
    const auto lock = root / "session.lock";
    { std::ofstream(lock) << ""; }
    fs::permissions(lock, fs::perms::owner_read, fs::perm_options::replace);
    BOOST_CHECK_NO_THROW(fileio::SessionLock reader(lock, fileio::SessionLock::Mode::Shared));
    fs::permissions(lock, fs::perms::owner_write, fs::perm_options::add);
}

BOOST_FIXTURE_TEST_CASE(shared_session_lock_blocks_exclusive_ownership, Scratch) {
    const auto lock = root / "session.lock";
    fileio::SessionLock reader(lock, fileio::SessionLock::Mode::Shared);
    BOOST_CHECK_THROW(fileio::SessionLock writer(lock), std::system_error);
}
