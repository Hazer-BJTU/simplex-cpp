#include "scratch.hpp"
#include "../src/windows/file.hpp"
#include "fileio/atomic_write.hpp"
#include "fileio/child_path.hpp"
#include "fileio/directory_tree_lock.hpp"
#include "fileio/new_file.hpp"
#include "fileio/replace_existing.hpp"
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <fstream>
#include <memory>

namespace fs = std::filesystem;
namespace {
std::string security(const fs::path& file) {
    constexpr DWORD fields = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    PSECURITY_DESCRIPTOR sd{};
    BOOST_REQUIRE_EQUAL(GetNamedSecurityInfoW(file.c_str(), SE_FILE_OBJECT, fields,
        nullptr, nullptr, nullptr, nullptr, &sd), ERROR_SUCCESS);
    std::unique_ptr<void, decltype(&LocalFree)> memory(sd, LocalFree);
    char* text{};
    BOOST_REQUIRE(ConvertSecurityDescriptorToStringSecurityDescriptorA(sd, SDDL_REVISION_1, fields, &text, nullptr));
    std::unique_ptr<void, decltype(&LocalFree)> string(text, LocalFree);
    return text;
}
}

BOOST_FIXTURE_TEST_CASE(sharing_conflict_preserves_old_contents_and_allows_retry, fileio_test::ScratchDir) {
    const auto path = fileio::child_path(root, "\xe7\x8c\xab data");
    std::ofstream(path) << "old";
    fileio::StagedWrite staged(path, [](auto& output) { output << "new"; });
    {
        const HANDLE handle = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ,
            nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        BOOST_REQUIRE(handle != INVALID_HANDLE_VALUE);
        struct Guard { HANDLE h; ~Guard() { CloseHandle(h); } } guard{handle};
        BOOST_CHECK_EXCEPTION(staged.publish(), fileio::AtomicWriteError,
            [](const auto& e) { return !e.published(); });
        BOOST_CHECK_EQUAL(fileio::read_editable_file(path, 8).bytes, "old");
    }
    staged.publish();
    BOOST_CHECK_EQUAL(fileio::read_editable_file(path, 8).bytes, "new");
    BOOST_CHECK(security(path).find("D:P(A;;FA;;;OW)") != std::string::npos);
}

BOOST_FIXTURE_TEST_CASE(existing_file_checks_content_identity_and_preserves_acl, fileio_test::ScratchDir) {
    const auto path = root / L"\u6d4b\u8bd5.txt";
    std::ofstream(path) << "initial";
    BOOST_REQUIRE(SetFileAttributesW(path.c_str(), FILE_ATTRIBUTE_HIDDEN));
    const auto initial = fileio::read_editable_file(path, 20);
    const auto acl = security(path);
    auto wrong = initial;
    wrong.bytes[0] = 'X';
    BOOST_CHECK_THROW(fileio::replace_existing_file(path, wrong, "no"), fileio::ReplaceConflict);
    fileio::replace_existing_file(path, initial, "changed");
    BOOST_CHECK_EQUAL(security(path), acl);
    BOOST_CHECK(GetFileAttributesW(path.c_str()) & FILE_ATTRIBUTE_HIDDEN);
    BOOST_CHECK_THROW(fileio::replace_existing_file(path, initial, "stale"), fileio::ReplaceConflict);
    BOOST_CHECK_EQUAL(fileio::read_editable_file(path, 20).bytes, "changed");
    const auto stream = fs::path(path.native() + L":metadata");
    std::ofstream(stream) << "keep";
    const auto with_stream = fileio::read_editable_file(path, 20);
    BOOST_CHECK_EXCEPTION(fileio::replace_existing_file(path, with_stream, "lost"),
        std::system_error, [](const auto& e) { return e.code() == std::errc::operation_not_supported; });
    BOOST_CHECK_EQUAL(fileio::read_editable_file(path, 20).bytes, "changed");
    fs::create_hard_link(path, root / "second");
    BOOST_CHECK_THROW((void)fileio::read_editable_file(path, 20), std::system_error);
}

