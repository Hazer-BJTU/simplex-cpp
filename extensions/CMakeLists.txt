# =============================================================================
# extensions — module
#
# The generic, domain-agnostic *extension* framework: dynamic-library discovery,
# loading, verification, and the ExtensionContext base interface. It is the
# successor to (and eventual replacement for) the older `plugin/` framework,
# collapsing the loading pipeline into a single header, extensions.hpp.
#
# Generic templates and inline functions, exposed as the
# `extensions_iface` INTERFACE target so a consumer links it once and
# gets the include path plus every transitive dependency.
#
# Dependencies (all declared at the top level or in sibling modules, so this
# module adds no find_package() of its own):
#   - boost_dll_iface        (top-level): BOOST_DLL_USE_STD_FS + Boost::filesystem
#                              + ${CMAKE_DL_LIBS}. Needed for the shared_library
#                              / import_alias usage and for BOOST_DLL_ALIAS in
#                              any extension module built against this target.
#   - logging_lib            (utils/logging): verify_after_loaded() calls
#                              logging::Logger::info/warning, whose definitions
#                              live in logging/src/logger.cpp. Linked PUBLIC so a
#                              consumer of this header resolves them transparently.
#   - simplex_thirdparty_iface (top-level): carries the vendored nlohmann/json
#                              include dir used by ExtensionContext::extras().
#
# Header management is interface-target-only (the project convention): there are
# no directory-scope include_directories() calls here. Consumers link
# `extensions_iface` and get `extensions/include` transitively.
# Exported headers live under include/extensions/ and are included as
# "extensions/<name>.hpp".
# =============================================================================

add_library(extensions_iface INTERFACE)
target_include_directories(extensions_iface INTERFACE
    "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_link_libraries(extensions_iface INTERFACE
    textformat_iface
    boost_dll_iface
    logging_lib
    simplex_thirdparty_iface
    simplex_versioning)
if(WIN32)
    add_library(extensions_windows_loader STATIC src/windows_loader.cpp src/windows_schema_root.cpp)
    target_link_libraries(extensions_windows_loader PRIVATE boost_dll_iface)
    target_include_directories(extensions_windows_loader PRIVATE include)
    target_link_libraries(extensions_iface INTERFACE extensions_windows_loader)
endif()
# Build profile for the plugin admission fingerprint (plugin_magic.hpp):
# Debug hashes 0, every other configuration 1, and a TU compiled outside this
# CMake (no define at all) hashes 2 — which never matches a host built here.
# Host executables and plugin modules both link this interface target, and the
# build is single-config, so both sides always agree.
target_compile_definitions(extensions_iface INTERFACE
    $<$<CONFIG:Debug>:SIMPLEX_PLUGIN_BUILD_PROFILE=0>
    $<$<NOT:$<CONFIG:Debug>>:SIMPLEX_PLUGIN_BUILD_PROFILE=1>)

if(BUILD_TESTS)
    add_subdirectory(test)
endif()
