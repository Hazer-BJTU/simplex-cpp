#define BOOST_TEST_MODULE WindowsSqliteStore
#include <boost/test/unit_test.hpp>
#include <boost/scope/scope_exit.hpp>
#include <boost/uuid/random_generator.hpp>
#include <boost/uuid/uuid_io.hpp>
#include "persistence/store.hpp"
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>

namespace fs = std::filesystem;
namespace {
std::wstring dacl(const fs::path& path) {
    PSECURITY_DESCRIPTOR descriptor{};
    BOOST_REQUIRE_EQUAL(GetNamedSecurityInfoW(path.c_str(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
        nullptr, nullptr, nullptr, nullptr, &descriptor), ERROR_SUCCESS);
    boost::scope::scope_exit free_descriptor([&] { LocalFree(descriptor); });
    LPWSTR text{};
    BOOST_REQUIRE(ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, SDDL_REVISION_1,
        DACL_SECURITY_INFORMATION, &text, nullptr));
    boost::scope::scope_exit free_text([&] { LocalFree(text); });
    return text;
}

void check_private_database(const fs::path& database) {
    auto text = dacl(database);
    // NTFS can also mark a protected descriptor auto-inherited (AI). The
    // effective policy is a protected DACL with exactly one owner-rights ACE.
    const auto ace = text.find(L'(');
    BOOST_REQUIRE(ace != text.npos);
    BOOST_CHECK_MESSAGE(text.substr(0, ace).find(L'P') != text.npos &&
        text.substr(ace) == L"(A;;FA;;;OW)", std::string(text.begin(), text.end()));
}
}

BOOST_AUTO_TEST_CASE(private_database_survives_reopen_without_changing_directory_acl) {
    auto root = fs::temp_directory_path() / fs::path(u8"simplex state 🐈");
    root += boost::uuids::to_string(boost::uuids::random_generator()());
    BOOST_REQUIRE(fs::create_directory(root));
    boost::scope::scope_exit cleanup([&] { std::error_code ignored; fs::remove_all(root, ignored); });
    const auto parent_acl = dacl(root);
    const auto database = root / "state.sqlite3";
    auto store = persistence::make_sqlite_store("cli-test", root);
    model_io::AgentInputState state;
    state.meta.session_id = "cli-test";
    state.system_prompt.add_section("system", "System", "test");
    store->checkpoint(state, persistence::Boundary::Shutdown);
    check_private_database(database);
    store.reset();

    // Model a copied store with a broader ACL. Reopening it for a write must
    // restore owner-only access without changing the operator's directory ACL.
    PSECURITY_DESCRIPTOR broad{};
    BOOST_REQUIRE(ConvertStringSecurityDescriptorToSecurityDescriptorW(
        L"D:P(A;;FA;;;OW)(A;;FR;;;WD)", SDDL_REVISION_1, &broad, nullptr));
    boost::scope::scope_exit free_broad([&] { LocalFree(broad); });
    BOOST_REQUIRE(SetFileSecurityW(database.c_str(), DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, broad));
    store = persistence::make_sqlite_store("cli-test", root);
    BOOST_REQUIRE(store->load_current());
    store->checkpoint(state, persistence::Boundary::Shutdown);
    check_private_database(database);
    BOOST_CHECK(dacl(root) == parent_acl);
}
