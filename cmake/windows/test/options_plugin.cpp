#include "extensions/plugin_magic.hpp"
#include <boost/program_options/options_description.hpp>

SIMPLEX_EXPORT_PLUGIN_MAGIC;

extern "C" BOOST_SYMBOL_EXPORT int option_count() {
    boost::program_options::options_description options("plugin options");
    options.add_options()("verbose", "verbose output");
    return static_cast<int>(options.options().size());
}
