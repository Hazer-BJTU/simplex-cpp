#include "textformat/path.hpp"
#include "manager/service.hpp"
#include "fileio/child_path.hpp"
#include "load/configuration.hpp"
#include "yamlconfig/yaml_json.hpp"
#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <charconv>
#include <limits>
#include <stdexcept>
#include <utility>
#include "subprocess/platform.hpp"

namespace load {
namespace {
using Json = nlohmann::json;

const Json& object(const Json& parent, const char* key) {
    static const Json empty = Json::object();
    auto it = parent.find(key);
    if (it == parent.end()) return empty;
    if (!it->is_object()) throw std::invalid_argument(std::string(key) + " must be a mapping");
    return *it;
}

std::string text(const Json& parent, const char* key, std::string fallback = {}) {
    auto it = parent.find(key);
    if (it == parent.end()) return fallback;
    if (!it->is_string()) throw std::invalid_argument(std::string(key) + " must be a string");
    return it->get<std::string>();
}

std::size_t number(const Json& parent, const char* key, std::size_t fallback, bool zero = false) {
    auto it = parent.find(key);
    if (it == parent.end()) return fallback;
    if (!it->is_number_integer() || (!it->is_number_unsigned() && it->get<long long>() < 0))
        throw std::invalid_argument(std::string(key) + " must be a nonnegative integer");
    const auto value = it->get<std::uint64_t>();
    if ((!zero && value == 0) || value > static_cast<std::uint64_t>(std::numeric_limits<int>::max()))
        throw std::invalid_argument(std::string(key) + " is out of range");
    return value;
}

bool flag(const Json& parent, const char* key, bool fallback) {
    auto it = parent.find(key);
    if (it == parent.end()) return fallback;
    if (!it->is_boolean()) throw std::invalid_argument(std::string(key) + " must be boolean");
    return it->get<bool>();
}

/** Resolve a configured child directory without permitting root escape. */
std::filesystem::path storage_child(
    const Json& storage,
    const char* key,
    const std::filesystem::path& root
) {
    try {
        return fileio::child_path(root, text(storage, key, key));
    } catch (const std::invalid_argument&) {
        throw std::invalid_argument(std::string("persistence.") + key
            + " must be a nonempty relative directory without parent traversal");
    }
}

/**
 * Directory holding the host executable, not this shared library. Installed
 * config/prompt assets resolve from this root; mandatory lookup failures propagate.
 */
std::filesystem::path executable_directory()
{
    const auto executable = subprocess::executable_location();
    return executable.parent_path();
}

/**
 * True when the value starts with a root in EITHER path grammar.
 *
 * `std::filesystem` answers in the grammar of the host it was compiled for: on
 * POSIX `\outside.yaml` is one ordinary filename, while on Windows it is rooted
 * at the current drive's root and `C:\x / \outside.yaml` would discard the
 * installation directory. A configuration written on one platform is read on
 * the other, so the rule is spelled over the string and refuses every rooted
 * form — a leading separator of either kind, and a drive letter with or without
 * a following separator (`C:x` is drive-relative, which is still not relative
 * to us).
 */
bool rooted(const std::string& value) {
    if (value.empty()) return false;
    if (value.front() == '/' || value.front() == '\\') return true;
    return value.size() >= 2 && value[1] == ':'
        && std::isalpha(static_cast<unsigned char>(value.front())) != 0;
}

/** True when either separator spelling contains a parent component. */
bool has_parent_traversal(const std::string& value) {
    std::size_t start = 0;
    while (start <= value.size()) {
        const auto end = value.find_first_of("/\\", start);
        const auto component = value.substr(start, end == std::string::npos
            ? std::string::npos : end - start);
        if (component == "..") return true;
        if (end == std::string::npos) return false;
        start = end + 1;
    }
    return false;
}

/**
 * Resolve one configured prompt file below the installation directory.
 *
 * Deliberately not relative to the configuration file: a prompt is an asset of
 * the deployed worker, so one spelling means the same file wherever a session's
 * generated configuration happens to live. Rooted paths and parent traversal
 * are refused instead of interpreted, which is what keeps a configuration
 * copied from another machine pointing at that machine's worker.
 *
 * The containment is LEXICAL, not a filesystem sandbox: nothing here resolves
 * symlinks, so a link below the installation directory may still point outside
 * it. Resolution stays lexical on purpose — an installation that stages its
 * prompts through links is a deployment choice, and canonicalising would also
 * make the rule depend on the filesystem's state at read time.
 */
std::filesystem::path installed_file(
    const Json& worker,
    const char* key,
    const std::filesystem::path& installation,
    const char* fallback
) {
    const auto selected = worker.find(key);
    if (selected == worker.end()) return (installation / fallback).lexically_normal();
    const auto value = text(worker, key);
    const auto path = textformat::path_from_utf8(value);
    if (value.empty() || value.find('\0') != std::string::npos
        || rooted(value) || path.has_root_path()) {
        throw std::invalid_argument(std::string(key)
            + " must be a nonempty path relative to the executable directory");
    }
    if (has_parent_traversal(value)) {
        throw std::invalid_argument(std::string(key)
            + " must not contain parent traversal");
    }
    return (installation / path).lexically_normal();
}

/** One pass only: substituted values are never parsed as expressions. */
std::string expand(const std::string& value) {
    std::string result;
    for (std::size_t i = 0; i < value.size();) {
        if (value.compare(i, 2, "$$") == 0) {
            result += '$';
            i += 2;
        } else if (value.compare(i, 2, "${") == 0) {
            auto end = value.find('}', i + 2);
            if (end == std::string::npos) throw std::invalid_argument("unclosed credential variable");
            auto name = value.substr(i + 2, end - i - 2);
            if (name.empty() || name.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_") != std::string::npos)
                throw std::invalid_argument("invalid credential variable name");
            const char* environment = std::getenv(name.c_str());
            if (!environment || !*environment) throw std::invalid_argument("required credential variable is unset or empty");
            result += environment;
            i = end + 1;
        } else {
            result += value[i++];
        }
    }
    return result;
}

/** Resolve one model role using the same validation and credential policy. */
ModelConfiguration parse_model(const Json& document, const char* role) {
    ModelConfiguration result;
    auto name = text(document, role);
    const auto& providers = object(document, "providers");
    if (name.empty() || !providers.contains(name) || !providers.at(name).is_object())
        throw std::invalid_argument(std::string(role) + " must name a providers mapping");
    const auto& selected = providers.at(name);
    result.provider = text(selected, "plugin", name);
    result.model = object(selected, "config");
    for (const char* reserved : {"model", "provider", "endpoint", "retry"}) {
        if (result.model.contains(reserved))
            throw std::invalid_argument("provider config contains a host-owned field");
    }
    const auto model = text(selected, "model");
    if (model.empty() || result.provider.empty()) throw std::invalid_argument("provider and model must be nonempty");
    result.model["model"] = model;
    auto endpoint = object(selected, "endpoint");
    const auto& auth = object(endpoint, "auth");
    auto scheme = text(auth, "scheme", "bearer");
    if (scheme != "none" && scheme != "bearer" && scheme != "custom_header")
        throw std::invalid_argument("invalid provider auth scheme");
    for (const char* field : {"base_url", "request_path", "user_agent"}) {
        if (endpoint.contains(field)) (void)text(endpoint, field);
    }
    (void)text(auth, "header_name");
    if (auth.contains("api_key")) endpoint["auth"]["api_key"] = expand(text(auth, "api_key"));
    const auto headers = object(endpoint, "extra_headers");
    for (auto it = headers.begin(); it != headers.end(); ++it) {
        if (!it->is_string()) throw std::invalid_argument("extra_headers values must be strings");
        endpoint["extra_headers"][it.key()] = expand(it->get<std::string>());
    }
    result.model["endpoint"] = std::move(endpoint);
    const auto& retry = object(selected, "retry");
    const auto initial = number(retry, "initial_backoff_ms", 500);
    const auto maximum = number(retry, "max_backoff_ms", 120000);
    if (maximum < initial) throw std::invalid_argument("model backoff maximum is below initial");
    result.model["retry"] = {{"max_attempts", number(retry, "max_attempts", 3, true)},
        {"initial_backoff_ms", initial}, {"max_backoff_ms", maximum}};

    return result;
}
} // namespace

const std::vector<std::string>& intrinsic_toolset_names() {
    static const std::vector<std::string> names{
        "process", "reading", "archive_memory", "editing",
        "modality_assist", "hub_remote_call", "ptc"
    };
    return names;
}

endpoint::ResolvedEndpoint websocket_endpoint(const std::string& url) {
    if (!(url.starts_with("ws://") || url.starts_with("wss://"))
        || url.find_first_of(" \t\r\n#") != std::string::npos)
        throw std::invalid_argument("endpoint requires a complete ws:// or wss:// URL");
    const auto begin = url.find("://") + 3;
    const auto end = url.find_first_of("/?", begin);
    const auto authority = url.substr(begin, end - begin);
    if (authority.empty() || authority.find('@') != std::string::npos)
        throw std::invalid_argument("endpoint requires a host without userinfo");
    model_io::ModelEndpoint config;
    config.base_url = url.substr(0, end);
    config.request_path = end == std::string::npos ? "/" : url.substr(end);
    if (config.request_path.starts_with("?")) config.request_path.insert(0, "/");
    auto resolved = endpoint::resolve_endpoint(config);
    if (resolved.host.empty()) throw std::invalid_argument("endpoint requires a host");
    unsigned int port = 0;
    const auto [position, error] = std::from_chars(
        resolved.port.data(), resolved.port.data() + resolved.port.size(), port);
    if (error != std::errc{} || position != resolved.port.data() + resolved.port.size()
        || port == 0 || port > 65535)
        throw std::invalid_argument("endpoint requires a numeric TCP port in 1..65535");
    return resolved;
}

Configuration parse_configuration(Json document, std::filesystem::path directory) {
    return parse_configuration(
        std::move(document), std::move(directory), executable_directory());
}

Configuration parse_configuration(
    Json document,
    std::filesystem::path directory,
    std::filesystem::path installation
) {
    if (!document.is_object() || !directory.is_absolute() || !installation.is_absolute())
        throw std::invalid_argument("configuration requires a mapping and absolute directories");
    Configuration result;
    result.document = document;
    result.directory = directory;
    const auto& tools = object(document, "tools");
    if (tools.contains("intrinsic")) {
        const auto& selection = tools.at("intrinsic");
        if (!selection.is_array()) {
            throw std::invalid_argument("tools.intrinsic must be an array of toolset names");
        }
        result.intrinsic_tools.emplace();
        const auto& known = intrinsic_toolset_names();
        for (const auto& entry : selection) {
            if (!entry.is_string()
                || std::find(known.begin(), known.end(), entry.get<std::string>()) == known.end()) {
                throw std::invalid_argument("tools.intrinsic contains an unknown toolset name");
            }
            auto name = entry.get<std::string>();
            auto& names = *result.intrinsic_tools;
            if (std::find(names.begin(), names.end(), name) == names.end()) {
                names.push_back(std::move(name));
            }
        }
    }
    auto driver = parse_model(document, "driver_model");
    result.provider = std::move(driver.provider);
    result.model = std::move(driver.model);
    if (document.contains("modality_assist_model")) {
        result.modality_assist_model = parse_model(document, "modality_assist_model");
    }

    const auto& client = object(document, "client");
    result.client = websocket_endpoint(text(client, "endpoint"));
    result.queues.payload_capacity = number(client, "payload_capacity", 256);
    result.queues.signal_capacity = number(client, "signal_capacity", 256);
    result.queues.query_capacity = number(client, "query_capacity", 64);
    const auto& transport = object(client, "transport");
    result.transport.write_capacity = number(transport, "write_capacity", 256);
    result.transport.write_byte_capacity = number(transport, "write_byte_capacity",
        intercom::default_write_byte_capacity);
    if (result.transport.write_byte_capacity < intercom::default_write_byte_capacity) {
        throw std::invalid_argument("client.transport.write_byte_capacity must cover the 16 MiB application budget");
    }
    result.transport.initial_backoff = std::chrono::milliseconds(number(transport, "initial_backoff_ms", 250));
    result.transport.max_backoff = std::chrono::milliseconds(number(transport, "max_backoff_ms", 10000));
    result.transport.idle_timeout = std::chrono::seconds(number(transport, "idle_timeout_seconds", 0, true));
    if (result.transport.max_backoff < result.transport.initial_backoff)
        throw std::invalid_argument("client backoff maximum is below initial");
    const auto& security = object(document, "security");
    const auto& confirmation = object(security, "confirmation");
    if (security.contains("confirmation")) {
        result.confirmation = websocket_endpoint(text(confirmation, "endpoint"));
        result.confirmation_timeout = std::chrono::milliseconds(number(confirmation, "timeout_ms", 120000));
    }
    if (document.contains("hub_remote_call")) {
        const auto& tools = object(document, "hub_remote_call");
        result.hub_remote_call = websocket_endpoint(text(tools, "endpoint"));
        if (const auto list = tools.find("tools"); list != tools.end()) {
            if (!list->is_array()) throw std::invalid_argument("hub_remote_call.tools must be an array");
            result.hub_remote_call_tools = *list;
        }
        result.hub_remote_call_timeout = std::chrono::milliseconds(number(tools, "timeout_ms", 120000));
        result.hub_remote_call_question_timeout =
            std::chrono::milliseconds(number(tools, "question_timeout_ms", 300000));
        // The hub caps the wait as well; an out-of-range value is a configuration
        // mistake that must fail startup instead of silently waiting seconds.
        const auto question_ms = result.hub_remote_call_question_timeout.count();
        if (question_ms < 60000 || question_ms > 1800000) {
            throw std::invalid_argument(
                "hub_remote_call question_timeout_ms must be between 60000 and 1800000");
        }
    }
    const auto& experiment = object(document, "experimental");
    const auto research_limit = [](const Json& object, const char* key) -> std::uint64_t {
        if (!object.contains(key)) return 0;
        const auto& value = object.at(key);
        if (!value.is_number_integer() || (!value.is_number_unsigned() && value.get<std::int64_t>() < 0))
            throw std::invalid_argument(std::string("experimental ") + key + " must be a nonnegative integer");
        return value.get<std::uint64_t>();
    };
    result.experimental.steps = research_limit(experiment, "cumulative_step_control");
    static const Json disabled_control = Json::object();
    const auto token_entry = experiment.find("cumulative_token_control");
    const auto& token_control = token_entry != experiment.end()
        && token_entry->is_number_integer() && *token_entry == 0
        ? disabled_control : object(experiment, "cumulative_token_control");
    result.experimental.tokens = research_limit(token_control, "threshold");
    const auto token_type = text(token_control, "type", "total");
    using TokenType = loop::ExperimentalControl::TokenType;
    if (token_type == "total") result.experimental.token_type = TokenType::Total;
    else if (token_type == "prompt") result.experimental.token_type = TokenType::Prompt;
    else if (token_type == "generated") result.experimental.token_type = TokenType::Generated;
    else if (token_type == "cache_hit") result.experimental.token_type = TokenType::CacheHit;
    else throw std::invalid_argument("experimental token type must be prompt, generated, total or cache_hit");
    const auto& visible = object(experiment, "model_visible_budget");
    auto& notice = result.model_visible_budget;
    notice.after_exchanges = research_limit(visible, "after_exchanges");
    notice.token_percent = research_limit(visible, "token_percent");
    if (notice.after_exchanges > result.experimental.steps) {
        throw std::invalid_argument("model_visible_budget.after_exchanges exceeds cumulative_step_control");
    }
    if (notice.token_percent > 100 || (notice.token_percent && !result.experimental.tokens)) {
        throw std::invalid_argument("model_visible_budget.token_percent requires 1..100 and a token budget, or 0");
    }
    const auto& worker = object(document, "worker");
    result.event_capacity = number(worker, "event_capacity", 1024);
    result.max_exchanges = number(worker, "max_exchanges", 512);
    result.empty_advance = flag(worker, "empty_advance", true);
    if (worker.contains("multimodal_trimming")) {
        const auto& trimming = object(worker, "multimodal_trimming");
        for (const auto& [key, value] : trimming.items()) {
            if (key != "max_bytes" && key != "min_keep_messages") {
                throw std::invalid_argument("unknown worker.multimodal_trimming setting: " + key);
            }
        }
        if (!trimming.contains("max_bytes")) {
            throw std::invalid_argument("worker.multimodal_trimming requires max_bytes");
        }
        result.multimodal_trimming.max_bytes = number(trimming, "max_bytes", 0);
        result.multimodal_trimming.min_keep_messages = number(trimming, "min_keep_messages", 1);
    }
    result.auto_compact_threshold = number(worker, "auto_compact_threshold", 0, true);
    result.max_auto_compactions = number(worker, "max_auto_compactions", 5);
    if (worker.contains("system_prompt")) {
        throw std::invalid_argument("worker.system_prompt is no longer supported; use system_prompt_file");
    }
    result.system_prompt = read_system_prompt(
        installed_file(worker, "system_prompt_file", installation, "prompts/default.yaml"));
    const auto compact_file = installed_file(
        worker, "compact_prompt_file", installation, "prompts/operations/compact.yaml");
    result.compact_prompt = read_system_prompt(compact_file).render().markdown;
    if (result.compact_prompt.find_first_not_of(" \t\r\n") == std::string::npos) {
        throw std::invalid_argument("compact_prompt_file must contain instructions");
    }
    const auto operation_prompt = [&](const char* key, const char* path) {
        auto instruction = read_system_prompt(installed_file(worker, key, installation, path))
            .render().markdown;
        if (instruction.find_first_not_of(" \t\r\n") == std::string::npos) {
            throw std::invalid_argument(std::string(key) + " must contain instructions");
        }
        return instruction;
    };
    if (result.auto_compact_threshold || worker.contains("auto_compact_prompt_file")) {
        result.auto_compact_prompt = operation_prompt(
            "auto_compact_prompt_file", "prompts/operations/auto_compact.yaml");
    }
    result.auto_compact_continue_prompt = operation_prompt(
        "auto_compact_continue_prompt_file", "prompts/operations/auto_compact_continue.yaml");
    const auto& environment = object(worker, "environment");
    const auto workspace = text(environment, "workspace");
    if (workspace.find('\0') != std::string::npos) {
        throw std::invalid_argument("worker.environment.workspace must not contain NUL");
    }
    if (!workspace.empty()) {
        result.environment.workspace = (directory / textformat::path_from_utf8(workspace)).lexically_normal();
    }
    result.environment.platform = text(environment, "platform");
    if (const auto software = environment.find("software"); software != environment.end()) {
        if (!software->is_array()) {
            throw std::invalid_argument("worker.environment.software must be a list of strings");
        }
        for (const auto& entry : *software) {
            if (!entry.is_string()) {
                throw std::invalid_argument("worker.environment.software entries must be strings");
            }
            const auto value = entry.get<std::string>();
            if (!value.empty()) {
                result.environment.software.push_back(value);
            }
        }
    }

    const auto& storage = object(document, "persistence");
    result.persistence = flag(storage, "enabled", true);
    if (result.auto_compact_threshold && !result.persistence) {
        throw std::invalid_argument("auto_compact_threshold requires persistence.enabled");
    }
    auto location = text(storage, "directory", "./data/session");
    if (location.empty() || location.find('\0') != std::string::npos) {
        throw std::invalid_argument("persistence.directory must be nonempty without NUL");
    }
    result.storage = std::filesystem::absolute(directory / textformat::path_from_utf8(location)).lexically_normal();
    result.state_directory = storage_child(storage, "state", result.storage);
    result.memory = storage_child(storage, "memory", result.storage);
    const auto& retention = object(storage, "memory_retention");
    result.memory_retention.max_archives = number(retention, "max_archives", 5, true);
    result.persistence_backend = text(
        storage, "backend", storage.contains("format") ? "json" : "auto");
    if ((storage.contains("backend") && result.persistence_backend == "auto")
        || (result.persistence_backend != "auto"
            && result.persistence_backend != "json"
            && result.persistence_backend != "sqlite")) {
        throw std::invalid_argument("persistence.backend must be json or sqlite");
    }
    if (text(storage, "format", "json") != "json") throw std::invalid_argument("persistence format must be json");
    if (storage.contains("format") && result.persistence_backend == "sqlite") {
        throw std::invalid_argument("persistence.format: json conflicts with backend: sqlite; remove the legacy format alias");
    }
    auto restore = text(storage, "restore", "if_present");
    if (restore != "if_present" && restore != "never") throw std::invalid_argument("invalid restore policy");
    result.restore = restore == "if_present";
    const auto& save = object(storage, "save");
    result.save_step = flag(save, "on_step_finished", true);
    result.save_run = flag(save, "on_run_finished", true);
    result.save_shutdown = flag(save, "on_shutdown", true);
    // Deprecated compatibility window: accepted and reported once at startup,
    // never used for automatic exports. See load/configuration.hpp.
    result.legacy_readable = flag(storage, "readable", false);
    if (document.contains("ptc")) {
        const auto& ptc = object(document, "ptc");
        if (!result.persistence || !storage.contains("directory")) {
            throw std::invalid_argument("ptc requires persistence.enabled and an explicit persistence.directory");
        }
        PtcConfiguration settings;
        settings.executable = text(ptc, "executable");
        if (settings.executable.empty() || settings.executable.find('\0') != std::string::npos) {
            throw std::invalid_argument("ptc.executable must be nonempty without NUL");
        }
        if (textformat::path_from_utf8(settings.executable).has_parent_path()) {
            settings.executable = textformat::diagnostic_path(std::filesystem::absolute(directory / textformat::path_from_utf8(settings.executable)).lexically_normal());
        }
        if (ptc.contains("arguments")) {
            if (!ptc["arguments"].is_array()) throw std::invalid_argument("ptc.arguments must be an array");
            for (const auto& argument : ptc["arguments"]) {
                if (!argument.is_string() || argument.get<std::string>().find('\0') != std::string::npos)
                    throw std::invalid_argument("ptc.arguments must contain strings without NUL");
                settings.arguments.push_back(argument.get<std::string>());
            }
        }
        if (!result.restore && std::filesystem::exists(result.storage / "ptc")) {
            throw std::invalid_argument("PTC state already exists with restore: never; explicitly reset or choose a fresh directory");
        }
        result.ptc = std::move(settings);
    }

    return result;
}

Configuration read_configuration(const std::filesystem::path& file) {
    auto document = yamlconfig::load_file(file);
    auto managed = manager::resolve_configuration(file, document);
    auto result = parse_configuration(
        managed ? std::move(managed->document) : std::move(document),
        std::filesystem::absolute(file).parent_path());
    if (managed) {
        result.allocation_lease = std::move(managed->lease);
    }
    return result;
}
} // namespace load
