#include "executable/location.hpp"
#include "extensions/extensions.hpp"
#include <iostream>

int main() {
    try {
        std::error_code error;
        const auto executable = executable::location(error);
        if (error) throw std::system_error(error);
        const auto bin = executable.parent_path();
        const auto plugin = bin / "plugins" / PLUGIN_NAME;
        if (!std::filesystem::is_regular_file(bin / DEPENDENCY_NAME))
            throw std::runtime_error("plugin-only dependency missing beside host");
        for (const auto& entry : std::filesystem::directory_iterator(plugin.parent_path())) {
            if (extension::is_likely_dynamic_library(entry.path()) && entry.path() != plugin)
                throw std::runtime_error("extra DLL in plugin scan directory");
        }
        const auto library = extension::get_library_ref(plugin);
        return library->get<int()>("option_count")() == 1 ? 0 : 1;
    } catch (const std::exception& failure) {
        std::cerr << failure.what() << '\n';
        return 1;
    }
}
