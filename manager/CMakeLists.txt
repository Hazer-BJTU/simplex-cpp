# Target-side storage management; deliberately independent of the worker runtime.
add_library(manager_lib SHARED src/service.cpp)
target_include_directories(manager_lib PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_link_libraries(manager_lib PUBLIC fileio_lib simplex_thirdparty_iface
    PRIVATE textformat_iface yamlconfig_iface load_persistence persistence_lib)
set_target_properties(manager_lib PROPERTIES OUTPUT_NAME simplex_manager)
if(WIN32)
    target_sources(manager_lib PRIVATE src/windows_directory.cpp)
    target_link_libraries(manager_lib PRIVATE advapi32)
    set_target_properties(manager_lib PROPERTIES OUTPUT_NAME simplex_manager_runtime)
endif()
simplex_add_command(simplex_manager manager_command src/main.cpp
    manager_lib Boost::program_options simplex_versioning)
if(BUILD_TESTS)
    add_subdirectory(test)
endif()
