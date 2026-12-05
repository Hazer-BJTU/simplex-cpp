# Ship editable startup configuration without embedding it in a binary.
# COPYONLY preserves environment references such as ${DEEPSEEK_API_KEY}.
simplex_configure_runtime_file("${CMAKE_CURRENT_SOURCE_DIR}/schemas/config.example.yaml"
        "config.example.yaml")

# Install only the example, never an operator's active config.yaml.
install(FILES "${CMAKE_CURRENT_SOURCE_DIR}/schemas/config.example.yaml"
    DESTINATION bin)

# JSON codec stays independent of runtime/provider loading for the manager.
add_library(load_persistence SHARED src/persistence.cpp)
target_include_directories(load_persistence PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_link_libraries(load_persistence PUBLIC dataclass_iface PRIVATE fileio_lib textformat_iface)
set_target_properties(load_persistence PROPERTIES OUTPUT_NAME simplex_load_persistence)

# Startup discovery and configured extension construction.
add_library(load_lib SHARED src/plugins.cpp src/configuration.cpp src/system_prompt.cpp)
target_include_directories(load_lib PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_link_libraries(load_lib PUBLIC fileio_lib load_persistence llm_iface tools_extensions loop_extensions io_lib)
target_link_libraries(load_lib PRIVATE textformat_iface manager_lib yamlconfig_iface subprocess_lib)
set_target_properties(load_lib PROPERTIES OUTPUT_NAME simplex_load)
target_compile_options(load_lib PRIVATE "${SIMPLEX_DEBUG_COMPILE_OPTIONS}")

# Configuration and persistence fixtures use fork, mkdtemp and fsync interposition.
if(BUILD_TESTS AND NOT WIN32)
    add_subdirectory(test)
endif()