BOOST_FIXTURE_TEST_CASE(replacement_preserves_dacl_inheritance_modes, fileio_test::ScratchDir) {
    struct Mode { const char* requested; const char* stored; };
    const std::string entries = "(A;;FA;;;OW)(A;ID;FR;;;SY)";
    for (Mode mode : {Mode{"", ""}, Mode{"ARAI", "AI"}, Mode{"P", "P"}, Mode{"PARAI", "PAI"}}) {
        const auto path = root / (std::string("acl-") + mode.requested);
        std::ofstream(path) << "before";
        const auto sddl = std::string("D:") + mode.requested + entries;
        PSECURITY_DESCRIPTOR sd{};
        BOOST_REQUIRE(ConvertStringSecurityDescriptorToSecurityDescriptorA(
            sddl.c_str(), SDDL_REVISION_1, &sd, nullptr));
        std::unique_ptr<void, decltype(&LocalFree)> descriptor(sd, LocalFree);
        // Seed the exact ACL independently of the host TEMP directory's policy.
        BOOST_REQUIRE(SetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, sd));
        const auto original = security(path);
        BOOST_REQUIRE(original.ends_with(std::string("D:") + mode.stored + entries));

        auto snapshot = fileio::read_editable_file(path, 16);
        fileio::replace_existing_file(path, snapshot, "after");
        BOOST_CHECK_EQUAL(security(path), original);
        BOOST_CHECK_EQUAL(fileio::read_editable_file(path, 16).bytes, "after");
    }
}

BOOST_FIXTURE_TEST_CASE(directory_flush_failure_reports_already_published, fileio_test::ScratchDir) {
    const auto path = root / "source";
    std::ofstream(path) << "complete";
    fileio::win::Handle candidate(CreateFileW(path.c_str(), DELETE, 0, nullptr, OPEN_EXISTING, 0, nullptr));
    fileio::win::Handle parent(CreateFileW(root.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
        nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr));
    BOOST_REQUIRE(candidate.valid() && parent.valid());
    BOOST_CHECK_EXCEPTION(fileio::win::rename_and_flush(candidate, parent.get(), L"output", false),
        fileio::AtomicWriteError, [](const auto& e) { return e.published(); });
    BOOST_CHECK(!candidate.valid());
    BOOST_CHECK(!fs::exists(path));
    BOOST_CHECK_EQUAL(fileio::read_editable_file(root / "output", 20).bytes, "complete");
}

BOOST_FIXTURE_TEST_CASE(directory_junction_is_refused_by_lock_and_export_pins_parent, fileio_test::ScratchDir) {
    struct Restore {
        fs::path previous = fs::current_path();
        ~Restore() { std::error_code ignored; fs::current_path(previous, ignored); }
    } restore;
    fs::current_path(root);
    fs::create_directory("real");
    BOOST_REQUIRE_EQUAL(std::system("mklink /J alias real >nul"), 0);
    BOOST_CHECK_THROW(fileio::DirectoryTreeLock(root / "alias" / "child"), std::invalid_argument);
    fileio::NewFile output(root / "alias" / "data");
    output.append("new");
    fs::remove("alias");
    fs::create_directory("alias");
    output.publish();
    BOOST_CHECK(fs::exists("real/data"));
    BOOST_CHECK(!fs::exists("alias/data"));
    BOOST_CHECK_THROW(fileio::child_path(root, "\\other"), std::invalid_argument);
    BOOST_CHECK_THROW(fileio::child_path(root, "a/.. /escape"), std::invalid_argument);
    BOOST_CHECK_THROW(fileio::child_path(root, "a:stream"), std::invalid_argument);
    BOOST_CHECK_THROW(fileio::child_path(root, "sub/NUL.log"), std::invalid_argument);
}

BOOST_FIXTURE_TEST_CASE(control_characters_are_rejected_before_writing, fileio_test::ScratchDir) {
    for (char c = 1; c <= 31; ++c) {
        const std::string leaf = std::string("bad") + c + ".txt";
        BOOST_CHECK_THROW(fileio::child_path(root, "nested/" + leaf), std::invalid_argument);
        bool called = false;
        BOOST_CHECK_THROW(fileio::atomic_write(root / "missing" / leaf, [&](auto&) { called = true; }),
                          std::invalid_argument);
        BOOST_CHECK(!called);
    }
    BOOST_CHECK(fs::is_empty(root));
}
