#define BOOST_TEST_MODULE CompactArchiveRetention
#include <boost/test/unit_test.hpp>
#include <boost/scope/scope_exit.hpp>
#include <boost/uuid/random_generator.hpp>
#include <boost/uuid/uuid_io.hpp>
#include "core/compact.hpp"
#include "persistence/store.hpp"
#include "textformat/path.hpp"
#ifdef _WIN32
#include <windows.h>
#endif

namespace fs = std::filesystem;

BOOST_AUTO_TEST_CASE(retention_preserves_archives_named_in_retained_text) {
    const auto scratch = fs::temp_directory_path() /
        boost::uuids::to_string(boost::uuids::random_generator()());
    BOOST_REQUIRE(fs::create_directory(scratch));
    boost::scope::scope_exit cleanup([&] { std::error_code ec; fs::remove_all(scratch, ec); });
    const auto memory = scratch / fs::path(u8"archives 🐈");
    auto store = persistence::make_json_store("session", {scratch / "state", memory});
    model_io::AgentInputState state;
    state.meta.session_id = "session";
    const auto archive = [&] {
        auto ref = store->reserve_archive({boost::uuids::to_string(boost::uuids::random_generator()())});
        store->begin_archive(ref, state);
        return ref;
    };
    fs::create_directories(memory / fs::path(u8"unrelated 🐈"));
    const auto native = archive();
    const auto generic = archive();
    const auto obsolete = archive();
    const auto current = archive();
    const auto plan = core::plan_compact(state, native.payload);
    BOOST_CHECK(plan.summary_pointer.find(textformat::diagnostic_path(native.payload)) != std::string::npos);
    state.system_prompt.add_section("memory.runtime", "Memory", plan.summary_pointer);
    auto portable = generic.payload.generic_u8string();
#ifdef _WIN32
    // Windows paths retained from earlier turns can use the other drive case.
    if (portable.size() >= 2 && portable[1] == u8':') {
        auto& drive = portable.front();
        drive = drive >= u8'a' && drive <= u8'z' ? drive - u8'a' + u8'A' : drive - u8'A' + u8'a';
        BOOST_REQUIRE(fs::equivalent(fs::path(portable), generic.payload));
    }
#endif
    state.extras = {{"previous", std::string(portable.begin(), portable.end())},
        {"other", textformat::diagnostic_path(scratch / "other" / obsolete.payload.parent_path().filename())}};
    persistence::ArchivePruneRequest request;
    request.current = current;
    request.policy.max_archives = 2;
    for (const auto& path : core::compact_archive_references(state, memory)) {
        auto ref = store->archive_at(path);
        BOOST_REQUIRE(ref);
        request.referenced.push_back(*ref);
    }
    const auto pruned = store->prune_archives(request);
    BOOST_CHECK_EQUAL(pruned.removed_archives, 1u);
    BOOST_CHECK(fs::exists(native.payload));
    BOOST_CHECK(fs::exists(generic.payload));
    BOOST_CHECK(fs::exists(current.payload));
    BOOST_CHECK(!fs::exists(obsolete.payload.parent_path()));
}

#ifdef _WIN32
BOOST_AUTO_TEST_CASE(archive_aliases_return_the_stored_directory_name) {
    const auto scratch = fs::temp_directory_path() / boost::uuids::to_string(boost::uuids::random_generator()());
    const auto root = scratch / "Memory Archives";
    const auto archive = root / "Archive-Example";
    BOOST_REQUIRE(fs::create_directories(archive));
    boost::scope::scope_exit cleanup([&] { std::error_code ec; fs::remove_all(scratch, ec); });
    const auto check = [&](const fs::path& alias) {
        BOOST_REQUIRE(fs::equivalent(archive, alias));
        model_io::AgentInputState state;
        state.extras = textformat::diagnostic_path(alias / "state.json");
        const auto refs = core::compact_archive_references(state, root);
        BOOST_REQUIRE_EQUAL(refs.size(), 1u);
        BOOST_CHECK(refs.front() == archive);
    };
    const auto other_case = scratch / "memory archives" / "ARCHIVE-EXAMPLE";
    if (fs::exists(other_case)) check(other_case);
    const DWORD size = GetShortPathNameW(archive.c_str(), nullptr, 0);
    BOOST_REQUIRE(size > 0);
    std::wstring short_path(size, L'\0');
    const auto written = GetShortPathNameW(archive.c_str(), short_path.data(), size);
    BOOST_REQUIRE(written > 0 && written < size);
    short_path.resize(written);
    check(short_path);
}
#endif
