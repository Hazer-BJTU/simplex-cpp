#pragma once

#include <boost/filesystem/operations.hpp>
#include <cstdlib>
#include <filesystem>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>

namespace extension_test {

// Both domain loaders use a process environment override for editable schemas.
class SchemaScratch {
public:
    std::filesystem::path root;

    SchemaScratch(const char* variable, const char* plugin = nullptr) : variable_(variable) {
#ifdef _WIN32
        const auto* previous = _wgetenv(variable_.c_str());
#else
        const auto* previous = std::getenv(variable_.c_str());
#endif
        if (previous) previous_ = previous;
        do {
            auto leaf = std::filesystem::path(u8"simplex-plugin-\U0001F408-");
            leaf += boost::filesystem::unique_path("%%%%-%%%%-%%%%").native();
            root = std::filesystem::temp_directory_path() / leaf;
        } while (!std::filesystem::create_directory(root));
        try {
            if (plugin) std::filesystem::create_directory(root / plugin);
            if (set(root.c_str()) != 0) throw std::runtime_error("cannot set schema directory");
        } catch (...) {
            std::filesystem::remove_all(root);
            throw;
        }
    }
    ~SchemaScratch() {
        set(previous_ ? previous_->c_str() : nullptr);
        std::error_code ignored;
        std::filesystem::remove_all(root, ignored);
    }
    SchemaScratch(const SchemaScratch&) = delete;
    SchemaScratch& operator=(const SchemaScratch&) = delete;

    bool named_in(const std::exception& diagnostic) const {
        const auto leaf = root.filename().u8string();
        return std::string_view(diagnostic.what()).find(std::string(leaf.begin(), leaf.end()))
            != std::string_view::npos;
    }
private:
    int set(const std::filesystem::path::value_type* value) const {
#ifdef _WIN32
        return _wputenv_s(variable_.c_str(), value ? value : L"");
#else
        return value ? ::setenv(variable_.c_str(), value, 1) : ::unsetenv(variable_.c_str());
#endif
    }
    std::filesystem::path variable_;
    std::optional<std::filesystem::path::string_type> previous_;
};

} // namespace extension_test
