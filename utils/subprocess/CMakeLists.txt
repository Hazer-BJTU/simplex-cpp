find_package(Threads REQUIRED)

# Native process and executable-location implementation stays private.
add_library(subprocess_lib SHARED src/attachment.cpp src/platform.cpp src/pipe_writer.cpp)
if(WIN32)
    target_compile_definitions(subprocess_lib PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
    target_sources(subprocess_lib PRIVATE src/windows/child.cpp src/windows/error.cpp
        src/windows/launch.cpp src/windows/shell.cpp src/windows/terminal.cpp)
    target_link_libraries(subprocess_lib PRIVATE bcrypt crypt32 shell32 ole32 version)
else()
    target_sources(subprocess_lib PRIVATE src/child.cpp src/terminal.cpp src/terminal_launch.cpp)
    target_link_libraries(subprocess_lib PRIVATE boost_process_iface)
endif()
target_include_directories(subprocess_lib PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_link_libraries(subprocess_lib PUBLIC asio_iface dataclass_iface
    PRIVATE executable_iface boost_dll_iface Threads::Threads)
set_target_properties(subprocess_lib PROPERTIES OUTPUT_NAME simplex_subprocess_platform)

if(BUILD_TESTS)
    add_subdirectory(test)
endif()
