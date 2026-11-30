#include <filesystem>
#include <fstream>
#include <iostream>
#include <string_view>
#include <nlohmann/json.hpp>

// The test gives each interpreter a private working directory. Each invocation
// is a separate process, so the counters also detect accidental replay.
int main(int argc, char** argv) {
    if (argc < 3) return 2;
    const std::string_view mode(argv[1]), command(argv[2]);
    using Json = nlohmann::json;
    Json reply;
    int status = 0;
    if (command == "capabilities") {
        reply = {{"protocol", 1}, {"tools", Json::array()}};
    } else if (command == "daemon") {
        reply = {{"running", false}, {"stopped", true}};
    } else if (command == "session") {
        std::ofstream("inspections", std::ios::app) << "inspect\n";
        const bool executed = std::filesystem::exists("executions");
        if (executed && mode == "refresh-fails") {
            reply = {{"error", {{"message", "inspection failed"}}}};
            status = 2;
        } else {
            reply = {{"epoch", executed ? "new" : "old"}, {"recovery_required", false}};
        }
    } else if (command == "execute") {
        const auto request = Json::parse(std::cin);
        const bool executed = std::filesystem::exists("executions");
        std::ofstream("executions", std::ios::app) << "called\n";
        if (mode == "malformed") { std::cout << "not-json"; return 0; }
        if (!executed) {
            reply = {{"protocol", 1}, {"status", "failed"}, {"commit_status", "none"}, {"submitted", false},
                     {"commands_created", Json::array()}, {"error", {{"code", "stale_epoch"}, {"message", "not admitted"}}}};
            status = 2;
        } else {
            if (request.at("epoch") != "new") return 9;
            reply = {{"protocol", 1}, {"execution_id", request.at("execution_id")}, {"session_id", "s"},
                     {"epoch", "new"}, {"revision", 1}, {"status", "completed"}, {"committed", true},
                     {"output", ""}, {"output_omitted_bytes", 0}, {"result", 42}};
        }
    } else {
        return 2;
    }
    std::cout << reply.dump();
    return status;
}
