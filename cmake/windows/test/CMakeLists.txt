# These packages can be exercised together before the POSIX worker is ported.
find_package(nlohmann_json_schema_validator 2.4.1 EXACT CONFIG REQUIRED)
add_executable(test_windows_dependencies test_dependencies.cpp)
target_link_libraries(test_windows_dependencies PRIVATE
    openssl_iface boost_process_iface Boost::program_options Boost::unit_test_framework
    nlohmann_json_schema_validator::validator)
add_test(NAME test_windows_dependencies COMMAND test_windows_dependencies)
find_package(Python3 REQUIRED COMPONENTS Interpreter)
add_test(NAME windows_worker_packager COMMAND "${Python3_EXECUTABLE}" -X utf8
    "${CMAKE_CURRENT_SOURCE_DIR}/test_package_worker.py")

add_test(NAME windows_plugin_unicode_paths COMMAND "${CMAKE_COMMAND}"
    "-DYAML_TEST=$<TARGET_FILE:test_yaml_json>"
    "-DTOOL_HOST=$<TARGET_FILE:test_tool_extensions>"
    "-DLOOP_HOST=$<TARGET_FILE:test_loop_extensions>"
    "-DTOOL_PLUGIN=$<TARGET_FILE:tools_extension_noop>"
    "-DLOOP_PLUGIN=$<TARGET_FILE:loop_extension_noop>"
    -P "${CMAKE_CURRENT_SOURCE_DIR}/test_unicode_paths.cmake")

# No other executable or module stages packages in this host directory.
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/standalone/bin")
if(CMAKE_CONFIGURATION_TYPES)
    # Select the host's configuration directory before deriving its plugins/ path.
    string(APPEND CMAKE_RUNTIME_OUTPUT_DIRECTORY "/$<CONFIG>")
endif()
simplex_add_plugin(options_plugin options_plugin.cpp)
set_target_properties(options_plugin PROPERTIES
    LIBRARY_OUTPUT_DIRECTORY "${CMAKE_RUNTIME_OUTPUT_DIRECTORY}/plugins")
target_link_libraries(options_plugin PRIVATE extensions_iface Boost::program_options)

add_executable(test_windows_plugin_dependency test_plugin_dependency.cpp)
target_link_libraries(test_windows_plugin_dependency PRIVATE extensions_iface executable_iface)
target_compile_definitions(test_windows_plugin_dependency PRIVATE
    PLUGIN_NAME="$<TARGET_FILE_NAME:options_plugin>"
    DEPENDENCY_NAME="$<TARGET_FILE_NAME:Boost::program_options>")
add_dependencies(test_windows_plugin_dependency options_plugin)
add_test(NAME test_windows_plugin_dependency COMMAND test_windows_plugin_dependency)
