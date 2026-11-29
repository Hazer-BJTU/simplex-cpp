#pragma once

#include <boost/filesystem/operations.hpp>
#include <cstdlib>
#include <filesystem>
#include <optional>
#include <stdexcept>
#include <string>

namespace extension_test {

// Both domain loaders use a process environment override for editable schemas.
class SchemaScratch {
public:
    std::filesystem::path root;

    SchemaScratch(const char* variable, const char* plugin) : variable_(variable) {
        if (const auto* previous = std::getenv(variable_)) previous_ = previous;
        do {
            root = std::filesystem::temp_directory_path() /
                boost::filesystem::unique_path("simplex-plugin-%%%%-%%%%-%%%%").native();
        } while (!std::filesystem::create_directory(root));
        try {
            std::filesystem::create_directory(root / plugin);
            if (set(root.string().c_str()) != 0) throw std::runtime_error("cannot set schema directory");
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
private:
    int set(const char* value) const {
#ifdef _WIN32
        return _putenv_s(variable_, value ? value : "");
#else
        return value ? ::setenv(variable_, value, 1) : ::unsetenv(variable_);
#endif
    }
    const char* variable_;
    std::optional<std::string> previous_;
};

} // namespace extension_test
