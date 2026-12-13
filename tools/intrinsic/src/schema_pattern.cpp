#include "schema_pattern.hpp"

#include <boost/regex.hpp>
#include <boost/regex/pending/unicode_iterator.hpp>
#include <format>
#include <stdexcept>
#include <string>
#include <vector>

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

// Boost aliases its ECMAScript mode to Perl. Admit only portable tokens
// before handing it the expression. Keep the original schema for providers.
class PortablePattern {
    std::u32string_view rest;
    std::u32string out;

    static void require(bool valid)
    {
        if (!valid) throw std::invalid_argument("unsupported ECMAScript pattern syntax");
    }

    char32_t next()
    {
        require(!rest.empty());
        const auto c = rest.front();
        rest.remove_prefix(1);
        return c;
    }

    static bool digit(char32_t c) { return c >= '0' && c <= '9'; }

    unsigned hex(std::size_t size)
    {
        unsigned value = 0;
        for (std::size_t i = 0; i < size; ++i) {
            const int nibble = ScalarTraits::value(next(), 16);
            require(nibble >= 0);
            value = value * 16 + static_cast<unsigned>(nibble);
        }
        return value;
    }

    // Translate explicit character escapes without turning escaped punctuation
    // into operators. Combine a UTF-16 escape pair into one scalar.
    void literal(unsigned value)
    {
        if (value >= 0xd800 && value <= 0xdbff && rest.starts_with(U"\\u")) {
            rest.remove_prefix(2);
            const auto low = hex(4);
            require(low >= 0xdc00 && low <= 0xdfff);
            value = 0x10000 + ((value - 0xd800) << 10) + low - 0xdc00;
        }
        require(value < 0xd800 || value > 0xdfff);
        const auto escaped = std::format("\\x{{{:x}}}", value);
        out.append(escaped.begin(), escaped.end());
    }

    enum class Atom { character, shorthand, assertion };

    Atom escape(bool in_class)
    {
        const auto c = next();
        if (c == 'u') literal(hex(4));
        else if (c == 'x') literal(hex(2));
        else if (c == 'c') {
            const auto letter = next();
            require((letter >= 'A' && letter <= 'Z') || (letter >= 'a' && letter <= 'z'));
            literal(letter % 32);
        } else if (c == '0') {
            require(rest.empty() || !digit(rest.front()));
            literal(0);
        } else if (c == 'v') literal(11);
        else if (in_class && c == 'b') literal(8);
        else {
            const bool shorthand = std::u32string_view(U"dDsSwW").find(c) != std::u32string_view::npos;
            const bool boundary = !in_class && (c == 'b' || c == 'B');
            // Backreferences to unmatched or repeated groups have different
            // semantics in ECMAScript and Boost, so omit them from the subset.
            require(shorthand || boundary || (in_class && c == '-')
                || std::u32string_view(UR"(\^$.*+?()[]{}|/fnrt)").find(c) != std::u32string_view::npos);
            out += '\\';
            out += c;
            if (shorthand) return Atom::shorthand;
            if (boundary) return Atom::assertion;
        }
        return Atom::character;
    }

    // A dot here is data. Do not let POSIX classes or collating sequences
    // silently introduce another grammar inside a character class.
    void character_class()
    {
        out += '[';
        if (rest.starts_with('^')) out += next();
        require(!rest.starts_with(']'));
        const auto item = [&] {
            const auto c = next();
            if (c == '\\') return escape(true);
            require(c != '[');
            out += c;
            return Atom::character;
        };
        while (!rest.starts_with(']')) {
            const auto left = item();
            if (rest.starts_with('-') && !rest.starts_with(U"-]")) {
                out += next();
                require(left == Atom::character && item() == Atom::character);
            }
        }
        out += next();
    }

    void repetition(char32_t c)
    {
        out += c;
        if (c == '{') {
            require(!rest.empty() && digit(rest.front()));
            while (!rest.empty() && digit(rest.front())) out += next();
            if (rest.starts_with(',')) {
                out += next();
                while (!rest.empty() && digit(rest.front())) out += next();
            }
            require(rest.starts_with('}'));
            out += next();
        }
        if (rest.starts_with('?')) out += next();
    }

public:
    explicit PortablePattern(std::u32string_view source) : rest(source) {}

    std::u32string translate()
    {
        std::vector<bool> groups;
        bool repeatable = false;
        while (!rest.empty()) {
            const auto c = next();
            switch (c) {
            case '(':
                out += c;
                if (rest.starts_with('?')) {
                    out += next();
                    const auto kind = next();
                    require(kind == ':' || kind == '=' || kind == '!');
                    groups.push_back(kind == ':');
                    out += kind;
                } else {
                    groups.push_back(true);
                }
                repeatable = false;
                break;
            case ')':
                require(!groups.empty());
                repeatable = groups.back();
                groups.pop_back();
                out += c;
                break;
            case '\\': repeatable = escape(false) != Atom::assertion; break;
            case '[': character_class(); repeatable = true; break;
            case '.':
                // Boost's wildcard truncates some separators to 16 bits.
                // A negated set compares all 32 bits against the four JS line terminators.
                out += UR"([^\x{A}\x{D}\x{2028}\x{2029}])";
                repeatable = true;
                break;
            case '*': case '+': case '?': case '{':
                require(repeatable);
                repetition(c);
                repeatable = false;
                break;
            default:
                require(c != ']' && c != '}');
                repeatable = c != '^' && c != '$' && c != '|';
                out += c;
            }
        }
        require(groups.empty());
        return std::move(out);
    }
};
} // namespace

SchemaPattern compile_pattern(std::string_view source)
{
    using Regex = boost::basic_regex<char32_t, ScalarTraits>;
    const auto translated = PortablePattern(scalars(source)).translate();
    const Regex pattern(translated, Regex::ECMAScript | Regex::no_mod_m);
    return [pattern](std::string_view value) { return boost::regex_search(scalars(value), pattern); };
}

} // namespace tools::intrinsic::detail
