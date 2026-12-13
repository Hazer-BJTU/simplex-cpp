#include "schema_pattern.hpp"

#include <boost/regex.hpp>
#include <boost/regex/pending/unicode_iterator.hpp>
#include <charconv>
#include <format>
#include <stdexcept>
#include <string>

namespace tools::intrinsic::detail {
namespace {

// wchar_t is only 16 bits on Windows. Use 32-bit symbols on both platforms.
// Regex syntax, digits and named classes are ASCII. Keep literals and range
// endpoints intact, including characters outside the BMP.
struct ScalarTraits : boost::c_regex_traits<char> {
    using Ascii = boost::c_regex_traits<char>;
    using char_type = char32_t;
    using string_type = std::u32string;

    static std::size_t length(const char32_t* text) { return std::char_traits<char32_t>::length(text); }
    static char32_t translate(char32_t c) { return c; }
    static char32_t translate_nocase(char32_t c) { return c >= U'A' && c <= U'Z' ? c + 32 : c; }
    static int value(char32_t c, int radix) { return c < 128 ? Ascii::value(static_cast<char>(c), radix) : -1; }
    static string_type transform(const char32_t* first, const char32_t* last) { return {first, last}; }
    static string_type transform_primary(const char32_t* first, const char32_t* last) { return {first, last}; }

    static char_class_type lookup_classname(const char32_t* first, const char32_t* last)
    {
        std::string name;
        for (; first != last; ++first) {
            if (*first >= 128) return 0;
            name.push_back(static_cast<char>(*first));
        }
        return Ascii::lookup_classname(name.data(), name.data() + name.size());
    }

    static string_type lookup_collatename(const char32_t* first, const char32_t* last)
    {
        return last - first == 1 ? string_type(first, last) : string_type{};
    }

    static bool isctype(char32_t c, char_class_type mask)
    {
        if (c < 128) return Ascii::isctype(static_cast<char>(c), mask);
        // ECMAScript WhiteSpace and LineTerminator outside ASCII.
        static constexpr char32_t space[] = U"s";
        static const auto spaces = lookup_classname(space, space + 1);
        return (mask & spaces) && (c == 0xa0 || c == 0x1680 || (c >= 0x2000 && c <= 0x200a)
            || c == 0x2028 || c == 0x2029 || c == 0x202f || c == 0x205f || c == 0x3000 || c == 0xfeff);
    }
};

std::u32string scalars(std::string_view text)
{
    using Iterator = boost::u8_to_u32_iterator<std::string_view::const_iterator, char32_t>;
    return {Iterator(text.begin(), text.begin(), text.end()), Iterator(text.end(), text.begin(), text.end())};
}

// Boost.Regex spells a code point \x{...}. Translate JSON Schema's \uXXXX
// escapes without turning escaped punctuation into regex syntax.
std::string translate_escapes(std::string_view source)
{
    std::string pattern;
    const auto hex = [&]() {
        unsigned value = 0;
        if (source.size() < 4) throw std::invalid_argument("incomplete Unicode escape");
        const auto end = source.data() + 4;
        const auto parsed = std::from_chars(source.data(), end, value, 16);
        if (parsed.ec != std::errc{} || parsed.ptr != end) throw std::invalid_argument("invalid Unicode escape");
        source.remove_prefix(4);
        return value;
    };
    while (!source.empty()) {
        if (!source.starts_with("\\u")) {
            const auto n = source.front() == '\\' && source.size() > 1 ? 2 : 1;
            pattern.append(source.substr(0, n));
            source.remove_prefix(n);
            continue;
        }
        source.remove_prefix(2);
        unsigned value = hex();
        if (value >= 0xd800 && value <= 0xdbff && source.starts_with("\\u")) {
            source.remove_prefix(2);
            const auto low = hex();
            if (low < 0xdc00 || low > 0xdfff) throw std::invalid_argument("invalid surrogate pair");
            value = 0x10000 + ((value - 0xd800) << 10) + low - 0xdc00;
        }
        if (value >= 0xd800 && value <= 0xdfff) throw std::invalid_argument("unpaired surrogate");
        pattern += std::format("\\x{{{:x}}}", value);
    }
    return pattern;
}
} // namespace

SchemaPattern compile_pattern(std::string_view source)
{
    using Regex = boost::basic_regex<char32_t, ScalarTraits>;
    const Regex pattern(scalars(translate_escapes(source)), Regex::ECMAScript | Regex::no_mod_m | Regex::no_mod_s);
    return [pattern](std::string_view value) { return boost::regex_search(scalars(value), pattern); };
}

} // namespace tools::intrinsic::detail
