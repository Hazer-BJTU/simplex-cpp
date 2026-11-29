# These packages can be exercised together before the POSIX worker is ported.
find_package(nlohmann_json_schema_validator 2.4.1 EXACT CONFIG REQUIRED)
add_executable(test_windows_dependencies test_dependencies.cpp)
target_link_libraries(test_windows_dependencies PRIVATE
    openssl_iface boost_process_iface Boost::program_options Boost::unit_test_framework
    nlohmann_json_schema_validator::validator)
add_test(NAME test_windows_dependencies COMMAND test_windows_dependencies)
