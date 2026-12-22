# Single active loop per harness process.
add_library(loop_lib SHARED
    src/hook_interface.cpp
    src/hook_registry.cpp
    src/loop.cpp
    src/experimental.cpp)
target_include_directories(loop_lib PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_link_libraries(loop_lib PUBLIC
    dataclass_iface
    asio_iface
    eventbus_iface
    llm_iface
    tools_iface
    logging_lib)
target_link_libraries(loop_lib PRIVATE llm_responses_replay)
set_target_properties(loop_lib PROPERTIES OUTPUT_NAME agent_loop)
target_compile_options(loop_lib PRIVATE "${SIMPLEX_DEBUG_COMPILE_OPTIONS}")

if(BUILD_TESTS)
    add_subdirectory(test)
endif()

if(NOT WIN32) # The interactive demo reads a POSIX terminal descriptor.
    add_subdirectory(example)
endif()
add_subdirectory(intrinsic)
add_subdirectory(extensions)
