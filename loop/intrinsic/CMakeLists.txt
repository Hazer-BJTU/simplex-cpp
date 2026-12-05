# Shared YAML configuration support; concrete hooks are separate targets
# under hooks/ and install their own YAML files.
add_library(loop_intrinsic SHARED src/hook_config.cpp)
target_include_directories(loop_intrinsic PUBLIC
    "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_link_libraries(loop_intrinsic PUBLIC loop_lib)
target_link_libraries(loop_intrinsic PRIVATE extensions_iface yamlconfig_iface logging_lib executable_iface textformat_iface)
target_compile_definitions(loop_intrinsic PRIVATE
    SIMPLEX_LOOP_HOOK_SOURCE_ROOT="${CMAKE_CURRENT_SOURCE_DIR}/hooks")
target_compile_options(loop_intrinsic PRIVATE "${SIMPLEX_DEBUG_COMPILE_OPTIONS}")
set_target_properties(loop_intrinsic PROPERTIES OUTPUT_NAME intrinsic_loop_hooks)

# One call in each concrete hook package's CMakeLists. As with process tools,
# listing a YAML file in add_library() alone does not export it on install.
function(simplex_install_intrinsic_loop_hook_config hook_name source_file)
    if(NOT hook_name MATCHES "^[A-Za-z0-9_-]+$")
        message(FATAL_ERROR "Invalid intrinsic loop hook name: ${hook_name}")
    endif()
    if(NOT IS_ABSOLUTE "${source_file}")
        message(FATAL_ERROR "Intrinsic loop hook config path must be absolute: ${source_file}")
    endif()
    if(NOT EXISTS "${source_file}")
        message(FATAL_ERROR "Missing intrinsic loop hook config: ${source_file}")
    endif()
    install(FILES "${source_file}"
        DESTINATION "bin/schemas/loop/${hook_name}"
        RENAME config.yaml)
endfunction()

add_subdirectory(hooks)

# The hook configuration fixture uses POSIX environment overrides.
if(BUILD_TESTS AND NOT WIN32)
    add_subdirectory(test)
endif()
