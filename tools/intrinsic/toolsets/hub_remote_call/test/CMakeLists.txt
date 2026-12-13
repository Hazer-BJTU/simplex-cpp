add_executable(test_hub_remote_call_tools
    test_tools.cpp test_result.cpp test_declarations.cpp test_subagents.cpp test_subagent_loop.cpp test_questions.cpp)
target_link_libraries(test_hub_remote_call_tools PRIVATE Boost::filesystem
    tools_intrinsic_hub_remote_call loop_lib Boost::unit_test_framework)
target_include_directories(test_hub_remote_call_tools PRIVATE "${PROJECT_SOURCE_DIR}/extensions/test")
target_compile_definitions(test_hub_remote_call_tools PRIVATE
    HUB_REMOTE_FIXTURE="${CMAKE_CURRENT_SOURCE_DIR}/request_fixture.yaml")
add_test(NAME test_hub_remote_call_tools COMMAND test_hub_remote_call_tools)
set_tests_properties(test_hub_remote_call_tools PROPERTIES TIMEOUT 30)
