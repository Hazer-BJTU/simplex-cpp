foreach(operation_prompt IN ITEMS compact auto_compact auto_compact_continue)
    simplex_configure_runtime_file("${CMAKE_CURRENT_SOURCE_DIR}/prompts/operations/${operation_prompt}.yaml"
        "prompts/operations/${operation_prompt}.yaml")
    install(FILES "${CMAKE_CURRENT_SOURCE_DIR}/prompts/operations/${operation_prompt}.yaml"
        DESTINATION bin/prompts/operations)
endforeach()

foreach(role_prompt IN ITEMS default)
    simplex_configure_runtime_file("${CMAKE_CURRENT_SOURCE_DIR}/prompts/${role_prompt}.yaml"
        "prompts/${role_prompt}.yaml")
    install(FILES "${CMAKE_CURRENT_SOURCE_DIR}/prompts/${role_prompt}.yaml"
        DESTINATION bin/prompts)
endforeach()

add_library(core_protocol SHARED src/protocol.cpp src/display.cpp src/wire.cpp)
target_include_directories(core_protocol PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_link_libraries(core_protocol PUBLIC dataclass_iface protocol_lib Boost::headers PRIVATE OpenSSL::Crypto)
set_target_properties(core_protocol PROPERTIES OUTPUT_NAME simplex_core_protocol)
add_library(core_lib SHARED src/application.cpp src/confirmation.cpp src/compact.cpp)
target_include_directories(core_lib PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_link_libraries(core_lib PUBLIC core_protocol load_lib loop_lib intercom_exchange)
# The worker uses the persistence contract, never a concrete storage format.
target_link_libraries(core_lib PRIVATE persistence_lib)
target_link_libraries(core_lib PRIVATE simplex_versioning fileio_lib tools_intrinsic_process tools_intrinsic_reading tools_intrinsic_editing async_eventbus_iface loop_intrinsic_context_statistic)
target_link_libraries(core_lib PRIVATE tools_intrinsic_archive_memory tools_intrinsic_modality_assist tools_intrinsic_hub_remote_call)
set_target_properties(core_lib PROPERTIES OUTPUT_NAME simplex_core)
simplex_add_command(simplex_worker worker_command src/main.cpp
    core_lib protocol_manifest_lib Boost::program_options simplex_versioning logging_lib)
add_dependencies(simplex_worker llm_openai llm_deepseek)
set_target_properties(simplex_worker PROPERTIES ENABLE_EXPORTS ON)
if(BUILD_TESTS)
    add_subdirectory(test)
endif()
# Public launcher is relocatable and always lives beside the worker binary.
if(WIN32)
    add_executable(simplex src/windows/entry.cpp src/windows/router.cpp)
    target_compile_definitions(simplex PRIVATE SIMPLEX_COMMAND=dispatch_command)
    target_link_libraries(simplex PRIVATE worker_command manager_command)
    add_dependencies(simplex simplex_worker simplex_manager protocol_manifest_export)
    if(BUILD_TESTS)
        find_package(Python3 REQUIRED COMPONENTS Interpreter)
        add_test(NAME windows_native_cli
            COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/test/test_windows_cli.py"
                "${CMAKE_COMMAND}" "${CMAKE_BINARY_DIR}" "$<CONFIG>")
        set_tests_properties(windows_native_cli PROPERTIES TIMEOUT 180)
        add_test(NAME windows_managed_worker_lifecycle
            COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/test/test_managed_worker_lifecycle.py"
                "$<TARGET_FILE:simplex>")
        set_tests_properties(windows_managed_worker_lifecycle PROPERTIES TIMEOUT 120)
        add_test(NAME windows_unicode_file_tools
            COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/test/test_unicode_file_tools.py"
                "$<TARGET_FILE:simplex>")
        set_tests_properties(windows_unicode_file_tools PROPERTIES TIMEOUT 60)
    endif()
else()
    configure_file(
        "${CMAKE_CURRENT_SOURCE_DIR}/scripts/simplex"
        "${CMAKE_RUNTIME_OUTPUT_DIRECTORY}/simplex"
        COPYONLY
        FILE_PERMISSIONS OWNER_READ OWNER_WRITE OWNER_EXECUTE
                         GROUP_READ GROUP_EXECUTE WORLD_READ WORLD_EXECUTE)
    install(PROGRAMS "${CMAKE_CURRENT_SOURCE_DIR}/scripts/simplex"
        DESTINATION bin COMPONENT simplex_cli)
    add_custom_target(simplex DEPENDS simplex_worker simplex_manager)
endif()

# core/example/shell_server.cpp is deprecated source only; no build/install target.
target_link_libraries(core_lib PRIVATE tools_intrinsic_ptc)
