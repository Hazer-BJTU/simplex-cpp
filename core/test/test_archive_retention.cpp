#define BOOST_TEST_MODULE CompactArchiveRetention
#include <boost/test/unit_test.hpp>
#include <boost/scope/scope_exit.hpp>
#include <boost/uuid/random_generator.hpp>
#include <boost/uuid/uuid_io.hpp>
#include "core/compact.hpp"
#include "persistence/store.hpp"
#include "textformat/path.hpp"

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
    const auto portable = generic.payload.generic_u8string();
    state.extras = {{"previous", std::string(portable.begin(), portable.end())}};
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
