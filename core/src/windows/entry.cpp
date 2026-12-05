#include <windows.h>
#include <cstdio>
#include <exception>
#include <string>
#include <string_view>
#include <stdexcept>
#include <vector>

int SIMPLEX_COMMAND(int argc, const char* const* argv);

namespace {
std::string utf8(std::wstring_view argument) {
    if (argument.empty()) return {};
    const int length = static_cast<int>(argument.size());
    int bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, argument.data(), length,
                                    nullptr, 0, nullptr, nullptr);
    if (!bytes) throw std::invalid_argument("invalid UTF-16 command-line argument");
    std::string text(bytes, '\0');
    if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, argument.data(), length,
                             text.data(), bytes, nullptr, nullptr))
        throw std::runtime_error("could not encode command-line argument");
    return text;
}
}

int wmain(int argc, wchar_t** argv) {
    try {
        std::vector<std::string> arguments;
        arguments.reserve(argc);
        for (int i = 0; i < argc; ++i) arguments.push_back(utf8(argv[i]));
        std::vector<const char*> pointers;
        for (const auto& argument : arguments) pointers.push_back(argument.c_str());
        pointers.push_back(nullptr);
        return SIMPLEX_COMMAND(argc, pointers.data());
    } catch (const std::exception& error) {
        std::fprintf(stderr, "simplex: %s\n", error.what());
        return 1;
    }
}
